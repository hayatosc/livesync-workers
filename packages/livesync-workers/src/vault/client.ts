import { INTERNAL_SECRET_HEADER, VAULT_REF_HEADER } from "../livesync/http.js";
import { vaultStub } from "../livesync/handler.js";
import { hashText } from "../search/chunk-md.js";
import type { FileMirrorStatus } from "../storage/file-mirror.js";
import { vectorSearch, type VectorSearchHit } from "../search/vector-index.js";
import { defaultFtsCache, ftsSearch, readFtsPhase } from "../search/fts-index.js";
import { extractSnippet } from "../search/fts/search.js";
import {
  isExternalFilePath,
  isReservedPath,
  READ_NOTES_BATCH_SIZE,
  type DailyNoteSettings,
  type FullTextSearchHit,
  type VaultBindings,
  type VaultPolicy,
  type VaultRef,
  semanticSearchEnabled,
} from "../types.js";

export type { FullTextSearchHit };

export type WriteVaultNoteResult =
  | { ok: true; path: string }
  | { ok: false; error: "FORBIDDEN_PATH" | "CONFLICT" | "WRITE_FAILED"; path: string };

export type AppendVaultNoteResult =
  | { ok: true; path: string; created: boolean }
  | {
      ok: false;
      error: "FORBIDDEN_PATH" | "NOT_FOUND" | "CONFLICT" | "WRITE_FAILED";
      path: string;
    };

export type VaultNoteStat = {
  path: string;
  mtime: number | null;
  size: number | null;
};

export type VaultIndexStatus = {
  fileMirror?: FileMirrorStatus | null;
  checkpoint?: { phase: "compact" | "scan" | "dirty"; startedSeq: number; dirtyKeys: number } | null;
  capacity?: { databaseSize: number; usedBytes: number; limitBytes: number; headroomBytes: number; writable: boolean };
  indexedSeq: number;
  currentSeq: number;
  indexed: number;
  pending: number;
  fts?: {
    /** Newest segment written by the built-in index. */
    generation: string | null;
    /** When the next indexing pass is due, or null when nothing is waiting. */
    rebuildAt: number | null;
    /** Why the last pass gave up (vault too large, repeated resets); null when healthy. */
    error?: string | null;
    /** Notes changed since the built-in index last wrote them. */
    pending?: number;
  };
  /** Progress of an external full-text index (`VaultBindings.fullText`), per note. */
  fullText?: { indexed: number; pending: number };
};

export type FullTextSearchResult =
  | { status: "ready"; hits: FullTextSearchHit[]; builtAt: number; docCount: number }
  | { status: "building"; debug?: Record<string, unknown> | null }
  /** The query has more index terms than one search may look up; shorten it. */
  | { status: "query-too-long"; maxTokens: number };

const FTS_SNIPPETS_PER_DOC = 3;
// Segments keep replaced/deleted versions until compaction, so ask the index
// for more candidates than needed and let the vault drop the stale ones.
const FTS_OVERFETCH = 4;
/** appendToNote re-reads and retries this many times in total when a write races it. */
const APPEND_ATTEMPTS = 3;

/** Operations on one vault, with the policy's reserved paths enforced. */
export interface Vault {
  /** List all files, including attachments, under the same path policy. */
  listFiles?(): Promise<VaultNoteStat[]>;
  readAttachment?(
    path: string,
  ): Promise<{ path: string; base64: string; contentHash: string; contentType: string; size: number } | null>;
  writeAttachment?(
    path: string,
    base64: string,
    expectedBaseHash: string,
    contentType?: string,
  ): Promise<WriteVaultNoteResult>;
  readonly ref: VaultRef;
  readonly policy: VaultPolicy;
  /** Vault-relative Markdown paths, sorted. */
  listMarkdownPaths(): Promise<string[]>;
  listNoteStats(): Promise<VaultNoteStat[]>;
  readNote(path: string): Promise<string | null>;
  /** Batch read; missing notes map to null. */
  readNotes(paths: string[]): Promise<Record<string, string | null>>;
  /**
   * Create or replace a note. `expectedBaseHash` is the sha256 of the content
   * being replaced ("" hashed for a new note); a mismatch yields CONFLICT.
   */
  writeNote(path: string, content: string, expectedBaseHash: string): Promise<WriteVaultNoteResult>;
  /**
   * Append a block to the end of a note with an optimistic lock on the content
   * that was read. `createIfMissing` also locks on the empty content, so a
   * concurrent creation is detected as CONFLICT.
   */
  appendToNote(path: string, text: string, options?: { createIfMissing?: boolean }): Promise<AppendVaultNoteResult>;
  /** False when the bindings have no vector index; `search` then returns nothing. */
  readonly semanticSearch: boolean;
  /** Semantic search over indexed notes. */
  search(query: string, topK: number): Promise<VectorSearchHit[]>;
  /**
   * Exact-match full-text search. With the built-in R2 index, kicks off a
   * rebuild when no index exists yet.
   */
  grep(query: string, limit: number, folder?: string): Promise<FullTextSearchResult>;
  dailyNoteSettings(): Promise<DailyNoteSettings | undefined>;
  indexStatus(): Promise<VaultIndexStatus>;
  /** Re-scan every document (e.g. after excluded folders change). */
  reindex(): Promise<void>;
  /** Delete the database and all of its indexes. */
  purge(): Promise<void>;
  /** Whether a LiveSync client has created the database yet. */
  exists(): Promise<boolean>;
  /** Same vault without the reserved-path restriction. For host-internal use only. */
  unrestricted(): Vault;
}

