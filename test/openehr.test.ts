import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { array, object } from "../src/fhir.js";
import type { FhirObject } from "../src/fhir.js";
import { createLogicalModels } from "../src/models.js";
import { readSqliteSchema } from "../src/schema.js";
import { createApp } from "../src/server.js";
import { ArtifactStore } from "../src/store.js";
import { generate, serialize } from "../scripts/openehr/generate.js";
import type { Definitions } from "../scripts/openehr/mapping.js";
import { htmlToMarkdown, specClasses, vocabulary } from "../scripts/openehr/spec.js";

const dir = fileURLToPath(new URL("../../examples/openehr/", import.meta.url));
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const database = join(dir, "openehr.sqlite");
const definitions = JSON.parse(read("rm-definitions.json")) as Definitions;
const mapping = JSON.parse(read("mapping.json")) as unknown;
const annotations = JSON.parse(read("annotations.json")) as FhirObject[];
const views = array(object(JSON.parse(read("viewdefinitions.json"))).entry, "entry").map((e) => object(object(e).resource));
const base = (JSON.parse(read("mapping.json")) as { base: string }).base;

test("committed openEHR annotations and ViewDefinitions match the mapping, definitions and database", () => {
  const out = generate(database, mapping, definitions);
  assert.equal(serialize(out.annotations), read("annotations.json"), "run npm run openehr:generate");
  assert.equal(serialize(out.viewDefinitions), read("viewdefinitions.json"), "run npm run openehr:generate");
});

test("generation rejects a mapping that no longer matches the database", () => {
  const stale = structuredClone(mapping) as { tables: Record<string, { columns: Record<string, unknown> }> };
  delete stale.tables.openehr_ehr!.columns.system_id;
  stale.tables.openehr_ehr!.columns.retired = { short: "Gone", definition: "Not a column." };
  assert.throws(() => generate(database, stale, definitions), /openehr_ehr\.system_id is not mapped[\s\S]*openehr_ehr\.retired is not in the database/);
});

test("every openEHR column is documented, mapped where spec-backed, and bound to openEHR vocabularies", () => {
  const { resources } = createLogicalModels(readSqliteSchema(database), { baseUrl: base, annotations });
  const models = resources.filter((r) => r.resourceType === "StructureDefinition" && r.kind === "logical" && String(r.name).startsWith("openehr_"));
  assert.equal(models.length, 6);
  for (const model of models) {
    const [root, ...leaves] = array(object(model.differential).element, "element").map((e) => object(e));
    assert.match(String(root!.short), /^openEHR /);
    for (const leaf of leaves) {
      const column = String(leaf.path).split(".").at(-1);
      assert.ok(typeof leaf.definition === "string" && leaf.definition.length > 10, `${leaf.path} definition`);
      assert.notEqual(leaf.short, column, `${leaf.path} short is still the column name`);
    }
  }
  const contribution = models.find((m) => m.name === "openehr_contribution")!;
  const change = array(object(contribution.differential).element, "element").map((e) => object(e)).find((e) => e.path === "openehr_contribution.audit_change_type_code")!;
  assert.equal(change.definition, "Type of change. Coded using the openEHR Terminology audit change type group.");
  assert.deepEqual(object(change.binding).valueSet, "https://specifications.openehr.org/fhir/valueset-audit_change_type|3.1.0");
  assert.ok(array(change.mapping, "mapping").some((m) => object(m).identity === "openehr"));
  assert.ok(array(contribution.mapping, "mapping").some((m) => object(m).identity === "openehr"));
});

test("element mappings must use a declared identity", () => {
  const overlay = structuredClone(annotations.find((a) => a.title === "openEHR EHR")!);
  delete overlay.mapping;
  assert.throws(() => createLogicalModels(readSqliteSchema(database), { baseUrl: base, annotations: [overlay] }), /Invalid or contradictory annotation at openehr_ehr\.\w+\.mapping/);
});

test("openEHR ViewDefinitions run and describe with spec-derived column documentation", async (t) => {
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
    const run = await fetch(`${url}/$sql-run?subjectReference=ViewDefinition/${view.id}&_format=json`);
    assert.equal(run.status, 200, `${view.id}: ${await run.clone().text()}`);
    const rows = await run.json() as Record<string, unknown>[];
    assert.ok(rows.length >= 1, `${view.id} returns rows`);
    const described = object(await (await fetch(`${url}/$sql-describe?subjectReference=ViewDefinition/${view.id}`)).json());
    const columns = array(object(array(view.select, "select")[0]).column, "column").map((c) => object(c));
    const leaves = array(object(described.differential).element, "element").slice(1).map((e) => object(e));
    assert.deepEqual(leaves.map((e) => String(e.path).split(".").at(-1)), columns.map((c) => c.name));
    assert.deepEqual(leaves.map((e) => e.definition), columns.map((c) => c.description));
  }
});

test("openEHR spec readers keep wording and flatten notes, lists and code spans", () => {
  const html = `<table class="tableblock frame-all"><tbody>
<tr><th><p><strong>Class</strong></p></th><th colspan="2"><p><strong>THING (abstract)</strong></p></th></tr>
<tr><th><p><strong>Description</strong></p></th><td colspan="2"><div class="paragraph"><p>A <code>THING</code> &amp; more.</p></div>
<div class="admonitionblock note"><table><tr><td class="icon"><div class="title">Note</div></td><td class="content">Use with care.</td></tr></table></div></td></tr>
<tr><th><p><strong>Attributes</strong></p></th><th><p><strong>Signature</strong></p></th><th><p><strong>Meaning</strong></p></th></tr>
<tr><th><p><strong>0..1</strong></p></th><td><p><strong>kind</strong>: <code>String</code></p></td><td><div class="paragraph"><p>Values:</p></div><div class="ulist"><ul><li><p><code>"a"</code></p></li><li><p><code>"b"</code></p></li></ul></div></td></tr>
<tr><th><p><strong>Functions</strong></p></th><th><p><strong>Signature</strong></p></th><th><p><strong>Meaning</strong></p></th></tr>
<tr><th><p><strong>1..1</strong></p></th><td><p><strong>size</strong> (): <code>Integer</code></p></td><td><p>Size.</p></td></tr>
</tbody></table>`;
  const thing = specClasses(html, "doc").get("THING")!;
  assert.equal(thing.abstract, true);
  assert.equal(thing.description, "A `THING` & more.\n\nNote: Use with care.");
  assert.deepEqual(thing.attributes.kind, { cardinality: "0..1", signature: "kind: String", definition: "Values:\n\n- `\"a\"`\n- `\"b\"`" });
  assert.equal(thing.functions.size?.signature, "size (): Integer");
  assert.equal(htmlToMarkdown("<p>One</p><p>Two &#8217;s</p>"), "One\n\nTwo ’s");
  const cs = `<CodeSystem xmlns="http://hl7.org/fhir"><url value="https://x/cs"/><version value="1"/><title value="T"/><concept><code value="1"/><display value="one"/><designation><language value="es"/><value value="uno"/></designation></concept></CodeSystem>`;
  const vs = `<ValueSet xmlns="http://hl7.org/fhir"><url value="https://x/vs"/><compose><include><system value="https://x/cs"/></include></compose></ValueSet>`;
  assert.deepEqual(vocabulary(cs, vs), { title: "T", version: "1", codeSystem: "https://x/cs", valueSet: "https://x/vs", concepts: [{ code: "1", display: "one" }] });
});
