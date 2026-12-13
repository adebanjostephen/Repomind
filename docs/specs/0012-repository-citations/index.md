# 0012. Repository citations that match the question

**Date**: 2026-12-10
**Status**: Proposed

## Summary

RepoMind currently shows every retrieved code chunk as a citation. An answer can
lean on one file but still display eight chips, including weak or unused hits.
Links point at the branch tip (`blob/HEAD`) and at arbitrary 80-line windows.

This spec makes citations evidence-based and question-aware:

- only sources the answer actually used are cited;
- overview questions surface README and docs pages;
- implementation questions surface the exact code lines;
- links resolve to the indexed commit, are deduplicated and capped, and carry a
  readable label;
- the per-ask model budget stays unchanged.

The work is staged: evidence-selected citations first, helpful-page retrieval
second, durable and anchored links third.

## Current behavior (findings)

### Ingest

- The worker downloads the repository tarball at `HEAD` and splits every valid
  UTF-8 file under 1 MB into fixed 80-line windows with 10-line overlap
  (`ingest/pipeline.py:28-30`, `ingest/pipeline.py:323-352`).
- Only `path`, `start_line`, `end_line`, `text`, and the embedding are stored
  (`db/schema.ts:95-118`). README, docs, tests, and source files are treated
  identically. No branch, commit SHA, heading, symbol, or file kind is stored.
- The tarball URL uses `HEAD`, so the indexed content can change between
  ingests without any record of which snapshot was indexed
  (`ingest/pipeline.py:181`).

### Ask and citations

- The route embeds the question and retrieves the top 8 chunks by cosine
  distance (`app/api/ask/route.ts:170-178`).
- Those 8 chunks are packed into the prompt under a 5,500-token input ceiling
  (`lib/chat-token-budget.ts:37-108`).
- `formattedCitations` is built directly from `packedContext.chunks`
  (`app/api/ask/route.ts:225-239`). The model is never asked which chunks it
  used, and its output is not parsed for citation references. Every packed
  chunk becomes a chip whether or not the answer relies on it.
- The system prompt says "Refer to specific files and line numbers where
  appropriate" (`app/api/ask/route.ts:194-202`), but that text does not control
  the citation set.
- Citations are streamed as the first data part, before any answer token
  (`app/api/ask/route.ts:424-430`), and persisted in `onFinish`
  (`app/api/ask/route.ts:394-413`).

### Links and history

- GitHub links are `https://github.com/{identity}/blob/HEAD/{path}#L{start}-L{end}`
  (`app/api/ask/route.ts:229`). The history route rebuilds the same `blob/HEAD`
  URL from stored `path` and line range (`app/api/chats/[sourceId]/route.ts:29`).
- `citations` stores only `path`, `start_line`, and `end_line`
  (`db/schema.ts:153-161`). There is no commit SHA, so an old answer's link
  changes meaning when the repository moves.
- The UI renders the full citation set as a flat chip row
  (`components/chat/citation-row.tsx:47-93`). Nothing connects a chip to the
  sentence it supports.

### Why citations feel random

1. **Retrieval set is presented as evidence.** Eight vector neighbours become
   eight chips, including hits the answer never uses.
2. **No intent-aware ranking.** A general question ("what is this repo?") is
   matched against arbitrary code windows, so README, docs, examples, and root
   manifests are not preferred.
3. **Fixed line windows break meaning.** Chunks can start mid-function or
   mid-sentence, and the helpful context may be split across chunks.
4. **No per-file dedupe or cap.** Several chunks from one file become several
   chips from the same file.
5. **Links are not pinned to the indexed snapshot.** `blob/HEAD` drifts; line
   ranges then point at different code.
6. **No claim-level mapping.** The answer text is not tied to specific
   citation IDs, so a chip cannot show which claim it supports.

## Goals and non-goals

**Goals**

- For GitHub repositories, cite only the chunks the answer actually used.
- Route general questions to README/docs and implementation questions to exact
  code.
- Produce durable, readable GitHub links that survive re-ingestion.
- Keep the existing per-request model budget (`5,500` input, `1,000` output)
  and shared `8,000` TPM admission from spec 0011.
