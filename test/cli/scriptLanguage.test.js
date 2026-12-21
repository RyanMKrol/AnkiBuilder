import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { declaredLanguage, settleScriptLanguage } from "../../src/cli/scriptLanguage.js";

/**
 * A mistyped `--lang` used to run a paid phase with every language rule switched off, and a missing
 * one meant "ja" in two scripts whatever the book was. The collection knows its language.
 */

function collection(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "script-lang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return dir;
}

test("with no flag the collection's own language is used, whatever it is", (t) => {
  const book = collection(t, { "book.json": { targetLanguage: "es" } });
  assert.equal(settleScriptLanguage(null, { collectionDir: book }), "es");
  const course = collection(t, { "course.json": { targetLanguage: "ja" } });
  assert.equal(settleScriptLanguage(undefined, { collectionDir: course }), "ja");
});

test("a template collection has no manifest, so the unit's own meta answers", (t) => {
  const dir = collection(t);
  assert.equal(
    settleScriptLanguage(null, { collectionDir: dir, unitMeta: { targetLanguage: "ja" } }),
    "ja",
  );
});

test("a flag that is not a code is refused, and so is one that disagrees", (t) => {
  const dir = collection(t, { "book.json": { targetLanguage: "ja" } });
  assert.throws(() => settleScriptLanguage("Japanese", { collectionDir: dir }), /ISO 639-1/);
  assert.throws(() => settleScriptLanguage("es", { collectionDir: dir }), /declares "ja"/);
  assert.equal(settleScriptLanguage("JA", { collectionDir: dir }), "ja");
});

test("nothing declared and nothing given is an error, never a default", (t) => {
  const dir = collection(t);
  assert.throws(
    () => settleScriptLanguage(null, { collectionDir: dir }),
    /--lang <code> is needed/,
  );
  assert.equal(settleScriptLanguage("ja", { collectionDir: dir }), "ja");
});

test("a declaration that will not parse, or is a language name, is no declaration", (t) => {
  const broken = collection(t, { "book.json": "{ not json" });
  assert.equal(declaredLanguage(broken), null);
  const named = collection(t, { "book.json": { targetLanguage: "Japanese" } });
  assert.equal(declaredLanguage(named), null);
});
