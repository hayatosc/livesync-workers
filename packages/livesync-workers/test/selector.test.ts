import { describe, expect, it } from "vitest";
import { matchesMetadata } from "../src/durable/selector.js";
import { isIndexableMarkdownPath } from "../src/durable/notes.js";
import type { RevRow } from "../src/durable/rows.js";
import { isExternalFilePath, isReservedPath } from "../src/types.js";

const row = { id: "a", rev: "1-a", deleted: 0 } as RevRow;

describe("metadata selectors", () => {
  it("treats a missing type as not equal to leaf without reading the body", () => {
    expect(
      matchesMetadata(row, { soft_deleted: 0, path: "a.md", size: 1, mtime: 1, type: null }, { type: { $ne: "leaf" } }),
    ).toBe(true);
    expect(
      matchesMetadata(
        row,
        { soft_deleted: 0, path: "a.md", size: 1, mtime: 1, type: "leaf" },
        { type: { $ne: "leaf" } },
      ),
    ).toBe(false);
  });
});

describe("vault paths", () => {
  it("sees the hidden-file alias of a reserved path and ignores external files", () => {
    expect(isReservedPath("i:.kuro/MEMORY.md", [".kuro"])).toBe(true);
    expect(isReservedPath("i:.private/secret.md", ["i:.private"])).toBe(true);
    expect(isReservedPath(".private/secret.md", ["i:.private"])).toBe(true);
    expect(isExternalFilePath("file:/tmp/a.md")).toBe(true);
    expect(isExternalFilePath("i:file:/tmp/a.md")).toBe(true);
    expect(isIndexableMarkdownPath("file:/tmp/a.md", { reservedPaths: [], excludedFolders: [], timeZone: "UTC" })).toBe(
      false,
    );
  });
});
