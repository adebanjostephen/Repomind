import { describe, expect, it } from "vitest";
import { buildRepositoryMap } from "@/lib/repo-map";

describe("buildRepositoryMap", () => {
  it("lists top-level directories and important files once", () => {
    const map = buildRepositoryMap([
      "README.md",
      "package.json",
      "src/a.ts",
      "src/deep/b.ts",
      "docs/index.md",
      "docs/guide.md",
      "README.md",
    ]);

    expect(map).toContain("src/");
    expect(map).toContain("docs/");
    expect(map).toContain("README.md");
    expect(map).toContain("package.json");
    expect(map.match(/README\.md/g)).toHaveLength(1);
  });

  it("returns an empty string when there are no paths", () => {
    expect(buildRepositoryMap([])).toBe("");
  });
});
