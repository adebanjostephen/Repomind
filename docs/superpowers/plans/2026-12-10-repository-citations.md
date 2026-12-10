# Repository Citations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make repository citations evidence-based, question-aware, durable, and anchored without increasing the per-ask model budget.

**Architecture:** Four build groups across the spec's three shipped stages. Stage 1 numbers packed context blocks, selects only the blocks the answer cites, deduplicates ranges, streams citations last, and renders inline marker links. Stage 2 classifies the question deterministically and reranks a wider retrieval pool toward README/docs or exact source. Stage 3 pins ingest to a commit SHA, stores snapshot and anchor metadata, and builds durable GitHub links.

**Tech Stack:** TypeScript with Next.js 16 App Router, React 19, Drizzle ORM on Postgres/pgvector, Vitest; Python 3.12 ingest worker with pytest, psycopg, requests, and uv.

**Spec:** [docs/specs/0012-repository-citations/index.md](../../specs/0012-repository-citations/index.md)

## Global Constraints

- Per-ask model budget stays at `5500` input tokens and `1000` output tokens; shared Groq admission limit stays `8000` TPM.
- Add no second LLM call. Query classification, citation selection, reranking, and anchoring are deterministic.
- Evidence selection and intent routing apply only to `github_repo` sources. Uploaded documents keep every packed chunk and the in-app viewer.
- A citation array position is not a block number. Keep original 1-based packed-block indices in `blockIndices` and never renumber the answer.
- At most 6 citation ranges per answer. Merge only overlapping or adjacent ranges from the same file; never span a gap.
- GitHub links use `commit_sha`, then `default_branch`, then `HEAD`.
- Public repositories only. `GITHUB_TOKEN` is optional, never logged, and never returned to the client.
- TypeScript `strict` stays on. Use npm. Python uses uv and Ruff.
- Drizzle migration names: `0005_citation_evidence`, `0006_citation_snapshot`.
- The `2:` citations stream part keeps its existing fields and may add `blockIndices`, `symbol`, and `commitSha`.
- Tests run with `npx vitest run <path>`; there is no npm test script.

## Review Focus

- An answer with no citation markers must still produce a non-empty citation set for repository context.
- Markers inside inline code or fenced code blocks must stay literal and never become links.
- A rate-limited or unreachable GitHub API at ingest must fall back to `HEAD` and still produce working links.
- Re-ingesting a repository must not change the target of an old thread's citations.
- Reloaded uploaded-document citations must open the in-app viewer, not a GitHub URL.

## Build Plan Coverage

| Spec build-plan group | Tasks |
|---|---|
| 1. Evidence-selected citations | Tasks 1-5 |
| 2. Intent-aware retrieval | Tasks 6-8 |
| 3. Snapshot metadata and migration | Tasks 9-11 |
| 4. Content-aware chunks and anchors | Tasks 12-13 |
| 5. History and UI polish | Tasks 5, 11, 13 |
| 6. Tests and verification | Tests inside every task; Final Verification |

---

## Build Group 1: Evidence-selected citations (Stage 1)

### Task 1: Shared citation type and link builder

**Files:**
- Create: `lib/citation.ts`
- Create: `tests/citation.test.ts`
- Modify: `components/chat/citation-row.tsx` (import the type and re-export it)

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type Citation = { label: string; href: string; path?: string; startLine?: number; endLine?: number; sourceId?: string; sourceKind?: string; blockIndices?: number[]; symbol?: string; commitSha?: string }`
  - `buildCitationLabel(path: string, startLine: number, endLine: number, symbol?: string | null): string`
  - `buildCitation(input: BuildCitationInput): Citation`
  - `type BuildCitationInput = { sourceId: string; sourceKind: string; identity: string; path: string; startLine: number; endLine: number; blockIndices?: number[]; symbol?: string | null; commitSha?: string | null; defaultBranch?: string | null }`

- [ ] **Step 1: Write the failing tests**

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/citation.test.ts`

Expected: FAIL because `@/lib/citation` cannot be resolved.

- [ ] **Step 3: Implement `lib/citation.ts`**

Create the type, the label helper, and the builder. For `sourceKind === "upload"`, build the `#doc-cite` href with `encodeURIComponent(path)`. Otherwise build `https://github.com/${identity}/blob/${commitSha || defaultBranch || "HEAD"}/${path}#L${startLine}-L${endLine}`. Include optional fields only when they have a value.

In `components/chat/citation-row.tsx`, replace the local `Citation` type with:

```ts
import type { Citation } from "@/lib/citation";
export type { Citation };
```

Existing imports from `@/components/chat/citation-row` keep working, and `CitationRowProps` still sees the local name.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/citation.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/citation.ts tests/citation.test.ts components/chat/citation-row.tsx
git commit -m "feat: add shared citation link builder"
```

---

### Task 2: Evidence marker parsing and range selection

**Files:**
- Create: `lib/citation-selection.ts`
- Create: `tests/citation-selection.test.ts`

**Interfaces:**
- Consumes: `RetrievedChunk` from `@/lib/chat-token-budget`.
- Produces:
  - `type CitationMarker = { number: number; position: number }`
  - `type CitationRange = { path: string; startLine: number; endLine: number; blockIndices: number[] }`
  - `findCitationMarkers(answer: string): CitationMarker[]`
  - `selectEvidenceCitations(input: { answer: string; chunks: RetrievedChunk[]; maxCitations?: number }): CitationRange[]`
  - `selectAllCitations(chunks: RetrievedChunk[]): CitationRange[]`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from "vitest";
import {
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/citation-selection.test.ts`

Expected: FAIL because `@/lib/citation-selection` cannot be resolved.

- [ ] **Step 3: Implement the selector**

Use these rules:

