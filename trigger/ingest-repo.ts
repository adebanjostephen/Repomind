import { AbortTaskRunError, logger, task } from "@trigger.dev/sdk";
import { python } from "@trigger.dev/python";
import { consumeIngestOutput } from "./ingest-output";

export const ingestRepo = task({
  id: "ingest-repo",
  machine: "medium-1x",
  maxDuration: 600,
  run: async (payload: { jobId: string }) => {
    const { jobId } = payload;
    logger.info("Starting ingest pipeline", { jobId });

    const script = `
import json
import sys

sys.path.insert(0, "./ingest")
from pipeline import process_ingest_job

result = process_ingest_job(${JSON.stringify(jobId)})
print(json.dumps(result), flush=True)
`;

    const result = await consumeIngestOutput(
      python.stream.runInline(script, {
        env: {
          DATABASE_URL_DIRECT: process.env.DATABASE_URL_DIRECT,
          VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
          GITHUB_TOKEN: process.env.GITHUB_TOKEN,
        },
      }),
      (event) => {
        logger.info("Ingest pipeline progress", {
          jobId,
          stage: event.stage,
          event: event.event,
          metrics: event.metrics,
        });
      },
    );
    logger.info("Ingest pipeline finished", { jobId, status: result.status });

    if (result.status === "failed") {
      throw new AbortTaskRunError(`Ingest failed: ${result.error}`);
    }

    return result;
  },
});
