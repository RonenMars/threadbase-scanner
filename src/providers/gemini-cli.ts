import fg from "fast-glob";
import { readFileSync, statSync } from "fs";
import { stat } from "fs/promises";
import { basename, dirname, join, sep } from "path";
import { canonicalPath } from "../canonical-path";
import { readJsonlLines } from "../jsonl-lines";
import { getLogger } from "../logger";
import { applyNameCandidate, type NameSlots, resolveSessionName } from "../session-name";
import type {
  ContentTier,
  Conversation,
  ConversationMessage,
  ConversationMeta,
  MessageSnapshot,
  ToolUseBlock,
} from "../types";
import {
  type DiscoveredConversationFile,
  GEMINI_CLI_PROVIDER,
  type ScannerProvider,
} from "./provider";

// Gemini CLI keeps one file per session under its home (`GEMINI_DIR`, default
// ~/.gemini): `tmp/<project>/chats/session-<time>-<id8>.jsonl`, and a subagent's
// as `tmp/<project>/chats/<parentSessionId>/<id>.jsonl`. `tmp/<project>/.project_root`
// holds the project's absolute path (verified on Gemini CLI 0.74.1).
//
// The file is a log, not a message list. Line 1 is the header
// `{ sessionId, projectHash, startTime, lastUpdated, kind }`; after it:
//   { id, type, content, ... }   a message record. A later line with the same id
//                                replaces it in place (a reply is rewritten as
//                                its tool calls complete).
//   { $set: {...} }              header update (lastUpdated, summary, ...);
//                                `$set.messages` replaces every record.
//   { $patch: { id?, updates?, removeIds?, orderIds? } }  edits records by id.
//   { $rewindTo: id }            drops that record and everything after it.
// So a message can only be read once the whole file is replayed: the accumulator
// keeps the records by id, exactly as Gemini CLI's own loader does, and every
// message is built in finalize.
//
// Older Gemini CLI wrote a session as one JSON document, `session-*.json`: the
// header with every record in `messages`. Gemini CLI still reads those, and on
// resume appends them to a new `.jsonl` beside the `.json`, which it keeps; so a
// `.json` with a `.jsonl` twin is skipped as the same session.
//
// Record types: user (content is a string or Part[]; text parts are the prompt,
// functionResponse parts are tool results), gemini (content, toolCalls[], thoughts[],
// model), error (a failed turn, shown as the assistant's reply), info/warning (UI
// notices, not indexed). A user record that starts with <session_context> or
// <hook_context> is context Gemini CLI injected, not a prompt.
export interface GeminiAccumulator {
  sessionId: string;
  kind: string;
  summary: string;
  directories: string[];
  // ponytail: a Map is not serializable state; Gemini is a full-reparse provider,
  // so nothing resumes an accumulator. Use [id, record][] if that changes.
  records: Map<string, Record<string, unknown>>;
}

type GeminiRecord = Record<string, unknown>;

export class GeminiCliProvider implements ScannerProvider<GeminiAccumulator> {
  readonly name = GEMINI_CLI_PROVIDER;

  async discover(roots: string[]): Promise<DiscoveredConversationFile[]> {
    const log = getLogger();
    const results: DiscoveredConversationFile[] = [];
    for (const root of roots) {
      let paths: string[];
      try {
        // Accept the Gemini home or its tmp/ directory.
        paths = await fg(
          [
            "tmp/*/chats/session-*.{json,jsonl}",
            "tmp/*/chats/*/*.{json,jsonl}",
            "*/chats/session-*.{json,jsonl}",
            "*/chats/*/*.{json,jsonl}",
          ],
          { cwd: root, absolute: true, dot: false, unique: true },
        );
      } catch (err) {
        log.warn({ root, err }, "gemini discovery: glob failed");
        continue;
      }
      const found = new Set(paths);
      for (const filePath of paths) {
        if (found.has(`${filePath}l`)) continue;
        try {
          const s = await stat(filePath);
          if (s.size > 0) results.push({ filePath: canonicalPath(filePath), account: "gemini" });
        } catch (err) {
          log.warn({ filePath, err }, "gemini discovery: stat failed");
        }
      }
    }
    return results;
  }

  canParse(filePath: string, sample: string): boolean {
    if (filePath.endsWith(".json")) {
      return /"sessionId"\s*:\s*"/.test(sample) && /"projectHash"\s*:\s*"/.test(sample);
    }
    for (const line of sample.split("\n")) {
      if (!line.trim()) continue;
      try {
        if (isGeminiHeader(JSON.parse(line) as GeminiRecord)) return true;
      } catch {}
    }
    return false;
  }

