import type { RetrievedChunk } from "@/lib/chat-token-budget";

export type CitationMarker = {
  number: number;
  position: number;
};

export type CitationRange = {
  path: string;
  startLine: number;
  endLine: number;
  blockIndices: number[];
  symbol?: string;
};

const DEFAULT_MAX_CITATIONS = 6;

function blankOut(match: string): string {
  return match.replace(/[^\n]/g, " ");
}

function stripCode(answer: string): string {
  // Fenced blocks first (including an unclosed fence running to the end),
  // then inline code spans. Replacements keep the same length so that
  // marker positions in the stripped text match the original answer.
  let stripped = answer.replace(/```[\s\S]*?(?:```|$)/g, blankOut);
  stripped = stripped.replace(/``[\s\S]*?``|`[^`\n]*`/g, blankOut);
  return stripped;
}

export function findCitationMarkers(answer: string): CitationMarker[] {
  const stripped = stripCode(answer);
  const markers: CitationMarker[] = [];
  const pattern = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

  for (const match of stripped.matchAll(pattern)) {
    for (const part of match[1].split(",")) {
      markers.push({ number: Number(part.trim()), position: match.index });
    }
  }

  return markers;
}

type SelectedBlock = {
  chunk: RetrievedChunk;
  blockNumber: number;
  position: number;
  sequence: number;
};

type MergedRange = CitationRange & {
  firstPosition: number;
  firstSequence: number;
};

function isEarlier(
  position: number,
  sequence: number,
  otherPosition: number,
  otherSequence: number,
): boolean {
  return (
    position < otherPosition ||
    (position === otherPosition && sequence < otherSequence)
  );
}

function mergeAndCap(
  selected: SelectedBlock[],
  maxCitations: number,
): CitationRange[] {
  const byPath = new Map<string, SelectedBlock[]>();
  for (const block of selected) {
    const group = byPath.get(block.chunk.path);
    if (group) {
      group.push(block);
    } else {
      byPath.set(block.chunk.path, [block]);
    }
  }

  const ranges: MergedRange[] = [];

  for (const [path, group] of byPath) {
    const sorted = [...group].sort(
      (a, b) =>
        a.chunk.start_line - b.chunk.start_line ||
        a.chunk.end_line - b.chunk.end_line,
    );

    let current: MergedRange | null = null;

    for (const block of sorted) {
      if (current && block.chunk.start_line <= current.endLine + 1) {
        current.endLine = Math.max(current.endLine, block.chunk.end_line);
        current.blockIndices.push(block.blockNumber);
        if (
          isEarlier(
            block.position,
            block.sequence,
            current.firstPosition,
            current.firstSequence,
          )
        ) {
          current.firstPosition = block.position;
          current.firstSequence = block.sequence;
        }
      } else {
        current = {
          path,
          startLine: block.chunk.start_line,
          endLine: block.chunk.end_line,
          blockIndices: [block.blockNumber],
          firstPosition: block.position,
          firstSequence: block.sequence,
        };
        ranges.push(current);
      }
    }
  }

  ranges.sort(
    (a, b) =>
      a.firstPosition - b.firstPosition || a.firstSequence - b.firstSequence,
  );

  return ranges.slice(0, Math.max(0, maxCitations)).map((range) => ({
    path: range.path,
    startLine: range.startLine,
    endLine: range.endLine,
    blockIndices: [...new Set(range.blockIndices)].sort((a, b) => a - b),
  }));
}

export function selectEvidenceCitations(input: {
  answer: string;
  chunks: RetrievedChunk[];
  maxCitations?: number;
}): CitationRange[] {
  const { answer, chunks } = input;
  const maxCitations = input.maxCitations ?? DEFAULT_MAX_CITATIONS;

  if (chunks.length === 0) {
    return [];
  }

  const selected: SelectedBlock[] = [];
  const seen = new Set<number>();

  for (const marker of findCitationMarkers(answer)) {
    if (marker.number < 1 || marker.number > chunks.length) {
      continue;
    }
    if (seen.has(marker.number)) {
      continue;
    }
    seen.add(marker.number);
    selected.push({
      chunk: chunks[marker.number - 1],
      blockNumber: marker.number,
      position: marker.position,
      sequence: selected.length,
    });
  }

  if (selected.length === 0) {
    const named = chunks
      .map((chunk, index) => ({ chunk, index }))
      .filter(({ chunk }) => answer.includes(chunk.path));

    const fallback = named.length > 0 ? named : chunks.map((chunk, index) => ({ chunk, index }));

    for (const { chunk, index } of fallback) {
      selected.push({
        chunk,
        blockNumber: index + 1,
        position: index,
        sequence: index,
      });
    }
  }

  return mergeAndCap(selected, maxCitations);
}

export function selectAllCitations(
  chunks: RetrievedChunk[],
): CitationRange[] {
  return chunks.map((chunk, index) => ({
    path: chunk.path,
    startLine: chunk.start_line,
    endLine: chunk.end_line,
    blockIndices: [index + 1],
  }));
}

export function applyCitationAnchors(
  ranges: CitationRange[],
  chunks: RetrievedChunk[],
  maxOffset = 20,
): CitationRange[] {
  return ranges.map((range) => {
    let earliest: RetrievedChunk | undefined;

    for (const blockIndex of range.blockIndices) {
      const chunk = chunks[blockIndex - 1];
      if (!chunk) continue;
      if (!earliest || chunk.start_line < earliest.start_line) {
        earliest = chunk;
      }
    }

    const anchorLine = earliest?.anchor_line;
    const anchorLabel = earliest?.anchor_label;
    if (
      earliest &&
      typeof anchorLine === "number" &&
      anchorLine >= 1 &&
      anchorLine <= earliest.start_line &&
      earliest.start_line - anchorLine <= maxOffset &&
      typeof anchorLabel === "string" &&
      anchorLabel.length > 0
    ) {
      return {
        path: range.path,
        startLine: anchorLine,
        endLine: range.endLine,
        blockIndices: [...range.blockIndices],
        symbol: anchorLabel,
      };
    }

    return { ...range, blockIndices: [...range.blockIndices] };
  });
}
