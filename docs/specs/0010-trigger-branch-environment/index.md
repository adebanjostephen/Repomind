# 0010. Production ingest rejected by Trigger.dev branch routing

**Date**: 2026-12-06
**Status**: Branch-routing cause identified; production key still needs
verification

## Summary

Production repository ingest fails while the Next.js app is trying to enqueue
the Trigger.dev task. Trigger.dev returns `No matching branch env` because the
request includes a branch name, but the environment selected by the Trigger.dev
API key has no matching child branch environment. The likely source of that
branch name is `VERCEL_GIT_COMMIT_REF`: the installed Trigger.dev SDK
automatically treats it as a preview branch, and Vercel exposes it at runtime
for production deployments as well as preview deployments.

This is not a Python worker, repository download, database connection, embedding,
or task-duration failure. The task is rejected before a Trigger.dev run is
created.

## Reported symptom

The production UI reports:

```text
Indexing Failed
No matching branch env
```

The exact error text is not defined in this repository. It is returned by
Trigger.dev's branch-environment credential resolution.

## Request and error path

1. `POST /api/ingest` inserts a queued `ingest_jobs` row before dispatching.
2. In production, `triggerIngestTask()` calls
   `tasks.trigger("ingest-repo", { jobId })` using `TRIGGER_SECRET_KEY`.
3. The installed Trigger.dev SDK resolves its branch in this order:
   configured `previewBranch`, `TRIGGER_PREVIEW_BRANCH`,
   `VERCEL_GIT_COMMIT_REF`, then a development-branch fallback.
4. When a branch is present, the SDK adds it as the `x-trigger-branch` request
   header.
5. Trigger.dev attempts to resolve that branch under the selected environment.
   When there is no corresponding child branch environment, its API responds
   with HTTP 401 and `No matching branch env`.
6. The app catches the dispatch error, marks the already-created job failed
   with a `trigger_failed:` prefix, and returns HTTP 500 with the original
   dispatch error. The UI displays that response error under “Indexing Failed”;
   it does not need to poll the failed job to show this message.

Relevant implementation:

- [`app/api/ingest/route.ts`](../../../app/api/ingest/route.ts) creates the job
  and records a task-dispatch failure.
- [`lib/trigger.ts`](../../../lib/trigger.ts) sends production repository
  ingests to Trigger.dev.
- [`trigger/ingest-repo.ts`](../../../trigger/ingest-repo.ts) is the task body;
  it cannot run until dispatch succeeds.
- [`components/chat/new-chat-canvas.tsx`](../../../components/chat/new-chat-canvas.tsx)
  renders the failed-job state.
- The installed SDK's branch selection is in
  `node_modules/@trigger.dev/core/dist/commonjs/v3/apiClientManager/index.js`;
  header construction is in
  `node_modules/@trigger.dev/core/dist/commonjs/v3/apiClient/index.js`.
  The project uses `@trigger.dev/sdk` 4.9.3.

