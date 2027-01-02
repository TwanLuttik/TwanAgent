//! Pictures of one transcript, shrunk for a phone. A phone names a picture by
//! an opaque id. The id is looked up among the images stored in that
//! transcript, and only files in the app's own attachment folders are read.

use std::collections::VecDeque;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbImage};
use serde_json::Value;

use super::clean::{base_name, Cleaner};
use super::crypto::{hex, sha256};
use super::gateway::lock;
use super::map::field;
use super::proto::{Image, ImageData, RpcError, RpcResult};

const MAX_SOURCE: u64 = 50 * 1024 * 1024;
/// Most pictures listed on one message.
pub(crate) const MOST: usize = 24;
const CACHE_BYTES: usize = 24 * 1024 * 1024;

struct Size {
    edge: u32,
    bytes: usize,
}
const THUMB: Size = Size { edge: 800, bytes: 160 * 1024 };
const FULL: Size = Size { edge: 2048, bytes: 1200 * 1024 };

fn stored(row: &Value) -> &[Value] {
    row.get("images").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn is_file(img: &Value) -> bool {
    field(img, "kind") == "file"
}

fn inline(img: &Value) -> Option<&str> {
    let url = field(img, "dataUrl");
    let (head, body) = url.strip_prefix("data:image/")?.split_once(',')?;
    (head.ends_with(";base64") && !body.is_empty()).then_some(body)
}

fn has_source(img: &Value) -> bool {
    !field(img, "path").is_empty() || inline(img).is_some()
}

/// Stable for the same stored picture, and says nothing about where it lives.
fn id_of(img: &Value) -> String {
    let path = field(img, "path");
    let key = if path.is_empty() { inline(img).unwrap_or("") } else { path };
    let key = &key.as_bytes()[..key.len().min(64 * 1024)];
    format!("i{}", hex(&sha256(&[field(img, "id").as_bytes(), &[0], field(img, "name").as_bytes(), &[0], key])[..10]))
}

fn side(img: &Value, key: &str) -> u32 {
    img.get(key).and_then(Value::as_f64).filter(|n| *n > 0.0).map_or(0, |n| n.min(100_000.0) as u32)
}

/// The address in a `browser_screenshot` result.
fn shot_url(result: &str) -> &str {
    let mut lines = result.lines().map(str::trim);
    let Some(head) = lines.next().and_then(|l| l.strip_prefix("Captured ")) else { return "" };
    let Some((url, _)) = head.rsplit_once(" (") else { return "" };
    let url = lines.find_map(|l| l.strip_prefix("Redirected to ")).map_or(url, |u| u.trim_end_matches('…'));
    if url.starts_with("http://") || url.starts_with("https://") { url } else { "" }
}

/// What a row shows. `files` keeps attachments that aren't pictures, as a user's prompt does.
pub(crate) fn list(c: &Cleaner, row: &Value, member: &str, files: bool) -> Vec<Image> {
    let all = stored(row);
    if all.is_empty() {
        return Vec::new();
    }
    let url = if field(row, "role") == "tool" { c.line(shot_url(field(row, "content")), 300) } else { String::new() };
    all.iter()
        .filter(|i| if is_file(i) { files } else { has_source(i) })
        .take(MOST)
        .map(|i| Image {
            id: id_of(i),
            name: c.line(&base_name(field(i, "name")), 80),
            width: side(i, "width"),
            height: side(i, "height"),
            member_id: member.into(),
            url: url.clone(),
            file: is_file(i),
            doc_id: String::new(),
        })
        .collect()
}

/// The stored picture `id` names among `rows`.
pub(crate) fn find<'a>(rows: impl IntoIterator<Item = &'a Value>, id: &str) -> Option<&'a Value> {
    rows.into_iter().flat_map(stored).find(|i| !is_file(i) && has_source(i) && id_of(i) == id)
}

/// Attached files of a prompt row: (image id, name, stored path).
pub(crate) fn attached(row: &Value) -> Vec<(String, &str, &str)> {
    if field(row, "role") != "user" {
        return Vec::new();
    }
    stored(row).iter().filter(|i| is_file(i)).map(|i| (id_of(i), field(i, "name"), field(i, "path"))).collect()
}

