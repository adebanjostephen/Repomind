import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { execute: mocks.execute } }));

import { GET } from "@/app/api/chats/[sourceId]/route";

function rowsFor(
  sourceKind: "github_repo" | "upload",
  commitSha: string | null = null,
) {
  return [
    {
      id: "message-1",
      role: "assistant",
      content: "answer",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      sourceId: "source-1",
      sourceKind,
      identity: "owner/repo",
      citations: [
        {
          path: "src/a.ts",
          startLine: 10,
          endLine: 20,
          blockIndices: [2],
          symbol: null,
          commitSha,
        },
      ],
    },
  ];
}

async function getHistory(sourceId = "source-1") {
  return GET(new NextRequest(`http://localhost/api/chats/${sourceId}`), {
    params: Promise.resolve({ sourceId }),
  });
}

describe("GET /api/chats/[sourceId]", () => {
  beforeEach(() => {
    mocks.execute.mockReset();
  });

  it("returns the same range label, href, and block indices", async () => {
    mocks.execute.mockResolvedValue({ rows: rowsFor("github_repo") });

    const response = await getHistory();
    const body = await response.json();

    expect(body.messages[0].citations[0]).toEqual({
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

  it("keeps the anchored symbol label after reload", async () => {
    const rows = rowsFor("github_repo");
    (rows[0].citations[0] as { symbol: string | null }).symbol = "retry";
    mocks.execute.mockResolvedValue({ rows });

    const response = await getHistory();
    const body = await response.json();

    expect(body.messages[0].citations[0].label).toBe(
      "src/a.ts:10-20 - retry",
    );
  });

  it("links a reloaded citation to the saved commit", async () => {
    mocks.execute.mockResolvedValue({
      rows: rowsFor("github_repo", "abc123"),
    });

    const response = await getHistory();
    const body = await response.json();

    expect(body.messages[0].citations[0].href).toBe(
      "https://github.com/owner/repo/blob/abc123/src/a.ts#L10-L20",
    );
  });

  it("returns an in-app document link for uploads", async () => {
    mocks.execute.mockResolvedValue({ rows: rowsFor("upload") });

    const response = await getHistory();
    const body = await response.json();

    expect(body.messages[0].citations[0].href).toBe(
      "#doc-cite?sourceId=source-1&path=src%2Fa.ts&start=10&end=20",
    );
  });
});