1. `findCitationMarkers` removes fenced code blocks and inline code before matching `/\[(\d+(?:\s*,\s*\d+)*)\]/g`. Strip code by replacing it with spaces of the same length so positions stay stable. Return each number with the position of its bracket group.
2. Keep marker numbers in first-appearance order, drop duplicates, and drop numbers outside `1..chunks.length`.
3. Convert a block number `n` to `chunks[n - 1]`.
4. Group selected blocks by `path`, sort each group by `start_line`, and merge a block into the current range when `block.start_line <= current.endLine + 1`. Do not span a gap. Each merged range keeps the first-use position of its earliest-cited member and unions the members' block numbers in ascending order.
5. Sort merged ranges by their first-use position and cap at `maxCitations` (default `6`).
6. If no marker resolves, use packed chunks whose `path` appears in the answer, in packed order. If none appear, use all packed chunks. Run the same merge/cap step.
7. `selectAllCitations` maps every chunk to a range with its own 1-based block index and does not merge.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/citation-selection.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/citation-selection.ts tests/citation-selection.test.ts
git commit -m "feat: select citations from answer evidence markers"
```

---

### Task 3: Number the packed context blocks

**Files:**
- Modify: `lib/chat-token-budget.ts` (`renderUserPrompt`)
- Modify: `tests/chat-token-budget.test.ts`

**Interfaces:**
- Consumes: `packRetrievedContext(systemPrompt, question, chunks, maxInputTokens)`.
- Produces: prompt blocks rendered exactly as `[n] path (lines a-b)` on their own line, followed by the chunk text.

- [ ] **Step 1: Write the failing test**

Add to `tests/chat-token-budget.test.ts`:

```ts
it("numbers every packed block for citation markers", async () => {
  const packer = await loadPacker();
  if (!packer) return;

  const result = packer.packRetrievedContext(
    "sys",
    "q",
    [{ path: "src/a.ts", start_line: 4, end_line: 8, text: "code" }],
    1000,
  );

  expect(result.userPrompt).toContain("[1] src/a.ts (lines 4-8)");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/chat-token-budget.test.ts`

Expected: FAIL because the prompt still renders `--- CHUNK 1: ... ---`.

- [ ] **Step 3: Change `renderUserPrompt`**

Render each block as:

```text
[n] path (lines start-end)
chunk text
```

Keep the surrounding `Repository context:` and `User Question:` text and the blank line between blocks.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/chat-token-budget.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/chat-token-budget.ts tests/chat-token-budget.test.ts
git commit -m "feat: number packed context blocks for citations"
```

---

### Task 4: Stream evidence-selected citations and persist them

**Files:**
- Modify: `db/schema.ts` (`citations`)
- Create: `db/migrations/0005_citation_evidence.sql` (generated)
- Modify: `app/api/ask/route.ts`
- Modify: `tests/api/ask-token-budget.test.ts`

**Interfaces:**
- Consumes: `selectEvidenceCitations`, `selectAllCitations`, `buildCitation`.
- Produces:
  - `citations.block_indices integer[]`
  - The `2:` citations part is the last stream line.
  - Each citation payload may include `blockIndices`.

- [ ] **Step 1: Update the route tests first**

In `tests/api/ask-token-budget.test.ts`, replace the old prompt regex with:

```ts
const sentRanges = Array.from(
  latestStreamCall?.prompt.matchAll(
    /^\[(\d+)\] (.+) \(lines (\d+)-(\d+)\)$/gm,
  ) ?? [],
  (match) => ({
    path: match[2],
    startLine: Number(match[3]),
    endLine: Number(match[4]),
  }),
);
```

Leave the existing saved-citation assertion's `path`/`startLine`/`endLine` comparison intact; the rows now carry `blockIndices` in addition. Add these tests:

```ts
it("streams citations after the answer text", async () => {
  const response = await postAsk();
  const body = await response.text();
  const lines = body.trim().split("\n");
  const textIndex = lines.findIndex((line) => line.startsWith("0:"));
  const citationIndex = lines.findIndex((line) => line.startsWith("2:"));

  expect(textIndex).toBeGreaterThanOrEqual(0);
  expect(citationIndex).toBeGreaterThan(textIndex);
});

it("cites only the block named by the answer", async () => {
  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "github_repo",
          identity: "owner/repo",
          origin_url: "https://github.com/owner/repo",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "src/first.ts",
          start_line: 1,
          end_line: 10,
          text: "const first = 1;",
          distance: 0,
        },
        {
          path: "src/second.ts",
          start_line: 1,
          end_line: 10,
          text: "const second = 2;",
          distance: 0.1,
        },
      ],
    })
    .mockResolvedValue({ rows: [] });

  mocks.streamText.mockImplementation((options: StreamTextCall) => ({
    textStream: (async function* () {
      yield "The answer is in [2].";
      await options.onFinish({
        text: "The answer is in [2].",
        usage: { inputTokens: 100, outputTokens: 10 },
      });
    })(),
  }));

  const response = await postAsk();
  const body = await response.text();
  const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
  const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
    citations: Array<{
      path: string;
      blockIndices: number[];
    }>;
  }>;

  expect(citationData[0].citations).toEqual([
    expect.objectContaining({
      path: "src/second.ts",
      blockIndices: [2],
    }),
  ]);
});

it("keeps every packed chunk for uploaded documents", async () => {
  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "upload",
          identity: "notes",
          origin_url: "notes.pdf",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "notes.pdf (Page 1)",
          start_line: 1,
          end_line: 3,
          text: "first page",
          distance: 0,
        },
        {
          path: "notes.pdf (Page 2)",
          start_line: 1,
          end_line: 3,
          text: "second page",
          distance: 0.1,
        },
      ],
    })
    .mockResolvedValue({ rows: [] });

  const response = await postAsk();
  const body = await response.text();
  const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
  const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
    citations: Array<{ href: string }>;
  }>;

  expect(citationData[0].citations).toHaveLength(2);
  for (const citation of citationData[0].citations) {
    expect(citation.href.startsWith("#doc-cite?")).toBe(true);
  }
});

it("does not persist an assistant message when the stream fails", async () => {
  mocks.streamText.mockImplementation(() => ({
    textStream: (async function* () {
      throw new Error("stream failed");
    })(),
  }));

  const response = await postAsk();
  await expect(response.text()).rejects.toThrow();

  expect(
    insertedValues.some(
      ({ table, value }) =>
        table === messages && (value as { role?: string }).role === "assistant",
    ),
  ).toBe(false);
  expect(insertedValues.some(({ table }) => table === citations)).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/api/ask-token-budget.test.ts`

Expected: FAIL because citations still stream first, every packed chunk is still cited, and the prompt no longer matches the old regex.

- [ ] **Step 3: Add the migration**

In `db/schema.ts`, add to `citations`:

```ts
blockIndices: integer("block_indices").array(),
```

Generate and inspect:

```bash
npm run db:generate -- --name citation_evidence
```

Expected: `db/migrations/0005_citation_evidence.sql` contains:

```sql
ALTER TABLE "citations" ADD COLUMN "block_indices" integer[];
```

- [ ] **Step 4: Implement the route changes**

In `app/api/ask/route.ts`:

1. Move `const isUpload = source.kind === "upload";` above retrieval so the selector can use it.
2. Append these rules to the repository system prompt only:

```text
Citation rules:
The repository context is numbered [1] through [n].
After each factual claim, cite the blocks you used, for example [1] or [2][5].
Cite only blocks that support the claim. Never invent block numbers.
```

3. Remove the outer `formattedCitations` construction from `packedContext.chunks`.
4. In the stream `start` callback, accumulate the answer text from each `0:` token. After the `textStream` loop:
   - `const ranges = isUpload ? selectAllCitations(packedContext.chunks) : selectEvidenceCitations({ answer, chunks: packedContext.chunks });`
   - Map each range with `buildCitation` using `source.id`, `source.kind`, and `source.identity`.
   - Build and enqueue the `2:` citations line, then close the stream.
5. Move assistant-message and citation persistence out of `onFinish` into the stream completion path. Use one helper that inserts the assistant message and then its citations, so streamed and stored sets cannot diverge. Keep `onFinish` for usage metrics, reservation reconciliation, and provider headers. If persistence throws, log a safe error name and still close the stream.
6. Persist `blockIndices` on each citation row.
7. Record `metric("chat.citations_selected", formattedCitations.length, { provider })` after selection. Do not log chunk text, prompts, or answers.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run tests/api/ask-token-budget.test.ts`

Expected: PASS.

- [ ] **Step 6: Apply the migration locally**

Run:

```bash
docker compose up -d
npm run db:migrate
```

Expected: migration `0005_citation_evidence` applies.

- [ ] **Step 7: Commit**

```bash
git add db/schema.ts db/migrations app/api/ask/route.ts tests/api/ask-token-budget.test.ts
git commit -m "feat: cite only evidence used by the answer"
```

---

### Task 5: Render inline citation markers and reload them from history

**Files:**
- Create: `lib/remark-citation-links.ts`
- Modify: `components/chat/assistant-markdown.tsx`
- Modify: `components/chat/thread-view.tsx`
- Modify: `app/api/chats/[sourceId]/route.ts`
- Modify: `tests/components/assistant-markdown.test.tsx`
- Create: `tests/api/chat-history.test.ts`

**Interfaces:**
- Consumes: `Citation`, `buildCitation`.
- Produces:
  - `remarkCitationLinks(citations: Citation[]): () => (tree: unknown) => void`
  - `AssistantMarkdown({ source, citations }: { source: string; citations?: Citation[] })`
  - `GET /api/chats/[sourceId]` returns citations with `blockIndices` and shared label/href rules.

- [ ] **Step 1: Write the failing component tests**

Add to `tests/components/assistant-markdown.test.tsx`:

```tsx
it("links prose citation markers to the matching citation", () => {
  const html = renderToStaticMarkup(
    <AssistantMarkdown
      source="The retry lives here [1]."
      citations={[
        {
          label: "src/retry.ts:10-20",
          href: "https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20",
          blockIndices: [1],
        },
      ]}
    />,
  );

  expect(html).toContain(
    'href="https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20"',
  );
  expect(html).toContain("[1]");
});

it("leaves code markers and orphan markers literal", () => {
  const html = renderToStaticMarkup(
    <AssistantMarkdown
      source={"`[1]`\n\n```\n[1]\n```\n\nOrphan [2]."}
      citations={[
        {
          label: "src/retry.ts:10-20",
          href: "https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20",
          blockIndices: [1],
        },
      ]}
    />,
  );

  expect(html).not.toContain("<a");
  expect(html).toContain("[2]");
});

it("leaves upload citation markers literal", () => {
  const html = renderToStaticMarkup(
    <AssistantMarkdown
      source="The figure is on page 2 [1]."
      citations={[
        {
          label: "notes.pdf:1-3",
          href: "#doc-cite?sourceId=source-1&path=notes.pdf&start=1&end=3",
          sourceKind: "upload",
          blockIndices: [1],
        },
      ]}
    />,
  );

  expect(html).not.toContain("<a");
  expect(html).toContain("[1]");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/components/assistant-markdown.test.tsx`

Expected: FAIL because `AssistantMarkdown` does not accept `citations` and markers stay plain text.

- [ ] **Step 3: Write the failing history test**

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { execute: mocks.execute } }));

import { GET } from "@/app/api/chats/[sourceId]/route";

function rowsFor(sourceKind: "github_repo" | "upload") {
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

  it("returns an in-app document link for uploads", async () => {
    mocks.execute.mockResolvedValue({ rows: rowsFor("upload") });

    const response = await getHistory();
    const body = await response.json();

    expect(body.messages[0].citations[0].href).toBe(
      "#doc-cite?sourceId=source-1&path=src%2Fa.ts&start=10&end=20",
    );
  });
});
```

- [ ] **Step 4: Run the history test to verify it fails**

Run: `npx vitest run tests/api/chat-history.test.ts`

Expected: FAIL because the history route returns a flat GitHub `HEAD` href and no `blockIndices`.

- [ ] **Step 5: Implement the remark plugin and component wiring**

`lib/remark-citation-links.ts` must build a `Map<number, Citation>` from every repository citation's `blockIndices`. Skip citations whose `sourceKind` is `upload` or whose `href` starts with `#doc-cite`, because uploads keep the chip-only in-app viewer flow. Walk the mdast tree recursively, skipping `code`, `inlineCode`, and `link` subtrees. For each `text` node, split on `/\[(\d+(?:\s*,\s*\d+)*)\]/g`. Replace a marker group with link nodes for the numbers that exist in the map, keeping unmatched markers and punctuation as text. Link nodes use `type: "link"`, `url: citation.href`, `children: [{ type: "text", value: "[n]" }]`. Restore each text node's original value when nothing matches.

Do not add `unist-util-visit`, `mdast-util-to-string`, or a direct `@types/mdast` dependency. Declare the narrow node shape the plugin needs locally (`type`, `value?`, `children?`, `url?`) and cast the `unknown` tree at the boundary. This keeps the plugin a zero-dependency pure function.

In `assistant-markdown.tsx`, accept `citations` and add `remarkCitationLinks(citations)` after `remarkGfm`. In `thread-view.tsx`, pass `citations={message.citations}` and `citations={streamingCitations}` to the two `AssistantMarkdown` calls.

- [ ] **Step 6: Rewrite the history route**

Select `s.id AS "sourceId"`, `s.kind AS "sourceKind"`, and `s.identity` in the query, add them to `GROUP BY`, and build citation JSON with `path`, `startLine`, `endLine`, and `blockIndices` only. Use `json_build_object('path', c.path, 'startLine', c.start_line, 'endLine', c.end_line, 'blockIndices', c.block_indices)`. After the query, map every citation through `buildCitation` using the message's source fields; `commitSha` and `symbol` arrive in Tasks 11 and 13. This also fixes uploads, whose history citations must use the `#doc-cite` href.

- [ ] **Step 7: Run the tests to verify they pass**

Run:

```bash
npx vitest run tests/components/assistant-markdown.test.tsx tests/api/chat-history.test.ts
```

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add lib/remark-citation-links.ts components/chat/assistant-markdown.tsx components/chat/thread-view.tsx app/api/chats/[sourceId]/route.ts tests/components/assistant-markdown.test.tsx tests/api/chat-history.test.ts
git commit -m "feat: link inline citation markers and reload them from history"
```

---

## Build Group 2: Intent-aware retrieval (Stage 2)

### Task 6: Classify questions as overview, implementation, or mixed

**Files:**
- Create: `lib/question-intent.ts`
- Create: `tests/question-intent.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `type QuestionIntent = "overview" | "implementation" | "mixed"` and `classifyQuestion(question: string): QuestionIntent`.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from "vitest";
import { classifyQuestion } from "@/lib/question-intent";

describe("classifyQuestion", () => {
  it.each([
    "What is this repository and how do I get started?",
    "Give me an overview of the architecture",
    "How do I install and run the project?",
    "Summarize the features in the README",
  ])("classifies %s as overview", (question) => {
    expect(classifyQuestion(question)).toBe("overview");
  });

  it.each([
    "Where is the retry logic implemented?",
    "Which file defines the RetryPolicy class?",
    "Explain src/lib/retry.ts",
    "Find the call site for handleRequest",
  ])("classifies %s as implementation", (question) => {
    expect(classifyQuestion(question)).toBe("implementation");
  });

  it("falls back to mixed for weak or tied signals", () => {
    expect(classifyQuestion("How do I configure the retry policy?")).toBe(
      "mixed",
    );
    expect(classifyQuestion("")).toBe("mixed");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/question-intent.test.ts`

Expected: FAIL because `@/lib/question-intent` cannot be resolved.

- [ ] **Step 3: Implement the classifier**

Lowercase the question and count matches in two ordered lists.

Overview signals:

```text
what is/does this/the repo/repository/project
overview, summary, feature(s), architecture
getting started, install/installation, setup, usage
how do i run/start/use/install
readme, docs/doc, contribut(e|ing|ion), license/licence
```

Implementation signals:

```text
where, which file, function, class, method
implement/implemented/implementation, call/called/call site
error, bug
a path-like token containing a slash
a camelCase or snake_case identifier
a fenced code block
```

Return `implementation` when implementation matches outnumber overview matches, `overview` when the reverse, and `mixed` when tied or when neither matches.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/question-intent.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/question-intent.ts tests/question-intent.test.ts
git commit -m "feat: classify repository questions by intent"
```

---

### Task 7: Rerank a wider retrieval pool by intent

**Files:**
- Create: `lib/retrieval-ranking.ts`
- Create: `tests/retrieval-ranking.test.ts`
- Modify: `app/api/ask/route.ts` (repository retrieval)
- Modify: `tests/api/ask-token-budget.test.ts`

**Interfaces:**
- Consumes: `RetrievedChunk`, `QuestionIntent`.
- Produces:
  - `type RankableChunk = RetrievedChunk & { distance: number }`
  - `type ScoredChunk = RankableChunk & { score: number }`
  - `rerankChunks(input: { chunks: RankableChunk[]; question: string; intent: QuestionIntent }): ScoredChunk[]`

- [ ] **Step 1: Write the failing ranking tests**

```ts
import { describe, expect, it } from "vitest";
import { rerankChunks } from "@/lib/retrieval-ranking";

const chunk = (
  path: string,
  distance: number,
  text = "const value = 1;",
) => ({
  path,
  start_line: 1,
  end_line: 10,
  text,
  distance,
});

describe("rerankChunks", () => {
  it("prefers a README for overview questions", () => {
    const ranked = rerankChunks({
      question: "What is this repository?",
      intent: "overview",
      chunks: [
        chunk("src/main.ts", 0.1),
        chunk("README.md", 0.2),
        chunk("src/main.test.ts", 0.05),
      ],
    });

    expect(ranked[0].path).toBe("README.md");
  });

  it("prefers matching source files for implementation questions", () => {
    const ranked = rerankChunks({
      question: "Where is the retry logic implemented?",
      intent: "implementation",
      chunks: [
        chunk("README.md", 0.1),
        chunk("src/main.test.ts", 0.2),
        chunk("src/retry.ts", 0.3, "export function retry() {}"),
      ],
    });

    expect(ranked[0].path).toBe("src/retry.ts");
  });

  it("keeps mixed questions on vector order with half-weight boosts", () => {
    const ranked = rerankChunks({
      question: "How do I configure retry?",
      intent: "mixed",
      chunks: [chunk("README.md", 0.5), chunk("src/retry.ts", 0.1)],
    });

    expect(ranked[0].path).toBe("src/retry.ts");
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/retrieval-ranking.test.ts`

Expected: FAIL because `@/lib/retrieval-ranking` cannot be resolved.

- [ ] **Step 3: Implement the scorer**

Start every chunk at `score = 1 - distance`. Add these deterministic boosts:

- Overview: root `README*` `+0.35`; `docs/**` `+0.25`; other `*.md` `+0.15`; `examples/**` `+0.08`; root manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Gemfile`, `pom.xml`) `+0.12`; tests, fixtures, snapshots, generated files, and vendor code `-0.30`.
- Implementation: source extensions `+0.15`; each lowercase question token of length 3+ found in the path `+0.05` capped at `+0.20`; an identifier from the question found in the chunk text `+0.20`; docs `-0.15`; tests, fixtures, generated files, and vendor code `-0.30`.
- Mixed: half of every boost and penalty.

Sort descending by `score`, then by original array position for ties.

- [ ] **Step 4: Integrate into the ask route**

For repository sources, retrieve `LIMIT 24` instead of `LIMIT 8`, classify with `classifyQuestion`, and pass the rows through `rerankChunks` before packing. Keep uploads at `LIMIT 8` and skip classification and reranking. Do not add a model call. Record `metric("chat.question_intent", 1, { provider, intent })`; the intent label is a safe count.

Update `tests/api/ask-token-budget.test.ts` with:

```ts
it("puts a README first for an overview question", async () => {
  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "github_repo",
          identity: "owner/repo",
          origin_url: "https://github.com/owner/repo",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "src/main.ts",
          start_line: 1,
          end_line: 1,
          text: "source",
          distance: 0.1,
        },
        {
          path: "README.md",
          start_line: 1,
          end_line: 1,
          text: "readme",
          distance: 0.2,
        },
      ],
    })
    .mockResolvedValue({ rows: [] });

  const response = await postAsk("What is this repository?");
  await response.text();

  const prompt = latestStreamCall?.prompt ?? "";
  expect(prompt.indexOf("README.md")).toBeLessThan(prompt.indexOf("src/main.ts"));
});
```

Change `postAsk` to accept `message = "What does this module do?"`.

- [ ] **Step 5: Run the tests to verify they pass**

Run:

```bash
npx vitest run tests/retrieval-ranking.test.ts tests/api/ask-token-budget.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add lib/retrieval-ranking.ts tests/retrieval-ranking.test.ts app/api/ask/route.ts tests/api/ask-token-budget.test.ts
git commit -m "feat: rerank retrieval by question intent"
```

---

### Task 8: Guarantee overview anchors and add a compact repository map

**Files:**
- Create: `lib/repo-map.ts`
- Create: `tests/repo-map.test.ts`
- Modify: `app/api/ask/route.ts`
- Modify: `tests/api/ask-token-budget.test.ts`

**Interfaces:**
- Consumes: `QuestionIntent`, `ScoredChunk`.
- Produces:
  - `buildRepositoryMap(paths: string[], maxEntries?: number): string`
  - Overview questions include a `README*` or `docs/index*` candidate even when vector search misses it.
  - The map is appended to the system prompt and counted by `packRetrievedContext`.

- [ ] **Step 1: Write the failing map test**

```ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/repo-map.test.ts`

Expected: FAIL because `@/lib/repo-map` cannot be resolved.

- [ ] **Step 3: Implement the map**

Normalize paths to forward slashes, deduplicate, and produce:

```text
Repository map:
directories: app/, components/, docs/, lib/, src/
files: README.md, package.json, docs/index.md, docs/guide.md
```

Directories are the first segment of paths containing `/`. Files are root files plus anything under `docs/` or named `README*`/`CONTRIBUTING*`/`ARCHITECTURE*`. Sort both lists, cap each at `maxEntries` (default `40`), and return `""` for no paths.

- [ ] **Step 4: Integrate overview anchors and the map**

In `app/api/ask/route.ts`, for `github_repo` sources only:

1. After reranking, if intent is `overview`, query up to 4 extra candidates:

```sql
SELECT path, start_line, end_line, text, 1 AS distance
FROM chunks
WHERE source_id = ${sourceId}
  AND (
    lower(path) LIKE 'readme%'
    OR lower(path) LIKE 'docs/index%'
    OR lower(path) LIKE 'docs/readme%'
  )
ORDER BY path
LIMIT 4
```

Append candidates not already present by `(path, start_line, end_line)`, then rerank the combined list again.

2. For overview questions, load distinct indexed paths:

```sql
SELECT DISTINCT path FROM chunks WHERE source_id = ${sourceId} ORDER BY path LIMIT 500
```

3. Append `buildRepositoryMap(paths)` to the repository system prompt before packing. It consumes the existing input budget; do not raise `MAX_INPUT_TOKENS`.

- [ ] **Step 5: Add the route test and pass it**

First give `configureRouteMocks` a safe default after its ordered results:

```ts
mocks.execute.mockResolvedValue({ rows: [] });
```

Then add:

```ts
it("guarantees a README and repository map for overview questions", async () => {
  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "github_repo",
          identity: "owner/repo",
          origin_url: "https://github.com/owner/repo",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "src/main.ts",
          start_line: 1,
          end_line: 1,
          text: "source",
          distance: 0.1,
        },
      ],
    })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "README.md",
          start_line: 1,
          end_line: 10,
          text: "readme",
          distance: 1,
        },
      ],
    })
    .mockResolvedValueOnce({
      rows: [{ path: "src/main.ts" }, { path: "README.md" }],
    })
    .mockResolvedValue({ rows: [] });

  const response = await postAsk("What is this repository?");
  await response.text();

  const system = latestStreamCall?.system ?? "";
  const prompt = latestStreamCall?.prompt ?? "";
  expect(prompt).toContain("README.md");
  expect(system).toContain("Repository map:");
  expect(latestStreamCall?.maxOutputTokens).toBe(1000);
  expect(mocks.reserveChatTokens).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 8000 }),
  );
});
```

Run:

```bash
npx vitest run tests/repo-map.test.ts tests/api/ask-token-budget.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add lib/repo-map.ts tests/repo-map.test.ts app/api/ask/route.ts tests/api/ask-token-budget.test.ts
git commit -m "feat: add overview anchors and repository map"
```

---

## Build Group 3: Snapshot metadata and durable links (Stage 3, part 1)

### Task 9: Resolve the repository snapshot at ingest

**Files:**
- Modify: `ingest/pipeline.py` (`resolve_repo_snapshot`, `download_tarball`)
- Modify: `ingest/tests/test_pipeline.py`

**Interfaces:**
- Consumes: `requests`.
- Produces:
  - `resolve_repo_snapshot(owner: str, repo: str) -> tuple[str, str | None]`
  - `download_tarball(owner: str, repo: str, destination_path: str, ref: str = "HEAD") -> None`

- [ ] **Step 1: Write the failing tests**

Add:

```python
def test_resolve_repo_snapshot_returns_branch_and_sha(monkeypatch):
    from pipeline import resolve_repo_snapshot

    captured = []

    class FakeResponse:
        status_code = 200

        def __init__(self, payload):
            self.payload = payload

        def json(self):
            return self.payload

    def fake_get(url, **kwargs):
        captured.append((url, kwargs))
        if url.endswith("/repos/octocat/Hello-World"):
            return FakeResponse({"default_branch": "main"})
        return FakeResponse({"sha": "abc123"})

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)

    assert resolve_repo_snapshot("octocat", "Hello-World") == ("main", "abc123")
    assert captured[0][0] == "https://api.github.com/repos/octocat/Hello-World"
    assert captured[1][0] == (
        "https://api.github.com/repos/octocat/Hello-World/commits/main"
    )


