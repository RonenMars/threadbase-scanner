import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../src/persistent/migrations";
import { SCHEMA_SQL, SCHEMA_VERSION } from "../src/persistent/schema";

// v14 is a reindex only: the search document changed (Codex custom tool input,
// Copilot tool results, decoded JSON escapes, no base64 images, Claude tool
// output once). A finished transcript is never appended to, so only a reparse
// from offset 0 rebuilds its FTS row. Starts from a v13 database so only the
// v14 block can produce the reset.
describe("v13 → v14 migration resets the cursor so the search document is rebuilt", () => {
  let dir: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "v14-migration-"));
    db = new Database(join(dir, "index.db"));
    db.exec(SCHEMA_SQL);
    db.exec(`
      INSERT INTO conversation_files
        (absolute_path, parent_dir, file_name, last_indexed_offset, last_indexed_line, reducer_state)
        VALUES ('/p/a.jsonl', '/p', 'a.jsonl', 4096, 20, '{"x":1}');
      INSERT INTO message_checkpoints (source_path, message_index, line_number, byte_offset, parser_state)
        VALUES ('/p/a.jsonl', 500, 10, 1024, '{}');
    `);
    db.pragma("user_version = 13");
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("resets offset, line and reducer_state and drops checkpoints", () => {
    runMigrations(db);
    expect(
      db
        .prepare(
          "SELECT last_indexed_offset AS o, last_indexed_line AS l, reducer_state AS r FROM conversation_files",
        )
        .get(),
    ).toEqual({ o: 0, l: 0, r: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM message_checkpoints").get()).toEqual({ n: 0 });
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });

  it("a second open is a no-op: a cursor advanced after v14 is not reset again", () => {
    runMigrations(db);
    db.exec("UPDATE conversation_files SET last_indexed_offset = 999");
    runMigrations(db);
    expect(db.prepare("SELECT last_indexed_offset AS o FROM conversation_files").get()).toEqual({
      o: 999,
    });
  });
});
