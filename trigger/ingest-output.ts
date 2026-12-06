export type IngestResult =
  | { status: "succeeded"; jobId: string; sourceId: string; chunksCount: number }
  | { status: "failed"; jobId: string; error: string };

export type IngestProgressEvent = {
  type: "repomind_ingest_progress";
  stage: string;
  event: string;
  metrics: Record<string, number>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIngestProgressEvent(value: unknown): value is IngestProgressEvent {
  return (
    isRecord(value) &&
    value.type === "repomind_ingest_progress" &&
    typeof value.stage === "string" &&
    typeof value.event === "string" &&
    isRecord(value.metrics) &&
    Object.values(value.metrics).every(
      (metric) => typeof metric === "number" && Number.isFinite(metric),
    )
  );
}

function isIngestResult(value: unknown): value is IngestResult {
  if (!isRecord(value) || typeof value.jobId !== "string") {
    return false;
  }

  if (value.status === "succeeded") {
    return (
      typeof value.sourceId === "string" &&
      typeof value.chunksCount === "number" &&
      Number.isInteger(value.chunksCount) &&
      value.chunksCount >= 0
    );
  }

  return value.status === "failed" && typeof value.error === "string";
}

export async function consumeIngestOutput(
  chunks: AsyncIterable<string>,
  onProgress: (event: IngestProgressEvent) => void,
): Promise<IngestResult> {
  let pending = "";
  let result: IngestResult | undefined;

  const processLine = (line: string): boolean => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return false;
    }

    if (isIngestProgressEvent(value)) {
      onProgress(value);
    } else if (isIngestResult(value)) {
      result = value;
    }
    return true;
  };

  for await (const chunk of chunks) {
    pending += chunk;
    let newlineIndex = pending.indexOf("\n");
    while (newlineIndex !== -1) {
      processLine(pending.slice(0, newlineIndex).trim());
      pending = pending.slice(newlineIndex + 1);
      newlineIndex = pending.indexOf("\n");
    }

    if (pending.trim() && processLine(pending.trim())) {
      pending = "";
    } else if (!pending.trimStart().startsWith("{")) {
      pending = "";
    }
  }

  if (pending.trim()) {
    processLine(pending.trim());
  }

  if (!result) {
    throw new Error("Ingest worker output did not contain a valid final ingest result.");
  }

  return result;
}
