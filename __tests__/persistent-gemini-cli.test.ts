import { cpSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/persistent/db";
import { ConversationScanner } from "../src/scanner";
import type { ConversationMeta } from "../src/types";

const FIXTURES = join(__dirname, "..", "__fixtures__", "gemini-cli");
const MAIN_ID = "00000000-0000-4000-8000-000000000001";
const SUB_ID = "00000000-0000-4000-8000-0000000000a1";

describe("persistent SQLite Gemini CLI indexing", () => {
  let dir: string;
  let geminiRoot: string;
  let dbPath: string;
  let mainPath: string;
  let subPath: string;

  const newScanner = () => new ConversationScanner({ persistent: { dbPath } });
  const scanOptions = () => ({
    profiles: [],
    providers: ["gemini-cli" as const],
    geminiRoots: [geminiRoot],
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gemini-sqlite-"));
    dbPath = join(dir, "index.db");
    geminiRoot = join(dir, ".gemini");
    cpSync(FIXTURES, geminiRoot, { recursive: true });
    const chats = join(geminiRoot, "tmp", "project", "chats");
    mainPath = join(chats, "session-2026-12-24T00-27-00000000.jsonl");
    subPath = join(chats, MAIN_ID, `${SUB_ID}.jsonl`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("persistent scan finds Gemini files from geminiRoots", async () => {
    const scanner = newScanner();
    const result = await scanner.scan(scanOptions());
    const convos = result.conversations as ConversationMeta[];
    expect(convos).toHaveLength(2);
    expect(convos.every((c) => c.provider === "gemini-cli")).toBe(true);
    scanner.close();
  });

  it("does not index Gemini unless geminiRoots given", async () => {
    const scanner = newScanner();
    const result = await scanner.scan({ profiles: [], providers: ["gemini-cli"] });
    expect((result.conversations as ConversationMeta[]).length).toBe(0);
    scanner.close();
  });

  it("stores Gemini rows in SQLite with provider/preview/count", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    scanner.close();

    const db = openDatabase(dbPath);
    const rows = db
      .prepare("SELECT * FROM conversations WHERE provider = 'gemini-cli' AND status = 'active'")
      .all() as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    const main = rows.find((r) => r.session_id === MAIN_ID);
    expect(main?.message_count).toBe(7);
    expect(String(main?.preview ?? "")).toContain("Gello");
    db.close();
  });

  it("getConversation resolves a Gemini file by path and by sessionId", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    expect((await scanner.getConversation(mainPath))?.messages).toHaveLength(11);
    expect((await scanner.getConversation(SUB_ID))?.messages).toHaveLength(2);
    scanner.close();
  });

  it("indexes a Gemini file the index has never seen via refreshFile", async () => {
    const scanner = newScanner();
    const meta = await scanner.refreshFile(subPath);
    expect(meta?.provider).toBe("gemini-cli");
    expect(meta?.isSubagent).toBe(true);
    expect(meta?.parentSessionId).toBe(MAIN_ID);
    scanner.close();
  });

  it("drops a deleted session on refresh", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    rmSync(subPath);
    await scanner.refreshFile(subPath);
    expect(scanner.getConversationsBySessionId(SUB_ID)).toHaveLength(0);
    scanner.close();
  });

  it("persistent search finds Gemini text and filters by provider", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const hits = await scanner.search("Gello", { provider: "gemini-cli" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].meta.provider).toBe("gemini-cli");
    expect(await scanner.search("Gello", { provider: "claude-code" })).toHaveLength(0);
    scanner.close();
  });

  it("getConversationPage returns Gemini messages equal to getConversation().messages", async () => {
    const scanner = newScanner();
    await scanner.scan(scanOptions());
    const all = (await scanner.getConversation(mainPath))?.messages ?? [];
    const page = await scanner.getConversationPage(mainPath, {
      beforeIndex: all.length,
      limit: 50,
    });
    expect(page?.total).toBe(all.length);
    expect(page?.messages).toEqual(all);
    scanner.close();
  });

  it("parseSingleFilePage sniffs a Gemini file with no index row", async () => {
    const scanner = newScanner();
    const page = await scanner.parseSingleFilePage(mainPath, undefined, { limit: 50 });
    expect(page?.total).toBe(11);
    expect(page?.conversation.sessionId).toBe(MAIN_ID);
    scanner.close();
  });
});

describe("persistent SQLite Gemini CLI indexing: legacy session-*.json", () => {
  const LEGACY = join(__dirname, "..", "__fixtures__", "gemini-cli-legacy");
  const LEGACY_ID = "11111111-0000-4000-8000-000000000001";
  const CONVERTED_ID = "22222222-0000-4000-8000-000000000002";

  it("indexes, searches and pages a .json session, and a converted one once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-legacy-"));
    const geminiRoot = join(dir, ".gemini");
    cpSync(LEGACY, geminiRoot, { recursive: true });
    const legacyPath = join(
      geminiRoot,
      "tmp",
      "old",
      "chats",
      "session-2025-08-01T10-00-11111111.json",
    );
    const scanner = new ConversationScanner({ persistent: { dbPath: join(dir, "index.db") } });
    try {
      const result = await scanner.scan({
        profiles: [],
        providers: ["gemini-cli"],
        geminiRoots: [geminiRoot],
      });
      const ids = (result.conversations as ConversationMeta[]).map((c) => c.sessionId).sort();
      expect(ids).toEqual([LEGACY_ID, CONVERTED_ID]);

      const hits = await scanner.search("one-line README", { provider: "gemini-cli" });
      expect(hits.map((h) => h.meta.sessionId)).toEqual([LEGACY_ID]);

      const page = await scanner.parseSingleFilePage(legacyPath, undefined, { limit: 50 });
      expect(page?.total).toBe(3);
      expect(page?.conversation.sessionId).toBe(LEGACY_ID);
    } finally {
      scanner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
