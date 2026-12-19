import { createHash } from "crypto";
import fg from "fast-glob";
import { statSync } from "fs";
import { stat } from "fs/promises";
import { basename, dirname } from "path";
import { canonicalPath } from "../canonical-path";
import { readJsonlLines } from "../jsonl-lines";
import { getLogger } from "../logger";
import { grokNameSlotsFor, readGrokSidecar } from "../name-stores";
import { applyNameCandidate, type NameSlots, resolveSessionName } from "../session-name";
import type {
  ContentTier,
  Conversation,
  ConversationMessage,
  ConversationMeta,
  MessageSender,
  MessageSnapshot,
  ToolUseBlock,
} from "../types";
import {
  type CursorAccumulator,
  finalizeCursorMeta,
  looksLikeCursorChatEntry,
  parseCursorJsonlLine,
  reduceCursorEntry,
} from "./cursor";
import {
  type DiscoveredConversationFile,
  GROK_BUILD_PROVIDER,
  type ScannerProvider,
} from "./provider";

// Grok Build history (verified grok 2.0.25 [unified] plus leftover 1.x dirs).
//
// 2.x (authoritative display transcript):
//   $GROK_HOME/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl
//   Cursor `{ role, message: { content } }` envelope. Sidecar title/cwd live in
//   $GROK_HOME/agent-host/sessions/<id>/meta.json — not in the JSONL.
//   session.sqlite is opaque blobs; chat_history is not written here.
//
// 1.x (legacy, still on disk after upgrade):
//   $GROK_HOME/sessions/<encoded-cwd>/<id>/updates.jsonl  (ACP stream)
//   sibling chat_history.jsonl is the raw model context — never indexed.
//
// One conversation per logical session: a 2.x transcript wins over a leftover
// updates.jsonl with the same session id. Cloud-agent stems (`bc-`) are skipped.

export interface GrokAccumulator {
  layout: "transcript" | "acp" | "";
  cursor: CursorAccumulator;
  sessionId: string;
  model: string | null;
  projectPath: string;
  latestTimestamp: string;
  messageCount: number;
  lastMessageSender: MessageSender;
  firstUser: MessageSnapshot | null;
  nameSlots: NameSlots;
  lastUser: MessageSnapshot | null;
  lastAssistant: MessageSnapshot | null;
  toolNames: string[];
  previewParts: string[];
  previewLength: number;
  snippetParts: string[];
  snippetLength: number;
  pendingRole: MessageSender | null;
  pendingText: string;
  pendingTimestamp: string;
}

const AGENT_HOST_RE = /[\\/]agent-host[\\/]/;
const TRANSCRIPTS_RE = /[\\/]agent-transcripts[\\/]/;
const COMPACTION_RE = /[\\/]compaction[\\/]/;
const SESSIONS_RE = /[\\/]sessions[\\/]/;
const UPDATES_RE = /[\\/]updates\.jsonl$/i;
const SUBAGENT_PATH_RE = /[\\/]subagents[\\/]/;
const ACP_METHODS = new Set(["session/update", "_x.ai/session/update"]);

export class GrokBuildProvider implements ScannerProvider<GrokAccumulator> {
  readonly name = GROK_BUILD_PROVIDER;

  async discover(roots: string[]): Promise<DiscoveredConversationFile[]> {
    const log = getLogger();
    const transcripts: DiscoveredConversationFile[] = [];
    const legacy: DiscoveredConversationFile[] = [];
    const transcriptIds = new Set<string>();

    for (const root of roots) {
      let paths: string[];
      try {
        paths = await fg(["**/agent-transcripts/**/*.jsonl", "**/updates.jsonl"], {
          cwd: root,
          absolute: true,
          dot: false,
          unique: true,
        });
      } catch (err) {
        log.warn({ root, err }, "grok-build discovery: glob failed");
        continue;
      }
      for (const filePath of paths) {
        try {
          const s = await stat(filePath);
          if (s.size <= 0) continue;
        } catch (err) {
          log.warn({ filePath, err }, "grok-build discovery: stat failed");
          continue;
        }
        const canonical = canonicalPath(filePath);
        if (isGrokAgentTranscriptPath(canonical)) {
          const id = sessionIdFromTranscriptPath(canonical);
          if (id.startsWith("bc-")) continue;
          transcriptIds.add(id);
          transcripts.push({ filePath: canonical, account: GROK_BUILD_PROVIDER });
          continue;
        }
        if (isGrokLegacyUpdatesPath(canonical)) {
          const id = sessionIdFromLegacyPath(canonical);
          if (id.startsWith("bc-")) continue;
          legacy.push({ filePath: canonical, account: GROK_BUILD_PROVIDER });
        }
      }
    }

    const keptLegacy = legacy.filter(
      (f) => !transcriptIds.has(sessionIdFromLegacyPath(f.filePath)),
    );
    return [...transcripts, ...keptLegacy];
  }

