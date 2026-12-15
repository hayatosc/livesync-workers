import { env } from "cloudflare:test";
import { it, expect } from "vitest";
import { PostingTree, type TreeRef } from "../../packages/livesync-workers/src/search/posting-tree.js";
import { SegmenterFullTextIndex } from "../../packages/livesync-workers/src/search/segmenter-index.js";
import { isIndexContinue } from "../../packages/livesync-workers/src/search/shared-segmenter.js";
import { indexNote, searchWordIndex } from "../../packages/livesync-workers/src/search/segmenter-analysis.js";
import type { FullTextNote } from "../../packages/livesync-workers/src/types.js";
import type { TestEnv } from "./entry.js";
const bucket = (env as unknown as TestEnv).SEARCH;
it("replaces an interrupted old-layout build while keeping the active index readable", async () => {
  const ref = { tenantId: "posting-layout-upgrade", databaseName: "vault" };
  const index = new SegmenterFullTextIndex(bucket);
  await index.beginRebuild(ref);
  let writer = await index.openWriter(ref);
  await writer.upsert({ path: "active.md", content: "東京 API", contentHash: "active", mtime: null });
  await writer.close();
  await index.completeRebuild(ref);
  const key = "search/ja-segmenter-nfkc-v1/posting-layout-upgrade/vault/state.json";
  const saved = await (await bucket.get(key))!.json<{ active: string }>();
  await bucket.put(
    key,
    JSON.stringify({ ...saved, building: "interrupted", buildingFormat: 2, buildingVersion: "shared-postings-64-v1" }),
  );
  expect(await index.beginRebuild(ref)).toBe(true);
  expect(await index.beginRebuild(ref)).toBe(false);
  const state = await (await bucket.get(key))!.json<{ active: string; building: string; buildingVersion: string }>();
  expect(state.active).toBe(saved.active);
  expect(state.building).not.toBe("interrupted");
  expect(state.buildingVersion).toBe(index.indexVersion);
  expect((await index.search(ref, "東京", 5)).hits.map((hit) => hit.path)).toEqual(["active.md"]);
  writer = await index.openWriter(ref);
  await writer.upsert({ path: "active.md", content: "東京 API", contentHash: "active", mtime: null });
  await writer.close();
  await index.completeRebuild(ref);
  expect((await index.search(ref, "東京", 5)).hits.map((hit) => hit.path)).toEqual(["active.md"]);
});
it("updates independent posting branches concurrently with a shared I/O bound and settles failures", async () => {
  const prefix = "tree-test/concurrency/";
  const seed = new PostingTree<number>(bucket, prefix);
  const root = await seed.apply(
    null,
    new Map(Array.from({ length: 2048 }, (_, i) => [`k${String(i).padStart(4, "0")}`, i])),
  );
  let active = 0,
    peak = 0,
    fail = false,
    puts = 0;
  const proxy = new Proxy(bucket, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== "get" && key !== "put") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        active++;
        peak = Math.max(peak, active);
        try {
          if (key === "put" && fail && puts++ === 0) throw new Error("Injected posting upload failure");
          await new Promise((resolve) => setTimeout(resolve, 5));
          return await value.apply(target, args);
        } finally {
          active--;
        }
      };
    },
  });
  const changes = new Map<string, number | null>(
    Array.from({ length: 8 }, (_, i) => [`k${String(i * 256).padStart(4, "0")}`, -i - 1]),
  );
  const next = await new PostingTree<number>(proxy, prefix).apply(root, changes);
  expect(peak).toBe(4);
  expect(active).toBe(0);
  for (const [key, value] of changes) {
    expect(await seed.get(next, key)).toBe(value);
    expect(await seed.get(root, key)).toBe(Number(key.slice(1)));
  }
  fail = true;
  puts = 0;
  await expect(new PostingTree<number>(proxy, prefix).apply(root, changes)).rejects.toThrow(
    "Injected posting upload failure",
  );
  expect(active).toBe(0);
  expect(await seed.get(root, "k0000")).toBe(0);
});
it("keeps immutable ordered roots correct through splits, overwrites and deletions", async () => {
  const tree = new PostingTree<number>(bucket, "tree-test/one/");
  let root: TreeRef | null = null;
  const expected = new Map<string, number>();
  for (let step = 0; step < 6; step++) {
    const changes = new Map<string, number | null>();
    for (let i = 0; i < 140; i++) {
      const key = `k${String((i * 137 + step * 31) % 501).padStart(4, "0")}`;
      const value = step > 1 && i % 3 === 0 ? null : step * 1000 + i;
      changes.set(key, value);
      if (value === null) expected.delete(key);
      else expected.set(key, value);
    }
    const old = root;
    const before = [];
    for await (const entry of tree.range(old)) before.push(entry);
    root = await tree.apply(root, changes);
    const actual = [];
    for await (const entry of tree.range(root)) actual.push(entry);
    expect(actual).toEqual(
      [...expected]
        .map(([key, value]) => ({ key, value }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    );
    const unchanged = [];
    for await (const entry of tree.range(old)) unchanged.push(entry);
    expect(unchanged).toEqual(before);
    for (const key of ["k0000", "k0100", "k0500"]) expect(await tree.get(root, key)).toBe(expected.get(key) ?? null);
  }
  await expect(tree.get({ r2: "other-vault/page", first: "a", last: "z" }, "b")).rejects.toThrow("Cross-vault");
});
it("preserves legacy BM25, AND, phrase positions, field weights and original highlights", async () => {
  const notes: FullTextNote[] = Array.from({ length: 40 }, (_, i) => ({
    path: `${i % 2 ? "Other" : "Projects"}/API_${i}.md`,
    content: `# 東京 API\n${i % 3 ? "東京 API" : "東京 useful API"} 日本語 ＡＰＩ foo_bar Café\u0301 😀 ${i % 7 ? "common" : "needle"}`,
    contentHash: `h${i}`,
    mtime: null,
  }));
  const index = new SegmenterFullTextIndex(bucket);
  const ref = { tenantId: "equivalent-postings", vaultId: "one", databaseName: "vault" };
  await index.beginRebuild(ref);
  const writer = await index.openWriter(ref);
  for (const note of notes) await writer.upsert(note);
  await writer.close();
  await index.completeRebuild(ref);
  for (const query of ["東京 API", '"東京 API"', "foo_bar", '"API API"', "ＣＡＦÉ", "missing", "needle common"]) {
    async function* legacy() {
      for (const note of notes) yield indexNote(note);
    }
    const expected = await searchWordIndex(legacy(), query, 40);
    const actual = await index.search(ref, query, 40);
    expect(actual.docCount).toBe(expected.docCount);
    expect(actual.hits.map((hit) => hit.path)).toEqual(expected.hits.map((hit) => hit.path));
    for (let i = 0; i < actual.hits.length; i++) {
      expect(actual.hits[i]!.score).toBeCloseTo(expected.hits[i]!.score, 10);
      expect(actual.hits[i]!.matchCount).toBe(expected.hits[i]!.matchCount);
      expect(actual.hits[i]!.snippets).toEqual(expected.hits[i]!.snippets);
    }
  }
  const filtered = await index.searchWithOptions(ref, "API", 5, {
    acceptPath: (path) => path.startsWith("Projects/"),
    validate: async (candidates) => candidates.map((candidate) => candidate.path !== "Projects/API_0.md"),
  });
  expect(filtered.hits).toHaveLength(5);
  expect(filtered.hits.every((hit) => hit.path.startsWith("Projects/") && hit.path !== "Projects/API_0.md")).toBe(true);
  expect((await index.search({ ...ref, tenantId: "other" }, "API", 5)).hits).toHaveLength(0);
});
async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

it("applies a large posting backlog in bounded pages and does not rewrite unchanged leaves", async () => {
  const tree = new PostingTree<number>(bucket, `tree-test/budget-${crypto.randomUUID()}/`);
  const total = 4096;
  const changes = new Map<string, number | null>(
    Array.from({ length: total }, (_, index) => [`k${String(index).padStart(5, "0")}`, index]),
  );
  let root: TreeRef | null = null;
  let wrote = 0;
  for (let step = 0; step < 64 && changes.size; step++) {
    const pending = new Map(changes);
    const result = await tree.applyBounded(root, pending, { maxPages: 4, maxOps: 40 });
    expect(result.wrote).toBeLessThanOrEqual(8);
    expect(result.pending.length).toBeLessThan(changes.size);
    wrote += result.wrote;
    root = result.root;
    changes.clear();
    for (const entry of result.pending) changes.set(entry.key, entry.value);
  }
  expect(changes.size).toBe(0);
  expect(wrote).toBeGreaterThan(0);
  expect(wrote).toBeLessThan(80);
  const again = await tree.applyBounded(
    root,
    new Map(Array.from({ length: total }, (_, index) => [`k${String(index).padStart(5, "0")}`, index])),
    { maxPages: 8, maxOps: 80 },
  );
  expect(again.wrote).toBe(0);
  expect(again.pending).toEqual([]);
  expect(await tree.get(again.root, "k00000")).toBe(0);
  expect(await tree.get(again.root, "k04095")).toBe(4095);
  const one = await tree.applyBounded(again.root, new Map([["k00010", 999]]), { maxPages: 4, maxOps: 40 });
  expect(one.wrote).toBeGreaterThan(0);
  expect(one.wrote).toBeLessThanOrEqual(4);
  expect(await tree.get(one.root, "k00010")).toBe(999);
  expect(await tree.get(again.root, "k00010")).toBe(10);
});

it("retries a partial posting upload onto the same keys", async () => {
  const prefix = `tree-test/retry-${crypto.randomUUID()}/`;
  let failAt = 3;
  let puts = 0;
  const proxy = new Proxy(bucket, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (key !== "put")
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      return async (...args: unknown[]) => {
        puts++;
        if (puts === failAt) throw new Error("Injected posting upload failure");
        return (value as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const changes = new Map<string, number | null>(
    Array.from({ length: 1024 }, (_, index) => [`k${String(index).padStart(4, "0")}`, index]),
  );
  await expect(
    new PostingTree<number>(proxy, prefix).applyBounded(null, changes, { maxPages: 8, maxOps: 40 }),
  ).rejects.toThrow("Injected posting upload failure");
  const before = (await listKeys(prefix)).length;
  expect(before).toBeGreaterThan(0);
  failAt = Number.POSITIVE_INFINITY;
  const done = await new PostingTree<number>(proxy, prefix).applyBounded(null, changes, { maxPages: 8, maxOps: 40 });
  const after = await listKeys(prefix);
  // 1024 entries are 4 leaves plus one branch. A retry must reuse keys already written.
  expect(new Set(after).size).toBe(after.length);
  expect(after.length).toBeLessThanOrEqual(6);
  expect(after.length).toBeLessThan(before + done.wrote);
  expect(await new PostingTree<number>(bucket, prefix).get(done.root, "k0001")).toBe(1);
});

it("checkpoints a term-heavy note under a subrequest cap and does not rewrite it", async () => {
  const tenantId = `term-heavy-${crypto.randomUUID()}`;
  const storedPrefix = `search/ja-segmenter-nfkc-v1/${encodeURIComponent(tenantId)}/vault/`;
  let invocationPuts = 0;
  const pagePuts = new Map<string, number>();
  const proxy = new Proxy(bucket, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (key !== "put")
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      return async (name: string, ...args: unknown[]) => {
        invocationPuts++;
        if (invocationPuts > 20) throw new Error("Too many API requests by single Worker invocation");
        if (String(name).includes("/pages/")) pagePuts.set(String(name), (pagePuts.get(String(name)) ?? 0) + 1);
        return (value as (...args: unknown[]) => unknown).apply(target, [name, ...args]);
      };
    },
  });
  const index = new SegmenterFullTextIndex(proxy, { maxPages: 2, maxOps: 30 });
  const ref = { tenantId, databaseName: "vault" };
  const note = {
    path: "big.md",
    content: Array.from({ length: 1200 }, (_, index) => `term${String(index).padStart(4, "0")}`).join(" "),
    contentHash: "heavy",
    mtime: null,
  };
  await index.beginRebuild(ref);
  let resumed = 0;
  let done = false;
  for (let attempt = 0; attempt < 40 && !done; attempt++) {
    invocationPuts = 0;
    const writer = await index.openWriter(ref);
    try {
      await writer.upsert(note);
      await writer.close();
      done = true;
    } catch (error) {
      if (!isIndexContinue(error)) throw error;
      resumed++;
    }
  }
  expect(done).toBe(true);
  expect(resumed).toBeGreaterThan(0);
  expect([...pagePuts.values()].every((count) => count === 1)).toBe(true);
  await index.completeRebuild(ref);
  expect((await index.search(ref, "term0007", 5)).hits.map((hit) => hit.path)).toEqual(["big.md"]);
  const before = await listKeys(storedPrefix);
  invocationPuts = 0;
  const writer = await index.openWriter(ref);
  await writer.upsert(note);
  await writer.close();
  const after = await listKeys(storedPrefix);
  expect(after.filter((key) => key.includes("/pages/")).sort()).toEqual(
    before.filter((key) => key.includes("/pages/")).sort(),
  );
}, 30_000);

it("reads only matching shared pages for rare/missing terms as corpus grows", async () => {
  for (const size of [64, 256]) {
    let gets = 0,
      lists = 0;
    const proxy = new Proxy(bucket, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "get") gets++;
          if (key === "list") lists++;
          return value.apply(target, args);
        };
      },
    });
    const index = new SegmenterFullTextIndex(proxy);
    const ref = { tenantId: `lookup-${size}`, databaseName: "vault" };
    await index.beginRebuild(ref);
    const writer = await index.openWriter(ref);
    for (let i = 0; i < size; i++)
      await writer.upsert({
        path: `n${String(i).padStart(4, "0")}.md`,
        content: `東京 API ${i === 0 ? "rare_needle" : "common"}`,
        contentHash: `h${i}`,
        mtime: null,
      });
    await writer.close();
    await index.completeRebuild(ref);
    gets = 0;
    lists = 0;
    expect((await index.search(ref, "rare_needle", 10)).hits.map((hit) => hit.path)).toEqual(["n0000.md"]);
    expect(gets).toBeLessThanOrEqual(12);
    expect(lists).toBe(0);
    gets = 0;
    expect((await index.search(ref, "zz_unmatched", 10)).hits).toHaveLength(0);
    expect(gets).toBeLessThanOrEqual(8);
  }
}, 15_000);
it("publishes staged writes atomically and fences concurrent writers without losing the winner", async () => {
  const index = new SegmenterFullTextIndex(bucket);
  const ref = { tenantId: "posting-cas", databaseName: "vault" };
  await index.beginRebuild(ref);
  let writer = await index.openWriter(ref);
  await writer.upsert({ path: "seed.md", content: "東京", contentHash: "seed", mtime: null });
  await writer.close();
  await index.completeRebuild(ref);
  const a = await index.openWriter(ref),
    b = await index.openWriter(ref);
  await a.upsert({ path: "a.md", content: "東京 A", contentHash: "A", mtime: null });
  await b.upsert({ path: "b.md", content: "東京 B", contentHash: "B", mtime: null });
  expect((await index.search(ref, "東京", 10)).hits).toHaveLength(1);
  await a.close();
  await expect(b.close()).rejects.toThrow("Concurrent shared-index");
  expect((await index.search(ref, "東京", 10)).hits.map((hit) => hit.path).sort()).toEqual(["a.md", "seed.md"]);
  writer = await index.openWriter(ref);
  await writer.upsert({ path: "b.md", content: "東京 B", contentHash: "B", mtime: null });
  await writer.close();
  expect((await index.search(ref, "東京", 10)).hits).toHaveLength(3);
  writer = await index.openWriter(ref);
  await writer.delete("a.md");
  await writer.close();
  expect((await index.search(ref, "東京", 10)).hits.map((hit) => hit.path).sort()).toEqual(["b.md", "seed.md"]);
  const garbage = await index.collectGarbage(ref, { execute: true, graceMs: -1 });
  expect(garbage.length).toBeGreaterThan(0);
  expect((await index.search(ref, "東京", 10)).hits).toHaveLength(2);
});
it("serves the legacy active index while new shared pages rebuild and retains it on failed publication", async () => {
  const ref = { tenantId: "legacy-to-shared", databaseName: "vault" };
  const prefix = "search/ja-segmenter-nfkc-v1/legacy-to-shared/vault/";
  await bucket.put(`${prefix}state.json`, JSON.stringify({ active: "legacy", building: null }));
  await bucket.put(
    `${prefix}legacy/old.md.json`,
    JSON.stringify(indexNote({ path: "old.md", content: "legacy 東京", contentHash: "old", mtime: null })),
  );
  let fail = true;
  const proxy = new Proxy(bucket, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== "put") return typeof value === "function" ? value.bind(target) : value;
      return async (name: string, ...args: unknown[]) => {
        if (fail && name.endsWith("manifest.json")) throw new Error("Injected root failure");
        return value.apply(target, [name, ...args]);
      };
    },
  });
  const index = new SegmenterFullTextIndex(proxy);
  await index.beginRebuild(ref);
  const writer = await index.openWriter(ref);
  await writer.upsert({ path: "new.md", content: "new 東京", contentHash: "new", mtime: null });
  await expect(writer.close()).rejects.toThrow("Injected root failure");
  expect((await index.search(ref, "legacy", 10)).hits).toHaveLength(1);
  fail = false;
  const retry = await index.openWriter(ref);
  await retry.upsert({ path: "new.md", content: "new 東京", contentHash: "new", mtime: null });
  await retry.close();
  expect((await index.search(ref, "legacy", 10)).hits).toHaveLength(1);
  await index.completeRebuild(ref);
  expect((await index.search(ref, "legacy", 10)).hits).toHaveLength(0);
  expect((await index.search(ref, "new", 10)).hits).toHaveLength(1);
});
