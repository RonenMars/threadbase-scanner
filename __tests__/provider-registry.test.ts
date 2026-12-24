import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activeOptInProviders, OPT_IN_PROVIDERS, optInProvider } from "../src/providers/registry";

describe("provider registry", () => {
  it("creates the provider each entry is named for", () => {
    for (const entry of OPT_IN_PROVIDERS) expect(entry.create().name).toBe(entry.name);
  });

  it("resolves stored names, including the cursor-cli alias", () => {
    expect(optInProvider("codex-cli")?.name).toBe("codex-cli");
    expect(optInProvider("cursor-cli")?.name).toBe("cursor");
    expect(optInProvider("claude-code")).toBeUndefined();
    expect(optInProvider(undefined)).toBeUndefined();
  });

  it("activates only providers that are enabled and given roots", () => {
    const active = activeOptInProviders(["claude-code", "codex-cli", "copilot"], {
      codexRoots: ["/c"],
      copilotRoots: [],
      cursorRoots: ["/x"],
    });
    expect(active.map((a) => [a.entry.name, a.roots])).toEqual([["codex-cli", ["/c"]]]);
  });

  // Cursor claims Codex copies under agent-transcripts; Codex would claim them
  // too, so the sniff order decides which provider indexes the file.
  it("sniffs an imported Codex copy under agent-transcripts as Cursor", () => {
    const sample = readFileSync(
      join(__dirname, "..", "__fixtures__", "codex-cli", "basic-session.jsonl"),
      "utf8",
    ).split("\n")[0];
    const path = "/home/u/.cursor/projects/p/agent-transcripts/r/r.jsonl";
    const first = OPT_IN_PROVIDERS.find((p) => p.create().canParse(path, sample));
    expect(first?.name).toBe("cursor");
    expect(optInProvider("codex-cli")?.create().canParse(path, sample)).toBe(true);
  });
});
