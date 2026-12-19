import { EventEmitter } from "events";
import { closeSync, openSync, readSync, type Stats, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { LRUCache } from "./cache";
import { canonicalPath } from "./canonical-path";
import { discoverJsonlFiles } from "./discovery";
import {
  applyAccountFilter,
  applyIncludeFilter,
  applyPagination,
  applyProjectFilter,
  applySinceFilter,
  applySort,
  parseSinceCutoff,
} from "./filters";
import { memoByPath, readGitBranch, readProjectRoot } from "./git";
import { SearchIndexer } from "./indexer";
import { getLogger } from "./logger";
import { setCursorStateDb } from "./name-stores";
import { parseConversation, parseMeta } from "./parser";
import {
  type CachedConversation,
  extendConversation,
  parseConversationResumable,
} from "./persistent/conversation-stream";
import { classify } from "./persistent/cursor";
import { PersistentEngine } from "./persistent/index-engine";
import { finalizeMeta, initialReducerState, reduceLine } from "./persistent/metadata-reducer";
import {
  buildCheckpoints,
  CHECKPOINT_INTERVAL,
  countLeadingInjected,
  filteredWindow,
  pageOfConversation,
  readPage,
} from "./persistent/paged-reader";
import type { Checkpoint } from "./persistent/repositories/checkpoints.repo";
import { getProjectsDir, loadProfiles } from "./profiles";
import { CodexCliProvider, parseCodexConversation } from "./providers/codex-cli";
import { CopilotProvider, parseCopilotConversation } from "./providers/copilot";
import { CursorProvider, parseCursorConversation } from "./providers/cursor";
import { GrokBuildProvider, parseGrokConversation } from "./providers/grok-build";
import { parseMetaWithProvider } from "./providers/parse";
import {
  CLAUDE_CODE_PROVIDER,
  CODEX_CLI_PROVIDER,
  COPILOT_PROVIDER,
  CURSOR_PROVIDER,
  canonicalizeProviderList,
  GROK_BUILD_PROVIDER,
  isFullReparseProvider,
  providerMatches,
  type ScannerProvider,
} from "./providers/provider";
import { ThreadbaseProvider } from "./providers/threadbase";
import {
  appendSearchDelta,
  combineSearchContent,
  emptySearchDocument,
  extractSearchDelta,
  type SearchDocument,
} from "./search-document";
import { CONTENT_FIELD, generateMatches } from "./search-matches";
import { resolveTier } from "./tiers";
import type {
  ContentTier,
  Conversation,
  ConversationMeta,
  ConversationPageWithMeta,
  GetConversationOptions,
  GetConversationPageOptions,
  GroupedConversations,
  Profile,
  ScanOptions,
  ScanResult,
  SearchOptions,
  SearchResult,
  SingleFilePage,
  TreeConversation,
  TurnDuration,
} from "./types";
import { FileWatcher } from "./watcher/file-watcher";
import { type IndexJob, IndexQueue } from "./watcher/index-queue";

const BATCH_SIZE = 12;

// See ConversationScanner.pageIndexFor.
interface InMemoryPageIndex {
  size: number;
  mtimeMs: number;
  checkpoints: Checkpoint[];
  meta: ConversationMeta;
  rawTotal: number;
  turnDurations?: TurnDuration[];
}
const DEFAULT_CONFIG_PATH = "~/.config/threadbase-scanner";

// A test process that reaches the default path writes its fixtures into the
// developer's real index. Measured on one live machine: 579 of 1,144 rows were
// test fixtures, 357 of them from tb-streamer's suite, which constructs
// scanners with no dbPath and has no TB_SCANNER_DB of its own. Those rows are
// indistinguishable from real conversations in every coverage query, so they
// silently corrupt any measurement taken of the index — including the
// completeness metrics a durable archive would report.
//
// The env var already existed for this; it just failed open. Failing loudly is
// what makes the omission visible at the moment it is introduced rather than a
// year later, and it belongs here rather than in each consumer's setup because
// the scanner is the thing that knows which path is the real one.
function isTestProcess(): boolean {
  return (
    Boolean(process.env.VITEST) ||
    Boolean(process.env.JEST_WORKER_ID) ||
    process.env.NODE_ENV === "test"
  );
}

// Default persistent-index location. Overridable via TB_SCANNER_DB (required
// under a test runner, and handy for pointing at an alternate DB in ops).
function defaultDbPath(): string {
  const override = process.env.TB_SCANNER_DB;
  if (override) return override;
  if (isTestProcess()) {
    throw new Error(
      "TB_SCANNER_DB must be set under a test runner. Refusing to open the default index at " +
        "~/.config/threadbase-scanner/index.db, because test fixtures written there are " +
        "indistinguishable from real conversations and corrupt every measurement of the index. " +
        "Point it at a temp directory in your test setup, or pass persistent.dbPath explicitly.",
    );
  }
  return join(homedir(), ".config", "threadbase-scanner", "index.db");
}

// Flatten a search document for the in-memory index, tail-capped to the content
// tier. Tail rather than head for the same reason the buckets themselves are
// tail-biased: people search for what they did recently.
//
// This is where `persistent: false` deliberately diverges from SQLite. The
// FlexSearch index is `tokenize: "forward"` (every prefix of every token, held
// in RAM), so handing it the full ~128 KB budget per conversation would cost
// hundreds of MB to GB. Extraction RULES are shared with FTS5; indexed VOLUME
// is not. Raise this only against a measurement, never on speculation.
function capForMemory(doc: SearchDocument, max: number): string {
  const combined = combineSearchContent(doc);
  return combined.length > max ? combined.slice(-max) : combined;
}

export interface PersistentConfig {
  dbPath?: string;
  // Write a portable <file>.idx.json sidecar next to each indexed JSONL for
  // debugging/portability/recovery. Off by default. SQLite stays canonical.
  sidecar?: boolean;
}

export interface ConversationScannerOptions {
  metadataCacheSize?: number;
  conversationCacheSize?: number;
  // SQLite-backed persistent index. Enabled by default (at DEFAULT_DB_PATH).
  // Pass `false` for the legacy in-memory path (no native dependency, no DB
  // file). Pass `{ dbPath }` to override the database location.
  persistent?: false | PersistentConfig;
  // In-memory mode only: called once per parsed conversation the scanner keeps
  // (messageCount > 0), with its full search document and the file's stat taken
  // BEFORE the read, so an append during the parse leaves the stored stat older
  // than the file and the next scan reparses it. Not called on a statCache hit.
  // A throwing hook is logged and never fails the scan.
  onSearchDocument?: (
    meta: ConversationMeta,
    doc: SearchDocument,
    stat: { mtimeMs: number; size: number },
  ) => void;
}

export interface WatchOptions {
  profiles?: Profile[];
  // Watcher debounce window (ms). Default 400.
  debounceMs?: number;
  // Periodic full rescan as a correctness fallback for missed FS events.
  // Default 60_000ms; set 0 to disable.
  periodicMs?: number;
}

// Emitted after the index changes for one file. `meta` is the fresh metadata,
// or null when the file was removed/emptied (deleted from the index).
export interface ScannerChangeEvent {
  filePath: string;
  account: string;
  meta: ConversationMeta | null;
  reason: IndexJob["reason"];
}

export class ConversationScanner {
  private metadataCache: Map<string, ConversationMeta> = new Map();
  // Parsed conversations plus (persistent claude-code entries only) the resume
  // point that lets refreshFile extend them in place when the file grows.
  private conversationLRU: LRUCache<string, CachedConversation>;
  // session_id is NOT unique, so this maps a sessionId to every active meta that
  // carries it. Resolution picks deterministically (newest timestamp, then path
  // ascending) so dropping one file never hides another with the same id.
  private sessionIdIndex: Map<string, ConversationMeta[]> = new Map();
  private projects: Set<string> = new Set();
  private indexer: SearchIndexer = new SearchIndexer();
  // Search body per conversation for the in-memory path, already tail-capped to
  // the content tier. Survives scan() so a statCache hit — which skips the parse
  // entirely — can still index a body rather than an empty string.
  private searchContents = new Map<string, string>();
  // Tier the most recent scan() ran with, so refreshFile() re-parses a single
  // file at the same content depth. Defaults to the standard tier.
  private lastTier: ContentTier = resolveTier("standard");

  // null when persistent mode is disabled (legacy in-memory path). Lazily
  // opened on first use so merely constructing a scanner never touches disk.
  private readonly dbPath: string | null;
  private readonly sidecarEnabled: boolean;
  private engineInstance: PersistentEngine | null = null;
  // The most recent scan()'s promise while it is still running, or null when
  // idle. close() awaits it before closing the SQLite handle so a fire-and-
  // forget scan can't have its DB shut mid-indexAll ("database connection is
  // not open"). Tracks the latest scan only — concurrent scans on one instance
  // aren't a supported pattern (a single writer DB), and the latest resolving
  // implies earlier ones already settled in practice.
  private inFlightScan: Promise<unknown> | null = null;

  private emitter = new EventEmitter();
  private watcher: FileWatcher | null = null;
  private queue: IndexQueue | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  // The in-flight periodicReconcile() job, if one is mid-run. unwatch() awaits
  // it before dropping the queue/engine so its post-await engine.files access
  // can't hit a closed DB (the watch-mode half of Bug #4).
  private inFlightReconcile: Promise<void> | null = null;

  private readonly onSearchDocument?: ConversationScannerOptions["onSearchDocument"];

  constructor(options?: ConversationScannerOptions) {
    this.onSearchDocument = options?.onSearchDocument;
    this.conversationLRU = new LRUCache<string, CachedConversation>(
      options?.conversationCacheSize ?? 5,
    );
    if (options?.persistent === false) {
      this.dbPath = null;
      this.sidecarEnabled = false;
    } else {
      this.dbPath = options?.persistent?.dbPath ?? defaultDbPath();
      this.sidecarEnabled = options?.persistent?.sidecar ?? false;
    }
  }

  // Taken before the file is opened; see onSearchDocument. Skipped (null) when no
  // hook is set, so a scanner without one pays no extra stat.
  private preReadStat(filePath: string): { mtimeMs: number; size: number } | null {
    if (!this.onSearchDocument) return null;
    try {
      const s = statSync(filePath);
      return { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      return null;
    }
  }

  private emitSearchDocument(
    meta: ConversationMeta,
    doc: SearchDocument,
    stat: { mtimeMs: number; size: number },
  ): void {
    try {
      this.onSearchDocument?.(meta, doc, stat);
    } catch (err) {
      getLogger().warn({ filePath: meta.filePath, err }, "onSearchDocument hook threw");
    }
  }

  private get persistent(): boolean {
    return this.dbPath !== null;
  }

  private engine(): PersistentEngine {
    if (!this.engineInstance) {
      this.engineInstance = new PersistentEngine(this.dbPath as string, {
        sidecar: this.sidecarEnabled,
      });
    }
    return this.engineInstance;
  }

  // Release the SQLite connection. No-op in legacy mode. Safe to call
  // repeatedly. Awaits watcher teardown AND any in-flight scan before closing
  // the DB handle, so a fire-and-forget scan() can never have its connection
  // shut mid-indexAll() ("database connection is not open"). This is why close()
  // is async — callers should await it during shutdown. (Scanner review Bug #4.)
  async close(): Promise<void> {
    if (this.watcher || this.queue || this.periodicTimer) await this.unwatch();
    // Let any running scan finish touching the DB first. Swallow its result/
    // rejection here — the caller that started the scan owns its outcome; close()
    // only needs it to stop using the handle before we close it.
    if (this.inFlightScan) {
      try {
        await this.inFlightScan;
      } catch {
        // scan failed on its own; close() proceeds to release the handle
      }
    }
    this.engineInstance?.close();
    this.engineInstance = null;
  }

  async scan(options: ScanOptions = {}): Promise<ScanResult> {
    // Track this scan so close() can await it before shutting the DB handle.
    // Cleared on settle — but only if it's still the current one (a newer scan
    // may have replaced it). Errors propagate to the caller unchanged.
    const promise = this.runScan(options);
    this.inFlightScan = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlightScan === promise) this.inFlightScan = null;
    }
  }

  private async runScan(options: ScanOptions): Promise<ScanResult> {
    if (options.cursorStateDb !== undefined) setCursorStateDb(options.cursorStateDb);
    const profiles = await this.resolveProfiles(options.profiles);
    const activeProfiles = profiles.filter((p) => p.enabled && p.scanHistory !== false);
    this.lastTier = resolveTier(options.tier ?? "standard", options.tiers);

    if (this.persistent) {
      return this.scanPersistent(activeProfiles, options);
    }
    return this.scanInMemory(activeProfiles, options);
  }

  // SQLite-backed scan: (re)index changed files into the DB, then query all
  // active metas and run the identical filter/sort/view/paginate pipeline as
  // the in-memory path — guaranteeing an identical ScanResult shape.
  private async scanPersistent(
    activeProfiles: Profile[],
    options: ScanOptions,
  ): Promise<ScanResult> {
    const log = getLogger();
    const startedAt = Date.now();
    const engine = this.engine();

    const { scanned } = await engine.indexAll(activeProfiles, options);
    const allMetas = engine.allActive();

    const { conversations, total } = this.finalize(allMetas, options);
    log.info(
      { scanned, kept: allMetas.length, filteredTotal: total, elapsedMs: Date.now() - startedAt },
      "scan: complete (persistent)",
    );
    return { conversations, total, scanned };
  }

  // Apply include/project/account/since filters, sort, view transform, and
  // pagination. Shared by both backends so results never diverge.
  private finalize(
    allMetas: ConversationMeta[],
    options: ScanOptions,
  ): { conversations: ScanResult["conversations"]; total: number } {
    let filtered = allMetas;
    if (options.include && options.include !== "all") {
      filtered = applyIncludeFilter(filtered, options.include);
    }
    if (options.project) filtered = applyProjectFilter(filtered, options.project);
    if (options.account) filtered = applyAccountFilter(filtered, options.account);
    if (options.since) filtered = applySinceFilter(filtered, options.since);

    filtered = applySort(filtered, options.sort ?? "recent");
    const total = filtered.length;
    const conversations = this.transformView(filtered, options);

    if (Array.isArray(conversations)) {
      const limit = options.limit ?? 50;
      const offset = options.offset ?? 0;
      return { conversations: applyPagination(conversations, limit, offset).items, total };
    }
    return { conversations, total };
  }

  private async scanInMemory(activeProfiles: Profile[], options: ScanOptions): Promise<ScanResult> {
    const log = getLogger();
    const startedAt = Date.now();
    const tier = this.lastTier;

    log.info(
      {
        activeProfiles: activeProfiles.length,
        tier: tier.name,
        sort: options.sort ?? "recent",
        include: options.include ?? "all",
        view: options.view ?? "flat",
      },
      "scan: start",
    );

    // Clear caches. searchContents is deliberately NOT cleared: it is keyed by
    // file path and only ever replaced by a fresh parse, so keeping it lets a
    // statCache hit (which skips parsing) still index a real body.
    this.metadataCache.clear();
    this.conversationLRU.clear();
    this.sessionIdIndex.clear();
    this.projects.clear();
    this.indexer.clear();

    const files = await this.discoverWithProviders(activeProfiles, options);
    const totalFiles = files.length;
    let scanned = 0;
    let parseFailures = 0;

    const allMetas: ConversationMeta[] = [];
    // Memoize git-branch lookups per project path for the duration of this
    // scan. readGitBranch walks the filesystem for .git/HEAD; without this it
    // runs once per conversation (thousands of times) even though there are
    // only a handful of distinct project roots. Scoped to one scan() call —
    // branches can change between scans, so a longer-lived memo would go stale.
    const gitBranchMemo = new Map<string, string | null>();
    const resolveGitBranch = (projectPath: string): string | null => {
      let branch = gitBranchMemo.get(projectPath);
      if (branch === undefined) {
        branch = readGitBranch(projectPath);
        gitBranchMemo.set(projectPath, branch);
      }
      return branch;
    };
    const resolveRoot = memoByPath(readProjectRoot);
    const { statCache } = options;
    for (let i = 0; i < files.length; i += BATCH_SIZE) {
      const batch = files.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async ({ filePath, account, provider }) => {
          if (statCache) {
            const cached = statCache.get(filePath);
            if (cached) {
              try {
                const s = statSync(filePath);
                if (s.mtimeMs === cached.stat.mtimeMs && s.size === cached.stat.size) {
                  // Unchanged file: whatever body we extracted last time is
                  // still accurate, so reuse it instead of indexing nothing.
                  return {
                    meta: cached.meta,
                    searchContent: this.searchContents.get(cached.meta.id),
                    doc: null,
                    stat: null,
                  };
                }
              } catch {
                // file disappeared — fall through to parse which will return null
              }
            }
          }
          try {
            const stat = this.preReadStat(filePath);
            // Fold the search document over the same lines as the metadata
            // parse — one read of the file, not two.
            let doc = emptySearchDocument();
            const meta = await parseMetaWithProvider(provider, filePath, account, tier, (entry) => {
              doc = appendSearchDelta(doc, extractSearchDelta(entry));
            });
            // The provider may already know its branch (Codex reads it from
            // session_meta). Only walk the filesystem when it doesn't.
            if (meta && meta.gitBranch === null && meta.projectPath) {
              meta.gitBranch = resolveGitBranch(meta.projectPath);
            }
            if (meta) Object.assign(meta, resolveRoot(meta.projectPath));
            return { meta, searchContent: capForMemory(doc, tier.snippetMax), doc, stat };
          } catch (err) {
            parseFailures++;
            log.warn({ filePath, account, provider: provider.name, err }, "scan: parse threw");
            return { meta: null, searchContent: undefined, doc: null, stat: null };
          }
        }),
      );

      const batchMetas: ConversationMeta[] = [];
      for (const { meta, searchContent, doc, stat } of results) {
        if (meta && meta.messageCount > 0) {
          if (doc && stat) this.emitSearchDocument(meta, doc, stat);
          this.metadataCache.set(meta.id, meta);
          this.addToSessionIndex(meta);
          this.projects.add(meta.projectPath);
          allMetas.push(meta);
          batchMetas.push(meta);
          const content = searchContent ?? this.searchContents.get(meta.id) ?? "";
          this.searchContents.set(meta.id, content);
          this.indexer.addDocument(meta, content);
        }
      }

      if (batchMetas.length > 0) {
        options.onBatch?.(batchMetas);
      }

      scanned += batch.length;
      log.debug({ scanned, totalFiles, batchKept: batchMetas.length }, "scan: batch complete");
      options.onProgress?.(scanned, totalFiles);
    }

    const { conversations, total } = this.finalize(allMetas, options);

    const elapsedMs = Date.now() - startedAt;
    log.info(
      {
        totalFiles,
        scanned,
        kept: allMetas.length,
        filteredTotal: total,
        parseFailures,
        elapsedMs,
      },
      "scan: complete",
    );

    return { conversations, total, scanned };
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const log = getLogger();
    log.debug({ query, indexSize: this.indexer.getDocumentCount() }, "search: start");

    let results: SearchResult[];
    if (this.persistent) {
      // SQLite FTS5 is the persistent search engine. Index once if the DB is
      // empty (mirroring the in-memory "scan on first search" contract), then
      // query FTS directly — no in-memory index to warm.
      const engine = this.engine();
      if (engine.conversations.count() === 0) {
        log.debug("search: persistent index empty, triggering scan");
        const profiles = await this.resolveProfiles(options.profiles);
        const activeProfiles = profiles.filter((p) => p.enabled && p.scanHistory !== false);
        await engine.indexAll(activeProfiles, { ...options, limit: undefined, offset: undefined });
      }
      if (query.trim()) {
        // Filters go down into SQL so they run BEFORE the LIMIT. Applying them
        // to an already-truncated hit list would report "no results" whenever
        // the surviving conversations sit outside the unfiltered top-N — much
        // more likely now that the corpus is wide.
        const want = (options.limit ?? 50) + (options.offset ?? 0);
        results = engine
          .searchHits(query, want, {
            account: options.account,
            provider: options.provider,
            project: options.project,
            since: options.since ? parseSinceCutoff(options.since) : undefined,
            include: options.include,
          })
          .map(({ meta, body }) => ({
            meta,
            score: 1,
            matches: body
              ? [
                  { field: CONTENT_FIELD, snippet: body.snippet, highlights: body.highlights },
                  ...generateMatches(meta, query).filter((m) => m.field !== "preview"),
                ]
              : generateMatches(meta, query),
          }));
      } else {
        results = engine.recentMetas((options.limit ?? 50) + (options.offset ?? 0)).map((meta) => ({
          meta,
          score: 1,
          matches: [{ field: "timestamp", snippet: meta.preview }],
        }));
      }
    } else {
      if (this.indexer.getDocumentCount() === 0) {
        log.debug("search: index empty, triggering scan");
        await this.scan({ ...options, limit: undefined, offset: undefined });
      }
      results = this.indexer.search(query, {
        fields: options.fields,
        limit: (options.limit ?? 50) * 2,
      });
    }

    if (options.include && options.include !== "all") {
      results = results.filter((r) => {
        switch (options.include) {
          case "conversations":
            return !r.meta.isSubagent && !r.meta.isTeammate;
          case "subagents":
            return r.meta.isSubagent;
          case "teammates":
            return r.meta.isTeammate;
          default:
            return true;
        }
      });
    }
    if (options.project) {
      const lower = options.project.toLowerCase();
      results = results.filter(
        (r) =>
          r.meta.projectPath.toLowerCase().includes(lower) ||
          r.meta.projectName.toLowerCase().includes(lower),
      );
    }
    if (options.account) {
      results = results.filter((r) => r.meta.account === options.account);
    }
    if (options.provider) {
      results = results.filter((r) => providerMatches(r.meta.provider, options.provider as string));
    }
    if (options.since) {
      const cutoff = parseSinceCutoff(options.since);
      results = results.filter((r) => new Date(r.meta.timestamp).getTime() >= cutoff.getTime());
    }

    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    const sliced = results.slice(offset, offset + limit);
    log.debug({ query, matched: results.length, returned: sliced.length }, "search: complete");
    return sliced;
  }

  async getConversation(
    id: string,
    _options?: GetConversationOptions,
  ): Promise<Conversation | null> {
    const log = getLogger();
    // Canonicalize the file-path form of the id so a native (join/watcher) and a
    // forward-slash (fast-glob) spelling of the same file resolve to one entry.
    // A sessionId (no separators) is unaffected.
    const cid = canonicalPath(id);
    const cached = this.conversationLRU.get(cid);
    if (cached) {
      log.debug({ id }, "getConversation: cache hit");
      return cached.conversation;
    }

    const meta = this.persistent
      ? this.engine().getByIdOrSession(cid)
      : (this.metadataCache.get(cid) ?? this.resolveSessionId(cid));
    if (!meta) {
      log.debug({ id }, "getConversation: not found in metadata");
      return null;
    }

    log.debug({ id, filePath: meta.filePath }, "getConversation: cache miss, parsing");
    try {
      // Persistent claude-code files parse through the resumable streaming fold
      // so the cached entry carries its resume point — refreshFile can then
      // extend it with only the appended bytes instead of evicting it. Codex
      // and legacy-mode parses stay on their existing parsers (no resume state;
      // a refresh evicts them as before).
      if (this.persistent && !isFullReparseProvider(meta.provider)) {
        const parsed = await parseConversationResumable(meta.filePath, meta.account);
        if (parsed) this.conversationLRU.set(cid, parsed);
        return parsed?.conversation ?? null;
      }
      const conversation = await parseIndexedConversation(
        meta.provider,
        meta.filePath,
        meta.account,
      );
      if (conversation) {
        this.conversationLRU.set(cid, { conversation });
      }
      return conversation;
    } catch (err) {
      log.warn({ id, filePath: meta.filePath, err }, "getConversation: parse failed");
      return null;
    }
  }

  // Return one bounded window of a conversation's messages plus the total
  // message count, the conversation's current meta and its turn durations, so a
  // caller can serve the last page and scroll back without holding the whole
  // conversation itself.
  //
  // Messages are those of the full read with the LEADING run of injected user
  // turns dropped (options.isInjectedContext, default isCodexInjectedContext);
  // `total`, `fromIndex` and `beforeIndex` all count in that filtered space. The
  // window is `[max(0, beforeIndex - limit), beforeIndex)` in chronological
  // order; `beforeIndex` defaults to `total` (the newest page). `fromIndex` is
  // the window's start index, so the caller can derive `has_more_older`
  // (fromIndex > 0). Returns null when the id can't be resolved/parsed — the
  // same contract as getConversation.
  //
  // Every call reads the file as it is on disk now, never a cached parse:
  // persistent mode refreshes the index first (O(appended bytes)) and the engine
  // seeks from the nearest checkpoint. In-memory claude-code files keep a
  // stat-validated checkpoint index (pageIndexFor). Other providers are parsed
  // whole per call.
  async getConversationPage(
    id: string,
    options: GetConversationPageOptions,
  ): Promise<ConversationPageWithMeta | null> {
    const cid = canonicalPath(id);
    const known = this.persistent
      ? this.engine().getByIdOrSession(cid)
      : (this.metadataCache.get(cid) ?? this.resolveSessionId(cid));
    if (!known) return null;

    const isClaude = !isFullReparseProvider(known.provider);

    if (!this.persistent && isClaude) {
      const index = await this.pageIndexFor(known.filePath, known.account);
      if (!index) return null;
      const skip = await countLeadingInjected(known.filePath, options.isInjectedContext);
      const { total, fromIndex, raw } = filteredWindow(index.rawTotal, skip, options);
      const rawFrom = raw.beforeIndex - raw.limit;
      let floor: Checkpoint | null = null;
      for (const c of index.checkpoints) if (c.messageIndex <= rawFrom) floor = c;
      const page = await readPage(known.filePath, index.rawTotal, raw, floor);
      return {
        messages: page.messages,
        total,
        fromIndex,
        meta: index.meta,
        turnDurations: index.turnDurations,
      };
    }

    const meta = await this.refreshFile(known.filePath, known.account);
    if (!meta) return null;
    if (this.persistent) {
      const page = await this.engine().getPage(meta.filePath, options);
      return page && { ...page, meta };
    }
    // ponytail: in-memory non-claude files are reparsed whole per call (the
    // refresh above evicted the cached parse); they are small next to claude-code
    // transcripts. A stat gate like pageIndexFor's is the upgrade path.
    const conversation = await this.getConversation(meta.filePath);
    return conversation && { ...pageOfConversation(conversation, options), meta };
  }

  // In-memory claude-code paging index: one streamed pass builds the checkpoint
  // chain and folds the metadata (meta, page total, turn durations) alongside,
  // reused until the file's size or mtime changes. Memory stays bounded: the
  // file is never held, and the index LRU is capped.
  // ponytail: any change rebuilds from byte 0; extending from the last
  // checkpoint plus a persisted ReducerState (as the engine does) is the
  // upgrade path if live-appended transcripts make this hot.
  private readonly pageIndexes = new LRUCache<string, InMemoryPageIndex>(32);

  private async pageIndexFor(filePath: string, account: string): Promise<InMemoryPageIndex | null> {
    let stat: Stats;
    try {
      stat = statSync(filePath);
    } catch {
      this.pageIndexes.delete(filePath);
      return null;
    }
    const cached = this.pageIndexes.get(filePath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;

    const state = initialReducerState();
    const checkpoints = await buildCheckpoints(filePath, CHECKPOINT_INTERVAL, null, (entry) => {
      reduceLine(state, entry, this.lastTier);
      return false;
    });
    const meta = finalizeMeta(state, filePath, account, this.lastTier);
    if (!meta) {
      this.pageIndexes.delete(filePath);
      return null;
    }
    meta.gitBranch = readGitBranch(meta.projectPath);
    Object.assign(meta, readProjectRoot(meta.projectPath));
    const index: InMemoryPageIndex = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      checkpoints,
      meta,
      rawTotal: state.pageMessageCount,
      turnDurations: state.turnDurations?.length ? state.turnDurations : undefined,
    };
    this.pageIndexes.set(filePath, index);
    return index;
  }

  // Parse one JSONL file directly and slice a page window — without any prior
  // scan() or metadata index. This is the cold-start fast path: a single
  // conversation can be served from one file parse (~ms) instead of waiting
  // for a full filesystem scan. The window is the same
  // `[max(0, beforeIndex - limit), beforeIndex)` slice as getConversationPage,
  // and the parsed Conversation is returned alongside so the caller can build
  // the response meta (projectPath, timestamp, messageCount, …) without a
  // second parse. Returns null when the file can't be parsed. `account` only
  // feeds the conversation's account field; "default" is the single-profile
  // fallback, matching refreshFile.
  async parseSingleFilePage(
    filePath: string,
    account: string | undefined,
    options: GetConversationPageOptions,
  ): Promise<SingleFilePage | null> {
    // There is no index row on this path — it is the cold/fallback read — so
    // sniff the file for its provider. Handing a Codex rollout to
    // parseConversation() returns nothing, which reads to the caller as a
    // conversation that does not exist.
    const provider = await this.resolveProviderForFile(filePath, null);
    const conversation = await parseIndexedConversation(
      provider?.name,
      filePath,
      account ?? "default",
    );
    if (!conversation) return null;

    const { messages } = conversation;
    const total = messages.length;
    const { limit } = options;
    const beforeIndex = options.beforeIndex ?? total;

    const fromIndex = Math.max(0, beforeIndex - limit);
    const window = messages.slice(fromIndex, beforeIndex);

    return { messages: window, total, fromIndex, conversation };
  }

  // Re-parse a single JSONL file and update every in-memory index in place —
  // metadata cache, sessionId index, project set, search index — and evict the
  // file's parsed conversation from the LRU so the next getConversation()
  // re-reads it. This lets a long-lived scanner stay current with a file that
  // grew after the initial scan() without paying for a full rescan.
  //
  // `account` defaults to the account already recorded for this file (the id
  // is the file path), falling back to "default" for a file the scanner has
  // not seen before. Returns the fresh ConversationMeta, or null when the file
  // no longer parses (missing/empty) — in which case any prior entry for it is
  // dropped from all indexes.
  //
  // Single-flighted per path: concurrent callers (stacked client retries, a
  // watcher tick racing a caller) await the one in-flight refresh instead of
  // each re-reading the file.
  private readonly refreshesInFlight = new Map<string, Promise<ConversationMeta | null>>();

  refreshFile(filePath: string, account?: string): Promise<ConversationMeta | null> {
    // Key every refresh off the canonical path so a fast-glob (forward slash)
    // and a watcher/join (native) spelling of the same file share one in-flight
    // refresh and hit the same stored row.
    const cpath = canonicalPath(filePath);
    const inFlight = this.refreshesInFlight.get(cpath);
    if (inFlight) return inFlight;
    const refresh = this.doRefreshFile(cpath, account).finally(() => {
      if (this.refreshesInFlight.get(cpath) === refresh) {
        this.refreshesInFlight.delete(cpath);
      }
    });
    this.refreshesInFlight.set(cpath, refresh);
    return refresh;
  }

  private async doRefreshFile(
    filePath: string,
    account?: string,
  ): Promise<ConversationMeta | null> {
    const log = getLogger();

    if (this.persistent) {
      const engine = this.engine();
      const previous = engine.getByIdOrSession(filePath);
      const resolvedAccount = account ?? previous?.account ?? "default";
      // Resolve the provider so a Codex file refreshes through the Codex reducer
      // rather than the Threadbase tail-read. Prefer stored metadata; fall back
      // to a structural sniff for a file the index hasn't seen yet.
      const provider = await this.resolveProviderForFile(filePath, previous);
      // force=false: let classify() decide. It already distinguishes
      // unchanged/appended/reindex/vanished correctly (including the
      // replace-with-larger-file case, cursor.ts), so the watcher's live-append
      // path resumes from the byte cursor instead of reparsing the whole file
      // on every debounced tick.
      const { meta, change } = await engine.indexFile(
        filePath,
        resolvedAccount,
        this.lastTier.name,
        undefined,
        readGitBranch,
        false,
        provider,
      );

      // Cached parses are keyed by whatever id getConversation() was asked for
      // — the file-path id or the sessionId — so collect every candidate key.
      const cacheKeys = new Set<string>();
      for (const m of [previous, meta]) {
        if (m) {
          cacheKeys.add(m.id);
          cacheKeys.add(m.sessionId);
        }
      }
      if (!meta || change === "reindex" || change === "vanished") {
        // Truncated/replaced/gone: the cached parse no longer matches the
        // bytes on disk — drop it so the next read re-parses.
        for (const key of cacheKeys) this.conversationLRU.delete(key);
      } else if (change === "appended") {
        // The file only grew: advance any cached parse by folding just the
        // appended bytes, leaving the LRU warm instead of evicting it.
        await this.extendCachedConversations(cacheKeys, filePath, meta.account);
      }
      // unchanged → the cached parse is still valid; leave it warm.

      log.debug({ filePath, change, kept: !!meta }, "refreshFile: updated persistent index");
      return meta;
    }

    const previous = this.metadataCache.get(filePath);
    const resolvedAccount = account ?? previous?.account ?? "default";

    let meta: ConversationMeta | null = null;
    let searchDoc = emptySearchDocument();
    const onEntry = (entry: Record<string, unknown>) => {
      searchDoc = appendSearchDelta(searchDoc, extractSearchDelta(entry));
    };
    // Same provider resolution the persistent branch above does: without it a
    // Codex file is folded by the Threadbase reducer, yields no meta, and is
    // dropped from the index by the eviction below.
    const provider = await this.resolveProviderForFile(filePath, previous ?? null);
    const stat = this.preReadStat(filePath);
    try {
      meta = provider
        ? await parseMetaWithProvider(provider, filePath, resolvedAccount, this.lastTier, onEntry)
        : await parseMeta(filePath, resolvedAccount, this.lastTier, onEntry);
    } catch (err) {
      log.warn({ filePath, err }, "refreshFile: parseMeta threw");
      meta = null;
    }

    // The LRU is keyed by the id used at getConversation() time, which can be
    // either the file-path id or the sessionId — evict both for the prior and
    // refreshed metas so no stale parse survives.
    const evict = (m: ConversationMeta | undefined | null) => {
      if (!m) return;
      this.conversationLRU.delete(m.id);
      this.conversationLRU.delete(m.sessionId);
    };
    evict(previous);
    evict(meta);

    if (!meta || meta.messageCount === 0) {
      if (previous) {
        this.metadataCache.delete(previous.id);
        this.removeFromSessionIndex(previous);
        this.indexer.removeDocument(previous.id);
        this.searchContents.delete(previous.id);
      }
      log.debug({ filePath }, "refreshFile: dropped (no parseable messages)");
      return null;
    }

    meta.gitBranch = readGitBranch(meta.projectPath);
    Object.assign(meta, readProjectRoot(meta.projectPath));

    // A re-parse can change the sessionId mapping; clear the old entry first so
    // we don't leave this file listed under a stale sessionId.
    if (previous) this.removeFromSessionIndex(previous);
    this.metadataCache.set(meta.id, meta);
    this.addToSessionIndex(meta);
    this.projects.add(meta.projectPath);
    if (stat) this.emitSearchDocument(meta, searchDoc, stat);
    const searchContent = capForMemory(searchDoc, this.lastTier.snippetMax);
    this.searchContents.set(meta.id, searchContent);
    if (previous) {
      this.indexer.updateDocument(meta, searchContent);
    } else {
      this.indexer.addDocument(meta, searchContent);
    }

    log.debug(
      { filePath, messageCount: meta.messageCount },
      "refreshFile: updated in-memory indexes",
    );
    return meta;
  }

  // Advance every cached parse of an appended file by folding only the new
  // bytes through the conversation reducer — the in-memory analogue of the
  // persisted metadata fold. Entries without resume state (Codex) and entries
  // whose extension fails are evicted so the next read re-parses from scratch.
  private async extendCachedConversations(
    cacheKeys: Set<string>,
    filePath: string,
    account: string,
  ): Promise<void> {
    // Multiple keys can point at the same wrapper (path id + sessionId) —
    // group by wrapper so each cached parse is extended exactly once.
    const wrappers = new Map<CachedConversation, string[]>();
    for (const key of cacheKeys) {
      const wrapper = this.conversationLRU.get(key);
      if (!wrapper) continue;
      const keys = wrappers.get(wrapper) ?? [];
      keys.push(key);
      wrappers.set(wrapper, keys);
    }
    for (const [wrapper, keys] of wrappers) {
      if (!wrapper.resume) {
        for (const key of keys) this.conversationLRU.delete(key);
        continue;
      }
      try {
        const extended = await extendConversation(
          wrapper.conversation,
          wrapper.resume,
          filePath,
          account,
        );
        // Mutate the wrapper in place so every key holding it sees the update.
        wrapper.conversation = extended.conversation;
        wrapper.resume = extended.resume;
      } catch (err) {
        getLogger().warn({ filePath, err }, "refreshFile: cache extension failed, evicting");
        for (const key of keys) this.conversationLRU.delete(key);
      }
    }
  }

  /**
   * Snapshot of the in-memory search body per conversation id (non-persistent
   * mode). Lets a host persist it, since a new scanner starts with none and a
   * statCache hit would otherwise index an empty body.
   */
  exportSearchContents(): Map<string, string> {
    return new Map(this.searchContents);
  }

  /** One conversation's in-memory search body, or undefined when none is held. */
  getSearchContent(id: string): string | undefined {
    return this.searchContents.get(id);
  }

  /**
   * Preload search bodies (ids → body) before scan(), so statCache hits index
   * a real body. Existing entries win: they come from a fresher parse.
   */
  seedSearchContents(contents: Iterable<readonly [string, string]>): void {
    for (const [id, body] of contents) {
      if (!this.searchContents.has(id)) this.searchContents.set(id, body);
    }
  }

  getMetadataCache(): Map<string, ConversationMeta> {
    if (this.persistent) {
      const map = new Map<string, ConversationMeta>();
      for (const meta of this.engine().allActive()) map.set(meta.id, meta);
      return map;
    }
    return this.metadataCache;
  }

  // Collision-safe sessionId lookup. session_id is NOT unique (the parser falls
  // back to the file basename, and resumed/subagent sessions repeat ids), so
  // getConversation(sessionId) is a convenience that resolves to one match;
  // this returns every active conversation sharing the id, newest first.
  getConversationsBySessionId(sessionId: string): ConversationMeta[] {
    if (this.persistent) {
      return this.engine().getAllBySessionId(sessionId);
    }
    return this.sortBySessionPriority(this.sessionIdIndex.get(sessionId) ?? []);
  }

  getProjects(): string[] {
    const source = this.persistent ? this.engine().getProjects() : this.projects;
    const normalized = new Set<string>();
    for (const p of source) {
      normalized.add(p.replace(/\/+$/, ""));
    }
    return Array.from(normalized).sort();
  }

  // ── File watching (persistent mode only) ────────────────────────────────

  // Subscribe to index changes. Events: "change" → ScannerChangeEvent,
  // "error" → Error. Returns this for chaining.
  on(event: "change", listener: (e: ScannerChangeEvent) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: string, listener: (...args: any[]) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): this {
    this.emitter.off(event, listener);
    return this;
  }

  // Start watching the active profiles' project dirs. A filesystem watcher
  // feeds debounced, path-deduplicated index jobs through a single-writer
  // queue; a periodic full rescan backstops any events the watcher misses
  // (sleep/wake, network FS, restarts). Emits "change" per indexed file.
  // Persistent mode only — throws in legacy mode (no durable index to update).
  async watch(options: WatchOptions = {}): Promise<void> {
    if (!this.persistent) {
      throw new Error("watch() requires persistent mode; construct with persistent enabled");
    }
    if (this.watcher) return; // already watching

    const profiles = await this.resolveProfiles(options.profiles);
    const activeProfiles = profiles.filter((p) => p.enabled && p.scanHistory !== false);

    this.queue = new IndexQueue(async (job) => {
      try {
        // Create/change and delete both route through refreshFile: a removed
        // file stat-fails or parses empty, so refreshFile drops its row and
        // returns null. The index stays correct either way.
        const meta = await this.refreshFile(job.filePath, job.account);
        this.emitter.emit("change", {
          filePath: job.filePath,
          account: job.account,
          meta,
          reason: job.reason,
        } satisfies ScannerChangeEvent);
      } catch (err) {
        this.emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
      }
    });

    this.watcher = new FileWatcher(
      activeProfiles,
      (e) => {
        this.queue?.enqueue({
          filePath: e.filePath,
          account: e.account,
          reason: "watcher",
        });
      },
      { debounceMs: options.debounceMs },
    );
    await this.watcher.start();

    const periodicMs = options.periodicMs ?? 60_000;
    if (periodicMs > 0) {
      this.periodicTimer = setInterval(() => {
        // Track the job so unwatch() can await it — otherwise its post-await
        // engine.files access can land after the DB is closed.
        const job = this.periodicReconcile(activeProfiles).finally(() => {
          if (this.inFlightReconcile === job) this.inFlightReconcile = null;
        });
        this.inFlightReconcile = job;
      }, periodicMs);
      // Don't keep the process alive solely for the rescan timer.
      this.periodicTimer.unref?.();
    }

    getLogger().info({ profiles: activeProfiles.length, periodicMs }, "watch: started");
  }

  // Periodic correctness backstop: re-discover all files and enqueue them
  // through the same queue the watcher uses, so any add/change the watcher
  // missed still gets indexed and emits a "change" event. Vanished files
  // (active in the DB but no longer on disk) are enqueued too — refreshFile
  // drops them. Routing through the queue (not a direct scan) keeps event
  // emission and single-writer serialization unified.
  private async periodicReconcile(activeProfiles: Profile[]): Promise<void> {
    if (!this.queue) return;
    try {
      const engine = this.engine();
      const configDirs = activeProfiles.map((p) => ({
        projectsDir: getProjectsDir(p),
        account: p.id,
      }));
      const discovered = await discoverJsonlFiles(configDirs);
      const seen = new Set<string>();
      for (const { filePath, account } of discovered) {
        seen.add(filePath);
        // Only enqueue genuinely-changed files so an idle tick stays silent
        // (no spurious "change" events for thousands of unchanged files).
        const { change } = classify(filePath, engine.files.getByPath(filePath));
        if (change !== "unchanged") {
          this.queue.enqueue({ filePath, account, reason: "periodic" });
        }
      }
      // Files in the index but gone from disk → enqueue so refreshFile drops them.
      for (const path of engine.files.allActivePaths()) {
        if (!seen.has(path)) {
          this.queue.enqueue({ filePath: path, account: "default", reason: "periodic" });
        }
      }
    } catch (err) {
      this.emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  // Stop watching and drain any in-flight index jobs.
  async unwatch(): Promise<void> {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    // Let a reconcile that already started finish touching the DB before we
    // drop the queue/engine below. Its own catch swallows errors; we only wait.
    if (this.inFlightReconcile) {
      await this.inFlightReconcile;
    }
    if (this.watcher) {
      await this.watcher.stop();
      this.watcher = null;
    }
    if (this.queue) {
      await this.queue.onIdle();
      this.queue = null;
    }
  }

  // ── Provider plumbing (in-memory path) ──────────────────────────────────

  // Build the flat parse worklist for the enabled providers. Threadbase
  // discovers under the active profiles' project dirs; Codex discovers under
  // the explicit codexRoots (opt-in — no default home scan).
  private async discoverWithProviders(
    activeProfiles: Profile[],
    options: ScanOptions,
  ): Promise<{ filePath: string; account: string; provider: ScannerProvider }[]> {
    const enabled = canonicalizeProviderList(options.providers);
    const work: { filePath: string; account: string; provider: ScannerProvider }[] = [];

    if (enabled.includes(CLAUDE_CODE_PROVIDER)) {
      const provider = new ThreadbaseProvider();
      const roots = activeProfiles.map((p) => `${getProjectsDir(p)}\0${p.id}`);
      for (const f of await provider.discover(roots)) {
        work.push({ ...f, provider });
      }
    }
    if (enabled.includes(CODEX_CLI_PROVIDER) && (options.codexRoots?.length ?? 0) > 0) {
      const provider = new CodexCliProvider();
      for (const f of await provider.discover(options.codexRoots as string[])) {
        work.push({ ...f, provider });
      }
    }
    if (enabled.includes(CURSOR_PROVIDER) && (options.cursorRoots?.length ?? 0) > 0) {
      const provider = new CursorProvider();
      for (const f of await provider.discover(options.cursorRoots as string[])) {
        work.push({ ...f, provider });
      }
    }
    if (enabled.includes(COPILOT_PROVIDER) && (options.copilotRoots?.length ?? 0) > 0) {
      const provider = new CopilotProvider();
      for (const f of await provider.discover(options.copilotRoots as string[])) {
        work.push({ ...f, provider });
      }
    }
    if (enabled.includes(GROK_BUILD_PROVIDER) && (options.grokRoots?.length ?? 0) > 0) {
      const provider = new GrokBuildProvider();
      for (const f of await provider.discover(options.grokRoots as string[])) {
        work.push({ ...f, provider });
      }
    }
    return work;
  }

  // Resolve which provider should (re)parse a file. Stored metadata wins; for a
  // file the index has not seen, sniff the first lines with each non-Threadbase
  // provider's canParse. Returns undefined for Threadbase (the engine's default
  // tail-read path).
  private async resolveProviderForFile(
    filePath: string,
    previous: ConversationMeta | null,
  ): Promise<ScannerProvider | undefined> {
    if (previous?.provider === CODEX_CLI_PROVIDER) return new CodexCliProvider();
    if (providerMatches(previous?.provider, CURSOR_PROVIDER)) {
      return new CursorProvider();
    }
    if (previous?.provider === COPILOT_PROVIDER) return new CopilotProvider();
    if (previous?.provider === GROK_BUILD_PROVIDER) return new GrokBuildProvider();
    if (previous?.provider) return undefined; // known Threadbase
    let sample = "";
    try {
      const fd = openSync(filePath, "r");
      try {
        // A provider recognises a file by a whole line, and line 1 is not
        // short: since 0.167 Codex puts its base instructions in `session_meta`
        // (22.7 KB on 0.169). A fixed 8 KB sample held no complete line, so a
        // rollout nobody had scanned yet was parsed as Threadbase, to nothing.
        // ponytail: stops at 1 MB of line 1; a longer one stays unrecognised.
        const chunks: Buffer[] = [];
        let pos = 0;
        while (pos < 1024 * 1024) {
          const chunk = Buffer.alloc(8192);
          const n = readSync(fd, chunk, 0, chunk.length, pos);
          if (n === 0) break;
          chunks.push(chunk.subarray(0, n));
          pos += n;
          if (chunk.subarray(0, n).includes(0x0a)) break;
        }
        sample = Buffer.concat(chunks).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
    const cursor = new CursorProvider();
    if (cursor.canParse(filePath, sample)) return cursor;
    const grok = new GrokBuildProvider();
    if (grok.canParse(filePath, sample)) return grok;
    const codex = new CodexCliProvider();
    if (codex.canParse(filePath, sample)) return codex;
    const copilot = new CopilotProvider();
    if (copilot.canParse(filePath, sample)) return copilot;
    return undefined;
  }

  private addToSessionIndex(meta: ConversationMeta): void {
    const list = this.sessionIdIndex.get(meta.sessionId);
    if (list) {
      // Replace any existing entry for the same file (re-index), else append.
      const i = list.findIndex((m) => m.id === meta.id);
      if (i >= 0) list[i] = meta;
      else list.push(meta);
    } else {
      this.sessionIdIndex.set(meta.sessionId, [meta]);
    }
  }

  private removeFromSessionIndex(meta: ConversationMeta): void {
    const list = this.sessionIdIndex.get(meta.sessionId);
    if (!list) return;
    const next = list.filter((m) => m.id !== meta.id);
    if (next.length > 0) this.sessionIdIndex.set(meta.sessionId, next);
    else this.sessionIdIndex.delete(meta.sessionId);
  }

  // Deterministic single-result sessionId resolution: newest timestamp first,
  // tie-broken by absolute path ascending.
  private resolveSessionId(sessionId: string): ConversationMeta | undefined {
    return this.sortBySessionPriority(this.sessionIdIndex.get(sessionId) ?? [])[0];
  }

  private sortBySessionPriority(metas: ConversationMeta[]): ConversationMeta[] {
    return [...metas].sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
      return a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0;
    });
  }

  private async resolveProfiles(profiles?: Profile[]): Promise<Profile[]> {
    // An explicit array (including an empty one) means "use exactly these" —
    // `[]` scans zero profiles. Only an absent argument falls back to defaults.
    // Treating `[]` as "load defaults" silently scanned the real ~/.claude
    // history, which looked like a hang for callers isolating from it.
    if (profiles) return profiles;
    return loadProfiles(DEFAULT_CONFIG_PATH);
  }

  private transformView(
    metas: ConversationMeta[],
    options: ScanOptions,
  ): ConversationMeta[] | TreeConversation[] | GroupedConversations {
    switch (options.view) {
      case "tree":
        return this.toTree(metas);
      case "grouped":
        return this.toGrouped(metas);
      default:
        return metas;
    }
  }

  private toTree(metas: ConversationMeta[]): TreeConversation[] {
    const parents: TreeConversation[] = [];
    const subagents: ConversationMeta[] = [];

    for (const meta of metas) {
      if (meta.isSubagent) {
        subagents.push(meta);
      } else {
        parents.push({ ...meta, subagents: [] });
      }
    }

    const parentById = new Map(parents.map((p) => [p.id, p]));
    for (const sub of subagents) {
      const parent = sub.parentSessionId ? parentById.get(sub.parentSessionId) : undefined;
      if (parent) {
        parent.subagents.push(sub);
      } else {
        parents.push({ ...sub, subagents: [] });
      }
    }

    return parents;
  }

  private toGrouped(metas: ConversationMeta[]): GroupedConversations {
    const groups: GroupedConversations = {};
    for (const meta of metas) {
      const key = meta.teamName || "_default";
      if (!groups[key]) groups[key] = [];
      groups[key].push(meta);
    }
    return groups;
  }
}

function parseIndexedConversation(
  provider: string | undefined,
  filePath: string,
  account: string,
): Promise<Conversation | null> {
  if (provider === CODEX_CLI_PROVIDER) return parseCodexConversation(filePath, account);
  if (provider === CURSOR_PROVIDER) return parseCursorConversation(filePath, account);
  if (provider === COPILOT_PROVIDER) return parseCopilotConversation(filePath, account);
  if (provider === GROK_BUILD_PROVIDER) return parseGrokConversation(filePath, account);
  return parseConversation(filePath, account);
}
