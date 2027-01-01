use std::fs::{self, File};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::audio::*;
use super::catalog::*;
use super::download::*;
use super::engine::Engine;
use super::text::*;
use super::*;

#[test]
fn embedded_plist_detects_the_microphone_key() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("twanagent");
    let mut macho = vec![0u8; 32 + 72 + 80 + 64];
    macho[0..4].copy_from_slice(&0xFEEDFACFu32.to_le_bytes());
    macho[16..20].copy_from_slice(&1u32.to_le_bytes());
    let cmd_at = 32;
    macho[cmd_at..cmd_at + 4].copy_from_slice(&0x19u32.to_le_bytes());
    macho[cmd_at + 4..cmd_at + 8].copy_from_slice(&(72 + 80u32).to_le_bytes());
    macho[cmd_at + 8..cmd_at + 14].copy_from_slice(b"__TEXT");
    macho[cmd_at + 64..cmd_at + 68].copy_from_slice(&1u32.to_le_bytes());
    let sect = cmd_at + 72;
    macho[sect..sect + 12].copy_from_slice(b"__info_plist");
    let blob = b"<?xml NSMicrophoneUsageDescription </plist>";
    let fileoff = (sect + 80) as u32;
    macho[sect + 40..sect + 48].copy_from_slice(&(blob.len() as u64).to_le_bytes());
    macho[sect + 48..sect + 52].copy_from_slice(&fileoff.to_le_bytes());
    let start = fileoff as usize;
    macho.resize(start + blob.len(), 0);
    macho[start..start + blob.len()].copy_from_slice(blob);
    fs::write(&path, &macho).unwrap();
    assert!(mic::embedded_plist_has_microphone(&path));
    macho[start..start + blob.len()].fill(b' ');
    fs::write(&path, &macho).unwrap();
    assert!(!mic::embedded_plist_has_microphone(&path));
}

#[test]
fn catalog_pins_every_file_and_keeps_old_ids() {
    assert_eq!(normalize_model_id(""), "parakeet-en");
    assert_eq!(normalize_model_id("nope"), "parakeet-en");
    assert_eq!(SPEECH_MODELS[0].id, DEFAULT_ID);
    for id in ["tiny.en", "base.en", "small.en", "tiny", "base", "small"] {
        assert_eq!(catalog_model(id).unwrap().file, format!("ggml-{id}.bin"));
    }
    let hex = |s: &str, len| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit());
    for model in SPEECH_MODELS {
        assert!(hex(model.sha256, 64) && hex(model.revision, 40), "{}", model.id);
        assert!(!model.file.contains(['/', '\\']));
        assert!(download_url(model).contains(model.revision));
    }
}

#[test]
fn model_path_stays_inside_the_speech_dir() {
    let data = tempfile::tempdir().unwrap();
    let path = model_path(data.path(), "tiny.en").unwrap();
    assert_eq!(path, data.path().join("speech").join("ggml-tiny.en.bin"));
    assert!(model_path(data.path(), "../escape").is_err());
    assert!(model_path(data.path(), "tiny.en/../../x").is_err());
}

#[test]
fn status_is_missing_partial_or_ready() {
    let data = tempfile::tempdir().unwrap();
    assert_eq!(model_status(data.path(), "tiny.en").unwrap(), ModelStatus::Missing);
    let path = model_path(data.path(), "tiny.en").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(partial_path(&path), b"part").unwrap();
    assert_eq!(model_status(data.path(), "tiny.en").unwrap(), ModelStatus::Partial);
    fs::write(&path, [0u8; 32]).unwrap();
    assert_eq!(model_status(data.path(), "tiny.en").unwrap(), ModelStatus::Partial);
    fs::remove_file(partial_path(&path)).unwrap();
    assert_eq!(status_for(&path, 32).unwrap(), ModelStatus::Ready);
}

#[test]
fn huggingface_hosts_are_the_only_redirects() {
    assert!(host_allowed("huggingface.co"));
    assert!(host_allowed("cdn-lfs.huggingface.co"));
    assert!(host_allowed("us.aws.cdn.hf.co"));
    assert!(host_allowed("cas-server.xethub.hf.co"));
    assert!(!host_allowed("evil.example"));
    assert!(!host_allowed("huggingface.co.evil.com"));
    assert!(!host_allowed("hf.co.evil.com"));
}

