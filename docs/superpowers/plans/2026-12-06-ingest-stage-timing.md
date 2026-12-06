# Ingest Stage Timing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Identify and fix the stage causing `trekhleb/javascript-algorithms` ingestion to exceed Trigger.dev's 10-minute limit, then verify a successful run using `DATABASE_URL_DIRECT`.

**Architecture:** Emit newline-delimited progress events from the Python pipeline, stream them from `python.stream.runInline()` into Trigger task logs, and retain the final JSON result contract. Use measured stage times to make only a targeted, regression-tested fix; keep the existing timeout and reaper limits unless the evidence justifies changing them.

**Tech Stack:** Python 3.12, pytest, psycopg, Voyage AI client, Trigger.dev SDK/Python extension 4.9.3, TypeScript, Vitest, Postgres.

**Spec:** [2026-12-06-ingest-stage-timing-design.md](../specs/2026-12-06-ingest-stage-timing-design.md)

## Global Constraints

- Use `DATABASE_URL_DIRECT` for the worker database connection.
- Trigger task `maxDuration` and the stale-job reaper are both 600 seconds during diagnosis.
- Preserve the 50 MB unpacked repository limit, 1 MB per-file limit, 80-line chunks, and 10-line overlap.
- Ingest uses Voyage embeddings; Groq is only used for chat and must not be added to this pipeline.
- Do not log API keys, database URLs, repository source text, or raw provider response bodies.
- Use the existing Python/uv and npm/Vitest toolchains; do not add dependencies.

## Review Focus

- **A worker configured with the pooled app URL instead of `DATABASE_URL_DIRECT`:** ensure the Trigger task passes the direct variable to Python and the verification query uses the same database. → Task 4.
- **A slow GitHub tarball download:** report download duration and bytes without logging headers or tokens; the existing 60-second request timeout remains. → Task 3.
- **Slow local archive extraction or file traversal/chunking:** distinguish extraction from file collection and report safe counts and elapsed time. → Task 3.
- **Slow Voyage tokenization versus embedding requests:** log tokenization separately and each embedding batch’s index, count, and duration; never log chunk text. → Tasks 1 and 3.
- **Slow Postgres persistence or a failed terminal status update:** measure chunk writes and verify final status plus persisted chunk count. → Task 3 and Task 4.

---

### Task 1: Define tested progress-event output

**Files:**
- Modify: `ingest/pipeline.py`
- Test: `ingest/tests/test_pipeline.py`

**Interfaces:**
- Produces `emit_progress_event(stage: str, event: str, **metrics: int | float) -> None`.
- Emits one flushed JSON line with `type: "repomind_ingest_progress"`, `stage`, `event`, and a `metrics` object.

- [ ] **Step 1: Write a failing test** named `test_emit_progress_event_writes_flushed_json_line`. Replace `builtins.print` with a capture stub; assert it receives exactly one JSON line with the event type, stage, event, safe numeric metrics, and `flush=True`.
- [ ] **Step 2: Run the focused test and confirm it fails because `emit_progress_event` is not implemented.**

  Run: `uv run --directory ingest pytest tests/test_pipeline.py::test_emit_progress_event_writes_flushed_json_line -q`

- [ ] **Step 3: Implement `emit_progress_event` in `ingest/pipeline.py`.** Serialize with the standard `json` module and print with `flush=True`; accept numeric metrics only so arbitrary secret or source strings cannot be emitted as metrics.
- [ ] **Step 4: Run the focused test and confirm it passes.**
- [ ] **Step 5: Run the complete ingest unit suite.**

  Run: `uv run --directory ingest pytest`

  Expected: all tests pass.

### Task 2: Stream progress events through the Trigger task

**Files:**
- Create: `trigger/ingest-output.ts`
- Create: `trigger/ingest-output.test.ts`
- Modify: `trigger/ingest-repo.ts`

**Interfaces:**
- `consumeIngestOutput(chunks: AsyncIterable<string>, onProgress: (event: IngestProgressEvent) => void): Promise<IngestResult>` consumes the Python stream, handles arbitrary line/chunk boundaries and a final unterminated line, forwards only valid progress events, and returns the final JSON `IngestResult`.
- `IngestProgressEvent` has `type: "repomind_ingest_progress"`, `stage: string`, `event: string`, and numeric-only `metrics: Record<string, number>`.
- The existing success/failed `IngestResult` union remains the task output contract.

- [ ] **Step 1: Write failing Vitest cases** named `forwards progress events and parses final result across fragmented chunks` and `rejects output without a final ingest result`. Assert that multiple stream chunks forming one JSONL progress line invoke the callback once, the final result is preserved, and missing results reject.
- [ ] **Step 2: Run the focused tests and confirm they fail because the consumer is missing.**

  Run: `npx vitest run trigger/ingest-output.test.ts`

