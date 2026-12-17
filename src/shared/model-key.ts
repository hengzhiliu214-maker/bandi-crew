export function modelKey(raw: string): string {
  let id = raw.trim();
  if (id.startsWith("[")) {
    try {
      const pair: unknown = JSON.parse(id);
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[1] === "string") id = pair[1];
    } catch { return id; }
  }
  return id.trim().toLowerCase().replace(/^custom-local:/, "").replace(/\[[a-z0-9_-]+\]$/, "");
}
