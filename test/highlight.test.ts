import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { HIGHLIGHT_LIMIT, attachHighlighting, guessLanguage, renderHighlighted, tokenize } from "../ui/highlight.js";
import type { Language, TokenType } from "../ui/highlight.js";

const typed = (source: string, language: Language) =>
  tokenize(source, language).filter((t) => t.type).map((t): [string, TokenType | undefined] => [t.text, t.type]);

test("tokens always reproduce the source, including malformed input", () => {
  const samples: [string, Language][] = [
    ['{"a": [1, -2.5e3, true, null], "b": "x\\"y"}', "json"],
    ['{"a":1}\n{"a":2}\n', "json"],
    ['{"unterminated: tru', "json"],
    ["SELECT 'it''s' AS \"q\"\"x\", [b], `c`, :p, ?1, @n, $v -- note\n/* open", "sql"],
    ['id,name\r\n1,"a, ""b"""\r\n2,x"y\r\n', "csv"],
    ["POST /$sql-run\nContent-Type: application/fhir+json", "http"],
    ["été \u{1F600} -", "sql"],
    ["plain", "text"],
  ];
  for (const [source, language] of samples) {
    assert.equal(tokenize(source, language).map((t) => t.text).join(""), source, `${language}: ${source}`);
  }
});

test("JSON distinguishes keys, values and literals, line by line for NDJSON", () => {
  assert.deepEqual(typed('{"id": "x", "n": -1.5, "ok": true, "none": null}\n{"id" :2}', "json"), [
    ["{", "punctuation"], ['"id"', "key"], [":", "punctuation"], ['"x"', "string"], [",", "punctuation"],
    ['"n"', "key"], [":", "punctuation"], ["-1.5", "number"], [",", "punctuation"],
    ['"ok"', "key"], [":", "punctuation"], ["true", "literal"], [",", "punctuation"],
    ['"none"', "key"], [":", "punctuation"], ["null", "literal"], ["}", "punctuation"],
    ["{", "punctuation"], ['"id"', "key"], [":", "punctuation"], ["2", "number"], ["}", "punctuation"],
  ]);
  assert.deepEqual(typed("trueish", "json"), []);
});

test("SQL recognizes SQLite quoting, parameters, comments and functions", () => {
  assert.deepEqual(typed(`select count(*), "a""b", [c] FROM t1 WHERE x = 'it''s' AND y > :min -- done`, "sql"), [
    ["select", "keyword"], ["count", "function"], ["(*),", "punctuation"], ['"a""b"', "identifier"], [",", "punctuation"],
    ["[c]", "identifier"], ["FROM", "keyword"], ["WHERE", "keyword"], ["=", "punctuation"], ["'it''s'", "string"],
    ["AND", "keyword"], [">", "punctuation"], [":min", "parameter"], ["-- done", "comment"],
  ]);
  assert.deepEqual(typed("?2 @a $b 0x1F 1.5e3 .5 X'00'", "sql"), [
    ["?2", "parameter"], ["@a", "parameter"], ["$b", "parameter"],
    ["0x1F", "number"], ["1.5e3", "number"], [".5", "number"], ["X'00'", "string"],
  ]);
});

test("CSV highlights whole quoted and numeric fields only", () => {
  assert.deepEqual(typed('a,"b, c",1.5\r\n2x,"d"""', "csv"), [
    [",", "punctuation"], ['"b, c"', "string"], [",", "punctuation"], ["1.5", "number"],
    [",", "punctuation"], ['"d"""', "string"],
  ]);
});

test("HTTP highlights the method and header names", () => {
  assert.deepEqual(typed("POST /$sql-run\nAccept: */*", "http"), [["POST", "keyword"], ["Accept", "key"]]);
});

test("guessLanguage picks JSON for objects and arrays", () => {
  assert.equal(guessLanguage('  {"a":1}'), "json");
  assert.equal(guessLanguage("[]"), "json");
  assert.equal(guessLanguage("id,name", "csv"), "csv");
  assert.equal(guessLanguage("plain"), "text");
});

test("renderHighlighted builds spans without parsing HTML and skips oversized sources", async () => {
  const window = new Window();
  try {
    const pre = window.document.createElement("pre");
    renderHighlighted(pre as unknown as Element, '{"<img src=x>": 1}', "json");
    assert.equal(pre.querySelector("img"), null);
    assert.equal(pre.querySelector(".tok-key")?.textContent, '"<img src=x>"');
    assert.equal(pre.textContent, '{"<img src=x>": 1}');
    const large = `[${"1,".repeat(HIGHLIGHT_LIMIT / 2)}1]`;
    renderHighlighted(pre as unknown as Element, large, "json");
    assert.equal(pre.children.length, 0);
    assert.equal(pre.textContent, large);
  } finally {
    await window.happyDOM.close();
  }
});

test("attachHighlighting overlays a textarea and follows typed and programmatic changes", async () => {
  const window = new Window();
  try {
    const doc = window.document;
    doc.body.innerHTML = '<label for="q">SQL</label><textarea id="q">SELECT 1</textarea>';
    const area = doc.getElementById("q") as unknown as HTMLTextAreaElement;
    const detach = attachHighlighting(area, "sql");
    const field = area.parentElement!;
    const highlight = () => field.querySelector(".code-highlight code")!;
    assert.equal(field.className, "code-field");
    assert.equal(field.querySelector(".code-highlight")?.getAttribute("aria-hidden"), "true");
    assert.equal(area.getAttribute("wrap"), "off");
    assert.equal(highlight().querySelector(".tok-keyword")?.textContent, "SELECT");

    area.value = "-- set in code";
    assert.equal(area.value, "-- set in code");
    assert.equal(highlight().querySelector(".tok-comment")?.textContent, "-- set in code");

    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), "value")?.set?.call(area, ":typed");
    area.dispatchEvent(new window.Event("input") as unknown as Event);
    assert.equal(highlight().querySelector(".tok-parameter")?.textContent, ":typed");

    detach();
    area.value = "SELECT 2";
    assert.equal(area.value, "SELECT 2");
    assert.equal(highlight().textContent, ":typed");
  } finally {
    await window.happyDOM.close();
  }
});
