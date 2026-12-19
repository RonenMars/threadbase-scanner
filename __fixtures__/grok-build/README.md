# Grok Build fixtures

Synthetic samples of the two layouts this provider indexes. Values are placeholders — no personal prompts, credentials, or home paths.

| File | Layout | Provenance |
|---|---|---|
| `basic-session.jsonl` | Grok Build 2.x agent-transcripts | Cursor-shaped `{ role, message }` envelope verified on `grok 2.0.25 (unified)` under `$GROK_HOME/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl` |
| `session-with-tools.jsonl` | 2.x | Same envelope; `tool_use` blocks as observed on 2.0.25 |
| `unknown-events.jsonl` | 2.x | Malformed line + unknown record + two chat lines |
| `subagent.jsonl` | 2.x subagent | Same envelope; planted under `subagents/` |
| `legacy-updates.jsonl` | Grok 1.x ACP `updates.jsonl` | `session/update` / `_x.ai/session/update` chunks verified on leftover `$GROK_HOME/sessions/<cwd>/<id>/` dirs after the 2.x upgrade |
| `session-meta.json` | 2.x sidecar | Shape of `agent-host/sessions/<id>/meta.json` (schemaVersion, title, workspacePaths, timestamps) |

`session.sqlite`, `chat_history.jsonl`, `system_prompt.txt`, and `auth.json` are not fixtures and must not be indexed.
