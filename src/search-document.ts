import { extractThinking } from "./parser";
import { looksLikeCopilotEvent, parseCopilotJsonlLine } from "./providers/copilot";
import { looksLikeCursorChatEntry, unwrapCursorUserText } from "./providers/cursor";
import { geminiRecordToMessages, looksLikeGeminiRecord } from "./providers/gemini-cli";
import { looksLikeGrokAcpEntry } from "./providers/grok-build";
import { cleanSystemTags } from "./tags";

// The derived search corpus: one document per conversation, split into three
// independently budgeted buckets so a later user message always lands in `text`
// rather than after previously-indexed tool output. Assembled into FTS body
// columns (persistent) or one combined string (FlexSearch).
//
// Budgets are JavaScript string lengths (UTF-16 code units), NOT bytes. ASCII
// makes the two coincide; Hebrew/CJK/emoji cost 2-3 UTF-8 bytes per unit, so a
// 64K `textMax` can hold ~128-192 KB on disk. Size index-growth estimates from
// that, and don't describe these as byte caps.
// Bumped whenever the extraction rules below change, so a consumer that stores
// documents knows which ones were built by older rules and must be rebuilt.
export const SEARCH_DOC_VERSION = 1;

export const SEARCH_BUDGET = {
  textMax: 64 * 1024,
  thinkingMax: 32 * 1024,
  toolsMax: 32 * 1024,

  toolPayloadMax: 4 * 1024,
} as const;

export interface SearchDocument {
  text: string;
  thinking: string;
  tools: string;
}

// Same shape as SearchDocument, but holding only the material extracted from
// newly-read lines — what gets tail-appended onto the durable buckets.
export type SearchDocumentDelta = SearchDocument;

const SEP = "\n\n";

export function emptySearchDocument(): SearchDocument {
  return { text: "", thinking: "", tools: "" };
}

export function isEmptyDelta(delta: SearchDocumentDelta): boolean {
  return !delta.text && !delta.thinking && !delta.tools;
}

export function searchDocumentsEqual(a: SearchDocument, b: SearchDocument): boolean {
  return a.text === b.text && a.thinking === b.thinking && a.tools === b.tools;
}

// Tail-biased append: each bucket is a sliding window over the NEWEST material.
// Head-biased fill (stop once full) would freeze a conversation the moment it
// crossed the budget — the same bug as the old 5 KB contentSnippet, just larger,
// and it would miss exactly the actively-growing conversations search exists for.
export function appendSearchDelta(doc: SearchDocument, delta: SearchDocumentDelta): SearchDocument {
  return {
    text: tailAppend(doc.text, delta.text, SEARCH_BUDGET.textMax),
    thinking: tailAppend(doc.thinking, delta.thinking, SEARCH_BUDGET.thinkingMax),
    tools: tailAppend(doc.tools, delta.tools, SEARCH_BUDGET.toolsMax),
  };
}

// ponytail: slice(-max) can cut mid-token; the truncated head token simply
// doesn't match. Grapheme/token-aware windowing isn't worth it for v1.
function tailAppend(current: string, incoming: string, max: number): string {
  if (!incoming) return current;
  const joined = current ? current + SEP + incoming : incoming;
  return joined.length <= max ? joined : joined.slice(-max);
}

// Flatten to one string for the in-memory FlexSearch index, which has a single
// body field. The persistent path keeps the buckets as separate FTS columns
// instead (concatenating there would double-weight body hits).
export function combineSearchContent(doc: SearchDocument): string {
  return [doc.text, doc.thinking, doc.tools].filter(Boolean).join(SEP);
}

// Truncate one tool payload before it joins the tools bucket, so a single huge
// Read/Bash/compiler dump can't consume the whole window.
export function capToolPayload(value: unknown): string {
  const raw = stringifyPayload(value);
  if (!raw) return "";
  return raw.length > SEARCH_BUDGET.toolPayloadMax
    ? raw.slice(0, SEARCH_BUDGET.toolPayloadMax)
    : raw;
}

// Non-string payloads are flattened to their string leaves joined by newlines,
// NOT JSON.stringify'd: JSON turns a real newline into the two characters `\n`,
// which FTS5/FlexSearch tokenize glued to the next word (`\nFAILED` -> `nfailed`).
// Keys are dropped (`stdout`, `type`, ... would match every conversation); numbers
// and booleans carry nothing worth searching.
function stringifyPayload(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return "";
  const leaves: string[] = [];
  collectStrings(value, leaves);
  return leaves.join("\n");
}

