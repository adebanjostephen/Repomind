# 0008. Ingest connection failure investigation

**Date**: 2026-12-05
**Status**: Root cause confirmed; environment correction pending

## Summary

A repository ingest request fails before a job is inserted or a Trigger.dev task
is started. The displayed stale-job cleanup SQL is the first database query in
`POST /api/ingest`; it fails because the app's `DATABASE_URL` host cannot be
resolved by Node in the tested environment. This is a connection configuration
failure, not evidence that the worker exceeded its 10-minute execution limit.

## Reported symptom

The UI shows “Indexing Failed” and an error containing the stale-job reaper
query and:

```text
timeout: Job exceeded 10 minute duration limit and was reaped.
```

## Reproduction and observations

1. Targeted the public repository `https://github.com/SteeveSticks/Repomind`.
2. Checked both configured database URLs without displaying credentials.
   - `DATABASE_URL` points to the Supabase direct host on port 5432. The system
     DNS resolver returns an AAAA record but no A record; Node's resolver
     returns `ENOTFOUND` for this hostname.
   - `DATABASE_URL_DIRECT` points to the Supabase pooler on port 6543. A
     read-only query succeeds through this URL.
3. Confirmed the repository's database configuration:
   - `lib/db.ts` prefers `DATABASE_URL` for the Next.js app.
   - `ingest/pipeline.py` prefers `DATABASE_URL_DIRECT` for the worker.
4. Sent `POST /api/ingest` to the local app. It returned HTTP 500 with the same
   stale-job update query shown in the report. The query fails before job
   insertion or worker dispatch.
5. Checked the reachable database before and after the request: there were no
   active jobs and no job for the target repository. No ingest task was
   launched by the failed API request.
6. To test the worker independently, inserted one guarded queued job through
   the reachable worker database URL and ran the supported Python entry point.
   The job succeeded with 257 chunks in about 41 seconds. The worker's
   `DATABASE_URL_DIRECT` connection therefore works for this repository.

## Findings

- The configured endpoints are reversed relative to the repository's expected
  contract: the app's `DATABASE_URL` is the direct endpoint, while the
  worker's `DATABASE_URL_DIRECT` is a pooler endpoint.
- The app error's SQL text identifies the failing query, but the underlying
  cause is hostname resolution for `DATABASE_URL`, not the query's 10-minute
  threshold.
- The worker can complete this repository well below the 10-minute limit when
  run independently using the currently configured worker URL.
- `trigger/ingest-repo.ts` sets `maxDuration: 600`, and the API stale-job
  reaper also uses a 10-minute threshold. Those limits are unrelated to this
  reproduction because the request never created a job or invoked the worker.
- No environment file or application source was changed during the
  investigation.

## Resolution criteria

- Set `DATABASE_URL` to a hostname that the Next.js Node runtime can resolve
  and connect to. The currently configured `DATABASE_URL_DIRECT` pooler
  endpoint was reachable and completed the worker run.
- Keep `DATABASE_URL_DIRECT` pointed at a worker-reachable PostgreSQL endpoint.
  The value tested here is a transaction-pooler endpoint despite the variable
  name; it completed this run successfully.
- Verify that `POST /api/ingest` returns HTTP 201, creates exactly one queued
  job, and that the job transitions to `succeeded` with a non-zero chunk count.
- Only investigate the Trigger.dev 10-minute execution limit if a job is
  successfully created and the worker itself remains active for that duration.

## Worker execution

The API reproduction did not launch the worker. A separate worker-level run
completed successfully: `SteeveSticks/Repomind`, 257 chunks, about 41 seconds.
