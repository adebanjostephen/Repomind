import { describe, expect, it } from "vitest";
import { classifyQuestion } from "@/lib/question-intent";

describe("classifyQuestion", () => {
  it.each([
    "What is this repository and how do I get started?",
    "Give me an overview of the architecture",
    "How do I install and run the project?",
    "Summarize the features in the README",
  ])("classifies %s as overview", (question) => {
    expect(classifyQuestion(question)).toBe("overview");
  });

  it.each([
    "Where is the retry logic implemented?",
    "Which file defines the RetryPolicy class?",
    "Explain src/lib/retry.ts",
    "Find the call site for handleRequest",
  ])("classifies %s as implementation", (question) => {
    expect(classifyQuestion(question)).toBe("implementation");
  });

  it("falls back to mixed for weak or tied signals", () => {
    expect(classifyQuestion("How do I configure the retry policy?")).toBe(
      "mixed",
    );
    expect(classifyQuestion("")).toBe("mixed");
  });
});
