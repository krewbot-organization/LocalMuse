/** Words in a field's name that say it holds an address. */
const WORDS = new Set(
  (
    "url uri iri href src link permalink domain subdomain host hostname fqdn web www weburl website webpage site sitemap endpoint server " +
    "origin address ip ipv feed rss webhook callback proxy"
  ).split(" "),
);
/** The same in what a schema says of a field. */
const SAID =
  /\b(?:ur[li]s?|https?|www|fqdn|rss|ip|(?:web ?)?(?:sites?|pages? address)|web ?pages?|links?|domains?|host ?(?:names?|s)?|endpoints?|feeds?|(?<!mail )address(?:es)?)\b/i;
const FORMATS = /^(?:ur[il]|iri|(?:idn-)?hostname|ipv[46])/i;

type Schema = Record<string, unknown>;

/** What `mayTakeAddress` reads, and what holds no field. Anything else that holds a schema isn't understood. */
const KNOWN = new Set(
  "type format pattern description title examples default const enum required properties additionalProperties patternProperties items prefixItems anyOf oneOf allOf then else $ref $defs definitions".split(
    " ",
  ),
);
const holdsSchema = (v: unknown) => !!v && typeof v === "object" && (!Array.isArray(v) || v.some((x) => x && typeof x === "object"));
const textsIn = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(textsIn) : [];

const named = (name: string) => {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  // `site_id` names a thing by its id; `url_or_id` doesn't.
  if (/^ids?$/.test(words.at(-1) ?? "") && !words.includes("or")) return false;
  if (words.at(-1) === "address" && /^e?mail$/.test(words.at(-2) ?? "")) return false;
  return /(?:^|[^c])ur[li]s?$/i.test(name) || words.some((w) => [w, w.replace(/s$/, ""), w.replace(/es$/, "")].some((x) => WORDS.has(x)));
};

/**
 * Whether a tool may take an address, by its input schema: a field named or described as one, at any depth. A schema
 * that doesn't say what it takes counts too, so only what's plainly something else is false.
 */
export function mayTakeAddress(root: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (s: unknown): boolean => {
    if (s === false) return false;
    if (!s || typeof s !== "object" || Array.isArray(s)) return true;
    if (seen.has(s)) return false;
    seen.add(s);
    const schema = s as Schema;
    if ("const" in schema || Array.isArray(schema.enum)) return false; // fixed choices
    const types = schema.type === undefined ? [] : [schema.type].flat();
    if (types.length && types.every((t) => t === "boolean" || t === "integer" || t === "number" || t === "null")) return false;
    if (typeof schema.format === "string" && FORMATS.test(schema.format)) return true;
    if (typeof schema.pattern === "string" && /http|www|:\\?\/\\?\/|\\\.\)?[^|]{0,3}\[a-z/i.test(schema.pattern)) return true;
    if (
      s !== root &&
      textsIn([schema.description, schema.title, schema.examples, schema.default]).some((t) => SAID.test(t.replace(/[_-]/g, " ")))
    )
      return true;
    if (Object.entries(schema).some(([k, v]) => !KNOWN.has(k) && holdsSchema(v))) return true;

    const parts: unknown[] = [];
    if (typeof schema.$ref === "string") parts.push(at(root, schema.$ref));
    for (const k of ["anyOf", "oneOf", "allOf", "prefixItems"]) if (Array.isArray(schema[k])) parts.push(...(schema[k] as unknown[]));
    for (const k of ["then", "else"]) if (k in schema) parts.push(schema[k]);
    const { properties, additionalProperties: more } = schema;
    if (properties !== undefined && (!properties || typeof properties !== "object" || Array.isArray(properties))) return true;
    const fields = properties && typeof properties === "object" ? Object.entries(properties) : [];
    if (fields.some(([name, field]) => named(name) && !harmless(field))) return true;
    parts.push(...fields.map(([, field]) => field));
    // Fields it doesn't name.
    if (schema.patternProperties || (more !== undefined && more !== false)) return true;
    if (types.includes("object") && !fields.length && more !== false && !parts.length) return true;
    if (types.includes("array") || "items" in schema) {
      if ("items" in schema) parts.push(...[schema.items].flat());
      else return true;
    }
    if (!types.length && !parts.length) return true;
    return parts.some(walk);
  };
  return walk(root);
}

/** A field that can't hold text of the caller's own. */
const harmless = (field: unknown) => {
  const { type, enum: choices } = (field ?? {}) as Schema;
  return Array.isArray(choices) || type === "boolean" || type === "integer" || type === "number";
};

const at = (root: unknown, ref: string): unknown =>
  ref.startsWith("#")
    ? ref
        .slice(1)
        .split("/")
        .filter(Boolean)
        .reduce<unknown>((v, k) => (v as Schema | undefined)?.[k.replaceAll("~1", "/").replaceAll("~0", "~")], root)
    : undefined;
