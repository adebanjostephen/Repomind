import type { RetrievedChunk } from "@/lib/chat-token-budget";
import type { QuestionIntent } from "@/lib/question-intent";

export type RankableChunk = RetrievedChunk & { distance: number };
export type ScoredChunk = RankableChunk & { score: number };

const ROOT_MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "gemfile",
  "pom.xml",
]);

const SOURCE_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".cxx",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".kts",
  ".lua",
  ".mjs",
  ".cjs",
  ".php",
  ".py",
  ".rb",
  ".rs",
  ".scala",
  ".sh",
  ".swift",
  ".ts",
  ".tsx",
]);

const TEST_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "spec",
  "specs",
]);

const FIXTURE_SEGMENTS = new Set(["fixture", "fixtures", "__fixtures__"]);
const SNAPSHOT_SEGMENTS = new Set([
  "snapshot",
  "snapshots",
  "__snapshots__",
]);
const GENERATED_SEGMENTS = new Set(["generated", "__generated__", "gen"]);
const VENDOR_SEGMENTS = new Set([
  "vendor",
  "vendored",
  "node_modules",
  "third_party",
  "third-party",
]);

// Ordinary words that look like identifiers but are not useful text signals.
const IDENTIFIER_STOPWORDS = new Set([
  "and",
  "are",
  "can",
  "does",
  "for",
  "how",
  "is",
  "please",
  "that",
  "the",
  "this",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "you",
]);

function pathSegments(path: string): string[] {
  return path
    .split("/")
    .map((segment) => segment.toLowerCase())
    .filter(Boolean);
}

function basename(path: string): string {
  const segments = pathSegments(path);
  return segments[segments.length - 1] ?? "";
}

function hasSegment(segments: string[], values: Set<string>): boolean {
  return segments.some((segment) => values.has(segment));
}

function isTestPath(path: string, segments: string[]): boolean {
  const name = basename(path);
  return (
    hasSegment(segments, TEST_SEGMENTS) ||
    /\.(test|spec)\.[^/]+$/.test(name) ||
    /^test_[^/]+$/.test(name) ||
    /_test\.[^/]+$/.test(name)
  );
}

function isFixturePath(segments: string[]): boolean {
  return hasSegment(segments, FIXTURE_SEGMENTS);
}

function isSnapshotPath(path: string, segments: string[]): boolean {
  const name = basename(path);
  return hasSegment(segments, SNAPSHOT_SEGMENTS) || name.endsWith(".snap");
}

function isGeneratedPath(path: string, segments: string[]): boolean {
  const name = basename(path);
  return (
    hasSegment(segments, GENERATED_SEGMENTS) ||
    /(^|[_.-])generated([_.-]|$)/.test(name) ||
    /_pb2\./.test(name) ||
    /\.pb\./.test(name)
  );
}

function isVendorPath(segments: string[]): boolean {
  return hasSegment(segments, VENDOR_SEGMENTS);
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|mdx)$/i.test(path);
}

function isDocsPath(path: string, segments: string[]): boolean {
  return segments[0] === "docs" || isMarkdownPath(path) || /\.(rst|txt)$/i.test(path);
}

function sourceExtension(path: string): string {
  const name = basename(path);
  const dotIndex = name.lastIndexOf(".");
  // For *.test.ts the final extension is still the source extension.
  return dotIndex > 0 ? name.slice(dotIndex) : "";
}

function pathTokenBoost(question: string, path: string): number {
  const tokens = new Set(
    question
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 3),
  );
  const loweredPath = path.toLowerCase();
  let matches = 0;
  for (const token of tokens) {
    if (loweredPath.includes(token)) {
      matches += 1;
    }
  }
  return Math.min(matches * 0.05, 0.2);
}

// Identifier rule: question tokens (matched as [A-Za-z_][A-Za-z0-9_]*)
// of length 3+ that are all-lowercase words, contain "_", or mix upper
// and lower case (camelCase/PascalCase). Common stopwords are excluded.
// A chunk matches when the lowercased token appears as a substring of the
// lowercased chunk text (so camelCase in the question matches the same
// identifier in any casing in the text). The boost applies at most once.
function questionIdentifiers(question: string): string[] {
  const tokens = question.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  const identifiers = new Set<string>();
  for (const token of tokens) {
    if (token.length < 3) continue;
    const lowered = token.toLowerCase();
    if (IDENTIFIER_STOPWORDS.has(lowered)) continue;
    const isLowercaseWord = /^[a-z]+$/.test(token);
    const isSnakeCase = token.includes("_") && /[A-Za-z]/.test(token);
    const isMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
    if (isLowercaseWord || isSnakeCase || isMixedCase) {
      identifiers.add(lowered);
    }
  }
  return [...identifiers];
}

function overviewAdjustment(chunk: RankableChunk): number {
  const segments = pathSegments(chunk.path);
  const name = basename(chunk.path);
  const isRoot = segments.length === 1;
  let adjustment = 0;

  if (isRoot && name.startsWith("readme")) {
    adjustment += 0.35;
  } else if (segments[0] === "docs") {
    adjustment += 0.25;
  } else if (isMarkdownPath(chunk.path)) {
    adjustment += 0.15;
  }

  if (segments[0] === "examples") {
    adjustment += 0.08;
  }

  if (isRoot && ROOT_MANIFESTS.has(name)) {
    adjustment += 0.12;
  }

  if (
    isTestPath(chunk.path, segments) ||
    isFixturePath(segments) ||
    isSnapshotPath(chunk.path, segments) ||
    isGeneratedPath(chunk.path, segments) ||
    isVendorPath(segments)
  ) {
    adjustment -= 0.3;
  }

  return adjustment;
}

function implementationAdjustment(
  chunk: RankableChunk,
  question: string,
  identifiers: string[],
): number {
  const segments = pathSegments(chunk.path);
  let adjustment = 0;

  if (SOURCE_EXTENSIONS.has(sourceExtension(chunk.path))) {
    adjustment += 0.15;
  }

  adjustment += pathTokenBoost(question, chunk.path);

  const loweredText = chunk.text.toLowerCase();
  if (identifiers.some((identifier) => loweredText.includes(identifier))) {
    adjustment += 0.2;
  }

  if (isDocsPath(chunk.path, segments)) {
    adjustment -= 0.15;
  }

  if (
    isTestPath(chunk.path, segments) ||
    isFixturePath(segments) ||
    isGeneratedPath(chunk.path, segments) ||
    isVendorPath(segments)
  ) {
    adjustment -= 0.3;
  }

  return adjustment;
}

export function rerankChunks(input: {
  chunks: RankableChunk[];
  question: string;
  intent: QuestionIntent;
}): ScoredChunk[] {
  const { chunks, question, intent } = input;
  const weight = intent === "mixed" ? 0.5 : 1;
  const identifiers =
    intent === "overview" ? [] : questionIdentifiers(question);

  const scored = chunks.map((chunk, index) => {
    let adjustment = 0;
    if (intent === "overview" || intent === "mixed") {
      adjustment += overviewAdjustment(chunk);
    }
    if (intent === "implementation" || intent === "mixed") {
      adjustment += implementationAdjustment(chunk, question, identifiers);
    }

    return {
      chunk: {
        ...chunk,
        score: 1 - chunk.distance + adjustment * weight,
      } as ScoredChunk,
      index,
    };
  });

  scored.sort((a, b) => {
    if (b.chunk.score !== a.chunk.score) {
      return b.chunk.score - a.chunk.score;
    }
    return a.index - b.index;
  });

  return scored.map(({ chunk }) => chunk);
}
