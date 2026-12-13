import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { buildCitation } from "@/lib/citation";

type StoredCitation = {
  path: string;
  startLine: number;
  endLine: number;
  blockIndices?: number[] | null;
  symbol?: string | null;
  commitSha?: string | null;
};

type HistoryRow = {
  id: string;
  role: string;
  content: string;
  createdAt: Date | string;
  sourceId: string;
  sourceKind: string;
  identity: string;
  citations: StoredCitation[] | null;
};

export async function GET(
  _request: NextRequest,
  props: { params: Promise<{ sourceId: string }> },
) {
  try {
    const { sourceId } = await props.params;

    if (!sourceId) {
      return NextResponse.json(
        { error: "sourceId is required." },
        { status: 400 },
      );
    }

    const messagesResult = await db.execute(sql`
      SELECT m.id, m.role, m.content, m.created_at AS "createdAt",
             s.id AS "sourceId", s.kind AS "sourceKind", s.identity,
             COALESCE(
               json_agg(
                 json_build_object(
                   'path', c.path,
                   'startLine', c.start_line,
                   'endLine', c.end_line,
                   'blockIndices', c.block_indices,
                   'symbol', c.symbol,
                   'commitSha', c.commit_sha
                 )
               ) FILTER (WHERE c.id IS NOT NULL),
               '[]'
             ) AS citations
      FROM messages m
      JOIN chats ch ON m.chat_id = ch.id
      JOIN sources s ON ch.source_id = s.id
      LEFT JOIN citations c ON c.message_id = m.id
      WHERE ch.source_id = ${sourceId}
      GROUP BY m.id, m.role, m.content, m.created_at, s.id, s.kind, s.identity
      ORDER BY m.created_at ASC
    `);

    const rows = messagesResult.rows as unknown as HistoryRow[];
    const messages = rows.map((row) => ({
      ...row,
      citations: (row.citations ?? []).map((citation) =>
        buildCitation({
          sourceId: row.sourceId,
          sourceKind: row.sourceKind,
          identity: row.identity,
          path: citation.path,
          startLine: citation.startLine,
          endLine: citation.endLine,
          blockIndices: citation.blockIndices ?? undefined,
          symbol: citation.symbol ?? undefined,
          commitSha: citation.commitSha,
        }),
      ),
    }));

    return NextResponse.json({ messages }, { status: 200 });
  } catch (err: unknown) {
    const errorMsg =
      err instanceof Error ? err.message : "Failed to load chat thread.";
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}
