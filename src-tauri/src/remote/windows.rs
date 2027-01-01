//! Managing `twanagent-server` on a Windows host.
//!
//! Before the program is there, short PowerShell commands look and stage it. After that
//! everything goes through `twanagent-server ctl`. Call [`ctl`] for any op.

use serde_json::{json, Value};
use twanagent_service::ctl::wire::{self, Reply};

use super::platform::{self, Platform, Shell};
use super::ssh::{ExecResult, SshSession};
use crate::error::{Error, Result};

/// Starting can register a scheduled task and wait for the server.
pub const START_TIMEOUT: u64 = 90;
const EXE: &str = r".twanagent\bin\twanagent-server.exe";
/// cmd.exe refuses longer command lines.
const CMD_LIMIT: usize = 8000;

/// A PowerShell command that needs no quoting in either shell.
pub fn powershell(script: &str) -> Result<String> {
    let body = format!("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';{script}");
    let command = format!("powershell -NoProfile -NonInteractive -EncodedCommand {}", wire::encode_powershell(&body));
    if command.len() > CMD_LIMIT {
        return Err(Error::Other("the Windows command is too long".into()));
    }
    Ok(command)
}

/// Run a program under the user's profile with this command's stdin.
/// `rel` and `args` are fixed, shell-safe words.
fn in_profile(shell: Shell, rel: &str, args: &str) -> String {
    match shell {
        // PowerShell keeps its stdin for itself unless it is piped on.
        Shell::PowerShell => format!("$input | & (Join-Path $env:USERPROFILE {rel}) {args}; exit $LASTEXITCODE"),
        _ => format!("\"%USERPROFILE%\\{rel}\" {args}"),
    }
}

pub fn ctl_command(shell: Shell, op: &str) -> Result<String> {
    let plain = !op.is_empty() && op.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b));
    if !plain {
        return Err(Error::Other("ctl op name is invalid".into()));
    }
    Ok(in_profile(shell, EXE, &format!("ctl {op}")))
}

fn failure(made: &ExecResult, fallback: &str) -> Error {
    if made.timed_out {
        return Error::Other("timed out talking to the Windows machine".into());
    }
    let detail = made.stderr.trim();
    // PowerShell wraps redirected errors in XML.
    if detail.is_empty() || detail.starts_with("#< CLIXML") {
        Error::Other(fallback.into())
    } else {
        Error::Other(detail.chars().take(300).collect())
    }
}

/// `Ok(None)` when nothing that speaks ctl answered.
fn send(session: &dyn SshSession, command: &str, request: &Value, timeout: u64) -> Result<(Option<Reply>, ExecResult)> {
    let made = session.exec_with_stdin(&platform::raw(command, timeout), &wire::encode(request)?, &mut |_| {})?;
    if made.timed_out {
        return Err(failure(&made, ""));
    }
    let bytes = if made.stdout_bytes.is_empty() { made.stdout.as_bytes() } else { &made.stdout_bytes };
    Ok((wire::decode_reply(bytes), made))
}

fn settle(reply: Reply) -> Result<Reply> {
    match (reply.ok, reply.code.as_str()) {
        (true, _) => Ok(reply),
        (_, "unknown_op") => Err(Error::Other(format!("{}. Update the server and try again.", reply.error))),
        (_, "not_found") => Err(Error::NotFound(reply.error)),
        _ => Err(Error::Other(reply.error)),
    }
}

/// Run one ctl op on the installed server. The request travels on stdin only.
pub fn ctl(session: &dyn SshSession, host: Platform, op: &str, request: Value, timeout: u64) -> Result<Reply> {
    match send(session, &ctl_command(host.shell, op)?, &request, timeout)? {
        (Some(reply), _) => settle(reply),
        (None, made) => Err(failure(&made, "twanagent-server is not installed on this Windows machine, or did not answer")),
    }
}

pub fn ctl_text(session: &dyn SshSession, host: Platform, op: &str, request: Value, timeout: u64) -> Result<String> {
    ctl(session, host, op, request, timeout).map(|reply| reply.text)
}