- Preserve the current upload-document citation flow.

**Non-goals**

- Multi-repository search or cross-repo citations.
- Sending conversation history to the model.
- Full AST or tree-sitter code intelligence. Anchoring uses lightweight
  heuristics.
- A second LLM call for query classification or answer verification.
- Applying evidence selection or intent routing to uploaded documents.
- Changing the public ask API shape in a breaking way.

## Requirements

- **AC-1**: For GitHub repository sources, the model is instructed to cite only
  the context chunks it uses, using the stable numeric marker of each packed
  block. Only chunks referenced by the answer are streamed and persisted as
  citations. Uploaded-document sources keep their current citation behavior.
- **AC-2**: If the answer contains no valid markers, citation selection falls
  back deterministically to chunks whose paths appear in the answer, then to
  the highest-ranked packed chunks. An answer with packed context never has an
  empty citation set.
- **AC-3**: Questions against repositories are classified deterministically as
  `overview`, `implementation`, or `mixed` without an extra model call.
- **AC-4**: For `overview` questions, the candidate pool and reranking prefer
  root `README*`, `docs/**`, other Markdown, `examples/**`, and root manifests,
  and penalize tests, fixtures, generated files, and vendor code. If a root
  README or docs index exists, it is guaranteed to be a candidate.
- **AC-5**: For `implementation` questions, reranking prefers source files and
  exact path or identifier matches, and penalizes docs, tests, fixtures,
  generated files, and vendor code.
- **AC-6**: Retrieval may expand the candidate pool beyond 8, but only packed
  chunks count against the prompt budget. Expansion must not raise the
  `5,500`-token input ceiling.
- **AC-7**: Citations are deduplicated by exact range. Overlapping or adjacent
  ranges from the same file are merged. Distinct non-overlapping ranges from
  the same file remain separate citations rather than spanning the gap. At most
  6 citation ranges are shown per answer; several may share a file.
- **AC-8**: Each citation carries a durable link target: the commit SHA indexed
  for that repository, falling back to `HEAD` only when a SHA cannot be
  resolved.
- **AC-9**: Chunk boundaries prefer Markdown headings, blank lines, and
  top-level declarations; a chunk label includes the nearest heading or symbol
  when one is available.
- **AC-10**: Inline citation markers render as links to the citation that
  contains their original block index. A marker whose block was merged into a
  larger range links to that range. A marker whose block was dropped, was never
  packed, or is out of range renders as plain text. Markers inside code spans
  and fenced code blocks are left untouched.
- **AC-11**: Persisted citations keep their original block indices, labels, and
  durable links, so a reloaded thread renders the same marker-to-chip mapping
  as the original streamed answer.
- **AC-12**: The change adds no second model request. Query classification and
  citation selection are deterministic. Telemetry records only safe counts.

## Decision

Adopt **option C in three stages**:

1. **Evidence-selected citations.** Parse model citation markers, cite only the
   chunks used, dedupe overlapping ranges, cap the row.
2. **Intent-aware, helpful-page retrieval.** Classify overview vs
   implementation, widen the candidate pool, rerank with path and intent
   boosts, guarantee README/docs candidates for overview questions, and include
   a compact repository map when it fits.
3. **Durable, anchored links.** Resolve and store the default branch and commit
   SHA at ingest, download that exact snapshot, store the SHA on citations,
   align chunks to headings/declarations, and render readable labels and inline
   links.

Stage 1 is independently shippable and removes the visible "random chips"
problem. Stage 2 fixes which pages become candidates. Stage 3 makes old answers
stay correct and gives implementation questions precise anchors.

## Approaches considered

1. **Improve presentation only (dedupe, cap, better labels).** Cheap, but the
   chips would still be unrelated retrieval hits. Rejected as the whole fix.
2. **Improve retrieval only (README/docs boosts, hybrid search).** Better
   candidates, but the model still does not choose the final evidence, so
   unused chunks keep appearing. Rejected as the whole fix.
