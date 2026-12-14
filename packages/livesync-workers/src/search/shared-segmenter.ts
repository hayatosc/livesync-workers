import type { FullTextIndex, FullTextNote, FullTextSearchHit, FullTextSearchOptions, VaultRef } from "../types.js";
import {
  SEGMENTER_ANALYZER,
  indexNote,
  queryPhrases,
  occurrences,
  weights,
  type Field,
  type FieldName,
  type IndexedNote,
} from "./segmenter-analysis.js";
import {
  PostingTree,
  POSTING_PAGE_ROWS,
  putIfAbsent,
  immutableKey,
  DEFAULT_TREE_LIMITS,
  type TreeRef,
  type Entry,
  type TreeApplyLimits,
} from "./posting-tree.js";
type Positions = Field["postings"][string];
type DocumentState = { hash: string; r2: string; lengths: number[]; terms: string[]; updatedAt: number };
type Posting = Omit<DocumentState, "terms"> & { path: string; positions: Partial<Record<FieldName, Positions>> };
type Manifest = {
  format: 2;
  documents: TreeRef | null;
  postings: TreeRef | null;
  docCount: number;
  totalLengths: number[];
  builtAt: number;
  delta?: { documents: Entry<DocumentState | null>[]; postings: Entry<Posting | null>[] };
};
type State = {
  active: string | null;
  building: string | null;
  activeFormat?: 2;
  buildingFormat?: 2;
  activeVersion?: string;
  buildingVersion?: string;
};
type Candidate = {
  path: string;
  hash: string;
  r2: string;
  score: number;
  matchCount: number;
  matches: Array<Array<Array<{ start: number; end: number }>>>;
};
const fields = Object.keys(weights) as FieldName[];
const encode = new TextEncoder();
const DELTA_DOCS = 32;
const DELTA_POSTINGS = 64;
const DELTA_BYTES = 256 * 1024;

/** The manifest is durable, but this invocation's subrequest budget is spent. Resume on the next alarm. */
export class IndexContinue extends Error {
  override readonly name = "IndexContinue";
  constructor(
    readonly cursor: string,
    readonly remainingDocuments: number,
    readonly remainingPostings: number,
  ) {
    super(`Full-text index checkpoint; ${remainingDocuments} documents and ${remainingPostings} postings remain`);
  }
}

export function isIndexContinue(error: unknown): error is IndexContinue {
  return error instanceof IndexContinue || (error instanceof Error && error.name === "IndexContinue");
}

export type IndexGcStep = {
  done: boolean;
  phase: "mark" | "fold" | "sweep" | "cleanup" | "done";
  /** Unreferenced keys seen in this step (capped). */
  keys: string[];
  deleted: number;
  scanned: number;
};
const compare = (a: Pick<Candidate, "score" | "path">, b: Pick<Candidate, "score" | "path">) =>
  b.score - a.score || a.path.localeCompare(b.path);