  createEmptyAccumulator(): GeminiAccumulator {
    return { sessionId: "", kind: "", summary: "", directories: [], records: new Map() };
  }

  reduceEntry(acc: GeminiAccumulator, entry: GeminiRecord, _tier: ContentTier): void {
    applyGeminiLine(acc, entry);
  }

  // Index the replayed records: a reply rewritten as its tools complete counts
  // once, and records a $rewindTo or removeIds dropped are not searchable.
  searchEntries(acc: GeminiAccumulator): Iterable<GeminiRecord> {
    return acc.records.values();
  }

  finalize(
    acc: GeminiAccumulator,
    filePath: string,
    account: string,
    tier: ContentTier,
  ): ConversationMeta | null {
    return finalizeGeminiMeta(acc, filePath, account, tier);
  }
}

// Only the header names a session; no other provider's line has both keys.
function isGeminiHeader(entry: GeminiRecord): boolean {
  return typeof entry.sessionId === "string" && typeof entry.projectHash === "string";
}

const MESSAGE_TYPES = new Set(["user", "gemini", "error", "info", "warning"]);

// A message record, told apart from Claude lines (which nest `message` and use
// `uuid`) and Copilot events (which carry `data`).
export function looksLikeGeminiRecord(entry: GeminiRecord): boolean {
  return (
    typeof entry.id === "string" &&
    MESSAGE_TYPES.has(entry.type as string) &&
    "content" in entry &&
    !("message" in entry) &&
    !("data" in entry)
  );
}

const asString = (v: unknown): string => (typeof v === "string" ? v : "");

function asRecord(v: unknown): GeminiRecord | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as GeminiRecord) : null;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function readHeader(acc: GeminiAccumulator, fields: GeminiRecord): void {
  if (typeof fields.sessionId === "string" && !acc.sessionId) acc.sessionId = fields.sessionId;
  if (typeof fields.kind === "string") acc.kind = fields.kind;
  if (typeof fields.summary === "string") acc.summary = fields.summary;
  if (Array.isArray(fields.directories)) {
    acc.directories = fields.directories.filter((d): d is string => typeof d === "string");
  }
}

function replaceAllRecords(acc: GeminiAccumulator, messages: unknown): void {
  if (!Array.isArray(messages)) return;
  acc.records.clear();
  for (const m of messages) {
    const record = asRecord(m);
    if (record && typeof record.id === "string") acc.records.set(record.id, record);
  }
}

function applyPatch(acc: GeminiAccumulator, patch: GeminiRecord): void {
  const id = asString(patch.id);
  const existing = acc.records.get(id);
  if (!existing) return;
  const next = { ...existing };
  if (patch.content !== undefined) next.content = patch.content;
  if (Array.isArray(patch.toolCalls) && Array.isArray(existing.toolCalls)) {
    next.toolCalls = existing.toolCalls.map((call) => {
      const c = asRecord(call);
      const update = patch.toolCalls
        ? asArray(patch.toolCalls)
            .map(asRecord)
            .find((p) => p && c && p.id === c.id && "result" in p)
        : undefined;
      return update && c ? { ...c, result: update.result } : call;
    });
  }
  acc.records.set(id, next);
}

// One log line, applied in Gemini CLI's own order of checks.
export function applyGeminiLine(acc: GeminiAccumulator, entry: GeminiRecord): void {
  if (typeof entry.$rewindTo === "string") {
    const ids = [...acc.records.keys()];
    const at = ids.indexOf(entry.$rewindTo);
    if (at === -1) acc.records.clear();
    else for (const id of ids.slice(at)) acc.records.delete(id);
    return;
  }
  const patch = asRecord(entry.$patch);
  if (patch) {
    if (typeof patch.id === "string") applyPatch(acc, patch);
    for (const update of asArray(patch.updates)) {
      const u = asRecord(update);
      if (u && typeof u.id === "string") applyPatch(acc, u);
    }
    for (const id of asArray(patch.removeIds)) if (typeof id === "string") acc.records.delete(id);
    if (Array.isArray(patch.orderIds)) {
      const ordered = patch.orderIds.filter(
        (id): id is string => typeof id === "string" && acc.records.has(id),
      );
      const moved = new Set(ordered);
      const entries = [...acc.records].filter(([id]) => !moved.has(id));
      for (const id of ordered) entries.push([id, acc.records.get(id) as GeminiRecord]);
      acc.records = new Map(entries);
    }
    return;
  }
  if (typeof entry.id === "string") {
    acc.records.set(entry.id, entry);
    return;
  }
  const set = asRecord(entry.$set);
  if (set) {
    replaceAllRecords(acc, set.messages);
    readHeader(acc, set);
    return;
  }
  if (isGeminiHeader(entry)) {
    readHeader(acc, entry);
    if (Array.isArray(entry.messages)) {
      for (const m of entry.messages) {
        const record = asRecord(m);
        if (record && typeof record.id === "string") acc.records.set(record.id, record);
      }
    }
  }
}

