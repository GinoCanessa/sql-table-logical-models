/**
 * Generates operator annotations and ViewDefinitions for the openEHR example database from
 * the curated mapping and the extracted openEHR definitions.
 *
 *   node dist/scripts/openehr/generate.js [--dir examples/openehr] [--check]
 *
 * Reads <dir>/openehr.sqlite, <dir>/mapping.json and <dir>/rm-definitions.json; writes
 * <dir>/annotations.json and <dir>/viewdefinitions.json. --check compares instead of writing
 * and exits non-zero when the committed files are stale.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EXT, sqliteContentTypeExtension } from "../../src/fhir.js";
import type { FhirObject } from "../../src/fhir.js";
import { createLogicalModels } from "../../src/models.js";
import { readSqliteSchema } from "../../src/schema.js";
import type { SqlSchema } from "../../src/schema.js";
import { readMapping, validateMapping } from "./mapping.js";
import type { ColumnMapping, Definitions, Mapping, TableMapping } from "./mapping.js";
import { specMember } from "./spec.js";

const OPENEHR_MAPPING = { identity: "openehr", uri: "https://specifications.openehr.org/", name: "openEHR Reference Model path" };

function copyright(defs: Definitions): string {
  return `Definitions quoted verbatim from the openEHR specifications, © ${defs.license.holder}, licensed under ` +
    `${defs.license.name} (${defs.license.url}). Other text describes this database's implementation.`;
}

/** Resolved text for one column, shared by its model element and its ViewDefinition column. */
interface ColumnText {
  short: string;
  definition: string;
  /** Authored note and vocabulary codes, without the source citation. */
  notes: string[];
  source?: string;
  map?: string;
  binding?: FhirObject;
  meaningWhenMissing?: string;
}

function columnText(where: string, c: ColumnMapping, defs: Definitions): ColumnText {
  const notes = c.comment ? [c.comment] : [];
  let definition = c.definition, source: string | undefined, binding: FhirObject | undefined;
  if (c.rm) {
    const member = specMember(defs.classes, c.rm) ?? fail(where, `${c.rm} is not in rm-definitions.json; rerun the extract step`);
    const [cls, name] = c.rm.split(".") as [string, string];
    const doc = defs.documents[defs.classes[cls]!.document]!;
    const isFunction = !Object.hasOwn(defs.classes[cls]!.attributes, name);
    definition = member.definition;
    source = `Definition: openEHR ${doc.release}, ${doc.title}, \`${cls}.${name}${isFunction ? "()" : ""}\` (${doc.url}#_${cls.toLowerCase()}_class).`;
  }
  if (c.vocabulary) {
    const v = defs.vocabularies[c.vocabulary] ?? fail(where, `vocabulary ${c.vocabulary} is not in rm-definitions.json; rerun the extract step`);
    notes.push(`Codes (openEHR terminology, ${v.title}): ${v.concepts.map((x) => `\`${x.code}\` ${x.display}`).join(", ")}.`);
    binding = { strength: "extensible", valueSet: `${v.valueSet}|${v.version}`, description: `openEHR terminology group: ${v.title}.` };
  }
  return { short: c.short, definition: definition!, notes, ...(source ? { source } : {}), ...(c.map ?? c.rm ? { map: c.map ?? c.rm! } : {}),
    ...(binding ? { binding } : {}), ...(c.meaningWhenMissing ? { meaningWhenMissing: c.meaningWhenMissing } : {}) };
}

function tableText(table: string, t: TableMapping, defs: Definitions) {
  if (!t.rm) return { definition: t.description, description: t.description, quotes: false };
  const cls = defs.classes[t.rm] ?? fail(table, `class ${t.rm} is not in rm-definitions.json; rerun the extract step`);
  const doc = defs.documents[cls.document]!;
  const definition = `${t.description}\n\nopenEHR \`${t.rm}\`: ${cls.description}`;
  return { definition, quotes: true,
    description: `${definition}\n\nSource: openEHR ${doc.release}, ${doc.title} (${doc.url}#_${t.rm.toLowerCase()}_class).` };
}

const fail = (where: string, why: string): never => { throw new Error(`${where}: ${why}`); };