  canParse(filePath: string, sample: string): boolean {
    if (isGrokLegacyUpdatesPath(filePath)) {
      return sampleHasGrokAcp(sample);
    }
    if (!isGrokAgentTranscriptPath(filePath)) return false;
    for (const line of sample.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        if (looksLikeCursorChatEntry(e)) return true;
        if (e.type === "user" || e.type === "assistant") return true;
        if (e.type === "session_meta" || e.type === "response_item" || e.type === "event_msg") {
          return true;
        }
      } catch {}
    }
    return false;
  }

  createEmptyAccumulator(): GrokAccumulator {
    return emptyGrokAccumulator();
  }

  reduceEntry(acc: GrokAccumulator, entry: Record<string, unknown>, tier: ContentTier): void {
    reduceGrokEntry(acc, entry, tier);
  }

  finalize(
    acc: GrokAccumulator,
    filePath: string,
    account: string,
    tier: ContentTier,
  ): ConversationMeta | null {
    return finalizeGrokMeta(acc, filePath, account, tier);
  }
}

export function isGrokAgentTranscriptPath(filePath: string): boolean {
  return (
    AGENT_HOST_RE.test(filePath) && TRANSCRIPTS_RE.test(filePath) && !COMPACTION_RE.test(filePath)
  );
}

export function isGrokLegacyUpdatesPath(filePath: string): boolean {
  return SESSIONS_RE.test(filePath) && UPDATES_RE.test(filePath) && !AGENT_HOST_RE.test(filePath);
}

export function looksLikeGrokAcpEntry(entry: Record<string, unknown>): boolean {
  return typeof entry.method === "string" && ACP_METHODS.has(entry.method);
}

function sampleHasGrokAcp(sample: string): boolean {
  for (const line of sample.split("\n")) {
    if (!line.trim()) continue;
    try {
      if (looksLikeGrokAcpEntry(JSON.parse(line) as Record<string, unknown>)) return true;
    } catch {}
  }
  return false;
}

function sessionIdFromTranscriptPath(filePath: string): string {
  return basename(filePath, ".jsonl");
}

function sessionIdFromLegacyPath(filePath: string): string {
  return basename(dirname(filePath));
}

function emptyCursorAccumulator(): CursorAccumulator {
  return {
    sessionId: "",
    latestTimestamp: "",
    messageCount: 0,
    lastMessageSender: "user",
    isSubagent: false,
    parentSessionUuid: null,
    subagentId: null,
    firstUser: null,
    nameSlots: {},
    lastUser: null,
    lastAssistant: null,
    isImportedFromClaude: false,
    isImportedFromCodex: false,
    toolNames: [],
    previewParts: [],
    previewLength: 0,
    snippetParts: [],
    snippetLength: 0,
  };
}

function emptyGrokAccumulator(): GrokAccumulator {
  return {
    layout: "",
    cursor: emptyCursorAccumulator(),
    sessionId: "",
    model: null,
    projectPath: "",
    latestTimestamp: "",
    messageCount: 0,
    lastMessageSender: "user",
    firstUser: null,
    nameSlots: {},
    lastUser: null,
    lastAssistant: null,
    toolNames: [],
    previewParts: [],
    previewLength: 0,
    snippetParts: [],
    snippetLength: 0,
    pendingRole: null,
    pendingText: "",
    pendingTimestamp: "",
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function grokUpdate(entry: Record<string, unknown>): Record<string, unknown> | null {
  const params = asRecord(entry.params);
  return asRecord(params?.update);
}

function chunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === "string") return content;
  const rec = asRecord(content);
  return rec ? asString(rec.text) : "";
}

function isoTimestamp(value: unknown): string {
  const raw = asString(value);
  if (!raw) return "";
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
}

