import { describe, expect, it } from "vitest";
import {
  applyCitationAnchors,
  findCitationMarkers,
  selectAllCitations,
  selectEvidenceCitations,
} from "@/lib/citation-selection";

const chunks = [
  { path: "src/a.ts", start_line: 1, end_line: 20, text: "a1" },
  { path: "src/a.ts", start_line: 11, end_line: 30, text: "a2" },
  { path: "src/b.ts", start_line: 50, end_line: 70, text: "b1" },
  { path: "src/a.ts", start_line: 200, end_line: 220, text: "a3" },
  { path: "src/c.ts", start_line: 1, end_line: 10, text: "c1" },
];

describe("findCitationMarkers", () => {
  it("reads markers from prose only", () => {
    const markers = findCitationMarkers(
      "Uses [1] and [3, 4]. Ignore `[2]` and ```\n[5]\n```",
    );

    expect(markers.map((marker) => marker.number)).toEqual([1, 3, 4]);
  });
});

describe("selectEvidenceCitations", () => {
  it("keeps a lone marker's original block number", () => {
    expect(
      selectEvidenceCitations({ answer: "The answer is [5].", chunks }),
    ).toEqual([
      {
        path: "src/c.ts",
        startLine: 1,
        endLine: 10,
        blockIndices: [5],
      },
    ]);
  });

  it("merges overlapping or adjacent ranges from the same file", () => {
    expect(
      selectEvidenceCitations({ answer: "Uses [1] and [2].", chunks }),
    ).toEqual([
      {
        path: "src/a.ts",
        startLine: 1,
        endLine: 30,
        blockIndices: [1, 2],
      },
    ]);
  });

  it("keeps non-adjacent ranges separate and orders by first use", () => {
    expect(
      selectEvidenceCitations({ answer: "Uses [4] before [1].", chunks }),
    ).toEqual([
      {
        path: "src/a.ts",
        startLine: 200,
        endLine: 220,
        blockIndices: [4],
      },
      {
        path: "src/a.ts",
        startLine: 1,
        endLine: 20,
        blockIndices: [1],
      },
    ]);
  });

  it("caps the citation ranges after merging", () => {
    const ranges = selectEvidenceCitations({
      answer: "Uses [1][2][3][4][5].",
      chunks,
      maxCitations: 2,
    });

    expect(ranges).toHaveLength(2);
    expect(ranges[0].blockIndices).toEqual([1, 2]);
    expect(ranges[1].blockIndices).toEqual([3]);
  });

  it("falls back to paths named in the answer", () => {
    expect(
      selectEvidenceCitations({ answer: "See src/b.ts for details.", chunks }),
    ).toEqual([
      {
        path: "src/b.ts",
        startLine: 50,
        endLine: 70,
        blockIndices: [3],
      },
    ]);
  });

  it("falls back to the highest-ranked packed chunks when nothing matches", () => {
    expect(
      selectEvidenceCitations({ answer: "Nothing relevant.", chunks }),
    ).toHaveLength(4);
  });

  it("returns no citations when no context was packed", () => {
    expect(
      selectEvidenceCitations({ answer: "Anything [1].", chunks: [] }),
    ).toEqual([]);
  });
});

describe("applyCitationAnchors", () => {
  it("moves a citation start back to a nearby anchor", () => {
    const ranges = applyCitationAnchors(
      [
        {
          path: "src/retry.ts",
          startLine: 40,
          endLine: 80,
          blockIndices: [1],
        },
      ],
      [
        {
          path: "src/retry.ts",
          start_line: 40,
          end_line: 80,
          text: "code",
          anchor_label: "retry",
          anchor_line: 38,
        },
      ],
    );

    expect(ranges).toEqual([
      {
        path: "src/retry.ts",
        startLine: 38,
        endLine: 80,
        blockIndices: [1],
        symbol: "retry",
      },
    ]);
  });

  it("keeps the chunk start when the anchor is too far away", () => {
    const ranges = applyCitationAnchors(
      [
        {
          path: "src/retry.ts",
          startLine: 40,
          endLine: 80,
          blockIndices: [1],
        },
      ],
      [
        {
          path: "src/retry.ts",
          start_line: 40,
          end_line: 80,
          text: "code",
          anchor_label: "retry",
          anchor_line: 10,
        },
      ],
    );

    expect(ranges[0].startLine).toBe(40);
    expect(ranges[0].symbol).toBeUndefined();
  });
});

describe("selectAllCitations", () => {
  it("returns every packed chunk as its own citation", () => {
    expect(selectAllCitations(chunks.slice(0, 2))).toEqual([
      {
        path: "src/a.ts",
        startLine: 1,
        endLine: 20,
        blockIndices: [1],
      },
      {
        path: "src/a.ts",
        startLine: 11,
        endLine: 30,
        blockIndices: [2],
      },
    ]);
  });
});
