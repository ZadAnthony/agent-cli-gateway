import { createHash } from "node:crypto";

function canonicalJsonValue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonValue(item) ?? "null").join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(source).sort()) {
      const encoded = canonicalJsonValue(source[key]);
      if (encoded !== undefined) fields.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function canonicalJson(value: unknown): string {
  const encoded = canonicalJsonValue(value);
  if (encoded === undefined) throw new TypeError("value is not JSON serializable");
  return encoded;
}

export function immutableRequestHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}
