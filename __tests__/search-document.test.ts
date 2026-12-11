import {
  appendSearchDelta,
  capToolPayload,
  combineSearchContent,
  emptySearchDocument,
  extractSearchDelta,
  SEARCH_BUDGET,
  searchDocumentsEqual,
} from "../src/search-document";

const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  message: { content },
  ...extra,
});

const claudeAssistant = (content: unknown) => ({
  type: "assistant",
  message: { content },
});

describe("extractSearchDelta - Claude", () => {
  it("puts plain user text in the text bucket", () => {
    const d = extractSearchDelta(claudeUser("deploy the widget"));
    expect(d.text).toBe("deploy the widget");
    expect(d.thinking).toBe("");
    expect(d.tools).toBe("");
  });

  it("puts type:text blocks in the text bucket", () => {
    const d = extractSearchDelta(claudeAssistant([{ type: "text", text: "socket reconnect" }]));
    expect(d.text).toBe("socket reconnect");
  });

  it("strips system-tag wrappers from text so they are not searchable as body", () => {
    const d = extractSearchDelta(
      claudeUser("<system-reminder>NEEDLEINWRAPPER</system-reminder>real question here"),
    );
    expect(d.text).not.toContain("NEEDLEINWRAPPER");
    expect(d.text).toContain("real question here");
  });

  it("keeps the same token when it appears in genuine body text", () => {
    const d = extractSearchDelta(claudeUser("NEEDLEINWRAPPER matters here"));
    expect(d.text).toContain("NEEDLEINWRAPPER");
  });

  it("indexes thinking content but never the signature", () => {
    const d = extractSearchDelta(
      claudeAssistant([
        { type: "thinking", thinking: "THINKNEEDLE reasoning", signature: "SIGNEEDLEbase64blob" },
      ]),
    );
    expect(d.thinking).toContain("THINKNEEDLE");
    expect(d.thinking).not.toContain("SIGNEEDLE");
    expect(d.text).not.toContain("SIGNEEDLE");
  });

  it("routes tool_use input and tool_result to tools, never to text", () => {
    const d = extractSearchDelta(
      claudeUser([
        { type: "tool_use", name: "Read", input: { file: "TOOLINPUTNEEDLE" } },
        { type: "tool_result", content: "TOOLRESULTNEEDLE" },
      ]),
    );
    expect(d.tools).toContain("TOOLINPUTNEEDLE");
    expect(d.tools).toContain("TOOLRESULTNEEDLE");
    expect(d.text).toBe("");
  });

  it("indexes the top-level toolUseResult when the tool_result block carries nothing", () => {
    const d = extractSearchDelta(
      claudeUser([{ type: "tool_result", content: "" }], {
        toolUseResult: { stdout: "STRUCTUREDNEEDLE from the command" },
      }),
    );
    expect(d.tools).toContain("STRUCTUREDNEEDLE");
  });

  it("skips base64 image blocks in tool_result content and toolUseResult", () => {
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".repeat(400) },
    };
    // Block route: the tool_result block carries the output.
    const block = extractSearchDelta(
      claudeUser([
        { type: "tool_result", content: [{ type: "text", text: "SCREENSHOTNEEDLE" }, image] },
      ]),
    );
    expect(block.tools).toContain("SCREENSHOTNEEDLE");
    // toolUseResult route: used only when the block yields no text.
    const result = extractSearchDelta(
      claudeUser([{ type: "tool_result", content: [image] }], {
        toolUseResult: [{ type: "text", text: "RESULTNEEDLE" }, image],
      }),
    );
    expect(result.tools).toContain("RESULTNEEDLE");
    for (const d of [block, result]) {
      expect(d.tools).not.toContain("iVBORw0KGgo");
      expect(d.tools).not.toContain("image/png");
    }
  });

  it("indexes nothing for an image-only tool_result block, including MCP-shaped images", () => {
    const blob = "iVBORw0KGgo".repeat(400);
    const d = extractSearchDelta(
      claudeUser([
        {
          type: "tool_result",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: blob } },
          ],
        },
        { type: "tool_result", content: [{ type: "image", data: blob, mimeType: "image/png" }] },
      ]),
    );
    expect(d.tools).toBe("");
  });

  it("skips a toolUseResult that is itself an image (Read of an image file)", () => {
    const d = extractSearchDelta(
      claudeUser([{ type: "tool_result", content: "short" }], {
        toolUseResult: {
          type: "image",
          file: { base64: "/9j/4AAQSkZJRg".repeat(300), type: "image/jpeg", originalSize: 1 },
        },
      }),
    );
    expect(d.tools).toBe("short");
  });

  it("keeps ordinary long tokens such as hashes and UUIDs", () => {
    const sha = "a".repeat(64);
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const d = extractSearchDelta(
      claudeUser([{ type: "tool_result", content: { stdout: `${sha} ${uuid}` } }]),
    );
    expect(d.tools).toContain(sha);
    expect(d.tools).toContain(uuid);
  });

  it("does not index toolUseResult again when the tool_result block already has the output", () => {
    const d = extractSearchDelta(
      claudeUser([{ type: "tool_result", content: "DUPNEEDLE from the command" }], {
        toolUseResult: { stdout: "DUPNEEDLE from the command" },
      }),
    );
    expect(d.tools).toBe("DUPNEEDLE from the command");
  });

  it("ignores isMeta entries", () => {
    const d = extractSearchDelta(claudeUser("ignored", { isMeta: true }));
    expect(d).toEqual(emptySearchDocument());
  });
});

