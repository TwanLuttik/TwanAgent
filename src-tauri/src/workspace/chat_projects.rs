//! Find the saved project a new chat should start in.
//!
//! Only projects the user added can be named. A path works when it is one of those
//! projects, so this never opens an arbitrary folder.

use std::path::{Path, PathBuf};

use super::paths::{path_string, resolve_typed_path};
use crate::error::{Error, Result};
use crate::paths::same_dir;

/// A project the user added to this app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedProject {
    pub name: String,
    pub path: String,
    /// Conversations for this project live on a server, so a local turn cannot run there.
    remote: bool,
}

impl SavedProject {
    fn usable(&self) -> bool {
        !self.remote && Path::new(&self.path).is_dir()
    }
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn same_folder(left: &Path, right: &Path) -> bool {
    same_dir(left, right) || same_dir(&canonical(left), &canonical(right))
}

pub fn find_project(data_dir: &Path, wanted: &str) -> Result<SavedProject> {
    let conn = crate::appdb::open(data_dir)?;
    let remotes = crate::remote::config::list_remote_projects(&conn)?;
    let rows = crate::appdb::list_projects(&conn)?;
    drop(conn);
    let mounts: Vec<(PathBuf, String)> = remotes
        .into_iter()
        .map(|remote| (canonical(Path::new(&remote.mount_path)), remote.name))
        .collect();
    let mut projects: Vec<SavedProject> = rows
        .into_iter()
        .map(|row| {
            let mount = mounts
                .iter()
                .find(|(mount, _)| same_dir(mount, Path::new(&row.path)));
            SavedProject {
                remote: mount.is_some(),
                // The user knows a server project by the name given to it.
                name: match mount {
                    Some((_, name)) if !name.trim().is_empty() => name.trim().to_string(),
                    _ => row.name,
                },
                path: row.path,
            }
        })
        .collect();
    // A group member is a project even when it has no row of its own.
    for group in super::group::list_groups(data_dir).unwrap_or_default() {
        for member in group.members {
            if !projects
                .iter()
                .any(|row| same_dir(Path::new(&row.path), Path::new(&member.path)))
            {
                projects.push(SavedProject {
                    name: member.name,
                    path: member.path,
                    remote: false,
                });
            }
        }
    }
    pick(&projects, wanted)
}

fn folder_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// "My App", "my-app", and "my_app" name the same project when nothing matches exactly.
fn loose(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn pick(projects: &[SavedProject], wanted: &str) -> Result<SavedProject> {
    let wanted = wanted.trim().trim_matches(['`', '"', '\'']).trim();
    let typed = if Path::new(wanted).is_absolute() || wanted.starts_with('~') {
        resolve_typed_path(wanted)
            .ok()
            .map(|path| (canonical(&path), path))
    } else {
        None
    };
    let matching = |test: &dyn Fn(&SavedProject) -> bool| -> Vec<&SavedProject> {
        projects.iter().filter(|row| test(row)).collect()
    };
    let named = |row: &SavedProject, test: &dyn Fn(&str) -> bool| {
        test(&row.name) || (!row.remote && test(&folder_name(&row.path)))
    };

    let mut hits = match &typed {
        Some((canon, raw)) => matching(&|row| {
            let path = Path::new(&row.path);
            same_dir(path, canon) || same_dir(path, raw)
        }),
        None => Vec::new(),
    };
    if hits.is_empty() && !wanted.is_empty() {
        let lower = wanted.to_lowercase();
        hits = matching(&|row| named(row, &|name| name.trim().to_lowercase() == lower));
    }
    if hits.is_empty() {
        let key = loose(wanted);
        if !key.is_empty() {
            hits = matching(&|row| named(row, &|name| loose(name) == key));
        }
    }
    // A stale row should not hide the project that is still there.
    if hits.len() > 1 && hits.iter().any(|row| Path::new(&row.path).is_dir()) {
        hits.retain(|row| Path::new(&row.path).is_dir());
    }

    match hits.as_slice() {
        [] => {
            let mut names: Vec<&str> = projects
                .iter()
                .filter(|row| row.usable())
                .map(|row| row.name.as_str())
                .collect();
            names.sort_by_key(|name| name.to_lowercase());
            names.dedup();
            if names.is_empty() {
                Err(Error::Other(format!("no project named {wanted}")))
            } else {
                Err(Error::Other(format!(
                    "no project named {wanted}. Available projects: {}",
                    names.join(", ")
                )))
            }
        }
        [row] if row.remote => Err(Error::Other(format!(
            "{} is on a server. create_chat can only start a chat in a local project.",
            row.name
        ))),
        [row] if !Path::new(&row.path).is_dir() => Err(Error::Other(format!(
            "the folder for project {} is missing",
            row.name
        ))),
        [row] => Ok(SavedProject {
            path: path_string(Path::new(&row.path)),
            ..(*row).clone()
        }),
        many => {
            let paths: Vec<&str> = many.iter().map(|row| row.path.as_str()).collect();
            Err(Error::Other(format!(
                "more than one project is named {wanted}. Pass the path instead: {}",
                paths.join(", ")
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        dir: tempfile::TempDir,
        data: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        Fixture { dir, data }
    }

    impl Fixture {
        fn folder(&self, rel: &str) -> PathBuf {
            let path = self.dir.path().join(rel);
            std::fs::create_dir_all(&path).unwrap();
            path
        }

        fn add(&self, rel: &str) -> String {
            let path = self.folder(rel);
            let conn = crate::appdb::open(&self.data).unwrap();
            crate::appdb::add_project(&conn, &path).unwrap().path
        }

        fn find(&self, wanted: &str) -> Result<String> {
            find_project(&self.data, wanted).map(|row| row.path)
        }

        fn error(&self, wanted: &str) -> String {
            self.find(wanted).unwrap_err().to_string()
        }
    }

    #[test]
    fn finds_a_saved_project_by_name_or_path() {
        let f = fixture();
        let billing = f.add("p/my-billing");
        assert_eq!(f.find("my-billing").unwrap(), billing);
        assert_eq!(f.find(" My-Billing ").unwrap(), billing);
        assert_eq!(f.find("`My Billing`").unwrap(), billing);
        assert_eq!(f.find(&billing).unwrap(), billing);
        assert_eq!(f.find(&format!("{billing}/")).unwrap(), billing);
    }

    #[test]
    fn refuses_a_folder_that_is_not_a_project() {
        let f = fixture();
        f.add("p/api");
        let stranger = f.folder("elsewhere");
        let err = f.error(&stranger.to_string_lossy());
        assert!(err.contains("Available projects: api"), "{err}");
        assert!(f.error("nope").contains("Available projects: api"));
    }

    #[test]
    fn duplicate_names_need_a_path() {
        let f = fixture();
        let one = f.add("a/web");
        let two = f.add("b/web");
        let err = f.error("web");
        assert!(err.contains(&one) && err.contains(&two), "{err}");
        assert_eq!(f.find(&two).unwrap(), two);
        std::fs::remove_dir_all(&one).unwrap();
        assert_eq!(f.find("web").unwrap(), two);
        assert!(f.error(&one).contains("missing"));
    }

    #[test]
    fn finds_a_group_member_without_its_own_row() {
        let f = fixture();
        let api = f.folder("p/api");
        let web = f.folder("p/web");
        let members = [api.clone(), web];
        super::super::group::create_group(&f.data, &f.dir.path().join("g"), "apps", &members)
            .unwrap();
        assert_eq!(f.find("api").unwrap(), path_string(&canonical(&api)));
    }

    #[test]
    fn server_projects_are_refused() {
        use crate::remote::config::{insert_machine, insert_remote_project, AuthMethod, NewMachine};
        let f = fixture();
        f.add("p/api");
        let mount = f.folder("mounts/id-1");
        let conn = crate::appdb::open(&f.data).unwrap();
        let machine = insert_machine(
            &conn,
            NewMachine {
                name: "box".into(),
                user: "dev".into(),
                host: "example.com".into(),
                port: 22,
                auth: AuthMethod::Agent,
                key_path: None,
            },
        )
        .unwrap();
        insert_remote_project(&conn, &machine.id, "cloud", "/srv/cloud", &mount).unwrap();
        crate::appdb::add_project_named(&conn, &mount, Some("cloud")).unwrap();
        drop(conn);
        assert!(f.error("cloud").contains("on a server"));
        assert!(f.error("nope").ends_with("Available projects: api"));
    }
}
