/**
 * Bundle scan: the app's JavaScript names endpoints it never called while you watched. Pulls out
 * API path literals (template slots become {param}) and GraphQL documents with their fragments.
 * ponytail: regexes over the source, no JS parser; concatenated paths ("/api/x/" + id) come out
 * as their static prefix. Add a parser if a site's bundles defeat this.
 */

export interface BundleFindings {
  /** Path templates whose first segment is one of the API bases seen in traffic. */
  paths: Set<string>;
  /** GraphQL operation name -> full document, its fragments appended. */
  graphql: Map<string, { type: "query" | "mutation" | "subscription"; text: string }>;
}

const ASSET = /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|woff2?|ttf|html?|json|txt|md)$/i;
const STRING = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
// a name must be followed by GraphQL syntax, so prose like "query timeout" is not taken
const GQL_START = /\b(?:(query|mutation|subscription)\s+([A-Za-z_]\w*)\s*[({@]|(fragment)\s+([A-Za-z_]\w*)\s+on\s+[A-Za-z_]\w*\s*[{@])/g;

// what is left of a GraphQL document once comments and string arguments are gone; JS code
// caught between braces (`"query timeout {" + x + "}"`) has quotes, plus signs or semicolons
const GQL_CHARS = /^[\w\s{}()[\]:$!,.@=-]*$/;
const looksGql = (t: string) => GQL_CHARS.test(t.replace(/#[^\n]*/g, "").replace(/:\s*"(?:\\.|[^"\\])*"/g, ": s"));

const unescape = (s: string) => s.replace(/\\n/g, "\n").replace(/\\t/g, " ").replace(/\\(["'`\\])/g, "$1");

/** Text from a `{` to its matching `}`; null if unbalanced within maxLen. */
function block(src: string, from: number, maxLen = 20_000): string | null {
  const open = src.indexOf("{", from);
  if (open < 0 || open - from > 2000) return null;
  let depth = 0;
  for (let i = open; i < Math.min(src.length, open + maxLen); i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(from, i + 1);
  }
  return null;
}

export function scanBundle(source: string, apiBases: Set<string>, into: BundleFindings = { paths: new Set(), graphql: new Map() }): BundleFindings {
  for (const m of source.matchAll(STRING)) {
    const raw = m[2].replace(/\$\{[^}]*\}/g, "{param}");
    let path = raw;
    if (/^https?:\/\//.test(raw)) {
      try {
        path = new URL(raw.replace(/\{param\}/g, "x")).pathname.replace(/\/x(?=\/|$)/g, "/{param}");
      } catch {
        continue;
      }
    }
    if (!path.startsWith("/") || path.startsWith("//") || path.length > 200 || /\s|[<>"]/.test(path) || ASSET.test(path)) continue;
    path = path.split(/[?#]/)[0].replace(/\/+$/, "");
    if (apiBases.has(`/${path.split("/")[1] ?? ""}`) && path.split("/").length > 2) into.paths.add(path);
  }

  const fragments = new Map<string, string>();
  const ops: { type: "query" | "mutation" | "subscription"; name: string; text: string }[] = [];
  const text = unescape(source);
  for (const m of text.matchAll(GQL_START)) {
    const body = block(text, m.index!);
    if (!body || !looksGql(body)) continue;
    if (m[3]) fragments.set(m[4], body);
    else ops.push({ type: m[1] as "query", name: m[2], text: body });
  }
  for (const op of ops) {
    const used = new Set<string>();
    const add = (t: string) => {
      for (const [, f] of t.matchAll(/\.\.\.\s*([A-Za-z_]\w*)/g)) {
        if (f === "on" || used.has(f) || !fragments.has(f)) continue;
        used.add(f);
        add(fragments.get(f)!);
      }
    };
    add(op.text);
    if (!into.graphql.has(op.name)) into.graphql.set(op.name, { type: op.type, text: [op.text, ...[...used].map((f) => fragments.get(f)!)].join("\n") });
  }
  return into;
}
