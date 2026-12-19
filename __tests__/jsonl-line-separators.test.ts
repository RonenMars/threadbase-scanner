// JSON allows U+2028 and U+2029 raw inside a string, and tool output carries
// them. Node's readline also ends a line at them, which cut such a record into
// two invalid halves and dropped the message from the full parse only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConversation, parseMeta } from "../src/parser";
import { CodexCliProvider, parseCodexConversation } from "../src/providers/codex-cli";
import { CopilotProvider, parseCopilotConversation } from "../src/providers/copilot";
import { CursorProvider, parseCursorConversation } from "../src/providers/cursor";
import { GrokBuildProvider, parseGrokConversation } from "../src/providers/grok-build";
import { parseMetaWithProvider } from "../src/providers/parse";
import { ThreadbaseProvider } from "../src/providers/threadbase";
import { resolveTier } from "../src/tiers";

const FIXTURES = join(__dirname, "..", "__fixtures__");
const TIER = resolveTier("standard");
const SEPARATORS = "  ";

// Append the separators to every message text in a fixture.
function withSeparators(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withSeparators);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      (key === "text" || key === "content") && typeof v === "string"
        ? `${v}${SEPARATORS}`
        : withSeparators(v),
    ]),
  );
}

const CASES = [
  {
    name: "claude",
    fixture: "tool-use-conversation.jsonl",
    full: parseConversation,
    provider: new ThreadbaseProvider(),
  },
  {
    name: "codex",
    fixture: "codex-cli/session-with-tools.jsonl",
    full: parseCodexConversation,
    provider: new CodexCliProvider(),
  },
  {
    name: "cursor",
    fixture: "cursor/basic-session.jsonl",
    full: parseCursorConversation,
    provider: new CursorProvider(),
  },
  {
    name: "copilot",
    fixture: "copilot/basic-session.jsonl",
    full: parseCopilotConversation,
    provider: new CopilotProvider(),
  },
  {
    name: "grok-build",
    fixture: "grok-build/basic-session.jsonl",
    full: parseGrokConversation,
    provider: new GrokBuildProvider(),
  },
];

describe("lines that hold U+2028 or U+2029", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tb-separators-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function separated(fixture: string): string {
    const lines = readFileSync(join(FIXTURES, fixture), "utf8").split("\n").filter(Boolean);
    const file = join(dir, "session.jsonl");
    // No trailing newline: the last line must still be read.
    writeFileSync(file, lines.map((l) => JSON.stringify(withSeparators(JSON.parse(l)))).join("\n"));
    expect(readFileSync(file, "utf8")).toContain(SEPARATORS);
    return file;
  }

  for (const { name, fixture, full, provider } of CASES) {
    it(`${name}: the full parse keeps every message`, async () => {
      const expected = await full(join(FIXTURES, fixture), "default");
      const actual = await full(separated(fixture), "default");
      expect(expected?.messages.length).toBeGreaterThan(0);
      expect(actual?.messages.length).toBe(expected?.messages.length);
    });

    it(`${name}: the provider metadata counts every message`, async () => {
      const expected = await parseMetaWithProvider(
        provider as never,
        join(FIXTURES, fixture),
        "default",
        TIER,
      );
      const actual = await parseMetaWithProvider(
        provider as never,
        separated(fixture),
        "default",
        TIER,
      );
      expect(expected?.messageCount).toBeGreaterThan(0);
      expect(actual?.messageCount).toBe(expected?.messageCount);
    });
  }

  it("claude: parseMeta counts every message", async () => {
    const fixture = "tool-use-conversation.jsonl";
    const expected = await parseMeta(join(FIXTURES, fixture), "default", TIER);
    const actual = await parseMeta(separated(fixture), "default", TIER);
    expect(actual?.messageCount).toBe(expected?.messageCount);
  });
});
