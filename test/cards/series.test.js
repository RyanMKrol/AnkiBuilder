import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import os from "os";
import { earlierVolumes } from "../../src/cards/series.js";
import {
  loadEarlierTaughtItems,
  loadEarlierUnitItems,
  loadSeriesItems,
} from "../../src/cards/earlierUnits.js";
import { findBackwardCandidates, priorUnitName } from "../../src/cards/backwardCandidates.js";
import { renderCrossLessonNotePrompt } from "../../src/cards/crossLessonNotes.js";

/**
 * A series lets a later book count an earlier one as learned, and nothing else. These pin the
 * direction, the refusals, and that a book which declares nothing is exactly as isolated as before.
 */

function shelf(t, books) {
  const root = mkdtempSync(join(os.tmpdir(), "series-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [slug, { units = {}, ...marker }] of Object.entries(books)) {
    mkdirSync(join(root, slug), { recursive: true });
    writeFileSync(
      join(root, slug, "book.json"),
      JSON.stringify({ title: `Title of ${slug}`, slug, targetLanguage: "ja", ...marker }),
    );
    for (const [name, { spine, items }] of Object.entries(units)) {
      mkdirSync(join(root, slug, name));
      writeFileSync(
        join(root, slug, name, "cards.json"),
        JSON.stringify({ meta: { chapterNumber: spine, chapterLabel: `Lesson ${spine}` }, items }),
      );
    }
  }
  return (slug) => join(root, slug);
}

const card = (id, target = id, extra = {}) => ({ id, target, english: id, ...extra });
const ids = (items) => items.map((i) => i.id);

const twoBooks = (series = { follows: "one" }) => ({
  one: {
    units: {
      // Spine 30 is far past anything in book two, and still counts as earlier.
      "chapter-1": {
        spine: 30,
        items: [card("neko", "ねこ"), card("gone", "x", { excluded: true })],
      },
      "chapter-1-extras": {
        spine: 30,
        items: [card("inu", "いぬ"), card("sentence", "これは ねこです。")],
      },
    },
  },
  two: {
    ...(series ? { series } : {}),
    units: { "chapter-1": { spine: 13, items: [card("tori", "とり")] } },
  },
});

test("a book that declares no series sees nothing of any other book", (t) => {
  const dir = shelf(t, twoBooks(null));
  assert.deepEqual(earlierVolumes(dir("two")), []);
  assert.deepEqual(loadEarlierUnitItems(dir("two"), "chapter-1", { chapterNumber: 13 }), []);
  assert.deepEqual(loadEarlierTaughtItems(dir("two"), 13, "ja"), []);
});

test("a later book counts the earlier one as learned, and never the other way round", (t) => {
  const dir = shelf(t, twoBooks());
  const prior = loadEarlierUnitItems(dir("two"), "chapter-1", { chapterNumber: 13 });
  assert.deepEqual(ids(prior), ["neko", "inu", "sentence"]);
  // Words the miners may use: base cards and extras words, not extras sentences.
  assert.deepEqual(ids(loadEarlierTaughtItems(dir("two"), 13, "ja")), ["neko", "inu"]);
  assert.deepEqual(ids(loadEarlierTaughtItems(dir("two"), 14, "ja")), ["neko", "inu", "tori"]);
  assert.deepEqual(ids(loadSeriesItems(dir("two"), { baseOnly: true })), ["neko"]);

  assert.deepEqual(earlierVolumes(dir("one")), []);
  assert.deepEqual(ids(loadEarlierUnitItems(dir("one"), "chapter-1-extras")), ["neko"]);
});

test("a chain of volumes is read oldest first", (t) => {
  const dir = shelf(t, {
    one: {},
    two: { series: { follows: "one" } },
    three: { series: { follows: "two" } },
  });
  assert.deepEqual(
    earlierVolumes(dir("three")).map((v) => v.slug),
    ["one", "two"],
  );
});

test("a declaration that cannot be followed stops the build instead of being ignored", (t) => {
  const cases = [
    [{ two: { series: { follows: "missing" } } }, /no book "missing"/],
    [{ two: { series: {} } }, /must be the folder name/],
    [{ two: { series: { follows: "../one" } } }, /must be the folder name/],
    [{ one: { series: { follows: "two" } }, two: { series: { follows: "one" } } }, /itself/],
    [{ one: { targetLanguage: "es" }, two: { series: { follows: "one" } } }, /teaches "es"/],
    [{ one: { deckKind: "reading" }, two: { series: { follows: "one" } } }, /one is reading/],
  ];
  for (const [books, message] of cases) {
    const dir = shelf(t, books);
    assert.throws(() => earlierVolumes(dir("two")), message);
  }
});

test("a prior card from an earlier volume is named with its book, since both have a Lesson 4", (t) => {
  const dir = shelf(t, twoBooks());
  const prior = loadEarlierUnitItems(dir("two"), "chapter-1", { chapterNumber: 13 });
  assert.equal(priorUnitName(prior[0]), "Title of one, Lesson 30");
  // An extras repeat is still raised when exact matches are left to assemble, as inside one book.
  const found = findBackwardCandidates([card("n", "ねこ"), card("i", "いぬ")], prior, {
    languageCode: "ja",
    skipExactMatches: true,
  });
  assert.ok(found.some((c) => c.item.id === "i"));
  assert.ok(!found.some((c) => c.item.id === "n" && c.matches.some((m) => m.reason === "target")));
});

test("the note pass is told the learner finished the earlier book, and not to cite it", () => {
  const base = { cards: [], currentLabel: "Lesson 1", targetLanguage: "ja" };
  const volumes = [{ title: "Book One" }];
  const first = renderCrossLessonNotePrompt({
    ...base,
    earlierLabels: [],
    earlierVolumes: volumes,
  });
  assert.match(first, /everything in "Book One"/);
  assert.match(first, /never refer to it in a note/);
  assert.ok(!first.includes("this is the first lesson"));
  assert.match(
    renderCrossLessonNotePrompt({ ...base, earlierLabels: [] }),
    /this is the first lesson/,
  );
});