// Image blocks carry their pixels inline: Claude `{type:"image", source:{type:"base64",
// data}}` (also the top-level toolUseResult of a Read on an image file) and Codex
// `{type:"input_image", image_url:"data:image/...;base64,..."}`. The blob matches nothing
// a user would search for and would fill the per-payload cap ahead of any text after it.
function isImageBlock(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "image" || type === "input_image";
}

function collectStrings(value: unknown, out: string[]): void {
  if (isImageBlock(value)) return;
  if (typeof value === "string") {
    if (value) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

// Extract the search-document delta from one already-parsed JSONL entry.
// Handles both Claude/Threadbase and Codex CLI line shapes so every indexing
// path — persistent, in-memory, both providers — shares one corpus definition.
export function extractSearchDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  if (entry.type === "response_item" || entry.type === "session_meta") {
    return extractCodexDelta(entry);
  }
  if (looksLikeGeminiRecord(entry)) {
    return extractGeminiDelta(entry);
  }
  if (looksLikeCursorChatEntry(entry)) {
    return extractCursorDelta(entry);
  }
  if (looksLikeCopilotEvent(entry)) {
    return extractCopilotDelta(entry);
  }
  if (looksLikeGrokAcpEntry(entry)) {
    return extractGrokAcpDelta(entry);
  }
  return extractClaudeDelta(entry);
}

function extractGrokAcpDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const params = entry.params;
  const update =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as { update?: Record<string, unknown> }).update
      : undefined;
  if (!update) return emptySearchDocument();
  const kind = update.sessionUpdate;
  if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
    const content = update.content;
    const text =
      typeof content === "string"
        ? content
        : content && typeof content === "object" && !Array.isArray(content)
          ? String((content as { text?: unknown }).text ?? "")
          : "";
    return { text, thinking: "", tools: "" };
  }
  if (kind === "tool_call")
    return { text: "", thinking: "", tools: capToolPayload(update.rawInput) };
  if (kind === "tool_call_update") {
    return { text: "", thinking: "", tools: capToolPayload(update.rawOutput ?? update.content) };
  }
  if (kind === "agent_thought_chunk") {
    const content = update.content;
    const thinking =
      content && typeof content === "object" && !Array.isArray(content)
        ? String((content as { text?: unknown }).text ?? "")
        : "";
    return { text: "", thinking, tools: "" };
  }
  return emptySearchDocument();
}

// Copilot's message text, tool-call arguments and tool output. Reuses the
// provider's own line mapping, so search indexes exactly what the conversation
// shows. Results arrive as separate `toolResults` messages, never on the call.
function extractCopilotDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const message = parseCopilotJsonlLine(JSON.stringify(entry));
  if (!message) return emptySearchDocument();
  const tools = [
    ...(message.metadata?.toolUseBlocks ?? []).map((block) => capToolPayload(block.input)),
    // Permission decisions ("Approved", denial feedback) carry `permission` and stay unindexed.
    ...(message.metadata?.toolResults ?? [])
      .filter((block) => !("permission" in block.content))
      .map((block) => capToolPayload(block.content.output)),
  ]
    .filter(Boolean)
    .join(SEP);
  return { text: message.text, thinking: "", tools };
}

// Gemini CLI's text, thoughts, tool arguments and tool output, through the
// provider's own record mapping.
// ponytail: per-line, so a reply rewritten as its tools complete is indexed once
// per rewrite and text a $rewindTo dropped stays searchable. Index from the
// replayed records in finalize if duplicate hits matter.
function extractGeminiDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const messages = geminiRecordToMessages(entry);
  const thinking = (Array.isArray(entry.thoughts) ? entry.thoughts : [])
    .map((t) => {
      const thought = t as { subject?: unknown; description?: unknown };
      return [thought.subject, thought.description].filter((s) => typeof s === "string").join(": ");
    })
    .filter(Boolean)
    .join(SEP);
  const tools = messages
    .flatMap((m) => [
      ...(m.metadata?.toolUseBlocks ?? []).map((block) => capToolPayload(block.input)),
      ...(m.metadata?.toolResults ?? []).map((block) => capToolPayload(block.content.output)),
    ])
    .filter(Boolean)
    .join(SEP);
  const text = messages
    .map((m) => m.text)
    .filter(Boolean)
    .join(SEP);
  return { text, thinking, tools };
}

function extractCursorDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const msg = entry.message as Record<string, unknown> | undefined;
  const content = msg?.content ?? entry.content;
  return {
    text: extractCursorSearchText(content),
    thinking: "",
    tools: extractClaudeToolContent(content),
  };
}

