import type { Conversation, ScanOptions } from "../types";
import { CodexCliProvider, parseCodexConversation } from "./codex-cli";
import { CopilotProvider, parseCopilotConversation } from "./copilot";
import { CursorProvider, parseCursorConversation } from "./cursor";
import { GeminiCliProvider, parseGeminiConversation } from "./gemini-cli";
import { GrokBuildProvider, parseGrokConversation } from "./grok-build";
import {
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderName,
  GEMINI_CLI_PROVIDER,
  GROK_BUILD_PROVIDER,
  type ScannerProvider,
  type ScannerProviderName,
} from "./provider";

export type ProviderRootsKey =
  | "codexRoots"
  | "cursorRoots"
  | "copilotRoots"
  | "grokRoots"
  | "geminiRoots";

// An opt-in provider: scanned only when named in `providers` and given roots.
// Claude/Threadbase is not here: it is the default and discovers from profiles.
export interface OptInProvider {
  name: ScannerProviderName;
  // ScanOptions key holding this provider's absolute roots.
  rootsKey: ProviderRootsKey;
  // The `account` its discover() stamps on every file.
  account: string;
  create(): ScannerProvider;
  parseConversation(filePath: string, account: string): Promise<Conversation | null>;
}

// Adding a provider: one entry here. Order is the canParse sniff order for a
// file no scan has classified yet: Cursor must precede Codex, because both
// claim a Codex copy under agent-transcripts and it belongs to Cursor.
export const OPT_IN_PROVIDERS: readonly OptInProvider[] = [
  {
    name: CURSOR_PROVIDER,
    rootsKey: "cursorRoots",
    account: "cursor",
    create: () => new CursorProvider(),
    parseConversation: parseCursorConversation,
  },
  {
    name: GROK_BUILD_PROVIDER,
    rootsKey: "grokRoots",
    account: GROK_BUILD_PROVIDER,
    create: () => new GrokBuildProvider(),
    parseConversation: parseGrokConversation,
  },
  {
    name: CODEX_CLI_PROVIDER,
    rootsKey: "codexRoots",
    account: "codex",
    create: () => new CodexCliProvider(),
    parseConversation: parseCodexConversation,
  },
  {
    name: COPILOT_PROVIDER,
    rootsKey: "copilotRoots",
    account: "copilot",
    create: () => new CopilotProvider(),
    parseConversation: parseCopilotConversation,
  },
  {
    name: GEMINI_CLI_PROVIDER,
    rootsKey: "geminiRoots",
    account: "gemini",
    create: () => new GeminiCliProvider(),
    parseConversation: parseGeminiConversation,
  },
];

// The registry entry for a stored or requested provider name (aliases
// accepted). undefined for claude-code, unknown names and undefined.
export function optInProvider(name: string | undefined): OptInProvider | undefined {
  const n = canonicalizeProviderName(name ?? "");
  return OPT_IN_PROVIDERS.find((p) => p.name === n);
}

// The opt-in providers this scan covers: enabled and given at least one root.
export function activeOptInProviders(
  enabled: readonly string[],
  options: ScanOptions,
): { entry: OptInProvider; roots: string[] }[] {
  return OPT_IN_PROVIDERS.filter(
    (p) => enabled.includes(p.name) && (options[p.rootsKey]?.length ?? 0) > 0,
  ).map((entry) => ({ entry, roots: options[entry.rootsKey] as string[] }));
}
