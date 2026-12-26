# Gemini CLI fixtures

A copy of a Gemini CLI home (`GEMINI_DIR`), recorded with Gemini CLI 0.74.1.

- `tmp/project/.project_root`: the project path Gemini CLI records for `tmp/project/`.
- `tmp/project/chats/session-2026-12-24T00-27-00000000.jsonl`: a real session, anonymized.
  It holds the injected `<session_context>` prompt, tool calls with results and an error, quota errors, info notes, a reply rewritten as its tools complete, a `$patch` with `removeIds`, and a `$rewindTo`.
  Paths, the session id, the project hash and thought signatures were replaced, and the directory listing and session context were shortened.
- `tmp/project/chats/<parent id>/…a1.jsonl`: a hand-written subagent session with a `$patch` content update, a warning, and a `$set` summary.

`../gemini-cli-legacy/` holds hand-written sessions in the older whole-file format, `session-*.json`: one pretty-printed JSON document, the header with every record in `messages`.
`…22222222.json` sits beside the `.jsonl` Gemini CLI writes when it resumes such a session, keeping the `.json`.