function foldGrokMessage(
  acc: GrokAccumulator,
  role: MessageSender,
  text: string,
  timestamp: string,
  tier: ContentTier,
): void {
  if (!text) return;
  if (timestamp && (!acc.latestTimestamp || timestamp > acc.latestTimestamp)) {
    acc.latestTimestamp = timestamp;
  }
  acc.messageCount++;
  acc.lastMessageSender = role;
  const snapshot: MessageSnapshot = { text: text.slice(0, 200), timestamp };
  if (role === "user") {
    if (!acc.firstUser) acc.firstUser = snapshot;
    acc.lastUser = snapshot;
    acc.nameSlots = applyNameCandidate(
      acc.nameSlots,
      "firstUserMessage",
      text,
      GROK_BUILD_PROVIDER,
    );
  } else {
    acc.lastAssistant = snapshot;
  }
  if (acc.previewLength < tier.previewMax) {
    acc.previewParts.push(text);
    acc.previewLength += text.length;
  }
  if (acc.snippetLength < tier.snippetMax) {
    const remaining = tier.snippetMax - acc.snippetLength;
    acc.snippetParts.push(text.length > remaining ? text.slice(0, remaining) : text);
    acc.snippetLength += Math.min(text.length, remaining);
  }
}

function flushAcpPending(acc: GrokAccumulator, tier: ContentTier): void {
  if (acc.pendingRole && acc.pendingText) {
    foldGrokMessage(acc, acc.pendingRole, acc.pendingText, acc.pendingTimestamp, tier);
  }
  acc.pendingRole = null;
  acc.pendingText = "";
  acc.pendingTimestamp = "";
}

function appendAcpChunk(
  acc: GrokAccumulator,
  role: MessageSender,
  text: string,
  timestamp: string,
  tier: ContentTier,
): void {
  if (!text) return;
  if (acc.pendingRole && acc.pendingRole !== role) flushAcpPending(acc, tier);
  acc.pendingRole = role;
  acc.pendingText += text;
  if (timestamp) acc.pendingTimestamp = timestamp;
}

function noteAcpSessionId(acc: GrokAccumulator, entry: Record<string, unknown>): void {
  if (acc.sessionId) return;
  const params = asRecord(entry.params);
  const id = asString(params?.sessionId);
  if (id) acc.sessionId = id;
}

function reduceAcpEntry(
  acc: GrokAccumulator,
  entry: Record<string, unknown>,
  tier: ContentTier,
): void {
  const update = grokUpdate(entry);
  if (!update) return;
  noteAcpSessionId(acc, entry);
  const kind = asString(update.sessionUpdate);
  const timestamp = isoTimestamp(entry.timestamp);

  if (kind === "user_message_chunk") {
    appendAcpChunk(acc, "user", chunkText(update), timestamp, tier);
    return;
  }
  if (kind === "agent_message_chunk") {
    appendAcpChunk(acc, "assistant", chunkText(update), timestamp, tier);
    return;
  }

  flushAcpPending(acc, tier);

  if (kind === "tool_call") {
    const title = asString(update.title);
    if (title && !acc.toolNames.includes(title)) acc.toolNames.push(title);
    return;
  }
}

export function reduceGrokEntry(
  acc: GrokAccumulator,
  entry: Record<string, unknown>,
  tier: ContentTier,
): void {
  if (looksLikeGrokAcpEntry(entry)) {
    if (!acc.layout) acc.layout = "acp";
    if (acc.layout !== "acp") return;
    reduceAcpEntry(acc, entry, tier);
    return;
  }
  if (!acc.layout) acc.layout = "transcript";
  if (acc.layout !== "transcript") return;
  reduceCursorEntry(acc.cursor, entry, tier);
}

