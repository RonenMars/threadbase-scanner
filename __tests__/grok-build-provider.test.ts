import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexCliProvider } from "../src/providers/codex-cli";
import { CursorProvider } from "../src/providers/cursor";
import {
  GrokBuildProvider,
  parseGrokConversation,
  parseGrokJsonlLine,
} from "../src/providers/grok-build";
import { parseMetaWithProvider } from "../src/providers/parse";
import { canonicalizeProviderName } from "../src/providers/provider";
import { ThreadbaseProvider } from "../src/providers/threadbase";
import { ConversationScanner } from "../src/scanner";
import { extractSearchDelta } from "../src/search-document";
import { resolveTier } from "../src/tiers";
import type { ConversationMeta } from "../src/types";

const FIXTURES = join(__dirname, "..", "__fixtures__", "grok-build");
const CODEX_FIXTURES = join(__dirname, "..", "__fixtures__", "codex-cli");
const CURSOR_FIXTURES = join(__dirname, "..", "__fixtures__", "cursor");
const CLAUDE_FIXTURES = join(__dirname, "..", "__fixtures__");
const TIER = resolveTier("standard");
const LEGACY_ID = "01a0e8b9-d43c-7510-a1e9-7989be241d80";

function parse(file: string): Promise<ConversationMeta | null> {
  return parseMetaWithProvider(new GrokBuildProvider(), join(FIXTURES, file), "grok-build", TIER);
}

function plantTranscript(
  grokHome: string,
  sessionId: string,
  fixture: string,
  slug = "Users-dev-widget",
): string {
  const dest = join(
    grokHome,
    "agent-host",
    "projects",
    slug,
    "agent-transcripts",
    sessionId,
    `${sessionId}.jsonl`,
  );
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(join(FIXTURES, fixture), dest);
  return dest;
}

function plantSidecar(grokHome: string, sessionId: string, title = "Reverse a Python list"): void {
  const dir = join(grokHome, "agent-host", "sessions", sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      sessionId,
      origin: "host-native",
      createdAtMs: 1718730000000,
      updatedAtMs: 1718730060000,
      title,
      isArchived: false,
      workspacePaths: ["/tmp/example-project"],
    }),
  );
  writeFileSync(join(dir, "grok-session-model"), "grok-4");
}

function plantLegacy(
  grokHome: string,
  sessionId: string,
  fixture = "legacy-updates.jsonl",
): string {
  const dest = join(
    grokHome,
    "sessions",
    encodeURIComponent("/tmp/example-project"),
    sessionId,
    "updates.jsonl",
  );
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(join(FIXTURES, fixture), dest);
  writeFileSync(
    join(dest, "..", "summary.json"),
    JSON.stringify({
      generated_title: "Legacy reverse list",
      current_model_id: "grok-4",
      git_root_dir: "/tmp/example-project",
      created_at: "2026-06-18T17:22:00.000Z",
      updated_at: "2026-06-18T17:22:04.000Z",
    }),
  );
  writeFileSync(
    join(dest, "..", "chat_history.jsonl"),
    '{"type":"content","content":"raw model context"}\n',
  );
  return dest;
}

