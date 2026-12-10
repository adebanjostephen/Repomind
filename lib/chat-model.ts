const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

export function getGroqModelName(modelOverride: string | undefined): string {
  return modelOverride || DEFAULT_GROQ_MODEL;
}