def test_resolve_repo_snapshot_falls_back_to_head_on_api_error(monkeypatch):
    from pipeline import resolve_repo_snapshot

    class FakeForbidden:
        status_code = 403

    monkeypatch.setattr("pipeline.requests.get", lambda url, **kw: FakeForbidden())

    assert resolve_repo_snapshot("owner", "repo") == ("HEAD", None)


def test_download_tarball_uses_explicit_ref(monkeypatch, tmp_path):
    captured = {}

    class FakeResponse:
        status_code = 200

        def iter_content(self, chunk_size=65536):
            return [b"fake tarball data"]

    def fake_get(url, **kwargs):
        captured["url"] = url
        return FakeResponse()

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    dest = str(tmp_path / "repo.tar.gz")
    download_tarball("octocat", "Hello-World", dest, ref="abc123")

    assert captured["url"] == (
        "https://codeload.github.com/octocat/Hello-World/tar.gz/abc123"
    )
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `uv run --directory ingest pytest tests/test_pipeline.py -q -k "snapshot or explicit_ref"`

Expected: FAIL because `resolve_repo_snapshot` does not exist and `download_tarball` has no `ref` parameter.

- [ ] **Step 3: Implement snapshot resolution**

`resolve_repo_snapshot` calls `GET https://api.github.com/repos/{owner}/{repo}` for `default_branch`, then `GET https://api.github.com/repos/{owner}/{repo}/commits/{branch}` for `sha`. Send `Accept: application/vnd.github+json` and `User-Agent: RepoMind`. If `GITHUB_TOKEN` exists, send `Authorization: Bearer {token}`. Use `timeout=10`. On any request exception, non-200, missing field, or invalid JSON, return `("HEAD", None)`. Never log the token or the response body.