export function finalizeGrokMeta(
  acc: GrokAccumulator,
  filePath: string,
  account: string,
  tier: ContentTier,
): ConversationMeta | null {
  if (acc.layout === "acp") flushAcpPending(acc, tier);

  if (acc.layout === "transcript") {
    const cursorMeta = finalizeCursorMeta(acc.cursor, filePath, account, tier);
    if (!cursorMeta) return null;
    const sidecar = readGrokSidecar(filePath, cursorMeta.sessionId);
    const nameSlots = {
      ...cursorMeta.nameSlots,
      ...grokNameSlotsFor(filePath, cursorMeta.sessionId),
    };
    const projectPath = sidecar.projectPath || cursorMeta.projectPath;
    return {
      ...cursorMeta,
      provider: GROK_BUILD_PROVIDER,
      nameSlots,
      sessionName: resolveSessionName(nameSlots).name ?? "",
      projectPath,
      projectName: getShortProjectName(projectPath),
      model: sidecar.model ?? cursorMeta.model,
      timestamp: cursorMeta.timestamp || sidecar.timestamp || cursorMeta.timestamp,
    };
  }

  if (acc.messageCount === 0) return null;

  const sessionId = acc.sessionId || sessionIdFromLegacyPath(filePath);
  const sidecar = readGrokSidecar(filePath, sessionId);
  const nameSlots = { ...acc.nameSlots, ...grokNameSlotsFor(filePath, sessionId) };
  const projectPath = sidecar.projectPath || acc.projectPath || projectFromLegacyPath(filePath);
  const kind: "conversation" | "task" =
    acc.lastAssistant === null && acc.toolNames.length > 0 ? "task" : "conversation";
  const isSubagent = SUBAGENT_PATH_RE.test(filePath);

  return {
    id: filePath,
    filePath,
    provider: GROK_BUILD_PROVIDER,
    kind,
    externalSessionId: sessionId,
    sessionId,
    sessionName: resolveSessionName(nameSlots).name ?? "",
    nameSlots,
    projectPath,
    projectName: getShortProjectName(projectPath),
    account,
    timestamp: acc.latestTimestamp || sidecar.timestamp || fileMtimeIso(filePath),
    messageCount: acc.messageCount,
    lastMessageSender: acc.lastMessageSender,
    preview: acc.previewParts.join(" ").slice(0, tier.previewMax),
    contentSnippet: acc.snippetParts.join(" "),
    gitBranch: null,
    model: sidecar.model ?? acc.model,
    isSubagent,
    parentSessionId: null,
    isTeammate: false,
    teamName: null,
    toolNames: acc.toolNames,
    firstMessage: acc.firstUser,
    lastMessage: acc.lastAssistant ?? acc.lastUser,
    lastPrompt: acc.lastUser?.text || undefined,
  };
}

function projectFromLegacyPath(filePath: string): string {
  const encoded = basename(dirname(dirname(filePath)));
  try {
    const decoded = decodeURIComponent(encoded);
    if (decoded.startsWith("/") || /^[A-Za-z]:/.test(decoded)) return decoded;
  } catch {}
  return encoded;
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

// 2.x transcripts are the Cursor envelope, so a host can fold them with
// parseCursorJsonlLine. ACP `updates.jsonl` is a streamed chunk log: one line is
// not a message. Streamer must use parseGrokConversation (or the provider
// reducer) for legacy files — parseGrokJsonlLine returns null on those lines.
export function parseGrokJsonlLine(line: string, index?: number): ConversationMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (looksLikeGrokAcpEntry(entry)) return null;
  return parseCursorJsonlLine(trimmed, index);
}

function acpToolBlock(update: Record<string, unknown>): ToolUseBlock | null {
  const id = asString(update.toolCallId);
  const name = asString(update.title);
  if (!id || !name) return null;
  const input = asRecord(update.rawInput) ?? {};
  return { id, name, input };
}

function grokAcpMessageUuid(line: string, role: MessageSender, index: number): string {
  const hash = createHash("sha1").update(line).digest("hex").slice(0, 16);
  return `grok-build-${role}-${index}-${hash}`;
}

