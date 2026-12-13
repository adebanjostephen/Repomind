import { describe, expect, it } from "vitest";
import { rerankChunks } from "@/lib/retrieval-ranking";

const chunk = (
  path: string,
  distance: number,
  text = "const value = 1;",
) => ({
  path,
  start_line: 1,
  end_line: 10,
  text,
  distance,
});

describe("rerankChunks", () => {
  it("prefers a README for overview questions", () => {
    const ranked = rerankChunks({
      question: "What is this repository?",
      intent: "overview",
      chunks: [
        chunk("src/main.ts", 0.1),
        chunk("README.md", 0.2),
        chunk("src/main.test.ts", 0.05),
      ],
    });

    expect(ranked[0].path).toBe("README.md");
  });

  it("prefers matching source files for implementation questions", () => {
    const ranked = rerankChunks({
      question: "Where is the retry logic implemented?",
      intent: "implementation",
      chunks: [
        chunk("README.md", 0.1),
        chunk("src/main.test.ts", 0.2),
        chunk("src/retry.ts", 0.3, "export function retry() {}"),
      ],
    });

    expect(ranked[0].path).toBe("src/retry.ts");
  });

  it("keeps mixed questions on vector order with half-weight boosts", () => {
    const ranked = rerankChunks({
      question: "How do I configure retry?",
      intent: "mixed",
      chunks: [chunk("README.md", 0.5), chunk("src/retry.ts", 0.1)],
    });

    expect(ranked[0].path).toBe("src/retry.ts");
  });
});
