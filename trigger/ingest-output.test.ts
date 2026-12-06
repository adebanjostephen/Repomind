import { describe, expect, it } from "vitest";
import {
  consumeIngestOutput,
  type IngestProgressEvent,
} from "./ingest-output";

async function* streamChunks(...chunks: string[]): AsyncIterable<string> {
  yield* chunks;
}

describe("consumeIngestOutput", () => {
  it("forwards progress events and parses final result across fragmented chunks", async () => {
    const progress: IngestProgressEvent[] = [];

    const result = await consumeIngestOutput(
      streamChunks(
        '{"type":"repomind_ingest_progress","stage":"github_download",',
        '"event":"completed","metrics":{"elapsed_ms":125,"bytes":4096}}\n',
        '{"status":"succeeded","jobId":"job-1","sourceId":"source-1","chunksCount":3}',
      ),
      (event) => progress.push(event),
    );

    expect(progress).toEqual([
      {
        type: "repomind_ingest_progress",
        stage: "github_download",
        event: "completed",
        metrics: { elapsed_ms: 125, bytes: 4096 },
      },
    ]);
    expect(result).toEqual({
      status: "succeeded",
      jobId: "job-1",
      sourceId: "source-1",
      chunksCount: 3,
    });
  });

  it("parses complete line chunks without newline separators", async () => {
    const progress: IngestProgressEvent[] = [];

    const result = await consumeIngestOutput(
      streamChunks(
        '{"type":"repomind_ingest_progress","stage":"file_chunking","event":"completed","metrics":{"chunk_count":3}}',
        '{"status":"succeeded","jobId":"job-1","sourceId":"source-1","chunksCount":3}',
      ),
      (event) => progress.push(event),
    );

    expect(progress).toEqual([
      {
        type: "repomind_ingest_progress",
        stage: "file_chunking",
        event: "completed",
        metrics: { chunk_count: 3 },
      },
    ]);
    expect(result).toEqual({
      status: "succeeded",
      jobId: "job-1",
      sourceId: "source-1",
      chunksCount: 3,
    });
  });

  it("rejects output without a final ingest result", async () => {
    await expect(
      consumeIngestOutput(
        streamChunks(
          '{"type":"repomind_ingest_progress","stage":"github_download","event":"started","metrics":{}}\n',
        ),
        () => {},
      ),
    ).rejects.toThrow("final ingest result");
  });

  it("does not forward progress events with nonnumeric metrics", async () => {
    const progress: IngestProgressEvent[] = [];

    await consumeIngestOutput(
      streamChunks(
        '{"type":"repomind_ingest_progress","stage":"github_download","event":"completed","metrics":{"token":"secret"}}\n',
        '{"status":"failed","jobId":"job-1","error":"provider failed"}',
      ),
      (event) => progress.push(event),
    );

    expect(progress).toEqual([]);
  });
});
