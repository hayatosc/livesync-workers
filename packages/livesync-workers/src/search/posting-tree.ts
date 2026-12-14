/** Immutable copy-on-write ordered pages. Only a manifest CAS makes a new root visible. */
import { mapBatches, limitConcurrency } from "../storage/concurrency.js";
export type TreeRef = { r2: string; first: string; last: string };
export type Entry<T> = { key: string; value: T };
type Node<T> = { entries: Entry<T>[] } | { children: TreeRef[] };
// Keep ordinary postings in fewer pages without exceeding the byte/memory bound.
export const POSTING_PAGE_ROWS = 256;
const PAGE_BYTES = 512 * 1024;
const FANOUT = 32;
const encoder = new TextEncoder();
const compareKeys = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Content-addressed key. A retry of the same page overwrites one object instead of allocating another. */
export async function immutableKey(prefix: string, body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return `${prefix}${hex}.json`;
}

/** PUT only when the key is absent. A lost race or a retry of the same bytes is success. */
export async function putIfAbsent(bucket: R2Bucket, key: string, body: string): Promise<void> {
  try {
    await bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } });
  } catch (error) {
    const status =
      (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
    if (status === 412 || /precondition|already exists|etag/i.test(String(error))) return;
    throw error;
  }
}

export type TreeApplyLimits = { maxPages: number; maxOps: number };
export type BoundedTreeResult<T> = {
  root: TreeRef | null;
  pending: Array<Entry<T | null>>;
  /** New page bodies written (identical pages are not counted). */
  wrote: number;
  /** Page reads that missed the small cache. */
  read: number;
};

type Budget = TreeApplyLimits & { pages: number; ops: number; wrote: number; read: number };

/** One shared-index pass must stay under the Worker subrequest cap (~1,000). */
export const DEFAULT_TREE_LIMITS: TreeApplyLimits = { maxPages: 64, maxOps: 480 };