const FACTS: &str = r#"$d=Join-Path $env:USERPROFILE .twanagent;$b=Join-Path $d bin\twanagent-server.exe
$a=(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
$a=@{AMD64='x86_64';ARM64='aarch64'}[$a]
"os Windows";"arch $a";"hostname $env:COMPUTERNAME"
$f=Get-Item -LiteralPath $b -EA 0"#;

/// Looks at the install without running it, writing anything, or reading a token.
fn look_script(trusted: bool) -> String {
    let found = if trusted {
        // Reached only when the program there did not answer ctl.
        r#"if($f){'status broken'}else{'status missing'}
$i=Join-Path $d server-id;if(Test-Path $i){"identity $(([IO.File]::ReadAllText($i)).Trim())"}
if('projects','host.db','provider-keys.json','server-id'|?{Test-Path (Join-Path $d $_)}){'data yes'}
$n=0;foreach($r in 'projects','twanagent\projects'){$n+=@(Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE $r) -Directory -EA 0).Count};"projects $n""#
    } else {
        r#"if(!$f){'status missing'}elseif($f.Length -lt 5000000){'status broken'}else{
$t=[Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($b))
$m=[regex]::Match($t,'twanagent-server ([0-9][0-9A-Za-z.-]*)')
if($m.Success){"status installed $($m.Value)"}else{'status installed unknown'}
$m=[regex]::Match($t,'protocol-version ([0-9]+)');if($m.Success){"protocol $($m.Groups[1])"}}"#
    };
    format!("{FACTS}\n{found}\nexit 0")
}

fn look(session: &dyn SshSession, script: &str) -> Result<String> {
    let made = session.exec_channel(&platform::raw(&powershell(script)?, 30))?;
    if !platform::succeeded(&made) {
        return Err(failure(&made, "PowerShell did not answer on the Windows machine"));
    }
    Ok(made.stdout.replace("\r\n", "\n"))
}

/// The read-only look taken before the host is trusted.
pub fn preview(session: &dyn SshSession) -> Result<String> {
    look(session, &look_script(false))
}

/// Version, pairing hashes, and machine facts in the lines the Unix scripts print.
pub fn status(session: &dyn SshSession, host: Platform) -> Result<String> {
    match send(session, &ctl_command(host.shell, "status")?, &json!({}), 30)? {
        (Some(reply), _) => settle(reply).map(|reply| reply.text),
        (None, _) => look(session, &look_script(true)),
    }
}

/// `(arch, os)` as `uname -m; uname -s` would give them.
pub fn target(session: &dyn SshSession) -> Result<(String, String)> {
    let facts = super::identity::parse_facts(&look(session, &format!("{FACTS}\nexit 0"))?);
    if facts.arch.is_empty() {
        return Err(Error::Other("this Windows machine is not x64 or arm64".into()));
    }
    Ok((facts.arch, facts.os))
}

pub fn require_ctl(bytes: &[u8], version: &str) -> Result<()> {
    if wire::mark_in(bytes).is_some() {
        return Ok(());
    }
    Err(Error::Other(format!(
        "twanagent-server {version} is too old to install on Windows. A newer server build is needed."
    )))
}

/// Reads exactly `len` base64 characters and writes the program they hold.
fn stage_script(name: &str, len: usize) -> String {
    format!(
        r#"$d=Join-Path $env:USERPROFILE .twanagent\bin;[void][IO.Directory]::CreateDirectory($d)
$i=[Console]::OpenStandardInput();$n={len};$b=New-Object byte[] $n;$o=0
while($o -lt $n){{$r=$i.Read($b,$o,$n-$o);if($r -le 0){{break}};$o+=$r}}
if($o -ne $n){{"error copied $o of $n bytes";exit 1}}
[IO.File]::WriteAllBytes((Join-Path $d {name}),[Convert]::FromBase64String([Text.Encoding]::ASCII.GetString($b)))
'staged';exit 0"#
    )
}