Change `download_tarball` to accept `ref="HEAD"` and use `/tar.gz/{ref}`. Keep the existing unauthenticated-first codeload behavior and 404 token retry.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `uv run --directory ingest pytest tests/test_pipeline.py -q`

Expected: PASS, including the existing `HEAD` download tests.

- [ ] **Step 5: Commit**

```bash
git add ingest/pipeline.py ingest/tests/test_pipeline.py
git commit -m "feat: resolve repository snapshot before ingest"
```

---

### Task 10: Store snapshot metadata during ingest

**Files:**
- Modify: `db/schema.ts` (`sources`, `citations`, `chunks`)
- Create: `db/migrations/0006_citation_snapshot.sql` (generated)
- Modify: `ingest/pipeline.py` (`process_ingest_job` and source upsert)

**Interfaces:**
- Consumes: `resolve_repo_snapshot`.
- Produces:
  - `sources.default_branch`, `sources.commit_sha`, `sources.indexed_at`
  - `citations.commit_sha`, `citations.symbol`
  - `chunks.anchor_label`, `chunks.anchor_line`
  - Repo ingest downloads the resolved SHA when available, otherwise the default branch, otherwise `HEAD`.

- [ ] **Step 1: Add the schema columns**

In `db/schema.ts`:

```ts
// sources
defaultBranch: text("default_branch"),
commitSha: text("commit_sha"),
indexedAt: timestamp("indexed_at", { withTimezone: true, mode: "date" }),

// citations
commitSha: text("commit_sha"),
symbol: text("symbol"),

// chunks
anchorLabel: text("anchor_label"),
anchorLine: integer("anchor_line"),
```

