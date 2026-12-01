/**
 * Reader for the OMOP Common Data Model specification CSVs published by OHDSI
 * (https://github.com/OHDSI/CommonDataModel, inst/csv/OMOP_CDMv<version>_{Table,Field}_Level.csv).
 */

/** Parses RFC 4180 CSV (quoted fields may contain commas, quotes and line breaks) into header-keyed rows. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  const endField = () => { row.push(field); field = ""; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== "\"") field += c;
      else if (text[i + 1] === "\"") { field += "\""; i++; }
      else quoted = false;
    } else if (c === "\"" && field === "") quoted = true;
    else if (c === ",") endField();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endField(); rows.push(row); row = [];
    } else field += c;
  }
  if (quoted) throw new Error("Unterminated quoted CSV field");
  if (field !== "" || row.length) { endField(); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.length > 1 || r[0] !== "");
  if (!header) throw new Error("Empty CSV");
  return body.map((r, i) => {
    if (r.length !== header.length) throw new Error(`CSV row ${i + 2} has ${r.length} fields; expected ${header.length}`);
    return Object.fromEntries(header.map((k, j) => [k.replace(/^﻿/, ""), r[j]!]));
  });
}

export interface CdmForeignKey {
  table: string;
  field: string;
  /** Vocabulary domain the referenced concept must belong to, e.g. `Gender`. */
  domain?: string;
  /** Concept class the referenced concept must belong to, e.g. `Ingredient`. */
  conceptClass?: string;
}

export interface CdmField {
  required: boolean;
  /** CDM logical datatype as published, e.g. `integer`, `varchar(50)`, `date`. */
  datatype: string;
  primaryKey: boolean;
  foreignKey?: CdmForeignKey;
  /** Verbatim "User Guide" text (the field's description). */
  userGuidance?: string;
  /** Verbatim "ETL Conventions" text. */
  etlConventions?: string;
}

export interface CdmTable {
  /** CDM schema the table belongs to: `CDM`, `VOCAB` or `RESULTS`. */
  schema: string;
  required: boolean;
  description?: string;
  userGuidance?: string;
  etlConventions?: string;
  fields: Record<string, CdmField>;
}

/** Normalises published text: `NA`/blank become undefined; wrapped lines are joined, paragraphs kept. */
export function specText(value: string | undefined): string | undefined {
  const text = (value ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text || text === "NA") return undefined;
  return text.split(/\n[ \t]*\n+/).map((p) => p.split("\n").map((l) => l.trim()).join(/^\s*[-*] /m.test(p) ? "\n" : " ").replace(/[ \t]+/g, " ").trim())
    .filter(Boolean).join("\n\n");
}

const flag = (value: string | undefined, where: string): boolean => {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "true" || v === "yes") return true;
  if (v === "false" || v === "no" || v === "" || v === "na") return false;
  throw new Error(`${where}: expected TRUE/FALSE, got ${value}`);
};

const lower = (value: string | undefined) => (specText(value) ?? "").toLowerCase();

/** Field names are published as written in DDL; strip identifier quotes (e.g. `"offset"`). */
export const fieldName = (value: string) => value.trim().replace(/^"(.*)"$/, "$1").toLowerCase();

/** Combines the table-level and field-level CSVs of one CDM release. */
export function cdmTables(tableCsv: string, fieldCsv: string): Map<string, CdmTable> {
  const tables = new Map<string, CdmTable>();
  for (const t of parseCsv(tableCsv)) {
    const name = lower(t.cdmTableName);
    if (!name || tables.has(name)) throw new Error(`Missing or duplicate table ${t.cdmTableName}`);
    tables.set(name, {
      schema: specText(t.schema) ?? "", required: flag(t.isRequired, name),
      ...opt("description", specText(t.tableDescription)), ...opt("userGuidance", specText(t.userGuidance)),
      ...opt("etlConventions", specText(t.etlConventions)), fields: {},
    });
  }
  for (const f of parseCsv(fieldCsv)) {
    const table = tables.get(lower(f.cdmTableName));
    const name = fieldName(f.cdmFieldName ?? "");
    const where = `${f.cdmTableName}.${f.cdmFieldName}`;
    if (!table) throw new Error(`${where}: table is not in the table-level CSV`);
    if (!name || table.fields[name]) throw new Error(`${where}: missing or duplicate field`);
    const fk = flag(f.isForeignKey, where);
    table.fields[name] = {
      required: flag(f.isRequired, where), datatype: (specText(f.cdmDatatype) ?? "").toLowerCase(), primaryKey: flag(f.isPrimaryKey, where),
      ...(fk ? { foreignKey: {
        table: lower(f.fkTableName), field: fieldName(f.fkFieldName ?? ""),
        ...opt("domain", specText(f.fkDomain)), ...opt("conceptClass", specText(f.fkClass)),
      } } : {}),
      ...opt("userGuidance", specText(f.userGuidance)), ...opt("etlConventions", specText(f.etlConventions)),
    };
  }
  return tables;
}

function opt<K extends string>(key: K, value: string | undefined): { [P in K]?: string } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: string };
}

/** Storage family of a CDM datatype or a SQLite declared type, for comparing the two. */
export function typeFamily(type: string): "integer" | "float" | "date" | "datetime" | "text" | "other" {
  const t = type.trim().toLowerCase();
  if (/^(integer|int|bigint|smallint)$/.test(t)) return "integer";
  if (/^(float|real|double|numeric|decimal)\b/.test(t)) return "float";
  if (t === "date") return "date";
  if (t === "datetime" || t === "timestamp") return "datetime";
  if (/^(text|varchar|char|clob)\b/.test(t)) return "text";
  return "other";
}