/// Stage the program, then let it install itself. Returns the version now installed.
pub fn install(
    session: &dyn SshSession,
    host: Platform,
    bytes: &[u8],
    version: &str,
    on_sent: &mut dyn FnMut(u64),
    on_staged: &mut dyn FnMut(),
) -> Result<String> {
    use sha2::{Digest, Sha256};
    require_ctl(bytes, version)?;
    let payload = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes).into_bytes();
    let name = format!("twanagent-server.stage-{}.exe", uuid::Uuid::new_v4().simple());
    let (wire_len, total) = (payload.len() as u64, bytes.len() as u64);
    let mut stage = powershell(&stage_script(&name, payload.len()))?;
    if host.shell == Shell::PowerShell {
        stage = format!("$input | {stage}; exit $LASTEXITCODE");
    }
    let made = session.exec_with_stdin(
        &platform::raw(&stage, 300),
        &payload,
        &mut |sent| on_sent((sent.saturating_mul(total) / wire_len.max(1)).min(total)),
    )?;
    if !made.stdout.lines().any(|line| line.trim() == "staged") {
        if let Some(why) = made.stdout.lines().find_map(|line| line.trim().strip_prefix("error ")) {
            return Err(Error::Other(why.to_string()));
        }
        return Err(failure(&made, "the copy to the Windows machine did not finish"));
    }
    on_staged();
    let rel = format!(r".twanagent\bin\{name}");
    let request = json!({"version": version, "sha256": hex::encode(Sha256::digest(bytes))});
    let answer = send(session, &in_profile(host.shell, &rel, "ctl install"), &request, 180);
    let _ = powershell(&format!("Remove-Item -LiteralPath (Join-Path $env:USERPROFILE {rel}) -Force -EA 0;exit 0"))
        .and_then(|command| session.exec_channel(&platform::raw(&command, 15)));
    match answer? {
        (Some(reply), _) => Ok(settle(reply)?.data["version"].as_str().unwrap_or("").to_string()),
        (None, made) => Err(Error::Other(format!(
            "twanagent-server {version} cannot run on this machine, so the server there was left alone. {}",
            failure(&made, "It did not start.")
        ))),
    }
}

pub fn start(session: &dyn SshSession, host: Platform) -> Result<()> {
    ctl(session, host, "start", json!({}), START_TIMEOUT).map(|_| ())
}

/// One store frame. `framed` is the length-prefixed `{project, token, frame}` body.
pub fn call(session: &dyn SshSession, host: Platform, framed: &[u8], timeout: u64) -> Result<ExecResult> {
    let (request, _): (Value, usize) = twanagent_service::decode_frame(framed)?;
    let reply = ctl(session, host, "call", request, timeout)?;
    Ok(ExecResult {
        stdout: String::new(),
        stderr: String::new(),
        stdout_bytes: twanagent_service::encode_frame(&reply.data)?,
        exit_code: Some(0),
        timed_out: false,
    })
}