- [ ] **Step 3: Implement `consumeIngestOutput`** to buffer partial lines, parse only the known progress-event shape for logging, and identify the final worker JSON result without logging repository text or credentials. Reject a stream that ends without a valid result.
- [ ] **Step 4: Update `trigger/ingest-repo.ts`** to use `python.stream.runInline`, pass `DATABASE_URL_DIRECT`, `VOYAGE_API_KEY`, and `GITHUB_TOKEN` as before, and forward progress events with `logger.info`. Keep failed worker results as `AbortTaskRunError`.
- [ ] **Step 5: Run the focused Vitest tests and confirm they pass.**
- [ ] **Step 6: Run ESLint on changed TypeScript files.**

  Run: `npx eslint trigger/ingest-repo.ts trigger/ingest-output.ts trigger/ingest-output.test.ts`

  Expected: no lint errors.

### Task 3: Instrument each Python pipeline stage

**Files:**
- Modify: `ingest/pipeline.py`
- Test: `ingest/tests/test_pipeline.py`

**Interfaces:**
- Uses `emit_progress_event` from Task 1.
- Emits stages `database_connect`, `mark_running`, `github_download`, `archive_unpack`, `file_chunking`, `voyage_tokenize`, `voyage_embed_batch`, and `postgres_write`.
- Every event reports its stage and `started`/`completed` event; completion metrics include elapsed milliseconds and only safe counts/byte sizes. Embedding metrics include batch index/count and chunk count.

- [ ] **Step 1: Write a failing test** named `test_generate_embeddings_reports_tokenize_and_each_batch_progress` with a fake Voyage client and multiple batches. Assert distinct tokenization events and per-batch completion metrics without any chunk text in output.
- [ ] **Step 2: Run the focused test and confirm it fails because progress events are absent.**

  Run: `uv run --directory ingest pytest tests/test_pipeline.py::test_generate_embeddings_reports_tokenize_and_each_batch_progress -q`

- [ ] **Step 3: Add monotonic timing and progress events** around database connection/status change, download, unpack, file collection/chunking, tokenization, every embedding request, and Postgres persistence. Emit start events before work and completion events after successful work; do not swallow or reclassify existing pipeline exceptions.
- [ ] **Step 4: Run the focused test and confirm it passes.**
- [ ] **Step 5: Run the complete ingest unit suite.**

  Run: `uv run --directory ingest pytest`

  Expected: all tests pass.

### Task 4: Diagnose, fix the measured bottleneck, and verify an end-to-end run

**Files:**
- Modify: the single pipeline or task file implicated by Task 3 telemetry, only if a code fix is supported by measurements.
- Test: the existing focused Python or TypeScript test for the identified bottleneck.
- Create: `docs/specs/0010-ingest-timeout-investigation/index.md`

**Interfaces:**
- Uses the progress-event format and Trigger stream consumer from Tasks 1–3.
- Uses the public repository URL `https://github.com/trekhleb/javascript-algorithms`.
- Uses `.env.local` for the local Trigger runner environment; never copy environment values into source or logs.

- [ ] **Step 1: Confirm the local Trigger worker is running with `.env.local`; if it is stopped, start it** with `npx trigger.dev@latest dev start --env-file .env.local` and verify it reports `ingest-repo` as ready.
- [ ] **Step 2: Submit one fresh ingest** through `POST http://127.0.0.1:3000/api/ingest`. The existing stale-job reaper should retire the terminal run’s old `running` row before creating the new job. Record its job ID and Trigger run ID.
- [ ] **Step 3: Follow the Trigger run and collect stage timings** until a terminal state. Verify the worker reads `DATABASE_URL_DIRECT` and compare each progress event’s duration to identify the slowest stage.
- [ ] **Step 4: Add a failing regression test for the measured bottleneck, then make the smallest fix.** If the evidence points to an external provider/account limit rather than code, stop and report that evidence rather than changing provider or timeout settings speculatively.
- [ ] **Step 5: Run the focused regression test and then the Python and TypeScript tests relevant to the changed files.**
- [ ] **Step 6: Run a new Trigger ingest and verify** the run is `COMPLETED`, the job API reports `succeeded`, and the database has chunks for that job.
- [ ] **Step 7: Write `docs/specs/0010-ingest-timeout-investigation/index.md`** with the observed slow stage, measured timings, targeted fix, Trigger run/job IDs, success state, and chunk count. Exclude credentials and repository contents.
- [ ] **Step 8: Run final validation and inspect the diff.**

  Run: `git diff --check`

  Expected: no whitespace errors; `.env.local` remains unchanged.
