import type { Components } from "react-markdown";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

import type { Citation } from "@/lib/citation";
import { remarkCitationLinks } from "@/lib/remark-citation-links";

function alignmentClass(align?: string) {
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  return "text-left";
}

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h2 className="mt-3 mb-0 text-lg font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h2>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3 mb-0 text-lg font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 mb-0 text-base font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-0 text-sm font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-3 mb-0 text-sm font-semibold leading-snug text-muted-foreground first:mt-0">
      {children}
    </h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-3 mb-0 text-sm font-semibold leading-snug text-muted-foreground first:mt-0">
      {children}
    </h6>
  ),
  p: ({ children }) => <p>{children}</p>,
  ol: ({ children }) => (
    <ol className="flex list-decimal flex-col gap-1 pl-5 marker:text-muted-foreground">
      {children}
    </ol>
  ),
  ul: ({ children }) => (
    <ul className="flex list-disc flex-col gap-1 pl-5 marker:text-muted-foreground">
      {children}
    </ul>
  ),
  li: ({ children }) => <li className="pl-1">{children}</li>,
  strong: ({ children }) => (
    <strong className="font-semibold">{children}</strong>
  ),
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => (
    <del className="text-muted-foreground line-through">{children}</del>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-4 border-accent/40 pl-4 text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="border-border" />,
  code: ({ children }) => (
    <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.9em] text-foreground">
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg border border-border bg-muted p-4 text-sm leading-relaxed [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:font-mono [&_code]:text-sm">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="w-full overflow-x-auto rounded-lg border border-border">
      <table className="w-full border-collapse text-left text-sm">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted">{children}</thead>,
  tbody: ({ children }) => (
    <tbody className="[&>tr:last-child>td]:border-b-0 [&>tr:nth-child(even)]:bg-muted/40">
      {children}
    </tbody>
  ),
  tr: ({ children }) => <tr>{children}</tr>,
  th: ({ children, style, align }) => (
    <th
      style={style}
      className={`border-b border-r border-border px-3 py-2 align-top font-semibold text-foreground last:border-r-0 ${alignmentClass(align)}`}
    >
      {children}
    </th>
  ),
  td: ({ children, style, align }) => (
    <td
      style={style}
      className={`border-b border-r border-border px-3 py-2 align-top last:border-r-0 ${alignmentClass(align)}`}
    >
      {children}
    </td>
  ),
  input: ({ checked, disabled }) => (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      readOnly
      className="mr-1.5 h-4 w-4 translate-y-0.5 align-middle accent-accent"
    />
  ),
  img: () => null,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="break-words text-foreground underline underline-offset-4 hover:text-muted-foreground"
    >
      {children}
    </a>
  ),
};

type AssistantMarkdownProps = {
  source: string;
  citations?: Citation[];
};

export function AssistantMarkdown({
  source,
  citations = [],
}: AssistantMarkdownProps) {
  return (
    <div className="flex min-w-0 flex-col gap-3 text-base leading-relaxed text-foreground">
      <Markdown
        remarkPlugins={[remarkGfm, remarkCitationLinks(citations)]}
        components={markdownComponents}
      >
        {source}
      </Markdown>
    </div>
  );
}
