/**
 * Minimal, dependency-free readers for the published openEHR specification HTML
 * (Asciidoctor class tables) and the openEHR FHIR terminology XML exports.
 */

export interface SpecMember {
  /** Cardinality as printed in the class table, e.g. `1..1`. */
  cardinality: string;
  /** Signature as plain text, e.g. `versions: List<OBJECT_REF>` or `trunk_version (): String`. */
  signature: string;
  /** Verbatim meaning text (Markdown: `code` spans, paragraphs, bullet lists, "Note:" paragraphs). */
  definition: string;
}

export interface SpecClass {
  document: string;
  abstract: boolean;
  description: string;
  attributes: Record<string, SpecMember>;
  functions: Record<string, SpecMember>;
}

/** Resolves `CLASS.member` to an attribute, or else a function, of an extracted class. */
export function specMember(classes: Record<string, SpecClass>, ref: string): SpecMember | undefined {
  const [cls, member] = ref.split(".");
  const entry = classes[cls!];
  return entry && (Object.hasOwn(entry.attributes, member!) ? entry.attributes[member!] : Object.hasOwn(entry.functions, member!) ? entry.functions[member!] : undefined);
}

export interface SpecDocument {
  /** Document title from the HTML `<title>`. */
  title: string;
  /** Specification component and release, e.g. `RM Release-1.1.0`. */
  release: string;
  /** Release-pinned URL of the published page. */
  url: string;
  /** Local file name the text was extracted from. */
  file: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Converts a table cell's HTML to compact Markdown, preserving the wording. */
export function htmlToMarkdown(html: string): string {
  const BREAK = "\u0000";
  const blocks = decodeEntities(html
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => `\`${inner.replace(/<[^>]+>/g, "")}\``)
    .replace(/<li[^>]*>/gi, `${BREAK}- `)
    .replace(/<\/(p|div|ul|ol|li|pre)>|<br\s*\/?>/gi, BREAK)
    .replace(/<[^>]+>/g, ""))
    .split(BREAK).map((b) => b.replace(/\s+/g, " ").trim()).filter(Boolean);
  // Consecutive list items share a line break; other blocks are separate paragraphs.
  return blocks.map((b, i) => (i === 0 ? "" : b.startsWith("- ") && blocks[i - 1]!.startsWith("- ") ? "\n" : "\n\n") + b).join("");
}

const plain = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** Reads release metadata from a specification page; `page` is its published file name. */
export function specDocument(html: string, file: string, page: string): SpecDocument {
  const title = plain(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? file);
  const release = /\b([A-Z]+) Release-(\d+\.\d+\.\d+)\b/.exec(plain(html));
  if (!release) throw new Error(`No component release found in ${file}`);
  return { title, release: `${release[1]} Release-${release[2]}`, file,
    url: `https://specifications.openehr.org/releases/${release[1]}/Release-${release[2]}/${page}` };
}

/** Extracts every class definition table in a specification page. */
export function specClasses(html: string, document: string): Map<string, SpecClass> {
  const classes = new Map<string, SpecClass>();
  // Admonitions (notes, warnings) are nested tables; flatten them into "Note: ..." paragraphs first.
  const flat = html.replace(
    /<div class="admonitionblock \w+">\s*<table>\s*<tr>\s*<td class="icon">\s*<div class="title">([^<]*)<\/div>\s*<\/td>\s*<td class="content">([\s\S]*?)<\/td>\s*<\/tr>\s*<\/table>\s*<\/div>/g,
    (_, title: string, content: string) => `<div class="paragraph"><p>${title}: ${content}</p></div>`);
  for (const [table] of flat.matchAll(/<table class="tableblock[^"]*">[\s\S]*?<\/table>/g)) {
    if (/<table\b/.test(table.slice(1))) throw new Error(`Unexpected nested table in ${document}`);
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1]!.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/g)].map((c) => c[2]!));
    if (plain(rows[0]?.[0] ?? "") !== "Class") continue;
    const heading = plain(rows[0]![1] ?? "");
    const name = /^([A-Z][A-Z0-9_]*)/.exec(heading)?.[1];
    if (!name) continue;
    const entry: SpecClass = { document, abstract: /\(abstract\)/.test(heading), description: "", attributes: {}, functions: {} };
    let section = "";
    for (const cells of rows.slice(1)) {
      const label = plain(cells[0] ?? "");
      if (label === "Description") { entry.description = htmlToMarkdown(cells[1] ?? ""); continue; }
      if (cells.length === 3 && /^[A-Z][a-z]+$/.test(label) && plain(cells[1]!) === "Signature") { section = label; continue; }
      const target = section === "Attributes" ? entry.attributes : section === "Functions" ? entry.functions : undefined;
      if (!target || cells.length !== 3) continue;
      const member = /^\s*(?:<p[^>]*>)?\s*<strong>([a-z_][a-z0-9_]*)<\/strong>/i.exec(cells[1]!)?.[1];
      if (!member) throw new Error(`Unreadable ${section} row in ${name} (${document})`);
      if (target[member]) continue; // overloads: keep the first definition
      target[member] = { cardinality: label, signature: plain(cells[1]!), definition: htmlToMarkdown(cells[2]!) };
    }
    if (classes.has(name)) throw new Error(`Duplicate class ${name} in ${document}`);
    classes.set(name, entry);
  }
  return classes;
}

export interface Vocabulary {
  title: string;
  version: string;
  codeSystem: string;
  valueSet: string;
  concepts: { code: string; display: string }[];
}

const attr = (xml: string, tag: string) => decodeEntities(new RegExp(`<${tag} value="([^"]*)"`).exec(xml)?.[1] ?? "");

/** Reads an openEHR FHIR CodeSystem and ValueSet (XML) pair; designations are not retained. */
export function vocabulary(codeSystemXml: string, valueSetXml: string): Vocabulary {
  if (!/<CodeSystem\b/.test(codeSystemXml) || !/<ValueSet\b/.test(valueSetXml)) throw new Error("Expected FHIR CodeSystem and ValueSet XML");
  const header = (xml: string) => xml.slice(0, xml.search(/<(concept|compose)>/));
  const codeSystem = attr(header(codeSystemXml), "url");
  if (attr(valueSetXml.slice(valueSetXml.indexOf("<include>")), "system") !== codeSystem) throw new Error(`ValueSet does not include ${codeSystem}`);
  return {
    title: attr(header(codeSystemXml), "title"), version: attr(header(codeSystemXml), "version"),
    codeSystem, valueSet: attr(header(valueSetXml), "url"),
    concepts: [...codeSystemXml.matchAll(/<concept>\s*<code value="([^"]*)"\/>\s*<display value="([^"]*)"\/>/g)]
      .map((m) => ({ code: decodeEntities(m[1]!), display: decodeEntities(m[2]!) })),
  };
}