function extractCursorSearchText(content: unknown): string {
  if (typeof content === "string") return unwrapCursorUserText(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      const cleaned = unwrapCursorUserText(item);
      if (cleaned) parts.push(cleaned);
    } else if (
      (item?.type === "text" || item?.type === undefined) &&
      typeof item?.text === "string"
    ) {
      const cleaned = unwrapCursorUserText(item.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join(SEP);
}

function extractClaudeDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const type = entry.type;
  if (type !== "user" && type !== "assistant") return emptySearchDocument();
  if (entry.isMeta || entry.isCompactSummary === true) return emptySearchDocument();

  const msg = entry.message as Record<string, unknown> | undefined;
  const content = msg?.content;

  // `toolUseResult` is the same output the `tool_result` block already holds
  // (checked against ~353k real entries: ~97% of those with tool output add
  // nothing new), so indexing both just spends the tools budget twice. It is
  // only a fallback for when the block carries nothing.
  const tools = extractClaudeToolContent(content) || capToolPayload(entry.toolUseResult);

  return {
    text: extractClaudeText(content),
    thinking: type === "assistant" ? extractThinking(content).content : "",
    tools,
  };
}

// Human/assistant prose only. Deliberately NOT parser.extractTextContent():
// that helper folds `tool_result` strings into the same string as user text,
// which would let a large tool result eat the high-priority text window.
//
// It DOES keep extractTextContent's cleanSystemTags step, and that is
// mandatory: without it every user turn's <system-reminder> (CLAUDE.md dump,
// skill listing, memory block) lands in `text`, exhausting the window in a
// couple of turns and making every conversation on the machine a hit for tokens
// that only ever appear in those wrappers.
function extractClaudeText(content: unknown): string {
  if (typeof content === "string") return cleanSystemTags(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      const cleaned = cleanSystemTags(item);
      if (cleaned) parts.push(cleaned);
    } else if (item?.type === "text" && typeof item.text === "string") {
      const cleaned = cleanSystemTags(item.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join(SEP);
}

// Tool I/O is the payload, so it is NOT tag-cleaned — stripping it as if it
// were a prompt wrapper would delete the content being indexed. The per-payload
// cap is the safety valve instead.
function extractClaudeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item?.type === "tool_use") {
      const capped = capToolPayload(item.input);
      if (capped) parts.push(capped);
    } else if (item?.type === "tool_result") {
      const capped = capToolPayload(item.content);
      if (capped) parts.push(capped);
    }
  }
  return parts.join(SEP);
}

function extractCodexDelta(entry: Record<string, unknown>): SearchDocumentDelta {
  const payload = entry.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return emptySearchDocument();

  const ptype = payload.type as string;

  if (ptype === "function_call" || ptype === "custom_tool_call") {
    // custom_tool_call (apply_patch etc.) carries its body in `input`, not `arguments`.
    const body = ptype === "custom_tool_call" ? payload.input : payload.arguments;
    return { text: "", thinking: "", tools: capToolPayload(body) };
  }
  if (ptype === "function_call_output" || ptype === "custom_tool_call_output") {
    return { text: "", thinking: "", tools: capToolPayload(payload.output) };
  }
  if (ptype === "reasoning") {
    return { text: "", thinking: extractCodexReasoning(payload), tools: "" };
  }
  if (ptype === "message") {
    const role = payload.role;
    if (role !== "user" && role !== "assistant") return emptySearchDocument();
    return { text: extractCodexText(payload.content), thinking: "", tools: "" };
  }
  return emptySearchDocument();
}

// Codex reasoning carries its text under `summary` (and sometimes `content`),
// each a list of {type, text} blocks. Never a signature — there isn't one here,
// and on the Claude side the thinking signature is a base64 crypto blob that is
// pure noise in a search index.
function extractCodexReasoning(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["summary", "content"] as const) {
    const blocks = payload[key];
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (typeof block === "string") parts.push(block);
      else if (typeof block?.text === "string") parts.push(block.text);
    }
  }
  return parts.filter(Boolean).join(SEP);
}

function extractCodexText(content: unknown): string {
  if (typeof content === "string") return cleanSystemTags(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      const cleaned = cleanSystemTags(item);
      if (cleaned) parts.push(cleaned);
      continue;
    }
    const t = item?.type;
    if (
      (t === "input_text" || t === "output_text" || t === "text") &&
      typeof item.text === "string"
    ) {
      const cleaned = cleanSystemTags(item.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join(SEP);
}
