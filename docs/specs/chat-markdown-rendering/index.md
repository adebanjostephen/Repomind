# Chat markdown rendering

**Date**: 2026-12-10
**Status**: Implemented

## Summary

Assistant answers are model-authored Markdown. `ThreadView` already routes both
completed and streaming answers through `AssistantMarkdown`, but the renderer
only styled headings, paragraphs, lists, inline code, and links. GFM tables,
blockquotes, horizontal rules, emphasis, task-list checkboxes, and fenced code
blocks fell back to browser defaults, so table borders disappeared and block
spacing was uneven.

This change keeps the existing single renderer and completes its component map
so answers stay structured and readable without changing the ask pipeline, the
thread layout, or adding a Markdown dependency.

## Goals

- Render GFM Markdown, including tables, strikethrough, and task lists, as
  structured HTML.
- Keep wide tables inside the thread with a horizontal scroll container, visible
  cell borders, padded cells, and a distinct header row.
- Keep one typography source: the renderer wrapper owns the base size, line
  height, and text color; nested Markdown inherits them, while headings, code,
  and tables set only deliberate exceptions.
- Preserve the existing safety behavior: no images, and external links open in
  a new tab with `noopener noreferrer`.

## Non-goals

- Syntax highlighting or a copy button on code blocks.
- Rendering raw HTML from the model.
- Changing `/api/ask`, streaming, citations, or `ThreadView` layout.
- Dark mode.

## Findings

- `components/chat/assistant-markdown.tsx` already uses `react-markdown` with
  `remark-gfm`, so GFM tables are parsed; only presentation is missing.
- `components/chat/thread-view.tsx` renders `<AssistantMarkdown>` for persisted
  and streaming assistant messages. Both paths share the same component, so the
  renderer is the only file that needs to change.
- `docs/specs/0003-design-system-ui/index.md` sets assistant prose to base size
  and weight 400, headings to large size and weight 600, and inline code to the
  mono font on the muted surface.
- `tests/app/layout.test.ts` shows the project renders React components in
  Vitest without a DOM library, using `react-dom/server`. The renderer can be
  verified the same way.

## Decision

**Chosen approach**: complete the existing `AssistantMarkdown` component map.
No second Markdown path and no new dependency.

Why the alternatives do not fit:

- A separate Markdown renderer in `ThreadView` would duplicate the same mapping
  and split the treatment of persisted and streaming messages.
- A global Markdown stylesheet (for example a `prose` plugin) would add a
  dependency and couple assistant answers to app-wide CSS instead of the one
  component that owns answer rendering.

Calls made here (not asked in the interview):

- Tables use a rounded, bordered, `overflow-x-auto` wrapper. The table uses
  collapsed borders with column separators on cells and row separators on rows,
  a muted header, and alternating body row tint. This keeps a full grid without
  doubling the outer border.
- GFM column alignment is preserved: `th` and `td` map the `align` attribute to
  left, center, or right text alignment.
- Tables and fenced code use the small type step; body prose and lists inherit
  the base type step from the wrapper.
- Inline code uses a relative `0.9em` size so it scales with surrounding text.
  Inside `pre`, the renderer removes the inline chip's background, padding, and
  radius so a fenced block reads as one surface.
- Blockquotes inherit muted text through a muted wrapper; paragraphs and list
  items deliberately do not set their own color so this inheritance works.
- Fenced code blocks scroll horizontally instead of wrapping. No copy control
  is added.
- Images remain suppressed.

## Implementation

- Modify `components/chat/assistant-markdown.tsx`: add mappings for `h4`-`h6`,
  `strong`, `em`, `del`, `blockquote`, `hr`, `pre`, `table`, `thead`, `tbody`,
  `tr`, `th`, `td`, and task-list `input`; adjust existing block spacing.
- Add `tests/components/assistant-markdown.test.tsx`: render the component to
  static markup and assert the table container, borders, alignment, code block,
  blockquote, rule, and inherited prose styles.
- No change to `components/chat/thread-view.tsx`.

## Acceptance criteria

- **AC-1**: A GFM table renders inside a horizontally scrollable, rounded,
  bordered container with a `<thead>`, padded `th`/`td` cells, visible borders,
  a muted header row, and preserved column alignment.
- **AC-2**: Headings, paragraphs, lists, blockquotes, rules, emphasis, links,
  and inline code keep readable spacing and inherit the wrapper's base size,
  line height, and color where no deliberate exception applies.
- **AC-3**: Fenced code blocks scroll horizontally and do not show the inline
  code chip's background, padding, or radius.
- **AC-4**: Images remain suppressed and links keep `target="_blank"` with
  `rel="noopener noreferrer"`.
- **AC-5**: Completed and streaming assistant messages both use the same
  renderer; `ThreadView` wiring is unchanged.
- **AC-6**: ESLint on the changed files, `npx tsc --noEmit`, and the focused
  Vitest file pass. Full-repo lint is expected to remain blocked by the
  pre-existing `new-chat-canvas.tsx` effect errors until that file is fixed.

## Verification

- `npx vitest run tests/components/assistant-markdown.test.tsx` — 3 tests passed.
- `npx tsc --noEmit` — passed with no type errors.
- `npx eslint components/chat/assistant-markdown.tsx tests/components/assistant-markdown.test.tsx` — passed.
- `npm run lint` — still reports two pre-existing `react-hooks/set-state-in-effect`
  errors in `components/chat/new-chat-canvas.tsx:84` and `:90`. That file is not
  part of this change.