Generate and inspect:

```bash
npm run db:generate -- --name citation_snapshot
```

Expected: `db/migrations/0006_citation_snapshot.sql` adds these seven columns, all nullable.

- [ ] **Step 2: Wire the pipeline**

In `process_ingest_job`, after URL validation:

```python
default_branch, commit_sha = resolve_repo_snapshot(owner, repo)
download_ref = commit_sha or default_branch
download_tarball(owner, repo, tarball_path, ref=download_ref)
```

Extend the source upsert to write `default_branch`, `commit_sha`, and `indexed_at` (use `NOW()`), and update them on conflict. Keep uploads unchanged.

- [ ] **Step 3: Verify**

Run:

```bash
uv run --directory ingest pytest tests/test_pipeline.py -q
npm run lint:ingest
npx tsc --noEmit
```

Expected: PASS. `tsc` may report no errors from nullable Drizzle fields.

- [ ] **Step 4: Apply the migration locally**

Run:

```bash
npm run db:migrate
```

Expected: migration `0006_citation_snapshot` applies.

- [ ] **Step 5: Commit**

```bash
git add db/schema.ts db/migrations ingest/pipeline.py
git commit -m "feat: store repository snapshot metadata"
```

---

### Task 11: Use durable snapshot links in ask and history

**Files:**
- Modify: `app/api/ask/route.ts`
- Modify: `app/api/chats/[sourceId]/route.ts`
- Modify: `tests/api/ask-token-budget.test.ts`
- Modify: `tests/api/chat-history.test.ts`

