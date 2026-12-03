import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXT, array, object } from "../src/fhir.js";
import type { FhirObject } from "../src/fhir.js";
import { createLogicalModels } from "../src/models.js";
import { readSqliteSchema } from "../src/schema.js";
import { createApp } from "../src/server.js";
import { ArtifactStore } from "../src/store.js";
import { DEFAULT_DATABASE, generate, serialize, shortLabel } from "../scripts/omop/generate.js";
import { tableReleases, validateMapping } from "../scripts/omop/mapping.js";
import type { Definitions } from "../scripts/omop/mapping.js";
import { cdmTables, parseCsv, specText, typeFamily } from "../scripts/omop/spec.js";

const dir = fileURLToPath(new URL("../../examples/omop/", import.meta.url));
const read = (name: string) => readFileSync(join(dir, name), "utf8");
// The OMOP database is several GB, so it is referenced in place (git-ignored), never copied into the example.
const database = resolve(process.env.OMOP_DATABASE ?? DEFAULT_DATABASE);
const skip = existsSync(database) ? false : `OMOP database not found at ${database} (set OMOP_DATABASE)`;
const definitions = JSON.parse(read("cdm-definitions.json")) as Definitions;
const mapping = JSON.parse(read("mapping.json")) as unknown;
const annotations = JSON.parse(read("annotations.json")) as FhirObject[];
const views = array(object(JSON.parse(read("viewdefinitions.json"))).entry, "entry").map((e) => object(object(e).resource));
const base = (mapping as { base: string }).base;
const leaves = (model: FhirObject) => array(object(model.differential).element, "element").map((e) => object(e));

test("committed OMOP annotations and ViewDefinitions match the mapping, definitions and database", { skip }, () => {
  const out = generate(database, mapping, definitions);
  assert.equal(serialize(out.annotations), read("annotations.json"), "run npm run omop:generate");
  assert.equal(serialize(out.viewDefinitions), read("viewdefinitions.json"), "run npm run omop:generate");
});

test("OMOP generation rejects a mapping that no longer matches the database", { skip }, () => {
  const stale = structuredClone(mapping) as { tables: Record<string, { columns?: Record<string, unknown> }> };
  delete stale.tables.person!.columns!.year_of_birth;
  delete stale.tables.location!.columns!.city;
  stale.tables.person!.columns!.retired = { definition: "Not a column." };
  assert.throws(() => generate(database, stale, definitions),
    /^(?=[\s\S]*location\.city has no CDM user guidance)(?=[\s\S]*mapped column person\.retired is not in the database)/);
});

test("the committed CDM definitions cover every mapped table at its release", () => {
  const m = validateMapping(mapping);
  for (const [table, release] of tableReleases(m)) {
    assert.ok(definitions.releases[release], `release ${release}`);
    assert.ok(definitions.tables[release]?.[table], `${table} in CDM ${release}`);
  }
  assert.equal(definitions.releases["5.4"]!.tag, "v5.4.3");
  assert.equal(tableReleases(m).get("concept_metadata"), "5.5");
});

test("every OMOP column is documented and mapped to its CDM field", { skip }, () => {
  const { resources } = createLogicalModels(readSqliteSchema(database), { baseUrl: base, annotations });
  const tables = Object.keys((mapping as { tables: object }).tables);
  const models = resources.filter((r) => r.resourceType === "StructureDefinition" && r.kind === "logical" && tables.includes(String(r.name)));
  assert.equal(models.length, tables.length);
  for (const model of models) {
    const [root, ...columns] = leaves(model);
    assert.match(String(root!.short), /^OMOP /);
    assert.match(String(model.copyright), /Apache License 2\.0/);
    assert.ok(array(model.mapping, "mapping").some((m) => object(m).identity === "omop"), `${model.name} declares the omop mapping`);
    for (const leaf of columns) {
      const column = String(leaf.path).split(".").at(-1);
      assert.ok(typeof leaf.definition === "string" && leaf.definition.length > 10, `${leaf.path} definition`);
      assert.notEqual(leaf.short, column, `${leaf.path} short is still the column name`);
      assert.deepEqual(array(leaf.mapping, "mapping").filter((m) => object(m).identity === "omop").map((m) => object(m).map), [`${model.name}.${column}`]);
      assert.match(String(leaf.comment), /OMOP CDM v5\.[45] \(CommonDataModel v5\.[45]\.\d\)/);
    }
  }
  const concept = leaves(models.find((m) => m.name === "concept")!);
  const id = concept.find((e) => e.path === "concept.concept_id")!;
  assert.equal(id.definition, "A unique identifier for each Concept across all domains.");
  assert.match(String(id.comment), /Stored as decimal text[\s\S]*CDM field: `integer`, required, primary key; declared `TEXT` in this database\./);
  assert.match(String(concept.find((e) => e.path === "concept.valid_start_date")!.comment), /`YYYYMMDD` text/);
  const person = leaves(models.find((m) => m.name === "person")!);
  const gender = person.find((e) => e.path === "person.gender_concept_id")!;
  assert.match(String(gender.comment), /References `concept\.concept_id` \(domain `Gender`\)\.[\s\S]*ETL conventions: /);
  // The CDM's foreign keys are authored as references to the target table's model: this database declares none.
  const references = array(models.find((m) => m.name === "person")!.extension, "extension").map((e) => object(e)).filter((e) => e.url === `${EXT}/foreign-key`);
  assert.deepEqual(references.find((r) => JSON.stringify(r).includes('"gender_concept_id"'))!.extension, [
    { url: "target-table", valueString: "concept" }, { url: "target", valueCanonical: `${base}/StructureDefinition/concept` },
    { url: "column", extension: [{ url: "source", valueString: "gender_concept_id" }, { url: "target", valueString: "concept_id" }] },
  ]);
  const personId = person.find((e) => e.path === "person.person_id")!;
  assert.equal(personId.definition, "A unique identifier for each Person.");
  assert.match(String(personId.comment), /User guidance: It is assumed that every person/);
});

