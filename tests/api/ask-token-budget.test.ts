import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/ask/route";
import { askRateLimits, chats, citations, messages } from "@/db/schema";

interface StreamTextCall {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  onFinish: (event: {
    text: string;
    usage: {
      inputTokens?: number;
      outputTokens?: number;
    };
    response?: { headers?: Record<string, string> };
  }) => Promise<void>;
}

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  insert: vi.fn(),
  select: vi.fn(),
  streamText: vi.fn(),
  createGroq: vi.fn(),
  createOpenAI: vi.fn(),
  getVoyageQueryEmbedding: vi.fn(),
  reserveChatTokens: vi.fn(),
  reconcileChatTokenReservation: vi.fn(),
  metric: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    execute: mocks.execute,
    insert: mocks.insert,
    select: mocks.select,
  },
}));
vi.mock("ai", () => ({ streamText: mocks.streamText }));
vi.mock("@ai-sdk/groq", () => ({ createGroq: mocks.createGroq }));
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: mocks.createOpenAI }));
vi.mock("@/lib/voyage", () => ({
  getVoyageQueryEmbedding: mocks.getVoyageQueryEmbedding,
}));
vi.mock("@/lib/chat-token-reservations", () => ({
  reserveChatTokens: mocks.reserveChatTokens,
  reconcileChatTokenReservation: mocks.reconcileChatTokenReservation,
}));
vi.mock("@vercel/functions", () => ({ metric: mocks.metric }));

const insertedValues: Array<{ table: unknown; value: unknown }> = [];
let latestStreamCall: StreamTextCall | undefined;

