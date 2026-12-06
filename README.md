This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Local development setup

The canonical list of environment variables is `.env.example`.

### Prerequisites

- Node.js and npm
- Docker with Docker Compose
- Python 3.12 and [uv](https://docs.astral.sh/uv/) for the ingest worker
- A [Voyage AI](https://www.voyageai.com/) API key
- Ollama for the local chat fallback, or a Groq API key

The local database, ingest worker, and Next.js app run with Docker Compose
Postgres and `.env.local`. Optional provider credentials are not required for
basic local Postgres setup.

### Create the local environment

From a fresh clone:

```bash
npm install
docker compose up -d
cp .env.example .env.local
npm run db:migrate
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Keep `.env.local` out of
git; never paste a real key or secret into source control.

For the Docker Compose database, set the database values in `.env.local` as:

```dotenv
DATABASE_URL=postgresql://repomind:repomind@127.0.0.1:5432/repomind
DATABASE_URL_DIRECT=postgresql://repomind:repomind@127.0.0.1:5432/repomind
```

These are the compose defaults for the local Postgres service, not API keys.

### Credentials and optional services

- **Voyage AI — `VOYAGE_API_KEY` (required for embeddings)**: create an API key
  in the [Voyage AI dashboard](https://dash.voyageai.com/). Voyage API key
  setup documentation is available in the
  [official API key guide](https://docs.voyageai.com/docs/api-key-and-installation).
- **Groq — `GROQ_API_KEY` (optional locally)**: create an API key in the
  [Groq Console](https://console.groq.com/keys). When this key is unset, local
  chat falls back to Ollama. `GROQ_MODEL` has a local default of
  `llama-3.3-70b-versatile`.
- **Ollama (local chat fallback)**: install Ollama from the
  [official download page](https://ollama.com/download) and install/run a model
  such as `qwen2.5-coder:7b`. The defaults are
  `OLLAMA_BASE_URL=http://127.0.0.1:11434` and
  `OLLAMA_MODEL=qwen2.5-coder:7b`.
- **GitHub — `GITHUB_TOKEN` (optional for public repositories)**: public
  repositories can be downloaded without a token. Create a token in
  [GitHub Developer Settings](https://github.com/settings/personal-access-tokens)
  and add it to `.env.local` for local private-repository downloads. For hosted
  ingest, configure it in the Trigger.dev environment.
- **Trigger.dev — `TRIGGER_SECRET_KEY` (optional for local worker path)**:
  create or select a project and API key in the
  [Trigger.dev dashboard](https://cloud.trigger.dev/). A key alone does not
  route local ingest through Trigger.dev: set `TRIGGER_DEV_DEV=true` alongside
  the development key in `.env.local`, then start the local worker with
  `npx trigger.dev@latest dev start --env-file .env.local`. The CLI defaults
  to `.env`, so pass `.env.local` explicitly when that is where the worker's
  database and provider credentials are configured. Without both the key and
  flag, local ingest uses the direct Python fallback
  (`uv run --directory ingest python main.py`). Production ingest uses
  Trigger.dev and requires `TRIGGER_SECRET_KEY`.

### Hosted and production setup

For hosted PostgreSQL, use a Neon project. Configure a pooled
`DATABASE_URL` for Next.js and a direct, non-pooled `DATABASE_URL_DIRECT` for
the Python ingest worker and Drizzle migrations. Create and manage database
connection strings in the
[Neon Console](https://console.neon.tech/); Neon also documents
[pooled and direct connections](https://neon.com/docs/connect/connection-pooling).

Configure production environment variables separately in Vercel and
Trigger.dev:

- In [Vercel Project Settings → Environment Variables](https://vercel.com/docs/project-configuration/environment-variables),
  set hosted `DATABASE_URL`, `DATABASE_URL_DIRECT`, `VOYAGE_API_KEY`,
  `GROQ_API_KEY` when used, and `TRIGGER_SECRET_KEY` for production ingest.
- In the [Trigger.dev dashboard](https://cloud.trigger.dev/), configure the
  Trigger.dev project environment and secrets required by hosted tasks. Use the
  production key in Vercel; the Trigger.dev environment owns its own copy of
  task variables such as `DATABASE_URL_DIRECT`, `DATABASE_URL`,
  `VOYAGE_API_KEY`, and `GITHUB_TOKEN` (for private repository downloads).

Do not commit production secrets or share Vercel and Trigger.dev copies of
them through git.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
