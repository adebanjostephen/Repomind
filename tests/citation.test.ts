import { describe, expect, it } from "vitest";
import { buildCitation, buildCitationLabel } from "@/lib/citation";

describe("buildCitation", () => {
  it("builds a GitHub link at HEAD when no snapshot is stored", () => {
    expect(
      buildCitation({
        sourceId: "source-1",
        sourceKind: "github_repo",
        identity: "owner/repo",
        path: "src/a.ts",
        startLine: 10,
        endLine: 20,
        blockIndices: [2],
      }),
    ).toEqual({
      label: "src/a.ts:10-20",
      href: "https://github.com/owner/repo/blob/HEAD/src/a.ts#L10-L20",
      path: "src/a.ts",
      startLine: 10,
      endLine: 20,
      sourceId: "source-1",
      sourceKind: "github_repo",
      blockIndices: [2],
    });
  });

  it("prefers a commit SHA over the default branch", () => {
    const citation = buildCitation({
      sourceId: "source-1",
      sourceKind: "github_repo",
      identity: "owner/repo",
      path: "src/a.ts",
      startLine: 10,
      endLine: 20,
      commitSha: "abc123",
      defaultBranch: "main",
    });

    expect(citation.href).toBe(
      "https://github.com/owner/repo/blob/abc123/src/a.ts#L10-L20",
    );
    expect(citation.commitSha).toBe("abc123");
  });

  it("builds an in-app document link for uploads", () => {
    expect(
      buildCitation({
        sourceId: "source-1",
        sourceKind: "upload",
        identity: "doc.pdf",
        path: "docs/my file.pdf",
        startLine: 3,
        endLine: 9,
      }),
    ).toEqual({
      label: "docs/my file.pdf:3-9",
      href: "#doc-cite?sourceId=source-1&path=docs%2Fmy%20file.pdf&start=3&end=9",
      path: "docs/my file.pdf",
      startLine: 3,
      endLine: 9,
      sourceId: "source-1",
      sourceKind: "upload",
    });
  });
});

describe("buildCitationLabel", () => {
  it("shows a single line without a range", () => {
    expect(buildCitationLabel("README.md", 12, 12)).toBe("README.md:12");
  });

  it("adds a symbol when one is available", () => {
    expect(buildCitationLabel("src/retry.ts", 42, 80, "retry")).toBe(
      "src/retry.ts:42-80 - retry",
    );
  });
});
