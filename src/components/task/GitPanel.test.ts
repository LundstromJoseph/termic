// @vitest-environment happy-dom
// GitPanel.tsx imports the prefs store, which touches `document` at load.

import { describe, it, expect } from "vitest";
import { flattenRows, orderedFiles, type FlatRow, type ViewMode } from "./GitPanel";
import type { GitFile } from "@/lib/types";

const file = (path: string): GitFile => ({ status: "M", path, fp: "" });

// Two test files (`*.test.ts`, `*.spec.tsx`) next to the files they test, and
// `tests/helper.ts`, which lives in a tests folder but is not a test file.
const FILES = [
  "README.md",
  "src/parser.ts",
  "src/parser.test.ts",
  "src/ui/view.tsx",
  "src/ui/view.spec.tsx",
  "tests/helper.ts",
].map(file);

const MODES: ViewMode[] = ["tree", "combined", "list"];

const shape = (rows: FlatRow[]) => rows.map(r => {
  switch (r.kind) {
    case "file": return `file:${r.label}@${r.depth}`;
    case "dir": return `dir:${r.dirPath}@${r.depth}`;
    case "dirhdr": return `hdr:${r.label}`;
    case "section": return `section:${r.count}`;
  }
});

const dirRows = (rows: FlatRow[], dirPath: string) =>
  rows.filter((r): r is FlatRow & { kind: "dir" } => r.kind === "dir" && r.dirPath === dirPath);

describe("flattenRows", () => {
  it.each<[ViewMode, string[]]>([
    ["tree", [
      "dir:src@0", "dir:src/ui@1", "file:view.spec.tsx@2", "file:view.tsx@2",
      "file:parser.test.ts@1", "file:parser.ts@1",
      "dir:tests@0", "file:helper.ts@1",
      "file:README.md@0",
    ]],
    ["combined", [
      "file:README.md@0",
      "hdr:src", "file:parser.test.ts@1", "file:parser.ts@1",
      "hdr:src/ui", "file:view.spec.tsx@1", "file:view.tsx@1",
      "hdr:tests", "file:helper.ts@1",
    ]],
    ["list", [
      "file:README.md@0", "file:src/parser.test.ts@0", "file:src/parser.ts@0",
      "file:src/ui/view.spec.tsx@0", "file:src/ui/view.tsx@0", "file:tests/helper.ts@0",
    ]],
  ])("with testsLast off, %s mode keeps test files in place among the rest", (mode, expected) => {
    // Act
    const rows = flattenRows(FILES, mode, new Set(), "p", false);

    // Assert
    expect(shape(rows)).toEqual(expected);
  });

  it.each<[ViewMode, string[]]>([
    ["tree", [
      "dir:src@0", "dir:src/ui@1", "file:view.tsx@2", "file:parser.ts@1",
      "dir:tests@0", "file:helper.ts@1",
      "file:README.md@0",
      "section:2",
      "dir:src@0", "dir:src/ui@1", "file:view.spec.tsx@2", "file:parser.test.ts@1",
    ]],
    ["combined", [
      "file:README.md@0",
      "hdr:src", "file:parser.ts@1",
      "hdr:src/ui", "file:view.tsx@1",
      "hdr:tests", "file:helper.ts@1",
      "section:2",
      "hdr:src", "file:parser.test.ts@1",
      "hdr:src/ui", "file:view.spec.tsx@1",
    ]],
    ["list", [
      "file:README.md@0", "file:src/parser.ts@0", "file:src/ui/view.tsx@0", "file:tests/helper.ts@0",
      "section:2",
      "file:src/parser.test.ts@0", "file:src/ui/view.spec.tsx@0",
    ]],
  ])("with testsLast on, %s mode groups test files on their own under a Tests section row at the end", (mode, expected) => {
    // Act
    const rows = flattenRows(FILES, mode, new Set(), "p", true);

    // Assert
    expect(shape(rows)).toEqual(expected);
  });

  it.each(MODES)("with testsLast on and no test files, %s mode returns the same rows as testsLast off, with no section row", mode => {
    // Arrange
    const files = FILES.filter(f => !/\.(test|spec)\./.test(f.path));

    // Act
    const on = flattenRows(files, mode, new Set(), "p", true);
    const off = flattenRows(files, mode, new Set(), "p", false);

    // Assert
    expect(on).toEqual(off);
  });

  it("with testsLast on and only test files, the Tests section row comes first", () => {
    // Arrange
    const files = [file("src/a.test.ts"), file("src/b.spec.tsx")];

    // Act
    const rows = flattenRows(files, "list", new Set(), "p", true);

    // Assert
    expect(shape(rows)).toEqual(["section:2", "file:src/a.test.ts@0", "file:src/b.spec.tsx@0"]);
  });

  it("in tree mode, a folder present in both sections gets its own key, collapseKey and leaves in each", () => {
    // Act
    const [main, tests] = dirRows(flattenRows(FILES, "tree", new Set(), "p", true), "src");

    // Assert
    expect(main.collapseKey).toBe("p\0src");
    expect(tests.collapseKey).toBe("p\0tests\0src");
    expect(main.key).not.toBe(tests.key);
    expect([...main.leaves].sort()).toEqual(["src/parser.ts", "src/ui/view.tsx"]);
    expect([...tests.leaves].sort()).toEqual(["src/parser.test.ts", "src/ui/view.spec.tsx"]);
  });

  it("collapsing the Tests section's folder hides only that section's children", () => {
    // Act
    const rows = flattenRows(FILES, "tree", new Set(["p\0tests\0src"]), "p", true);

    // Assert
    expect(dirRows(rows, "src").map(r => r.isCollapsed)).toEqual([false, true]);
    const paths = rows.flatMap(r => (r.kind === "file" ? [r.file.path] : []));
    expect(paths).toContain("src/parser.ts");
    expect(paths).not.toContain("src/parser.test.ts");
    expect(paths).not.toContain("src/ui/view.spec.tsx");
  });

  it("collapsing the main section's folder hides only that section's children", () => {
    // Act
    const rows = flattenRows(FILES, "tree", new Set(["p\0src"]), "p", true);

    // Assert
    expect(dirRows(rows, "src").map(r => r.isCollapsed)).toEqual([true, false]);
    const paths = rows.flatMap(r => (r.kind === "file" ? [r.file.path] : []));
    expect(paths).not.toContain("src/parser.ts");
    expect(paths).toContain("src/parser.test.ts");
  });

  it.each(MODES.flatMap(m => [[m, false], [m, true]] as const))(
    "in %s mode with testsLast %s, every row key is unique",
    (mode, testsLast) => {
      // Act
      const keys = flattenRows(FILES, mode, new Set(), "p", testsLast).map(r => r.key);

      // Assert
      expect(new Set(keys).size).toBe(keys.length);
    },
  );
});

describe("orderedFiles", () => {
  it.each(MODES.flatMap(m => [[m, false], [m, true]] as const))(
    "in %s mode with testsLast %s, returns files in the order flattenRows renders them",
    (mode, testsLast) => {
      // Arrange
      const rendered = flattenRows(FILES, mode, new Set(), "p", testsLast)
        .flatMap(r => (r.kind === "file" ? [r.file.path] : []));

      // Act
      const ordered = orderedFiles(FILES, mode, testsLast).map(f => f.path);

      // Assert
      expect(ordered).toEqual(rendered);
    },
  );
});