**Interfaces:**
- Consumes: `buildCitation` with `commitSha` / `defaultBranch`.
- Produces: links at `blob/{commit_sha}` when present, otherwise `blob/{default_branch}`, otherwise `blob/HEAD`; persisted `citations.commit_sha`.

- [ ] **Step 1: Write the failing route assertions**

In `tests/api/ask-token-budget.test.ts`, add `default_branch: "main"` and `commit_sha: "abc123"` to the source row in `configureRouteMocks`, then add this assertion inside `it("sends only packed context and matching citations")`:

```ts
expect(citationData[0].citations[0].href).toBe(
  "https://github.com/owner/repo/blob/abc123/src/file-0.ts#L1-L1",
);
```

In `tests/api/chat-history.test.ts`, replace `rowsFor` with an optional SHA and add:

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:

```bash
npx vitest run tests/api/ask-token-budget.test.ts tests/api/chat-history.test.ts
```

Expected: FAIL because both routes ignore the stored SHA.

- [ ] **Step 3: Implement**

In the ask source query, select `default_branch` and `commit_sha`. Pass them to `buildCitation` and persist `commitSha` on each `citations` row.

In the history query, select `c.commit_sha`, add `'commitSha', c.commit_sha` to the existing `json_build_object`, and pass `commitSha: citation.commitSha` to `buildCitation`.

