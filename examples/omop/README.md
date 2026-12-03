# OMOP CDM example

An OMOP Common Data Model database with the Athena Standardized Vocabularies, documented from the OHDSI CDM specification. Element text comes from the CDM's published field and table descriptions instead of generic schema-derived descriptions.

The database is several GB, so it is **not** part of this example. It is read in place from `.data/OMOP.db` (git-ignored). Only its schema is read during generation.

The database structure used today is created by `OMOP_Database_Create.py` from [mcollard0/OMOP_Database_Create](https://github.com/mcollard0/OMOP_Database_Create). That script determines the table layout and storage this example documents, such as the `TEXT`-typed Athena vocabulary tables described below. If the database is rebuilt another way, run `npm run omop:generate` again; it reports any tables or columns the mapping no longer covers.

| File | Kind | Contents |
| --- | --- | --- |
| `.data/OMOP.db` | input (not committed) | CDM v5.4 tables (empty apart from `cdm_source`) and an Athena vocabulary load (`concept`, `concept_relationship`, `concept_ancestor`, …). |
| `mapping.json` | **curated** | Table titles, the CDM release per table, shared storage notes, and per-column overrides: short labels, authored definitions, comments. |
| `cdm-definitions.json` | generated (extract) | Table and field definitions for the mapped tables from the OHDSI specification CSVs, pinned to release tags. |
| `annotations.json` | generated | Operator annotations for `derive`/`serve --annotations`. Includes one `foreign-key` reference per CDM foreign key whose target table is in the database (the DDL declares none), so the element tree can follow a column to the model it references. |
| `viewdefinitions.json` | generated | One flat ViewDefinition per table (a Bundle), with column descriptions. |

Only `mapping.json` is edited by hand. The tests fail if the generated files are stale or the mapping and definitions no longer cover the database. They skip when the database is absent. Set `OMOP_DATABASE` to test against another copy.

## Workflow

```powershell
# After editing mapping.json (or after the database schema changes):
npm run omop:generate                                   # reads .data\OMOP.db
npm run omop:generate -- --database D:\data\OMOP.db     # or another copy

# When the mapping uses a new CDM release or table:
npm run omop:extract
npm run omop:generate
```

`extract` downloads `OMOP_CDMv<version>_Table_Level.csv` and `OMOP_CDMv<version>_Field_Level.csv` from [OHDSI/CommonDataModel](https://github.com/OHDSI/CommonDataModel) at the pinned tag. Use `--specs <dir>` to read saved copies from `<dir>\<tag>\` instead. `generate` needs only the database and files in this directory.

`generate` fails, listing every problem, when:

- a table is unmapped or missing from the definitions;
- a column is neither a CDM field nor defined in the mapping;
- a CDM field has no user guidance and the mapping gives no definition;
- a mapped column no longer exists.

## Serve

```powershell
npm start -- --database .\.data\OMOP.db --base https://example.org/omop --annotations .\examples\omop\annotations.json --artifacts .\.data\omop-artifacts.sqlite
```

Load the ViewDefinitions into that artifact store (server running):

```powershell
$bundle = Get-Content .\examples\omop\viewdefinitions.json -Raw | ConvertFrom-Json
foreach ($e in $bundle.entry) {
  Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:3000/ViewDefinition/$($e.resource.id)" `
    -ContentType 'application/fhir+json' -Body ($e.resource | ConvertTo-Json -Depth 20)
}
curl.exe 'http://127.0.0.1:3000/$sql-run?subjectReference=ViewDefinition/omop-concept&_format=json&_limit=10'
```

The vocabulary tables hold millions of rows. Pass `_limit` when exploring them.

## What the annotations add

- **Table:** a title; then any authored description and storage note, the CDM table description, user guidance and ETL conventions, and the source link. Also a copyright/attribution statement and an `omop` mapping identity.
- **Column:**
  - a `short` label, derived from the column name unless the mapping overrides it;
  - a `definition`: the CDM field's user guidance, or authored text where the CDM has none;
  - a `comment` with the authored and storage notes, the CDM facts, any ETL conventions and the source. The CDM facts are the datatype, whether the field is required, whether it is a primary key, and the referenced table and field with any concept domain or class. They also say when the declared SQLite type differs.
  - an `omop` element mapping to `table.field`.

Annotation descriptions are appended to the generated model's schema caveats. ViewDefinition descriptions contain only the CDM-derived and authored text, without the source line.

## How this database differs from the CDM DDL

The Athena vocabulary tables were not created from the CDM DDL. The `athena` storage profile in `mapping.json` states the differences, and they are repeated on each affected column:

- every column is declared `TEXT`, none is `NOT NULL`, and there is no primary key; uniqueness, where enforced, comes from a unique index;
- integers and decimals are stored as decimal text, so cast before numeric comparisons or joins to integer columns;
- dates are `YYYYMMDD` text (e.g. `19700101`), not ISO 8601;
- absent values are empty strings, not NULL (checked across the whole sample).

`vocabulary` and the clinical tables use the CDM DDL. In `vocabulary`, an absent `vocabulary_version` is still an empty string.

## Definitions and releases

- Tables use CDM **v5.4** (CommonDataModel tag `v5.4.3`).
- `concept_metadata`, `concept_relationship_metadata` and `pack_content` are not in v5.4. They use CDM **v5.5** (tag `v5.5.0`).
- `cohort_definition` is in the v5.4 specification but not in this database.

The CDM publishes no user guidance for about 100 fields. These get short authored definitions in `mapping.json`, and their comments say so. A few CDM descriptions are usage notes rather than definitions (e.g. `person.year_of_birth`: "Compute age using year_of_birth."). These have an authored definition too, and the CDM text is kept verbatim in the comment as "User guidance".

## Provenance and licensing

The OMOP CDM specification is © OHDSI and published under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). Its text is quoted as published. Only whitespace is changed: wrapped lines are joined, and `NA` is read as absent. Each column cites its CDM release and table page. Text describing this database (storage, authored definitions) is authored separately and labelled as such.

No vocabulary content (concept names, codes) is copied from the database into this example. Athena vocabularies carry their own licences.