/// The stored copy of an attachment, under the same rules as pictures.
pub(crate) fn attachment(data: &Path, path: &str, owners: &[&str]) -> Option<PathBuf> {
    locate(data, path, owners)
}

/// Mirrors `folder_name` in src-tauri/src/image.rs.
fn folder_name(id: &str) -> String {
    id.trim().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect()
}

fn plain_part(part: &str) -> bool {
    !part.is_empty() && !part.starts_with('.') && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `<data>/attachments/<folder>/<file>`, only for the folders of `owners` and
/// the shared ones a new chat's attachments wait in.
fn locate(data: &Path, path: &str, owners: &[&str]) -> Option<PathBuf> {
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    let [.., folder, file] = parts.as_slice() else { return None };
    if !plain_part(folder) || !plain_part(file) {
        return None;
    }
    if !matches!(*folder, "inbox" | "new-thread") && !owners.iter().any(|o| folder_name(o) == *folder) {
        return None;
    }
    let root = data.join("attachments").canonicalize().ok()?;
    let want = root.join(folder).join(file);
    // A link anywhere below the root would resolve elsewhere.
    let real = want.canonicalize().ok()?;
    (real == want && real.is_file()).then_some(real)
}

fn missing() -> RpcError {
    RpcError::not_found("This image is no longer available.")
}

fn too_big() -> RpcError {
    RpcError::unavailable("This image is too large to show here.")
}

type Cache = VecDeque<(String, ImageData)>;
static CACHE: Mutex<Cache> = Mutex::new(VecDeque::new());

pub(crate) fn load(data: &Path, img: &Value, owners: &[&str], full: bool) -> RpcResult<ImageData> {
    let path = field(img, "path");
    let file = if path.is_empty() { None } else { locate(data, path, owners) };
    let (key, bytes) = match file {
        Some(file) => {
            let meta = std::fs::metadata(&file).map_err(|_| missing())?;
            if meta.len() > MAX_SOURCE {
                return Err(too_big());
            }
            let key = format!("{}:{}:{:?}:{full}", file.display(), meta.len(), meta.modified().ok());
            if let Some(hit) = cached(&key) {
                return Ok(hit);
            }
            (key, std::fs::read(&file).map_err(|_| missing())?)
        }
        None => {
            let body = inline(img).ok_or_else(missing)?;
            if body.len() as u64 > MAX_SOURCE * 4 / 3 {
                return Err(too_big());
            }
            let key = format!("{}:{}:{full}", hex(&sha256(&[body.as_bytes()])), body.len());
            if let Some(hit) = cached(&key) {
                return Ok(hit);
            }
            (key, STANDARD.decode(body.trim()).map_err(|_| missing())?)
        }
    };
    let out = shrink(&bytes, if full { &FULL } else { &THUMB })?;
    let mut cache = lock(&CACHE);
    cache.push_back((key, out.clone()));
    while cache.iter().map(|(_, d)| d.data.len()).sum::<usize>() > CACHE_BYTES {
        cache.pop_front();
    }
    Ok(out)
}

fn cached(key: &str) -> Option<ImageData> {
    lock(&CACHE).iter().find(|(k, _)| k == key).map(|(_, d)| d.clone())
}

fn reader(bytes: &[u8]) -> RpcResult<ImageReader<Cursor<&[u8]>>> {
    let mut r = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| missing())?;
    if !matches!(r.format(), Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::WebP | ImageFormat::Bmp)) {
        return Err(missing());
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    r.limits(limits);
    Ok(r)
}

fn packed(mime: &str, bytes: &[u8], width: u32, height: u32) -> ImageData {
    ImageData { mime: mime.into(), data: STANDARD.encode(bytes), width, height }
}

