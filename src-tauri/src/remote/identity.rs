//! Who a TwanAgent server is, apart from the address it answers on.
//!
//! `~/.twanagent/server-id` on the machine holds a random id. This desktop writes it over SSH,
//! so servers built before the id existed get one too. It is not a secret and grants nothing.
//! The pairing token still decides whether this desktop may talk to the server.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use super::agent_server::{self, AgentServer, ServerInstallStatus};
use super::config::{self, Machine, NewMachine};
use super::ssh::{self, KnownHost, KnownHosts};
use crate::error::{Error, Result};

pub fn new_identity() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn valid_identity(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Read-only facts about the machine. Runs before the version check, whose hash step exits.
pub fn facts_script() -> String {
    let script = format!(
        r#"d="$HOME/.twanagent"
printf 'os %s\n' "$(uname -s 2>/dev/null)"
printf 'arch %s\n' "$(uname -m 2>/dev/null)"
name=$(scutil --get ComputerName 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)
printf 'hostname %s\n' "$name"
if [ -f "$d/server-id" ]; then printf 'identity %s\n' "$(head -c 64 "$d/server-id" | tr -cd '0-9a-f')"; fi
running=no
pid=$(tr -cd '0-9' 2>/dev/null < "$d/serve.pid" || true)
if [ -n "$pid" ] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'twanagent-server'; then running=yes; fi
if [ "$running" = no ] && ps -A -o command= 2>/dev/null | grep -F "$d/bin/twanagent-server --serve" | grep -vq grep; then running=yes; fi
if [ "$running" = no ]; then
  for p in $(lsof -nP -tiTCP:{port} -sTCP:LISTEN 2>/dev/null); do
    if ps -p "$p" -o command= 2>/dev/null | grep -q 'twanagent-server'; then running=yes; fi
  done
fi
printf 'running %s\n' "$running"
for f in projects host.db provider-keys.json serve.pid server-id; do
  if [ -e "$d/$f" ]; then echo 'data yes'; break; fi
done
other=$(command -v twanagent-server 2>/dev/null || true)
if [ -z "$other" ] && [ -f "$HOME/.local/bin/twanagent-server" ]; then other="$HOME/.local/bin/twanagent-server"; fi
if [ -n "$other" ] && [ ! "$other" -ef "$d/bin/twanagent-server" ]; then printf 'elsewhere %s\n' "$other"; fi
count=0
for root in "$HOME/projects" "$HOME/twanagent/projects"; do
  for p in "$root"/*; do
    if [ -d "$p" ] && [ ! -L "$p" ]; then count=$((count+1)); fi
  done
done
printf 'projects %s\n' "$count"
if [ -s "$d/provider-keys.json" ]; then
  for k in xai anthropic minimax openai deepseek; do
    if tr -d '\n' < "$d/provider-keys.json" | grep -Eq "\"$k\"[[:space:]]*:[[:space:]]*\"[^\"]+\""; then printf 'provider %s\n' "$k"; fi
  done
fi
exit 0"#,
        port = twanagent_service::LIVE_PORT
    );
    format!("sh -c {}", ssh::shell_single_quote(&script))
}

/// Write `fresh` unless the machine already has an id. Prints the id that won, so two desktops agree.
pub fn ensure_identity_script(fresh: &str) -> Result<String> {
    if !valid_identity(fresh) {
        return Err(Error::Other("server identity is invalid".into()));
    }
    let script = format!(
        r#"d="$HOME/.twanagent"; f="$d/server-id"
mkdir -p "$d" || exit 1
have=$(head -c 64 "$f" 2>/dev/null | tr -cd '0-9a-f')
if [ "${{#have}}" != 32 ]; then
  rm -f "$f"
  (umask 077; set -C; printf '%s\n' '{fresh}' > "$f") 2>/dev/null || true
fi
printf 'identity %s\n' "$(head -c 64 "$f" | tr -cd '0-9a-f')""#
    );
    Ok(format!("sh -c {}", ssh::shell_single_quote(&script)))
}

fn field<'a>(stdout: &'a str, key: &str) -> &'a str {
    stdout
        .lines()
        .find_map(|line| line.trim().strip_prefix(key)?.strip_prefix(' '))
        .unwrap_or("")
        .trim()
}

fn clean(value: &str, max: usize) -> String {
    value.chars().filter(|c| !c.is_control()).take(max).collect()
}

pub fn parse_identity(stdout: &str) -> String {
    let id = field(stdout, "identity");
    if valid_identity(id) {
        id.to_string()
    } else {
        String::new()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Facts {
    pub os: String,
    pub arch: String,
    pub hostname: String,
    pub identity: String,
    pub running: bool,
    pub has_data: bool,
    pub elsewhere: String,
    pub projects: u32,
    pub providers: Vec<String>,
}

pub fn parse_facts(stdout: &str) -> Facts {
    let providers: Vec<&str> = stdout
        .lines()
        .filter_map(|line| line.trim().strip_prefix("provider "))
        .collect();
    Facts {
        os: clean(field(stdout, "os"), 40),
        arch: clean(field(stdout, "arch"), 40),
        hostname: clean(field(stdout, "hostname").trim_end_matches(".local"), 80),
        identity: parse_identity(stdout),
        running: field(stdout, "running") == "yes",
        has_data: field(stdout, "data") == "yes",
        elsewhere: clean(field(stdout, "elsewhere"), 200),
        projects: field(stdout, "projects").parse().unwrap_or(0),
        providers: agent_server::parse_provider_keys(Some(&providers.join(","))),
    }
}

pub fn is_broken(version_stdout: &str) -> bool {
    field(version_stdout, "status") == "broken"
}

/// One word for what was found on the machine.
pub fn presence(status: &ServerInstallStatus, broken: bool, facts: &Facts) -> &'static str {
    if status.installed {
        if facts.running {
            "running"
        } else {
            "stopped"
        }
    } else if broken {
        "broken"
    } else if facts.running || !facts.elsewhere.is_empty() {
        // Found outside `~/.twanagent/bin`, which is the only place the app runs it from.
        "elsewhere"
    } else if facts.has_data || status.paired {
        "leftover"
    } else {
        "missing"
    }
}

pub fn saved_identity(conn: &Connection, server_id: &str) -> Result<String> {
    Ok(conn
        .query_row(
            "SELECT identity FROM agent_server_identity WHERE server_id = ?1",
            [server_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_default())
}

pub fn remember_identity(conn: &Connection, server_id: &str, identity: &str) -> Result<()> {
    if !valid_identity(identity) {
        conn.execute("DELETE FROM agent_server_identity WHERE server_id = ?1", [server_id])?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO agent_server_identity (server_id, identity) VALUES (?1, ?2)
         ON CONFLICT(server_id) DO UPDATE SET identity = excluded.identity",
        params![server_id, identity],
    )?;
    Ok(())
}

pub fn token_hash(token: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(token.trim().as_bytes()))
}

/// Every OrbStack machine answers through one SSH proxy, so its host key names no single machine.
pub fn shared_host_key(host: &str) -> bool {
    host.ends_with("@orb")
}

pub fn same_host_key(a: &KnownHost, b: &KnownHost) -> bool {
    !shared_host_key(&a.host) && !shared_host_key(&b.host) && ssh::presented_key_is_trusted(Some(a), b)
}

/// What this desktop remembers about one saved server.
#[derive(Debug, Clone)]
pub struct Remembered {
    pub server: AgentServer,
    pub identity: String,
    /// SHA-256 of this desktop's pairing token. Empty when there is none.
    pub token_hash: String,
    pub host_key: Option<KnownHost>,
}

/// What answered at the address being checked.
#[derive(Debug, Clone)]
pub struct Seen {
    pub user: String,
    pub identity: String,
    pub token_hashes: Vec<String>,
    pub host_key: KnownHost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Evidence {
    /// The id stored in `~/.twanagent` is the one saved here.
    Identity,
    /// This desktop's pairing token is on the machine.
    Pairing,
    /// Only the SSH host key and login match.
    HostKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Same(Evidence),
    Different,
    Unknown,
}

impl Seen {
    pub fn holds(&self, hash: &str) -> bool {
        !hash.is_empty() && self.token_hashes.iter().any(|seen| seen.eq_ignore_ascii_case(hash))
    }

    pub fn at(&self, server: &AgentServer) -> bool {
        server.host.eq_ignore_ascii_case(&self.host_key.host) && server.port == self.host_key.port
    }
}

pub fn compare(saved: &Remembered, seen: &Seen) -> Verdict {
    let both_ids = !saved.identity.is_empty() && !seen.identity.is_empty();
    if both_ids && saved.identity == seen.identity {
        return Verdict::Same(Evidence::Identity);
    }
    // Servers saved before ids existed are recognized by the token this desktop left there.
    if seen.holds(&saved.token_hash) {
        return Verdict::Same(Evidence::Pairing);
    }
    if both_ids {
        return Verdict::Different;
    }
    if !saved.token_hash.is_empty() && !seen.token_hashes.is_empty() {
        return Verdict::Different;
    }
    let key_matches = saved
        .host_key
        .as_ref()
        .is_some_and(|key| same_host_key(key, &seen.host_key));
    if key_matches && saved.server.user == seen.user {
        return Verdict::Same(Evidence::HostKey);
    }
    if saved.token_hash.is_empty() && saved.identity.is_empty() {
        return Verdict::Unknown;
    }
    Verdict::Different
}

/// The saved server this machine is. One already at this address wins over a second entry for it.
pub fn recognize<'a>(saved: &'a [Remembered], seen: &Seen) -> Option<(&'a Remembered, Evidence)> {
    saved
        .iter()
        .filter_map(|row| match compare(row, seen) {
            Verdict::Same(evidence) => Some((row, evidence)),
            _ => None,
        })
        .min_by_key(|(row, evidence)| {
            let rank = match evidence {
                Evidence::Identity | Evidence::Pairing => 0,
                Evidence::HostKey => 1,
            };
            (rank, !seen.at(&row.server))
        })
}

/// Saved servers whose trusted host key is the one presented here.
pub fn servers_with_host_key<'a>(
    known: &KnownHosts,
    servers: &'a [AgentServer],
    presented: &KnownHost,
) -> Vec<&'a AgentServer> {
    servers
        .iter()
        .filter(|server| {
            known
                .find(&server.host, server.port)
                .is_some_and(|key| same_host_key(key, presented))
        })
        .collect()
}

/// Moving a saved server needs a yes from the user unless it is clearly the same one.
pub fn needs_confirmation(verdict: Verdict, unchanged: bool) -> bool {
    match verdict {
        Verdict::Same(_) => false,
        Verdict::Unknown => !unchanged,
        Verdict::Different => true,
    }
}

pub fn address_name(host: &str, port: u16) -> String {
    let name = if port == 22 { host.to_string() } else { format!("{host}:{port}") };
    name.chars().take(80).collect()
}

/// A machine name no other row uses. Names are unique, and a lookup by name must not hit another login.
pub fn free_machine_name(conn: &Connection, host: &str, port: u16, own_id: &str) -> Result<String> {
    let base = address_name(host, port);
    for n in 1..100 {
        let name = if n == 1 {
            base.clone()
        } else {
            format!("{} ({n})", base.chars().take(74).collect::<String>())
        };
        match config::machine_by_name(conn, &name)? {
            Some(other) if other.id != own_id => continue,
            _ => return Ok(name),
        }
    }
    Err(Error::Conflict(format!("{base} already exists")))
}

pub struct Moved {
    pub machine: Machine,
    /// Logins folded into `machine`. Their sessions and secrets can go.
    pub absorbed: Vec<Machine>,
}

/// Point a saved server at another address. Its id and its machine id stay, so projects,
/// chats, and usage that hang off them follow.
pub fn move_server(
    conn: &Connection,
    server: &AgentServer,
    current: Option<&Machine>,
    mut login: NewMachine,
    keep_secret: bool,
) -> Result<Moved> {
    let host = config::validate_host(&login.host)?;
    let port = config::validate_port(login.port)?;
    if let Some(other) = agent_server::server_by_host(conn, &host, port)? {
        if other.id != server.id {
            return Err(Error::Conflict(format!(
                "{host} is already saved as {}. Remove that one or move it first.",
                other.name
            )));
        }
    }
    let tx = conn.unchecked_transaction()?;
    let own_id = current.map(|row| row.id.as_str()).unwrap_or("");
    let absorbed: Vec<Machine> = config::list_machines(&tx)?
        .into_iter()
        .filter(|row| row.id != own_id && row.host.eq_ignore_ascii_case(&host) && row.port == port)
        .collect();
    let (machine, absorbed) = match current {
        Some(current) => {
            for other in &absorbed {
                tx.execute(
                    "UPDATE remote_projects SET machine_id = ?1 WHERE machine_id = ?2",
                    params![current.id, other.id],
                )?;
                config::delete_machine(&tx, &other.id)?;
            }
            let derived = current.name.eq_ignore_ascii_case(&current.host)
                || current.name.eq_ignore_ascii_case(&address_name(&current.host, current.port));
            login.name = if derived {
                free_machine_name(&tx, &host, port, &current.id)?
            } else {
                current.name.clone()
            };
            (config::update_machine(&tx, current, login, keep_secret)?, absorbed)
        }
        None => {
            // The server lost its login. Adopt the one at this address, or make one.
            let machine = match absorbed.first() {
                Some(existing) => {
                    login.name = existing.name.clone();
                    config::update_machine(&tx, existing, login, keep_secret)?
                }
                None => {
                    login.name = free_machine_name(&tx, &host, port, "")?;
                    config::insert_machine(&tx, login)?
                }
            };
            (machine, Vec::new())
        }
    };
    // A label that was only the old address would be wrong now.
    let name = if server.name.eq_ignore_ascii_case(&server.host) {
        machine.host.clone()
    } else {
        server.name.clone()
    };
    tx.execute(
        "UPDATE agent_servers SET name = ?1, user = ?2, host = ?3, port = ?4, machine_id = ?5 WHERE id = ?6",
        params![name, machine.user, machine.host, machine.port as i64, machine.id, server.id],
    )?;
    tx.commit()?;
    Ok(Moved { machine, absorbed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::agent_server::NewAgentServer;
    use crate::remote::config::AuthMethod;

    const ID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ID_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn key(host: &str, print: &str) -> KnownHost {
        KnownHost {
            host: host.into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: format!("SHA256:{print}"),
        }
    }

    fn server(id: &str, host: &str) -> AgentServer {
        AgentServer {
            id: id.into(),
            name: id.into(),
            user: "dev".into(),
            host: host.into(),
            port: 22,
            machine_id: None,
            installed_at: String::new(),
            paired: true,
        }
    }

    fn remembered(identity: &str, hash: &str) -> Remembered {
        Remembered {
            server: server("one", "192.0.2.10"),
            identity: identity.into(),
            token_hash: hash.into(),
            host_key: Some(key("192.0.2.10", "one")),
        }
    }

    fn seen(identity: &str, hashes: &[&str], print: &str) -> Seen {
        Seen {
            user: "dev".into(),
            identity: identity.into(),
            token_hashes: hashes.iter().map(|h| h.to_string()).collect(),
            host_key: key("192.0.2.20", print),
        }
    }

    #[test]
    fn a_server_is_recognized_at_a_new_address() {
        let saved = [remembered(ID_A, "h1")];
        let (row, evidence) = recognize(&saved, &seen(ID_A, &[], "other")).unwrap();
        assert_eq!(row.server.id, "one");
        assert_eq!(evidence, Evidence::Identity);
        // Saved before ids existed, and moved before one could be written.
        assert_eq!(compare(&remembered("", "h1"), &seen("", &["h1"], "x")), Verdict::Same(Evidence::Pairing));
        assert_eq!(compare(&remembered("", ""), &seen("", &[], "one")), Verdict::Same(Evidence::HostKey));
    }

    #[test]
    fn a_different_server_is_not_recognized() {
        assert_eq!(compare(&remembered(ID_A, "h1"), &seen(ID_B, &["h2"], "one")), Verdict::Different);
        assert_eq!(compare(&remembered("", "h1"), &seen("", &["h2"], "one")), Verdict::Different);
        assert_eq!(compare(&remembered("", "h1"), &seen("", &[], "x")), Verdict::Different);
        assert_eq!(compare(&remembered("", ""), &seen("", &[], "x")), Verdict::Unknown);
        let mut other_user = seen("", &[], "one");
        other_user.user = "root".into();
        assert_eq!(compare(&remembered("", ""), &other_user), Verdict::Unknown);
        assert!(!same_host_key(&key("a@orb", "k"), &key("b@orb", "k")));
        assert!(needs_confirmation(Verdict::Different, true));
        assert!(needs_confirmation(Verdict::Unknown, false));
        assert!(!needs_confirmation(Verdict::Unknown, true));
        assert!(!needs_confirmation(Verdict::Same(Evidence::Pairing), false));
    }

    #[test]
    fn the_entry_at_this_address_wins() {
        let first = remembered(ID_A, "h1");
        let mut second = remembered(ID_A, "h2");
        second.server = server("two", "192.0.2.20");
        let saved = [first, second];
        assert_eq!(recognize(&saved, &seen(ID_A, &[], "x")).unwrap().0.server.id, "two");
    }

    #[test]
    fn presence_names_what_was_found() {
        let installed = agent_server::parse_version_check("status installed twanagent-server 1.0.0\n");
        let missing = agent_server::parse_version_check("status missing\n");
        let up = parse_facts(&format!("os Darwin\narch arm64\nhostname box.local\nidentity {ID_A}\nrunning yes\ndata yes\nprojects 3\nprovider xai\nprovider nope\n"));
        assert_eq!(up.hostname, "box");
        assert_eq!(up.identity, ID_A);
        assert_eq!(up.projects, 3);
        assert_eq!(up.providers, vec!["xai"]);
        assert_eq!(presence(&installed, false, &up), "running");
        assert_eq!(presence(&installed, false, &Facts::default()), "stopped");
        assert_eq!(presence(&missing, true, &Facts::default()), "broken");
        assert!(is_broken("status broken\nnone\n"));
        assert_eq!(presence(&missing, false, &parse_facts("data yes")), "leftover");
        assert_eq!(presence(&missing, false, &parse_facts("elsewhere /usr/local/bin/twanagent-server")), "elsewhere");
        assert_eq!(presence(&missing, false, &Facts::default()), "missing");
        assert_eq!(parse_identity("identity nope"), "");
    }

    #[cfg(unix)]
    #[test]
    fn scripts_read_and_keep_one_identity() {
        let home = tempfile::tempdir().unwrap();
        let run = |script: &str| {
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(script)
                .env("HOME", home.path())
                .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).to_string()
        };
        let empty = parse_facts(&run(&facts_script()));
        assert!(!empty.os.is_empty());
        assert!(!empty.has_data);
        assert_eq!(empty.projects, 0);
        assert!(!home.path().join(".twanagent").exists());

        assert_eq!(parse_identity(&run(&ensure_identity_script(ID_A).unwrap())), ID_A);
        assert_eq!(parse_identity(&run(&ensure_identity_script(ID_B).unwrap())), ID_A);
        std::fs::create_dir_all(home.path().join("projects/app")).unwrap();
        std::fs::write(
            home.path().join(".twanagent/provider-keys.json"),
            "{\n  \"xai\": \"k\",\n  \"anthropic\": \"\"\n}",
        )
        .unwrap();
        let facts = parse_facts(&run(&facts_script()));
        assert_eq!(facts.identity, ID_A);
        assert!(facts.has_data);
        assert_eq!(facts.projects, 1);
        assert_eq!(facts.providers, vec!["xai"]);
        assert!(ensure_identity_script("'; rm").is_err());
    }

    fn login(host: &str) -> NewMachine {
        NewMachine {
            name: host.into(),
            user: "dev".into(),
            host: host.into(),
            port: 22,
            auth: AuthMethod::Agent,
            key_path: None,
        }
    }

    fn save(conn: &Connection, name: &str, machine: &Machine) -> AgentServer {
        agent_server::insert_server(
            conn,
            NewAgentServer {
                name: name.into(),
                user: machine.user.clone(),
                host: machine.host.clone(),
                port: machine.port,
                machine_id: Some(machine.id.clone()),
            },
        )
        .unwrap()
    }

    #[test]
    fn moving_keeps_the_server_and_its_projects() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::appdb::open(dir.path()).unwrap();
        let machine = config::insert_machine(&conn, login("192.0.2.10")).unwrap();
        let saved = save(&conn, "Office", &machine);
        config::insert_remote_project(&conn, &machine.id, "app", "/srv/app", &dir.path().join("m1")).unwrap();
        // An abandoned attempt left a login at the new address.
        let stray = config::insert_machine(&conn, login("192.0.2.20")).unwrap();
        config::insert_remote_project(&conn, &stray.id, "web", "/srv/web", &dir.path().join("m2")).unwrap();
        remember_identity(&conn, &saved.id, ID_A).unwrap();

        let moved = move_server(&conn, &saved, Some(&machine), login("192.0.2.20"), false).unwrap();
        assert_eq!(moved.machine.id, machine.id);
        assert_eq!(moved.machine.name, "192.0.2.20");
        assert_eq!(moved.absorbed.len(), 1);
        let after = agent_server::server_by_host(&conn, "192.0.2.20", 22).unwrap().unwrap();
        assert_eq!(after.id, saved.id);
        assert_eq!(after.name, "Office");
        assert!(agent_server::server_by_host(&conn, "192.0.2.10", 22).unwrap().is_none());
        let projects = config::list_remote_projects(&conn).unwrap();
        assert_eq!(projects.len(), 2);
        assert!(projects.iter().all(|row| row.machine_id == machine.id));
        assert_eq!(saved_identity(&conn, &saved.id).unwrap(), ID_A);

        let other = config::insert_machine(&conn, login("192.0.2.30")).unwrap();
        let taken = save(&conn, "192.0.2.30", &other);
        assert!(move_server(&conn, &after, Some(&moved.machine), login("192.0.2.30"), false).is_err());
        move_server(&conn, &taken, Some(&other), login("192.0.2.40"), false).unwrap();
        assert_eq!(agent_server::server_by_host(&conn, "192.0.2.40", 22).unwrap().unwrap().name, "192.0.2.40");

        agent_server::delete_server(&conn, &saved.id).unwrap();
        assert_eq!(saved_identity(&conn, &saved.id).unwrap(), "");
    }
}
