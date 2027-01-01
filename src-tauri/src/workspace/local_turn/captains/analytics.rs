//! Captain analytics for Settings. Built off the UI thread from local data.

use std::cell::RefCell;

use tauri::State;
use twanagent_service::captain_analytics::{self as analytics, Known, Report, Request, UsageRow};

use super::*;

fn known(dir: &Path) -> Result<Vec<Known>> {
    let conn = crate::appdb::open(dir)?;
    // The index stores a folded key. Stores are found by the real path.
    let paths: HashMap<String, String> = crate::appdb::list_projects(&conn)?
        .into_iter()
        .map(|p| (crate::appdb::project_key_public(&p.path), p.path))
        .collect();
    let mut stmt = conn.prepare(
        "SELECT c.project_path, c.id, c.title, c.kind, COALESCE(c.parent_id, ''), COALESCE(c.instructions, ''), COALESCE(p.cloud, 0)
         FROM sidebar_conversations c LEFT JOIN sidebar_projects p ON p.project_path = c.project_path
         WHERE c.kind IN ('captain', 'teammate')",
    )?;
    let rows = stmt.query_map([], |row| {
        let key: String = row.get(0)?;
        Ok(Known {
            home: paths.get(&key).cloned().unwrap_or(key),
            id: row.get(1)?,
            title: row.get(2)?,
            kind: row.get(3)?,
            parent: row.get(4)?,
            instructions: row.get(5)?,
            remote: row.get::<_, i64>(6)? != 0,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn load(dir: &Path) -> twanagent_service::Result<(Vec<Known>, Vec<UsageRow>)> {
    let both = || -> Result<_> { Ok((known(dir)?, crate::usage::analytics_rows(dir)?)) };
    both().map_err(|err| twanagent_service::Error::Other(err.to_string()))
}

fn build(dir: &Path, request: &Request) -> Result<Report> {
    let stores: RefCell<HashMap<String, Option<PathBuf>>> = RefCell::default();
    let store_of = |home: &str| {
        stores
            .borrow_mut()
            .entry(home.to_string())
            .or_insert_with(|| {
                if matches!(remote_project(dir, home), Ok(Some(_))) {
                    return None;
                }
                Some(crate::workspace::conv::conv_store_dir(dir, home))
            })
            .clone()
    };
    Ok(analytics::report(dir, request, || load(dir), &store_of)?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn captain_analytics(state: State<'_, AppState>, request: Request) -> Result<Report> {
    let dir = state.data_dir.clone();
    crate::state::run_blocking(move || build(&dir, &request)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_index_and_the_usage_log() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let conn = crate::appdb::open(dir).unwrap();
        conn.execute(
            "INSERT INTO sidebar_conversations (project_path, id, title, created_at, updated_at, kind) VALUES ('/nowhere', 'c', 'Cap', '', '', 'captain')",
            [],
        )
        .unwrap();
        drop(conn);
        let rec = serde_json::from_value(json!({ "workspace_path": "/nowhere", "workspace_name": "n", "conversation_id": "c",
            "model": "m", "prompt_tokens": 80, "completion_tokens": 20, "total_tokens": 100 })).unwrap();
        crate::usage::record(dir, rec).unwrap();
        let request = Request { buckets: vec![db::now_ms() - 60_000], ..Request::default() };
        let report = build(dir, &request).unwrap();
        assert_eq!((report.known, report.captain_tokens, report.all_tokens), (1, 100, 100));
    }
}
