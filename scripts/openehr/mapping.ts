/** The curated table/column → openEHR mapping, and the extracted definitions it draws on. */
import { readFile } from "node:fs/promises";
import type { SpecClass, SpecDocument, Vocabulary } from "./spec.js";

export interface ColumnMapping {
  /** Short label (authored). */
  short: string;
  /** `CLASS.attribute` whose verbatim specification text is the definition. */
  rm?: string;
  /** Authored definition, for columns with no specification equivalent. Exclusive with `rm`. */
  definition?: string;
  /** openEHR RM path the column holds, recorded as an `openehr` element mapping. Defaults to `rm`. */
  map?: string;
  /** Authored implementation note: storage form, derivation, relationship to the RM. */
  comment?: string;
  meaningWhenMissing?: string;
  /** openEHR vocabulary id (e.g. `audit_change_type`) whose codes the column holds. */
  vocabulary?: string;
  /** ViewDefinition column name; defaults to the physical column name. */
  name?: string;
}

export interface TableMapping {
  title: string;
  /** Class whose verbatim description introduces the table. */
  rm?: string;
  /** Authored table description (after the class description, if any). */
  description: string;
  /** ViewDefinition identity; defaults derive from the table name. */
  view?: { id?: string; name?: string; title?: string };
  columns: Record<string, ColumnMapping>;
}

export interface Mapping {
  /** Canonical base shared with `derive`/`serve --base`. */
  base: string;
  tables: Record<string, TableMapping>;
}

export const LICENSE = {
  holder: "openEHR Foundation",
  name: "Creative Commons Attribution-NoDerivs 3.0 Unported",
  url: "https://creativecommons.org/licenses/by-nd/3.0/",
};

export interface Definitions {
  note: string;
  license: typeof LICENSE;
  documents: Record<string, SpecDocument>;
  classes: Record<string, SpecClass>;
  vocabularies: Record<string, Vocabulary>;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RM_REF = /^[A-Z][A-Z0-9_]*\.[a-z][a-z0-9_]*$/;
const COLUMN_KEYS = new Set(["short", "rm", "definition", "map", "comment", "meaningWhenMissing", "vocabulary", "name"]);
const TABLE_KEYS = new Set(["title", "rm", "description", "view", "columns"]);

export function validateMapping(value: unknown): Mapping {
  const fail = (where: string, why: string): never => { throw new Error(`mapping ${where}: ${why}`); };
  const isText = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const m = value as Mapping;
  if (!m || typeof m !== "object" || !isText(m.base) || !m.tables || typeof m.tables !== "object") fail("root", "expected { base, tables }");
  for (const [table, t] of Object.entries(m.tables)) {
    for (const key of Object.keys(t)) if (!TABLE_KEYS.has(key)) fail(table, `unknown key ${key}`);
    if (!isText(t.title) || !isText(t.description)) fail(table, "title and description are required");
    if (t.rm !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(t.rm)) fail(table, `invalid rm class ${t.rm}`);
    if (t.view?.name !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(t.view.name)) fail(table, "view.name must be a database-friendly identifier");
    if (t.view?.id !== undefined && !/^[A-Za-z0-9.-]{1,64}$/.test(t.view.id)) fail(table, "view.id must be a FHIR id");
    const names = new Set<string>();
    for (const [column, c] of Object.entries(t.columns ?? fail(table, "columns are required"))) {
      const where = `${table}.${column}`;
      for (const key of Object.keys(c)) if (!COLUMN_KEYS.has(key)) fail(where, `unknown key ${key}`);
      if (!isText(c.short)) fail(where, "short is required");
      if ((c.rm === undefined) === (c.definition === undefined)) fail(where, "exactly one of rm or definition is required");
      if (c.rm !== undefined && !RM_REF.test(c.rm)) fail(where, `rm must be CLASS.attribute: ${c.rm}`);
      if (c.definition !== undefined && !isText(c.definition)) fail(where, "definition must be text");
      for (const key of ["map", "comment", "meaningWhenMissing"] as const) if (c[key] !== undefined && !isText(c[key])) fail(where, `${key} must be text`);
      if (c.vocabulary !== undefined && !/^[a-z_]+$/.test(c.vocabulary)) fail(where, `invalid vocabulary ${c.vocabulary}`);
      const name = (c.name ?? column).toLowerCase();
      if (!IDENTIFIER.test(c.name ?? column) || names.has(name)) fail(where, `invalid or duplicate view column name ${c.name ?? column}`);
      names.add(name);
    }
  }
  return m;
}

export async function readMapping(file: string): Promise<Mapping> {
  return validateMapping(JSON.parse(await readFile(file, "utf8")));
}

/** Classes, `CLASS.attribute` references and vocabularies the mapping needs. */
export function referencedClasses(mapping: Mapping) {
  const classes = new Set<string>(), attributes = new Set<string>(), vocabularies = new Set<string>();
  for (const t of Object.values(mapping.tables)) {
    if (t.rm) classes.add(t.rm);
    for (const c of Object.values(t.columns)) {
      if (c.rm) { attributes.add(c.rm); classes.add(c.rm.split(".")[0]!); }
      if (c.vocabulary) vocabularies.add(c.vocabulary);
    }
  }
  return { classes, attributes, vocabularies };
}
