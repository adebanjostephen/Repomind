# 0011. Chat prompt and Groq token budget

**Date**: 2026-12-07  
**Status**: Proposed

## Implementation notes

The local implementation uses a 5,500-token input prompt ceiling and reserves
up to 1,000 output tokens per Groq request (6,500 tokens maximum per request).
Admission retries for up to five seconds before returning a retryable `429`.
The shared reservation ledger is introduced by migration
`0004_shiny_the_hunter.sql`.

The route packing, admission, usage reconciliation, prompt-history exclusion,
and telemetry tests pass locally (21 focused tests). ESLint, TypeScript, and
`git diff --check` pass for the implementation. The full Vitest suite has 34
passing tests; the existing PDF upload E2E test fails because the local
database reports an active ingest job (`409 active_job_running`).

The migration has not been applied to the deployment database, and no live
Groq request has been verified. Keep this spec Proposed until both deployment
checks are completed.

## Summary

RepoMind's deployed chat uses Groq's `openai/gpt-oss-120b` on the free tier,
whose reported limit is 8,000 tokens per minute (TPM). One ask failed because
its request was estimated at 14,001 tokens. The goal is to preserve useful,
cited answers while ensuring RepoMind does not send an oversized prompt or
overrun the shared provider quota under concurrent users.

The route currently retrieves the top 8 chunks and sends every retrieved
chunk's full text to the model. The same route accepts and sends only the
latest `message`; it does not fetch prior messages from the database or include
them in the prompt. Messages are persisted for display, but there is no model
history to trim today.

## Findings

- The 8,000 TPM allowance is organization-wide, not per user. Per-IP request
  limits do not protect the shared token quota when several users ask at once.
- A fixed top-k reduction is not a reliable token bound: even one large chunk
  can exceed the remaining budget.
- Input prompt size and generated output both consume the available token
  budget. The route currently does not set an explicit output-token ceiling.
- The route creates citation data and persists citation rows from the retrieved
  set. If some retrieved chunks are excluded from the prompt, citations must be
  restricted to the chunks actually sent to the model.
- The route's Groq default is now `openai/gpt-oss-120b`. An explicit
  `GROQ_MODEL` environment value continues to override that default.

## Requirements

- **AC-1**: When `GROQ_API_KEY` is configured and `GROQ_MODEL` is unset, chat
  uses `openai/gpt-oss-120b`. A configured model override remains supported.
- **AC-2**: The route may retrieve 8 chunks as candidates, but only sends
  context that fits a model-aware prompt budget. Count the system prompt,
  question, chunk labels, and chunk text together.
- **AC-3**: The answer has an explicit maximum output-token budget. Input plus
  reserved output tokens for one request must fit the per-request budget.
- **AC-4**: Concurrent asks share a deployment-wide, model-specific token
  budget. Admission control reserves estimated input plus maximum output
  tokens atomically before calling Groq.
- **AC-5**: If the budget is temporarily full, wait for capacity when possible;
  otherwise return a retryable rate-limit response with `Retry-After`, rather
  than sending a request that predictably receives a Groq 429.
- **AC-6**: Only chunks actually included in the prompt are sent as citations
  and persisted as citations for the assistant message.
- **AC-7**: Usage telemetry records safe counts only (estimated input,
  reserved output, actual usage, included/skipped chunk counts, and provider
  remaining/reset headers when available). Never log repository text, prompts,
  credentials, or raw provider response bodies.
- **AC-8**: Prior turns are not added to the prompt as part of this change.
  Any future conversation-history feature must count recent turns within the
  same prompt budget and summarize or omit older turns.

## Decision

Use **token-budgeted retrieval packing plus shared token-aware admission
control**. Keep the 8 nearest chunks as the retrieval candidate set to preserve
recall. Pack the highest-ranked candidates in relevance order, using a
tokenizer compatible with `openai/gpt-oss-120b`, until the input budget is
reached. Split a candidate only on line boundaries when needed to fit; update
its cited line range to match the included excerpt. Exclude unused candidates
from both streamed citations and persisted citations.