const empty = (): Manifest => ({
  format: 2,
  documents: null,
  postings: null,
  docCount: 0,
  totalLengths: fields.map(() => 0),
  builtAt: 0,
});
/** Shared term/path pages and bounded ranking. SQLite remains the content coordinator. */
export class SharedSegmenterIndex implements FullTextIndex {
  readonly sourceHashes = true;
  readonly indexVersion = `shared-postings-${POSTING_PAGE_ROWS}-v1`;
  constructor(
    private readonly bucket: R2Bucket,
    private readonly legacy: (prefix: string, query: string, limit: number) => ReturnType<FullTextIndex["search"]>,
    private readonly limits: TreeApplyLimits = DEFAULT_TREE_LIMITS,
  ) {}
  private prefix(ref: VaultRef) {
    return `search/${SEGMENTER_ANALYZER}/${encodeURIComponent(ref.tenantId)}/${encodeURIComponent(ref.vaultId ?? ref.databaseName)}/`;
  }
  private async state(ref: VaultRef) {
    const key = `${this.prefix(ref)}state.json`;
    const object = await this.bucket.get(key);
    return {
      key,
      etag: object?.etag,
      state: object ? await object.json<State>() : ({ active: null, building: null } as State),
    };
  }
  private async publish(key: string, value: unknown, etag?: string) {
    const body = JSON.stringify(value);
    for (let attempt = 0; ; attempt++) {
      try {
        const saved = await this.bucket.put(key, body, {
          onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
        });
        if (saved) return saved.etag;
        const actual = await this.bucket.get(key);
        if (actual && (await actual.text()) === body) return actual.etag;
        throw new Error("Concurrent shared-index publication; retry indexing");
      } catch (error) {
        const status =
          (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
        if (
          attempt >= 3 ||
          !(status === 429 || status === 503 || /\b(?:429|503)\b|TooManyRequests|SlowDown/i.test(String(error)))
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
  }
  async beginRebuild(ref: VaultRef) {
    const saved = await this.state(ref);
    if (saved.state.building && saved.state.buildingFormat === 2 && saved.state.buildingVersion === this.indexVersion)
      return false;
    await this.publish(
      saved.key,
      { ...saved.state, building: crypto.randomUUID(), buildingFormat: 2, buildingVersion: this.indexVersion },
      saved.etag,
    );
    return true;
  }
  async completeRebuild(ref: VaultRef) {
    const saved = await this.state(ref);
    const state = saved.state;
    if (!state.building || state.buildingFormat !== 2) return;
    const manifest = await this.bucket.get(`${this.prefix(ref)}${state.building}/manifest.json`);
    if (!manifest) await this.publish(`${this.prefix(ref)}${state.building}/manifest.json`, empty());
    await this.publish(
      saved.key,
      { active: state.building, activeFormat: 2, activeVersion: state.buildingVersion, building: null },
      saved.etag,
    );
  }
  async openWriter(ref: VaultRef) {
    let saved = await this.state(ref);
    if (!(saved.state.building && saved.state.buildingFormat === 2) && saved.state.activeFormat !== 2) {
      await this.beginRebuild(ref);
      saved = await this.state(ref);
    }
    const generation = saved.state.building ?? saved.state.active!;
    const prefix = `${this.prefix(ref)}${generation}/`;
    const key = `${prefix}manifest.json`;
    const object = await this.bucket.get(key);
    let manifest = object ? await object.json<Manifest>() : empty();
    let etag = object?.etag;
    const documents = new PostingTree<DocumentState>(this.bucket, `${prefix}pages/`);
    const postings = new PostingTree<Posting>(this.bucket, `${prefix}pages/`);
    let documentChanges = new Map<string, DocumentState | null>();
    let postingChanges = new Map<string, Posting | null>();
    let pendingBytes = 0;
    let failure: unknown;
    let closed = false;
    // One invocation's R2 budget, shared by every flush. The next alarm resumes from the manifest.
    let pagesLeft = this.limits.maxPages;
    let opsLeft = this.limits.maxOps;
    const deltaOf = (docs: Map<string, DocumentState | null>, posts: Map<string, Posting | null>) => ({
      documents: [...docs].map(([entryKey, value]) => ({ key: entryKey, value })),
      postings: [...posts].map(([entryKey, value]) => ({ key: entryKey, value })),
    });
    const needsSpill = (docs: Map<string, DocumentState | null>, posts: Map<string, Posting | null>) => {
      if (docs.size >= DELTA_DOCS || posts.size > DELTA_POSTINGS) return true;
      if (!docs.size && !posts.size) return false;
      return encode.encode(JSON.stringify(deltaOf(docs, posts))).byteLength > DELTA_BYTES;
    };
    const checkpointCursor = () => {
      const docs = manifest.delta?.documents.length ?? 0;
      const posts = manifest.delta?.postings.length ?? 0;
      return `${manifest.documents?.r2 ?? ""}|${manifest.postings?.r2 ?? ""}|${docs}|${posts}`;
    };
    const flush = async () => {
      if (failure) throw failure;
      const documentsMap = new Map((manifest.delta?.documents ?? []).map((entry) => [entry.key, entry.value]));
      const postingsMap = new Map((manifest.delta?.postings ?? []).map((entry) => [entry.key, entry.value]));
      for (const [entryKey, value] of documentChanges) documentsMap.set(entryKey, value);
      for (const [entryKey, value] of postingChanges) postingsMap.set(entryKey, value);
      if (!documentChanges.size && !postingChanges.size && !needsSpill(documentsMap, postingsMap)) return;
      documentChanges = new Map();
      postingChanges = new Map();
      pendingBytes = 0;
      const publishMaps = async () => {
        const next: Manifest = { ...manifest, delta: deltaOf(documentsMap, postingsMap) };
        etag = await this.publish(key, next, etag);
        manifest = next;
      };
      const continued = () => new IndexContinue(checkpointCursor(), documentsMap.size, postingsMap.size);
      try {
        for (let round = 0; round < 64; round++) {
          if (!needsSpill(documentsMap, postingsMap)) {
            await publishMaps();
            return;
          }
          if (pagesLeft < 1 || opsLeft < 8) {
            await publishMaps();
            throw continued();
          }
          const before = documentsMap.size + postingsMap.size;
          const posted = await postings.applyBounded(manifest.postings, postingsMap, {
            maxPages: pagesLeft,
            maxOps: opsLeft,
          });
          pagesLeft -= posted.wrote;
          opsLeft -= posted.read + posted.wrote;
          const documented = await documents.applyBounded(manifest.documents, documentsMap, {
            maxPages: Math.max(1, pagesLeft),
            maxOps: Math.max(8, opsLeft),
          });
          pagesLeft -= documented.wrote;
          opsLeft -= documented.read + documented.wrote;
          manifest = { ...manifest, documents: documented.root, postings: posted.root };
          documentsMap.clear();
          for (const entry of documented.pending) documentsMap.set(entry.key, entry.value);
          postingsMap.clear();
          for (const entry of posted.pending) postingsMap.set(entry.key, entry.value);
          await publishMaps();
          const after = documentsMap.size + postingsMap.size;
          if (after >= before && posted.wrote === 0 && documented.wrote === 0) throw continued();
          if ((pagesLeft < 1 || opsLeft < 8) && needsSpill(documentsMap, postingsMap)) throw continued();
        }
        await publishMaps();
        if (needsSpill(documentsMap, postingsMap)) throw continued();
      } catch (error) {
        if (!isIndexContinue(error)) failure = error;
        throw error;
      }
    };
    const previous = async (path: string) => {
      if (documentChanges.has(path)) return documentChanges.get(path)!;
      const delta = manifest.delta?.documents.find((entry) => entry.key === path);
      return delta ? delta.value : documents.get(manifest.documents, path);
    };
    const remove = (path: string, old: DocumentState | null) => {
      if (!old) return;
      for (const term of old.terms) postingChanges.set(`${term}\0${path}`, null);
      manifest.docCount--;
      old.lengths.forEach((length, f) => {
        manifest.totalLengths[f] = manifest.totalLengths[f]! - length;
      });
    };
    const guard = () => {
      if (closed) throw new Error("Index writer is closed");
      if (failure) throw failure;
    };
    return {
      upsert: async (note: FullTextNote) => {
        guard();
        let old = await previous(note.path);
        if (old?.hash === note.contentHash) return;
        const indexed = indexNote(note);
        const terms = [...new Set(fields.flatMap((name) => Object.keys(indexed.fields[name].postings)))];
        const size = encode.encode(JSON.stringify(indexed)).byteLength;
        if (pendingBytes && pendingBytes + size > 1024 * 1024) {
          await flush();
          old = await previous(note.path);
          if (old?.hash === note.contentHash) return;
        }
        if (opsLeft < 8) {
          await flush();
          if (opsLeft < 8) throw new IndexContinue(checkpointCursor(), documentChanges.size, postingChanges.size);
        }
        const stored = {
          path: note.path,
          fields: Object.fromEntries(
            fields.map((name) => [name, { text: indexed.fields[name].text, length: indexed.fields[name].length }]),
          ),
        };
        const body = JSON.stringify(stored);
        const r2 = await immutableKey(`${prefix}notes/`, body);
        try {
          opsLeft -= 1;
          await putIfAbsent(this.bucket, r2, body);
        } catch (error) {
          failure = error;
          throw error;
        }
        remove(note.path, old ?? null);
        const current: DocumentState = {
          hash: note.contentHash,
          r2,
          lengths: fields.map((name) => indexed.fields[name].length),
          terms,
          updatedAt: indexed.updatedAt,
        };
        manifest.docCount++;
        current.lengths.forEach((length, f) => {
          manifest.totalLengths[f] = manifest.totalLengths[f]! + length;
        });
        manifest.builtAt = Math.max(manifest.builtAt, current.updatedAt);
        documentChanges.set(note.path, current);
        for (const term of terms)
          postingChanges.set(`${term}\0${note.path}`, {
            path: note.path,
            hash: current.hash,
            r2,
            lengths: current.lengths,
            updatedAt: current.updatedAt,
            positions: Object.fromEntries(
              fields
                .filter((name) => indexed.fields[name].postings[term])
                .map((name) => [name, indexed.fields[name].postings[term]!]),
            ),
          });
        pendingBytes += size;
        if (documentChanges.size >= DELTA_DOCS || opsLeft < 8) await flush();
      },
      delete: async (path: string) => {
        guard();
        const old = await previous(path);
        remove(path, old ?? null);
        documentChanges.set(path, null);
        pendingBytes += old ? encode.encode(JSON.stringify(old)).byteLength : 0;
        if (documentChanges.size >= DELTA_DOCS || pendingBytes >= 1024 * 1024 || opsLeft < 8) await flush();
      },
      close: async () => {
        guard();
        await flush();
        closed = true;
      },
    };
  }
  private async *postingRange(
    tree: PostingTree<Posting>,
    manifest: Manifest,
    term: string,
  ): AsyncGenerator<Entry<Posting>> {
    const start = `${term}\0`,
      end = `${term}\u0001`;
    const delta = (manifest.delta?.postings ?? [])
      .filter((entry) => entry.key >= start && entry.key < end)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const stream = tree.range(manifest.postings, start, end);
    let base = await stream.next();
    let offset = 0;
    while (!base.done || offset < delta.length) {
      const changed = delta[offset];
      if (changed && (base.done || changed.key <= base.value.key)) {
        if (!base.done && changed.key === base.value.key) base = await stream.next();
        if (changed.value !== null) yield { key: changed.key, value: changed.value };
        offset++;
      } else if (!base.done) {
        yield base.value;
        base = await stream.next();
      }
    }
  }
  private async *matches(tree: PostingTree<Posting>, manifest: Manifest, phrases: string[][]) {
    const terms = [...new Set(phrases.flat())];
    const streams = terms.map((term) => this.postingRange(tree, manifest, term));
    const current: Array<IteratorResult<Entry<Posting>>> = [];
    // At most32 term cursors; one bounded leaf per cursor, no corpus-wide candidate array.
    for (const stream of streams) current.push(await stream.next());
    while (current.some((value) => !value.done)) {
      const path = current
        .filter((value) => !value.done)
        .map((value) => value.value.value.path)
        .sort()[0]!;
      const records = new Map<string, Posting>();
      for (let i = 0; i < current.length; i++)
        if (!current[i]!.done && current[i]!.value.value.path === path) records.set(terms[i]!, current[i]!.value.value);
      const first = records.values().next().value!;
      const matches = phrases.map((phrase) =>
        fields.map((name) =>
          occurrences(
            {
              postings: Object.fromEntries([...records].map(([term, value]) => [term, value.positions[name] ?? []])),
            } as Field,
            phrase,
          ),
        ),
      );
      yield { record: first, matches };
      for (let i = 0; i < current.length; i++)
        if (!current[i]!.done && current[i]!.value.value.path === path) current[i] = await streams[i]!.next();
    }
  }
  async search(ref: VaultRef, query: string, limit: number) {
    return this.searchWithOptions(ref, query, limit, {});
  }
  async searchWithOptions(ref: VaultRef, query: string, limit: number, options: FullTextSearchOptions) {
    const saved = await this.state(ref);
    if (!saved.state.active) return { hits: [], docCount: 0, builtAt: 0, building: true };
    const prefix = `${this.prefix(ref)}${saved.state.active}/`;
    if (saved.state.activeFormat !== 2) {
      const result = await this.legacy(prefix, query, Number.MAX_SAFE_INTEGER);
      const candidates = result.hits.filter((hit) => !options.acceptPath || options.acceptPath(hit.path));
      const hits: FullTextSearchHit[] = [];
      for (let offset = 0; offset < candidates.length && hits.length < limit; offset += 4) {
        const batch = candidates.slice(offset, offset + 4);
        const accepted = options.validate
          ? await options.validate(batch.map((hit) => ({ path: hit.path, hash: hit.contentHash! })))
          : batch.map(() => true);
        for (let i = 0; i < batch.length && hits.length < limit; i++) if (accepted[i]) hits.push(batch[i]!);
      }
      return { ...result, hits };
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("Shared search limit must be between 1 and 1000");
    const phrases = queryPhrases(query);
    const unique = new Set(phrases.flat());
    if (unique.size > 32 || encode.encode(query).byteLength > 4096)
      throw new Error("Search query exceeds 32 distinct words or 4096 UTF-8 bytes");
    const object = await this.bucket.get(`${prefix}manifest.json`);
    if (!object) throw new Error("Missing active shared index manifest");
    const manifest = await object.json<Manifest>();
    if (!phrases.length) return { hits: [], docCount: manifest.docCount, builtAt: manifest.builtAt };
    const tree = new PostingTree<Posting>(this.bucket, `${prefix}pages/`);
    const df = phrases.map(() => 0);
    for await (const { matches } of this.matches(tree, manifest, phrases))
      matches.forEach((phrase, p) => {
        if (phrase.some((positions) => positions.length)) df[p] = df[p]! + 1;
      });
    const hits: FullTextSearchHit[] = [];
    let cursor: Pick<Candidate, "score" | "path"> | undefined;
    while (hits.length < limit) {
      const capacity = options.validate ? Math.min(4, limit - hits.length) : limit;
      const ranked: Candidate[] = [];
      for await (const { record, matches } of this.matches(tree, manifest, phrases)) {
        if (
          matches.some((phrase) => phrase.every((positions) => !positions.length)) ||
          (options.acceptPath && !options.acceptPath(record.path))
        )
          continue;
        let score = 0,
          matchCount = 0;
        matches.forEach((phrase, p) => {
          phrase.forEach((positions, f) => {
            const tf = positions.length;
            if (!tf) return;
            const average = Math.max(1, manifest.totalLengths[f]! / Math.max(1, manifest.docCount));
            const idf = Math.log(1 + (manifest.docCount - df[p]! + 0.5) / (df[p]! + 0.5));
            score +=
              (weights[fields[f]!] * idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * record.lengths[f]!) / average));
            matchCount += tf;
          });
        });
        const candidate: Candidate = {
          path: record.path,
          hash: record.hash,
          r2: record.r2,
          score,
          matchCount,
          matches: matches.map((phrase) => phrase.map((positions) => positions.slice(0, 3))),
        };
        if (cursor && compare(candidate, cursor) <= 0) continue;
        let at = 0;
        while (at < ranked.length && compare(ranked[at]!, candidate) <= 0) at++;
        if (at < capacity) {
          ranked.splice(at, 0, candidate);
          if (ranked.length > capacity) ranked.pop();
        }
      }
      if (!ranked.length) break;
      cursor = ranked.at(-1)!;
      const valid = options.validate
        ? await options.validate(ranked.map((candidate) => ({ path: candidate.path, hash: candidate.hash })))
        : ranked.map(() => true);
      for (let i = 0; i < ranked.length && hits.length < limit; i++) {
        if (!valid[i]) continue;
        const candidate = ranked[i]!;
        if (!candidate.r2.startsWith(`${prefix}notes/`)) throw new Error("Cross-vault search note reference");
        const stored = await this.bucket.get(candidate.r2);
        if (!stored) throw new Error("Missing shared index snippet source");
        const note = await stored.json<IndexedNote>();
        const snippets: FullTextSearchHit["snippets"] = [];
        candidate.matches.forEach((phrase) => {
          phrase.forEach((positions, f) => {
            const text = note.fields[fields[f]!].text;
            for (const occurrence of positions) {
              if (snippets.length >= 5) break;
              snippets.push({
                before: [...text.slice(Math.max(0, occurrence.start - 100), occurrence.start)].slice(-40).join(""),
                match: text.slice(occurrence.start, occurrence.end),
                after: [...text.slice(occurrence.end, occurrence.end + 100)].slice(0, 40).join(""),
              });
            }
          });
        });
        hits.push({
          path: candidate.path,
          contentHash: candidate.hash,
          score: candidate.score,
          matchCount: candidate.matchCount,
          snippets,
        });
      }
      if (!options.validate) break;
    }
    return { hits, docCount: manifest.docCount, builtAt: manifest.builtAt };
  }
  async deleteVault(ref: VaultRef) {
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: this.prefix(ref), ...(cursor ? { cursor } : {}) });
      if (page.objects.length) await this.bucket.delete(page.objects.map((value) => value.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  /**
   * Unreferenced pages (failed checkpoints, replaced roots). Repeat `collectGarbageStep`
   * until `done`. Default is a dry run; `execute` deletes objects older than the grace period.
   * A manifest change aborts the sweep instead of deleting. Caller must serialize with the writer.
   */
  async collectGarbage(ref: VaultRef, options: { execute?: boolean; graceMs?: number } = {}): Promise<string[]> {
    const keys: string[] = [];
    for (let step = 0; step < 10_000; step++) {
      const page = await this.collectGarbageStep(ref, { ...options, maxOps: 200 });
      keys.push(...page.keys);
      if (page.done) return keys;
    }
    throw new Error("Index GC did not finish");
  }
  async collectGarbageStep(
    ref: VaultRef,
    options: { execute?: boolean; graceMs?: number; maxOps?: number } = {},
  ): Promise<IndexGcStep> {
    const execute = options.execute === true;
    const graceMs = options.graceMs ?? 86_400_000;
    const maxOps = Math.max(1, Math.min(options.maxOps ?? 200, 800));
    const prefix = this.prefix(ref);
    let state = await this.gcLoad(ref);
    if (state && (state.version !== 1 || state.execute !== execute || state.graceMs !== graceMs)) {
      await this.clearGc(ref);
      state = null;
    }
    if (!state) state = await this.gcBegin(ref, execute, graceMs);
    let ops = 0;
    const keys: string[] = [];
    const deletedBefore = state.deleted;
    const budget = () => ops < maxOps;
    if (state.phase === "mark") {
      while (budget() && state.work.length) {
        const item = state.work.pop()!;
        ops++;
        if (item.type === "page") await this.gcVisit(prefix, item.r2, state);
        else {
          const page = await this.bucket.list({
            prefix: item.prefix,
            ...(item.cursor ? { cursor: item.cursor } : {}),
          });
          for (const object of page.objects) state.buffered.push(object.key);
          if (page.truncated) state.work.push({ type: "list", prefix: item.prefix, cursor: page.cursor });
        }
        while (state.buffered.length >= 400 && budget()) {
          ops++;
          await this.gcFlush(prefix, state);
        }
      }
      while (!state.work.length && state.buffered.length && budget()) {
        ops++;
        await this.gcFlush(prefix, state);
      }
      if (!state.work.length && !state.buffered.length) state.phase = "fold";
    }
    if (state.phase === "fold" && budget()) {
      const bloom = await this.gcBloom(prefix, state);
      while (budget() && state.foldNext < state.chunks) {
        ops++;
        const chunkKey = `${prefix}gc-live/${String(state.foldNext).padStart(6, "0")}.json`;
        const chunk = await this.bucket.get(chunkKey);
        const live = chunk ? await chunk.json<string[]>() : [];
        for (const key of live) bloom.add(key);
        ops++;
        await this.bucket.put(`${prefix}gc-bloom.bin`, bloom.bytes());
        state.foldNext++;
      }
      if (state.foldNext >= state.chunks) state.phase = "sweep";
    }
    if (state.phase === "sweep" && budget()) {
      if (!(await this.gcStable(ref, state))) {
        await this.clearGc(ref);
        return { done: false, phase: "mark", keys: [], deleted: 0, scanned: state.scanned };
      }
      ops++;
      const page = await this.bucket.list({
        prefix,
        ...(state.listCursor ? { cursor: state.listCursor } : {}),
      });
      const bloom = await this.gcBloom(prefix, state);
      const doomed: string[] = [];
      const threshold = Date.now() - state.graceMs;
      for (const object of page.objects) {
        state.scanned++;
        if (this.gcMeta(prefix, object.key) || bloom.has(object.key)) continue;
        if (object.uploaded.getTime() >= threshold) continue;
        doomed.push(object.key);
      }
      if (execute && doomed.length) {
        if (!(await this.gcStable(ref, state))) {
          await this.clearGc(ref);
          return { done: false, phase: "mark", keys: [], deleted: 0, scanned: state.scanned };
        }
        for (let offset = 0; offset < doomed.length; offset += 100) {
          ops++;
          await this.bucket.delete(doomed.slice(offset, offset + 100));
        }
        state.deleted += doomed.length;
      }
      keys.push(...doomed);
      state.listCursor = page.truncated ? page.cursor : undefined;
      if (!page.truncated) state.phase = "cleanup";
    }
    if (state.phase === "cleanup" && budget()) {
      ops++;
      await this.clearGc(ref);
      return { done: true, phase: "done", keys, deleted: state.deleted - deletedBefore, scanned: state.scanned };
    }
    if (state.phase !== "cleanup") {
      ops++;
      await this.bucket.put(`${prefix}gc.json`, JSON.stringify(state));
    }
    return {
      done: false,
      phase: state.phase,
      keys,
      deleted: state.deleted - deletedBefore,
      scanned: state.scanned,
    };
  }
  private gcMeta(prefix: string, key: string): boolean {
    return (
      key === `${prefix}state.json` ||
      key === `${prefix}gc.json` ||
      key === `${prefix}gc-bloom.bin` ||
      key.startsWith(`${prefix}gc-live/`)
    );
  }
  private async gcLoad(ref: VaultRef): Promise<GcState | null> {
    const object = await this.bucket.get(`${this.prefix(ref)}gc.json`);
    if (!object) return null;
    const state = await object.json<GcState>();
    return state?.version === 1 ? state : null;
  }
  private async gcBegin(ref: VaultRef, execute: boolean, graceMs: number): Promise<GcState> {
    const saved = await this.state(ref);
    const prefix = this.prefix(ref);
    const state: GcState = {
      version: 1,
      phase: "mark",
      execute,
      graceMs,
      stateEtag: saved.etag ?? "",
      manifests: [],
      work: [],
      chunks: 0,
      buffered: [saved.key],
      foldNext: 0,
      scanned: 0,
      deleted: 0,
    };
    for (const [generation, format] of [
      [saved.state.active, saved.state.activeFormat],
      [saved.state.building, saved.state.buildingFormat],
    ] as const) {
      if (!generation) continue;
      const generationPrefix = `${prefix}${generation}/`;
      if (format !== 2) {
        state.work.push({ type: "list", prefix: generationPrefix });
        continue;
      }
      const key = `${generationPrefix}manifest.json`;
      state.buffered.push(key);
      const object = await this.bucket.get(key);
      if (!object) continue;
      state.manifests.push({ key, etag: object.etag });
      const manifest = await object.json<Manifest>();
      const note = (r2: string) => {
        if (!r2.startsWith(`${generationPrefix}notes/`)) throw new Error("Cross-vault snippet reference");
        state.buffered.push(r2);
      };
      for (const entry of manifest.delta?.documents ?? []) if (entry.value) note(entry.value.r2);
      for (const entry of manifest.delta?.postings ?? []) if (entry.value) note(entry.value.r2);
      if (manifest.documents) state.work.push({ type: "page", r2: manifest.documents.r2 });
      if (manifest.postings) state.work.push({ type: "page", r2: manifest.postings.r2 });
    }
    return state;
  }
  private async gcVisit(prefix: string, r2: string, state: GcState): Promise<void> {
    if (!r2.startsWith(prefix)) throw new Error("Cross-vault posting reference");
    const object = await this.bucket.get(r2);
    if (!object) throw new Error("Missing shared posting page");
    state.buffered.push(r2);
    const node = await object.json<{ entries?: Array<{ value?: { r2?: string } }>; children?: TreeRef[] }>();
    if (node.children) {
      for (const child of [...node.children].reverse()) {
        if (!child.r2.startsWith(prefix)) throw new Error("Cross-vault posting reference");
        state.work.push({ type: "page", r2: child.r2 });
      }
      return;
    }
    for (const entry of node.entries ?? []) {
      const note = entry.value?.r2;
      if (!note) continue;
      if (!note.startsWith(prefix) || !note.includes("/notes/")) throw new Error("Cross-vault snippet reference");
      state.buffered.push(note);
    }
  }
  private async gcFlush(prefix: string, state: GcState): Promise<void> {
    const body = state.buffered.splice(0, 400);
    if (!body.length) return;
    await this.bucket.put(`${prefix}gc-live/${String(state.chunks).padStart(6, "0")}.json`, JSON.stringify(body));
    state.chunks++;
  }
  private async gcBloom(prefix: string, state: GcState): Promise<Bloom> {
    const key = `${prefix}gc-bloom.bin`;
    if (state.foldNext === 0) return Bloom.create();
    const object = await this.bucket.get(key);
    if (!object) return Bloom.create();
    return Bloom.from(new Uint8Array(await object.arrayBuffer()));
  }
  private async gcStable(ref: VaultRef, state: GcState): Promise<boolean> {
    const saved = await this.state(ref);
    if ((saved.etag ?? "") !== state.stateEtag) return false;
    for (const manifest of state.manifests) {
      const object = await this.bucket.get(manifest.key);
      if ((object?.etag ?? "") !== manifest.etag) return false;
    }
    return true;
  }
  private async clearGc(ref: VaultRef): Promise<void> {
    const prefix = this.prefix(ref);
    const keys = [`${prefix}gc.json`, `${prefix}gc-bloom.bin`];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: `${prefix}gc-live/`, ...(cursor ? { cursor } : {}) });
      keys.push(...page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    for (let offset = 0; offset < keys.length; offset += 100)
      await this.bucket.delete(keys.slice(offset, offset + 100));
  }
}

type GcWork = { type: "page"; r2: string } | { type: "list"; prefix: string; cursor?: string };
type GcState = {
  version: 1;
  phase: "mark" | "fold" | "sweep" | "cleanup";
  execute: boolean;
  graceMs: number;
  stateEtag: string;
  manifests: Array<{ key: string; etag: string }>;
  work: GcWork[];
  chunks: number;
  buffered: string[];
  foldNext: number;
  scanned: number;
  deleted: number;
  listCursor?: string;
};

const BLOOM_BITS = 28_755_000;
const BLOOM_HASHES = 20;

class Bloom {
  private constructor(private readonly bits: Uint8Array) {}
  static create(): Bloom {
    return new Bloom(new Uint8Array(Math.ceil(BLOOM_BITS / 8)));
  }
  static from(bits: Uint8Array): Bloom {
    const bloom = Bloom.create();
    bloom.bits.set(bits.subarray(0, bloom.bits.length));
    return bloom;
  }
  add(key: string): void {
    for (const bit of this.bitsOf(key)) {
      const byte = bit >> 3;
      this.bits[byte] = (this.bits[byte] ?? 0) | (1 << (bit & 7));
    }
  }
  has(key: string): boolean {
    return this.bitsOf(key).every((bit) => (this.bits[bit >> 3]! & (1 << (bit & 7))) !== 0);
  }
  bytes(): Uint8Array {
    return this.bits;
  }
  private bitsOf(key: string): number[] {
    const first = fnv(key, 0x811c9dc5);
    const second = fnv(key, 0x01000193) | 1;
    const bits: number[] = [];
    for (let hash = 0; hash < BLOOM_HASHES; hash++) bits.push(((first + Math.imul(hash, second)) >>> 0) % BLOOM_BITS);
    return bits;
  }
}

function fnv(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
