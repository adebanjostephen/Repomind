import type { Citation } from "@/lib/citation";

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  url?: string;
};

const SKIP_TYPES = new Set(["code", "inlineCode", "link"]);
const MARKER_PATTERN = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

function splitTextNode(
  value: string,
  byBlock: Map<number, Citation>,
): MdastNode[] | null {
  const nodes: MdastNode[] = [];
  let lastFlushed = 0;
  let matchedAny = false;

  for (const match of value.matchAll(MARKER_PATTERN)) {
    const inner = match[1];
    const numberMatches = [...inner.matchAll(/\d+/g)];
    const numbers = numberMatches.map((m) => Number(m[0]));
    const matched = numbers.map((n) => byBlock.has(n));

    if (!matched.some(Boolean)) {
      continue;
    }

    matchedAny = true;

    if (match.index > lastFlushed) {
      nodes.push({ type: "text", value: value.slice(lastFlushed, match.index) });
    }

    numbers.forEach((num, i) => {
      if (i > 0) {
        const prev = numberMatches[i - 1];
        const separator = inner.slice(
          prev.index + prev[0].length,
          numberMatches[i].index,
        );
        if (separator) {
          nodes.push({ type: "text", value: separator });
        }
      }

      const citation = byBlock.get(num);
      if (citation) {
        nodes.push({
          type: "link",
          url: citation.href,
          children: [{ type: "text", value: `[${num}]` }],
        });
      } else {
        nodes.push({ type: "text", value: `[${num}]` });
      }
    });

    lastFlushed = match.index + match[0].length;
  }

  if (!matchedAny) {
    return null;
  }

  if (lastFlushed < value.length) {
    nodes.push({ type: "text", value: value.slice(lastFlushed) });
  }

  return nodes;
}

export function remarkCitationLinks(
  citations: Citation[],
): () => (tree: unknown) => void {
  const byBlock = new Map<number, Citation>();
  for (const citation of citations ?? []) {
    if (
      citation.sourceKind === "upload" ||
      citation.href.startsWith("#doc-cite")
    ) {
      continue;
    }
    for (const blockIndex of citation.blockIndices ?? []) {
      byBlock.set(blockIndex, citation);
    }
  }

  function walk(node: MdastNode): void {
    if (SKIP_TYPES.has(node.type)) {
      return;
    }
    if (!node.children) {
      return;
    }

    const nextChildren: MdastNode[] = [];
    for (const child of node.children) {
      if (SKIP_TYPES.has(child.type)) {
        nextChildren.push(child);
        continue;
      }
      if (child.type === "text" && typeof child.value === "string") {
        const replacement = splitTextNode(child.value, byBlock);
        if (replacement) {
          nextChildren.push(...replacement);
        } else {
          nextChildren.push(child);
        }
        continue;
      }
      walk(child);
      nextChildren.push(child);
    }
    node.children = nextChildren;
  }

  return () => (tree: unknown) => {
    if (byBlock.size === 0) {
      return;
    }
    walk(tree as MdastNode);
  };
}