test("OMOP ViewDefinitions run and describe with CDM-derived column documentation", { skip }, async (t) => {
  const root = resolve(".data");
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, "test-"));
  const artifacts = join(scratch, "artifacts.sqlite");
  const store = new ArtifactStore(artifacts);
  try { for (const view of views) store.put(view); } finally { store.close(); }
  const app = createApp({ database, artifacts, baseUrl: base, annotations, verifyOutput: true });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(async () => {
    await new Promise<void>((done) => app.server.close(() => done()));
    app.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  for (const view of views) {
    const run = await fetch(`${url}/$sql-run?subjectReference=ViewDefinition/${view.id}&_format=json&_limit=2`);
    assert.equal(run.status, 200, `${view.id}: ${await run.clone().text()}`);
    assert.ok((await run.json() as unknown[]).length <= 2);
    const described = object(await (await fetch(`${url}/$sql-describe?subjectReference=ViewDefinition/${view.id}`)).json());
    const columns = array(object(array(view.select, "select")[0]).column, "column").map((c) => object(c));
    const elements = leaves(described).slice(1);
    assert.deepEqual(elements.map((e) => String(e.path).split(".").at(-1)), columns.map((c) => c.name));
    assert.deepEqual(elements.map((e) => e.definition), columns.map((c) => c.description));
  }
});

test("OMOP spec readers keep wording and handle quoted CSV, NA and DDL-quoted names", () => {
  assert.deepEqual(parseCsv("a,b\r\n\"x, \"\"y\"\"\nz\",NA\n"), [{ a: "x, \"y\"\nz", b: "NA" }]);
  assert.equal(specText("NA"), undefined);
  assert.equal(specText("The date when\nthe Concept was\n\nfirst recorded."), "The date when the Concept was\n\nfirst recorded.");
  assert.equal(specText("Values:\n- A\n- B"), "Values:\n- A\n- B");
  const tables = cdmTables(
    "cdmTableName,schema,isRequired,conceptPrefix,measurePersonCompleteness,measurePersonCompletenessThreshold,validation,tableDescription,userGuidance,etlConventions\n" +
    "NOTE_NLP,CDM,FALSE,NA,NA,NA,NA,NLP output.,NA,NA\n",
    "cdmTableName,cdmFieldName,isRequired,cdmDatatype,userGuidance,etlConventions,isPrimaryKey,isForeignKey,fkTableName,fkFieldName,fkDomain,fkClass\n" +
    "note_nlp,\"\"\"offset\"\"\",FALSE,varchar(50),Character offset.,NA,FALSE,FALSE,NA,NA,NA,NA\n" +
    "note_nlp,section_concept_id,false,Integer,NA,Use sections.,false,true,CONCEPT,CONCEPT_ID,NA,NA\n");
  const nlp = tables.get("note_nlp")!;
  assert.deepEqual(Object.keys(nlp.fields), ["offset", "section_concept_id"]);
  assert.deepEqual(nlp.fields.section_concept_id, { required: false, datatype: "integer", primaryKey: false,
    foreignKey: { table: "concept", field: "concept_id" }, etlConventions: "Use sections." });
  assert.equal(nlp.userGuidance, undefined);
  assert.equal(typeFamily("VARCHAR(50)"), typeFamily("varchar(max)"));
  assert.notEqual(typeFamily("TEXT"), typeFamily("integer"));
  assert.equal(typeFamily("BIGINT"), "integer");
  assert.equal(shortLabel("gender_source_concept_id"), "Gender source concept ID");
});