function createInsertBuilder(table: unknown) {
  let value: unknown;
  const builder = {
    values: vi.fn((nextValue: unknown) => {
      value = nextValue;
      insertedValues.push({ table, value });
      return builder;
    }),
    onConflictDoUpdate: vi.fn(() => builder),
    returning: vi.fn(async () => {
      if (table === askRateLimits) return [{ count: 1 }];
      if (table === chats) return [{ id: "chat-id" }];
      if (table === messages && (value as { role?: string }).role === "assistant") {
        return [{ id: "assistant-message-id" }];
      }
      return [];
    }),
    then: (
      onfulfilled?: (value: undefined) => unknown,
      onrejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(undefined).then(onfulfilled, onrejected),
  };
  return builder;
}

function configureRouteMocks() {
  insertedValues.length = 0;
  latestStreamCall = undefined;

  mocks.execute
    .mockReset()
    .mockResolvedValueOnce({
      rows: [
        {
          id: "source-id",
          kind: "github_repo",
          identity: "owner/repo",
          origin_url: "https://github.com/owner/repo",
          default_branch: "main",
          commit_sha: "abc123",
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
    .mockResolvedValueOnce({
      rows: Array.from({ length: 8 }, (_, index) => ({
        path: `src/file-${index}.ts`,
        start_line: 1,
        end_line: 1,
        text: Array.from({ length: 1000 }, () => "value").join(" "),
        distance: index,
      })),
    })
    .mockResolvedValue({ rows: [] });

  mocks.insert.mockReset().mockImplementation((table: unknown) =>
    createInsertBuilder(table),
  );
  mocks.select.mockReset().mockReturnValue({
    from: vi.fn().mockResolvedValue([
      { role: "assistant", content: "OLD STORED TURN SHOULD NOT BE INCLUDED" },
    ]),
  });
  mocks.getVoyageQueryEmbedding.mockReset().mockResolvedValue([0.1, 0.2]);
  mocks.reserveChatTokens.mockReset().mockResolvedValue({
    admitted: true,
    id: "reservation-id",
  });
  mocks.reconcileChatTokenReservation.mockReset().mockResolvedValue(undefined);
  mocks.metric.mockReset();
  mocks.createGroq.mockReset().mockReturnValue(vi.fn(() => "groq-model"));
  mocks.createOpenAI.mockReset().mockReturnValue(vi.fn());
  mocks.streamText.mockReset().mockImplementation((options: StreamTextCall) => {
    latestStreamCall = options;
    return {
      textStream: (async function* () {
        yield "answer";
        await options.onFinish({
          text: "answer",
          usage: { inputTokens: 320, outputTokens: 48 },
          response: {
            headers: {
              "x-ratelimit-remaining-tokens": "7310",
              "x-ratelimit-reset-tokens": "1.5s",
            },
          },
        });
      })(),
    };
  });
}

async function postAsk(message = "What does this module do?") {
  const request = new NextRequest("http://localhost:3000/api/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sourceId: "source-id",
      message,
    }),
  });
  return POST(request);
}

describe("POST /api/ask token budget", () => {
  beforeEach(() => {
    configureRouteMocks();
    process.env.GROQ_API_KEY = "test-groq-key";
    delete process.env.GROQ_MODEL;
  });

  it("sends only packed context and matching citations", async () => {
    const response = await postAsk();
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.text();
    const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
    expect(citationLine).toBeDefined();

    const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
      citations: Array<{
        path: string;
        startLine: number;
        endLine: number;
        href: string;
      }>;
    }>;
    const sentRanges = Array.from(
      latestStreamCall?.prompt.matchAll(
        /^\[(\d+)\] (.+) \(lines (\d+)-(\d+)\)$/gm,
      ) ?? [],
      (match) => ({
        path: match[2],
        startLine: Number(match[3]),
        endLine: Number(match[4]),
      }),
    );
    const savedCitations = insertedValues.find(
      (entry) => entry.table === citations,
    )?.value as Array<{ path: string; startLine: number; endLine: number }>;

    expect(sentRanges.length).toBeGreaterThan(0);
    expect(sentRanges.length).toBeLessThan(8);
    expect(
      citationData[0].citations.map(
        ({ path, startLine, endLine }) => ({ path, startLine, endLine }),
      ),
    ).toEqual(sentRanges);
    expect(
      savedCitations.map(({ path, startLine, endLine }) => ({
        path,
        startLine,
        endLine,
      })),
    ).toEqual(sentRanges);
    expect(latestStreamCall?.prompt).not.toContain(
      "OLD STORED TURN SHOULD NOT BE INCLUDED",
    );
    expect(mocks.select).not.toHaveBeenCalled();
    expect(citationData[0].citations[0].href).toBe(
      "https://github.com/owner/repo/blob/abc123/src/file-0.ts#L1-L1",
    );
  });

  it("sets the answer output ceiling and reserves estimated input plus output before Groq", async () => {
    await postAsk();

    const streamCall = mocks.streamText.mock.calls[0][0] as {
      maxOutputTokens?: number;
    };
    expect(streamCall.maxOutputTokens).toBe(1000);
    const streamCallOrder = mocks.streamText.mock.invocationCallOrder[0];
    const reservationCallOrder = mocks.reserveChatTokens.mock.invocationCallOrder[0];
    expect(reservationCallOrder).toBeLessThan(streamCallOrder);
    expect(mocks.reserveChatTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "openai/gpt-oss-120b",
        reservedTokens: expect.any(Number),
        limit: 8000,
      }),
    );
    const reservation = mocks.reserveChatTokens.mock.calls[0][0] as {
      reservedTokens: number;
    };
    expect(reservation.reservedTokens).toBeLessThanOrEqual(6500);
    expect(reservation.reservedTokens).toBeGreaterThan(1000);
  });

  it("returns retryable 429 without calling Groq when capacity is unavailable", async () => {
    mocks.reserveChatTokens.mockResolvedValue({
      admitted: false,
      retryAfterSeconds: 30,
    });

    const response = await postAsk();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/busy|capacity|retry/i),
    });
    expect(mocks.streamText).not.toHaveBeenCalled();
  });

  it("does not persist a chat or user message when capacity is unavailable", async () => {
    mocks.reserveChatTokens.mockResolvedValue({
      admitted: false,
      retryAfterSeconds: 30,
    });

    await postAsk();

    expect(insertedValues.some(({ table }) => table === chats)).toBe(false);
    expect(
      insertedValues.some(
        ({ table, value }) =>
          table === messages && (value as { role?: string }).role === "user",
      ),
    ).toBe(false);
  });

  it("reconciles successful input and output token usage", async () => {
    const response = await postAsk();
    await response.text();

    expect(mocks.reconcileChatTokenReservation).toHaveBeenCalledWith(
      "reservation-id",
      368,
    );
  });

  it("keeps a reservation when stream usage is unavailable", async () => {
    mocks.streamText.mockImplementation((options: StreamTextCall) => ({
      textStream: (async function* () {
        await options.onFinish({
          text: "answer",
          usage: { inputTokens: undefined, outputTokens: undefined },
        });
      })(),
    }));

    const response = await postAsk();
    await response.text();

    expect(mocks.reconcileChatTokenReservation).not.toHaveBeenCalled();
  });

  it("does not send persisted prior messages in the prompt", async () => {
    const response = await postAsk();
    await response.text();

    expect(latestStreamCall?.prompt).toContain("What does this module do?");
    expect(latestStreamCall?.prompt).not.toContain("OLD STORED TURN");
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("retries admission after a short capacity wait within the allowed time", async () => {
    vi.useFakeTimers();
    try {
      mocks.reserveChatTokens
        .mockResolvedValueOnce({
          admitted: false,
          retryAfterSeconds: 1,
        })
        .mockResolvedValueOnce({
          admitted: true,
          id: "reservation-id",
        });

      const responsePromise = postAsk();
      await vi.advanceTimersByTimeAsync(1000);
      const response = await responsePromise;
      await response.text();

      expect(response.status).toBe(200);
      expect(mocks.reserveChatTokens).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits safe prompt and provider quota metrics", async () => {
    const response = await postAsk();
    await response.text();

    expect(mocks.metric).toHaveBeenCalledWith(
      "chat.prompt_tokens",
      expect.any(Number),
      { provider: "groq" },
    );
    expect(mocks.metric).toHaveBeenCalledWith(
      "chat.context_chunks_included",
      expect.any(Number),
      { provider: "groq" },
    );
    expect(mocks.metric).toHaveBeenCalledWith(
      "chat.provider_remaining_tokens",
      7310,
      { provider: "groq" },
    );
    expect(mocks.metric).toHaveBeenCalledWith(
      "chat.provider_token_reset_ms",
      1500,
      { provider: "groq" },
    );
  });

  it("streams citations after the answer text", async () => {
    const response = await postAsk();
    const body = await response.text();
    const lines = body.trim().split("\n");
    const textIndex = lines.findIndex((line) => line.startsWith("0:"));
    const citationIndex = lines.findIndex((line) => line.startsWith("2:"));

    expect(textIndex).toBeGreaterThanOrEqual(0);
    expect(citationIndex).toBeGreaterThan(textIndex);
  });

  it("cites only the block named by the answer", async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce({
        rows: [
          {
            id: "source-id",
            kind: "github_repo",
            identity: "owner/repo",
            origin_url: "https://github.com/owner/repo",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "src/first.ts",
            start_line: 1,
            end_line: 10,
            text: "const first = 1;",
            distance: 0,
          },
          {
            path: "src/second.ts",
            start_line: 1,
            end_line: 10,
            text: "const second = 2;",
            distance: 0.1,
          },
        ],
      })
      .mockResolvedValue({ rows: [] });

    mocks.streamText.mockImplementation((options: StreamTextCall) => ({
      textStream: (async function* () {
        yield "The answer is in [2].";
        await options.onFinish({
          text: "The answer is in [2].",
          usage: { inputTokens: 100, outputTokens: 10 },
        });
      })(),
    }));

    const response = await postAsk();
    const body = await response.text();
    const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
    const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
      citations: Array<{
        path: string;
        blockIndices: number[];
      }>;
    }>;

    expect(citationData[0].citations).toEqual([
      expect.objectContaining({
        path: "src/second.ts",
        blockIndices: [2],
      }),
    ]);
  });

  it("opens an anchored code citation at the declaration", async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce({
        rows: [
          {
            id: "source-id",
            kind: "github_repo",
            identity: "owner/repo",
            origin_url: "https://github.com/owner/repo",
            default_branch: "main",
            commit_sha: "abc123",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "src/retry.ts",
            start_line: 40,
            end_line: 80,
            text: "export function retry() {}",
            distance: 0,
            anchor_label: "retry",
            anchor_line: 38,
          },
        ],
      })
      .mockResolvedValue({ rows: [] });

    mocks.streamText.mockImplementation((options: StreamTextCall) => ({
      textStream: (async function* () {
        yield "Uses [1].";
        await options.onFinish({
          text: "Uses [1].",
          usage: { inputTokens: 100, outputTokens: 10 },
        });
      })(),
    }));

    const response = await postAsk();
    const body = await response.text();
    const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
    const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
      citations: Array<{ label: string; href: string; symbol?: string }>;
    }>;

    expect(citationData[0].citations[0]).toEqual(
      expect.objectContaining({
        label: "src/retry.ts:38-80 - retry",
        href: "https://github.com/owner/repo/blob/abc123/src/retry.ts#L38-L80",
        symbol: "retry",
      }),
    );
  });

  it("keeps every packed chunk for uploaded documents", async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce({
        rows: [
          {
            id: "source-id",
            kind: "upload",
            identity: "notes",
            origin_url: "notes.pdf",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "notes.pdf (Page 1)",
            start_line: 1,
            end_line: 3,
            text: "first page",
            distance: 0,
          },
          {
            path: "notes.pdf (Page 2)",
            start_line: 1,
            end_line: 3,
            text: "second page",
            distance: 0.1,
          },
        ],
      })
      .mockResolvedValue({ rows: [] });

    const response = await postAsk();
    const body = await response.text();
    const citationLine = body.split("\n").find((line) => line.startsWith("2:"));
    const citationData = JSON.parse(citationLine!.slice(2)) as Array<{
      citations: Array<{ href: string }>;
    }>;

    expect(citationData[0].citations).toHaveLength(2);
    for (const citation of citationData[0].citations) {
      expect(citation.href.startsWith("#doc-cite?")).toBe(true);
    }
  });

  it("puts a README first for an overview question", async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce({
        rows: [
          {
            id: "source-id",
            kind: "github_repo",
            identity: "owner/repo",
            origin_url: "https://github.com/owner/repo",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "src/main.ts",
            start_line: 1,
            end_line: 1,
            text: "source",
            distance: 0.1,
          },
          {
            path: "README.md",
            start_line: 1,
            end_line: 1,
            text: "readme",
            distance: 0.2,
          },
        ],
      })
      .mockResolvedValue({ rows: [] });

    const response = await postAsk("What is this repository?");
    await response.text();

    const prompt = latestStreamCall?.prompt ?? "";
    expect(prompt.indexOf("README.md")).toBeLessThan(prompt.indexOf("src/main.ts"));
  });

  it("guarantees a README and repository map for overview questions", async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce({
        rows: [
          {
            id: "source-id",
            kind: "github_repo",
            identity: "owner/repo",
            origin_url: "https://github.com/owner/repo",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "successful-job" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "src/main.ts",
            start_line: 1,
            end_line: 1,
            text: "source",
            distance: 0.1,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            path: "README.md",
            start_line: 1,
            end_line: 10,
            text: "readme",
            distance: 1,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ path: "src/main.ts" }, { path: "README.md" }],
      })
      .mockResolvedValue({ rows: [] });

    const response = await postAsk("What is this repository?");
    await response.text();

    const system = latestStreamCall?.system ?? "";
    const prompt = latestStreamCall?.prompt ?? "";
    expect(prompt).toContain("README.md");
    expect(system).toContain("Repository map:");
    expect(latestStreamCall?.maxOutputTokens).toBe(1000);
    expect(mocks.reserveChatTokens).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 8000 }),
    );
  });

  it("does not persist an assistant message when the stream fails", async () => {
    mocks.streamText.mockImplementation(() => ({
      textStream: (async function* () {
        throw new Error("stream failed");
      })(),
    }));

    const response = await postAsk();
    await expect(response.text()).rejects.toThrow();

    expect(
      insertedValues.some(
        ({ table, value }) =>
          table === messages && (value as { role?: string }).role === "assistant",
      ),
    ).toBe(false);
    expect(insertedValues.some(({ table }) => table === citations)).toBe(false);
  });
});
