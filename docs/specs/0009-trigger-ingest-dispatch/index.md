# 0009. Trigger.dev ingest dispatch and worker environment

**Date**: 2026-12-05
**Status**: Verified locally

## Summary

Repository ingest reached `queued` without progressing because the local app
and Trigger.dev worker were not using the same launch configuration. In local
development, `TRIGGER_DEV_DEV=true` is required to send work to Trigger.dev.
The Trigger CLI also defaults to `.env`, not `.env.local`; without an explicit
env-file option, its Python task received an unreachable database host.

The stale-job reaper was only cleaning up these orphaned queued rows. It was
not the cause of the worker failure.

## Findings

1. The Next.js app was running with `next dev`. Its dispatcher sends jobs to
   Trigger.dev in development only when `TRIGGER_DEV_DEV=true`; otherwise it
   starts the local `uv` fallback. At the first reproduction, `uv` was not on
   `PATH`, and that detached spawn was not reported back to the API. The API
   returned `201 queued`, but no Trigger run appeared.
2. A later API request with Trigger dispatch enabled created a Trigger run.
   The run started, but Python failed in `get_db_connection()` before it could
   mark the database job `running`. Its error was a DNS lookup failure for the
   old direct Supabase host on port 5432, so the job row remained `queued`.
3. The current `.env.local` pooler endpoint connected successfully from the
   app and from the Python worker when invoked directly.
4. The running Trigger CLI had been started without an env-file argument. The
   Trigger CLI defaults to `.env`; it does not automatically use Next.js's
   `.env.local`. Starting it with `--env-file .env.local` supplied the
   reachable worker database URL.

## Resolution

For local development:

- Set `TRIGGER_DEV_DEV=true` in `.env.local` and restart `next dev` so it loads
  the setting.
- Start the Trigger worker with
  `npx trigger.dev@latest dev start --env-file .env.local`.
- Keep the worker's `DATABASE_URL_DIRECT` pointed at a database endpoint
  reachable from this machine.

The local Trigger CLI and task runner must be restarted after changing the
worker environment. Production deployments should configure the corresponding
database and provider variables in the Trigger.dev project environment rather
than relying on a local env file.

The local worker command is documented in [README.md](../../../README.md).

## Verification

- `POST /api/ingest` created job
  `4ce404c0-ac62-4bb7-b930-ae6cc2b552db`.
- The first Trigger run,
  `run_06h4fu2c2lhk8gag68je5hbva2`, failed on the stale database hostname.
- After restarting the Trigger CLI with `.env.local`, replay
  `run_06h4fvb46o34j08tvj6pm7l3a2` completed successfully in under four
  minutes.
- The database job finished as `succeeded` with 257 chunks and no error.
- A separate direct-worker run also succeeded with 257 chunks, confirming the
  Python ingest pipeline and database writes work with the current endpoint.
