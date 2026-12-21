import test from "node:test";
import assert from "node:assert/strict";
import { findUnteachable, teachableVocabulary } from "../../src/agents/extrasVocabulary.js";

const taught = teachableVocabulary(
  {
    baseItems: [{ target: "ともだち" }, { target: "です" }, { target: "わたし" }, { target: "の" }],
  },
  "ja",
);

test("a sentence built only from taught words is not reported", () => {
  assert.deepEqual(
    findUnteachable([{ id: "a", target: "わたしのともだちです" }], taught, { languageCode: "ja" }),
    [],
  );
});

test("an untaught word is reported, with its residue", () => {
  const [finding] = findUnteachable([{ id: "a", target: "わたしのせんせいです" }], taught, {
    languageCode: "ja",
  });
  assert.equal(finding.id, "a");
  assert.equal(finding.residue, "せんせい");
  assert.deepEqual(finding.runs, ["せんせい"]);
});

test("a word written in kanji is taught when its reading is", () => {
  // Busy People Book 2 prints 友だち where Book 1 taught ともだち; the reading is in ttsText.
  const item = { id: "a", target: "わたしの友だちです", ttsText: "わたしのともだちです" };
  assert.deepEqual(findUnteachable([item], taught, { languageCode: "ja" }), []);
});

test("a reading that is itself untaught is still reported, quoting the written form", () => {
  const item = {
    id: "a",
    target: "わたしの日本語の先生です",
    ttsText: "わたしのにほんごのせんせいです",
  };
  const [finding] = findUnteachable([item], taught, { languageCode: "ja" });
  assert.equal(finding.target, "わたしの日本語の先生です");
  assert.equal(finding.residue, "日本語先生");
});