- [ ] **Step 4: Run the tests to verify they pass**

Run:

```bash
npx vitest run tests/api/ask-token-budget.test.ts tests/api/chat-history.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/api/ask/route.ts app/api/chats/[sourceId]/route.ts tests/api/ask-token-budget.test.ts tests/api/chat-history.test.ts
git commit -m "feat: link citations to the indexed commit"
```

---

## Build Group 4: Content-aware chunks and anchored links (Stage 3, part 2)

### Task 12: Chunk at natural boundaries and record anchors

**Files:**
- Modify: `ingest/pipeline.py` (`CodeChunk`, `chunk_text`, repo chunk inserts)
- Modify: `ingest/tests/test_pipeline.py`

**Interfaces:**
- Consumes: existing `CHUNK_WINDOW_LINES = 80`, `CHUNK_OVERLAP_LINES = 10`.
- Produces:
  - `CodeChunk.anchor_label: str | None`
  - `CodeChunk.anchor_line: int | None`
  - `chunk_text(file_path: str, content: str, prefer_boundaries: bool = True) -> list[CodeChunk]`
  - Repo chunks store anchors; upload chunks keep fixed windows and leave anchors null.

- [ ] **Step 1: Write the failing anchor tests**

Add:

```python
def test_chunk_text_records_markdown_heading_anchor():
    content = "# Getting Started\n\nInstall it.\n" + "\n".join(
        f"line {i}" for i in range(4, 90)
    )
    chunks = chunk_text("README.md", content)

    assert chunks[0].anchor_label == "Getting Started"
    assert chunks[0].anchor_line == 1


def test_chunk_text_records_declaration_anchor():
    content = "\n".join(
        ["export function retry() {"] +
        [f"  line {i};" for i in range(2, 85)] +
        ["}"]
    )
    chunks = chunk_text("src/retry.ts", content)

    assert chunks[0].anchor_label == "retry"
    assert chunks[0].anchor_line == 1


def test_chunk_text_prefers_a_nearby_blank_line_boundary():
    content = "\n".join(
        [f"line {i}" for i in range(1, 84)] + [""] + [f"tail {i}" for i in range(85, 100)]
    )
    chunks = chunk_text("src/example.ts", content)

    assert chunks[0].end_line == 84
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `uv run --directory ingest pytest tests/test_pipeline.py -q -k "anchor or boundary"`

Expected: FAIL because `CodeChunk` has no anchor fields and chunking is fixed at 80 lines.

- [ ] **Step 3: Implement anchors and boundary preference**

Add `anchor_label` and `anchor_line` to `CodeChunk` with `None` defaults. Extend `chunk_text` with `prefer_boundaries: bool = True`:

- Keep the 80-line target and 10-line overlap.
- When `prefer_boundaries` is true, search within 5 lines on either side of a proposed zero-based exclusive end index for a blank line, Markdown heading, or top-level declaration. Prefer a blank line, then a heading or declaration, then the closest index. A chosen boundary line becomes the last included line, so a blank line at zero-based index 83 yields an end index of 84 and `end_line == 84`. Never choose an end at or before the chunk start. Set the next zero-based start to the chosen end index minus 10, then move it forward to the nearest blank/heading/declaration boundary without going backwards.
- When `prefer_boundaries` is false, keep the current fixed-window behavior and leave anchors `None`.
- When `prefer_boundaries` is true, record the nearest preceding Markdown heading or top-level declaration at or before the chunk start. Store a symbol name when one can be parsed (`function retry`, `class RetryPolicy`, `def retry`, `interface Retry`, and similar); otherwise store the trimmed line, capped at 120 characters. If none exists, leave both fields `None`.

Keep the existing 150-line expectation at lines 1-80 and 71-150 because that input has no natural boundaries. Keep uploads on fixed windows: in `extract_pdf_chunks`, call `chunk_text(..., prefer_boundaries=False)`, and in `process_upload_job` pass `prefer_boundaries=False` for the UTF-8 text branch too. Uploaded chunks therefore keep their current line windows and null anchors.

- [ ] **Step 4: Store anchors for repo chunks**

Extend the repo `INSERT INTO chunks` and its record tuples to include `anchor_label` and `anchor_line`. Leave the upload insert unchanged; the columns are nullable.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `uv run --directory ingest pytest tests/test_pipeline.py -q`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add ingest/pipeline.py ingest/tests/test_pipeline.py
git commit -m "feat: anchor chunks to headings and declarations"
```