export type CreateVaultOptions = {
  ref: VaultRef;
  policy: VaultPolicy;
  internalSecret: string;
};

export function createVault(bindings: VaultBindings, options: CreateVaultOptions): Vault {
  return new VaultClient(bindings, options, true);
}

class VaultClient implements Vault {
  readonly ref: VaultRef;
  readonly policy: VaultPolicy;
  readonly semanticSearch: boolean;

  constructor(
    private readonly bindings: VaultBindings,
    private readonly options: CreateVaultOptions,
    private readonly restricted: boolean,
  ) {
    this.ref = options.ref;
    this.policy = options.policy;
    this.semanticSearch = semanticSearchEnabled(bindings);
  }

  unrestricted(): Vault {
    return new VaultClient(this.bindings, this.options, false);
  }

  private stub(): DurableObjectStub {
    return vaultStub(this.bindings.vaultDb, this.ref, this.bindings.objectName);
  }

  private hidden(path: string): boolean {
    return this.restricted && isReservedPath(path, this.policy.reservedPaths);
  }

  private async internalResponse(body: Record<string, unknown>): Promise<Response> {
    return this.stub().fetch(
      new Request("https://livesync-db/internal/op", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_SECRET_HEADER]: this.options.internalSecret,
          [VAULT_REF_HEADER]: encodeURIComponent(JSON.stringify(this.ref)),
        },
        body: JSON.stringify(body),
      }),
    );
  }

  private async internal<T>(body: Record<string, unknown>): Promise<T> {
    const res = await this.internalResponse(body);
    if (!res.ok) throw new Error(`LiveSync vault request failed (${res.status})`);
    return (await res.json()) as T;
  }

  async exists(): Promise<boolean> {
    const res = await this.stub().fetch(
      new Request("https://livesync-db/", {
        method: "HEAD",
        headers: {
          [INTERNAL_SECRET_HEADER]: this.options.internalSecret,
          [VAULT_REF_HEADER]: encodeURIComponent(JSON.stringify(this.ref)),
        },
      }),
    );
    return res.status === 200;
  }

  async listFiles(): Promise<VaultNoteStat[]> {
    const result = await this.internal<{ files: VaultNoteStat[] }>({ op: "listFiles" });
    return result.files.filter((file) => !this.hidden(file.path));
  }
  async readAttachment(path: string) {
    if (this.hidden(path)) return null;
    const response = await this.internalResponse({ op: "readAttachment", path });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Attachment read failed (${response.status})`);
    return response.json<{ path: string; base64: string; contentHash: string; contentType: string; size: number }>();
  }
  async writeAttachment(
    path: string,
    base64: string,
    expectedBaseHash: string,
    contentType?: string,
  ): Promise<WriteVaultNoteResult> {
    if (this.hidden(path)) return { ok: false, path, error: "FORBIDDEN_PATH" };
    const response = await this.internalResponse({
      op: "writeAttachment",
      path,
      content: base64,
      expectedBaseHash,
      contentType,
    });
    return response.ok
      ? { ok: true, path }
      : { ok: false, path, error: response.status === 409 ? "CONFLICT" : "WRITE_FAILED" };
  }

  async listMarkdownPaths(): Promise<string[]> {
    const payload = await this.internal<{ paths: string[] }>({ op: "listMarkdownPaths" });
    return payload.paths
      .filter((path) => !this.hidden(path))
      .sort((a, b) => a.localeCompare(b, "ja", { numeric: true }));
  }

  async listNoteStats(): Promise<VaultNoteStat[]> {
    const payload = await this.internal<{ files: VaultNoteStat[] }>({ op: "listNoteStats" });
    return payload.files.filter((file) => !this.hidden(file.path));
  }

  async readNote(path: string): Promise<string | null> {
    if (this.hidden(path)) return null;
    const payload = await this.internal<{ content: string | null }>({ op: "readNote", path });
    return payload.content;
  }

  async readNotes(paths: string[]): Promise<Record<string, string | null>> {
    const visible = paths.filter((path) => !this.hidden(path));
    const contents: Record<string, string | null> = {};
    for (const path of paths) contents[path] = null;
    for (let offset = 0; offset < visible.length; offset += READ_NOTES_BATCH_SIZE) {
      const payload = await this.internal<{ contents: Record<string, string | null> }>({
        op: "readNotes",
        paths: visible.slice(offset, offset + READ_NOTES_BATCH_SIZE),
      });
      Object.assign(contents, payload.contents);
    }
    return contents;
  }

  async writeNote(path: string, content: string, expectedBaseHash: string): Promise<WriteVaultNoteResult> {
    if (this.hidden(path)) return { ok: false, error: "FORBIDDEN_PATH", path };
    const res = await this.internalResponse({
      op: "writeNote",
      path,
      content,
      expectedBaseHash,
    });
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 409 && payload.error === "CONFLICT") {
      return { ok: false, error: "CONFLICT", path };
    }
    if (!res.ok) return { ok: false, error: "WRITE_FAILED", path };
    return { ok: true, path };
  }

  async appendToNote(
    path: string,
    text: string,
    options: { createIfMissing?: boolean } = {},
  ): Promise<AppendVaultNoteResult> {
    if (this.hidden(path)) return { ok: false, error: "FORBIDDEN_PATH", path };
    const block = text.trim();
    // Appending cannot lose anyone's edit, so a concurrent write (usually the
    // Obsidian client syncing) just means re-reading and appending again.
    for (let attempt = 1; ; attempt++) {
      const current = await this.readNote(path);
      if (current == null && !options.createIfMissing) {
        return { ok: false, error: "NOT_FOUND", path };
      }
      const base = current?.replace(/\s+$/, "");
      const next = base ? `${base}\n\n${block}\n` : `${block}\n`;
      const result = await this.writeNote(path, next, await hashText(current ?? ""));
      if (result.ok) return { ok: true, path, created: current == null };
      if (result.error !== "CONFLICT" || attempt >= APPEND_ATTEMPTS) return { ok: false, error: result.error, path };
    }
  }

  async search(query: string, topK: number): Promise<VectorSearchHit[]> {
    return vectorSearch(this.bindings, this.ref, query, topK, async (candidates) => {
      const paths = [...new Set(candidates.map((candidate) => candidate.path))];
      const contents = await this.readNotes(paths);
      const hashes = new Map<string, string>();
      await Promise.all(
        paths.map(async (path) => {
          const content = contents[path];
          if (content != null) hashes.set(path, await hashText(content));
        }),
      );
      return candidates.map(
        (candidate) =>
          hashes.has(candidate.path) && (candidate.hash == null || hashes.get(candidate.path) === candidate.hash),
      );
    });
  }

  async grep(query: string, limit: number, folder?: string): Promise<FullTextSearchResult> {
    const inFolder = (path: string) => !folder || path.startsWith(`${folder.replace(/\/$/, "")}/`);
    if (this.bindings.fullText) {
      const shared = this.bindings.fullText.searchWithOptions;
      const result = shared
        ? await shared.call(this.bindings.fullText, this.ref, query, limit, {
            acceptPath: (path) => !isExternalFilePath(path) && !this.hidden(path) && inFolder(path),
            validate: async (candidates) =>
              Promise.all(
                candidates.map(async ({ path, hash }) => {
                  const content = await this.readNote(path);
                  return content != null && (await hashText(content)) === hash;
                }),
              ),
          })
        : await this.bindings.fullText.search(
            this.ref,
            query,
            folder || this.bindings.fullText.sourceHashes ? Number.MAX_SAFE_INTEGER : limit,
          );
      const candidates = result.hits.filter(
        (hit) => !isExternalFilePath(hit.path) && !this.hidden(hit.path) && inFolder(hit.path),
      );
      const hits: FullTextSearchHit[] = [];
      for (const hit of candidates) {
        if (hits.length >= limit) break;
        if (!shared && hit.contentHash !== undefined) {
          const current = await this.readNote(hit.path);
          if (current == null || (await hashText(current)) !== hit.contentHash) continue;
        }
        hits.push(hit);
      }
      if (result.building) {
        await this.internalResponse({ op: "ftsRebuild" });
        return { status: "building" };
      }
      return {
        status: "ready",
        hits,
        builtAt: result.builtAt,
        docCount: result.docCount,
      };
    }
    const bucket = this.bindings.bucket;
    if (!bucket) throw new Error("VaultBindings needs either bucket or fullText");
    // The index already ranks every match; retain that immutable ranking once,
    // then resolve additional candidate pages only while live hits are missing.
    const result = await ftsSearch(bucket, this.ref, query, Number.MAX_SAFE_INTEGER, {
      ...(defaultFtsCache() ? { cache: defaultFtsCache()! } : {}),
    });
    if (result.status === "not-built") {
      await this.internalResponse({ op: "ftsRebuild" });
      // The last phase marker the index reached; survives DO resets.
      const debug = await readFtsPhase(bucket, this.ref);
      return { status: "building", debug };
    }
    if (result.status === "query-too-long") return { status: "query-too-long", maxTokens: result.maxTokens };
    const candidates = result.hits.filter((hit) => !this.hidden(hit.path) && inFolder(hit.path));
    // The vault keeps the current versions, drops the rest, and returns the
    // bodies for snippets in the same round trip.
    type ResolvedHit = { path: string; hash: string | null; content: string | null };
    const resolved: { hits: ResolvedHit[] } = { hits: [] };
    const seen = new Set<string>();
    let pageSize = Math.min(500, limit * FTS_OVERFETCH + 20);
    for (let start = 0; start < candidates.length && resolved.hits.length < limit; ) {
      const page = candidates.slice(start, start + pageSize).filter((hit) => !seen.has(hit.path));
      start += pageSize;
      pageSize = Math.min(500, pageSize * 2);
      if (page.length === 0) continue;
      const current = await this.internal<{ hits: ResolvedHit[] }>({
        op: "resolveFtsHits",
        candidates: page.map((hit) => ({ path: hit.path, hash: hit.hash })),
        limit: limit - resolved.hits.length,
      });
      for (const hit of current.hits) {
        if (seen.has(hit.path)) continue;
        seen.add(hit.path);
        resolved.hits.push(hit);
      }
    }
    const withSnippets: FullTextSearchHit[] = [];
    for (const live of resolved.hits) {
      const hit = candidates.find((c) => c.path === live.path && c.hash === live.hash);
      if (!hit) continue;
      withSnippets.push({
        path: hit.path,
        score: hit.score,
        matchCount: hit.matches.length,
        snippets:
          live.content == null
            ? []
            : hit.matches.slice(0, FTS_SNIPPETS_PER_DOC).map((match) => extractSnippet(live.content!, match)),
      });
    }
    return {
      status: "ready",
      hits: withSnippets,
      builtAt: result.manifest.builtAt,
      docCount: result.manifest.docCount,
    };
  }

  async dailyNoteSettings(): Promise<DailyNoteSettings | undefined> {
    const payload = await this.internal<{ content: string | null }>({
      op: "readNote",
      path: ".obsidian/daily-notes.json",
    });
    if (!payload.content) return undefined;
    try {
      return JSON.parse(payload.content) as DailyNoteSettings;
    } catch {
      return undefined;
    }
  }

  indexStatus(): Promise<VaultIndexStatus> {
    return this.internal<VaultIndexStatus>({ op: "indexStatus" });
  }

  async reindex(): Promise<void> {
    await this.internalResponse({ op: "reindex" });
  }

  async purge(): Promise<void> {
    const res = await this.stub().fetch(
      new Request("https://livesync-db/internal/purge", {
        method: "POST",
        headers: {
          [INTERNAL_SECRET_HEADER]: this.options.internalSecret,
          [VAULT_REF_HEADER]: encodeURIComponent(JSON.stringify(this.ref)),
        },
      }),
    );
    if (!res.ok) throw new Error(`LiveSync vault purge failed (${res.status})`);
  }
}
