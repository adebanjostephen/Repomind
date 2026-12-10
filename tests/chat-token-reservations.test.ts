import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const localDatabaseUrl =
  process.env.CHAT_TOKEN_TEST_DATABASE_URL ||
  "postgresql://repomind:repomind@127.0.0.1:5432/repomind";
const localDatabaseHost = new URL(localDatabaseUrl).hostname;
const canUseLocalDatabase = [
  "localhost",
  "127.0.0.1",
  "::1",
].includes(localDatabaseHost);

let adminPool: Pool;
let testPool: Pool;
let testSchema: string;

async function loadReservationStore() {
  const reservationModule = await import("@/lib/chat-token-reservations").catch(
    () => null,
  );
  expect(reservationModule?.createChatTokenReservationStore).toBeTypeOf(
    "function",
  );
  return reservationModule;
}

describe("chat token reservation store", () => {
  beforeAll(async () => {
    if (!canUseLocalDatabase) return;

    testSchema = `chat_token_test_${randomUUID().replace(/-/g, "")}`;
    adminPool = new Pool({ connectionString: localDatabaseUrl, max: 1 });
    await adminPool.query(`CREATE SCHEMA "${testSchema}"`);
    testPool = new Pool({
      connectionString: localDatabaseUrl,
      max: 8,
      options: `-c search_path=${testSchema}`,
    });
    await testPool.query(`
      CREATE TABLE ask_token_reservations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        model text NOT NULL,
        reserved_tokens integer NOT NULL CHECK (reserved_tokens > 0),
        actual_tokens integer CHECK (actual_tokens >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      )
    `);
    await testPool.query(
      "CREATE INDEX ask_token_reservations_model_expires_idx ON ask_token_reservations (model, expires_at)",
    );
  });

  afterAll(async () => {
    await testPool?.end();
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA "${testSchema}" CASCADE`);
      await adminPool.end();
    }
  });

  it("admits a reservation within the rolling model budget", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    const result = await store.reserveChatTokens({
      model: "test/within-budget",
      reservedTokens: 650,
      limit: 1000,
    });

    expect(result.admitted).toBe(true);
    if (result.admitted) expect(result.id).toMatch(/[0-9a-f-]{36}/);
  });

  it("rejects a reservation that would exceed the rolling budget and reports retry delay", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    await store.reserveChatTokens({
      model: "test/over-budget",
      reservedTokens: 800,
      limit: 1000,
    });

    const result = await store.reserveChatTokens({
      model: "test/over-budget",
      reservedTokens: 300,
      limit: 1000,
    });

    expect(result).toEqual({
      admitted: false,
      retryAfterSeconds: expect.any(Number),
    });
    if (!result.admitted) {
      expect(result.retryAfterSeconds).toBeGreaterThan(0);
      expect(result.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("serializes simultaneous reservations for the same model", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        store.reserveChatTokens({
          model: "test/concurrent",
          reservedTokens: 700,
          limit: 1000,
        }),
      ),
    );

    expect(results.filter((result) => result.admitted)).toHaveLength(1);
    expect(results.filter((result) => !result.admitted)).toHaveLength(3);
  });

  it("does not count expired reservations", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    const beforeExpiry = new Date("2026-01-01T00:00:00.000Z");
    const expired = await store.reserveChatTokens({
      model: "test/expired",
      reservedTokens: 900,
      limit: 1000,
      now: beforeExpiry,
    });
    expect(expired.admitted).toBe(true);

    const afterExpiry = await store.reserveChatTokens({
      model: "test/expired",
      reservedTokens: 900,
      limit: 1000,
      now: new Date("2026-01-01T00:01:01.000Z"),
    });

    expect(afterExpiry.admitted).toBe(true);
  });

  it("reconciles successful usage while preserving unknown reservations", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    const settled = await store.reserveChatTokens({
      model: "test/reconciled",
      reservedTokens: 800,
      limit: 1000,
    });
    expect(settled.admitted).toBe(true);
    if (!settled.admitted) return;

    await store.reconcileChatTokenReservation(settled.id, 200);
    const afterReconcile = await store.reserveChatTokens({
      model: "test/reconciled",
      reservedTokens: 700,
      limit: 1000,
    });
    expect(afterReconcile.admitted).toBe(true);

    await store.reserveChatTokens({
      model: "test/unknown",
      reservedTokens: 900,
      limit: 1000,
    });
    const whileUnknown = await store.reserveChatTokens({
      model: "test/unknown",
      reservedTokens: 200,
      limit: 1000,
    });
    expect(whileUnknown.admitted).toBe(false);
  });

  it("rejects invalid actual token usage before updating a reservation", async () => {
    const reservationModule = await loadReservationStore();
    if (!reservationModule || !canUseLocalDatabase) return;

    const store = reservationModule.createChatTokenReservationStore(testPool);
    const reservation = await store.reserveChatTokens({
      model: "test/invalid-usage",
      reservedTokens: 300,
      limit: 1000,
    });
    expect(reservation.admitted).toBe(true);
    if (!reservation.admitted) return;

    await expect(
      store.reconcileChatTokenReservation(reservation.id, -1),
    ).rejects.toThrow("Actual token usage must be a nonnegative integer.");
  });
});