3. **Evidence selection + intent-aware retrieval + durable links (chosen).**
   Addresses relevance, page choice, and link correctness together. Larger than
   either single fix, so it is staged.

## Design

### Stage 1: Evidence-selected citations

**Prompt contract.** Add to the repository system prompt:

- Each context block is numbered `[1]` through `[n]`.
- After each factual claim, cite the block(s) used as `[1]` or `[2][5]`.
- Cite only blocks that support the claim. Do not cite unused blocks.
- Do not invent block numbers. Keep the answer concise.

The chunk labels already expose `path` and line range
(`lib/chat-token-budget.ts:110-118`); render each block as `[n] path (lines
a-b)` so the marker number and the packed-block number are the same value.

**Selection algorithm.** Add `selectEvidenceCitations(answer, chunks)`:

1. Parse markers matching `\[(\d+(?:\s*,\s*\d+)*)\]` from prose only. Ignore
   markers inside inline code and fenced code blocks.
2. Map each 1-based number to the packed chunk at that index. Ignore
   out-of-range numbers. The number is the original packed-block index and is
   never renumbered.
3. Keep selected blocks in first-appearance order. Merge overlapping or
   adjacent ranges from the same file. Do not span a gap between non-adjacent
   ranges; keep them as separate citations.
4. Keep at most 6 citation ranges. A citation carries the original
   `blockIndices` that produced it (more than one after a merge).
5. Fallback order when no marker resolves: paths explicitly mentioned in the
   answer, then the highest-ranked packed chunks (deduped and capped). Fallback
   citations also carry `blockIndices`.
6. Return `{ label, href, path, startLine, endLine, blockIndices, symbol?,
   sourceId, sourceKind }`.

Because a citation array position can differ from the marker number (a lone
`[5]` becomes the first chip), `blockIndices` is the contract between the answer
text and the citation payload. Merging and capping never renumber the answer.

**Streaming and persistence.** Citations now depend on the finished answer, so
they are emitted as the terminal `2:` data part after the last text token. The
client parser already accepts a citations part at any position
(`lib/stream-parser.ts:41-51`), and `onCitations` replaces the chip state, so
no client protocol change is required. The streamed and persisted payload
includes `blockIndices`, so the answer can keep its original `[n]` numbers and
history can rebuild the same mapping.

Uploaded-document sources skip this selector and keep the current behavior:
every packed chunk is streamed and persisted as a citation, and clicking a chip
still opens the in-app document viewer.

Persistence moves to one completion path so the streamed and stored citation
sets cannot diverge. `onFinish` keeps usage telemetry, reservation
reconciliation, and provider headers; the route persists the assistant message
and selected citations once after the text stream completes. If the stream
errors, no assistant message or citations are persisted for that attempt.

**UI.** Chips remain as the source list. `AssistantMarkdown` receives the
citation array and uses a small remark transform to turn `[n]` in text nodes
into links to the citation whose `blockIndices` contains `n`, skipping code
nodes. If no citation contains `n`, the marker stays plain text. When several
citations share a file, the chip label includes the range so they stay
distinguishable. Uploaded-document citations keep their existing in-app viewer
click behavior.

### Stage 2: Intent-aware, helpful-page retrieval

**Question classification.** `classifyQuestion(question)` returns `overview`,
`implementation`, or `mixed` using deterministic signals:

- `overview`: "what is", "what does", "overview", "summary", "features",
  "architecture", "getting started", "install", "setup", "usage", "how do I
  run", "readme", "docs", "contributing", "license".
- `implementation`: "where", "which file", "function", "class", "method",
  "implement", "called", "call site", "error", "bug", path-like strings,
  `camelCase` / `snake_case` identifiers, and code-fence content.
- Ties and weak signals fall to `mixed`, which applies both boosts at lower
  weight.

No model call is used. The classifier is a pure function with unit tests.

**Candidate expansion and reranking.** Retrieve a wider vector pool (for
example, top 24) from pgvector, then score candidates deterministically:

```
finalScore = vectorSimilarity
           + intentPathBoost
           + pathTokenMatch
           + headingOrSymbolMatch
           + exactIdentifierMatch
```

- `overview` boosts: `README*`, `docs/**`, other `*.md`, `examples/**`,
  `CONTRIBUTING*`, `ARCHITECTURE*`, `LICENSE*`, and root manifests
  (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, and similar).
- `overview` penalties: tests, fixtures, snapshots, generated files, vendor
  code, minified files.
- `implementation` boosts: source extensions, paths containing query tokens,
  and chunks with matching identifiers.
- `implementation` penalties: docs, tests, fixtures, generated files, vendor
  code.
- `mixed`: half-weight boosts and penalties.

If the source has a root `README*` or a `docs/index*` page, it is added to the
candidate pool for `overview` questions even when vector search misses it. The
packer still decides whether it fits.

**Repository map.** For `overview` questions, prepend a compact map of the
repository: top-level directories, a few important files, and the README/docs
paths. The map is derived at ask time from the distinct indexed `chunks.path`
values; it needs no new ingest step or schema. Files that were never indexed
(ignored directories, files over 1 MB, non-UTF-8 files) do not appear, which is
acceptable for this map. It is path text only, roughly 100-300 tokens, and is
counted inside the existing 5,500-token input budget. Code chunks are reduced
by the same amount; total input does not grow.

**Optional lexical retrieval.** Add a Postgres full-text or trigram query on
`path` and `text`, unioned with vector candidates. This improves exact symbol
and filename questions without model tokens. If it complicates the first
release, it can ship after stage 2 as a separate change.

### Stage 3: Durable and anchored links

**Resolve the snapshot at ingest.** Before downloading:

1. Call `GET https://api.github.com/repos/{owner}/{repo}` for
   `default_branch`.
2. Resolve the branch tip SHA with
   `GET https://api.github.com/repos/{owner}/{repo}/commits/{branch}`.
3. Download the tarball from
   `https://codeload.github.com/{owner}/{repo}/tar.gz/{sha}` so the indexed
   bytes and the stored SHA are the same snapshot.

If the API call fails or is rate limited, fall back to
`https://codeload.github.com/{owner}/{repo}/tar.gz/HEAD`, store
`default_branch = 'HEAD'`, leave `commit_sha` null, and use `HEAD` in links.
An optional `GITHUB_TOKEN` raises the API limit; it is never logged or returned
to the client.

**Store snapshot metadata.** Add to `sources`:

- `default_branch text`
- `commit_sha text`
- `indexed_at timestamptz`

Add to `citations`:

- `commit_sha text`
- `symbol text` (nullable)
- `block_indices integer[]` (introduced in Stage 1)

Add to `chunks`:

- `anchor_label text` (nearest heading or declaration)
- `anchor_line integer` (line where that anchor begins)

**Content-aware chunking.** Keep the 80-line target and 10-line overlap, but
adjust boundaries:

- Prefer splitting at blank lines.
- Prefer Markdown heading boundaries and keep a heading with its following
  lines.
- Prefer top-level declaration lines (`function`, `class`, `def`, `export`,
  `interface`, `struct`, `impl`, and similar) when they fall near the window
  edge.
- Record the nearest preceding heading/declaration as `anchor_label` and
  `anchor_line`.
- Do not split a single line or fabricate content.

**Link building.** Build links as:

```
https://github.com/{identity}/blob/{commit_sha | default_branch | HEAD}/{path}#L{start}-L{end}
```

If `anchor_line` is within the chunk and within a small distance of
`start_line` (for example, 20 lines), the citation's effective `start_line` is
the anchor line so a code citation opens at the declaration. Otherwise the
effective `start_line` is the chunk start. The effective range is what is
streamed and persisted; the original chunk start is only needed while selecting
and merging ranges. This keeps history links exact without a second anchor
column. Labels become `README.md:12` or `src/foo.ts:42 - functionName`.

**History.** Persisted citations carry `commit_sha`, `symbol`, and
`blockIndices`, so reloading a thread rebuilds the same durable link and the
same marker-to-chip mapping even after the repository is re-ingested.