function isInjectedContext(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("<session_context>") || t.startsWith("<hook_context>");
}

// Text parts only: functionCall/functionResponse parts are tool traffic, and a
// part flagged `thought` is reasoning, not the reply.
function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  return asArray(content)
    .map(asRecord)
    .filter((p) => p && typeof p.text === "string" && p.thought !== true)
    .map((p) => (p as GeminiRecord).text as string)
    .join("");
}

function toolUseBlocks(record: GeminiRecord): ToolUseBlock[] {
  const blocks: ToolUseBlock[] = [];
  for (const item of asArray(record.toolCalls)) {
    const call = asRecord(item);
    const name = asString(call?.name);
    if (!call || !name) continue;
    blocks.push({ id: asString(call.id), name, input: asRecord(call.args) ?? {} });
  }
  return blocks;
}

function toolResultMessage(record: GeminiRecord): ConversationMessage | null {
  const results = asArray(record.content)
    .map((part) => asRecord(asRecord(part)?.functionResponse))
    .filter((fr): fr is GeminiRecord => fr !== null && typeof fr.id === "string")
    .map((fr) => {
      const response = asRecord(fr.response);
      const error = asString(response?.error);
      return {
        toolUseId: fr.id as string,
        type: "generic" as const,
        content: { output: error || asString(response?.output) },
        ...(error ? { isError: true } : {}),
      };
    });
  if (results.length === 0) return null;
  return {
    role: "user",
    text: "",
    timestamp: asString(record.timestamp),
    uuid: asString(record.id),
    isToolResult: true,
    metadata: { toolResults: results },
  };
}

// One record → the messages it shows. Stateless: callers pass replayed records.
export function geminiRecordToMessages(record: GeminiRecord): ConversationMessage[] {
  const timestamp = asString(record.timestamp);
  const uuid = asString(record.id);
  if (record.type === "user") {
    const out: ConversationMessage[] = [];
    const text = partsText(record.content).trim();
    if (text && !isInjectedContext(text)) out.push({ role: "user", text, timestamp, uuid });
    const results = toolResultMessage(record);
    if (results) out.push(results);
    return out;
  }
  if (record.type === "gemini") {
    const text = partsText(record.content).trim();
    const blocks = toolUseBlocks(record);
    if (!text && blocks.length === 0) return [];
    const model = asString(record.model);
    const metadata = {
      ...(model ? { model } : {}),
      ...(blocks.length > 0 ? { toolUses: blocks.map((b) => b.name), toolUseBlocks: blocks } : {}),
    };
    return [
      {
        role: "assistant",
        text,
        timestamp,
        uuid,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      },
    ];
  }
  if (record.type === "error") {
    const text = partsText(record.content).trim();
    return text ? [{ role: "assistant", text, timestamp, uuid }] : [];
  }
  return [];
}

function replayedMessages(acc: GeminiAccumulator): ConversationMessage[] {
  return [...acc.records.values()].flatMap(geminiRecordToMessages);
}

// `tmp/<project>/.project_root`, above `chats/` (and a subagent's parent folder).
function projectRootFor(filePath: string): string {
  const parts = filePath.split(sep);
  const chats = parts.lastIndexOf("chats");
  if (chats < 1) return "";
  try {
    return readFileSync(join(parts.slice(0, chats).join(sep), ".project_root"), "utf8").trim();
  } catch {
    return "";
  }
}

function sessionIdFromPath(filePath: string): string {
  return basename(filePath, ".jsonl");
}

function getShortProjectName(fullPath: string): string {
  return fullPath.split(/[/\\]/).filter(Boolean).slice(-3).join("/");
}

