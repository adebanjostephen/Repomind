import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { streamText } from "ai";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { metric } from "@vercel/functions";
import { db } from "@/lib/db";
import { askRateLimits, chats, citations, messages } from "@/db/schema";
import { getVoyageQueryEmbedding } from "@/lib/voyage";
import { getGroqModelName } from "@/lib/chat-model";
import {
  PromptTokenBudgetError,
  packRetrievedContext,
  type RetrievedChunk,
} from "@/lib/chat-token-budget";
import {
  reconcileChatTokenReservation,
  reserveChatTokens,
  type ReservationResult,
  type ReserveChatTokensOptions,
} from "@/lib/chat-token-reservations";
import { buildCitation } from "@/lib/citation";
import {
  applyCitationAnchors,
  selectAllCitations,
  selectEvidenceCitations,
  type CitationRange,
} from "@/lib/citation-selection";
import { classifyQuestion, type QuestionIntent } from "@/lib/question-intent";
import { rerankChunks } from "@/lib/retrieval-ranking";
import { buildRepositoryMap } from "@/lib/repo-map";

export const maxDuration = 60;

const MAX_INPUT_TOKENS = 5500;
const MAX_OUTPUT_TOKENS = 1000;
const GROQ_TPM_LIMIT = 8000;
const MAX_TOKEN_ADMISSION_WAIT_MS = 5000;

