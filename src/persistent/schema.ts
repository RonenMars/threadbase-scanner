// Persistent index schema for @threadbase-sh/scanner.
//
// Embedded as a string (not a sibling .sql file) so it survives tsup bundling
// into dist/ without runtime file I/O.
//
// One JSONL file == one conversation, so conversation_files.id maps 1:1 to
// conversations.file_id.
//
// NOTE: session_id is intentionally NOT unique. parseMeta() falls back to the
// file's basename when a line carries no sessionId, and resumed/subagent
// sessions can repeat a sessionId across files. The stable unique key is the
// file's absolute_path (and conversations.file_id).

// Bumped whenever DDL below changes; drives migrations.ts via PRAGMA user_version.
// v4: added the scanned_dirs table (dir-mtime discovery gate). runMigrations()
// early-returns when the stored user_version >= SCHEMA_VERSION, so a new table
// in SCHEMA_SQL is only reached on an existing DB if this number is bumped —
// otherwise every DB already at v3 skips the migration and never gets the table.
// v5: FTS body split from one `content` column into text/thinking/tools, fed by
// the tail-biased search document instead of meta.contentSnippet.
// v6: subagent_id + parent_session_uuid — a subagent transcript's own identity,
// which sessionId cannot carry (it holds the PARENT's id on a sidechain).
// v7: reindex only — Codex previews/titles/counts no longer include the
// AGENTS.md turn Codex prepends as the first `user` message.
// v8: import-provenance flags on conversations (is_imported_from_*).
// v9: rename stored provider `cursor-cli` → `cursor`.
// v10: reindex only — cleanSystemTags() now unwraps <pasted_content> instead of
// leaving the tag as the title/preview.
// v11: name_slots (JSON) on conversations + a reindex, so every session name is
// resolved from the same five slots (see session-name.ts).
// v12: reindex only — a prompt sent mid-turn (a queued_command attachment) is
// now a user message, which moves the message indexes after it.
// v13: project_root + worktree_path on conversations + a reindex, so a repo and
// its linked worktrees can be grouped (see readProjectRoot in git.ts).
// v14: reindex only — the search document changed (Codex custom tool input,
// Copilot tool results, decoded JSON escapes, no base64 images, Claude tool
// output indexed once).
export const SCHEMA_VERSION = 14;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conversation_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  absolute_path TEXT NOT NULL UNIQUE,
  parent_dir TEXT NOT NULL,
  file_name TEXT NOT NULL,

  account TEXT NOT NULL DEFAULT 'default',

  size_bytes INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,

  last_indexed_offset INTEGER NOT NULL DEFAULT 0,
  last_indexed_line INTEGER NOT NULL DEFAULT 0,

  reducer_state TEXT,

  content_fingerprint TEXT,

  status TEXT NOT NULL DEFAULT 'active',

  last_indexed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_conversation_files_status ON conversation_files(status);
CREATE INDEX IF NOT EXISTS idx_conversation_files_parent_dir ON conversation_files(parent_dir);
CREATE INDEX IF NOT EXISTS idx_conversation_files_account ON conversation_files(account);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  file_id INTEGER NOT NULL UNIQUE,

  source_path TEXT NOT NULL UNIQUE,
  -- Which provider produced this row. Canonical identity is (provider,
  -- source_path); session_id stays non-unique across providers too.
  provider TEXT NOT NULL DEFAULT 'claude-code',
  kind TEXT,
  external_session_id TEXT,
  session_id TEXT NOT NULL,
  session_name TEXT,
  -- JSON NameSlots the name was resolved from; lets a side-store change
  -- re-resolve the name without reparsing the transcript.
  name_slots TEXT,

  project_path TEXT,
  project_name TEXT,
  account TEXT NOT NULL DEFAULT 'default',
  branch TEXT,
  -- readProjectRoot(project_path): the main checkout, and the path itself when
  -- it is a linked worktree. NULL project_root = not resolved.
  project_root TEXT,
  worktree_path TEXT,

  preview TEXT,
  content_snippet TEXT,

  message_count INTEGER NOT NULL DEFAULT 0,
  -- Count of messages parseConversation() produces (broader than message_count;
  -- includes tool_use-only and thinking-only lines). The total for bounded paging.
  page_message_count INTEGER NOT NULL DEFAULT 0,
  last_message_sender TEXT NOT NULL DEFAULT 'user',
  timestamp TEXT,

  -- Monotonic write counter; the highest value is the most recently indexed
  -- row. Drives last-writer-wins resolution for shared session_ids (matching
  -- the in-memory sessionId map), at the sub-second precision updated_at lacks.
  index_seq INTEGER NOT NULL DEFAULT 0,

  first_sent_at TEXT,
  first_sent_text TEXT,

  last_sent_at TEXT,
  last_sent_text TEXT,

  model TEXT,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  -- The parent's JSONL PATH (matched against source_path), not an id.
  parent_session_id TEXT,
  -- The subagent's own id (Claude agentId), and the parent's session UUID.
  subagent_id TEXT,
  parent_session_uuid TEXT,
  is_teammate INTEGER NOT NULL DEFAULT 0,
  team_name TEXT,
  tool_names_json TEXT,
  last_prompt TEXT,

  is_imported_from_claude INTEGER NOT NULL DEFAULT 0,
  is_imported_from_codex INTEGER NOT NULL DEFAULT 0,
  is_imported_from_cursor INTEGER NOT NULL DEFAULT 0,

  status TEXT NOT NULL DEFAULT 'active',

  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (file_id) REFERENCES conversation_files(id)
);

