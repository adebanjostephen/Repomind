export type Citation = {
  label: string;
  href: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  sourceId?: string;
  sourceKind?: string;
  blockIndices?: number[];
  symbol?: string;
  commitSha?: string;
};

export type BuildCitationInput = {
  sourceId: string;
  sourceKind: string;
  identity: string;
  path: string;
  startLine: number;
  endLine: number;
  blockIndices?: number[];
  symbol?: string | null;
  commitSha?: string | null;
  defaultBranch?: string | null;
};

export function buildCitationLabel(
  path: string,
  startLine: number,
  endLine: number,
  symbol?: string | null,
): string {
  const range =
    startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
  const label = `${path}:${range}`;

  return symbol ? `${label} - ${symbol}` : label;
}

export function buildCitation(input: BuildCitationInput): Citation {
  const {
    sourceId,
    sourceKind,
    identity,
    path,
    startLine,
    endLine,
    blockIndices,
    symbol,
    commitSha,
    defaultBranch,
  } = input;

  const href =
    sourceKind === "upload"
      ? `#doc-cite?sourceId=${sourceId}&path=${encodeURIComponent(path)}&start=${startLine}&end=${endLine}`
      : `https://github.com/${identity}/blob/${commitSha || defaultBranch || "HEAD"}/${path}#L${startLine}-L${endLine}`;

  const citation: Citation = {
    label: buildCitationLabel(path, startLine, endLine, symbol),
    href,
    path,
    startLine,
    endLine,
    sourceId,
    sourceKind,
  };

  if (blockIndices && blockIndices.length > 0) {
    citation.blockIndices = blockIndices;
  }

  if (symbol) {
    citation.symbol = symbol;
  }

  if (commitSha) {
    citation.commitSha = commitSha;
  }

  return citation;
}
