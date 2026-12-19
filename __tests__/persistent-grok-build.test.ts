import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/persistent/db";
import { ConversationScanner } from "../src/scanner";
import type { ConversationMeta } from "../src/types";

const FIXTURES = join(__dirname, "..", "__fixtures__", "grok-build");
const LEGACY_ID = "01a0e8b9-d43c-7510-a1e9-7989be241d80";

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

function plantSidecar(
  grokHome: string,
  sessionId: string,
  title = "Reverse a Python list",
): string {
  const dir = join(grokHome, "agent-host", "sessions", sessionId);
  mkdirSync(dir, { recursive: true });
  const metaPath = join(dir, "meta.json");
  writeFileSync(
    metaPath,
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
  return metaPath;
}

function plantLegacy(grokHome: string, sessionId: string): string {
  const dest = join(
    grokHome,
    "sessions",
    encodeURIComponent("/tmp/example-project"),
    sessionId,
    "updates.jsonl",
  );
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(join(FIXTURES, "legacy-updates.jsonl"), dest);
  return dest;
}

describe("persistent SQLite Grok Build indexing", () => {
  let dir: string;
  let grokHome: string;
  let dbPath: string;

  const newScanner = () => new ConversationScanner({ persistent: { dbPath } });
  const scanOptions = () => ({
    profiles: [] as [],
    providers: ["grok-build" as const],
    grokRoots: [grokHome],
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grok-sqlite-"));
    dbPath = join(dir, "index.db");
    grokHome = join(dir, "grok");
    plantTranscript(grokHome, "sess-basic-0001", "basic-session.jsonl");
    plantSidecar(grokHome, "sess-basic-0001");
    plantTranscript(grokHome, "sess-tools-0002", "session-with-tools.jsonl");
    plantLegacy(grokHome, LEGACY_ID);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("persistent scan finds Grok files from grokRoots", async () => {
    const scanner = newScanner();
    const result = await scanner.scan(scanOptions());
    const convos = result.conversations as ConversationMeta[];
    expect(convos).toHaveLength(3);
    expect(convos.every((c) => c.provider === "grok-build")).toBe(true);
    scanner.close();
  });

  it("does not index Grok unless grokRoots given", async () => {
    const scanner = newScanner();
    const result = await scanner.scan({ profiles: [], providers: ["grok-build"] });
    expect((result.conversations as ConversationMeta[]).length).toBe(0);
    scanner.close();
  });

  it("stores Grok rows in SQLite with provider/preview/count", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    scanner.close();

    const db = openDatabase(dbPath);
    const rows = db
      .prepare("SELECT * FROM conversations WHERE provider = 'grok-build' AND status = 'active'")
      .all() as Record<string, unknown>[];
    expect(rows).toHaveLength(3);
    const tools = rows.find((r) => r.session_id === "sess-tools-0002");
    expect((tools?.message_count as number) > 0).toBe(true);
    expect(String(tools?.preview ?? "").length).toBeGreaterThan(0);
    db.close();
  });

  it("getConversation resolves a Grok file by path and by sessionId", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const bySession = await scanner.getConversation("sess-basic-0001");
    expect(bySession).not.toBeNull();
    expect(bySession?.messageCount).toBeGreaterThan(0);
    expect(scanner.getConversationsBySessionId("sess-basic-0001")).toHaveLength(1);
    scanner.close();
  });

  it("refreshing a Grok file updates its SQLite row", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const path = join(
      grokHome,
      "agent-host",
      "projects",
      "Users-dev-widget",
      "agent-transcripts",
      "sess-tools-0002",
      "sess-tools-0002.jsonl",
    );
    const meta = await scanner.refreshFile(path);
    expect(meta?.provider).toBe("grok-build");
    expect(meta?.toolNames).toContain("Grep");
    scanner.close();
  });

  it("reindexes when the session sidecar title changes and the transcript does not", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const first = scanner.getConversationsBySessionId("sess-basic-0001")[0];
    expect(first.sessionName).toBe("Reverse a Python list");
    plantSidecar(grokHome, "sess-basic-0001", "Renamed Grok session");
    await scanner.scan(scanOptions());
    const next = scanner.getConversationsBySessionId("sess-basic-0001")[0];
    expect(next.sessionName).toBe("Renamed Grok session");
    scanner.close();
  });

  it("marks a truncated transcript deleted then gone from search", async () => {
    const path = join(
      grokHome,
      "agent-host",
      "projects",
      "Users-dev-widget",
      "agent-transcripts",
      "sess-basic-0001",
      "sess-basic-0001.jsonl",
    );
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    rmSync(path);
    await scanner.refreshFile(path);
    expect(scanner.getConversationsBySessionId("sess-basic-0001")).toHaveLength(0);
    scanner.close();
  });

  it("persistent search finds Grok text and filters by provider", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const hits = await scanner.search("Python", { provider: "grok-build" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].meta.provider).toBe("grok-build");
    expect(await scanner.search("Python", { provider: "claude-code" })).toHaveLength(0);
    scanner.close();
  });

  it("getConversationPage matches getConversation().messages", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const path = join(
      grokHome,
      "agent-host",
      "projects",
      "Users-dev-widget",
      "agent-transcripts",
      "sess-tools-0002",
      "sess-tools-0002.jsonl",
    );
    const full = await scanner.getConversation(path);
    const all = full?.messages ?? [];
    const page = await scanner.getConversationPage(path, { beforeIndex: all.length, limit: 50 });
    expect(page?.total).toBe(all.length);
    expect(page?.messages).toEqual(all);
    scanner.close();
  });

  it("reopens an existing db and still serves Grok rows", async () => {
    const first = newScanner();
    await first.scan(scanOptions());
    first.close();
    const second = newScanner();
    const rows = second.getConversationsBySessionId("sess-basic-0001");
    expect(rows[0]?.provider).toBe("grok-build");
    second.close();
  });

  it("appended transcript lines are picked up on refresh", async () => {
    const path = join(
      grokHome,
      "agent-host",
      "projects",
      "Users-dev-widget",
      "agent-transcripts",
      "sess-basic-0001",
      "sess-basic-0001.jsonl",
    );
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const extra =
      '\n{"role":"user","message":{"content":[{"type":"text","text":"<user_query>Appended prompt</user_query>"}]}}\n';
    writeFileSync(path, readFileSync(path, "utf8") + extra);
    const meta = await scanner.refreshFile(path);
    expect(meta?.lastPrompt).toContain("Appended prompt");
    scanner.close();
  });
});
