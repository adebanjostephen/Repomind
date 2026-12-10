import { describe, expect, it } from "vitest";

async function loadPacker() {
  const tokenBudgetModule = await import("@/lib/chat-token-budget").catch(
    () => null,
  );
  expect(tokenBudgetModule?.packRetrievedContext).toBeTypeOf("function");
  return tokenBudgetModule;
}

describe("packRetrievedContext", () => {
  it("packs highest-ranked chunks within the combined prompt budget", async () => {
    const packer = await loadPacker();
    if (!packer) return;

    const result = packer.packRetrievedContext(
      "You answer from the supplied source.",
      "What is the answer?",
      [
        {
          path: "src/first.ts",
          start_line: 1,
          end_line: 1,
          text: "const answer = 42;",
        },
        {
          path: "src/second.ts",
          start_line: 1,
          end_line: 1,
          text: "const fallback = 7;",
        },
      ],
      115,
    );

    expect(result.chunks.map((chunk) => chunk.path)).toEqual([
      "src/first.ts",
    ]);
    expect(result.userPrompt).toContain("const answer = 42;");
    expect(result.userPrompt).not.toContain("const fallback = 7;");
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(115);
    expect(result.skippedChunkCount).toBe(1);
  });

  it("splits an oversized chunk only at line boundaries and reports its excerpt lines", async () => {
    const packer = await loadPacker();
    if (!packer) return;

    const result = packer.packRetrievedContext(
      "sys",
      "q",
      [
        {
          path: "src/steps.ts",
          start_line: 20,
          end_line: 22,
          text: "const first = 1;\nconst second = 2;\nconst third = 3;",
        },
      ],
      95,
    );

    expect(result.chunks).toEqual([
      {
        path: "src/steps.ts",
        start_line: 20,
        end_line: 20,
        text: "const first = 1;",
      },
    ]);
    expect(result.userPrompt).toContain("const first = 1;");
    expect(result.userPrompt).not.toContain("const second = 2;");
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(95);
  });

  it("skips a chunk whose first line cannot fit without breaking later candidates", async () => {
    const packer = await loadPacker();
    if (!packer) return;

    const result = packer.packRetrievedContext(
      "sys",
      "q",
      [
        {
          path: "src/generated.ts",
          start_line: 1,
          end_line: 1,
          text: "x".repeat(300),
        },
        {
          path: "src/useful.ts",
          start_line: 8,
          end_line: 8,
          text: "return value;",
        },
      ],
      105,
    );

    expect(result.chunks.map((chunk) => chunk.path)).toEqual([
      "src/useful.ts",
    ]);
    expect(result.skippedChunkCount).toBe(1);
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(105);
  });

  it("numbers every packed block for citation markers", async () => {
    const packer = await loadPacker();
    if (!packer) return;

    const result = packer.packRetrievedContext(
      "sys",
      "q",
      [{ path: "src/a.ts", start_line: 4, end_line: 8, text: "code" }],
      1000,
    );

    expect(result.userPrompt).toContain("[1] src/a.ts (lines 4-8)");
  });

  it("rejects a system prompt and question that exceed the input budget", async () => {
    const packer = await loadPacker();
    if (!packer) return;

    expect(() =>
      packer.packRetrievedContext("S".repeat(500), "Q", [], 100),
    ).toThrow(/exceed the input token budget/i);
  });
});
