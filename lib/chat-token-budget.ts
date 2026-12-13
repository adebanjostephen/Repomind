import { getEncoding } from "js-tiktoken";

const CHAT_FRAMING_TOKEN_ALLOWANCE = 64;
const encoder = getEncoding("o200k_base");

export interface RetrievedChunk {
  path: string;
  start_line: number;
  end_line: number;
  text: string;
  anchor_label?: string | null;
  anchor_line?: number | null;
}

export interface PackedContext {
  userPrompt: string;
  chunks: RetrievedChunk[];
  skippedChunkCount: number;
  estimatedInputTokens: number;
}

export class PromptTokenBudgetError extends Error {
  constructor() {
    super("System prompt and question exceed the input token budget.");
    this.name = "PromptTokenBudgetError";
  }
}

export function countPromptTokens(
  systemPrompt: string,
  userPrompt: string,
): number {
  return (
    encoder.encode(`${systemPrompt}\n${userPrompt}`).length +
    CHAT_FRAMING_TOKEN_ALLOWANCE
  );
}

export function packRetrievedContext(
  systemPrompt: string,
  question: string,
  chunks: RetrievedChunk[],
  maxInputTokens: number,
): PackedContext {
  const emptyPrompt = renderUserPrompt(question, []);
  const baseTokenCount = countPromptTokens(systemPrompt, emptyPrompt);
  if (baseTokenCount > maxInputTokens) {
    throw new PromptTokenBudgetError();
  }

  const packedChunks: RetrievedChunk[] = [];

  for (const candidate of chunks) {
    const fullCandidate = { ...candidate };
    if (
      countPromptTokens(
        systemPrompt,
        renderUserPrompt(question, [...packedChunks, fullCandidate]),
      ) <= maxInputTokens
    ) {
      packedChunks.push(fullCandidate);
      continue;
    }

    const lines = candidate.text.split("\n");
    const includedLines: string[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const nextLines = [...includedLines, lines[index]];
      const excerpt: RetrievedChunk = {
        ...candidate,
        end_line: Math.min(
          candidate.end_line,
          candidate.start_line + nextLines.length - 1,
        ),
        text: nextLines.join("\n"),
      };

      if (
        countPromptTokens(
          systemPrompt,
          renderUserPrompt(question, [...packedChunks, excerpt]),
        ) > maxInputTokens
      ) {
        break;
      }

      includedLines.push(lines[index]);
    }

    if (includedLines.length > 0) {
      packedChunks.push({
        ...candidate,
        end_line: Math.min(
          candidate.end_line,
          candidate.start_line + includedLines.length - 1,
        ),
        text: includedLines.join("\n"),
      });
    }
  }

  const userPrompt = renderUserPrompt(question, packedChunks);
  return {
    userPrompt,
    chunks: packedChunks,
    skippedChunkCount: chunks.length - packedChunks.length,
    estimatedInputTokens: countPromptTokens(systemPrompt, userPrompt),
  };
}

function renderUserPrompt(question: string, chunks: RetrievedChunk[]): string {
  const contextContent = chunks
    .map(
      (chunk, index) =>
        `[${index + 1}] ${chunk.path} (lines ${chunk.start_line}-${chunk.end_line})\n${chunk.text}`,
    )
    .join("\n\n");

  return `Repository context:\n${contextContent}\n\nUser Question:\n${question}`;
}
