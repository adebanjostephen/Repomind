# Chat Markdown Rendering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render model-authored GFM Markdown as structured, readable output with bordered tables and consistent typography.

**Architecture:** Keep `AssistantMarkdown` as the only renderer. Complete its `react-markdown` component map so the wrapper owns base typography and each block type supplies only its deliberate exception. `ThreadView` keeps using the same component for completed and streaming answers.

**Tech Stack:** TypeScript, React 19, `react-markdown` 10, `remark-gfm` 4, Tailwind 4, Vitest with `react-dom/server`.

**Spec:** [chat-markdown-rendering](../../specs/chat-markdown-rendering/index.md)

## Global Constraints

- Do not add a Markdown dependency, syntax highlighter, or code copy control.
- Do not render raw HTML or images.
- Keep links opening in a new tab with `rel="noopener noreferrer"`.
- Use the existing design tokens: `foreground`, `muted`, `muted-foreground`, `border`, `accent`, `card`.
- Base prose is 16px / 400 with relaxed line height; headings are 600.
- `ThreadView` wiring and the ask pipeline stay unchanged.

## Review Focus

- A table wider than the thread must scroll in its own container instead of widening the page — Task 1 tests the scroll container.
- A fenced code block must not look like an inline code chip — Task 1 tests the `pre` override.
- Right-aligned GFM columns must stay right-aligned — Task 1 tests the alignment class.

---

### Task 1: Complete the assistant Markdown renderer

**Files:**
- Modify: `components/chat/assistant-markdown.tsx`
- Test: `tests/components/assistant-markdown.test.tsx`

**Interfaces:**
- Consumes: `AssistantMarkdown({ source }: { source: string })`, already imported by `components/chat/thread-view.tsx`.
- Produces: the same export and prop signature. No caller changes.

- [x] **Step 1: Write the failing test**

```tsx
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
    expect(html).toContain("text-right");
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
        source={"[docs](https://example.com)\n\n![alt](https://example.com/a.png)"}
      />
    );

    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("<img");
  });
});
```

- [x] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/components/assistant-markdown.test.tsx`
Expected: FAIL because the default table has no `border-collapse`, `overflow-x-auto`, `border-border`, or alignment classes.

- [x] **Step 3: Implement the component map**

In `components/chat/assistant-markdown.tsx`, keep the `AssistantMarkdown` signature. Set the wrapper to own base typography:

```tsx
<div className="flex min-w-0 flex-col gap-3 text-base leading-relaxed text-foreground">
```

Add or adjust mappings:

- Headings `h1`/`h2`: `mt-3 mb-0 text-lg font-semibold leading-snug text-foreground first:mt-0`.
- `h3`: `mt-3 mb-0 text-base font-semibold leading-snug text-foreground first:mt-0`.
- `h4`: `mt-3 mb-0 text-sm font-semibold leading-snug text-foreground first:mt-0`.
- `h5`/`h6`: same as `h4` with `text-muted-foreground`.
- `p`: no local size/color; let it inherit.
- `ul`: `flex list-disc flex-col gap-1 pl-5 marker:text-muted-foreground`.
- `ol`: `flex list-decimal flex-col gap-1 pl-5 marker:text-muted-foreground`.
- `li`: `pl-1`.
- `strong`: `font-semibold`; `em`: `italic`; `del`: `text-muted-foreground line-through`.
- `blockquote`: `border-l-4 border-accent/40 pl-4 text-muted-foreground`.
- `hr`: `border-border`.
- `code` (inline): `rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.9em] text-foreground`.
- `pre`: `overflow-x-auto rounded-lg border border-border bg-muted p-4 text-sm leading-relaxed [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:font-mono [&_code]:text-sm`.
- `table`: wrap in `<div className="w-full overflow-x-auto rounded-lg border border-border">` around `<table className="w-full border-collapse text-left text-sm">`.
- `thead`: `bg-muted`.
- `tbody`: `[&>tr:last-child>td]:border-b-0 [&>tr:nth-child(even)]:bg-muted/40`.
- `th`: `border-b border-r border-border px-3 py-2 align-top font-semibold text-foreground last:border-r-0` plus left/center/right alignment from the `align` prop.
- `td`: `border-b border-r border-border px-3 py-2 align-top last:border-r-0` plus alignment.
- `input`: task-list checkbox styling `mr-1.5 h-4 w-4 translate-y-0.5 align-middle accent-accent`.
- Keep `img: () => null` and the existing link mapping with `break-words`.

For alignment, map `align === "center"` to `text-center`, `align === "right"` to `text-right`, otherwise `text-left`.

- [x] **Step 4: Run the focused test to verify it passes**

Run: `npx vitest run tests/components/assistant-markdown.test.tsx`
Expected: PASS, 3 tests.

- [ ] **Step 5: Run repository checks**

Run: `npm run lint`
Expected: no errors.
Actual: the changed files pass `npx eslint components/chat/assistant-markdown.tsx tests/components/assistant-markdown.test.tsx`. Full-repo lint still fails on two pre-existing `react-hooks/set-state-in-effect` errors in `components/chat/new-chat-canvas.tsx:84` and `:90`.

Run: `npx tsc --noEmit`
Expected: no type errors.

- [x] **Step 6: Record verification in the spec**

Update `docs/specs/chat-markdown-rendering/index.md`:
- Set `**Status**: Implemented` only after Step 5 passes.
- Replace `Pending implementation.` under `## Verification` with the exact commands run and their results.

## Self-Review

- Spec coverage: AC-1 → table mappings and test; AC-2 → wrapper plus block mappings and test; AC-3 → `pre` overrides and test; AC-4 → link/image mappings and test; AC-5 → no `ThreadView` change; AC-6 → Step 5.
- Step scan: each step names the file, exact classes, the command, and the expected result.
- Type consistency: `AssistantMarkdown` keeps its `{ source: string }` interface; no new exports.
- Review Focus: wide table, fenced block, and right-aligned column each get an assertion in Task 1.
- Proportion: one component, one focused test file, one short spec update.
