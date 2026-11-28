import type { Project } from "../../shared/types.js";
import { mapProjectRow, type Db } from "../db.js";

type ProjectRow = Record<string, unknown>;

const COLUMNS = "path, name, trust_project, added_at";

export function listProjects(db: Db): Project[] {
  const rows = db.prepare(`
    SELECT projects.path, projects.name, projects.trust_project, projects.added_at
    FROM projects
    LEFT JOIN sessions ON sessions.project_path = projects.path
    GROUP BY projects.path
    ORDER BY COALESCE(MAX(sessions.last_activity_at), projects.added_at) DESC, projects.path ASC
  `).all() as ProjectRow[];
  return rows.map(mapProjectRow);
}

export function getProject(db: Db, path: string): Project | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM projects WHERE path = ?`).get(path) as ProjectRow | undefined;
  return row ? mapProjectRow(row) : null;
}

export function insertProject(
  db: Db,
  input: { path: string; name: string; trustProject: boolean; addedAt: string },
): Project {
  db.prepare("INSERT INTO projects (path, name, trust_project, added_at) VALUES (?, ?, ?, ?)")
    .run(input.path, input.name, input.trustProject ? 1 : 0, input.addedAt);
  return getProject(db, input.path)!;
}

export function updateProject(
  db: Db,
  path: string,
  patch: { name?: string; trustProject?: boolean },
): Project | null {
  const fields: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) {
    fields.push("name = ?");
    values.push(patch.name);
  }
  if (patch.trustProject !== undefined) {
    fields.push("trust_project = ?");
    values.push(patch.trustProject ? 1 : 0);
  }
  if (fields.length === 0) return getProject(db, path);

  db.prepare(`UPDATE projects SET ${fields.join(", ")} WHERE path = ?`).run(...values, path);
  return getProject(db, path);
}

export function deleteProject(db: Db, path: string): boolean {
  return db.prepare("DELETE FROM projects WHERE path = ?").run(path).changes > 0;
}