/** Checks that the mapping covers exactly the database's tables and columns. */
function checkCoverage(schema: SqlSchema, mapping: Mapping): void {
  const problems: string[] = [];
  const tables = new Map(schema.relationalTables.map((r) => [r.name, r]));
  for (const relationalTable of schema.relationalTables) {
    const t = mapping.tables[relationalTable.name];
    if (!t) { problems.push(`table ${relationalTable.name} is not mapped`); continue; }
    for (const column of relationalTable.columns) if (!t.columns[column.name]) problems.push(`column ${relationalTable.name}.${column.name} is not mapped`);
    for (const [name, c] of Object.entries(t.columns)) {
      const column = relationalTable.columns.find((x) => x.name === name);
      if (!column) problems.push(`mapped column ${relationalTable.name}.${name} is not in the database`);
      else if (c.meaningWhenMissing && !column.nullable) problems.push(`${relationalTable.name}.${name} is NOT NULL but has meaningWhenMissing`);
    }
  }
  for (const name of Object.keys(mapping.tables)) if (!tables.has(name)) problems.push(`mapped table ${name} is not in the database`);
  if (problems.length) throw new Error(`Mapping does not match the database:\n- ${problems.join("\n- ")}`);
}

export function generate(database: string, mappingValue: unknown, defs: Definitions) {
  const mapping = validateMapping(mappingValue);
  const schema = readSqliteSchema(database);
  checkCoverage(schema, mapping);
  const base = createLogicalModels(schema, { baseUrl: mapping.base });
  const annotations: FhirObject[] = [];
  const views: FhirObject[] = [];
  for (const relationalTable of schema.relationalTables) {
    const t = mapping.tables[relationalTable.name]!;
    const bound = base.bindings.find((b) => b.table === relationalTable.name)!;
    const model = bound.model;
    const logical = new Map([...bound.columns].map(([name, physical]) => [physical, name]));
    const table = tableText(relationalTable.name, t, defs);
    const columns = relationalTable.columns.map((column) => ({ column, text: columnText(`${relationalTable.name}.${column.name}`, t.columns[column.name]!, defs) }));
    const quotes = table.quotes || columns.some((c) => c.text.source);
    const mapped = columns.some((c) => c.text.map);
    annotations.push({
      resourceType: "StructureDefinition",
      extension: [{ url: `${EXT}/sql-name`, valueString: relationalTable.name }],
      title: t.title,
      description: table.description,
      ...(quotes ? { copyright: copyright(defs) } : {}),
      ...(mapped ? { mapping: [OPENEHR_MAPPING] } : {}),
      differential: { element: [
        { path: model.name, short: t.title, definition: table.definition },
        ...columns.map(({ column, text }) => ({
          path: `${model.name}.${logical.get(column.name)}`,
          short: text.short,
          definition: text.definition,
          ...(text.notes.length || text.source ? { comment: [...text.notes, ...(text.source ? [text.source] : [])].join("\n\n") } : {}),
          ...(text.meaningWhenMissing ? { meaningWhenMissing: text.meaningWhenMissing } : {}),
          ...(text.map ? { mapping: [{ identity: OPENEHR_MAPPING.identity, map: text.map }] } : {}),
          ...(text.binding ? { binding: text.binding } : {}),
        })),
      ] },
    });
    const id = t.view?.id ?? relationalTable.name.replace(/_/g, "-");
    views.push({
      resourceType: "ViewDefinition",
      id,
      url: `${mapping.base}/ViewDefinition/${id}`,
      name: t.view?.name ?? relationalTable.name,
      title: t.view?.title ?? t.title,
      status: "draft",
      experimental: true,
      description: table.description,
      ...(quotes ? { copyright: copyright(defs) } : {}),
      resource: model.name,
      extension: [sqliteContentTypeExtension(), { url: `${EXT}/source`, valueCanonical: model.url }],
      select: [{ column: columns.map(({ column, text }) => ({
        name: t.columns[column.name]!.name ?? column.name,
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
  const { values } = parseArgs({ options: { dir: { type: "string", default: "examples/openehr" }, check: { type: "boolean", default: false } } });
  const dir = values.dir;
  const defs = JSON.parse(await readFile(join(dir, "rm-definitions.json"), "utf8")) as Definitions;
  const out = generate(join(dir, "openehr.sqlite"), await readMapping(join(dir, "mapping.json")), defs);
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