function fileMtimeIso(filePath: string): string {
  try {
    return new Date(statSync(filePath).mtimeMs).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function nameSlotsFor(acc: GeminiAccumulator, messages: ConversationMessage[]): NameSlots {
  const firstUser = messages.find((m) => m.role === "user" && m.text);
  let slots = applyNameCandidate({}, "firstUserMessage", firstUser?.text, GEMINI_CLI_PROVIDER);
  // Gemini CLI generates `summary`; the user cannot set it, so it is a toolTitle.
  slots = applyNameCandidate(slots, "toolTitle", acc.summary || undefined, GEMINI_CLI_PROVIDER);
  return slots;
}

export function finalizeGeminiMeta(
  acc: GeminiAccumulator,
  filePath: string,
  account: string,
  tier: ContentTier,
): ConversationMeta | null {
  const messages = replayedMessages(acc);
  const texts = messages.filter((m) => m.text);
  if (texts.length === 0) return null;

  const toolNames: string[] = [];
  let model: string | null = null;
  let latest = "";
  for (const m of messages) {
    for (const name of m.metadata?.toolUses ?? [])
      if (!toolNames.includes(name)) toolNames.push(name);
    if (m.metadata?.model) model = m.metadata.model;
    if (m.timestamp > latest) latest = m.timestamp;
  }
  const snap = (m: ConversationMessage | undefined): MessageSnapshot | null =>
    m ? { text: m.text.slice(0, 200), timestamp: m.timestamp } : null;
  const users = texts.filter((m) => m.role === "user");
  const lastUser = users.at(-1);
  const lastAssistant = texts.filter((m) => m.role === "assistant").at(-1);

  const preview: string[] = [];
  let previewLength = 0;
  for (const m of texts) {
    if (previewLength >= tier.previewMax) break;
    preview.push(m.text);
    previewLength += m.text.length;
  }

  const sessionId = acc.sessionId || sessionIdFromPath(filePath);
  const projectPath = projectRootFor(filePath) || acc.directories[0] || "";
  const isSubagent = acc.kind === "subagent";
  const nameSlots = nameSlotsFor(acc, messages);

  return {
    id: filePath,
    filePath,
    provider: GEMINI_CLI_PROVIDER,
    kind: lastAssistant === undefined && toolNames.length > 0 ? "task" : "conversation",
    externalSessionId: sessionId,
    sessionId,
    sessionName: resolveSessionName(nameSlots).name ?? "",
    nameSlots,
    projectPath,
    projectName: getShortProjectName(projectPath),
    account,
    timestamp: latest || fileMtimeIso(filePath),
    messageCount: texts.length,
    lastMessageSender: texts[texts.length - 1].role,
    preview: preview.join(" ").slice(0, tier.previewMax),
    contentSnippet: texts
      .map((m) => m.text)
      .join(" ")
      .slice(0, tier.snippetMax),
    gitBranch: null,
    model,
    // A subagent's file sits in a folder named for its parent session.
    isSubagent,
    parentSessionId: isSubagent ? basename(dirname(filePath)) : null,
    isTeammate: false,
    teamName: null,
    toolNames,
    firstMessage: snap(users[0]),
    lastMessage: snap(lastAssistant ?? lastUser),
    lastPrompt: lastUser?.text || undefined,
  };
}

export async function parseGeminiConversation(
  filePath: string,
  account: string,
): Promise<Conversation | null> {
  const acc = new GeminiCliProvider().createEmptyAccumulator();
  try {
    for await (const line of readJsonlLines(filePath)) {
      if (!line.trim()) continue;
      try {
        applyGeminiLine(acc, JSON.parse(line) as GeminiRecord);
      } catch {}
    }
  } catch (err) {
    getLogger().warn({ filePath, err }, "parseGeminiConversation: read failed");
    return null;
  }
  const messages = replayedMessages(acc);
  if (messages.length === 0) return null;
  const projectPath = projectRootFor(filePath) || acc.directories[0] || "";
  const texts = messages.filter((m) => m.text);
  const lastUser = texts.filter((m) => m.role === "user").at(-1);
  const latest = messages.reduce((t, m) => (m.timestamp > t ? m.timestamp : t), "");
  return {
    id: filePath,
    filePath,
    projectPath,
    projectName: getShortProjectName(projectPath),
    sessionId: acc.sessionId || sessionIdFromPath(filePath),
    sessionName: resolveSessionName(nameSlotsFor(acc, messages)).name ?? "",
    messages,
    fullText: texts.map((m) => m.text).join(" "),
    timestamp: latest || fileMtimeIso(filePath),
    messageCount: messages.length,
    account,
    lastPrompt: lastUser?.text || undefined,
  };
}