describe("GrokBuildProvider parsing", () => {
  it("parses 2.x transcripts with Cursor envelopes and sidecar titles", async () => {
    const grokHome = mkdtempSync(join(tmpdir(), "grok-parse-"));
    const path = plantTranscript(grokHome, "sess-basic-0001", "basic-session.jsonl");
    plantSidecar(grokHome, "sess-basic-0001");
    const meta = await parseMetaWithProvider(new GrokBuildProvider(), path, "grok-build", TIER);
    expect(meta?.provider).toBe("grok-build");
    expect(meta?.firstMessage?.text).toBe("How do I reverse a list in Python?");
    expect(meta?.lastPrompt).toBe("And to sort it?");
    expect(meta?.messageCount).toBe(4);
    expect(meta?.sessionName).toBe("Reverse a Python list");
    expect(meta?.projectPath).toBe("/tmp/example-project");
    expect(meta?.model).toBe("grok-4");
    rmSync(grokHome, { recursive: true, force: true });
  });

  it("uses the filename stem as session id", async () => {
    const meta = await parse("basic-session.jsonl");
    expect(meta?.sessionId).toBe("basic-session");
  });

  it("collects tool names without counting tool-only lines as messages", async () => {
    const meta = await parse("session-with-tools.jsonl");
    expect(meta?.toolNames).toContain("Grep");
    expect(meta?.toolNames).toContain("Read");
    expect(meta?.messageCount).toBe(2);
  });

  it("ignores unknown event shapes and bad JSON safely", async () => {
    const meta = await parse("unknown-events.jsonl");
    expect(meta?.messageCount).toBe(2);
    expect(meta?.firstMessage?.text).toBe("Does this still parse?");
  });

  it("concatenates ACP chunks and skips thoughts, hooks, and chat_history", async () => {
    const grokHome = mkdtempSync(join(tmpdir(), "grok-acp-"));
    const path = plantLegacy(grokHome, LEGACY_ID);
    const meta = await parseMetaWithProvider(new GrokBuildProvider(), path, "grok-build", TIER);
    expect(meta?.provider).toBe("grok-build");
    expect(meta?.sessionId).toBe(LEGACY_ID);
    expect(meta?.firstMessage?.text).toBe("How do I reverse a list in Python?");
    expect(meta?.lastMessage?.text).toBe("Use list.reverse().");
    expect(meta?.messageCount).toBe(2);
    expect(meta?.toolNames).toContain("Read");
    expect(meta?.sessionName).toBe("Legacy reverse list");
    expect(meta?.model).toBe("grok-4");
    rmSync(grokHome, { recursive: true, force: true });
  });

  it("does not steal Claude, Codex or Cursor files", () => {
    const provider = new GrokBuildProvider();
    const claude = readFileSync(join(CLAUDE_FIXTURES, "valid-conversation.jsonl"), "utf8").slice(
      0,
      2048,
    );
    const codex = readFileSync(join(CODEX_FIXTURES, "basic-session.jsonl"), "utf8").slice(0, 2048);
    const cursor = readFileSync(join(CURSOR_FIXTURES, "basic-session.jsonl"), "utf8").slice(
      0,
      2048,
    );
    const grok = readFileSync(join(FIXTURES, "basic-session.jsonl"), "utf8").slice(0, 2048);
    const acp = readFileSync(join(FIXTURES, "legacy-updates.jsonl"), "utf8").slice(0, 2048);
    expect(provider.canParse("x.jsonl", grok)).toBe(false);
    expect(provider.canParse("/tmp/agent-host/projects/p/agent-transcripts/s/s.jsonl", grok)).toBe(
      true,
    );
    expect(provider.canParse("/tmp/sessions/cwd/id/updates.jsonl", acp)).toBe(true);
    expect(provider.canParse("x.jsonl", claude)).toBe(false);
    expect(provider.canParse("x.jsonl", codex)).toBe(false);
    expect(provider.canParse("/tmp/agent-transcripts/s.jsonl", cursor)).toBe(false);
    expect(
      new CursorProvider().canParse("/tmp/agent-host/projects/p/agent-transcripts/s/s.jsonl", grok),
    ).toBe(false);
    expect(new ThreadbaseProvider().canParse("x.jsonl", grok)).toBe(false);
    expect(new CodexCliProvider().canParse("x.jsonl", grok)).toBe(false);
  });

  it("accepts the wire name grok-build, not grok-cli", () => {
    expect(canonicalizeProviderName("grok-build")).toBe("grok-build");
    expect(canonicalizeProviderName("grok-cli")).toBeUndefined();
  });
});

describe("Grok line parser", () => {
  it("reuses the Cursor envelope parser for 2.x lines", () => {
    const line = readFileSync(join(FIXTURES, "basic-session.jsonl"), "utf8").split("\n")[0];
    expect(parseGrokJsonlLine(line, 0)?.text).toBe("How do I reverse a list in Python?");
  });

  it("does not treat a single ACP chunk as a message", () => {
    const line = readFileSync(join(FIXTURES, "legacy-updates.jsonl"), "utf8").split("\n")[0];
    expect(parseGrokJsonlLine(line)).toBeNull();
  });
});

