import { join } from "path";
import { readJsonlLines } from "../src/jsonl-lines";
import {
  applyGeminiLine,
  finalizeGeminiMeta,
  GeminiCliProvider,
  geminiRecordToMessages,
  parseGeminiConversation,
} from "../src/providers/gemini-cli";
import { parseMetaWithProvider } from "../src/providers/parse";
import { optInProvider } from "../src/providers/registry";
import { appendSearchDelta, emptySearchDocument, extractSearchDelta } from "../src/search-document";

const HOME = join(__dirname, "..", "__fixtures__", "gemini-cli");
const CHATS = join(HOME, "tmp", "project", "chats");
const MAIN = join(CHATS, "session-2026-12-24T00-27-00000000.jsonl");
const PARENT_ID = "00000000-0000-4000-8000-000000000001";
const SUB = join(CHATS, PARENT_ID, "00000000-0000-4000-8000-0000000000a1.jsonl");
const TIER = { previewMax: 500, snippetMax: 5000 };
const LEGACY_CHATS = join(
  __dirname,
  "..",
  "__fixtures__",
  "gemini-cli-legacy",
  "tmp",
  "old",
  "chats",
);
const LEGACY = join(LEGACY_CHATS, "session-2025-08-01T10-00-11111111.json");
const CONVERTED = join(LEGACY_CHATS, "session-2025-08-02T10-00-22222222");

async function meta(filePath: string) {
  const provider = new GeminiCliProvider();
  const acc = provider.createEmptyAccumulator();
  for await (const line of readJsonlLines(filePath)) {
    if (line.trim()) provider.reduceEntry(acc, JSON.parse(line), TIER);
  }
  return provider.finalize(acc, filePath, "gemini", TIER);
}

