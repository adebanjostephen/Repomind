# RepoMind Fresh-Clone Environment Setup Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Document a reliable fresh-clone setup path that explains which RepoMind environment variables are needed, which are optional, and where to obtain credentials.

**Architecture:** Keep `.env.example` as the canonical variable-name/default reference and update the root README with the local and hosted setup flows. Local development uses Docker Postgres and Ollama by default; Voyage is needed for embeddings, while Groq and Trigger.dev are optional locally.

**Tech Stack:** Next.js 16, TypeScript, Docker Compose with pgvector/Postgres 16, Python 3.12 with uv, Voyage AI, Ollama, optional Groq and Trigger.dev.

**Spec:** Existing environment contract in `.env.example`, `lib/db.ts`, `lib/voyage.ts`, `lib/trigger.ts`, `app/api/ask/route.ts`, `ingest/pipeline.py`, and `trigger.config.ts`.

## Global Constraints

- Copy `.env.example` to `.env.local` for Next.js; never commit real secrets.
- Local Postgres URL: `postgresql://repomind:repomind@127.0.0.1:5432/repomind`.
- `VOYAGE_API_KEY` is required for embedding-backed ingest and questions.
- When `GROQ_API_KEY` is unset, chat uses Ollama at `http://127.0.0.1:11434` with model `qwen2.5-coder:7b`.
- Local ingest runs without `TRIGGER_SECRET_KEY`; production ingest requires Trigger.dev.
- `GITHUB_TOKEN` is optional for public repositories and needed for private-repository downloads.

## Review Focus

- Missing `VOYAGE_API_KEY`: document that embeddings fail; adding only a chat-provider key does not enable ingest or retrieval.
- No local `GROQ_API_KEY`: document Ollama as the fallback and its required local service/model.
- Public versus private GitHub repositories: document why a token is optional for public repositories and required for private downloads.
- Local versus production Trigger.dev: document local worker fallback and the production requirement for `TRIGGER_SECRET_KEY`.
- Pooled versus direct Postgres connection: document that the Python worker and migrations should use `DATABASE_URL_DIRECT` when using Neon.

---

### Task 1: Document fresh-clone environment setup

**Files:**
- Modify: `README.md`
- Reference: `.env.example`, `lib/db.ts`, `lib/voyage.ts`, `lib/trigger.ts`, `app/api/ask/route.ts`, `ingest/pipeline.py`, `trigger.config.ts`

**Interfaces:**
- Consumes: the existing variable names and defaults in `.env.example`.
- Produces: a README setup section that distinguishes local-required, local-optional, and production variables; links to the provider consoles for credential creation; explains where each variable is configured.

- [ ] **Step 1: Document the local prerequisites and startup sequence**

Include Node/npm, Docker Compose Postgres, Python/uv for ingest, `.env.local` creation, database migrations, and the development-server command. State that local DB credentials are the compose defaults, not an external API key.

- [ ] **Step 2: Explain credential acquisition and when each is needed**

Cover Voyage AI (`VOYAGE_API_KEY`, required for embeddings), Groq (`GROQ_API_KEY`, optional if using Ollama), GitHub (`GITHUB_TOKEN`, optional for public repositories and needed for private downloads), and Trigger.dev (`TRIGGER_SECRET_KEY`, optional for the local worker path but required for production ingest). Explain Neon pooled `DATABASE_URL` versus direct `DATABASE_URL_DIRECT` for hosted setup.

- [ ] **Step 3: Verify the README against the current code**

Run: `git diff --check`
Expected: no whitespace errors.

Check: compare every documented variable name and local default against `.env.example` and its consuming code; confirm the README does not instruct users to commit `.env.local` or paste a real key into source control.