CREATE INDEX IF NOT EXISTS idx_conversations_session_id ON conversations(session_id);
CREATE INDEX IF NOT EXISTS idx_conversations_provider_session ON conversations(provider, session_id);
CREATE INDEX IF NOT EXISTS idx_conversations_provider_recent ON conversations(provider, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_provider_project_branch ON conversations(provider, project_path, branch);
CREATE INDEX IF NOT EXISTS idx_conversations_recent ON conversations(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_project_recent ON conversations(project_path, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_project_branch_recent ON conversations(project_path, branch, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_account_recent ON conversations(account, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_subagent_recent ON conversations(is_subagent, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_team_recent ON conversations(team_name, timestamp DESC);

-- Full-text search index over conversation body + metadata. Kept separate from
-- the metadata tables so list-screen queries stay small and fast. One FTS row
-- per conversation, replaced on each upsert.
--
-- The row's rowid IS conversation_files.id. That is load-bearing, not cosmetic:
-- FTS5's query planner only handles MATCH, rowid and rank, so any other
-- constraint (including a source_path equality on an UNINDEXED column) has no
-- index and linear-scans the whole table. At ~128 KB of body per row that would
-- mean scanning the entire corpus on every append. Look rows up by rowid.
-- source_path stays stored-but-UNINDEXED so a search hit can resolve back to a
-- conversations row.
--
-- Body is three columns, not one: text > thinking > tools priority has to
-- survive an append (a new user message belongs in the text column, not after
-- the tool output already written). They are deliberately NOT concatenated into
-- a fourth column - that would double-weight body hits and inflate bm25 length.
CREATE VIRTUAL TABLE IF NOT EXISTS conversation_messages_fts USING fts5(
  source_path UNINDEXED,
  text,
  thinking,
  tools,
  project_name,
  session_id,
  session_name,
  account,
  model,
  branch,
  tool_names,
  tokenize = 'unicode61'
);

-- Seek index for large conversations: every N messages, record the byte offset
-- where the next message's line begins plus the parser's cross-line state
-- (pending tool_use blocks, team info) needed to resume an equivalent parse
-- from that point. Lets getConversationPage() read a window near the end of a
-- huge file without parsing from byte 0.
CREATE TABLE IF NOT EXISTS message_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_path TEXT NOT NULL,
  message_index INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL,
  line_number INTEGER NOT NULL,
  parser_state TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_message_checkpoints_lookup
  ON message_checkpoints(source_path, message_index);

-- Per-directory mtime watermark for the discovery dir-mtime gate (skips the
-- glob for a directory whose file/subdir SET hasn't changed; never skips
-- per-file classify()). One row for a profile's projectsDir itself (parent_root
-- IS NULL) and one row per immediate project subdirectory discovered under it
-- (parent_root = the projectsDir path). has_nested marks a project dir known to
-- contain files below its own top level (e.g. subagents/) — those always
-- re-glob regardless of mtime, since a project-dir-level watermark can't see a
-- change two levels down.
CREATE TABLE IF NOT EXISTS scanned_dirs (
  path TEXT PRIMARY KEY,
  parent_root TEXT,
  mtime_ms INTEGER NOT NULL,
  has_nested INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_scanned_dirs_parent_root ON scanned_dirs(parent_root);
`;
