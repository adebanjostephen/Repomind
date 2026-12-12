// SQL names are the contract. The Python worker copies table and column
// names from this file, not from TypeScript property names.

import { sql } from "drizzle-orm";
import {
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const sources = pgTable(
  "sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    identity: text("identity").notNull(),
    originUrl: text("origin_url").notNull(),
    ownerUserId: uuid("owner_user_id"),
    defaultBranch: text("default_branch"),
    commitSha: text("commit_sha"),
    indexedAt: timestamp("indexed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("sources_kind_check", sql`${table.kind} IN ('github_repo', 'upload')`),
    unique("sources_kind_identity_key").on(table.kind, table.identity),
  ],
);

export const sourceFiles = pgTable(
  "source_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .unique()
      .references(() => sources.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    rawText: text("raw_text"),
    fileData: bytea("file_data"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);

export const ingestJobs = pgTable(
  "ingest_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull().default("github_repo"),
    repoUrl: text("repo_url"),
    status: text("status").notNull(),
    error: text("error"),
    sourceId: uuid("source_id").references(() => sources.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    check("ingest_jobs_kind_check", sql`${table.kind} IN ('github_repo', 'upload')`),
    check(
      "ingest_jobs_status_check",
      sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed')`,
    ),
    uniqueIndex("ingest_jobs_one_active")
      .using("btree", sql`(true)`)
      .where(sql`${table.status} IN ('queued', 'running')`),
  ],
);

export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => ingestJobs.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    anchorLabel: text("anchor_label"),
    anchorLine: integer("anchor_line"),
  },
  (table) => [
    index("chunks_source_id_idx").on(table.sourceId),
    index("chunks_embedding_hnsw").using(
      "hnsw",
      table.embedding.op("vector_cosine_ops"),
    ),
  ],
);

export const chats = pgTable("chats", {
  id: uuid("id").primaryKey().defaultRandom(),
  sourceId: uuid("source_id")
    .notNull()
    .unique()
    .references(() => sources.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("messages_role_check", sql`${table.role} IN ('user', 'assistant')`),
    index("messages_chat_id_created_at_idx").on(table.chatId, table.createdAt),
  ],
);

export const citations = pgTable("citations", {
  id: uuid("id").primaryKey().defaultRandom(),
  messageId: uuid("message_id")
    .notNull()
    .references(() => messages.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  startLine: integer("start_line").notNull(),
  endLine: integer("end_line").notNull(),
  blockIndices: integer("block_indices").array(),
  commitSha: text("commit_sha"),
  symbol: text("symbol"),
});

export const askRateLimits = pgTable(
  "ask_rate_limits",
  {
    ip: text("ip").notNull(),
    windowStart: timestamp("window_start", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    count: integer("count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ip, table.windowStart] })],
);

export const askTokenReservations = pgTable(
  "ask_token_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    model: text("model").notNull(),
    reservedTokens: integer("reserved_tokens").notNull(),
    actualTokens: integer("actual_tokens"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" })
      .notNull(),
  },
  (table) => [
    check(
      "ask_token_reservations_reserved_tokens_positive",
      sql`${table.reservedTokens} > 0`,
    ),
    check(
      "ask_token_reservations_actual_tokens_nonnegative",
      sql`${table.actualTokens} IS NULL OR ${table.actualTokens} >= 0`,
    ),
    index("ask_token_reservations_model_expires_idx").on(
      table.model,
      table.expiresAt,
    ),
  ],
);

export const ingestRateLimits = pgTable(
  "ingest_rate_limits",
  {
    ip: text("ip").notNull(),
    windowStart: timestamp("window_start", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    count: integer("count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ip, table.windowStart] })],
);

