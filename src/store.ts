import { DatabaseSync } from "node:sqlite";
import { OperationError, RELATIONAL_TABLE, SOF_RELATION, array, fail, object, text } from "./fhir.js";
import type { Artifact, FhirObject } from "./fhir.js";
import { hasRelationalTableBase, validateRelationalTable } from "./relational-table.js";
import type { ConfiguredRelationalTables, RelationalTableBinding } from "./models.js";

export const RESOURCE_TYPES = ["StructureDefinition", "Library", "ViewDefinition"];

export function artifact(value: unknown, requireId = true): Artifact {
  const resource = object(value, "artifact");
  if (!RESOURCE_TYPES.includes(String(resource.resourceType))) fail(400, "not-supported", "Supported artifacts: StructureDefinition, Library, ViewDefinition");
  if (requireId && (typeof resource.id !== "string" || !/^[A-Za-z0-9.-]{1,64}$/.test(resource.id))) {
    fail(400, "invalid", "Artifact id must be a FHIR id (1-64 letters, digits, hyphens or periods)");
  }
  if (resource.id !== undefined && (typeof resource.id !== "string" || !/^[A-Za-z0-9.-]{1,64}$/.test(resource.id))) {
    fail(400, "invalid", "Invalid artifact id");
  }
  if (resource.url !== undefined) {
    const url = text(resource.url, "url");
    if (!/^https?:\/\/[^|?#]+$/.test(url)) fail(400, "invalid", "Artifact url must be an absolute HTTP(S) canonical without a version suffix, query or fragment");
  }
  if (resource.version !== undefined) {
    const version = text(resource.version, "version");
    if (version.includes("|")) fail(400, "invalid", "version cannot contain '|'");
  }
  return { ...resource, resourceType: String(resource.resourceType), id: typeof resource.id === "string" ? resource.id : "inline" };
}

export class ArtifactStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { allowExtension: false });
    this.db.exec(`CREATE TABLE IF NOT EXISTS artifacts (
      resource_type TEXT NOT NULL, id TEXT NOT NULL, url TEXT, version TEXT NOT NULL,
      json TEXT NOT NULL, PRIMARY KEY (resource_type, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS artifact_canonical ON artifacts(url, version) WHERE url IS NOT NULL;`);
  }

  list(type?: string): Artifact[] {
    const rows = type ? this.db.prepare("SELECT json FROM artifacts WHERE resource_type = ? ORDER BY id").all(type) :
      this.db.prepare("SELECT json FROM artifacts ORDER BY resource_type, id").all();
    return rows.map((row) => artifact(JSON.parse(String(row.json))));
  }

  get(type: string, id: string): Artifact | undefined {
    const row = this.db.prepare("SELECT json FROM artifacts WHERE resource_type = ? AND id = ?").get(type, id);
    return row ? artifact(JSON.parse(String(row.json))) : undefined;
  }

  put(value: unknown, issues?: FhirObject[]): Artifact {
    const resource = artifact(value);
    if (issues && resource.resourceType === "StructureDefinition" && hasRelationalTableBase(resource)) {
      issues.push(...validateRelationalTable(resource).map(advisory));
    }
    try {
      this.db.prepare(`INSERT INTO artifacts(resource_type, id, url, version, json) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(resource_type, id) DO UPDATE SET url=excluded.url, version=excluded.version, json=excluded.json`)
        .run(resource.resourceType, resource.id, resource.url ?? null, resource.version ?? "", JSON.stringify(resource));
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        fail(409, "conflict", "Another artifact already owns this canonical URL and version");
      }
      throw error;
    }
    return resource;
  }

  delete(type: string, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM artifacts WHERE resource_type = ? AND id = ?").run(type, id).changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}

const advisory = (i: FhirObject) => i.severity === "error" ? { ...i, severity: "warning" } : i;

export class Catalog {
  constructor(
    readonly store: ArtifactStore,
    readonly generated: Artifact[],
    readonly validation: "warn" | "error" = "error",
    readonly configured?: ConfiguredRelationalTables,
  ) {
    if (configured) {
      for (const r of store.list()) if (configured.has(r)) this.resolve(`${r.url}|${r.version}`);
    }
  }

  list(type?: string): Artifact[] {
    return [...this.generated, ...this.store.list()].filter((r) => !type || r.resourceType === type);
  }

  get(reference: string, issues?: FhirObject[]): Artifact {
    if (!/^(StructureDefinition|Library|ViewDefinition)\/[A-Za-z0-9.-]{1,64}$/.test(reference)) {
      fail(400, "invalid", "subjectReference must be a local ResourceType/id reference");
    }
    return this.checked(this.list().find((r) => `${r.resourceType}/${r.id}` === reference) ??
      fail(404, "not-found", `Artifact not found: ${reference}`), [], issues);
  }

  private find(canonical: string, context: Artifact[]): Artifact | undefined {
    const [url, version, extra] = canonical.split("|");
    if (!url || extra !== undefined || (canonical.includes("|") && !version)) fail(400, "invalid", "Invalid canonical reference");
    const match = (r: Artifact) => r.url === url && (version === undefined || r.version === version);
    const supplied = context.filter(match);
    const candidates = supplied.length ? supplied : this.list().filter(match);
    if (candidates.length > 1) fail(409, "conflict", `Ambiguous canonical; pin a unique version: ${canonical}`);
    return candidates[0];
  }

  private checked(resource: Artifact, context: Artifact[], issues?: FhirObject[], observe?: (r: Artifact) => void,
    onBinding?: (binding: RelationalTableBinding) => void): Artifact {
    const configured = this.configured?.has(resource);
    const unrelated = () => configured ? fail(422, "invalid", `Configured canonical must identify a concrete RelationalTable: ${resource.url}|${resource.version}`) : resource;
    if (resource.resourceType !== "StructureDefinition") return unrelated();
    const chain = [resource];
    let current = resource;
    while (!hasRelationalTableBase(current)) {
      if ([RELATIONAL_TABLE, SOF_RELATION].includes(String(current.url))) break;
      if (typeof current.baseDefinition !== "string") return unrelated();
      const parent = this.find(current.baseDefinition, context);
      if (!parent || parent.resourceType !== "StructureDefinition") return unrelated();
      if (chain.some((r) => r.url === parent.url && r.version === parent.version)) fail(422, "invalid", "RelationalTable baseDefinition cycle");
      observe?.(parent);
      chain.push(parent);
      current = parent;
    }
    const found = chain.flatMap(validateRelationalTable);
    if ((configured || this.validation === "error") && found.some((i) => i.severity === "error")) {
      throw new OperationError(422, "invalid", "Invalid RelationalTable", found);
    }
    issues?.push(...found.map(advisory));
    if (configured) {
      if (resource.abstract !== false) return unrelated();
      const binding = this.configured!.bind(resource);
      onBinding?.(binding);
    }
    return resource;
  }

  resolve(canonical: string, context: Artifact[] = [], issues?: FhirObject[], observe?: (r: Artifact) => void,
    onBinding?: (binding: RelationalTableBinding) => void): Artifact {
    return this.checked(this.find(canonical, context) ?? fail(404, "not-found", `Unresolved dependency: ${canonical}`), context, issues, observe, onBinding);
  }

  put(value: unknown, issues?: FhirObject[]): Artifact {
    const resource = artifact(value);
    if (this.generated.some((r) =>
      (r.resourceType === resource.resourceType && r.id === resource.id) ||
      (resource.url && r.url === resource.url && r.version === resource.version))) {
      fail(409, "conflict", "Generated schema artifacts are read-only; change the database and restart");
    }
    return this.store.put(this.checked(resource, [resource], issues));
  }
}

export function parameters(value: unknown): FhirObject[] {
  const resource = object(value, "Parameters");
  if (resource.resourceType !== "Parameters") fail(400, "invalid", "Expected a FHIR Parameters resource");
  return array(resource.parameter, "parameter").map((p) => object(p, "parameter"));
}
