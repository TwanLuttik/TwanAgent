//! Headless TwanAgent. No window. The GUI starts this over SSH and sends prompts.
//!
//! Usage: twanagent-server --serve --data <dir>
//!        twanagent-server --call --project <dir> --data <dir> [--frame <base64>]
//!        twanagent-server --version
//!        twanagent-server ctl <op> [--data <dir>]
//!        twanagent-server github-token set|clear|status [--data <dir>]
//! Frames are length-prefixed JSON on stdin and stdout. See docs/twanagent-server.md.
//! `--serve` stays up, owns the live socket, and runs turns. `--call` answers one store frame.

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use twanagent_service::{key_file, open_server, serve_once, serve_stdio};

fn expand_home(raw: String) -> PathBuf {
    twanagent_service::expand_home(&raw)
}

/// Windows needs the folder before `serve.pid` is written, and an access list of its own.
fn prepare(data: &std::path::Path) {
    if cfg!(windows) {
        if let Err(err) = twanagent_service::ctl::prepare_data(data) {
            eprintln!("{err}");
        }
    }
}

fn main() -> ExitCode {
    if env::args().nth(1).as_deref() == Some("ctl") {
        return ExitCode::from(twanagent_service::ctl::main(env::args().skip(2)));
    }
    #[cfg(debug_assertions)]
    if env::args().nth(1).as_deref() == Some("mobile-demo") {
        return ExitCode::from(twanagent_service::mobile::demo::main(env::args().skip(2)));
    }
    if env::args().nth(1).as_deref() == Some("github-token") {
        return ExitCode::from(twanagent_service::github::main(env::args().skip(2)));
    }
    let mut keepalive = false;
    let mut project = None;
    let mut data = None;
    let mut once = false;
    let mut serve = false;
    let mut frame = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--project" => {
                project = args.next().map(|raw| if cfg!(windows) { expand_home(raw) } else { PathBuf::from(raw) })
            }
            "--data" => data = args.next().map(expand_home),
            "--call" => once = true,
            "--serve" => serve = true,
            "--keepalive" => keepalive = true,
            "--frame" => frame = args.next(),
            "--live" => {
                let data = data.get_or_insert_with(|| expand_home("$HOME/.twanagent".into()));
                prepare(data);
                twanagent_service::github::serve_from(data);
                match twanagent_service::ensure_started(data) {
                    Ok((addr, true)) => {
                        eprintln!("twanagent-server live on {addr}");
                        twanagent_service::shell_env::warm();
                        twanagent_service::captain_runtime::start_server(data);
                    }
                    Ok((addr, false)) => {
                        eprintln!("twanagent-server live on {addr}");
                        return ExitCode::SUCCESS;
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        return ExitCode::from(1);
                    }
                }
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(3600));
                }
            }
            "--version" => {
                println!(
                    "twanagent-server {}",
                    env!("TWANAGENT_SERVER_VERSION_BAKED")
                );
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("unknown argument: {other}");
                return ExitCode::from(2);
            }
        }
    }
    if cfg!(windows) && data.is_none() && (serve || once) {
        data = twanagent_service::ctl::default_data().ok();
    }
    let Some(data) = data else {
        eprintln!("usage: twanagent-server --serve --data <dir>");
        return ExitCode::from(2);
    };
    // One process owns the socket and runs the turns. A second start leaves that process alone.
    if keepalive && twanagent_service::ctl::keepalive_held(&data) {
        return ExitCode::SUCCESS;
    }
    twanagent_service::github::serve_from(&data);
    if serve && project.is_none() {
        prepare(&data);
        match twanagent_service::ensure_started(&data) {
            Ok((addr, true)) => {
                eprintln!("twanagent-server live on {addr}");
                twanagent_service::shell_env::warm();
                let keys = key_file(&data);
                // SSH closes a command's stdin as the command starts. Frames arrive through a
                // fifo, or an inbox folder on Windows, for as long as this process runs.
                if let Err(err) = twanagent_service::serve_resident_here(&data, &keys) {
                    eprintln!("{err}");
                    return ExitCode::from(1);
                }
                return ExitCode::SUCCESS;
            }
            Ok((addr, false)) => {
                eprintln!("twanagent-server live on {addr}");
                return ExitCode::SUCCESS;
            }
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::from(1);
            }
        }
    }
    // `--project /` on Windows would be the root of the current drive.
    if cfg!(windows) && once && project.as_deref().is_none_or(|p| p == std::path::Path::new("/")) {
        project = Some(data.join("scratch"));
    }
    let Some(project) = project else {
        eprintln!("usage: twanagent-server --project <dir> --data <dir>");
        return ExitCode::from(2);
    };
    let service = match open_server(&project, &data) {
        Ok(service) => service,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    };
    // `--call` does not bind the socket and does not run a live turn. A second hub would
    // publish frames no client is connected to.
    let keys = key_file(&data);
    let ran = if once {
        // The SSH session runs this through a shell, so a pipe never reaches this program.
        // The frame arrives as base64 on --frame instead.
        if let Some(encoded) = frame {
            let bytes =
                base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded.trim())
                    .unwrap_or_default();
            twanagent_service::serve_frame(&service, &keys, &bytes)
        } else {
            serve_once(&service, &keys)
        }
    } else {
        serve_stdio(&service, &keys)
    };
    if let Err(err) = ran {
        eprintln!("{err}");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
