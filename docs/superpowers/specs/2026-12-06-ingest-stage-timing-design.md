# Ingest stage timing design

## Intent

Find and fix why a Trigger.dev ingest for `trekhleb/javascript-algorithms`
exceeds the 10-minute worker limit when it uses `DATABASE_URL_DIRECT`. The
user reports that the UI remains in a downloading/chunking state until the
stale-job reaper changes the job to failed.

## Evidence so far

- One Trigger run ended with `MAX_DURATION_EXCEEDED` after about 10 minutes.
- A later attempt was canceled by the user. Its database job remains marked
  `running`, because the reaper only executes when another ingest is submitted.
- No chunks were committed for either failed attempt.
- The UI displays only the generic `running` job state; it does not identify a
  pipeline stage.
- Ingest uses GitHub download, archive extraction, local file collection and
  chunking, Voyage tokenization and embedding, then Postgres writes. Groq is
  only used for chat and is not part of this pipeline.
- The task currently logs only before and after the Python invocation, so
  timed-out runs do not identify which Python stage is slow.

## Approaches

1. **Instrument and reproduce through Trigger (chosen):** add sanitized,
   per-stage timing and count logs, run the same repository through the local
   Trigger worker, and use the measured bottleneck to make the smallest
   evidence-based fix. Keep the 10-minute task and reaper limits during
   diagnosis.
2. **Raise the task and reaper limits first:** may allow a large repository
   more time, but does not show whether a network call or local processing is
   stalled and increases resource use. This is premature without stage
   measurements.
3. **Run only the Python worker outside Trigger:** useful for a pipeline
   benchmark but cannot establish whether the actual Trigger path still hits
   its runtime limit.

## Design

- Add structured progress events for database connection/state transition,
  GitHub download, archive extraction and unpacked-size validation, repository
  file collection/chunking, Voyage tokenization, each Voyage embedding batch,
  and Postgres writes.
- Include elapsed time and safe counts/size metrics. Never emit credentials,
  connection strings, API responses, or repository source contents.
- Preserve the existing `DATABASE_URL_DIRECT` worker connection and Trigger
  execution path. Do not involve Groq or change timeout limits until the
  measured stage justifies a specific fix.
- The stale `running` row is older than the 10-minute threshold and its last
  Trigger run is terminal. A new API submission will let the existing reaper
  retire that row before creating a fresh test job.
- Add focused tests for the progress instrumentation and any bottleneck fix.
  Then run one fresh Trigger ingest and verify the Trigger run completes and
  the database job is `succeeded` with persisted chunks.

## Non-goals

- Reworking the ingestion architecture or changing repository inclusion rules.
- Raising the 10-minute limits without measured evidence.
- Changing chat providers, Groq settings, or the database schema.
- Logging repository contents or secrets to make debugging easier.

## Success criteria

- Stage logs identify the duration and safe work counts for the fresh run.
- The run finishes below the existing worker limit.
- The job status API reports `succeeded`, and the database contains chunks
  linked to the successful job.
- A new numbered `docs/specs/` record documents the measured cause, fix, and
  verification outcome.
