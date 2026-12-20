import test from "node:test";
import assert from "node:assert/strict";
import {
  parseNumberedBlocks,
  findExerciseHeadings,
  chapterOutline,
  toRoman,
  fromRoman,
} from "../../src/corpus/chapterOutline.js";

const JBP = [
  { filenamePrefix: "enum", label: "EXERCISES" },
  { filenamePrefix: "wnum", label: "WORD POWER" },
];

const HTML = `
  <h2>EXERCISES</h2>
  <img src="images/enum-I.jpg"/> <img src="images/enum-II.jpg"/> <img src="images/enum-IV.jpg"/>
  <h2>WORD POWER</h2>
  <img src="images/wnum-I.jpg"/>
`;

test("a book with no markers gets no blocks, which is not a claim that it has none", () => {
  assert.deepEqual(parseNumberedBlocks(HTML), []);
  assert.deepEqual(parseNumberedBlocks(HTML, []), []);
  assert.deepEqual(chapterOutline(HTML).groups, []);
});

test("a book's own markers drive the kinds, and the labels are the book's words", () => {
  const blocks = parseNumberedBlocks(HTML, JBP);
  assert.deepEqual(
    blocks.map((b) => `${b.kind}:${b.numeral}`),
    ["EXERCISES:I", "EXERCISES:II", "EXERCISES:IV", "WORD POWER:I"],
  );
});

test("a marker this publisher never used works the same way", () => {
  const html = `<img src="figs/drill-III.png"/>`;
  const blocks = parseNumberedBlocks(html, [{ filenamePrefix: "drill", label: "PRACTICE" }]);
  assert.deepEqual(blocks, [{ kind: "PRACTICE", numeral: "III", at: blocks[0].at }]);
});

test("a gap in the run is still reported, which is the point of the checklist", () => {
  const { groups } = chapterOutline(HTML, { markers: JBP });
  const exercises = groups.find((g) => g.kind === "EXERCISES");
  assert.deepEqual(exercises.numerals, ["I", "II", "IV"]);
  assert.deepEqual(exercises.missing, ["III"], "III is the block nobody read");
});

test("numerals past the old XIV ceiling are handled, where the literal array silently could not", () => {
  // The previous implementation was an array stopping at XIV, so `expected` could never contain XV
  // and a missing XV was invisible in the check written to make a missed block visible.
  const html = Array.from({ length: 16 }, (_, i) =>
    i + 1 === 15 ? "" : `<img src="e-${toRoman(i + 1)}.jpg"/>`,
  ).join("");
  const { groups } = chapterOutline(html, { markers: [{ filenamePrefix: "e", label: "DRILLS" }] });
  assert.deepEqual(groups[0].missing, ["XV"]);
});

test("roman conversion round-trips and rejects nonsense", () => {
  for (const n of [1, 4, 9, 14, 15, 40, 90, 400, 1987]) {
    assert.equal(fromRoman(toRoman(n)), n, String(n));
  }
  assert.equal(fromRoman("IIII"), null, "not canonical");
  assert.equal(fromRoman("banana"), null);
  assert.equal(toRoman(0), null);
});

test("a marker prefix with regex metacharacters is escaped, not interpreted", () => {
  const html = `<img src="a.b-II.jpg"/><img src="axb-III.jpg"/>`;
  const blocks = parseNumberedBlocks(html, [{ filenamePrefix: "a.b", label: "X" }]);
  assert.deepEqual(
    blocks.map((b) => b.numeral),
    ["II"],
    "the dot matched literally, so axb-III did not match",
  );
});

// ---------------------------------------------------------------------------------------------
// The heading-text form: a book that heads its exercises with printed words and a number rather
// than a numbered image. The fixture is Busy People Book 2's markup, where the same heading is an
// <h3> in one place and a styled <div><p> in the next.
// ---------------------------------------------------------------------------------------------

