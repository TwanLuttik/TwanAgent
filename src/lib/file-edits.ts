export type FileEdit = { old: string; next: string; replaceAll: boolean };

function oneEdit(args: Record<string, unknown>): FileEdit {
  const all = args.replace_all;
  return {
    old: String(args.old_string ?? args.oldString ?? ""),
    next: String(args.new_string ?? args.newString ?? ""),
    replaceAll: all === true || (typeof all === "string" && all.trim().toLowerCase() === "true"),
  };
}

/** Every change in one edit_file call: the single pair, then the `edits` list. */
export function fileEdits(args: Record<string, unknown>): FileEdit[] {
  const out: FileEdit[] = [];
  const single = oneEdit(args);
  if (single.old || single.next) out.push(single);
  let list = args.edits;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list) as unknown;
    } catch {
      list = null;
    }
  }
  if (Array.isArray(list)) {
    for (const row of list) {
      if (row && typeof row === "object" && !Array.isArray(row)) out.push(oneEdit(row as Record<string, unknown>));
    }
  }
  return out;
}