fn shrink(bytes: &[u8], size: &Size) -> RpcResult<ImageData> {
    let r = reader(bytes)?;
    let format = r.format();
    let (w, h) = r.into_dimensions().map_err(|_| missing())?;
    if w == 0 || h == 0 {
        return Err(missing());
    }
    if w.max(h) <= size.edge && bytes.len() <= size.bytes {
        match format {
            Some(ImageFormat::Png) => return Ok(packed("image/png", bytes, w, h)),
            Some(ImageFormat::Jpeg) => return Ok(packed("image/jpeg", bytes, w, h)),
            Some(ImageFormat::Gif) => return Ok(packed("image/gif", bytes, w, h)),
            _ => {}
        }
    }
    let mut decoder = reader(bytes)?.into_decoder().map_err(|_| missing())?;
    let turn = decoder.orientation().ok();
    let mut img = DynamicImage::from_decoder(decoder).map_err(|_| missing())?;
    if let Some(turn) = turn {
        img.apply_orientation(turn);
    }
    let mut edge = size.edge;
    let mut quality = 82;
    for _ in 0..6 {
        if img.width().max(img.height()) > edge {
            img = img.resize(edge, edge, image::imageops::FilterType::Triangle);
        }
        let rgb = flatten(&img);
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, quality).encode_image(&rgb).map_err(|_| RpcError::internal())?;
        if out.len() <= size.bytes {
            return Ok(packed("image/jpeg", &out, rgb.width(), rgb.height()));
        }
        edge = edge * 3 / 4;
        quality = 70;
    }
    Err(too_big())
}

/// Transparent areas over the app's dark background.
fn flatten(img: &DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, a] = rgba.get_pixel(x, y).0;
        let a = u32::from(a);
        let mix = |v: u8| ((u32::from(v) * a + 26 * (255 - a)) / 255) as u8;
        image::Rgb([mix(r), mix(g), mix(b)])
    })
}

/// A small generated picture, for the demo gateway and tests.
#[cfg(any(test, debug_assertions))]
pub(crate) fn sample(w: u32, h: u32) -> Vec<u8> {
    let img = RgbImage::from_fn(w, h, |x, y| image::Rgb([(x * 255 / w) as u8, (y * 255 / h) as u8, 160]));
    let mut out = Cursor::new(Vec::new());
    let _ = DynamicImage::ImageRgb8(img).write_to(&mut out, ImageFormat::Png);
    out.into_inner()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn put(data: &Path, folder: &str, name: &str, bytes: &[u8]) -> String {
        let dir = data.join("attachments").join(folder);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), bytes).unwrap();
        dir.join(name).to_string_lossy().into_owned()
    }

    #[test]
    fn only_listed_pictures_in_owned_folders_load() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let own = put(d, "cap", "a.png", &sample(1600, 1000));
        let other = put(d, "someone", "b.png", &sample(10, 10));
        let row = json!({"role":"tool","content":"Captured http://localhost:5173/ (1600×1000).","images":[
            {"id":"a","path":own,"name":"localhost.png","width":1600,"height":1000},
            {"id":"f","path":own,"name":"notes.txt","kind":"file"}]});
        let c = Cleaner::new("/srv/app");
        let shown = list(&c, &row, "", false);
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].url, "http://localhost:5173/");
        assert!(!serde_json::to_string(&shown).unwrap().contains("attachments"));
        assert_eq!(list(&c, &row, "", true).len(), 2);
        assert!(find([&row], &list(&c, &row, "", true)[1].id).is_none());
        assert!(find([&row], &own).is_none());

        let img = find([&row], &shown[0].id).unwrap();
        let thumb = load(d, img, &["cap"], false).unwrap();
        assert_eq!((thumb.mime.as_str(), thumb.width, thumb.height), ("image/jpeg", 800, 500));
        let full = load(d, img, &["cap"], true).unwrap();
        assert_eq!((full.mime.as_str(), full.width), ("image/png", 1600));

        for bad in [other.as_str(), "/etc/passwd", "cap/../../x.png", "cap/..", "/x/cap/.hidden"] {
            assert_eq!(load(d, &json!({"path":bad}), &["cap"], false).unwrap_err().code, "not_found", "{bad}");
        }
        let text = put(d, "cap", "c.png", b"not a picture");
        assert!(load(d, &json!({"path":text}), &["cap"], false).is_err());
        #[cfg(unix)]
        {
            let link = d.join("attachments/cap/l.png");
            std::os::unix::fs::symlink(&other, &link).unwrap();
            assert!(load(d, &json!({"path":link.to_string_lossy()}), &["cap"], false).is_err());
        }
        let data = json!({"name":"x.png","dataUrl":format!("data:image/png;base64,{}", STANDARD.encode(sample(20, 10)))});
        assert_eq!(load(d, &data, &["cap"], false).unwrap().width, 20);
    }
}
