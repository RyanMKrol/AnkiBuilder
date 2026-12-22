import test from "node:test";
import assert from "node:assert/strict";
import {
  bookProfile,
  findProfileSections,
  renderBookProfile,
  sectionNames,
  unconfirmedProfileWarning,
  unmatchedSectionNames,
} from "../../src/corpus/bookProfile.js";
import { parseSections, sectionSamples } from "../../src/corpus/chapterOutline.js";

const META = {
  profile: {
    script: "kanji as printed",
    sections: [
      { name: "TARGET DIALOGUE", holds: "dialogue" },
      { name: "GRAMMAR", holds: "model-sentences", numbered: true },
      { name: "SPEAKING PRACTICE", holds: "dialogue" },
      { name: "EXERCISE", holds: "drill", numbered: true },
    ],
    notation: ["~ marks a slot"],
  },
};

test("a book with no profile has none, and its prompt block says so", () => {
  assert.equal(bookProfile({}), null);
  assert.match(renderBookProfile(null), /no profile yet/);
});

test("the profile groups this book's names under the kinds the prompts speak in", () => {
  const profile = bookProfile(META);
  assert.deepEqual(sectionNames(profile, "dialogue"), ["TARGET DIALOGUE", "SPEAKING PRACTICE"]);
  const text = renderBookProfile(profile);
  assert.match(text, /- dialogue: "TARGET DIALOGUE", "SPEAKING PRACTICE"/);
  assert.match(text, /- model sentences: "GRAMMAR" \(numbered\)/);
  assert.match(text, /~ marks a slot/);
  assert.match(text, /Script: kanji as printed/);
});

test("a malformed entry is dropped or defaulted, and named in problems", () => {
  const profile = bookProfile({
    profile: { sections: [{ holds: "dialogue" }, { name: "QUIZ", holds: "quizzes" }] },
  });
  assert.deepEqual(profile.sections, [{ name: "QUIZ", holds: "other", numbered: false }]);
  assert.equal(profile.problems.length, 2);
});

test("a printed section name is found as a whole text node, with its number, case as printed", () => {
  const html =
    '<div><p class="x">TARGET DIALOGUE</p></div><p>GRAMMAR&#160;2</p>' +
    "<p>Do exercise 3 now.</p><p>SPEAKING  PRACTICE</p>";
  assert.deepEqual(
    findProfileSections(html, bookProfile(META)).map((s) => s.title),
    ["TARGET DIALOGUE", "GRAMMAR 2", "SPEAKING PRACTICE"],
  );
});

test("sections are the headings plus printed names, and a name inside a heading is not listed twice", () => {
  // Busy People Book 2 prints 36 of its exercises as <h3> and the rest, with every Speaking
  // Practice, as styled paragraphs.
  const html =
    "<h3><span>EXERCISE 1</span></h3><p>text</p><div><p>EXERCISE 2</p></div>" +
    '<div class="heading_s"><p>SPEAKING PRACTICE</p></div><h2>VOCABULARY</h2>';
  assert.deepEqual(
    parseSections(html, bookProfile(META)).map((s) => [s.title, s.level]),
    [
      ["EXERCISE 1", 3],
      ["EXERCISE 2", null],
      ["SPEAKING PRACTICE", null],
      ["VOCABULARY", 2],
    ],
  );
  assert.deepEqual(
    parseSections(html, null).map((s) => s.title),
    ["EXERCISE 1", "VOCABULARY"],
  );
});

test("a heading with no text is not a section a role must name", () => {
  const html = '<h1><img src="title.jpg" alt=""/></h1><h2>VOCABULARY</h2><h3> </h3>';
  assert.deepEqual(
    parseSections(html, null).map((s) => s.title),
    ["VOCABULARY"],
  );
});

test("a profile name that matches nothing in the book is reported", () => {
  const profile = bookProfile(META);
  const chapters = ["<p>TARGET DIALOGUE</p><h2>GRAMMAR 1</h2>", "<p>EXERCISE 4</p>"];
  assert.deepEqual(unmatchedSectionNames(profile, chapters), ["SPEAKING PRACTICE"]);
});

test("the phases' book meta carries the profile, not just the hints", async () => {
  // shadow-run, build-base, build-extras and assemble passed `{ hints }` alone, so every agent was
  // told the book had no profile.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const { loadPhaseBookMeta } = await import("../../src/corpus/epubLibrary.js");
  const home = mkdtempSync(join(tmpdir(), "profile-"));
  try {
    mkdirSync(join(home, "epubs", "h"), { recursive: true });
    writeFileSync(
      join(home, "epubs", "h", "book.json"),
      JSON.stringify({ hints: { lessonLabelWords: ["Lesson"] }, profile: META.profile }),
    );
    const meta = loadPhaseBookMeta("h", { libraryHomeDir: home });
    assert.deepEqual(meta.hints, { lessonLabelWords: ["Lesson"] });
    assert.equal(bookProfile(meta).sections.length, 4);
    assert.deepEqual(loadPhaseBookMeta(null), { hints: {} });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a drafted profile is unconfirmed until the owner says so, and its open questions travel", () => {
  const draft = bookProfile({
    profile: { ...META.profile, openQuestions: ["Is PHRASE POWER sentences?", 3] },
  });
  assert.equal(draft.confirmed, false);
  assert.deepEqual(draft.openQuestions, ["Is PHRASE POWER sentences?"]);
  assert.match(unconfirmedProfileWarning(draft), /not confirmed.*Is PHRASE POWER sentences\?/);
  assert.doesNotMatch(renderBookProfile(draft), /PHRASE POWER sentences/, "never reaches a prompt");

  const confirmed = bookProfile({ profile: { ...META.profile, confirmed: true } });
  assert.equal(unconfirmedProfileWarning(confirmed), null);
  assert.equal(unconfirmedProfileWarning(null), null);
});

test("each section gets a real excerpt from the book, so its label can be checked", () => {
  const profile = bookProfile({
    profile: {
      sections: [
        { name: "PHRASE POWER", holds: "vocabulary" },
        { name: "EXERCISE", holds: "drill" },
        { name: "READING TASK", holds: "reading" },
      ],
    },
  });
  const chapters = [
    "<h2>PHRASE POWER</h2><p>short</p><h2>VOCABULARY</h2>",
    "<div><p>PHRASE POWER</p></div><p>1. しぜんが おおいです。 There is a lot of nature. 2. みどりが おおいです。</p>" +
      "<h3>EXERCISE 1</h3><p>Answer the questions about the picture, as in the example given.</p>",
  ];
  assert.deepEqual(
    sectionSamples(chapters, profile).map(({ name, chapter, excerpt }) => [
      name,
      chapter,
      excerpt?.slice(0, 13) ?? null,
    ]),
    [
      ["PHRASE POWER", 1, "1. しぜんが おおいです"],
      ["EXERCISE", 1, "Answer the qu"],
      ["READING TASK", null, null],
    ],
    "the first excerpt long enough to judge by, from a heading or a printed title",
  );
});
