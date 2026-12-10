export function buildRepositoryMap(
  paths: string[],
  maxEntries = 40,
): string {
  if (paths.length === 0) return "";

  const normalized = [...new Set(paths.map((p) => p.replace(/\\/g, "/")))].filter(
    (p) => p.length > 0,
  );
  if (normalized.length === 0) return "";

  const directories = new Set<string>();
  const files = new Set<string>();

  for (const path of normalized) {
    const segments = path.split("/").filter(Boolean);
    if (segments.length > 1) {
      directories.add(`${segments[0]}/`);
    }

    const basename = segments[segments.length - 1] ?? path;
    const lowerBasename = basename.toLowerCase();
    const isRootFile = segments.length === 1;
    const isUnderDocs = segments[0]?.toLowerCase() === "docs";
    const isNamedDoc =
      lowerBasename.startsWith("readme") ||
      lowerBasename.startsWith("contributing") ||
      lowerBasename.startsWith("architecture");

    if (isRootFile || isUnderDocs || isNamedDoc) {
      files.add(path);
    }
  }

  const sortedDirectories = [...directories].sort().slice(0, maxEntries);
  const sortedFiles = [...files].sort().slice(0, maxEntries);

  return `Repository map:\ndirectories: ${sortedDirectories.join(", ")}\nfiles: ${sortedFiles.join(", ")}`;
}
