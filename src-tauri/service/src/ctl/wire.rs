//! Framing for `twanagent-server ctl <op>`. Both ends use this file.
//!
//! Request on stdin: eight hex digits giving the body length, then that many bytes of JSON.
//! Reply on stdout: `TWANCTL:` then the same framing and a line break.
//! The digits and the JSON are plain ASCII, so a shell that treats pipes as text, such as
//! Windows PowerShell 5.1, passes them through unchanged. Neither side waits for EOF.

use std::io::Read;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{Error, Result};

pub const CTL_VERSION: u32 = 1;

/// Baked into the program. The desktop refuses a Windows build without it.
pub const CTL_MARK: &str = "twanagent-ctl-version:1;";

/// Large enough for the file contents later ops will carry.
pub const MAX_BODY: usize = 64 * 1024 * 1024;

const REPLY_MARK: &[u8] = b"TWANCTL:";

/// The ctl version a built program carries.
pub fn mark_in(bytes: &[u8]) -> Option<u32> {
    let prefix = b"twanagent-ctl-version:";
    let mut from = 0;
    while let Some(at) = bytes[from..].iter().position(|b| *b == b't') {
        let start = from + at;
        from = start + 1;
        let Some(rest) = bytes[start..].strip_prefix(prefix) else { continue };
        let digits = rest.iter().take(6).take_while(|b| b.is_ascii_digit()).count();
        if digits > 0 && rest.get(digits) == Some(&b';') {
            return std::str::from_utf8(&rest[..digits]).ok()?.parse().ok();
        }
    }
    None
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Reply {
    pub ok: bool,
    /// The lines the matching Unix script prints, for the parsers that already read them.
    pub text: String,
    pub data: Value,
    pub error: String,
    /// `unknown_op`, `bad_request`, `not_found`, or `failed`.
    pub code: String,
}

fn ascii_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let text = serde_json::to_string(value)?;
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_ascii() {
            out.push(ch);
        } else {
            // Outside ASCII only inside strings, where an escape means the same.
            for unit in ch.encode_utf16(&mut [0; 2]) {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    if out.len() > MAX_BODY {
        return Err(Error::Other("ctl message is too large".into()));
    }
    Ok(out.into_bytes())
}

pub fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let body = ascii_json(value)?;
    let mut out = format!("{:08x}", body.len()).into_bytes();
    out.extend(body);
    Ok(out)
}

fn length(header: &[u8]) -> Result<usize> {
    let len = std::str::from_utf8(header)
        .ok()
        .filter(|text| text.len() == 8 && text.bytes().all(|b| b.is_ascii_hexdigit()))
        .and_then(|text| usize::from_str_radix(text, 16).ok())
        .ok_or_else(|| Error::Other("ctl header is invalid".into()))?;
    if len > MAX_BODY {
        return Err(Error::Other("ctl message is too large".into()));
    }
    Ok(len)
}

/// Read exactly one request. A parse error never repeats what was sent.
pub fn read_request(input: &mut impl Read) -> Result<Value> {
    let short = |_| Error::Other("ctl request ended early".into());
    let mut header = [0u8; 8];
    input.read_exact(&mut header[..1]).map_err(short)?;
    // Some shells put a byte order mark or a blank line first.
    while matches!(header[0], 0xef | 0xbb | 0xbf | b'\r' | b'\n' | b' ') {
        input.read_exact(&mut header[..1]).map_err(short)?;
    }
    input.read_exact(&mut header[1..]).map_err(short)?;
    let mut body = vec![0u8; length(&header)?];
    input.read_exact(&mut body).map_err(short)?;
    serde_json::from_slice(&body).map_err(|_| Error::Other("ctl request is not JSON".into()))
}

pub fn encode_reply(reply: &Reply) -> Result<Vec<u8>> {
    let mut out = b"\n".to_vec();
    out.extend_from_slice(REPLY_MARK);
    out.extend(encode(reply)?);
    out.push(b'\n');
    Ok(out)
}

/// The reply in a command's output. `None` when the program did not answer as ctl.
pub fn decode_reply(output: &[u8]) -> Option<Reply> {
    let at = output.windows(REPLY_MARK.len()).position(|w| w == REPLY_MARK)? + REPLY_MARK.len();
    let len = length(output.get(at..at + 8)?).ok()?;
    serde_json::from_slice(output.get(at + 8..at + 8 + len)?).ok()
}

/// The argument for `powershell -EncodedCommand`.
pub fn encode_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_need_no_eof_and_stay_ascii() {
        let value = serde_json::json!({"path": "C:/Users/dév/😀"});
        let mut bytes = encode(&value).unwrap();
        assert!(bytes.is_ascii());
        bytes.extend_from_slice(b"trailing");
        assert_eq!(read_request(&mut bytes.as_slice()).unwrap(), value);
        assert!(read_request(&mut &b"ffffffff"[..]).is_err());
        assert!(read_request(&mut &b"00000010{}"[..]).is_err());
        let err = read_request(&mut &b"00000006secret"[..]).unwrap_err();
        assert!(!err.to_string().contains("secret"));
    }

    #[test]
    fn replies_survive_a_banner() {
        let reply = Reply { ok: true, text: "installed\n".into(), ..Reply::default() };
        let mut out = b"banner\r\n".to_vec();
        out.extend(encode_reply(&reply).unwrap());
        assert_eq!(decode_reply(&out), Some(reply));
        assert_eq!(decode_reply(b"unknown argument: ctl"), None);
    }

    #[test]
    fn the_mark_is_found() {
        assert_eq!(mark_in(format!("xx{CTL_MARK}yy").as_bytes()), Some(CTL_VERSION));
        assert_eq!(mark_in(b"twanagent-ctl-version:"), None);
    }
}