#[test]
fn downloads_resume_only_from_the_right_byte() {
    assert!(continues_from(206, Some("bytes 100-999/1000"), 100));
    assert!(!continues_from(206, Some("bytes 0-999/1000"), 100));
    assert!(!continues_from(200, None, 100));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("f");
    fs::write(&path, b"abc").unwrap();
    assert_eq!(
        sha256_of(&path).unwrap(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn removing_a_model_clears_its_files() {
    let data = tempfile::tempdir().unwrap();
    let path = model_path(data.path(), "base").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(partial_path(&path), b"part").unwrap();
    assert_eq!(model_info(data.path(), "base").unwrap().stored, 4);
    remove_model(data.path(), "base").unwrap();
    remove_model(data.path(), "base").unwrap();
    assert_eq!(model_status(data.path(), "base").unwrap(), ModelStatus::Missing);
}

#[test]
fn a_missing_choice_falls_back_to_a_downloaded_model() {
    let data = tempfile::tempdir().unwrap();
    let model = catalog_model("tiny").unwrap();
    let path = model_path(data.path(), model.id).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    File::create(&path).unwrap().set_len(model.bytes).unwrap();
    assert_eq!(usable_model(data.path(), "tiny.en").unwrap().id, "tiny");
}

#[test]
fn transcript_cleanup_drops_marks_and_blank_audio() {
    assert_eq!(clean_transcript("[00:00:00.000 --> 00:00:01.000] hello   there"), "hello there");
    assert_eq!(clean_transcript("[BLANK_AUDIO]"), "");
    assert_eq!(clean_transcript("(blank audio)"), "");
    assert_eq!(clean_transcript("  "), "");
    assert_eq!(clean_transcript("[MUSIC] hello [ Silence ]"), "hello");
    assert_eq!(clean_transcript("(upbeat music)"), "");
    assert_eq!(clean_transcript("*coughs*"), "");
    assert_eq!(clean_transcript(" . "), "");
    assert_eq!(clean_transcript("Call it (twice)."), "Call it (twice).");
    assert_eq!(clean_transcript("items[0]"), "items[0]");
}

#[test]
fn decode_reads_a_generated_wav() {
    let wav = wav_bytes(16_000, &[0.0, 0.25, -0.25, 0.5]);
    let pcm = decode_to_pcm(&wav, "dictation.wav").unwrap();
    assert_eq!(pcm.len(), 4);
    assert!((pcm[1] - 0.25).abs() < 0.02);
    assert!(decode_to_pcm(&[], "dictation.wav").is_err());
    assert!(decode_to_pcm(&wav, "dictation.webm").is_err());
    let pcm = decode_to_pcm(&wav_bytes(48_000, &vec![0.1; 48_000]), "a.wav").unwrap();
    assert_eq!(pcm.len(), 16_000);
}

#[test]
fn decode_rejects_a_clip_over_five_minutes() {
    let wav = wav_bytes(16_000, &vec![0f32; 16_000 * 311]);
    let err = decode_to_pcm(&wav, "long.wav").unwrap_err();
    assert!(err.to_string().contains("5 minutes"));
}

#[test]
fn resampling_in_pieces_matches_one_pass() {
    let input: Vec<f32> = (0..20_000).map(|i| (i as f32 * 0.01).sin()).collect();
    for from in [8_000, 44_100, 48_000] {
        let run = |step: usize| {
            let mut r = Resampler::new(from, 16_000);
            let mut out = Vec::new();
            input.chunks(step).for_each(|c| r.push(c, &mut out));
            r.finish(&mut out);
            out
        };
        let whole = run(input.len());
        assert_eq!(whole, run(333));
        assert!((whole.len() as i64 - 20_000 * 16_000 / from as i64).abs() <= 2);
    }
}

fn tone(seconds: f32, level: f32) -> Vec<f32> {
    (0..(seconds * 16_000.0) as usize).map(|i| (i as f32 * 0.1).sin() * level).collect()
}

#[test]
fn clips_lose_silence_and_gain_volume() {
    assert!(prepare_clip(&vec![0.0; 32_000]).is_none());
    let mut pcm = vec![0.0f32; 16_000 * 6];
    pcm[32_000..64_000].copy_from_slice(&tone(2.0, 0.1));
    let clip = prepare_clip(&pcm).unwrap();
    assert!(clip.len() > 32_000 && clip.len() < 48_000);
    assert!(clip.iter().any(|s| *s > 0.6));
    assert!(prepare_clip(&pcm[32_000..36_000]).unwrap().len() >= 16_000);
    assert!(prepare_piece(&tone(2.0, 0.005), 0.2).is_none());
}

#[test]
fn long_audio_is_cut_at_pauses() {
    let mut pcm = tone(8.0, 0.3);
    pcm.extend(vec![0.0; 16_000]);
    pcm.extend(tone(3.0, 0.3));
    let mut cutter = PauseCutter::default();
    assert!(cutter.next(&pcm[..16_000 * 5], engine::MAX_PIECE).is_none());
    let cut = cutter.next(&pcm, engine::MAX_PIECE).unwrap();
    assert!(cut.end > 16_000 * 8 && cut.end < 16_000 * 9);
    assert_eq!(cutter.open_at(), cut.end);
    assert!(cutter.next(&pcm, engine::MAX_PIECE).is_none());

    let long = tone(70.0, 0.3);
    let parts = pieces(&long, engine::MAX_PIECE);
    assert!(parts.len() >= 3);
    assert!(parts.iter().all(|p| p.len() <= engine::MAX_PIECE));
    assert_eq!(parts.last().unwrap().end, long.len());
    let forced = PauseCutter::default().next(&long, engine::MAX_PIECE).unwrap();
    assert!(forced.end <= engine::MAX_PIECE);
}

#[test]
fn language_and_vocabulary_settings() {
    let multi = catalog_model("base").unwrap();
    assert_eq!(language_for(multi, "nl").as_deref(), Some("nl"));
    assert_eq!(language_for(multi, "auto"), None);
    assert_eq!(language_for(multi, "nonsense"), None);
    assert_eq!(language_for(catalog_model("base.en").unwrap(), "nl").as_deref(), Some("en"));
    assert_eq!(language_for(catalog_model("parakeet-v3").unwrap(), "nl"), None);
    assert_eq!(language_for(catalog_model("qwen3-asr").unwrap(), "uk"), None);

    let terms = vocabulary_terms("Tauri\n TwanAgent ,,tauri,<|x|>".split([',', '\n']), 600, &[]);
    assert_eq!(terms, ["Tauri", "TwanAgent", "x"]);
    assert!(echoes_terms("Tauri, TwanAgent, x.", &terms));
    assert!(!echoes_terms("Open Tauri now please", &terms));
    let options = SpeechOptions { vocabulary: terms, ..Default::default() }
        .with_context(&["tauri".into(), "useDictation".into()]);
    assert_eq!(options.context, ["useDictation"]);
}

#[test]
fn transcribe_without_a_model_asks_for_a_download() {
    let data = tempfile::tempdir().unwrap();
    let err = transcribe_pcm(&Engine::default(), data.path(), vec![0.1, 0.2], &[]).unwrap_err();
    assert_eq!(err.to_string(), "Download a voice model in Settings.");
}

#[test]
fn pushes_carry_their_stream() {
    let body = [2u8, b'a', b'b', 0x00, 0x40];
    let (id, pcm) = split_push(&body).unwrap();
    assert_eq!(id, "ab");
    assert_eq!(pcm_from_bytes(pcm), [0.5]);
    assert!(split_push(&[9, 1]).is_none());
    let listed = InvokeBody::Json(serde_json::json!([1, 2, 255]));
    assert_eq!(raw_body(&listed).unwrap().as_ref(), [1, 2, 255]);
    assert!(Engine::default().push("gone", &[0.0]).is_err());
}

#[test]
fn history_keeps_a_week() {
    let data = tempfile::tempdir().unwrap();
    let day = 24 * 60 * 60 * 1000;
    history::add(data.path(), "old", "old", 0).unwrap();
    history::add(data.path(), "New.", "um new", 9 * day).unwrap();
    history::add(data.path(), "  ", "", 9 * day).unwrap();
    let rows = history::list(data.path(), 9 * day).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].text.as_str(), rows[0].raw.as_str()), ("New.", "um new"));
    history::add(data.path(), "two", "two", 9 * day).unwrap();
    history::remove(data.path(), Some(rows[0].id)).unwrap();
    assert_eq!(history::list(data.path(), 9 * day).unwrap().len(), 1);
    history::remove(data.path(), None).unwrap();
    assert!(history::list(data.path(), 9 * day).unwrap().is_empty());
}

