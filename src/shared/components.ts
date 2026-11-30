/** Figma separates variant properties with ", " and key from value with "=", so neither may appear inside. */
const RESERVED = /[=,]/;

/** `{ State: "Open", Size: "L" }` -> `"State=Open, Size=L"`, keeping the given order. */
export function variantName(props: Record<string, string | boolean>): string {
  const parts = Object.entries(props).map(([key, raw]) => {
    const k = key.trim();
    const v = String(raw).trim();
    if (!k || !v) throw new Error(`variant property "${key}" needs a name and a value`);
    if (RESERVED.test(k) || RESERVED.test(v)) throw new Error(`"${key}=${raw}": "=" and "," are not allowed`);
    return `${k}=${v}`;
  });
  if (!parts.length) throw new Error("a variant needs at least one property");
  return parts.join(", ");
}

/** `"State=Open, Size=L"` -> `{ State: "Open", Size: "L" }`. Parts without "=" are ignored. */
export function parseVariantName(name: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of name.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Component property keys carry a `#id` suffix (`Label#12:0`) except variant properties. Accepts the full key
 * or the plain name; fails on unknown or ambiguous names, listing what exists.
 */
export function resolvePropertyKey(definitions: Record<string, unknown>, name: string): string {
  if (name in definitions) return name;
  const matches = Object.keys(definitions).filter((key) => key.split("#")[0] === name);
  if (matches.length === 1) return matches[0];
  const known = Object.keys(definitions).map((key) => key.split("#")[0]);
  if (!matches.length) throw new Error(`no component property "${name}"; available: ${known.join(", ") || "none"}`);
  throw new Error(`"${name}" matches several properties (${matches.join(", ")}); use the full key`);
}

export function resolveProperties<V>(definitions: Record<string, unknown>, props: Record<string, V>) {
  return Object.fromEntries(
    Object.entries(props).map(([name, value]) => [resolvePropertyKey(definitions, name), value]),
  );
}