export class PostingTree<T> {
  private cache = new Map<string, Node<T>>();
  private written = new Set<string>();
  private io = limitConcurrency(4);
  constructor(
    private readonly bucket: R2Bucket,
    readonly prefix: string,
  ) {}
  private async load(ref: TreeRef, budget?: Budget): Promise<Node<T>> {
    if (!ref.r2.startsWith(this.prefix)) throw new Error("Cross-vault posting reference");
    const cached = this.cache.get(ref.r2);
    if (cached) return cached;
    if (budget) {
      budget.ops++;
      budget.read++;
    }
    const { node, size } = await this.io(async () => {
      const object = await this.bucket.get(ref.r2);
      if (!object) throw new Error("Missing shared posting page");
      return { node: await object.json<Node<T>>(), size: object.size };
    });
    // Oversized single-note postings are streamed, not retained across passes.
    if (size <= PAGE_BYTES) {
      if (this.cache.size >= 16) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(ref.r2, node);
    }
    return node;
  }
  private async save(node: Node<T>, budget?: Budget): Promise<TreeRef> {
    const body = JSON.stringify(node);
    const r2 = await immutableKey(this.prefix, body);
    const first = "entries" in node ? node.entries[0]!.key : node.children[0]!.first;
    const last = "entries" in node ? node.entries.at(-1)!.key : node.children.at(-1)!.last;
    if (this.written.has(r2)) return { r2, first, last };
    if (budget) {
      budget.ops++;
      budget.pages++;
      budget.wrote++;
    }
    await this.io(() => putIfAbsent(this.bucket, r2, body));
    this.written.add(r2);
    if ("entries" in node || "children" in node) {
      if (this.cache.size >= 16) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(r2, node);
    }
    return { r2, first, last };
  }
  async get(root: TreeRef | null, key: string): Promise<T | null> {
    if (!root || key < root.first || key > root.last) return null;
    const node = await this.load(root);
    if ("entries" in node) return node.entries.find((entry) => entry.key === key)?.value ?? null;
    const child = node.children.find((ref) => key >= ref.first && key <= ref.last);
    return child ? this.get(child, key) : null;
  }
  async *range(root: TreeRef | null, start = "", end?: string): AsyncGenerator<Entry<T>> {
    if (!root || root.last < start || (end !== undefined && root.first >= end)) return;
    const node = await this.load(root);
    if ("entries" in node) {
      for (const entry of node.entries) if (entry.key >= start && (end === undefined || entry.key < end)) yield entry;
    } else for (const child of node.children) yield* this.range(child, start, end);
  }
  async references(root: TreeRef | null, protect: (value: T) => Promise<void>, live: Set<string>): Promise<void> {
    if (!root || live.has(root.r2)) return;
    live.add(root.r2);
    const node = await this.load(root);
    if ("entries" in node) for (const entry of node.entries) await protect(entry.value);
    else for (const child of node.children) await this.references(child, protect, live);
  }
  private pack(entries: Entry<T>[]): Entry<T>[][] {
    const pages: Entry<T>[][] = [];
    let page: Entry<T>[] = [];
    let bytes = 0;
    for (const entry of entries) {
      const size = encoder.encode(JSON.stringify(entry)).byteLength;
      if (page.length && (page.length >= POSTING_PAGE_ROWS || bytes + size > PAGE_BYTES)) {
        pages.push(page);
        page = [];
        bytes = 0;
      }
      page.push(entry);
      bytes += size;
    }
    if (page.length) pages.push(page);
    return pages;
  }
  private merge(existing: Entry<T>[], changes: Entry<T | null>[]): Entry<T>[] {
    const entries = new Map(existing.map((entry) => [entry.key, entry.value]));
    for (const change of changes) {
      if (change.value === null) entries.delete(change.key);
      else entries.set(change.key, change.value);
    }
    return [...entries].map(([key, value]) => ({ key, value })).sort((a, b) => compareKeys(a.key, b.key));
  }
  private sameEntries(left: Entry<T>[], right: Entry<T>[]): boolean {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (left[i]!.key !== right[i]!.key || JSON.stringify(left[i]!.value) !== JSON.stringify(right[i]!.value))
        return false;
    }
    return true;
  }
  private sameRefs(left: TreeRef[], right: TreeRef[]): boolean {
    return (
      left.length === right.length &&
      left.every(
        (ref, index) =>
          ref.r2 === right[index]!.r2 && ref.first === right[index]!.first && ref.last === right[index]!.last,
      )
    );
  }
  /** How many leading changes fit, forcing one change so a full leaf can split instead of stalling. */
  private prefixThatFits(existing: Entry<T>[], changes: Entry<T | null>[], maxPages: number): number {
    if (!changes.length || maxPages < 1) return 0;
    let lo = 0;
    let hi = changes.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (this.pack(this.merge(existing, changes.slice(0, mid))).length <= maxPages) lo = mid;
      else hi = mid - 1;
    }
    return lo === 0 ? 1 : lo;
  }
  private async savePages(nodes: Node<T>[], budget?: Budget): Promise<TreeRef[]> {
    const refs: TreeRef[] = [];
    // Every started immutable upload settles before an error returns to the publisher.
    for (let offset = 0; offset < nodes.length; offset += 4) {
      const settled = await Promise.allSettled(nodes.slice(offset, offset + 4).map((node) => this.save(node, budget)));
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
        refs.push(result.value);
      }
    }
    return refs;
  }
  private async leaves(entries: Entry<T>[], budget?: Budget): Promise<TreeRef[]> {
    if (!entries.length) return [];
    return this.savePages(
      this.pack(entries).map((page) => ({ entries: page })),
      budget,
    );
  }
  private async branches(children: TreeRef[], budget?: Budget): Promise<TreeRef[]> {
    if (!children.length) return [];
    const nodes: Node<T>[] = [];
    for (let offset = 0; offset < children.length; offset += FANOUT)
      nodes.push({ children: children.slice(offset, offset + FANOUT) });
    return this.savePages(nodes, budget);
  }
  private group(children: TreeRef[], changes: Entry<T | null>[]): Entry<T | null>[][] {
    const groups = children.map(() => [] as Entry<T | null>[]);
    for (const change of changes) {
      let index = 0;
      while (index + 1 < children.length && children[index + 1]!.first <= change.key) index++;
      groups[index]!.push(change);
    }
    return groups;
  }
  private async update(root: TreeRef | null, changes: Entry<T | null>[]): Promise<TreeRef[]> {
    if (!changes.length) return root ? [root] : [];
    const node = root ? await this.load(root) : { entries: [] };
    if ("entries" in node) {
      const merged = this.merge(node.entries, changes);
      // Identical bytes stay on the existing key. A retry must not allocate a new object.
      if (root && this.sameEntries(node.entries, merged)) return [root];
      return this.leaves(merged);
    }
    const groups = this.group(node.children, changes);
    const children = await mapBatches(
      node.children.map((child, index) => ({ child, changes: groups[index]! })),
      4,
      ({ child, changes: childChanges }) => this.update(child, childChanges),
    );
    const flat = children.flat();
    if (root && this.sameRefs(node.children, flat)) return [root];
    return this.branches(flat);
  }
  private async updateBounded(
    root: TreeRef | null,
    changes: Entry<T | null>[],
    budget: Budget,
  ): Promise<{ refs: TreeRef[]; pending: Entry<T | null>[] }> {
    if (!changes.length) return { refs: root ? [root] : [], pending: [] };
    if (budget.pages >= budget.maxPages || budget.ops >= budget.maxOps)
      return { refs: root ? [root] : [], pending: changes };
    if (!root) return this.writeLeaf(null, [], changes, budget);
    const node = await this.load(root, budget);
    if ("entries" in node) return this.writeLeaf(root, node.entries, changes, budget);
    const groups = this.group(node.children, changes);
    const next: TreeRef[] = [];
    const pending: Entry<T | null>[] = [];
    let stopped = false;
    for (let index = 0; index < node.children.length; index++) {
      const child = node.children[index]!;
      const childChanges = groups[index]!;
      if (stopped) {
        next.push(child);
        pending.push(...childChanges);
        continue;
      }
      if ((budget.pages >= budget.maxPages || budget.ops >= budget.maxOps) && childChanges.length) {
        stopped = true;
        next.push(child);
        pending.push(...childChanges);
        continue;
      }
      const result = await this.updateBounded(child, childChanges, budget);
      next.push(...result.refs);
      if (result.pending.length) {
        stopped = true;
        pending.push(...result.pending);
      }
    }
    if (root && this.sameRefs(node.children, next)) return { refs: [root], pending };
    return { refs: await this.branches(next, budget), pending };
  }
  private async writeLeaf(
    root: TreeRef | null,
    existing: Entry<T>[],
    changes: Entry<T | null>[],
    budget: Budget,
  ): Promise<{ refs: TreeRef[]; pending: Entry<T | null>[] }> {
    const room = Math.min(budget.maxPages - budget.pages, budget.maxOps - budget.ops);
    const applied = this.prefixThatFits(existing, changes, room);
    if (applied === 0) return { refs: root ? [root] : [], pending: changes };
    const merged = this.merge(existing, changes.slice(0, applied));
    const pending = changes.slice(applied);
    if (root && this.sameEntries(existing, merged)) return { refs: [root], pending };
    const pages = this.pack(merged);
    const refs: TreeRef[] = [];
    // Growing a leaf appends a page. The unchanged prefix is the page we already stored.
    let start = 0;
    const first = pages[0];
    if (root && first && this.sameEntries(existing, first)) {
      refs.push({ r2: root.r2, first: first[0]!.key, last: first.at(-1)!.key });
      start = 1;
    }
    if (start < pages.length) {
      refs.push(
        ...(await this.savePages(
          pages.slice(start).map((entries) => ({ entries })),
          budget,
        )),
      );
    }
    return { refs, pending };
  }
  private async collapse(refs: TreeRef[], budget?: Budget): Promise<TreeRef | null> {
    let current = refs;
    while (current.length > 1) current = await this.branches(current, budget);
    return current[0] ?? null;
  }
  async apply(root: TreeRef | null, changes: Map<string, T | null>): Promise<TreeRef | null> {
    const refs = await this.update(
      root,
      [...changes].map(([key, value]) => ({ key, value })).sort((a, b) => compareKeys(a.key, b.key)),
    );
    return this.collapse(refs);
  }
  /**
   * Apply a key prefix that fits in `limits`, leaving the rest pending.
   * The returned root is a complete tree: applied changes are in it, pending changes are not.
   */
  async applyBounded(
    root: TreeRef | null,
    changes: Map<string, T | null>,
    limits: TreeApplyLimits = DEFAULT_TREE_LIMITS,
  ): Promise<BoundedTreeResult<T>> {
    const budget: Budget = { ...limits, pages: 0, ops: 0, wrote: 0, read: 0 };
    const sorted = [...changes].map(([key, value]) => ({ key, value })).sort((a, b) => compareKeys(a.key, b.key));
    if (!sorted.length) return { root, pending: [], wrote: 0, read: 0 };
    const result = await this.updateBounded(root, sorted, budget);
    return {
      root: await this.collapse(result.refs, budget),
      pending: result.pending,
      wrote: budget.wrote,
      read: budget.read,
    };
  }
}