describe("extractSearchDelta - Cursor", () => {
  it("unwraps user_query text and drops timestamp tags", () => {
    const d = extractSearchDelta({
      role: "user",
      message: {
        content: [
          {
            type: "text",
            text: "<timestamp>Monday, Jun 18, 2026, 5:22 PM (UTC+0)</timestamp>\n<user_query>\nCURSORNEEDLE\n</user_query>",
          },
        ],
      },
    });
    expect(d.text).toBe("CURSORNEEDLE");
    expect(d.text).not.toContain("timestamp");
  });

  it("routes tool_use input to tools", () => {
    const d = extractSearchDelta({
      role: "assistant",
      message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "TOOLNEEDLE" } }] },
    });
    expect(d.tools).toContain("TOOLNEEDLE");
    expect(d.text).toBe("");
  });
});

describe("extractSearchDelta - Codex", () => {
  const codex = (payload: Record<string, unknown>) => ({ type: "response_item", payload });

  it("extracts message text", () => {
    const d = extractSearchDelta(
      codex({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "CODEXNEEDLE" }],
      }),
    );
    expect(d.text).toContain("CODEXNEEDLE");
  });

  it("extracts reasoning into thinking", () => {
    const d = extractSearchDelta(
      codex({ type: "reasoning", summary: [{ type: "summary_text", text: "REASONNEEDLE" }] }),
    );
    expect(d.thinking).toContain("REASONNEEDLE");
  });

  it("extracts function call arguments and output into tools", () => {
    expect(
      extractSearchDelta(codex({ type: "function_call", arguments: '{"q":"ARGNEEDLE"}' })).tools,
    ).toContain("ARGNEEDLE");
    expect(
      extractSearchDelta(codex({ type: "function_call_output", output: "OUTNEEDLE" })).tools,
    ).toContain("OUTNEEDLE");
  });

  it("extracts custom_tool_call input (apply_patch body) and output into tools", () => {
    expect(
      extractSearchDelta(
        codex({
          type: "custom_tool_call",
          name: "apply_patch",
          input: "*** Begin Patch PATCHNEEDLE",
        }),
      ).tools,
    ).toContain("PATCHNEEDLE");
    expect(
      extractSearchDelta(codex({ type: "custom_tool_call_output", output: "CUSTOUTNEEDLE" })).tools,
    ).toContain("CUSTOUTNEEDLE");
  });

  it("skips developer/system roles", () => {
    const d = extractSearchDelta(
      codex({
        type: "message",
        role: "developer",
        content: [{ type: "text", text: "boilerplate" }],
      }),
    );
    expect(d.text).toBe("");
  });
});

describe("extractSearchDelta - Copilot", () => {
  const copilot = (type: string, data: Record<string, unknown>) => ({
    type,
    id: "evt-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    data,
  });

  it("indexes tool call arguments", () => {
    const d = extractSearchDelta(
      copilot("assistant.message", {
        messageId: "m1",
        content: "",
        toolRequests: [{ toolCallId: "t1", name: "bash", arguments: { command: "ARGNEEDLE" } }],
      }),
    );
    expect(d.tools).toContain("ARGNEEDLE");
  });

  it("indexes tool execution output into tools, not text", () => {
    const d = extractSearchDelta(
      copilot("tool.execution_complete", {
        toolCallId: "t1",
        success: true,
        result: { content: "OUTNEEDLE" },
      }),
    );
    expect(d.tools).toContain("OUTNEEDLE");
    expect(d.text).toBe("");
  });

  it("falls back to detailedContent and caps one output at the payload budget", () => {
    const d = extractSearchDelta(
      copilot("tool.execution_complete", {
        toolCallId: "t1",
        result: { detailedContent: `DETAILNEEDLE${"x".repeat(SEARCH_BUDGET.toolPayloadMax)}` },
      }),
    );
    expect(d.tools).toContain("DETAILNEEDLE");
    expect(d.tools.length).toBe(SEARCH_BUDGET.toolPayloadMax);
  });
});

