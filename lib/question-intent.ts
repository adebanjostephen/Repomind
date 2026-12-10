export type QuestionIntent = "overview" | "implementation" | "mixed";

// Word/phrase signals are matched against the lowercased question. Each
// pattern contributes its number of (non-overlapping) matches to the total.
const OVERVIEW_PATTERNS: RegExp[] = [
  /\bwhat\s+(?:is|does)\s+(?:this|the)\s+(?:repo|repository|project)\b/g,
  /\boverview\b/g,
  /\bsummar(?:y|ize|ise|ized|ised|izing|ising)\b/g,
  /\bfeatures?\b/g,
  /\barchitecture\b/g,
  /\bgetting started\b/g,
  /\binstall(?:ation|s|ed|ing)?\b/g,
  /\bsetup\b/g,
  /\busage\b/g,
  /\bhow do i\s+(?:run|start|use|install)\b/g,
  /\breadme\b/g,
  /\bdocs?\b/g,
  /\bcontribut(?:e|ing|ion)\b/g,
  /\blicen[cs]e\b/g,
];

const IMPLEMENTATION_PATTERNS: RegExp[] = [
  /\bwhere\b/g,
  /\bwhich file\b/g,
  /\b(?:function|class|method)\b/g,
  /\bimplement(?:s|ed|ation|ing)?\b/g,
  /\bcall(?:s|ed| site)?\b/g,
  /\b(?:errors?|bugs?)\b/g,
];

// A token containing a slash, e.g. src/lib/retry.ts.
const PATH_PATTERN = /\b[\w.-]+\/[\w.-]+\b/g;
// camelCase (handleRequest) or PascalCase (RetryPolicy) identifiers.
// Detected on the original question, since lowercasing erases the casing.
const CAMEL_CASE_PATTERN =
  /\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+)\b/g;
// snake_case identifiers.
const SNAKE_CASE_PATTERN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

function countMatches(text: string, patterns: RegExp[]): number {
  let total = 0;
  for (const pattern of patterns) {
    total += text.match(pattern)?.length ?? 0;
  }
  return total;
}

export function classifyQuestion(question: string): QuestionIntent {
  const lowered = question.toLowerCase();

  const overviewCount = countMatches(lowered, OVERVIEW_PATTERNS);

  let implementationCount = countMatches(lowered, IMPLEMENTATION_PATTERNS);
  implementationCount += lowered.match(PATH_PATTERN)?.length ?? 0;
  implementationCount += question.match(CAMEL_CASE_PATTERN)?.length ?? 0;
  implementationCount += question.match(SNAKE_CASE_PATTERN)?.length ?? 0;
  // A fenced block contributes two ``` markers; count the block once.
  if (lowered.includes("```")) {
    implementationCount += 1;
  }

  if (implementationCount > overviewCount) {
    return "implementation";
  }
  if (overviewCount > implementationCount) {
    return "overview";
  }
  return "mixed";
}