describe("GeminiCliProvider", () => {
  it("discovers main and subagent sessions from the Gemini home or its tmp/", async () => {
    const provider = new GeminiCliProvider();
    for (const root of [HOME, join(HOME, "tmp")]) {
      const files = await provider.discover([root]);
      expect(files.map((f) => f.filePath).sort()).toEqual([SUB, MAIN].sort());
      expect(files.every((f) => f.account === "gemini")).toBe(true);
    }
  });

  it("is registered as the gemini-cli opt-in provider under geminiRoots", () => {
    expect(optInProvider("gemini-cli")).toMatchObject({
      rootsKey: "geminiRoots",
      account: "gemini",
    });
  });

  it("claims a file by its header only", () => {
    const provider = new GeminiCliProvider();
    expect(provider.canParse(MAIN, '{"sessionId":"s","projectHash":"h","kind":"main"}\n')).toBe(
      true,
    );
    expect(provider.canParse(MAIN, '{"type":"user","sessionId":"s","message":{}}\n')).toBe(false);
  });

  it("replays the log: injected context, info, removed and rewound records are gone", async () => {
    const convo = await parseGeminiConversation(MAIN, "gemini");
    const shown = convo?.messages.map((m) => [m.role, m.text.slice(0, 20), !!m.isToolResult]);
    expect(shown).toEqual([
      ["user", "Gello", false],
      ["assistant", "Hello! How can I hel", false],
      ["user", "what is 2+2", false],
      ["assistant", "4", false],
      ["user", "list the files here ", false],
      ["assistant", "", false],
      ["user", "", true],
      ["assistant", "", false],
      ["user", "", true],
      ["assistant", "[The previous respon", false],
      ["assistant", "[API Error: You exce", false],
    ]);
    expect(convo?.projectPath).toBe("/home/user/project");
    expect(convo?.sessionId).toBe(PARENT_ID);
    // Removed by $patch.removeIds or $rewindTo, so not shown.
    expect(convo?.fullText).not.toContain("Nice");
    expect(convo?.messages.some((m) => m.text === "hi")).toBe(false);
  });

  it("maps tool calls and their results, an error result flagged", async () => {
    const convo = await parseGeminiConversation(MAIN, "gemini");
    const calls = convo?.messages[5].metadata?.toolUseBlocks;
    expect(calls?.map((b) => b.name)).toEqual(["list_directory", "read_file"]);
    expect(calls?.[1].input).toEqual({ file_path: "/home/user/project/notes.txt" });

    const results = convo?.messages[6].metadata?.toolResults ?? [];
    expect(results.map((r) => r.toolUseId)).toEqual(calls?.map((b) => b.id));
    expect(results[0].isError).toBeUndefined();
    expect(results[1].isError).toBe(true);
    expect(String(results[1].content.output)).toContain("Path not in workspace");
  });

  it("builds ConversationMeta for a main session", async () => {
    const m = await meta(MAIN);
    expect(m).toMatchObject({
      provider: "gemini-cli",
      sessionId: PARENT_ID,
      sessionName: "Gello",
      projectPath: "/home/user/project",
      account: "gemini",
      messageCount: 7,
      lastMessageSender: "assistant",
      model: "gemini-3.8-flash",
      isSubagent: false,
      parentSessionId: null,
      toolNames: ["list_directory", "read_file", "run_shell_command"],
      lastPrompt: "list the files here and read  /home/user/project/notes.txt",
      timestamp: "2026-12-24T00:37:02.823Z",
    });
    expect(m?.preview).not.toContain("session_context");
  });

  it("builds ConversationMeta for a subagent: summary title, patched reply, parent id", async () => {
    const m = await meta(SUB);
    expect(m).toMatchObject({
      sessionName: "Locate config loader",
      isSubagent: true,
      parentSessionId: PARENT_ID,
      projectPath: "/home/user/project",
      messageCount: 2,
    });
    expect(m?.lastMessage?.text).toBe("It is in src/config.ts");
  });

  it("$patch orderIds moves records to the end, $rewindTo to an unknown id clears all", () => {
    const acc = new GeminiCliProvider().createEmptyAccumulator();
    for (const id of ["a", "b", "c"]) {
      applyGeminiLine(acc, {
        id,
        type: "user",
        content: id,
        timestamp: `2026-12-24T00:00:0${id === "a" ? 1 : id === "b" ? 2 : 3}Z`,
      });
    }
    applyGeminiLine(acc, { $patch: { orderIds: ["a"] } });
    expect([...acc.records.keys()]).toEqual(["b", "c", "a"]);
    applyGeminiLine(acc, { $rewindTo: "c" });
    expect([...acc.records.keys()]).toEqual(["b"]);
    applyGeminiLine(acc, { $rewindTo: "missing" });
    expect(finalizeGeminiMeta(acc, MAIN, "gemini", TIER)).toBeNull();
  });

  it("leaves thought parts out of a reply's text, as Gemini CLI does", () => {
    const [reply] = geminiRecordToMessages({
      id: "g",
      type: "gemini",
      timestamp: "2026-12-24T00:00:00Z",
      content: [{ text: "planning…", thought: true }, { text: "Done." }],
    });
    expect(reply.text).toBe("Done.");
  });

  it("search indexes text, thoughts and tool payloads but not injected context", async () => {
    const lines: Record<string, unknown>[] = [];
    for await (const line of readJsonlLines(MAIN)) if (line.trim()) lines.push(JSON.parse(line));
    const deltas = lines.map(extractSearchDelta);
    const all = (k: "text" | "thinking" | "tools") => deltas.map((d) => d[k]).join("\n");
    expect(all("text")).toContain("what is 2+2");
    expect(all("text")).not.toContain("session_context");
    expect(all("thinking")).toContain("Cataloging directory and reading notes");
    expect(all("tools")).toContain("cat /home/user/project/notes.txt");
    expect(all("tools")).toContain("Path not in workspace");
  });

  it("builds the search document from the replayed records, not every line", async () => {
    let doc = emptySearchDocument();
    await parseMetaWithProvider(new GeminiCliProvider(), MAIN, "gemini", TIER, (entry) => {
      doc = appendSearchDelta(doc, extractSearchDelta(entry));
    });
    // "Nice" was removed by $patch.removeIds; the shell call was written three times.
    expect(doc.text).not.toContain("Nice");
    expect(doc.text).toContain("what is 2+2");
    expect(doc.tools.split("cat /home/user/project/notes.txt").length - 1).toBe(1);
  });
});

describe("GeminiCliProvider: legacy whole-file session-*.json", () => {
  it("discovers a .json session, and only the .jsonl once Gemini CLI converted it", async () => {
    const files = await new GeminiCliProvider().discover([join(LEGACY_CHATS, "..", "..", "..")]);
    expect(files.map((f) => f.filePath).sort()).toEqual([LEGACY, `${CONVERTED}.jsonl`].sort());
  });

  it("claims a pretty-printed .json by its header", () => {
    const sample = '{\n  "sessionId": "s",\n  "projectHash": "h",\n  "messages": [\n';
    expect(new GeminiCliProvider().canParse(LEGACY, sample)).toBe(true);
    expect(new GeminiCliProvider().canParse(LEGACY, '{\n  "sessionId": "s",\n')).toBe(false);
  });

  it("parses the conversation and its metadata", async () => {
    const convo = await parseGeminiConversation(LEGACY, "gemini");
    expect(convo?.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "summarize README.md"],
      ["assistant", ""],
      ["assistant", "It is a one-line README titled Old project."],
    ]);
    const m = await parseMetaWithProvider(new GeminiCliProvider(), LEGACY, "gemini", TIER);
    expect(m).toMatchObject({
      provider: "gemini-cli",
      sessionId: "11111111-0000-4000-8000-000000000001",
      sessionName: "summarize README.md",
      projectPath: "/home/user/old-project",
      toolNames: ["read_file"],
      model: "gemini-2.5-pro",
    });
  });
});
