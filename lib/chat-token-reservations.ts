import type { Pool, PoolClient } from "pg";
import { pool } from "@/lib/db";

const RESERVATION_WINDOW_SECONDS = 60;

export type ReservationResult =
  | { admitted: true; id: string }
  | { admitted: false; retryAfterSeconds: number };

export interface ReserveChatTokensOptions {
  model: string;
  reservedTokens: number;
  limit: number;
  now?: Date;
}

export interface ChatTokenReservationStore {
  reserveChatTokens(
    options: ReserveChatTokensOptions,
  ): Promise<ReservationResult>;
  reconcileChatTokenReservation(
    id: string,
    actualTokens: number,
  ): Promise<void>;
}

export function createChatTokenReservationStore(
  databasePool: Pick<Pool, "connect">,
): ChatTokenReservationStore {
  async function reserveChatTokens({
    model,
    reservedTokens,
    limit,
    now = new Date(),
  }: ReserveChatTokensOptions): Promise<ReservationResult> {
    validateReservation(model, reservedTokens, limit, now);
    const client = await databasePool.connect();
    let transactionOpen = false;

    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await lockModel(client, model);
      await client.query(
        "DELETE FROM ask_token_reservations WHERE model = $1 AND expires_at <= $2",
        [model, now],
      );

      const { rows } = await client.query<{
        used_tokens: string;
        next_expiry: Date | null;
      }>(
        `SELECT
           COALESCE(SUM(COALESCE(actual_tokens, reserved_tokens)), 0)::text AS used_tokens,
           MIN(expires_at) AS next_expiry
         FROM ask_token_reservations
         WHERE model = $1 AND expires_at > $2`,
        [model, now],
      );
      const usedTokens = Number(rows[0]?.used_tokens ?? 0);

      if (usedTokens + reservedTokens > limit) {
        await client.query("COMMIT");
        transactionOpen = false;
        const nextExpiry = rows[0]?.next_expiry;
        const retryAfterSeconds = nextExpiry
          ? Math.max(
              1,
              Math.ceil((new Date(nextExpiry).getTime() - now.getTime()) / 1000),
            )
          : RESERVATION_WINDOW_SECONDS;
        return { admitted: false, retryAfterSeconds };
      }

      const expiresAt = new Date(
        now.getTime() + RESERVATION_WINDOW_SECONDS * 1000,
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO ask_token_reservations
           (model, reserved_tokens, created_at, expires_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [model, reservedTokens, now, expiresAt],
      );

      await client.query("COMMIT");
      transactionOpen = false;
      return { admitted: true, id: inserted.rows[0].id };
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function reconcileChatTokenReservation(
    id: string,
    actualTokens: number,
  ): Promise<void> {
    if (!Number.isInteger(actualTokens) || actualTokens < 0) {
      throw new RangeError("Actual token usage must be a nonnegative integer.");
    }

    const client = await databasePool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const reservation = await client.query<{ model: string }>(
        "SELECT model FROM ask_token_reservations WHERE id = $1",
        [id],
      );
      if (reservation.rows.length === 0) {
        throw new Error("Chat token reservation was not found.");
      }

      await lockModel(client, reservation.rows[0].model);
      await client.query(
        "UPDATE ask_token_reservations SET actual_tokens = $2 WHERE id = $1",
        [id, actualTokens],
      );
      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return { reserveChatTokens, reconcileChatTokenReservation };
}

const defaultStore = createChatTokenReservationStore(pool);

export const reserveChatTokens = defaultStore.reserveChatTokens;
export const reconcileChatTokenReservation =
  defaultStore.reconcileChatTokenReservation;

async function lockModel(
  client: PoolClient,
  model: string,
): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`repomind-chat-token-budget:${model}`],
  );
}

function validateReservation(
  model: string,
  reservedTokens: number,
  limit: number,
  now: Date,
): void {
  if (!model.trim()) throw new TypeError("Model is required.");
  if (!Number.isInteger(reservedTokens) || reservedTokens <= 0) {
    throw new RangeError("Reserved tokens must be a positive integer.");
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("Token limit must be a positive integer.");
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError("Reservation time must be a valid date.");
  }
  if (reservedTokens > limit) {
    throw new RangeError("Reservation cannot exceed the model token limit.");
  }
}