export async function POST(request: NextRequest) {
  const requestStartedAt = performance.now();
  try {
    const body = await request.json().catch(() => null);
    if (
      !body ||
      typeof body.sourceId !== "string" ||
      typeof body.message !== "string"
    ) {
      return NextResponse.json(
        { error: "sourceId and message are required fields." },
        { status: 400 },
      );
    }

    const { sourceId, message } = body;
    const trimmedMessage = message.trim();
    if (!trimmedMessage) {
      return NextResponse.json(
        { error: "Message cannot be empty." },
        { status: 400 },
      );
    }

    // Question Character Length Limit (1,500 chars in production)
    if (process.env.NODE_ENV === "production" && trimmedMessage.length > 1500) {
      return NextResponse.json(
        {
          error: `Question exceeds maximum allowed length of 1,500 characters (your question is ${trimmedMessage.length} characters).`,
        },
        { status: 400 },
      );
    }

    // IP Rate Limiting (20 asks per IP per hour on production)
    const clientIp =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "127.0.0.1";

    const now = new Date();
    const windowStart = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        now.getUTCHours(),
        0,
        0,
        0,
      ),
    );

    const rateLimitResult = await db
      .insert(askRateLimits)
      .values({
        ip: clientIp,
        windowStart,
        count: 1,
      })
      .onConflictDoUpdate({
        target: [askRateLimits.ip, askRateLimits.windowStart],
        set: { count: sql`${askRateLimits.count} + 1` },
      })
      .returning({ count: askRateLimits.count });

    const currentCount = rateLimitResult[0]?.count ?? 1;

    if (process.env.NODE_ENV === "production" && currentCount > 20) {
      const nextHour = new Date(windowStart.getTime() + 60 * 60 * 1000);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((nextHour.getTime() - Date.now()) / 1000),
      );

      return NextResponse.json(
        {
          error:
            "Hourly ask rate limit exceeded (20 questions per hour). Please try again later.",
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(retryAfterSeconds),
          },
        },
      );
    }

    // Check source existence
    const sourceResult = await db.execute(sql`
      SELECT id, kind, identity, origin_url, default_branch, commit_sha
      FROM sources
      WHERE id = ${sourceId}
      LIMIT 1
    `);

    if (sourceResult.rows.length === 0) {
      return NextResponse.json(
        { error: "Source repository or document not found." },
        { status: 404 },
      );
    }

    const source = sourceResult.rows[0] as {
      id: string;
      kind: string;
      identity: string;
      origin_url: string;
      default_branch: string | null;
      commit_sha: string | null;
    };

    // Check if source has completed ingest
    const jobCheck = await db.execute(sql`
      SELECT id
      FROM ingest_jobs
      WHERE source_id = ${sourceId} AND status = 'succeeded'
      LIMIT 1
    `);

    if (jobCheck.rows.length === 0) {
      return NextResponse.json(
        {
          error:
            "Document indexing has not succeeded yet. Please wait for indexing to complete.",
        },
        { status: 409 },
      );
    }

    const isUpload = source.kind === "upload";

    // Embed question with Voyage AI
    let queryEmbedding: number[];
    try {
      queryEmbedding = await getVoyageQueryEmbedding(trimmedMessage);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : "Failed to generate question embedding.";
      return NextResponse.json({ error: msg }, { status: 502 });
    }

    // Retrieve a wider pool for repositories so intent reranking can
    // promote overview/implementation chunks; uploads keep the top 8.
    const retrievalLimit = isUpload ? 8 : 24;
    const vectorLiteral = `[${queryEmbedding.join(",")}]`;
    const chunkResults = await db.execute(sql`
      SELECT path, start_line, end_line, text, anchor_label, anchor_line,
             (embedding <=> ${vectorLiteral}::vector) AS distance
      FROM chunks
      WHERE source_id = ${sourceId}
      ORDER BY distance ASC
      LIMIT ${retrievalLimit}
    `);

    type RetrievedChunkWithDistance = RetrievedChunk & { distance: number };

    const rawChunks = (chunkResults.rows ||
      []) as unknown as RetrievedChunkWithDistance[];

    let questionIntent: QuestionIntent | undefined;
    let retrievedChunks = rawChunks;
    if (!isUpload) {
      questionIntent = classifyQuestion(trimmedMessage);
      retrievedChunks = rerankChunks({
        chunks: rawChunks,
        question: trimmedMessage,
        intent: questionIntent,
      });
    }

    let repositoryMap = "";
    if (!isUpload && questionIntent === "overview") {
      const overviewCandidatesResult = await db.execute(sql`
        SELECT path, start_line, end_line, text, 1 AS distance
        FROM chunks
        WHERE source_id = ${sourceId}
          AND (
            lower(path) LIKE 'readme%'
            OR lower(path) LIKE 'docs/index%'
            OR lower(path) LIKE 'docs/readme%'
          )
        ORDER BY path
        LIMIT 4
      `);
      const overviewCandidates = (overviewCandidatesResult.rows ||
        []) as unknown as RetrievedChunkWithDistance[];
      const existingKeys = new Set(
        retrievedChunks.map((chunk) =>
          JSON.stringify([chunk.path, chunk.start_line, chunk.end_line]),
        ),
      );
      const newCandidates = overviewCandidates.filter(
        (chunk) =>
          !existingKeys.has(
            JSON.stringify([chunk.path, chunk.start_line, chunk.end_line]),
          ),
      );
      retrievedChunks = rerankChunks({
        chunks: [...retrievedChunks, ...newCandidates],
        question: trimmedMessage,
        intent: questionIntent,
      });

      const pathsResult = await db.execute(sql`
        SELECT DISTINCT path FROM chunks WHERE source_id = ${sourceId} ORDER BY path LIMIT 500
      `);
      const distinctPaths = (
        (pathsResult.rows || []) as unknown as Array<{ path: string }>
      ).map((row) => row.path);
      repositoryMap = buildRepositoryMap(distinctPaths);
    }

    const sourceTitle = isUpload
      ? source.origin_url || "Uploaded Document"
      : source.identity;
    const systemPrompt = isUpload
      ? `You are RepoMind, an AI assistant specialized in answering questions about uploaded documents and notes.
You are given the most relevant text chunks from the document '${sourceTitle}'.
Answer the user's question accurately, concisely, and directly, explaining where in the document things are described.
Ground your response in the provided document chunks. Refer to specific sections or lines where appropriate.`
      : `You are RepoMind, an AI assistant specialized in answering questions about code repositories.
You are given the most relevant code chunks from the repository '${source.identity}'.
Answer the user's question accurately, concisely, and directly, explaining where in the code things happen.
Ground your response in the provided code chunks. Refer to specific files and line numbers where appropriate.
Citation rules:
The repository context is numbered [1] through [n].
After each factual claim, cite the blocks you used, for example [1] or [2][5].
Cite only blocks that support the claim. Never invent block numbers.${repositoryMap ? `\n${repositoryMap}` : ""}`;

    let packedContext;
    try {
      packedContext = packRetrievedContext(
        systemPrompt,
        trimmedMessage,
        retrievedChunks,
        MAX_INPUT_TOKENS,
      );
    } catch (error) {
      if (error instanceof PromptTokenBudgetError) {
        return NextResponse.json(
          {
            error:
              "Your question is too large to fit within the chat context budget. Please shorten it and try again.",
          },
          { status: 413 },
        );
      }
      throw error;
    }

    const groqApiKey = process.env.GROQ_API_KEY;
    const provider = groqApiKey ? "groq" : "ollama";
    let model;
    let modelName: string;
    if (groqApiKey) {
      const groq = createGroq({ apiKey: groqApiKey });
      modelName = getGroqModelName(process.env.GROQ_MODEL);
      model = groq(modelName);
    } else {
      const baseURL =
        (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434") + "/v1";
      const ollama = createOpenAI({
        baseURL,
        apiKey: "ollama",
      });
      modelName = process.env.OLLAMA_MODEL || "qwen2.5-coder:7b";
      model = ollama(modelName);
    }

    if (questionIntent) {
      metric("chat.question_intent", 1, { provider, intent: questionIntent });
    }
    metric("chat.prompt_tokens", packedContext.estimatedInputTokens, {
      provider,
    });
    metric("chat.context_chunks_included", packedContext.chunks.length, {
      provider,
    });
    metric("chat.context_chunks_skipped", packedContext.skippedChunkCount, {
      provider,
    });

    let reservationId: string | undefined;
    if (provider === "groq") {
      const reservedTokens =
        packedContext.estimatedInputTokens + MAX_OUTPUT_TOKENS;
      const admission = await reserveWithinWait({
        model: modelName,
        reservedTokens,
        limit: GROQ_TPM_LIMIT,
      });

      metric("chat.token_reservations", 1, {
        provider,
        outcome: admission.result.admitted
          ? admission.waitMs > 0
            ? "admitted_after_wait"
            : "admitted"
          : "rejected",
      });
      metric("chat.admission_wait_ms", admission.waitMs, {
        provider,
        outcome: admission.result.admitted ? "admitted" : "rejected",
      });
      if (admission.result.admitted) {
        reservationId = admission.result.id;
        metric("chat.reserved_tokens", reservedTokens, { provider });
      }

      if (!admission.result.admitted) {
        metric("chat.request.outcome", 1, {
          provider,
          outcome: "capacity_rejected",
        });
        metric(
          "chat.request.duration_ms",
          performance.now() - requestStartedAt,
          { provider, outcome: "capacity_rejected" },
        );
        return NextResponse.json(
          {
            error:
              "The chat service is busy. Please retry after the indicated delay.",
          },
          {
            status: 429,
            headers: {
              "Retry-After": String(admission.result.retryAfterSeconds),
            },
          },
        );
      }

    }

    const chatResult = await db
      .insert(chats)
      .values({ sourceId })
      .onConflictDoUpdate({
        target: chats.sourceId,
        set: { updatedAt: new Date() },
      })
      .returning({ id: chats.id });
    const chatId = chatResult[0].id;

    await db.insert(messages).values({
      chatId,
      role: "user",
      content: trimmedMessage,
    });

    const persistAssistantMessage = async (
      answer: string,
      selectedRanges: CitationRange[],
    ) => {
      try {
        const [assistantMsg] = await db
          .insert(messages)
          .values({
            chatId,
            role: "assistant",
            content: answer,
          })
          .returning({ id: messages.id });

        if (selectedRanges.length > 0 && assistantMsg?.id) {
          await db.insert(citations).values(
            selectedRanges.map((range) => ({
              messageId: assistantMsg.id,
              path: range.path,
              startLine: range.startLine,
              endLine: range.endLine,
              blockIndices: range.blockIndices,
              symbol: range.symbol ?? null,
              commitSha: source.commit_sha,
            })),
          );
        }
      } catch (persistError) {
        const errorName =
          persistError instanceof Error ? persistError.name : "UnknownError";
        console.error("Failed to persist assistant message/citations.", {
          errorName,
        });
      }
    };

    const streamResult = streamText({
      model,
      system: systemPrompt,
      prompt: packedContext.userPrompt,
      ...(provider === "groq"
        ? { maxOutputTokens: MAX_OUTPUT_TOKENS }
        : {}),
      onFinish: async ({ usage, response }) => {
        const actualTokens =
          usage.inputTokens !== undefined &&
          usage.outputTokens !== undefined
            ? usage.inputTokens + usage.outputTokens
            : undefined;
        const outcome =
          actualTokens === undefined ? "usage_unknown" : "success";

        metric("chat.request.outcome", 1, { provider, outcome });
        metric("chat.request.duration_ms", performance.now() - requestStartedAt, {
          provider,
          outcome,
        });

        if (actualTokens !== undefined) {
          metric("chat.actual_tokens", actualTokens, { provider });
        }

        const remainingTokens = readNumericHeader(
          response?.headers,
          "x-ratelimit-remaining-tokens",
        );
        if (remainingTokens !== undefined) {
          metric("chat.provider_remaining_tokens", remainingTokens, {
            provider,
          });
        }
        const tokenResetMs = readDurationHeader(
          response?.headers,
          "x-ratelimit-reset-tokens",
        );
        if (tokenResetMs !== undefined) {
          metric("chat.provider_token_reset_ms", tokenResetMs, { provider });
        }

        if (reservationId && actualTokens !== undefined) {
          try {
            await reconcileChatTokenReservation(reservationId, actualTokens);
          } catch (error) {
            const errorName =
              error instanceof Error ? error.name : "UnknownError";
            console.error("Failed to reconcile chat token reservation.", {
              errorName,
            });
          }
        }
      },
    });

    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        try {
          let answer = "";
          for await (const chunk of streamResult.textStream) {
            answer += chunk;
            controller.enqueue(encoder.encode(`0:${JSON.stringify(chunk)}\n`));
          }

          let ranges = isUpload
            ? selectAllCitations(packedContext.chunks)
            : selectEvidenceCitations({
                answer,
                chunks: packedContext.chunks,
              });
          if (source.kind === "github_repo") {
            ranges = applyCitationAnchors(ranges, packedContext.chunks);
          }
          const formattedCitations = ranges.map((range) =>
            buildCitation({
              sourceId: source.id,
              sourceKind: source.kind,
              identity: source.identity,
              path: range.path,
              startLine: range.startLine,
              endLine: range.endLine,
              blockIndices: range.blockIndices,
              symbol: range.symbol,
              defaultBranch: source.default_branch,
              commitSha: source.commit_sha,
            }),
          );

          metric("chat.citations_selected", formattedCitations.length, {
            provider,
          });

          await persistAssistantMessage(answer, ranges);

          const citationsLine = `2:${JSON.stringify([{ type: "citations", citations: formattedCitations }])}\n`;
          controller.enqueue(encoder.encode(citationsLine));
          controller.close();
        } catch (error) {
          metric("chat.request.outcome", 1, { provider, outcome: "error" });
          metric(
            "chat.request.duration_ms",
            performance.now() - requestStartedAt,
            { provider, outcome: "error" },
          );
          controller.error(error);
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Transfer-Encoding": "chunked",
      },
    });
  } catch (err: unknown) {
    const provider = process.env.GROQ_API_KEY ? "groq" : "ollama";
    metric("chat.request.outcome", 1, { provider, outcome: "error" });
    metric("chat.request.duration_ms", performance.now() - requestStartedAt, {
      provider,
      outcome: "error",
    });
    const errorMsg =
      err instanceof Error ? err.message : "An unexpected error occurred.";
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

async function reserveWithinWait(
  options: ReserveChatTokensOptions,
): Promise<{ result: ReservationResult; waitMs: number }> {
  const startedAt = Date.now();
  const deadline = startedAt + MAX_TOKEN_ADMISSION_WAIT_MS;
  let result = await reserveChatTokens(options);

  while (!result.admitted) {
    const remainingMs = deadline - Date.now();
    const retryDelayMs = result.retryAfterSeconds * 1000;
    if (remainingMs <= 0 || retryDelayMs >= remainingMs) break;

    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    if (Date.now() >= deadline) break;
    result = await reserveChatTokens(options);
  }

  return { result, waitMs: Date.now() - startedAt };
}

function readNumericHeader(
  headers: Record<string, string> | undefined,
  headerName: string,
): number | undefined {
  const value = readHeader(headers, headerName);
  if (value === undefined || value.trim() === "") return undefined;

  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function readDurationHeader(
  headers: Record<string, string> | undefined,
  headerName: string,
): number | undefined {
  const value = readHeader(headers, headerName)?.trim();
  if (!value) return undefined;

  const parts = Array.from(value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/gi));
  if (parts.length === 0 || parts.map((part) => part[0]).join("") !== value) {
    return undefined;
  }

  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const durationMs = parts.reduce(
    (total, part) =>
      total + Number(part[1]) * multipliers[part[2].toLowerCase()],
    0,
  );
  return Number.isFinite(durationMs) ? durationMs : undefined;
}

function readHeader(
  headers: Record<string, string> | undefined,
  headerName: string,
): string | undefined {
  const entry = Object.entries(headers ?? {}).find(
    ([name]) => name.toLowerCase() === headerName,
  );
  return entry?.[1];
}
