import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AssistantMarkdown } from "@/components/chat/assistant-markdown";

describe("AssistantMarkdown", () => {
  it("renders GFM tables as a bordered scrollable grid", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source={"| Name | Count |\n| --- | ---: |\n| pages | 3 |"}
      />
    );

    expect(html).toContain("<table");
    expect(html).toContain("border-collapse");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("border-border");
    expect(html).toContain("<thead");
    expect(html).toContain("text-align:right");
  });

  it("keeps block styles on nested Markdown", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source={
          "# Title\n\nA paragraph with **bold** and `inline`.\n\n- one\n- two\n\n> quoted\n\n---\n\n```ts\nconst x = 1;\n```"
        }
      />
    );

    expect(html).toContain("leading-relaxed");
    expect(html).toContain("font-semibold");
    expect(html).toContain("<blockquote");
    expect(html).toContain("<hr");
    expect(html).toContain("overflow-x-auto");
  });

  it("keeps links external and images suppressed", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source={
          "[docs](https://example.com)\n\n![alt](https://example.com/a.png)"
        }
      />
    );

    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("<img");
  });

  it("links prose citation markers to the matching citation", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source="The retry lives here [1]."
        citations={[
          {
            label: "src/retry.ts:10-20",
            href: "https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20",
            blockIndices: [1],
          },
        ]}
      />,
    );

    expect(html).toContain(
      'href="https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20"',
    );
    expect(html).toContain("[1]");
  });

  it("leaves code markers and orphan markers literal", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source={"`[1]`\n\n```\n[1]\n```\n\nOrphan [2]."}
        citations={[
          {
            label: "src/retry.ts:10-20",
            href: "https://github.com/owner/repo/blob/HEAD/src/retry.ts#L10-L20",
            blockIndices: [1],
          },
        ]}
      />,
    );

    expect(html).not.toContain("<a");
    expect(html).toContain("[2]");
  });

  it("leaves upload citation markers literal", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        source="The figure is on page 2 [1]."
        citations={[
          {
            label: "notes.pdf:1-3",
            href: "#doc-cite?sourceId=source-1&path=notes.pdf&start=1&end=3",
            sourceKind: "upload",
            blockIndices: [1],
          },
        ]}
      />,
    );

    expect(html).not.toContain("<a");
    expect(html).toContain("[1]");
  });
});
