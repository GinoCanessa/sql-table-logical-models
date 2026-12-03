import type { FhirObject } from "../src/fhir.js";

/** Opens a canonical that the playground catalog knows about; returns undefined when it is not local. */
export type CanonicalResolver = (canonical: string) => { label: string; open: () => void } | undefined;

interface TreeNode {
  key: string;
  name: string;
  element?: FhirObject;
  children: TreeNode[];
}

const PRIMITIVES = new Set(["base64Binary", "boolean", "canonical", "code", "date", "dateTime", "decimal", "id", "instant",
  "integer", "integer64", "markdown", "oid", "positiveInt", "string", "time", "unsignedInt", "uri", "url", "uuid", "xhtml"]);
const SQL_TYPE = "/StructureDefinition/sql-type";
const PRIMARY_KEY = "/StructureDefinition/primary-key-position";
const SQL_NAME = "/StructureDefinition/sql-name";
const FOREIGN_KEY = "/StructureDefinition/foreign-key";
const INDENT = 18;

function record(value: unknown): value is FhirObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function list(value: unknown): FhirObject[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function extensionValue(owner: FhirObject, suffix: string): unknown {
  const found = list(owner.extension).find((x) => typeof x.url === "string" && x.url.endsWith(suffix));
  return found && Object.entries(found).find(([k]) => k.startsWith("value"))?.[1];
}

/** Elements nest by id (falling back to path); missing intermediate elements become placeholder nodes. */
function buildTree(elements: FhirObject[]): TreeNode | undefined {
  const nodes = new Map<string, TreeNode>();
  let root: TreeNode | undefined;
  const ensure = (key: string): TreeNode => {
    const existing = nodes.get(key);
    if (existing) return existing;
    const last = key.slice(key.lastIndexOf(".") + 1);
    const node: TreeNode = { key, name: last, children: [] };
    nodes.set(key, node);
    const dot = key.lastIndexOf(".");
    if (dot < 0) root ??= node;
    else ensure(key.slice(0, dot)).children.push(node);
    return node;
  };
  for (const element of elements) {
    const key = str(element.id) ?? str(element.path);
    if (!key) continue;
    const node = ensure(key);
    node.element = element;
  }
  return root;
}

function displayName(node: TreeNode): string {
  const sliceName = str(node.element?.sliceName);
  const segment = node.name.split(":")[0]!;
  return sliceName ? `${segment}:${sliceName}` : segment;
}

export function renderElementTree(doc: Document, structure: FhirObject, resolve: CanonicalResolver = () => undefined): HTMLElement {
  const h = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const snapshot = list(record(structure.snapshot) ? structure.snapshot.element : undefined);
  const differential = list(record(structure.differential) ? structure.differential.element : undefined);
  const view = snapshot.length ? "Snapshot" : "Differential";
  const root = buildTree(snapshot.length ? snapshot : differential);
  const container = h("div", "element-tree");
  if (!root) {
    container.append(h("p", "help", "This StructureDefinition has no elements to display."));
    return container;
  }
  const release = /^4\.0/.test(String(structure.fhirVersion ?? "")) ? "R4" : /^4\.[1-3]/.test(String(structure.fhirVersion ?? "")) ? "R4B" : "R5";
  const spec = `https://hl7.org/fhir/${release}`;

  const link = (href: string, text: string) => {
    const a = h("a", undefined, text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  };
  const canonicalRef = (canonical: string) => {
    const bare = canonical.split("|")[0]!;
    const local = resolve(canonical) ?? resolve(bare);
    const label = local?.label ?? bare.slice(bare.lastIndexOf("/") + 1);
    if (!local) {
      const span = h("span", undefined, label);
      span.title = canonical;
      return span;
    }
    const button = h("button", "tree-link", label);
    button.type = "button";
    button.title = `Open ${canonical}`;
    button.addEventListener("click", local.open);
    return button;
  };
  const typeRef = (code: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(code)) return canonicalRef(code);
    return link(`${spec}/datatypes.html#${code}`, code);
  };

  // Model-level foreign keys, read once: each pairs physical column names and may name the target model.
  const foreignKeys = list(structure.extension).filter((x) => typeof x.url === "string" && x.url.endsWith(FOREIGN_KEY)).map((x) => {
    const parts = list(x.extension);
    const part = (owner: FhirObject[], url: string, value: string) => str(owner.find((p) => p.url === url)?.[value]);
    return {
      target: part(parts, "target", "valueCanonical"), table: part(parts, "target-table", "valueString"),
      declared: parts.some((p) => p.url === "id"),
      columns: parts.filter((p) => p.url === "column").map((p) => ({
        source: part(list(p.extension), "source", "valueString") ?? "", target: part(list(p.extension), "target", "valueString"),
      })),
    };
  });

  const table = h("table");
  const caption = h("caption", undefined, `${String(structure.name ?? structure.id ?? "Structure")}: ${view.toLowerCase()} element tree`);
  const head = h("thead");
  const headRow = h("tr");
  for (const [label, className] of [["Name", "tree-name"], ["Flags", "tree-flags"], ["Card.", "tree-card"], ["Type", "tree-type"], ["Description & Constraints", "tree-desc"]]) {
    const th = h("th", className, label);
    th.scope = "col";
    headRow.append(th);
  }
  head.append(headRow);
  const body = h("tbody");

  const flag = (cell: HTMLElement, text: string, title: string) => {
    const span = h("span", "tree-flag", text);
    span.title = title;
    span.setAttribute("aria-label", title);
    cell.append(span);
  };
  const line = (cell: HTMLElement, label: string, ...content: (Node | string)[]) => {
    const div = h("div", "tree-detail");
    div.append(h("span", "tree-label", `${label}: `), ...content);
    cell.append(div);
  };

  const row = (node: TreeNode, rails: boolean[], last: boolean) => {
    const e = node.element ?? {};
    const depth = rails.length;
    const tr = h("tr");
    if (!node.element) tr.className = "tree-placeholder";
    if (e.max === "0") tr.classList.add("tree-removed");

    // Name, with IG-style connector lines drawn by absolutely positioned rails.
    const name = h("td", "tree-name");
    // Each level indents by INDENT; a child's joint sits under its parent's icon centre.
    const x = (level: number) => `${level * INDENT + 4}px`;
    name.style.paddingLeft = `${depth * INDENT + 34}px`;
    rails.forEach((continues, level) => {
      if (level === 0 || !continues) return;
      const rail = h("span", "tree-rail");
      rail.style.left = x(level);
      name.append(rail);
    });
    if (depth > 0) {
      const joint = h("span", last ? "tree-joint tree-joint-end" : "tree-joint");
      joint.style.left = x(depth);
      name.append(joint);
    }
    if (node.children.length) {
      const stem = h("span", "tree-stem");
      stem.style.left = x(depth + 1);
      name.append(stem);
    }
    const types = list(e.type);
    const icon = h("span", `tree-icon ${depth === 0 ? "tree-icon-root" : types.length === 1 && PRIMITIVES.has(String(types[0]!.code)) ? "tree-icon-primitive" :
      types.length ? "tree-icon-type" : "tree-icon-element"}`);
    icon.setAttribute("aria-hidden", "true");
    icon.style.left = `${depth * INDENT + 16}px`;
    const label = h("span", "tree-label-name", displayName(node));
    if (str(e.definition)) label.title = String(e.definition);
    name.append(icon, label);

    // Flags (IG conventions plus SQL key position).
    const flags = h("td", "tree-flags");
    if (e.isModifier === true) flag(flags, "?!", "Is modifier");
    if (e.mustSupport === true) flag(flags, "S", "Must support");
    if (e.isSummary === true) flag(flags, "Σ", "Part of the summary set");
    if (list(e.constraint).length || list(e.condition).length) flag(flags, "I", "Has invariants or is affected by them");
    const keyPosition = extensionValue(e, PRIMARY_KEY);
    if (typeof keyPosition === "number") flag(flags, `PK${keyPosition > 1 ? keyPosition : ""}`, `Primary key column (position ${keyPosition})`);
    const physicalName = (typeof extensionValue(e, SQL_NAME) === "string" ? String(extensionValue(e, SQL_NAME)) : node.name).toLowerCase();
    const references = depth === 0 ? [] : foreignKeys.flatMap((key) => key.columns.filter((c) => c.source.toLowerCase() === physicalName).map((c) => ({ key, column: c })));
    if (references.length) flag(flags, "FK", "Foreign key column: references another table");

    const card = h("td", "tree-card", e.min !== undefined || e.max !== undefined ? `${e.min ?? ""}..${e.max ?? ""}` : "");

    const type = h("td", "tree-type");
    if (depth === 0) {
      const base = str(structure.baseDefinition);
      if (base) type.append(canonicalRef(base));
    } else {
      types.forEach((t, i) => {
        if (i) type.append(" | ");
        const code = str(t.code);
        if (code) type.append(typeRef(code));
        const targets = (Array.isArray(t.targetProfile) ? t.targetProfile : []).filter((p): p is string => typeof p === "string");
        if (targets.length) {
          type.append("(");
          targets.forEach((p, j) => { if (j) type.append(" | "); type.append(canonicalRef(p)); });
          type.append(")");
        }
      });
    }

    const desc = h("td", "tree-desc");
    const short = str(e.short) ?? (depth === 0 ? str(structure.title) : undefined) ?? str(e.definition)?.split(/\n|(?<=\.)\s/)[0];
    if (short) desc.append(h("div", "tree-short", short));
    const physical = extensionValue(e, SQL_NAME);
    if (typeof physical === "string") line(desc, "SQL column", h("code", undefined, physical));
    const sqlTypes = [
      ...list(e.mapping).filter((m) => m.identity === "sql").map((m) => str(m.map)),
      ...types.flatMap((t) => list(t.extension).filter((x) => String(x.url).endsWith(SQL_TYPE))
        .map((x) => str(list(x.extension).find((p) => p.url === "type")?.valueString))),
    ].filter((v): v is string => !!v);
    if (sqlTypes.length) line(desc, "SQL type", h("code", undefined, [...new Set(sqlTypes)].join(", ")));
    for (const { key, column } of references) {
      // A key that names its target model is traversable; one that only names a table is shown as text.
      const to = key.target ? canonicalRef(key.target) : h("code", undefined, key.table ?? "?");
      line(desc, "References", to, ...(column.target ? [".", h("code", undefined, column.target)] : []),
        ...(key.declared ? [] : [h("span", "tree-note", " (annotated, not declared in the DDL)")]));
    }
    if (typeof e.maxLength === "number") line(desc, "Max length", String(e.maxLength));
    for (const [key, value] of Object.entries(e)) {
      const match = /^(fixed|pattern|minValue|maxValue|defaultValue)[A-Z]/.exec(key);
      if (match) line(desc, { fixed: "Fixed value", pattern: "Required pattern", minValue: "Min value", maxValue: "Max value", defaultValue: "Default value" }[match[1]!]!,
        h("code", undefined, typeof value === "object" ? JSON.stringify(value) : String(value)));
    }
    const binding = record(e.binding) ? e.binding : undefined;
    if (binding) {
      const parts: (Node | string)[] = [];
      const valueSet = str(binding.valueSet);
      if (valueSet) parts.push(canonicalRef(valueSet));
      if (str(binding.strength)) parts.push(` (${String(binding.strength)})`);
      line(desc, "Binding", ...parts);
      if (str(binding.description)) desc.append(h("div", "tree-note", String(binding.description)));
    }
    for (const constraint of list(e.constraint)) {
      const key = str(constraint.key) ?? "constraint";
      const item = h("div", "tree-detail tree-constraint");
      item.append(h("span", "tree-label", `${key}: `), String(constraint.human ?? constraint.expression ?? ""));
      if (str(constraint.expression)) item.title = String(constraint.expression);
      desc.append(item);
    }
    const definition = str(e.definition), comment = str(e.comment);
    if ((definition && definition !== short) || comment) {
      const more = h("details", "tree-more");
      more.append(h("summary", undefined, "Definition"));
      if (definition && definition !== short) more.append(h("p", undefined, definition));
      if (comment) more.append(h("p", "tree-note", comment));
      desc.append(more);
    }

    tr.append(name, flags, card, type, desc);
    body.append(tr);
    node.children.forEach((child, i) => row(child, [...rails, !last], i === node.children.length - 1));
  };
  row(root, [], true);

  table.append(caption, head, body);
  const scroll = h("div", "tree-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", caption.textContent ?? "Element tree");
  scroll.append(table);
  container.append(scroll);
  const legend = h("p", "help tree-legend");
  legend.textContent = `${view} view. Flags: I invariants, PK primary key column, FK foreign key column, S must support, Σ summary, ?! modifier. Hover a constraint to see its FHIRPath.`;
  container.append(legend);
  return container;
}