#[test]
fn rewrites_that_ramble_are_refused() {
    let said = "so um can you please fix the login button on the settings page";
    assert_eq!(
        rewrite::accept(said, "<dictation>\nFix the login button on the settings page.\n</dictation>").as_deref(),
        Some("Fix the login button on the settings page.")
    );
    assert!(rewrite::accept(said, "").is_none());
    assert!(rewrite::accept(said, "Sure.").is_none());
    assert!(rewrite::accept(said, &said.repeat(5)).is_none());
}

#[test]
fn a_rewrite_round_offers_no_tools() {
    use crate::workspace::chat::{drop_empty_tools, merge_tools, no_tools_marker};
    let tools = merge_tools(serde_json::json!([{ "function": { "name": "read_file" } }]), &[no_tools_marker()]);
    assert_eq!(tools, serde_json::json!([]));
    let mut body = serde_json::json!({ "tools": [], "tool_choice": "auto", "model": "m" });
    drop_empty_tools(&mut body);
    assert_eq!(body, serde_json::json!({ "model": "m" }));
}

#[test]
fn file_transcripts_group_into_paragraphs() {
    let mut one = file::Paragraphs::default();
    one.push(0, "Hello.");
    one.push(25_000, "Again.");
    assert_eq!(one.finish(), "Hello. Again.");
    let mut many = file::Paragraphs::default();
    many.push(0, "Hello.");
    many.push(75_000, "Later.");
    assert_eq!(many.finish(), "[0:00] Hello.\n\n[1:15] Later.");
    assert_eq!(file::stamp(3_725_000), "[1:02:05]");
}