Start with a per-request ceiling of approximately 6,500 reserved tokens:
about 5,500 for the full input prompt and 1,000 for output. This prevents one
ask from consuming almost twice the entire minute's quota while leaving room
for other asks in that minute. Use a deployment-wide rolling 60-second
reservation ledger against the observed 8,000 TPM limit; do not add a separate
per-user token quota. Requests that do not fit wait for capacity instead of
being rejected immediately. Calibrate estimates against `streamText` usage and
Groq rate-limit headers, and apply configurable headroom only for measured
estimation variance or traffic outside RepoMind. If the Groq organization is
shared with other workloads, their usage must also be included or the
organization must be dedicated to RepoMind; RepoMind cannot otherwise account
for their token consumption.

The rolling budget must be shared across serverless instances, not kept in
process memory. Store reservations in Postgres and serialize concurrent
reservations in a transaction. Reserve prompt estimate plus configured output
maximum; after the model finishes, reconcile with actual input/output usage and
retain the actual usage in the rolling window. If usage is unknown after a
provider failure, keep the reservation until it expires rather than assuming
the provider consumed nothing. Requests that cannot reserve capacity should
wait only within the route's available execution time, then return a clear
retryable response.

## Approaches considered

1. **Lower the retrieval count (for example, top 4).** Easy, but does not bound
   prompt size and may discard relevant evidence. Rejected as the only fix.
2. **Truncate chunks by character count.** Simple, but characters do not map
   reliably to tokens and naive truncation can break code and citations.
   Rejected.
3. **Token-aware packing and shared TPM admission control.** Bounds each
   prompt, preserves the most relevant chunks, and accounts for concurrent
   users against the organization quota. Chosen because it addresses both the
   observed oversized request and aggregate TPM usage.

## Prompt and quota flow

1. Retrieve the existing top 8 candidates ordered by vector similarity.
2. Assemble the system prompt and latest question, then calculate their token
   cost with the same model-compatible tokenizer used for candidate packing.
3. Add candidates in relevance order within the input budget. Include chunk
   path and line metadata; when splitting is necessary, split by lines and
   record the exact included line range.
4. Reserve estimated input plus the explicit output maximum against the shared
   rolling token budget. Do not call Groq unless the reservation succeeds.
5. Stream the answer and send/persist citations only for packed context.
6. Reconcile the reservation with actual usage and provider rate-limit
   headers. Log safe token and chunk counts for subsequent budget tuning.

## Data model sketch

Add a small `ask_token_reservations` table for provider/model, reserved token
count, actual token count when known, creation time, and expiration time.
Transactions must serialize budget claims for the same provider/model, count
reservations in the preceding 60 seconds, and prevent concurrent requests from
independently spending the same remaining capacity. Expired rows can be cleaned
up opportunistically or by a scheduled cleanup.

The existing per-IP `ask_rate_limits` table remains responsible for hourly
request limits; it is not a substitute for shared token accounting.

## Security and privacy

- No new provider or provider credential is introduced.
- Do not add retrieved source text, message content, prompt text, or secrets to
  logs or token-reservation rows.
- User-facing errors should explain that the service is busy and when to retry,
  without exposing provider payloads or credentials.

## Critical test scenarios

- No `GROQ_MODEL` override selects `openai/gpt-oss-120b`; a configured override
  is honored.
- The prompt packer respects the combined system/question/chunk token budget,
  keeps higher-ranked context first, and handles a single oversized chunk
  without exceeding the budget.
- Citations and persisted citation rows contain only the exact context chunks
  and line ranges sent to the model.
- Concurrent reservations cannot exceed the configured shared rolling budget,
  including requests from separate application instances.
- A full budget waits/retries within the allowed time, then responds with a
  retry hint without calling the provider.
- Successful requests reconcile estimated reservations with actual usage;
  unknown usage remains reserved until expiration.
- A multi-turn conversation does not add stored older messages to the model
  prompt.

## References

- Current ask implementation: [`app/api/ask/route.ts`](../../../app/api/ask/route.ts)
- Chat and persistence model: [`db/schema.ts`](../../../db/schema.ts)
- Existing ask behavior: [spec 0004](../0004-ask-public-repo/index.md)
- Groq's organization-level rate limits and response headers:
  <https://console.groq.com/docs/rate-limits>