---

### Task 13: Open anchored code citations at the declaration

**Files:**
- Modify: `lib/chat-token-budget.ts` (`RetrievedChunk` optional anchor fields)
- Modify: `lib/citation-selection.ts` (`applyCitationAnchors`)
- Modify: `app/api/ask/route.ts` (select anchor columns, apply anchors, persist symbol)
- Modify: `app/api/chats/[sourceId]/route.ts` (return symbol)
- Modify: `tests/citation-selection.test.ts`
- Modify: `tests/api/ask-token-budget.test.ts`
- Modify: `tests/api/chat-history.test.ts`

**Interfaces:**
- Consumes: `CitationRange`, packed chunks with `anchor_label` / `anchor_line`.
- Produces:
  - `applyCitationAnchors(ranges: CitationRange[], chunks: RetrievedChunk[], maxOffset?: number): CitationRange[]`
  - Every returned range may have `startLine` shifted to an anchor and `symbol` set.

- [ ] **Step 1: Write the failing selection tests**

```ts
import { applyCitationAnchors } from "@/lib/citation-selection";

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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/citation-selection.test.ts`

Expected: FAIL because `applyCitationAnchors` does not exist.

- [ ] **Step 3: Implement anchor application**

Add optional `anchor_label?: string` and `anchor_line?: number` to `RetrievedChunk`. Add `symbol?: string` to `CitationRange`.

`applyCitationAnchors` maps each range's `blockIndices` to chunks. Use the chunk with the smallest original `start_line`. When its `anchor_line` is at least `1`, at or before that chunk's `start_line`, and no more than `maxOffset` (default `20`) lines earlier, set the range start to `anchor_line` and `symbol` to `anchor_label`. Otherwise leave the range unchanged. Do not mutate the input. This matches ingest, which stores the nearest preceding heading or declaration at or before the chunk start.

- [ ] **Step 4: Integrate anchors**

In the ask retrieval query, select `anchor_label` and `anchor_line`, and replace the route's local `RetrievedChunk` type with the shared import from `@/lib/chat-token-budget` (or add the anchor fields to the local type). After evidence selection, run `applyCitationAnchors` for repository sources and pass `symbol` to `buildCitation`. Persist `symbol` on the citation row.

In the history query, select `c.symbol`, add `'symbol', c.symbol` to the `json_build_object`, and pass it to `buildCitation`.

- [ ] **Step 5: Add route assertions**

In `tests/api/ask-token-budget.test.ts`, add:

```ts
it("opens an anchored code citation at the declaration", async () => {
  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "github_repo",
          identity: "owner/repo",
          origin_url: "https://github.com/owner/repo",
          default_branch: "main",
          commit_sha: "abc123",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: [
        {
          path: "src/retry.ts",
          start_line: 40,
          end_line: 80,
          text: "export function retry() {}",
          distance: 0,
          anchor_label: "retry",
          anchor_line: 38,
        },
      ],
    })
    .mockResolvedValue({ rows: [] });

  mocks.streamText.mockImplementation((options: StreamTextCall) => ({
    textStream: (async function* () {
      yield "Uses [1].";
      await options.onFinish({
        text: "Uses [1].",
        usage: { inputTokens: 100, outputTokens: 10 },
      });
    })(),
  }));

  const response = await postAsk();
  const body = await response.text();
  const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
  const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
    citations: Array<{ label: string; href: string; symbol?: string }>;
  }>;

  expect(citationData[0].citations[0]).toEqual(
    expect.objectContaining({
      label: "src/retry.ts:38-80 - retry",
      href: "https://github.com/owner/repo/blob/abc123/src/retry.ts#L38-L80",
      symbol: "retry",
    }),
  );
});
```

In `tests/api/chat-history.test.ts`, add:

```ts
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
```

- [ ] **Step 6: Run the tests to verify they pass**

Run:

```bash
npx vitest run tests/citation-selection.test.ts tests/api/ask-token-budget.test.ts tests/api/chat-history.test.ts
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add lib/chat-token-budget.ts lib/citation-selection.ts app/api/ask/route.ts app/api/chats/[sourceId]/route.ts tests/citation-selection.test.ts tests/api/ask-token-budget.test.ts tests/api/chat-history.test.ts
git commit -m "feat: open code citations at their declaration"
```

---

## Final Verification

- [ ] Run all TypeScript tests:

```bash
npx vitest run
```

Expected: all pass.

- [ ] Run lint, type check, and build:

```bash
npm run lint
npx tsc --noEmit
npm run build
```

Expected: all pass.

- [ ] Run ingest tests and lint:

```bash
uv run --directory ingest pytest
npm run lint:ingest
```

Expected: all pass.

- [ ] Verify the user-visible review-focus behaviours against a real repository:
  - Ask an overview question such as "What is this repository and how do I get started?" and confirm the README/docs citation.
  - Ask an implementation question such as "Where is retry implemented?" and confirm a source-range citation.
  - Re-ingest the repository, reload the old thread, and confirm the citation still points at the original commit SHA.
  - Upload a PDF, ask a question, reload the thread, and confirm the citation opens the in-app viewer.
- [ ] Confirm the ask path still makes one provider call and stays within budget: 5,500 input tokens, 1,000 output tokens, and the 8,000 TPM reservation. The route tests and `chat.prompt_tokens` metric cover this.
