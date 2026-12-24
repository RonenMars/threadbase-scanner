import { resolve } from "node:path";
import type { Command } from "commander";
import { CLAUDE_CODE_PROVIDER, canonicalizeProviderName } from "../src/providers/provider";
import type { ProviderRootsKey as RootsKey } from "../src/providers/registry";
import type { ScanOptions } from "../src/types";

// Provider → the ScanOptions roots key it needs and the CLI flag that fills it.
export const ROOTS: Record<string, { key: RootsKey; flag: string }> = {
  "codex-cli": { key: "codexRoots", flag: "--codex-roots" },
  cursor: { key: "cursorRoots", flag: "--cursor-roots" },
  copilot: { key: "copilotRoots", flag: "--copilot-roots" },
  "grok-build": { key: "grokRoots", flag: "--grok-roots" },
  "gemini-cli": { key: "geminiRoots", flag: "--gemini-roots" },
};

const list = (value: string): string[] =>
  value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function addProviderOptions(cmd: Command): Command {
  return cmd
    .option(
      "--providers <list>",
      "Comma-separated providers: claude-code,codex-cli,cursor,copilot,grok-build,gemini-cli (default: claude-code plus each provider given roots)",
    )
    .option("--codex-roots <dirs>", "Comma-separated Codex CLI roots (e.g. ~/.codex/sessions)")
    .option("--cursor-roots <dirs>", "Comma-separated Cursor roots (e.g. ~/.cursor/projects)")
    .option(
      "--copilot-roots <dirs>",
      "Comma-separated Copilot CLI roots (e.g. ~/.copilot/session-state)",
    )
    .option("--grok-roots <dirs>", "Comma-separated Grok Build roots (e.g. ~/.grok)")
    .option("--gemini-roots <dirs>", "Comma-separated Gemini CLI roots (e.g. ~/.gemini)");
}

// Map the provider flags to ScanOptions. Roots resolve to absolute paths (the
// library requires them). Throws on an unknown provider, or on a provider that
// was asked for without the roots it needs (the library would skip it silently).
export function providerScanOptions(
  opts: Record<string, string | undefined>,
): Pick<ScanOptions, "providers" | RootsKey> {
  const out: Pick<ScanOptions, "providers" | RootsKey> = {};
  for (const { key } of Object.values(ROOTS)) {
    const dirs = list(opts[key] ?? "").map((d) => resolve(d));
    if (dirs.length > 0) out[key] = dirs;
  }

  if (opts.providers === undefined) {
    const implied = Object.entries(ROOTS)
      .filter(([, { key }]) => out[key])
      .map(([name]) => name);
    if (implied.length > 0) {
      out.providers = [CLAUDE_CODE_PROVIDER, ...implied] as ScanOptions["providers"];
    }
    return out;
  }

  const providers = list(opts.providers).map((p) => {
    const name = canonicalizeProviderName(p);
    if (!name) throw new Error(`Unknown provider "${p}"`);
    const roots = ROOTS[name];
    if (roots && !out[roots.key]) throw new Error(`Provider "${name}" needs ${roots.flag}`);
    return name;
  });
  out.providers = providers;
  return out;
}
