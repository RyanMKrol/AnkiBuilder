import test from "node:test";
import assert from "node:assert/strict";
import { knownWords, renderKnownWords } from "../../src/agents/knownWords.js";
import { renderGapFillerPrompt } from "../../src/agents/gapFiller.js";
import { renderChapterReaderPrompt } from "../../src/agents/chapterReader.js";

/** Phase 1 used to card a word again in every lesson that used it, because nothing told it not to. */

const prior = [
  { id: "a", target: "おみやげ", english: "Souvenir", __unit: "chapter-1" },
  { id: "b", target: "おみやげ", english: "Souvenir", __unit: "chapter-2-extras" },
  { id: "c", target: "で", english: "By (means)", __unit: "chapter-1" },
  { id: "d", target: "で", english: "At (place)", __unit: "chapter-2" },
  { id: "e", target: "これは おみやげです。", english: "This is a souvenir.", __unit: "chapter-1" },
];
const targets = (items) => items.map((w) => w.target);

test("each word once per meaning, and no sentences", () => {
  assert.deepEqual(knownWords(prior, "ja"), [
    { target: "おみやげ", english: "Souvenir" },
    { target: "で", english: "By (means)" },
    { target: "で", english: "At (place)" },
  ]);
});

test("where a sentence cannot be told from a word, an extras card is left out", () => {
  const items = [
    { target: "uno", english: "One", __unit: "chapter-1" },
    { target: "dos", english: "Two", __unit: "chapter-1-extras" },
  ];
  assert.deepEqual(targets(knownWords(items, "xx")), ["uno"]);
});

test("the first lesson says so, rather than showing an empty list", () => {
  assert.match(renderKnownWords([], "ja"), /no earlier lesson/);
});

test("both roles that decide what the chapter teaches are shown the list", () => {
  const base = { chapterFilePath: "/tmp/ch.xhtml", targetLanguage: "ja", priorItems: prior };
  for (const prompt of [
    renderChapterReaderPrompt({ ...base, sections: [] }),
    renderGapFillerPrompt({ ...base, gaps: [], items: [] }),
  ]) {
    assert.match(prompt, /Words the learner already knows/);
    assert.match(prompt, /\{"target":"おみやげ","english":"Souvenir"\}/);
    assert.ok(!prompt.includes("{{"));
  }
});