describe("extractSearchDelta - Codex image output", () => {
  it("skips input_image data URLs but keeps sibling text", () => {
    const d = extractSearchDelta({
      type: "response_item",
      payload: {
        type: "function_call_output",
        output: [
          { type: "input_text", text: "SHOTNEEDLE" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${"iVBORw0KGgo".repeat(400)}`,
            detail: "auto",
          },
        ],
      },
    });
    expect(d.tools).toContain("SHOTNEEDLE");
    expect(d.tools).not.toContain("iVBORw0KGgo");
    expect(d.tools).not.toContain("data:image");
  });
});

describe("capToolPayload", () => {
  it("caps one oversized payload at toolPayloadMax", () => {
    const capped = capToolPayload("x".repeat(SEARCH_BUDGET.toolPayloadMax * 3));
    expect(capped.length).toBe(SEARCH_BUDGET.toolPayloadMax);
  });

  it("stringifies structured payloads", () => {
    expect(capToolPayload({ a: "NEEDLE" })).toContain("NEEDLE");
  });

  it("indexes structured payloads as readable text, not JSON escapes", () => {
    const out = capToolPayload({ stdout: "ok\nFAILED test", stderr: "", input: { cmd: "a\tb" } });
    expect(out).not.toContain("\\n");
    expect(out).not.toContain("\\t");
    expect(out.split(/\s+/)).toEqual(expect.arrayContaining(["FAILED", "test", "a", "b"]));
  });

  it("flattens arrays and nested values, skipping non-text scalars", () => {
    const out = capToolPayload([{ type: "text", text: "one\ntwo" }, { n: 5, ok: true }, null]);
    expect(out).toContain("one\ntwo");
    expect(out).not.toMatch(/[{}\[\]"]/);
  });

  it("returns empty for payloads with no text, and for bare scalars", () => {
    expect(capToolPayload({ stdout: "", stderr: "", code: 0 })).toBe("");
    expect(capToolPayload(42)).toBe("");
  });

  it("caps after flattening", () => {
    const out = capToolPayload({ stdout: "x".repeat(SEARCH_BUDGET.toolPayloadMax * 3) });
    expect(out.length).toBe(SEARCH_BUDGET.toolPayloadMax);
  });

  it("returns empty for null/undefined", () => {
    expect(capToolPayload(null)).toBe("");
    expect(capToolPayload(undefined)).toBe("");
  });
});

describe("appendSearchDelta - tail bias", () => {
  const delta = (text: string) => ({ text, thinking: "", tools: "" });

  it("keeps the newest text and drops the oldest when the window is full", () => {
    let doc = emptySearchDocument();
    doc = appendSearchDelta(doc, delta(`OLDESTNEEDLE${"a".repeat(SEARCH_BUDGET.textMax)}`));
    doc = appendSearchDelta(doc, delta("NEWESTNEEDLE"));

    expect(doc.text).toContain("NEWESTNEEDLE");
    expect(doc.text).not.toContain("OLDESTNEEDLE");
    expect(doc.text.length).toBe(SEARCH_BUDGET.textMax);
  });

  it("still admits new text after the bucket was already full (no head-biased freeze)", () => {
    let doc = emptySearchDocument();
    doc = appendSearchDelta(doc, delta("b".repeat(SEARCH_BUDGET.textMax * 2)));
    doc = appendSearchDelta(doc, delta("LATERNEEDLE"));
    expect(doc.text).toContain("LATERNEEDLE");
  });

  it("enforces each bucket independently - huge tools never displace text", () => {
    let doc = emptySearchDocument();
    doc = appendSearchDelta(doc, { text: "TEXTNEEDLE", thinking: "", tools: "" });
    doc = appendSearchDelta(doc, {
      text: "",
      thinking: "",
      tools: "t".repeat(SEARCH_BUDGET.toolsMax * 3),
    });

    expect(doc.text).toBe("TEXTNEEDLE");
    expect(doc.tools.length).toBe(SEARCH_BUDGET.toolsMax);
    expect(doc.thinking).toBe("");
  });

  it("later user text enters the text bucket after tools were stored", () => {
    let doc = emptySearchDocument();
    doc = appendSearchDelta(doc, { text: "", thinking: "", tools: "tool output" });
    doc = appendSearchDelta(doc, { text: "LATERUSERNEEDLE", thinking: "", tools: "" });
    expect(doc.text).toBe("LATERUSERNEEDLE");
  });

  it("separates fragments so adjacent messages do not fuse into one token", () => {
    let doc = emptySearchDocument();
    doc = appendSearchDelta(doc, { text: "finished.", thinking: "", tools: "" });
    doc = appendSearchDelta(doc, { text: "Next", thinking: "", tools: "" });
    expect(doc.text).toBe("finished.\n\nNext");
  });

  it("is a no-op for an empty delta", () => {
    const doc = { text: "a", thinking: "b", tools: "c" };
    expect(searchDocumentsEqual(appendSearchDelta(doc, emptySearchDocument()), doc)).toBe(true);
  });
});

describe("combineSearchContent", () => {
  it("orders text, thinking, tools and skips empties", () => {
    expect(combineSearchContent({ text: "T", thinking: "", tools: "L" })).toBe("T\n\nL");
  });
});
