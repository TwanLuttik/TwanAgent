pub struct LiftSource {
    pub id: String,
    pub title: String,
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<Value>,
    pub model: String,
    pub effort: String,
    pub permission: String,
    pub context_window: Option<u64>,
    pub archived: bool,
    /// Task id and title. The project path is the store this row came from.
    pub tasks: Vec<(String, String)>,
}

/// Write the home record once. A record that is already there is left alone.
pub fn lift_bot(
    data_dir: &Path,
    project: &str,
    source: LiftSource,
    running: &dyn Fn(&str) -> bool,
) -> Result<()> {
    if read_record(data_dir, &source.id).is_ok() {
        return Ok(());
    }
    let tasks = source
        .tasks
        .into_iter()
        .map(|(id, title)| BotTask {
            status: if running(&id) {
                running_status()
            } else {
                "done".into()
            },
            id,
            project: project.to_string(),
            title,
            desktop_path: project.to_string(),
        })
        .collect();
    write_record(
        data_dir,
        &BotRecord {
            id: source.id,
            title: source.title,
            instructions: source.instructions,
            created_at: source.created_at,
            updated_at: source.updated_at,
            messages: source.messages,
            model: source.model,
            effort: source.effort,
            permission: source.permission,
            context_window: source.context_window,
            tasks,
            archived: source.archived,
            placing: false,
        },
    )
}

/// Write a record for a project-scoped bot row, once. The caller deletes the project row.
pub fn lift_store(data_dir: &Path, project: &str, store_dir: &Path) -> Result<Vec<String>> {
    let summaries = store::with_conn(store_dir, store::list_conversation_summaries)?;
    let mut removed = Vec::new();
    for row in &summaries {
        if row.kind != "bot" {
            continue;
        }
        let full = store::with_conn(store_dir, |conn| store::get_conversation(conn, &row.id))?;
        let tasks = summaries
            .iter()
            .filter(|task| task.parent_id.as_deref() == Some(row.id.as_str()))
            .map(|task| (task.id.clone(), task.title.clone()))
            .collect();
        lift_bot(
            data_dir,
            project,
            LiftSource {
                id: full.id,
                title: full.title,
                instructions: full.instructions,
                created_at: full.created_at,
                updated_at: full.updated_at,
                messages: full.messages,
                model: full.model.unwrap_or_default(),
                effort: full.effort.unwrap_or_default(),
                permission: full.permission.unwrap_or_default(),
                context_window: full.context_window,
                archived: full.archived,
                tasks,
            },
            &|id| crate::session::turn_busy(id),
        )?;
        store::with_conn(store_dir, |conn| store::delete_conversation(conn, &row.id))?;
        removed.push(row.id.clone());
    }
    Ok(removed)
}