const TEXT_HEADED = `
  <h3 id="a" class="heading_s1kh"><span class="class_s21">EXERCISE 1</span></h3>
  <p>Do exercise 2 again before EXERCISE 9 of the next lesson.</p>
  <div id="b" class="heading_s1kh1"><p class="class_sy"><span class="class_s25">EXERCISE 2</span></p></div>
  <h3 class="heading_s1kh"><span class="class_s21">EXERCISE&#160;4</span></h3>
  <h3>VOCABULARY</h3>
`;
const TEXT_MARKER = [{ headingText: "EXERCISE", label: "EXERCISE" }];

test("a headingText marker finds a block wherever its words and a number are an element's whole text", () => {
  const blocks = parseNumberedBlocks(TEXT_HEADED, TEXT_MARKER);
  assert.deepEqual(
    blocks.map((b) => `${b.kind} ${b.numeral}`),
    ["EXERCISE 1", "EXERCISE 2", "EXERCISE 4"],
    "the <h3> and the <div><p> both count, and the mention inside a sentence does not",
  );
  assert.ok(
    blocks.every((b, i) => i === 0 || b.at > blocks[i - 1].at),
    "in document order",
  );
});

test("a headingText marker is matched as the book prints it", () => {
  const html = `<h3>Exercise 1</h3><h3>EXERCISE 2</h3><h3>EXERCISES 3</h3>`;
  assert.deepEqual(
    parseNumberedBlocks(html, TEXT_MARKER).map((b) => b.numeral),
    ["2"],
    "another case and another word are another heading",
  );
  const twoWords = `<h4>WORD  POWER II</h4>`;
  assert.deepEqual(
    parseNumberedBlocks(twoWords, [{ headingText: "WORD POWER", label: "WORD POWER" }]).map(
      (b) => `${b.kind} ${b.numeral}`,
    ),
    ["WORD POWER II"],
  );
});

test("a hole in a run numbered in digits is reported in digits", () => {
  const { groups, sections } = chapterOutline(TEXT_HEADED, { markers: TEXT_MARKER });
  assert.deepEqual(groups, [{ kind: "EXERCISE", numerals: ["1", "2", "4"], missing: ["3"] }]);
  assert.deepEqual(sections[0].blocks, ["1", "2"], "blocks fall under the heading they follow");
});

test("the two marker forms work side by side, and the image form is unchanged", () => {
  const html = `${HTML}<h3>PRACTICE 1</h3>`;
  const blocks = parseNumberedBlocks(html, [
    ...JBP,
    { headingText: "PRACTICE", label: "PRACTICE" },
  ]);
  assert.deepEqual(
    blocks.map((b) => `${b.kind}:${b.numeral}`),
    ["EXERCISES:I", "EXERCISES:II", "EXERCISES:IV", "WORD POWER:I", "PRACTICE:1"],
  );
  assert.deepEqual(parseNumberedBlocks(TEXT_HEADED, JBP), [], "an image marker reads no text");
});

test("a marker with no label or no form yields nothing rather than throwing", () => {
  assert.deepEqual(parseNumberedBlocks(TEXT_HEADED, [{ headingText: "EXERCISE" }]), []);
  assert.deepEqual(parseNumberedBlocks(TEXT_HEADED, [{ label: "EXERCISE" }]), []);
  assert.deepEqual(parseNumberedBlocks(TEXT_HEADED, [{ headingText: "  ", label: "X" }]), []);
});

test("exercise headings are found in heading elements and in bare text, once each", () => {
  assert.deepEqual(
    findExerciseHeadings(TEXT_HEADED).map((h) => h.title),
    ["EXERCISE 1", "EXERCISE 2", "EXERCISE 4"],
  );
  assert.deepEqual(
    findExerciseHeadings(HTML).map((h) => h.title),
    ["EXERCISES"],
    "a single EXERCISES heading over image-numbered blocks is one exercise section",
  );
  assert.deepEqual(findExerciseHeadings(`<h2>KEY SENTENCES</h2><p>Exercise is good.</p>`), []);
});