/// Run a Unix script whose success means the host is Unix, or the ctl op on Windows.
pub fn script_or_ctl(
    session: &dyn SshSession,
    script: &str,
    timeout: u64,
    op: &str,
    request: Value,
    ctl_timeout: u64,
) -> Result<ExecResult> {
    platform::either(
        session,
        || session.exec_channel(&platform::raw(script, timeout)),
        |made| made.timed_out || platform::succeeded(made),
        |host| {
            let text = ctl_text(session, host, op, request, ctl_timeout)?;
            Ok(ExecResult {
                stdout_bytes: text.clone().into_bytes(),
                stdout: text,
                stderr: String::new(),
                exit_code: Some(0),
                timed_out: false,
            })
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::platform::testing::FakeHost;
    use crate::remote::{agent_server, identity};

    fn decoded(command: &str) -> String {
        let raw = command.rsplit(' ').next().unwrap();
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw).unwrap();
        String::from_utf16(&bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>()).unwrap()
    }

    fn ok(text: &str, data: Value) -> (i32, Vec<u8>) {
        (0, wire::encode_reply(&Reply { ok: true, text: text.into(), data, ..Reply::default() }).unwrap())
    }

    /// A Windows host whose ctl ops are the real ones.
    fn served(root: std::path::PathBuf) -> FakeHost {
        FakeHost::windows("SSH-2.0-OpenSSH_for_Windows_9.5", Shell::Cmd, move |command, stdin| {
            let Some((_, op)) = command.split_once(" ctl ") else { return (1, vec![]) };
            let request = wire::read_request(&mut &stdin[..]).unwrap();
            let reply = twanagent_service::ctl::answer(&root.join(".twanagent"), &root, op, request);
            (i32::from(!reply.ok), wire::encode_reply(&reply).unwrap())
        })
    }

    #[test]
    fn ctl_output_feeds_the_existing_parsers() {
        let root = tempfile::tempdir().unwrap();
        let host = served(root.path().into());
        let win = platform::detect(&host).unwrap();
        let token = agent_server::new_token();
        ctl(&host, win, "pair", json!({"token": token, "mode": "add"}), 5).unwrap();
        let id = identity::new_identity();
        let said = ctl_text(&host, win, "identity", json!({"fresh": id}), 5).unwrap();
        assert_eq!(identity::parse_identity(&said), id);
        ctl(&host, win, "keys.set", json!({"keys": {"xai": "one"}}), 5).unwrap();
        let copied = ctl_text(&host, win, "keys.set", json!({"keys": {"xai": "two"}}), 5).unwrap();
        assert_eq!(agent_server::parse_replaced_providers(&copied), ["xai"]);
        let text = status(&host, win).unwrap();
        assert_eq!(agent_server::parse_version_check(&text).token_hashes, [identity::token_hash(&token)]);
        let facts = identity::parse_facts(&text);
        assert_eq!((facts.identity, facts.providers), (id, vec!["xai".to_string()]));
        let sample = ctl_text(&host, win, "sample", json!({}), 5).unwrap();
        assert!(crate::remote::machine_card::parse_sample(&sample).is_some());
        assert!(host.commands().iter().all(|command| !command.contains(&token)));

        let framed = twanagent_service::encode_frame(&json!({
            "project": root.path().join("app").to_string_lossy(), "token": token, "frame": {"type": "list_conversations"}
        }))
        .unwrap();
        let made = call(&host, win, &framed, 5).unwrap();
        let (frame, _) = twanagent_service::decode_frame::<twanagent_service::ServerFrame>(&made.stdout_bytes).unwrap();
        assert!(matches!(frame, twanagent_service::ServerFrame::Conversations { .. }));
    }

    #[test]
    fn commands_fit_each_shell() {
        assert_eq!(ctl_command(Shell::Cmd, "status").unwrap(), r#""%USERPROFILE%\.twanagent\bin\twanagent-server.exe" ctl status"#);
        assert!(ctl_command(Shell::PowerShell, "status").unwrap().starts_with("$input | & (Join-Path $env:USERPROFILE "));
        assert!(ctl_command(Shell::Cmd, "status & calc").is_err());
        for script in [look_script(true), look_script(false), stage_script("twanagent-server.stage-0123456789abcdef0123456789abcdef.exe", 99_999_999)] {
            assert!(powershell(&script).unwrap().starts_with("powershell -NoProfile -NonInteractive -EncodedCommand "));
        }
    }

    #[test]
    fn the_preview_runs_and_writes_nothing() {
        let script = look_script(false);
        for banned in ["ctl", "auth-token", "&", "Start-Process", "WriteAll", "Create", "Remove-Item", "Set-"] {
            assert!(!script.contains(banned), "{banned}");
        }
    }

    #[test]
    fn a_missing_program_falls_back_to_looking() {
        let host = FakeHost::windows("", Shell::Cmd, |command, _| {
            if command.starts_with("powershell") {
                (0, b"os Windows\r\narch x86_64\r\nstatus missing\r\n".to_vec())
            } else {
                (1, vec![])
            }
        });
        let text = status(&host, Platform::windows(Shell::Cmd)).unwrap();
        assert!(!agent_server::parse_version_check(&text).installed);
        assert_eq!(target(&host).unwrap(), ("x86_64".into(), "Windows".into()));
    }

    #[test]
    fn install_stages_then_runs_ctl_install() {
        let win = Platform::windows(Shell::Cmd);
        let host = FakeHost::windows("", Shell::Cmd, |command, stdin| {
            if command.contains("ctl install") {
                let request = wire::read_request(&mut &stdin[..]).unwrap();
                assert_eq!(request["sha256"].as_str().unwrap().len(), 64);
                return ok("installed\n", json!({"version": request["version"]}));
            }
            if stdin.is_empty() {
                return (0, vec![]);
            }
            assert!(decoded(command).contains(&format!("$n={};", stdin.len())));
            (0, b"staged\r\n".to_vec())
        });
        assert!(install(&host, win, b"MZ old", "1.0.0", &mut |_| {}, &mut || {}).is_err());
        assert!(host.commands().is_empty());
        let bytes = format!("MZ {}", wire::CTL_MARK).into_bytes();
        let mut staged = false;
        assert_eq!(install(&host, win, &bytes, "1.0.0", &mut |_| {}, &mut || staged = true).unwrap(), "1.0.0");
        assert!(staged);
        assert_eq!(host.commands().len(), 3);
    }
}
