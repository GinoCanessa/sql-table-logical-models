/** The curated table/column → OMOP CDM mapping, and the extracted CDM definitions it draws on. */
import { readFile } from "node:fs/promises";
import type { CdmTable } from "./spec.js";

export interface ColumnMapping {
  /** Short label; defaults to one derived from the column name. */
  short?: string;
  /** Authored definition. Required when the CDM field has no user guidance (or there is no CDM field); otherwise it replaces the guidance as the definition and the guidance moves to the comment. */
  definition?: string;
  /** Authored note about this column in this database. */
  comment?: string;
  meaningWhenMissing?: string;
  /** ViewDefinition column name; defaults to the physical column name. */
  name?: string;
}

/** Authored notes appended to the comment of every column of a table, by CDM storage family. */
export interface StorageNotes {
  /** Overall note on how the table was loaded. */
  table?: string;
  integer?: string;
  float?: string;
  date?: string;
  /** Columns whose CDM field is optional. */
  optional?: string;
}

export interface TableMapping {
  title: string;
  /** CDM release whose definitions apply (a key of `releases` in the definitions); defaults to `defaultRelease`. */
  release?: string;
  /** Authored description of the table in this database, placed before the CDM text. */
  description?: string;
  /** Name of a shared entry in `storage`. */
  storage?: string;
  view?: { id?: string; name?: string; title?: string };
  columns?: Record<string, ColumnMapping>;
}

export interface Mapping {
  /** Canonical base shared with `derive`/`serve --base`. */
  base: string;
  defaultRelease: string;
  storage?: Record<string, StorageNotes>;
  tables: Record<string, TableMapping>;
}

export const LICENSE = {
  holder: "Observational Health Data Sciences and Informatics (OHDSI)",
  name: "Apache License 2.0",
  url: "https://www.apache.org/licenses/LICENSE-2.0",
};

export interface Release {
  /** CDM version, e.g. `5.4`. */
  version: string;
  /** Git tag of OHDSI/CommonDataModel the CSVs were taken from, e.g. `v5.4.3`. */
  tag: string;
  /** Documentation page for the version; tables are anchored by name. */
  page: string;
  /** Release-pinned URLs of the table-level and field-level CSVs. */
  tableCsv: string;
  fieldCsv: string;
}

export interface Definitions {
  note: string;
  license: typeof LICENSE;
  releases: Record<string, Release>;
  /** Tables by release key, then table name. */
  tables: Record<string, Record<string, CdmTable>>;
}

const COLUMN_KEYS = new Set(["short", "definition", "comment", "meaningWhenMissing", "name"]);
const TABLE_KEYS = new Set(["title", "release", "description", "storage", "view", "columns"]);
const STORAGE_KEYS = new Set(["table", "integer", "float", "date", "optional"]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateMapping(value: unknown): Mapping {
  const fail = (where: string, why: string): never => { throw new Error(`mapping ${where}: ${why}`); };
  const isText = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const m = value as Mapping;
  if (!m || typeof m !== "object" || !isText(m.base) || !isText(m.defaultRelease) || !m.tables || typeof m.tables !== "object") {
    fail("root", "expected { base, defaultRelease, tables }");
  }
  for (const [name, notes] of Object.entries(m.storage ?? {})) {
    for (const [key, v] of Object.entries(notes)) if (!STORAGE_KEYS.has(key) || !isText(v)) fail(`storage.${name}`, `invalid key ${key}`);
  }
  for (const [table, t] of Object.entries(m.tables)) {
    for (const key of Object.keys(t)) if (!TABLE_KEYS.has(key)) fail(table, `unknown key ${key}`);
    if (!isText(t.title)) fail(table, "title is required");
    for (const key of ["release", "description"] as const) if (t[key] !== undefined && !isText(t[key])) fail(table, `${key} must be text`);
    if (t.storage !== undefined && !m.storage?.[t.storage]) fail(table, `unknown storage ${t.storage}`);
    if (t.view?.name !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(t.view.name)) fail(table, "view.name must be a database-friendly identifier");
    if (t.view?.id !== undefined && !/^[A-Za-z0-9.-]{1,64}$/.test(t.view.id)) fail(table, "view.id must be a FHIR id");
    for (const [column, c] of Object.entries(t.columns ?? {})) {
      const where = `${table}.${column}`;
      for (const key of Object.keys(c)) if (!COLUMN_KEYS.has(key)) fail(where, `unknown key ${key}`);
      for (const key of COLUMN_KEYS) if (c[key as keyof ColumnMapping] !== undefined && !isText(c[key as keyof ColumnMapping])) fail(where, `${key} must be text`);
      if (c.name !== undefined && !IDENTIFIER.test(c.name)) fail(where, `invalid view column name ${c.name}`);
    }
  }
  return m;
}

export async function readMapping(file: string): Promise<Mapping> {
  return validateMapping(JSON.parse(await readFile(file, "utf8")));
}

/** Release key used for each mapped table. */
export function tableReleases(mapping: Mapping): Map<string, string> {
  return new Map(Object.entries(mapping.tables).map(([name, t]) => [name, t.release ?? mapping.defaultRelease]));
}