## Data model changes

Migration `0005_citation_evidence.sql` (Stage 1):

```sql
ALTER TABLE "citations"
  ADD COLUMN "block_indices" integer[];
```

Migration `0006_citation_snapshot.sql` (Stage 3):

```sql
ALTER TABLE "sources"
  ADD COLUMN "default_branch" text,
  ADD COLUMN "commit_sha" text,
  ADD COLUMN "indexed_at" timestamp with time zone;

ALTER TABLE "citations"
  ADD COLUMN "commit_sha" text,
  ADD COLUMN "symbol" text;

ALTER TABLE "chunks"
  ADD COLUMN "anchor_label" text,
  ADD COLUMN "anchor_line" integer;
```

All new columns are nullable for existing rows. Existing citations keep
working through the `HEAD` fallback. No backfill is required; re-ingesting a
repository fills the new metadata.

`citations.start_line` stores the effective link start: the anchor line when it
applies, otherwise the chunk start. `block_indices` stores the original packed
block numbers used for inline marker mapping; old rows leave it null and render
no inline links.

## API and stream contract

- The `2:` citations data part keeps its current shape and gains optional
  `symbol` and `commitSha` fields, plus `blockIndices` for new citations.
- Existing fields (`label`, `href`, `path`, `startLine`, `endLine`,
  `sourceId`, `sourceKind`) are unchanged.
- The citations part is now sent after the text, not before it. Any client that
  only renders at stream end is unaffected; `readAIStream` already handles
  either position.
- `GET /api/chats/[sourceId]` returns the same enriched citation shape and
  builds links from the stored `commit_sha`.

## Token cost

The per-ask Groq budget does not grow:

| Change | Token effect |
|---|---|
| Citation instructions in the system prompt | About 80-150 input tokens |
| `[n]` markers in the answer | About 10-30 output tokens |
| Repository map for overview questions | About 100-300 input tokens, reallocated from the chunk budget |
| Deterministic classifier | 0 model tokens |
| Evidence selection and dedupe | 0 model tokens |
| SHA resolution at ingest | 0 model tokens (GitHub API) |
| Anchor metadata at ingest | 0 model tokens (CPU only) |

The input packer continues to cap the full prompt at 5,500 tokens, output stays
capped at 1,000, and admission still reserves against the shared 8,000 TPM
ledger. No second LLM call is added. The only new external cost is optional
GitHub API usage at ingest and any optional summary embeddings, which are
one-time per repository rather than per question.

## Security and privacy

- Public repositories only; no private repository support is added.
- `GITHUB_TOKEN` is optional, read from the environment, and never logged,
  persisted, or returned.
- Logs record safe counts only: packed chunks, selected citations, intent, and
  whether a SHA was resolved. Never log chunk text, prompts, answers, or
  credentials.
- Links open with `rel="noopener noreferrer"` and `target="_blank"`, as today.
- The deterministic classifier and selector are pure functions, so they cannot
  leak data to a provider.

## Critical test scenarios

- **Overview question** ("What is this repository and how do I get started?")
  cites the root README or docs page, not random source files. Verifies AC-3,
  AC-4, AC-6.
- **Implementation question** ("Where is the retry logic implemented?") cites
  the exact source lines and function, not the README. Verifies AC-3, AC-5,
  AC-9.
- **A lone `[5]` marker** produces one citation whose `blockIndices` contains
  5, and the inline marker links to that chip even though it is first in the
  row. Verifies AC-1, AC-10.
- **Model returns no markers** and the fallback cites paths mentioned in the
  answer, or the top packed chunks, never an empty set. Verifies AC-2.
- **Adjacent chunks from one file** merge into one citation. **Non-adjacent
  ranges** in the same file remain separate citations and do not span the gap.
  Verifies AC-7.
- **A marker dropped by the 6-range cap, never packed, or out of range** stays
  plain text and does not create a chip. Verifies AC-10.
- **Repository changes after ingest** and an old thread still links to the
  original commit SHA. Verifies AC-8, AC-11.