export async function parseGrokConversation(
  filePath: string,
  account: string,
): Promise<Conversation | null> {
  const log = getLogger();

  if (isGrokLegacyUpdatesPath(filePath)) {
    return parseGrokAcpConversation(filePath, account);
  }

  const messages: ConversationMessage[] = [];
  const textParts: string[] = [];
  let latestTimestamp = "";
  let lastUserText = "";
  let nameSlots: NameSlots = {};

  try {
    for await (const line of readJsonlLines(filePath)) {
      const message = parseGrokJsonlLine(line, messages.length);
      if (!message) continue;
      if (message.timestamp && (!latestTimestamp || message.timestamp > latestTimestamp)) {
        latestTimestamp = message.timestamp;
      }
      messages.push(message);
      if (!message.text) continue;
      textParts.push(message.text);
      if (message.role === "user") lastUserText = message.text;
    }
  } catch (err) {
    log.warn({ filePath, err }, "parseGrokConversation: read failed");
    return null;
  }

  if (messages.length === 0) return null;

  const sessionId = sessionIdFromTranscriptPath(filePath);
  const sidecar = readGrokSidecar(filePath, sessionId);
  nameSlots = { ...nameSlots, ...grokNameSlotsFor(filePath, sessionId) };
  const projectPath = sidecar.projectPath || dirname(dirname(dirname(filePath)));

  return {
    id: filePath,
    filePath,
    projectPath,
    projectName: getShortProjectName(projectPath),
    sessionId,
    sessionName: resolveSessionName(nameSlots).name ?? "",
    messages,
    fullText: textParts.join(" "),
    timestamp: latestTimestamp || sidecar.timestamp || fileMtimeIso(filePath),
    messageCount: messages.length,
    account,
    lastPrompt: lastUserText || undefined,
  };
}

async function parseGrokAcpConversation(
  filePath: string,
  account: string,
): Promise<Conversation | null> {
  const log = getLogger();
  const messages: ConversationMessage[] = [];
  const textParts: string[] = [];
  let latestTimestamp = "";
  let lastUserText = "";
  let pendingRole: MessageSender | null = null;
  let pendingText = "";
  let pendingTimestamp = "";
  let pendingLine = "";
  let sessionId = sessionIdFromLegacyPath(filePath);

  const flush = () => {
    if (!pendingRole || !pendingText) {
      pendingRole = null;
      pendingText = "";
      pendingTimestamp = "";
      pendingLine = "";
      return;
    }
    const index = messages.length;
    messages.push({
      role: pendingRole,
      text: pendingText,
      timestamp: pendingTimestamp,
      uuid: grokAcpMessageUuid(pendingLine, pendingRole, index),
    });
    textParts.push(pendingText);
    if (pendingRole === "user") lastUserText = pendingText;
    if (pendingTimestamp && (!latestTimestamp || pendingTimestamp > latestTimestamp)) {
      latestTimestamp = pendingTimestamp;
    }
    pendingRole = null;
    pendingText = "";
    pendingTimestamp = "";
    pendingLine = "";
  };

  try {
    for await (const line of readJsonlLines(filePath)) {
      if (!line.trim()) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!looksLikeGrokAcpEntry(entry)) continue;
      const params = asRecord(entry.params);
      if (!sessionId) sessionId = asString(params?.sessionId);
      const update = grokUpdate(entry);
      if (!update) continue;
      const kind = asString(update.sessionUpdate);
      const timestamp = isoTimestamp(entry.timestamp);

      if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
        const role: MessageSender = kind === "user_message_chunk" ? "user" : "assistant";
        const text = chunkText(update);
        if (!text) continue;
        if (pendingRole && pendingRole !== role) flush();
        pendingRole = role;
        pendingText += text;
        if (timestamp) pendingTimestamp = timestamp;
        pendingLine = line;
        continue;
      }

      flush();

      if (kind === "tool_call") {
        const block = acpToolBlock(update);
        if (!block) continue;
        const index = messages.length;
        messages.push({
          role: "assistant",
          text: "",
          timestamp,
          uuid: grokAcpMessageUuid(line, "assistant", index),
          metadata: { toolUses: [block.name], toolUseBlocks: [block] },
        });
      }
    }
  } catch (err) {
    log.warn({ filePath, err }, "parseGrokAcpConversation: read failed");
    return null;
  }

  flush();
  if (messages.length === 0) return null;

  const sidecar = readGrokSidecar(filePath, sessionId);
  const nameSlots = grokNameSlotsFor(filePath, sessionId);
  const projectPath = sidecar.projectPath || projectFromLegacyPath(filePath);

  return {
    id: filePath,
    filePath,
    projectPath,
    projectName: getShortProjectName(projectPath),
    sessionId,
    sessionName: resolveSessionName(nameSlots).name ?? lastUserText,
    messages,
    fullText: textParts.join(" "),
    timestamp: latestTimestamp || sidecar.timestamp || fileMtimeIso(filePath),
    messageCount: messages.length,
    account,
    lastPrompt: lastUserText || undefined,
  };
}
