import { describe, it, expect } from "vitest";
import { fileIconUrl, isTestFile } from "./iconResolver";

describe("isTestFile", () => {
  it.each([
    "src/a.test.ts",
    "a.spec.tsx",
    "x.test.mjs",
    "y.cy.ts",
    "z.e2e-spec.ts",
    "t.test-d.ts",
    "__snapshots__/a.test.ts.snap",
    "m.spec.lua",
    "m.test.luau",
    "A.TEST.TS",
  ])("is true for %s, whose icon is a catppuccin *-test icon", path => {
    expect(isTestFile(path)).toBe(true);
  });

  it.each([
    "e2e/specs/present.e2e.ts",
    "foo_test.go",
    "test_foo.py",
    "tests/helper.ts",
    "vitest.config.ts",
    "src/test/setup.ts",
    "latest.ts",
    "README.md",
    "docs/v1.test.ts/notes.md",
  ])("is false for %s, whose icon is not a *-test icon", path => {
    expect(isTestFile(path)).toBe(false);
  });
});

describe("fileIconUrl", () => {
  it("gives every test-file suffix of one language the same icon, distinct from the plain source icon", () => {
    // Act
    const test = fileIconUrl("a.test.ts");
    const spec = fileIconUrl("b.spec.ts");
    const plain = fileIconUrl("a.ts");

    // Assert
    expect(test).toBe(spec);
    expect(test).not.toBe(plain);
  });

  it("falls back to the default file icon for an unknown extension", () => {
    expect(fileIconUrl("a.zzunknown")).toBe(fileIconUrl("noext"));
  });
});
