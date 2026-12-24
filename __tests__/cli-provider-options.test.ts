import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { providerScanOptions, ROOTS } from "../cli/provider-options";
import { OPT_IN_PROVIDERS } from "../src/providers/registry";

describe("providerScanOptions", () => {
  it("leaves providers unset when no provider flag is given", () => {
    expect(providerScanOptions({})).toEqual({});
  });

  it("resolves comma-separated roots to absolute paths", () => {
    expect(providerScanOptions({ codexRoots: "a, /abs/b" }).codexRoots).toEqual([
      resolve("a"),
      "/abs/b",
    ]);
  });

  it("implies claude-code plus each provider given roots", () => {
    const out = providerScanOptions({ codexRoots: "/c", grokRoots: "/g" });
    expect(out.providers).toEqual(["claude-code", "codex-cli", "grok-build"]);
    expect(out.grokRoots).toEqual(["/g"]);
  });

  it("uses an explicit --providers list as given, accepting the cursor-cli alias", () => {
    const out = providerScanOptions({ providers: "cursor-cli", cursorRoots: "/x" });
    expect(out.providers).toEqual(["cursor"]);
  });

  it("has a roots flag for every opt-in provider in the registry", () => {
    expect(Object.fromEntries(Object.entries(ROOTS).map(([name, { key }]) => [name, key]))).toEqual(
      Object.fromEntries(OPT_IN_PROVIDERS.map((p) => [p.name, p.rootsKey])),
    );
  });

  it("rejects an unknown provider", () => {
    expect(() => providerScanOptions({ providers: "claude-code,gemini" })).toThrow(
      'Unknown provider "gemini"',
    );
  });

  it("rejects a provider asked for without its roots", () => {
    expect(() => providerScanOptions({ providers: "copilot" })).toThrow(
      'Provider "copilot" needs --copilot-roots',
    );
  });
});

describe("cli provider flags", () => {
  const root = join(__dirname, "..");
  const cliPath = join(root, "dist", "cli.js");
  let dir: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe" });
  }, 120_000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-providers-"));
    const day = join(dir, "codex", "2026", "06", "18");
    mkdirSync(day, { recursive: true });
    cpSync(
      join(root, "__fixtures__", "codex-cli", "basic-session.jsonl"),
      join(day, "rollout-basic.jsonl"),
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (args: string[]) =>
    execFileSync("node", [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, TB_SCANNER_DB: join(dir, "index.db"), LOG_LEVEL: "silent" },
    });

  it("lists Codex sessions found under --codex-roots", () => {
    const out = JSON.parse(run(["list", "--json", "--codex-roots", join(dir, "codex")]));
    expect(out.total).toBe(1);
    expect(out.conversations[0].provider).toBe("codex-cli");
  });

  it("finds no Codex sessions without the flag", () => {
    const out = JSON.parse(run(["list", "--json"]));
    expect(out.total).toBe(0);
  });
});