The corresponding Trigger.dev server behavior is visible in
[bearerCredentials.ts](https://github.com/triggerdotdev/trigger.dev/blob/7e40289a7cfde2a391b487c0b22fedb3e5e46197/internal-packages/rbac/src/bearerCredentials.ts),
which returns this exact error when a branch is supplied but the expected
branch environment is absent. Trigger.dev's installed SDK docs describe
`TRIGGER_PREVIEW_BRANCH` as branch routing for Preview and named Development
branches in
[`apikeys.mdx`](../../../node_modules/@trigger.dev/sdk/docs/apikeys.mdx).
Vercel documents `VERCEL_GIT_COMMIT_REF` as the deployment's Git branch and
states that it is available at build and runtime:
[Vercel system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables).

## Root cause and confidence

**Confirmed by the error and upstream handling:** Trigger.dev received a branch
context that it could not resolve to a branch environment for the API key's
environment. This occurs at task enqueue time.

**Most likely production trigger:** the SDK's automatic fallback reads
`VERCEL_GIT_COMMIT_REF` without checking whether `VERCEL_ENV` is `preview`.
Consequently, a production deployment can forward its production tracking
branch as `x-trigger-branch`. Trigger.dev then interprets that value as a
branch-environment selection. If no child environment exists for that branch,
dispatch fails with the reported message. A non-empty `TRIGGER_PREVIEW_BRANCH`
would also take precedence and could produce the same result.

The production Vercel/Trigger.dev environment variables and request headers
were not inspected during this investigation. Therefore, the specific branch
name and whether the deployed key is a production or preview key remain to be
confirmed. The error itself establishes a branch-resolution failure, not which
of those configuration inputs supplied the branch.

## Additional configuration facts supplied on 2026-12-06

- The developer confirmed that `TRIGGER_PREVIEW_BRANCH` is unset in Vercel
  Production and that no Trigger.dev preview branch has been configured.
- The IDE selection exposed a local `.env` credential whose prefix is
  `tr_dev_sk_`. Trigger.dev documents this as a Development environment key,
  not a Production key. This does **not** prove that Vercel Production uses
  that same key; inspect only the key prefix in Vercel, never its value.
- The credential was pasted into the conversation and must be treated as
  compromised. Revoke it in Trigger.dev and replace it anywhere it was used.
  Its value is intentionally not recorded here.

Leaving `TRIGGER_PREVIEW_BRANCH` unset is the right production setting; do not
set it to `main` or another branch just to silence this error. The SDK still
falls back to `VERCEL_GIT_COMMIT_REF`, so an unset variable alone does not
prevent production branch routing.

## What this rules out

- The Python worker never starts, so its `DATABASE_URL_DIRECT`,
  `VOYAGE_API_KEY`, and `GITHUB_TOKEN` settings cannot cause this enqueue
  error.
- The worker's `maxDuration: 600`, GitHub fetch, and embedding pipeline are
  downstream and are not reached.
- The previous local database and worker-launch findings in
  [spec 0008](../0008-ingest-connection-investigation/index.md) and
  [spec 0009](../0009-trigger-ingest-dispatch/index.md) concern separate
  failure modes. They do not explain this exact Trigger.dev response.
- “Branch env” refers to Trigger.dev's branch environment resolution here; it
  is not itself evidence that a Vercel environment variable is missing.

## Recovery runbook

Follow these steps in order. Never paste API-key values into chat, tickets, or
logs.

1. **Revoke the exposed Development key.** In Trigger.dev, revoke the key
   whose prefix is `tr_dev_sk_`. If local development still needs a key,
   create a replacement Development key and update the local environment file
   that the app/Trigger CLI actually loads. Do not put that Development key in
   Vercel Production.
2. **Check the Production app key by prefix only.** In Vercel Project Settings
   → Environment Variables, inspect the Production `TRIGGER_SECRET_KEY`
   entry. If it is a Development (`tr_dev_sk_`) or Preview (`tr_preview_sk_`)
   key, replace it with a key created for the Trigger.dev Production
   environment (`tr_prod_sk_`). Confirm the Trigger.dev project is the project
   referenced by [`trigger.config.ts`](../../../trigger.config.ts). Do not
   reveal or log the full value.
3. **Stop the SDK from treating the Vercel production branch as a preview
   branch.** In [`lib/trigger.ts`](../../../lib/trigger.ts), configure the
   Trigger SDK before calling `tasks.trigger` so `previewBranch` is explicitly
   `""` when `VERCEL_ENV === "production"` and remains unset otherwise. The
   installed SDK treats an explicit empty configured branch as no branch; an
   undefined branch in Preview preserves its normal `VERCEL_GIT_COMMIT_REF`
   detection. Add a focused test that verifies no `x-trigger-branch` is sent
   for Production and that Preview still sends its branch. Do not rely on
   setting `TRIGGER_PREVIEW_BRANCH` to an empty Vercel environment variable:
   Production should not need branch routing at all.
4. **Deploy the task to Trigger.dev Production.** Verify that `ingest-repo` is
   present in the Production environment. If it is not, deploy the task bundle
   to `prod` using the project's documented CLI and a Production-scoped
   `TRIGGER_ACCESS_TOKEN` (for example,
   `npx trigger.dev@latest deploy --env prod`). Do not use the compromised
   Development key for this deployment.
5. **Set and redeploy the Vercel Production app.** Save the Production key as
   Vercel's Production `TRIGGER_SECRET_KEY`; leave `TRIGGER_PREVIEW_BRANCH`
   unset. Redeploy after both the credential and production-only branch
   suppression are in place, because existing deployments keep their prior
   environment and code.
6. **Run one controlled production ingest.** Confirm the request returns
   HTTP 201, a Trigger.dev Production run is created, and the database job
   reaches `running` then `succeeded`. If enqueue still fails, inspect the
   Trigger.dev API response/status and Vercel's non-secret environment names
   (`VERCEL_ENV`, `VERCEL_GIT_COMMIT_REF`); do not print secret values.
7. **Configure Preview separately only if needed.** Preview deployments need
   a Preview-scoped key and matching Trigger.dev preview branch environments.
   If preview branches are not configured, do not expect branch-targeted
   Preview dispatch to work yet; this is separate from Production recovery.

Setting `TRIGGER_PREVIEW_BRANCH` to the production Git branch or creating a
Trigger.dev preview branch named `main` is not the recommended fix. The
Production app should target the Production environment without a branch hint.

## Verification criteria

- A production ingest request no longer receives `No matching branch env`.
- A Trigger.dev `ingest-repo` run is created for the queued job.
- The database job transitions from `queued` to `running` and then
  `succeeded` (or reports a distinct worker-level failure).
- Production requests contain no `x-trigger-branch` header; Preview requests
  retain their intended branch routing when Preview is configured.
