import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SEARCH_DOC_VERSION, type SearchDocument, toMatchQuery } from "../src";
import { ConversationScanner } from "../src/scanner";
import type { ConversationMeta, Profile } from "../src/types";

const userLine = (sid: string, ts: string, text: string) =>
  `${JSON.stringify({
    uuid: `${sid}-${ts}`,
    timestamp: ts,
    sessionId: sid,
    cwd: "/home/proj",
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

type Call = {
  meta: ConversationMeta;
  doc: SearchDocument;
  stat: { mtimeMs: number; size: number };
};

describe("onSearchDocument hook", () => {
  let dir: string;
  let projectDir: string;
  let profile: Profile;
  let calls: Call[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "search-doc-hook-"));
    projectDir = join(dir, "projects", "proj");
    mkdirSync(projectDir, { recursive: true });
    profile = { id: "default", label: "T", configDir: dir, enabled: true };
    calls = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const scanner = (hook?: (m: ConversationMeta, d: SearchDocument, s: Call["stat"]) => void) =>
    new ConversationScanner({
      persistent: false,
      onSearchDocument: hook ?? ((meta, doc, stat) => calls.push({ meta, doc, stat })),
    });
  const write = (name: string, contents: string) => {
    const p = join(projectDir, name);
    writeFileSync(p, contents);
    return p;
  };
  const statOf = (p: string) => {
    const s = statSync(p);
    return { mtimeMs: s.mtimeMs, size: s.size };
  };

  it("fires once per parsed conversation with the full document and the file's stat", async () => {
    const a = write("a.jsonl", userLine("sa", "2026-01-01T00:00:00.000Z", "HOOKNEEDLE alpha"));
    await scanner().scan({ profiles: [profile] });
    expect(calls).toHaveLength(1);
    expect(calls[0].doc.text).toContain("HOOKNEEDLE");
    expect(calls[0].stat).toEqual(statOf(a));
  });

  it("does not fire for a file with no messages", async () => {
    write("empty.jsonl", "");
    await scanner().scan({ profiles: [profile] });
    expect(calls).toHaveLength(0);
  });

  it("does not fire on a stat-cache hit", async () => {
    const a = write("a.jsonl", userLine("sa", "2026-01-01T00:00:00.000Z", "hello"));
    await scanner().scan({ profiles: [profile] });
    const [{ meta }] = calls;
    calls = [];
    const statCache = new Map([[a, { stat: statOf(a), meta }]]);
    await scanner().scan({ profiles: [profile], statCache });
    expect(calls).toHaveLength(0);
  });

  it("a throwing hook does not fail the scan", async () => {
    write("a.jsonl", userLine("sa", "2026-01-01T00:00:00.000Z", "hello"));
    const s = scanner(() => {
      throw new Error("consumer failed");
    });
    const { conversations } = await s.scan({ profiles: [profile] });
    expect(conversations).toHaveLength(1);
  });

  it("refreshFile fires it with the refreshed document and stat", async () => {
    const a = write("a.jsonl", userLine("sa", "2026-01-01T00:00:00.000Z", "hello"));
    const s = scanner();
    await s.scan({ profiles: [profile] });
    calls = [];
    appendFileSync(a, userLine("sa", "2026-01-01T00:01:00.000Z", "REFRESHNEEDLE"));
    await s.refreshFile(a);
    expect(calls).toHaveLength(1);
    expect(calls[0].doc.text).toContain("REFRESHNEEDLE");
    expect(calls[0].stat).toEqual(statOf(a));
  });
});

describe("toMatchQuery", () => {
  it.each([
    ["foo &&", '"foo"*'],
    ["a", '"a"'],
    ["c++", '"c"'],
    ["busy_timeout", '"busy timeout"*'],
    ["expo router", '"expo"* AND "router"*'],
    ['say "hi"', '"say"* AND "hi"*'],
    ["&& || --", ""],
    ["", ""],
  ])("%j → %j", (query, expected) => {
    expect(toMatchQuery(query)).toBe(expected);
  });
});

it("exports SEARCH_DOC_VERSION as a positive integer", () => {
  expect(Number.isInteger(SEARCH_DOC_VERSION) && SEARCH_DOC_VERSION >= 1).toBe(true);
});