- **Prompt budget** stays at or below 5,500 input tokens and 1,000 output
  tokens, with no second provider call. Verifies AC-6, AC-12.
- **Inline markers** become links in prose, while `[1]` inside a code block
  stays literal. Verifies AC-10.
- **Uploaded document** citations still cite every packed chunk and open the
  in-app viewer with the highlighted range. Verifies the non-goal boundary.
- **GitHub API unavailable** falls back to `HEAD` and still produces working
  links. Verifies AC-8.

## Build plan

- [ ] 1. **Evidence-selected citations**: add the prompt contract, the
  `selectEvidenceCitations` helper with `blockIndices`, the `0005` citations
  migration, terminal citation streaming, single-path persistence, and inline
  marker rendering. Keep the upload path on its existing selector. Satisfies
  AC-1, AC-2, AC-10, AC-11.
- [ ] 2. **Intent-aware retrieval**: add `classifyQuestion`, widen the candidate
  pool, add deterministic path/intent reranking, guarantee README/docs
  candidates, and add the compact repository map. Satisfies AC-3, AC-4, AC-5,
  AC-6.
- [ ] 3. **Snapshot metadata and migration**: resolve the default branch and
  SHA at ingest, download the exact tarball, and add the `0006` snapshot
  columns. Satisfies AC-8, AC-11.
- [ ] 4. **Content-aware chunks and anchors**: adjust chunk boundaries, record
  `anchor_label` / `anchor_line`, and build link starts and labels from anchors.
  Satisfies AC-9.
- [ ] 5. **History and UI polish**: return durable links and symbols from the
  history route, update chip labels, and verify upload citations are unchanged.
  Satisfies AC-10, AC-11.
- [ ] 6. **Tests and verification**: add unit tests for the classifier,
  selector, `blockIndices` mapping, chunk anchors, link builder, and budget
  invariants; add route tests for prose-only markers, fallback, orphan markers,
  and adjacent vs non-adjacent dedupe; verify with an overview and an
  implementation question against a real repository. Satisfies AC-1 through
  AC-12.

## Consequences

- **What becomes easier**: users see a short list of sources the answer actually
  used; general questions land on README/docs; code questions land on the
  declaration; old threads keep working after a re-ingest.
- **What becomes constrained**: citation selection now depends on the model
  following the marker format. Small local models may need prompt tuning, and
  the deterministic fallback exists for that case. Retrieval does more database
  work per ask.
- **Operational reality**: ingest now depends on the GitHub API when resolving
  a SHA, with a `HEAD` fallback. Re-ingesting a repository intentionally updates
  its snapshot; historical citations stay pinned to their original SHA.

## Follow-up

- [ ] Optional Postgres full-text/trigram retrieval for exact symbols and paths.
- [ ] Optional tree-sitter parsing for precise symbol anchors.
- [ ] A small citation-quality eval set (overview and implementation prompts)
  to measure helpful-page hit rate over time.
- [ ] Consider grouping chips by file when an answer cites several ranges from
  one file.

## References

- Ask route and citation construction:
  [`app/api/ask/route.ts`](../../../app/api/ask/route.ts)
- Prompt packing:
  [`lib/chat-token-budget.ts`](../../../lib/chat-token-budget.ts)
- Ingest chunking and filtering:
  [`ingest/pipeline.py`](../../../ingest/pipeline.py)
- Data model:
  [`db/schema.ts`](../../../db/schema.ts)
- History links:
  [`app/api/chats/[sourceId]/route.ts`](../../../app/api/chats/[sourceId]/route.ts)
- Citation chips:
  [`components/chat/citation-row.tsx`](../../../components/chat/citation-row.tsx)
- Markdown rendering:
  [`components/chat/assistant-markdown.tsx`](../../../components/chat/assistant-markdown.tsx)
- Stream parsing:
  [`lib/stream-parser.ts`](../../../lib/stream-parser.ts)
- Token budget and shared TPM admission: [spec 0011](../0011-chat-token-budget/index.md)
- Original ask and citation behavior: [spec 0004](../0004-ask-public-repo/index.md)