#[test]
fn only_the_real_hex_is_offered() {
    assert!(hex::belongs_to_hex(Path::new("/Applications/Hex.app/Contents/MacOS/hex")));
    assert!(hex::belongs_to_hex(Path::new(r"C:\Users\<user>\AppData\Roaming\hex\bin\hex.com")));
    assert!(!hex::belongs_to_hex(Path::new("/opt/homebrew/bin/hex")));
}

/// TWANAGENT_SPEECH_DIR=<folder holding speech/> TWANAGENT_SPEECH_WAV=<file>
/// cargo test --lib -- --ignored --nocapture speak_a_sample
#[test]
#[ignore]
fn speak_a_sample() {
    let dir = PathBuf::from(std::env::var("TWANAGENT_SPEECH_DIR").unwrap());
    let wav = PathBuf::from(std::env::var("TWANAGENT_SPEECH_WAV").unwrap());
    let words = std::env::var("TWANAGENT_SPEECH_WORDS").unwrap_or_default();
    let pcm = decode_to_pcm(&fs::read(&wav).unwrap(), "a.wav").unwrap();
    let engine = Engine::default();
    for model in SPEECH_MODELS {
        if model_status(&dir, model.id).unwrap() != ModelStatus::Ready {
            continue;
        }
        let job = |vocabulary: Vec<String>| Job {
            data_dir: dir.clone(),
            model,
            options: SpeechOptions { vocabulary, ..Default::default() },
        };
        let terms = vocabulary_terms(words.split(','), 600, &[]);
        let began = Instant::now();
        engine.prepare(job(vec![])).unwrap();
        println!("{} loaded in {:?}", model.id, began.elapsed());
        let began = Instant::now();
        let heard = engine.run(job(terms.clone()), pcm.clone(), 0.0, CancelToken::new()).unwrap();
        println!("  whole {:?} [{}]: {}", began.elapsed(), heard.language, heard.text);
        assert!(!heard.text.is_empty());

        for vocabulary in [vec![], vec!["TwanAgent".to_string()]] {
            let seen = Arc::new(Mutex::new(0));
            let count = seen.clone();
            engine
                .listen("t".into(), job(vocabulary.clone()), Box::new(move |_, _| *count.lock().unwrap() += 1))
                .unwrap();
            for chunk in pcm.chunks(3200) {
                engine.push("t", chunk).unwrap();
                std::thread::sleep(Duration::from_millis(60));
            }
            std::thread::sleep(Duration::from_millis(500));
            let began = Instant::now();
            let heard = engine.finish("t").unwrap();
            println!(
                "  live {:?} after {:?} with {} previews: {}",
                vocabulary,
                began.elapsed(),
                seen.lock().unwrap(),
                heard.text
            );
            assert!(!heard.text.is_empty());
        }
        let file = file::transcribe_file(&engine, job(vec![]), &wav, &CancelToken::new(), |_, _| {}).unwrap();
        assert!(!file.text.is_empty());
    }
    engine.shutdown();
}

/// TWANAGENT_SPEECH_FILES=<folder> cargo test --lib -- --ignored --nocapture decode_samples
#[test]
#[ignore]
fn decode_samples() {
    for entry in fs::read_dir(std::env::var("TWANAGENT_SPEECH_FILES").unwrap()).unwrap() {
        let path = entry.unwrap().path();
        let mut reader = AudioReader::file(&path).unwrap();
        let mut pcm = Vec::new();
        reader.fill(&mut pcm, usize::MAX).unwrap();
        println!("{}: {} ms read, {} ms stated", path.display(), pcm.len() / 16, reader.total_ms);
        assert!(pcm.len() > RATE);
    }
}

fn wav_bytes(rate: u32, samples: &[f32]) -> Vec<u8> {
    let mut body = Vec::new();
    for sample in samples {
        let value = (sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
        body.extend_from_slice(&value.to_le_bytes());
    }
    let data_len = body.len() as u32;
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend(body);
    out
}
