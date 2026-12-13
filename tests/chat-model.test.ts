import { describe, expect, it } from "vitest";
import { getGroqModelName } from "@/lib/chat-model";

describe("getGroqModelName", () => {
  it("uses gpt-oss-120b when no Groq model override is configured", () => {
    expect(getGroqModelName(undefined)).toBe("openai/gpt-oss-120b");
  });

  it("preserves an explicitly configured Groq model", () => {
    expect(getGroqModelName("custom/model")).toBe("custom/model");
  });
});