describe("Scanner with Grok Build provider", () => {
  let grokHome: string;

  beforeEach(() => {
    grokHome = mkdtempSync(join(tmpdir(), "grok-root-"));
    plantTranscript(grokHome, "sess-basic-0001", "basic-session.jsonl");
    plantSidecar(grokHome, "sess-basic-0001");
    plantTranscript(grokHome, "sess-tools-0002", "session-with-tools.jsonl");
    plantLegacy(grokHome, LEGACY_ID);
  });

  afterEach(() => {
    rmSync(grokHome, { recursive: true, force: true });
  });

  it("discovers and scans grok files from grokRoots", async () => {
    const scanner = new ConversationScanner({ persistent: false });
    const result = await scanner.scan({
      profiles: [],
      providers: ["grok-build"],
      grokRoots: [grokHome],
    });
    const convos = result.conversations as ConversationMeta[];
    expect(convos).toHaveLength(3);
    expect(convos.every((c) => c.provider === "grok-build")).toBe(true);
  });

  it("does not scan grok unless grokRoots given", async () => {
    const scanner = new ConversationScanner({ persistent: false });
    const result = await scanner.scan({ profiles: [], providers: ["grok-build"] });
    expect((result.conversations as ConversationMeta[]).length).toBe(0);
  });

  it("does not index leftover updates.jsonl when a 2.x transcript has the same session id", async () => {
    plantTranscript(grokHome, LEGACY_ID, "basic-session.jsonl");
    const scanner = new ConversationScanner({ persistent: false });
    const result = await scanner.scan({
      profiles: [],
      providers: ["grok-build"],
      grokRoots: [grokHome],
    });
    const convos = result.conversations as ConversationMeta[];
    const forId = convos.filter((c) => c.sessionId === LEGACY_ID);
    expect(forId).toHaveLength(1);
    expect(forId[0].filePath.endsWith(`${LEGACY_ID}.jsonl`)).toBe(true);
  });

  it("does not index chat_history.jsonl", async () => {
    const scanner = new ConversationScanner({ persistent: false });
    await scanner.scan({ profiles: [], providers: ["grok-build"], grokRoots: [grokHome] });
    const all = scanner.getConversationsBySessionId(LEGACY_ID);
    expect(all.every((m) => m.filePath.endsWith("updates.jsonl"))).toBe(true);
  });

  it("keeps Cursor files as cursor when both providers scan overlapping trees", async () => {
    const cursorRoot = join(grokHome, "cursor-projects");
    const cursorFile = join(
      cursorRoot,
      "Users-dev-widget",
      "agent-transcripts",
      "cursor-sess",
      "cursor-sess.jsonl",
    );
    mkdirSync(join(cursorFile, ".."), { recursive: true });
    cpSync(join(CURSOR_FIXTURES, "basic-session.jsonl"), cursorFile);

    const scanner = new ConversationScanner({ persistent: false });
    const result = await scanner.scan({
      profiles: [],
      providers: ["cursor", "grok-build"],
      cursorRoots: [cursorRoot],
      grokRoots: [grokHome],
    });
    const convos = result.conversations as ConversationMeta[];
    expect(convos.find((c) => c.sessionId === "cursor-sess")?.provider).toBe("cursor");
    expect(convos.find((c) => c.sessionId === "sess-basic-0001")?.provider).toBe("grok-build");
  });

  it("search finds grok text and filters by provider", async () => {
    const scanner = new ConversationScanner({ persistent: false });
    await scanner.scan({ profiles: [], providers: ["grok-build"], grokRoots: [grokHome] });
    const hits = await scanner.search("Python", { provider: "grok-build" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].meta.provider).toBe("grok-build");
    expect(await scanner.search("Python", { provider: "cursor" })).toHaveLength(0);
  });

  it("marks subagent files and names the parent", async () => {
    const parent = plantTranscript(grokHome, "sess-basic-0001", "basic-session.jsonl");
    const child = join(parent, "..", "subagents", "child-aaaa.jsonl");
    mkdirSync(join(child, ".."), { recursive: true });
    cpSync(join(FIXTURES, "subagent.jsonl"), child);
    const scanner = new ConversationScanner({ persistent: false });
    await scanner.scan({ profiles: [], providers: ["grok-build"], grokRoots: [grokHome] });
    const childMeta = scanner.getConversationsBySessionId("child-aaaa")[0];
    expect(childMeta.isSubagent).toBe(true);
    expect(childMeta.parentSessionUuid).toBe("sess-basic-0001");
  });

  it("getConversation resolves by path and sessionId", async () => {
    const scanner = new ConversationScanner({ persistent: false });
    await scanner.scan({ profiles: [], providers: ["grok-build"], grokRoots: [grokHome] });
    const bySession = scanner.getConversationsBySessionId("sess-basic-0001");
    expect(bySession).toHaveLength(1);
    const convo = await scanner.getConversation("sess-basic-0001");
    expect(convo?.messages[0]?.text).toBe("How do I reverse a list in Python?");
  });

  it("parseGrokConversation concatenates ACP chunks", async () => {
    const path = join(
      grokHome,
      "sessions",
      encodeURIComponent("/tmp/example-project"),
      LEGACY_ID,
      "updates.jsonl",
    );
    const convo = await parseGrokConversation(path, "grok-build");
    expect(convo?.messages.map((m) => m.text)).toEqual([
      "How do I reverse a list in Python?",
      "Use list.reverse().",
      "",
    ]);
    expect(convo?.messages[2]?.metadata?.toolUseBlocks?.[0]?.name).toBe("Read");
  });

  it("indexes ACP user chunks in the search document", () => {
    const line = readFileSync(join(FIXTURES, "legacy-updates.jsonl"), "utf8").split("\n")[0];
    const delta = extractSearchDelta(JSON.parse(line) as Record<string, unknown>);
    expect(delta.text).toContain("How do I reverse a list");
  });
});
