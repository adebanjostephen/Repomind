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
});
