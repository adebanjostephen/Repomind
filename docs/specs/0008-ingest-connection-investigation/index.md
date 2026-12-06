# 0008. Ingest connection failure investigation

**Date**: 2026-12-05
**Status**: Initial database connection issue resolved locally; follow-up dispatch findings are in [spec 0009](../0009-trigger-ingest-dispatch/index.md)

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

- The app uses `DATABASE_URL`; the worker prefers `DATABASE_URL_DIRECT`.
  Connection type is determined by the URL value, not by the variable name.
- At the first investigation, the app's `DATABASE_URL` held the direct host
  that Node could not resolve, while `DATABASE_URL_DIRECT` held the reachable
  pooler endpoint used by the successful worker run.
- The app error's SQL text identifies the failing query, but the underlying
  cause is hostname resolution for `DATABASE_URL`, not the query's 10-minute
  threshold.
- The worker can complete this repository well below the 10-minute limit when
  run independently using the currently configured worker URL.
- With the later `.env.local` values, a fresh process can connect through both
  URLs and execute the `/api/sources` query. The running Next.js server predates
  those values and therefore must be restarted before its API results can
  verify the new settings.
- `trigger/ingest-repo.ts` sets `maxDuration: 600`, and the API stale-job
  reaper also uses a 10-minute threshold. Those limits are unrelated to this
  reproduction because the request never created a job or invoked the worker.
- No environment file or application source was changed by the assistant.

## Follow-up: changed local database settings

After the first investigation, the developer changed `.env.local` and reported
that both routes still returned 500.

1. The updated `DATABASE_URL` and `DATABASE_URL_DIRECT` both point to the same
   Supabase pooler host on port 6543. The credentials are intentionally not
   recorded here.
2. Fresh Node processes connected successfully using both variables. Running
   the exact read-only query used by `/api/sources` succeeded with each.
3. The existing Next.js server process started at 19:54 local time, before
   `.env.local` was last modified at 20:39. Its requests still return 500 for
   both `/api/ingest` and `/api/sources`. This process has not loaded the
   updated settings.
4. At that follow-up check, the database reached by the updated URLs contained
   zero ingest jobs and zero sources; the earlier successful worker test job
   was absent. The endpoint/credentials may have selected a different project
   or branch, or that database may have been reset.

## Resolution criteria

- Set `DATABASE_URL` to an endpoint reachable from the Next.js app and
  `DATABASE_URL_DIRECT` to an endpoint reachable from the worker. The current
  pooler endpoint connected successfully from fresh processes for both roles.
- Restart the local Next.js server after changing `.env.local`, then verify
  `GET /api/sources` returns HTTP 200.
- Verify that `POST /api/ingest` returns HTTP 201, creates exactly one queued
  job, and that the job transitions to `succeeded` with a non-zero chunk count.
- Confirm the app and worker connection strings target the same intended
  Supabase project/branch; the host and database name alone do not prove this.
- Only investigate the Trigger.dev 10-minute execution limit if a job is
  successfully created and the worker itself remains active for that duration.

## Worker execution

The API reproduction did not launch the worker. A separate worker-level run
completed successfully: `SteeveSticks/Repomind`, 257 chunks, about 41 seconds.
