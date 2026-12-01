// Small, dependency-free syntax highlighting for the playground's code views.
// Tokenizers are lenient: they never throw, and concatenating the token texts
// always reproduces the source exactly, so partial or invalid input still renders.

export type Language = "json" | "sql" | "csv" | "http" | "text";
export type TokenType = "key" | "string" | "number" | "literal" | "keyword" | "function" | "identifier" | "parameter" | "comment" | "punctuation";
export interface Token { text: string; type?: TokenType }

/** Larger sources render as plain text to keep the page responsive. */
export const HIGHLIGHT_LIMIT = 200_000;

type Classifier = TokenType | undefined | ((text: string, source: string, end: number) => TokenType | undefined);
type Rule = readonly [RegExp, Classifier];

const followedBy = (pattern: RegExp) => (source: string, end: number) => {
  pattern.lastIndex = end;
  return pattern.test(source);
};
const beforeColon = followedBy(/[ \t\r\n]*:/y);
const beforeParen = followedBy(/[ \t\r\n]*\(/y);

// SQLite's keyword list: https://sqlite.org/lang_keywords.html
const SQL_KEYWORDS = new Set(("ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN " +
  "BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE " +
  "CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END " +
  "ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP " +
  "GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY LAST " +
  "LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OTHERS OUTER OVER " +
  "PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME REPLACE " +
  "RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION TRIGGER " +
  "UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT STRICT TRUE FALSE " +
  "INTEGER REAL TEXT BLOB NUMERIC").split(" "));

const JSON_RULES: Rule[] = [
  [/\s+/y, undefined],
  [/"(?:[^"\\\n]|\\.)*"?/y, (_, source, end) => beforeColon(source, end) ? "key" : "string"],
  [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, "number"],
  [/(?:true|false|null)\b/y, "literal"],
  [/[{}[\],:]/y, "punctuation"],
  [/[^\s"{}[\],:\d-]+/y, undefined],
];

const SQL_RULES: Rule[] = [
  [/\s+/y, undefined],
  [/--[^\n]*/y, "comment"],
  [/\/\*[\s\S]*?(?:\*\/|$)/y, "comment"],
  [/[xX]'[^']*'?/y, "string"],
  [/'(?:[^']|'')*'?/y, "string"],
  [/"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]\n]*\]?/y, "identifier"],
  [/\?\d*|[:@$][A-Za-z_][\w$]*/y, "parameter"],
  [/(?:[A-Za-z_]|[^\x00-\x7F])(?:[\w$]|[^\x00-\x7F])*/y, (text, source, end) =>
    SQL_KEYWORDS.has(text.toUpperCase()) ? "keyword" : beforeParen(source, end) ? "function" : undefined],
  [/0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y, "number"],
  [/[(),;.]|[-+*/%<>=!|&~]+/y, "punctuation"],
];

const CSV_RULES: Rule[] = [
  [/\r?\n/y, undefined],
  [/,/y, "punctuation"],
  [/"(?:[^"]|"")*"(?=,|\r?\n|$)/y, "string"],
  [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=,|\r?\n|$)/y, "number"],
  [/[^,\r\n]+/y, undefined],
];

const HTTP_RULES: Rule[] = [
  [/^[A-Z]+(?= )/my, "keyword"],
  [/^[A-Za-z][A-Za-z0-9-]*(?=:)/my, "key"],
  [/[^\n]+|\n/y, undefined],
];

const RULES: Record<Exclude<Language, "text">, Rule[]> = { json: JSON_RULES, sql: SQL_RULES, csv: CSV_RULES, http: HTTP_RULES };

export function tokenize(source: string, language: Language): Token[] {
  if (language === "text") return source ? [{ text: source }] : [];
  const rules = RULES[language];
  const tokens: Token[] = [];
  const push = (text: string, type: TokenType | undefined) => {
    const last = tokens.at(-1);
    if (last && last.type === type) last.text += text;
    else tokens.push(type ? { text, type } : { text });
  };
  let index = 0;
  scan: while (index < source.length) {
    for (const [pattern, classify] of rules) {
      pattern.lastIndex = index;
      const match = pattern.exec(source);
      if (!match?.[0]) continue;
      const end = index + match[0].length;
      push(match[0], typeof classify === "function" ? classify(match[0], source, end) : classify);
      index = end;
      continue scan;
    }
    push(source[index]!, undefined);
    index++;
  }
  return tokens;
}

/** Picks JSON (which also covers NDJSON) when the text looks like it, otherwise the fallback. */
export function guessLanguage(source: string, fallback: Language = "text"): Language {
  return /^\s*[[{]/.test(source) ? "json" : fallback;
}

/** Replaces the target's children with highlighted text. Uses DOM nodes only, never HTML parsing. */
export function renderHighlighted(target: Element, source: string, language: Language) {
  const doc = target.ownerDocument;
  if (language === "text" || source.length > HIGHLIGHT_LIMIT) {
    target.replaceChildren(source);
    return;
  }
  const fragment = doc.createDocumentFragment();
  for (const token of tokenize(source, language)) {
    if (!token.type) { fragment.append(token.text); continue; }
    const span = doc.createElement("span");
    span.className = `tok-${token.type}`;
    span.textContent = token.text;
    fragment.append(span);
  }
  target.replaceChildren(fragment);
}

function valueDescriptor(element: HTMLTextAreaElement) {
  for (let proto: object | null = Object.getPrototypeOf(element); proto; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor) return descriptor;
  }
  return undefined;
}

/**
 * Turns a textarea into a highlighted editor by layering a highlighted <pre> beneath
 * transparent textarea text. The textarea stays the real control, so labels, undo,
 * selection, accessibility and form behavior are unchanged. Programmatic `value`
 * writes re-render too. Returns a function that detaches the listeners.
 */
export function attachHighlighting(textarea: HTMLTextAreaElement, language: Language): () => void {
  const doc = textarea.ownerDocument;
  const field = doc.createElement("div");
  field.className = "code-field";
  const backdrop = doc.createElement("pre");
  backdrop.className = "code-highlight";
  backdrop.setAttribute("aria-hidden", "true");
  const content = doc.createElement("code");
  backdrop.append(content);
  textarea.before(field);
  field.append(backdrop, textarea);
  textarea.setAttribute("wrap", "off");

  const sync = () => { content.style.transform = `translate(${-textarea.scrollLeft}px, ${-textarea.scrollTop}px)`; };
  const refresh = () => { renderHighlighted(content, textarea.value, language); sync(); };
  const descriptor = valueDescriptor(textarea);
  if (descriptor?.get && descriptor.set) {
    const { get, set } = descriptor;
    Object.defineProperty(textarea, "value", {
      configurable: true, enumerable: true,
      get() { return get.call(this) as string; },
      set(value: string) { set.call(this, value); refresh(); },
    });
  }
  textarea.addEventListener("input", refresh);
  textarea.addEventListener("scroll", sync);
  refresh();
  return () => {
    textarea.removeEventListener("input", refresh);
    textarea.removeEventListener("scroll", sync);
    Reflect.deleteProperty(textarea, "value");
  };
}
