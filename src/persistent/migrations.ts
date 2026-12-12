import type { Database } from "better-sqlite3";
import { getLogger } from "../logger";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

// Minimal migration runner gated by PRAGMA user_version. The whole schema uses
// CREATE TABLE/INDEX IF NOT EXISTS, so a fresh DB and an up-to-date DB both
// no-op safely. When SCHEMA_VERSION bumps in the future, add ALTER statements
// keyed on the stored version before stamping the new version.
export function runMigrations(db: Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current >= SCHEMA_VERSION) return;

  const log = getLogger();
  log.info({ from: current, to: SCHEMA_VERSION }, "migrations: applying");

  // v1 → v2: add provider columns to a pre-existing conversations table BEFORE
  // running SCHEMA_SQL, because SCHEMA_SQL now creates indexes on those columns.
  // CREATE TABLE IF NOT EXISTS can't add columns, so ALTER the existing one.
  // Non-destructive: existing rows keep their data and default to 'claude-code'.
  // Guarded on table existence so a fresh DB (table created by SCHEMA_SQL below)
  // skips this entirely.
  if (current >= 1 && current < 2 && tableExists(db, "conversations")) {
    for (const [col, ddl] of [
      [
        "provider",
        // Keep the historical DEFAULT 'threadbase' — v2→v3 below updates these rows.
        "ALTER TABLE conversations ADD COLUMN provider TEXT NOT NULL DEFAULT 'threadbase'",
      ],
      ["kind", "ALTER TABLE conversations ADD COLUMN kind TEXT"],
      ["external_session_id", "ALTER TABLE conversations ADD COLUMN external_session_id TEXT"],
    ] as const) {
      if (!hasColumn(db, "conversations", col)) db.exec(ddl);
    }
  }

  // v2 → v3: rename provider 'threadbase' → 'claude-code'.
  if (current >= 1 && current < 3 && tableExists(db, "conversations")) {
    db.exec("UPDATE conversations SET provider = 'claude-code' WHERE provider = 'threadbase'");
  }

  // v4 → v5: the FTS body split from a single `content` column (fed by the 5 KB
  // head-biased meta.contentSnippet) into text/thinking/tools columns fed by the
  // tail-biased search document. CREATE VIRTUAL TABLE IF NOT EXISTS cannot
  // reshape an existing table, so drop it and let SCHEMA_SQL recreate it.
  //
  // Then force every known file to reindex from byte 0. classify() already
  // returns "reindex" whenever last_indexed_offset === 0, so resetting the
  // cursor is the entire trigger. Without it an unchanged conversation would
  // keep its old FTS row forever — nothing would ever append to it, so nothing
  // would rebuild it.
  //
  // Deliberately cheap: no JSONL is read here. Opening the database must stay in
  // milliseconds; the actual re-parse happens in the next indexAll (newest files
  // first), not inside a pragma migration.
  if (current >= 1 && current < 5) {
    db.exec("DROP TABLE IF EXISTS conversation_messages_fts");
    // A database old enough to still be at v1 can predate some cursor columns,
    // and CREATE TABLE IF NOT EXISTS below won't add them — so reset only what
    // this database actually has.
    if (tableExists(db, "conversation_files")) {
      const assignments: string[] = [];
      if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
        assignments.push("last_indexed_offset = 0");
      }
      if (hasColumn(db, "conversation_files", "last_indexed_line")) {
        assignments.push("last_indexed_line = 0");
      }
      if (hasColumn(db, "conversation_files", "reducer_state")) {
        assignments.push("reducer_state = NULL");
      }
      if (assignments.length > 0) {
        db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
      }
    }
  }

  // v5 → v6: subagent identity columns. CREATE TABLE IF NOT EXISTS cannot add
  // columns to the existing table, so ALTER first (before SCHEMA_SQL, matching
  // the v1 → v2 block). Non-destructive: existing rows default to NULL.
  //
  // Then force a reindex, because these two fields are folded out of the JSONL
  // — an already-indexed subagent would otherwise keep NULL forever, since
  // nothing appends to a finished transcript and nothing would rebuild it.
  // classify() returns "reindex" whenever last_indexed_offset === 0, so
  // resetting the cursor is the whole trigger. No JSONL is read here: the
  // re-parse happens in the next indexAll, not inside a pragma migration.
  if (current >= 1 && current < 6 && tableExists(db, "conversations")) {
    for (const [col, ddl] of [
      ["subagent_id", "ALTER TABLE conversations ADD COLUMN subagent_id TEXT"],
      ["parent_session_uuid", "ALTER TABLE conversations ADD COLUMN parent_session_uuid TEXT"],
    ] as const) {
      if (!hasColumn(db, "conversations", col)) db.exec(ddl);
    }
    if (tableExists(db, "conversation_files")) {
      const assignments: string[] = [];
      if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
        assignments.push("last_indexed_offset = 0");
      }
      if (hasColumn(db, "conversation_files", "last_indexed_line")) {
        assignments.push("last_indexed_line = 0");
      }
      if (hasColumn(db, "conversation_files", "reducer_state")) {
        assignments.push("reducer_state = NULL");
      }
      if (assignments.length > 0) {
        db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
      }
    }
  }

  // v6 → v7: no schema change — a reindex only. Codex previews, titles and
  // message counts previously included the AGENTS.md / sandbox preamble Codex
  // prepends as the first `user` turn. All three are folded out of the JSONL
  // into reducer_state, so an already-indexed rollout would keep its old
  // "# AGENTS.md instructions for …" preview forever: nothing appends to a
  // finished rollout, so nothing would rebuild the row. Resetting the cursor is
  // the whole trigger (classify() returns "reindex" at offset 0); no JSONL is
  // read here, the re-parse happens in the next indexAll.
  if (current >= 1 && current < 7 && tableExists(db, "conversation_files")) {
    const assignments: string[] = [];
    if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
      assignments.push("last_indexed_offset = 0");
    }
    if (hasColumn(db, "conversation_files", "last_indexed_line")) {
      assignments.push("last_indexed_line = 0");
    }
    if (hasColumn(db, "conversation_files", "reducer_state")) {
      assignments.push("reducer_state = NULL");
    }
    if (assignments.length > 0) {
      db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
    }
  }

  // v7 → v8: import provenance columns. Cursor agent-transcripts can be copies
  // of Claude or Codex sessions; the flags are folded out of the JSONL, so an
  // already-indexed Cursor file would keep 0 forever without a reindex.
  if (current >= 1 && current < 8 && tableExists(db, "conversations")) {
    for (const [col, ddl] of [
      [
        "is_imported_from_claude",
        "ALTER TABLE conversations ADD COLUMN is_imported_from_claude INTEGER NOT NULL DEFAULT 0",
      ],
      [
        "is_imported_from_codex",
        "ALTER TABLE conversations ADD COLUMN is_imported_from_codex INTEGER NOT NULL DEFAULT 0",
      ],
      [
        "is_imported_from_cursor",
        "ALTER TABLE conversations ADD COLUMN is_imported_from_cursor INTEGER NOT NULL DEFAULT 0",
      ],
    ] as const) {
      if (!hasColumn(db, "conversations", col)) db.exec(ddl);
    }
    if (tableExists(db, "conversation_files")) {
      const assignments: string[] = [];
      if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
        assignments.push("last_indexed_offset = 0");
      }
      if (hasColumn(db, "conversation_files", "last_indexed_line")) {
        assignments.push("last_indexed_line = 0");
      }
      if (hasColumn(db, "conversation_files", "reducer_state")) {
        assignments.push("reducer_state = NULL");
      }
      if (assignments.length > 0) {
        db.exec(
          `UPDATE conversation_files SET ${assignments.join(", ")}
           WHERE id IN (SELECT file_id FROM conversations WHERE provider IN ('cursor', 'cursor-cli'))`,
        );
      }
    }
  }

  // v8 → v9: wire name `cursor-cli` → `cursor`. Live PTY shipped the old name.
  if (current >= 1 && current < 9 && tableExists(db, "conversations")) {
    db.exec(`UPDATE conversations SET provider = 'cursor' WHERE provider = 'cursor-cli'`);
  }

  // v9 → v10: no schema change — a reindex only. cleanSystemTags() now unwraps
  // <pasted_content id="XXXX"> instead of leaving the opening tag as the
  // title/preview, so an already-indexed conversation with a pasted first
  // message would keep showing the tag forever without a reindex.
  if (current >= 1 && current < 10 && tableExists(db, "conversation_files")) {
    const assignments: string[] = [];
    if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
      assignments.push("last_indexed_offset = 0");
    }
    if (hasColumn(db, "conversation_files", "last_indexed_line")) {
      assignments.push("last_indexed_line = 0");
    }
    if (hasColumn(db, "conversation_files", "reducer_state")) {
      assignments.push("reducer_state = NULL");
    }
    if (assignments.length > 0) {
      db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
    }
  }

  // v10 → v11: name_slots column + a reindex. Rows indexed before it carry no
  // slots, and a finished transcript is never appended to, so only a reparse
  // from offset 0 (classify() returns "reindex" for it) can fill them. No JSONL
  // is read here: the re-parse happens in the next indexAll.
  //
  // Checkpoints go too: they snapshot the conversation reducer state, and one
  // written before v11 has no nameSlots, so a paged read restoring it before the
  // reindex reaches that file would fail. They are rebuilt lazily on page access.
  if (current >= 1 && current < 11 && tableExists(db, "conversations")) {
    if (tableExists(db, "message_checkpoints")) db.exec("DELETE FROM message_checkpoints");
    if (!hasColumn(db, "conversations", "name_slots")) {
      db.exec("ALTER TABLE conversations ADD COLUMN name_slots TEXT");
    }
    if (tableExists(db, "conversation_files")) {
      const assignments: string[] = [];
      if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
        assignments.push("last_indexed_offset = 0");
      }
      if (hasColumn(db, "conversation_files", "last_indexed_line")) {
        assignments.push("last_indexed_line = 0");
      }
      if (hasColumn(db, "conversation_files", "reducer_state")) {
        assignments.push("reducer_state = NULL");
      }
      if (assignments.length > 0) {
        db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
      }
    }
  }

  // v11 → v12: no schema change — a reindex only. A prompt sent mid-turn is now
  // a user message, so every index after one moves: stored counts and
  // checkpoints (which snapshot a message index) were folded without it.
  if (current >= 1 && current < 12 && tableExists(db, "conversation_files")) {
    if (tableExists(db, "message_checkpoints")) db.exec("DELETE FROM message_checkpoints");
    const assignments: string[] = [];
    if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
      assignments.push("last_indexed_offset = 0");
    }
    if (hasColumn(db, "conversation_files", "last_indexed_line")) {
      assignments.push("last_indexed_line = 0");
    }
    if (hasColumn(db, "conversation_files", "reducer_state")) {
      assignments.push("reducer_state = NULL");
    }
    if (assignments.length > 0) {
      db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
    }
  }

  // v12 → v13: project_root + worktree_path columns and a reindex. Rows indexed
  // before it have neither, and a finished transcript is never appended to, so
  // only a reparse from offset 0 can fill them. Checkpoints go too, as in v12.
  if (current >= 1 && current < 13 && tableExists(db, "conversations")) {
    for (const column of ["project_root", "worktree_path"]) {
      if (!hasColumn(db, "conversations", column)) {
        db.exec(`ALTER TABLE conversations ADD COLUMN ${column} TEXT`);
      }
    }
    if (tableExists(db, "message_checkpoints")) db.exec("DELETE FROM message_checkpoints");
    if (tableExists(db, "conversation_files")) {
      const assignments: string[] = [];
      if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
        assignments.push("last_indexed_offset = 0");
      }
      if (hasColumn(db, "conversation_files", "last_indexed_line")) {
        assignments.push("last_indexed_line = 0");
      }
      if (hasColumn(db, "conversation_files", "reducer_state")) {
        assignments.push("reducer_state = NULL");
      }
      if (assignments.length > 0) {
        db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
      }
    }
  }

  // v13 → v14: no schema change — a reindex only. The search document changed
  // (Codex custom tool input, Copilot tool results, decoded JSON escapes, no
  // base64 images, Claude tool output indexed once), and a finished transcript is
  // never appended to, so only a reparse from offset 0 rebuilds its FTS row.
  if (current >= 1 && current < 14 && tableExists(db, "conversation_files")) {
    if (tableExists(db, "message_checkpoints")) db.exec("DELETE FROM message_checkpoints");
    const assignments: string[] = [];
    if (hasColumn(db, "conversation_files", "last_indexed_offset")) {
      assignments.push("last_indexed_offset = 0");
    }
    if (hasColumn(db, "conversation_files", "last_indexed_line")) {
      assignments.push("last_indexed_line = 0");
    }
    if (hasColumn(db, "conversation_files", "reducer_state")) {
      assignments.push("reducer_state = NULL");
    }
    if (assignments.length > 0) {
      db.exec(`UPDATE conversation_files SET ${assignments.join(", ")}`);
    }
  }

  // Fresh DB and re-runs both no-op safely (CREATE ... IF NOT EXISTS). Creates
  // any missing tables/indexes, including the new provider indexes.
  db.exec(SCHEMA_SQL);

  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

function tableExists(db: Database, table: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}
