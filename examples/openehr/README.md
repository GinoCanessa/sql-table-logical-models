# openEHR example

A small openEHR store (`openehr.sqlite`, synthetic data) documented from the openEHR specifications. Element text comes from the matching Reference Model (RM) definitions instead of generic schema-derived descriptions.

| File | Kind | Contents |
| --- | --- | --- |
| `openehr.sqlite` | input | Example database: EHRs, versioned objects, versions, contributions, a composition index. |
| `mapping.json` | **curated** | For each table and column: short label, the openEHR `CLASS.attribute` whose text is the definition (or authored text for implementation columns), RM path, implementation note, vocabulary. |
| `rm-definitions.json` | generated (extract) | Verbatim class/attribute text and vocabulary codes for the classes the mapping references, with spec release and URL. |
| `annotations.json` | generated | Operator annotations for `derive`/`serve --annotations`. |
| `viewdefinitions.json` | generated | One flat ViewDefinition per table (a Bundle), with column descriptions. |

Only `mapping.json` is edited by hand. The tests fail if the generated files are stale or the mapping no longer matches the database.

## Workflow

```powershell
# After editing mapping.json (or after the database schema changes):
npm run openehr:generate

# After updating the local specification copies, or when the mapping references new classes/vocabularies:
npm run openehr:extract -- --specs E:\ai\support\openEHR
npm run openehr:generate
```

`extract` reads saved specification pages (`Base Types.html`, `Common Information Model.html`, `EHR Information Model.html`) and openEHR FHIR terminology exports (`FHIR terminology\codesystem-<id>.xml`, `valueset-<id>.xml`) from the `--specs` folder. Only `extract` needs that folder. `generate` uses only files in this directory.

`generate` fails, listing every problem, when a table or column is unmapped, a mapped column no longer exists, or a referenced definition is missing.

## Serve

```powershell
npm start -- --database .\examples\openehr\openehr.sqlite --base https://example.org/openehr `
  --annotations .\examples\openehr\annotations.json --artifacts .\.data\openehr-artifacts.sqlite
```

Load the ViewDefinitions into that artifact store (server running):

```powershell
$bundle = Get-Content .\examples\openehr\viewdefinitions.json -Raw | ConvertFrom-Json
foreach ($e in $bundle.entry) {
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:3000/ViewDefinition/$($e.resource.id)" `
    -ContentType 'application/fhir+json' -Body ($e.resource | ConvertTo-Json -Depth 20)
}
curl.exe 'http://127.0.0.1:3000/$sql-run?subjectReference=ViewDefinition/openehr-contribution&_format=json'
```

Use the same `--base` as `mapping.json`; the ViewDefinitions reference the generated model canonicals under it.

## What the annotations add

- **Table:** title, the authored description followed by the verbatim class description and its source link, and a copyright/attribution statement.
- **Column:** a `short` label, a `definition` (verbatim openEHR text, or authored text for implementation-only columns), and a `comment` with the implementation note, vocabulary codes and the source of the definition.
- **Also:** `meaningWhenMissing` for nullable columns, an `openehr` element mapping to the RM path, and an `extensible` binding to the openEHR FHIR ValueSet for coded columns.

Annotation descriptions are appended to the generated model's schema caveats. ViewDefinition descriptions contain only the openEHR-derived text.

## Column names

v1 views are straight projections: each column keeps its physical name. To rename a view column, set `name` on the column in `mapping.json`. To change a view's identity, set `view.id`, `view.name` or `view.title` on the table. Descriptions follow the column, not the view name.

## Provenance and licensing

The openEHR specifications are © openEHR Foundation under [CC BY-ND 3.0](https://creativecommons.org/licenses/by-nd/3.0/). Their text is quoted verbatim, never reworded, and each definition cites its release and section. Text describing this database (storage form, UTC normalisation, hash-chain columns) is authored separately and kept in comments or authored definitions.

Definitions use RM Release-1.1.0 and BASE Release-1.2.0. Vocabularies use the openEHR FHIR terminology TERM Release-3.1.0.

Some implementation notes are inferred, not documented by the source system:

- the meaning of the `chain_*` columns (from their names);
- `branch_number`/`branch_version` of 0 for trunk versions (from the sample data);
- how `is_deleted` is set.
