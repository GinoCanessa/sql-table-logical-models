/**
 * Generates operator annotations and ViewDefinitions for an OMOP CDM database from the curated
 * mapping and the extracted OMOP CDM definitions.
 *
 *   node dist/scripts/omop/generate.js [--database .data/OMOP.db] [--dir examples/omop] [--check]
 *
 * The database is only read for its schema; it is referenced in place, never copied. Writes
 * <dir>/annotations.json and <dir>/viewdefinitions.json. --check compares instead of writing and
 * exits non-zero when the committed files are stale.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EXT, sqliteContentTypeExtension } from "../../src/fhir.js";
import type { FhirObject } from "../../src/fhir.js";
import { createLogicalModels } from "../../src/models.js";
import { readSqliteSchema } from "../../src/schema.js";
import type { SqlColumn, SqlRelationalTable, SqlSchema } from "../../src/schema.js";
import { tableReleases, validateMapping } from "./mapping.js";
import type { ColumnMapping, Definitions, Mapping, Release, StorageNotes } from "./mapping.js";
import { typeFamily } from "./spec.js";
import type { CdmField, CdmTable } from "./spec.js";

export const DEFAULT_DATABASE = ".data/OMOP.db";

const OMOP_MAPPING = { identity: "omop", uri: "https://ohdsi.github.io/CommonDataModel/", name: "OMOP Common Data Model table.field" };

const ACRONYMS: Record<string, string> = { id: "ID", cdm: "CDM", dea: "DEA", drg: "DRG", etl: "ETL", nlp: "NLP", npi: "NPI", zip: "ZIP" };

/** Default short label: the column name as words, e.g. `gender_source_concept_id` → `Gender source concept ID`. */
export function shortLabel(column: string): string {
  const words = column.split("_").filter(Boolean).map((w) => ACRONYMS[w] ?? w);
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function copyright(defs: Definitions): string {
  return `Definitions and conventions quoted from the OMOP Common Data Model specification, © ${defs.license.holder}, licensed under ` +
    `${defs.license.name} (${defs.license.url}). Other text describes this database's implementation.`;
}

const releaseName = (r: Release) => `OMOP CDM v${r.version} (CommonDataModel ${r.tag})`;
const fail = (where: string, why: string): never => { throw new Error(`${where}: ${why}`); };

/** Resolved text for one column, shared by its model element and its ViewDefinition column. */
interface ColumnText {
  short: string;
  definition: string;
  /** Authored and CDM notes, without the source citation. */
  notes: string[];
  source?: string;
  map?: string;
  meaningWhenMissing?: string;
}

function cdmFacts(field: CdmField, column: SqlColumn): string {
  const facts = [`\`${field.datatype}\``, field.required ? "required" : "optional", ...(field.primaryKey ? ["primary key"] : [])];
  const declared = typeFamily(field.datatype) === typeFamily(column.declaredType) ? "" : `; declared \`${column.declaredType || "(no type)"}\` in this database`;
  let text = `CDM field: ${facts.join(", ")}${declared}.`;
  const fk = field.foreignKey;
  if (fk) {
    const limits = [...(fk.domain ? [`domain \`${fk.domain}\``] : []), ...(fk.conceptClass ? [`concept class \`${fk.conceptClass}\``] : [])];
    text += ` References \`${fk.table}.${fk.field}\`${limits.length ? ` (${limits.join(", ")})` : ""}.`;
  }
  return text;
}

function storageNotes(field: CdmField, column: SqlColumn, notes: StorageNotes | undefined): string[] {
  const out: string[] = [];
  const cdm = typeFamily(field.datatype);
  // A storage profile describes nullability for the whole table; otherwise note each difference from the CDM.
  if (!notes && field.required && column.nullable) out.push("The CDM requires a value; this database does not declare the column NOT NULL.");
  if (!notes && !field.required && !column.nullable) out.push("Declared NOT NULL in this database although the CDM field is optional.");
  if (notes) {
    const family = cdm === "datetime" ? "date" : cdm;
    if ((family === "integer" || family === "float" || family === "date") && notes[family]) out.push(notes[family]!);
    if (!field.required && notes.optional) out.push(notes.optional);
  }
  return out;
}

function columnText(where: string, column: SqlColumn, c: ColumnMapping | undefined, field: CdmField | undefined,
  release: Release, table: string, notes: StorageNotes | undefined): ColumnText {
  const authored = c?.comment ? [c.comment] : [];
  if (!field) {
    if (!c?.definition) fail(where, "is not a CDM field; the mapping must give a definition");
    return { short: c!.short ?? shortLabel(column.name), definition: c!.definition!, notes: authored,
      ...(c!.meaningWhenMissing ? { meaningWhenMissing: c!.meaningWhenMissing } : {}) };
  }
  // An authored definition replaces the CDM user guidance as the definition; the guidance is kept, verbatim, in the comment.
  const definition = c?.definition ?? field.userGuidance ?? fail(where, "the CDM gives no user guidance; the mapping must give a definition");
  const cite = `${releaseName(release)}, \`${table}.${column.name}\` (${release.page}#${table})`;
  return {
    short: c?.short ?? shortLabel(column.name),
    definition,
    notes: [...authored, ...storageNotes(field, column, notes), cdmFacts(field, column),
      ...(c?.definition && field.userGuidance ? [`User guidance: ${field.userGuidance}`] : []),
      ...(field.etlConventions ? [`ETL conventions: ${field.etlConventions}`] : [])],
    source: c?.definition ? `Definition authored${field.userGuidance ? "" : " (the CDM gives no user guidance)"}. CDM reference: ${cite}.` : `Definition and conventions: ${cite}.`,
    map: `${table}.${column.name}`,
    ...(c?.meaningWhenMissing ? { meaningWhenMissing: c.meaningWhenMissing } : {}),
  };
}

function tableText(relationalTable: SqlRelationalTable, t: Mapping["tables"][string], spec: CdmTable, release: Release, notes: StorageNotes | undefined) {
  const missing = Object.keys(spec.fields).filter((f) => !relationalTable.columns.some((c) => c.name === f));
  const parts = [
    ...(t.description ? [t.description] : []),
    ...(notes?.table ? [notes.table] : []),
    ...(missing.length ? [`This database omits the CDM field(s) ${missing.map((f) => `\`${f}\``).join(", ")}.`] : []),
    `OMOP CDM \`${relationalTable.name}\` (${spec.schema} schema): ${spec.description ?? "(no description published)"}`,
    ...(spec.userGuidance ? [`User guidance: ${spec.userGuidance}`] : []),
    ...(spec.etlConventions ? [`ETL conventions: ${spec.etlConventions}`] : []),
  ];
  const definition = parts.join("\n\n");
  return { definition, description: `${definition}\n\nSource: ${releaseName(release)} (${release.page}#${relationalTable.name}).` };
}

/** Checks that the mapping and the CDM definitions cover exactly the database's tables and columns. */
function checkCoverage(schema: SqlSchema, mapping: Mapping, defs: Definitions): void {
  const problems: string[] = [];
  const releases = tableReleases(mapping);
  for (const relationalTable of schema.relationalTables) {
    const t = mapping.tables[relationalTable.name];
    if (!t) { problems.push(`table ${relationalTable.name} is not mapped`); continue; }
    const spec = defs.tables[releases.get(relationalTable.name)!]?.[relationalTable.name];
    if (!spec) { problems.push(`table ${relationalTable.name} is not in cdm-definitions.json for CDM ${releases.get(relationalTable.name)}; rerun the extract step`); continue; }
    for (const column of relationalTable.columns) {
      const c = t.columns?.[column.name], field = spec.fields[column.name];
      if (!field && !c?.definition) problems.push(`column ${relationalTable.name}.${column.name} is neither a CDM field nor defined in the mapping`);
      else if (field && !field.userGuidance && !c?.definition) problems.push(`column ${relationalTable.name}.${column.name} has no CDM user guidance; add a definition`);
      if (c?.meaningWhenMissing && !column.nullable) problems.push(`${relationalTable.name}.${column.name} is NOT NULL but has meaningWhenMissing`);
    }
    for (const name of Object.keys(t.columns ?? {})) {
      if (!relationalTable.columns.some((x) => x.name === name)) problems.push(`mapped column ${relationalTable.name}.${name} is not in the database`);
    }
    const names = new Set<string>();
    for (const column of relationalTable.columns) {
      const name = (t.columns?.[column.name]?.name ?? column.name).toLowerCase();
      if (names.has(name)) problems.push(`duplicate view column name ${relationalTable.name}.${name}`);
      names.add(name);
    }
  }
  const tables = new Set(schema.relationalTables.map((r) => r.name));
  for (const name of Object.keys(mapping.tables)) if (!tables.has(name)) problems.push(`mapped table ${name} is not in the database`);
  if (problems.length) throw new Error(`Mapping does not match the database:\n- ${problems.join("\n- ")}`);
}

export function generate(database: string, mappingValue: unknown, defs: Definitions) {
  const mapping = validateMapping(mappingValue);
  const schema = readSqliteSchema(database);
  checkCoverage(schema, mapping, defs);
  const releases = tableReleases(mapping);
  const base = createLogicalModels(schema, { baseUrl: mapping.base });
  const annotations: FhirObject[] = [];
  const views: FhirObject[] = [];
  for (const relationalTable of schema.relationalTables) {
    const t = mapping.tables[relationalTable.name]!;
    const releaseKey = releases.get(relationalTable.name)!;
    const release = defs.releases[releaseKey]!;
    const spec = defs.tables[releaseKey]![relationalTable.name]!;
    const notes = t.storage ? mapping.storage![t.storage] : undefined;
    const bound = base.bindings.find((b) => b.table === relationalTable.name)!;
    const model = bound.model;
    const logical = new Map([...bound.columns].map(([name, physical]) => [physical, name]));
    const table = tableText(relationalTable, t, spec, release, notes);
    const columns = relationalTable.columns.map((column) => ({
      column, text: columnText(`${relationalTable.name}.${column.name}`, column, t.columns?.[column.name], spec.fields[column.name], release, relationalTable.name, notes),
    }));
    const mapped = columns.some((c) => c.text.map);
    // The CDM documents its foreign keys; this database's DDL may not declare them. Author each one
    // as a reference to the target table's logical model, so the schema can be traversed.
    const references: FhirObject[] = [];
    for (const column of relationalTable.columns) {
      const fk = spec.fields[column.name]?.foreignKey;
      const target = fk && base.bindings.find((b) => b.table.toLowerCase() === fk.table);
      const targetColumn = target && schema.relationalTables.find((r) => r.name === target.table)!.columns.find((c) => c.name.toLowerCase() === fk.field);
      if (!target || !targetColumn || relationalTable.foreignKeys.some((k) => k.columns.includes(column.name))) continue;
      references.push({ url: `${EXT}/foreign-key`, extension: [
        { url: "target", valueCanonical: target.model.url! },
        { url: "column", extension: [{ url: "source", valueString: column.name }, { url: "target", valueString: targetColumn.name }] },
      ] });
    }
    annotations.push({
      resourceType: "StructureDefinition",
      extension: [{ url: `${EXT}/sql-name`, valueString: relationalTable.name }, ...references],
      title: t.title,
      description: table.description,
      copyright: copyright(defs),
      ...(mapped ? { mapping: [OMOP_MAPPING] } : {}),
      differential: { element: [
        { path: model.name, short: t.title, definition: table.definition },
        ...columns.map(({ column, text }) => ({
          path: `${model.name}.${logical.get(column.name)}`,
          short: text.short,
          definition: text.definition,
          ...(text.notes.length || text.source ? { comment: [...text.notes, ...(text.source ? [text.source] : [])].join("\n\n") } : {}),
          ...(text.meaningWhenMissing ? { meaningWhenMissing: text.meaningWhenMissing } : {}),
          ...(text.map ? { mapping: [{ identity: OMOP_MAPPING.identity, map: text.map }] } : {}),
        })),
      ] },
    });
    const id = t.view?.id ?? `omop-${relationalTable.name.replace(/_/g, "-")}`;
    views.push({
      resourceType: "ViewDefinition",
      id,
      url: `${mapping.base}/ViewDefinition/${id}`,
      name: t.view?.name ?? relationalTable.name,
      title: t.view?.title ?? t.title,
      status: "draft",
      experimental: true,
      description: table.description,
      copyright: copyright(defs),
      resource: model.name,
      extension: [sqliteContentTypeExtension(), { url: `${EXT}/source`, valueCanonical: model.url }],
      select: [{ column: columns.map(({ column, text }) => ({
        name: t.columns?.[column.name]?.name ?? column.name,
        path: logical.get(column.name)!,
        description: [text.definition, ...text.notes].join("\n\n"),
      })) }],
    });
  }
  // Fail here, not at serve time, if the annotations do not merge cleanly.
  createLogicalModels(schema, { baseUrl: mapping.base, annotations });
  return {
    annotations,
    viewDefinitions: { resourceType: "Bundle", type: "collection", entry: views.map((resource) => ({ fullUrl: resource.url, resource })) },
  };
}

export const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    dir: { type: "string", default: "examples/omop" }, database: { type: "string", default: DEFAULT_DATABASE },
    check: { type: "boolean", default: false },
  } });
  const dir = values.dir;
  const defs = JSON.parse(await readFile(join(dir, "cdm-definitions.json"), "utf8")) as Definitions;
  const out = generate(values.database, JSON.parse(await readFile(join(dir, "mapping.json"), "utf8")), defs);
  const files = { "annotations.json": serialize(out.annotations), "viewdefinitions.json": serialize(out.viewDefinitions) };
  let stale = false;
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    if (values.check) {
      const current = await readFile(path, "utf8").catch(() => "");
      if (current !== content) { stale = true; console.error(`Stale: ${path}`); }
    } else {
      await writeFile(path, content);
      console.error(`Wrote ${path}`);
    }
  }
  if (stale) { console.error("Run the generate step to update the committed outputs."); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
