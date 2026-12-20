import test from "node:test";
import assert from "node:assert/strict";
import {
  ROLE_ID,
  TABLE_VERDICTS,
  renderTableSpecialistPrompt,
  assertAccountedFor,
  judgeTables,
} from "../../src/agents/tableSpecialist.js";
import { parseTables } from "../../src/corpus/chapterTables.js";

const HTML = `
  <table class="voca"><tr><td>ねこ</td><td>Cat</td></tr></table>
  <table class="tab1 FS-95"><tr><td>0</td><td>ゼロ ／ れい</td></tr></table>
`;
const TABLES = parseTables(HTML);

// A stub runner: asserts nothing spawns, and returns whatever the test wants back.
const stub = (payload) => () => JSON.stringify(payload);

test("the prompt carries the tables, the book's hints and the categories", () => {
  const prompt = renderTableSpecialistPrompt({
    tables: TABLES,
    targetLanguage: "ja",
    meta: { hints: { vocabularyTableClass: "voca" } },
  });
  assert.match(prompt, /ゼロ ／ れい/, "the cell text reached the model");
  assert.match(prompt, /vocabularyTableClass/, "the book's hint reached the model");
  assert.match(prompt, /"index": 1/, "indexes are what the model must account for");
  assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/, "no placeholder left unresolved");
});

test("a book with no hints gets a sentence saying so, not an empty section", () => {
  const prompt = renderTableSpecialistPrompt({ tables: TABLES, targetLanguage: "ja" });
  assert.match(prompt, /no conventions recorded for this book/);
});

test("items are stamped with the role, so a reviewer's later edit is attributable", () => {
  const { items } = judgeTables({
    tables: TABLES,
    targetLanguage: "ja",
    runClaude: stub({
      items: [{ id: "neko", target: "ねこ", english: "Cat", category: "Animals", fromTable: 0 }],
      tables: [
        { index: 0, verdict: "vocabulary", reason: "glossed pairs" },
        { index: 1, verdict: "reference", reason: "numbers chart" },
      ],
    }),
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].producedBy, ROLE_ID);
});

test("a response that skips a table is rejected, not merged", () => {
  // This is the failure the role replaces, in a new costume: a table nobody judged and a table
  // holding nothing must not look the same from the outside.
  assert.throws(
    () =>
      judgeTables({
        tables: TABLES,
        targetLanguage: "ja",
        runClaude: stub({ items: [], tables: [{ index: 0, verdict: "vocabulary", reason: "x" }] }),
      }),
    /did not account for table\(s\) 1/,
  );
});

test("a verdict for a table that was never sent is dropped and reported, not rejected", () => {
  // It cannot be attached to anything, so dropping it loses nothing -- while refusing the whole
  // response discards every verdict the specialist got right, and with it the items it extracted.
  // The missing check below is the one that protects real coverage.
  const { verdicts, unaskedFor } = assertAccountedFor(TABLES, [
    ...TABLES.map((t) => ({ index: t.index, verdict: "vocabulary" })),
    { index: 9, verdict: "layout" },
  ]);
  assert.deepEqual(unaskedFor, [9]);
  assert.equal(verdicts.length, TABLES.length);
  assert.ok(!verdicts.some((v) => v.index === 9));
});

test("a table it WAS given and never judged still throws", () => {
  assert.throws(
    () => assertAccountedFor(TABLES, [{ index: TABLES[0].index, verdict: "vocabulary" }]),
    /did not account for table\(s\)/,
  );
});

test("an unknown verdict is a parse error, not a new category", () => {
  assert.throws(
    () => assertAccountedFor(TABLES, [{ index: 0, verdict: "probably words" }]),
    /unknown verdict/,
  );
  assert.ok(TABLE_VERDICTS.includes("unreadable"), "the honest 'could not tell' verdict exists");
});

test("a table given two different verdicts is rejected", () => {
  assert.throws(
    () =>
      assertAccountedFor(TABLES, [
        { index: 0, verdict: "vocabulary" },
        { index: 0, verdict: "layout" },
        { index: 1, verdict: "layout" },
      ]),
    /judged table 0 twice, as "vocabulary" and as "layout"/,
  );
});

test("a verdict repeated for the same table is collapsed and reported, not rejected", () => {
  const { verdicts, repeated, unaskedFor } = assertAccountedFor(TABLES, [
    { index: 0, verdict: "vocabulary", reason: "glossed pairs" },
    { index: 1, verdict: "layout", reason: "positioning only" },
    { index: 0, verdict: "vocabulary", reason: "glossed pairs" },
    { index: 0, verdict: "vocabulary", reason: "the same thing, said a third time" },
  ]);
  assert.deepEqual(
    verdicts,
    [
      { index: 0, verdict: "vocabulary", reason: "glossed pairs" },
      { index: 1, verdict: "layout", reason: "positioning only" },
    ],
    "one verdict per table, the first one given",
  );
  assert.deepEqual(repeated, [0], "named once, however many times it was repeated");
  assert.deepEqual(unaskedFor, []);
});

test("a repeat does not stand in for a table nobody judged", () => {
  assert.throws(
    () =>
      assertAccountedFor(TABLES, [
        { index: 0, verdict: "vocabulary" },
        { index: 0, verdict: "vocabulary" },
      ]),
    /did not account for table\(s\) 1/,
  );
});

test("a repeat with a verdict that is not a verdict is still rejected", () => {
  assert.throws(
    () =>
      assertAccountedFor(TABLES, [
        { index: 0, verdict: "vocabulary" },
        { index: 1, verdict: "layout" },
        { index: 0, verdict: "probably words" },
      ]),
    /judged table 0 twice, as "vocabulary" and as "probably words"/,
  );
  assert.throws(
    () =>
      assertAccountedFor(TABLES, [
        { index: 0, verdict: "probably words" },
        { index: 0, verdict: "probably words" },
      ]),
    /unknown verdict/,
    "an unknown verdict is refused the first time it appears",
  );
});

test("a repeated verdict keeps the reply's items and leaves a trace in the result", () => {
  const result = judgeTables({
    tables: TABLES,
    targetLanguage: "ja",
    runClaude: stub({
      items: [{ id: "pen", target: "ペン", english: "Pen" }],
      tables: [
        { index: 0, verdict: "vocabulary", reason: "x" },
        { index: 1, verdict: "layout", reason: "y" },
        { index: 1, verdict: "layout", reason: "y" },
      ],
    }),
  });
  assert.equal(result.items.length, 1, "the extracted items survive");
  assert.equal(result.tables.length, 2);
  assert.deepEqual(result.repeated, [1]);
});

test("no tables means no call and no items", () => {
  const never = () => assert.fail("must not spawn a model for an empty chapter");
  assert.deepEqual(judgeTables({ tables: [], targetLanguage: "ja", runClaude: never }), {
    items: [],
    tables: [],
  });
});
