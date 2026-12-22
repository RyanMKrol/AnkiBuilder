// A chapter's own structure: the sections it declares, and the numbered blocks inside them.
//
// WHY. Twice a lesson shipped missing material because the chapter was read as a stream and the
// reading stopped early — Lesson 15's image sweep named four charts and opened two, Lesson 16's text
// read 780 lines of 942 and never saw EXERCISES VI or VII. Both have the same shape: enumerate,
// process a PREFIX, conclude. Nothing is wrong with any individual step, and the failure is invisible
// from inside, because a chapter you stopped reading looks exactly like a chapter that ended.
//
// The fix is an account of what there IS, produced before the reading starts. Purely structural: it
// says nothing about what belongs on a card, which is a judgement, and exists so that judgement gets
// made about every section rather than about a prefix of them.
//
// ── What is universal here, and what is one publisher's ──────────────────────────────────────────
//
// `chars`, `images` and the headings are generic: any EPUB is HTML, and the caller already holds
// exactly one chapter's bytes because extractChapterToFile bounded them. Those are the parts a
// completeness guarantee may rest on.
//
// `groups` is NOT generic. It reads the roman-numeral marker images this one textbook heads its
// exercise blocks with (`…_enum-VII.jpg`), and on that book it is the sharpest coverage signal there
// is. On the same book's front matter it is empty, and on a novel it will always be empty. So it is
// reported as a bonus and never as the backbone: an empty `groups` must read as "this book does not
// number things", never as "there is nothing to read".

import { findProfileSections } from "./bookProfile.js";

/**
 * Tags stripped, entities folded, whitespace collapsed. Furigana (`<rt>`) is dropped with its tag,
 * the same rule the nav label decoder applies (epubArchive.js), so 日本<rt>にほん</rt> reads 日本
 * and not 日本 にほん. No book built before 2026-09 carried ruby; a remastered page-image book
 * (src/remaster/) marks every reading this way, and a vocabulary headword that read
 * "アメリカ あめりか" would never match its card.
 */
export function plainText(html) {
  return (
    String(html)
      .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&#160;|&nbsp;/g, " ")
      // Numeric character references are the characters they name. Without this a heading reads
      // "Class Activity&#8212;Meeting someone" and never matches the same heading read by an agent,
      // which is how a section came back unaccounted for on the first converted book.
      .replace(/&#(x[0-9a-fA-F]+|\d+);/g, (whole, digits) => {
        const code = digits[0] === "x" ? parseInt(digits.slice(1), 16) : Number(digits);
        return Number.isFinite(code) && code >= 32 ? String.fromCodePoint(code) : whole;
      })
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** The title a heading with no text gets. `parseSections` leaves such a heading out. */
export const UNTITLED_HEADING = "(untitled — check the markup)";

/**
 * Every `<h1>`-`<h6>` in document order, as `{ level, title, at }`.
 *
 * Matches the whole ELEMENT and strips it, because a heading carries its text nested
 * (`<h2><span><b>EXERCISES</b></span></h2>`). The obvious `>([^<]*)<` yields an empty title for every
 * heading in this publisher's markup, which reads as a chapter with no structure at all.
 */
export function parseHeadings(html) {
  return [...String(html).matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => ({
    level: Number(m[1]),
    title: plainText(m[2]) || UNTITLED_HEADING,
    at: m.index,
  }));
}

/**
 * The sections a role must account for: every `<h1>`-`<h6>`, plus every place the chapter prints one
 * of the book profile's section names as text that is not inside a heading (src/corpus/bookProfile.js).
 * In document order, as `{ level, title, at }`, where a printed name has `level: null`.
 *
 * Headings alone see 68% of Busy People Book 2's section titles: every Speaking Practice and 27 of its
 * exercises are styled paragraphs, so a role could skip them and the accounting would still pass.
 * A name printed inside a heading is that heading, so it is not listed twice.
 */
export function parseSections(html, profile = null) {
  const source = String(html);
  const spans = [...source.matchAll(/<h([1-6])\b[^>]*>[\s\S]*?<\/h\1>/g)].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
  const printed = findProfileSections(source, profile)
    .filter(({ at }) => !spans.some(([start, end]) => at >= start && at < end))
    .map(({ title, at }) => ({ level: null, title, at }));
  // A heading with no text (a lesson's title image, an empty <h2>) is left out. A role is asked to
  // report each section by its title, and this one has none to report: the example-sentence miner
  // dropped the placeholder on one of two identical Book 1 Lesson 19 runs, which refused the whole
  // extras phase over a heading that held a picture.
  const headings = parseHeadings(source).filter((h) => h.title !== UNTITLED_HEADING);
  return [...headings, ...printed].sort((a, b) => a.at - b.at);
}

// The gap between two printed words, or between the words and their number: whitespace or a
// non-breaking space written as an entity.
const GAP = "(?:\\s|&#160;|&nbsp;)+";

/**
 * The book's own numbered blocks, found by the markers its `book.json` names. This numbering is the
 * strongest coverage signal a chapter carries: a hole in the run is a block nobody looked at,
 * visible without knowing what should be there.
 *
 * A marker has a `label` (what the book calls the block) and ONE of two forms, because publishers
 * head their blocks in two ways:
 *
 *  - `filenamePrefix`: the block is headed by a roman-numeral image (`…_enum-VII.jpg`,
 *    `…_wnum-II.jpg`). The marker sits INSIDE a filename, after an underscore. A `\b` before it
 *    therefore never matches (`_` is a word character). That mistake returned zero blocks for a
 *    chapter holding twelve, a silent zero in the very function written to stop silent misses.
 *  - `headingText`: the block is headed by printed text, the words in `headingText` followed by a
 *    number (`EXERCISE 3`, `PRACTICE IV`). The match is a whole text node and not an `<h1>`-`<h6>`
 *    element, on purpose: Japanese for Busy People Book 2 prints 36 of its 63 lesson exercise
 *    headings as `<h3>` and the other 27 as a styled `<div><p>`, so cutting at heading elements
 *    would have found some of a chapter's exercises and reported the chapter covered. The words are
 *    matched as the book prints them, case included, so a sentence that mentions "exercise 3" in
 *    passing is not a block.
 *
 * An entry with no `label`, or with neither form, yields nothing. The extras phase says so when a
 * chapter ends up with no blocks (see `describeUnminedExercises` in src/agents/exerciseMiner.js).
 */
export function parseNumberedBlocks(html, markers = []) {
  const source = String(html);
  const blocks = [];
  for (const { filenamePrefix, headingText, label } of markers) {
    if (!label) continue;
    if (filenamePrefix) {
      const pattern = new RegExp(
        `${escapeForRegExp(filenamePrefix)}-([IVXLCDM]+)\\.(?:jpg|jpeg|png|gif|svg)`,
        "gi",
      );
      for (const m of source.matchAll(pattern)) {
        blocks.push({ kind: label, numeral: m[1].toUpperCase(), at: m.index });
      }
    }
    if (headingText && String(headingText).trim()) {
      const words = String(headingText).trim().split(/\s+/).map(escapeForRegExp).join(GAP);
      const pattern = new RegExp(`>\\s*${words}${GAP}(\\d+|[IVXLCDM]+)\\s*<`, "g");
      for (const m of source.matchAll(pattern)) {
        blocks.push({ kind: label, numeral: m[1], at: m.index });
      }
    }
  }
  return blocks.sort((a, b) => a.at - b.at);
}

/** Does this heading text read as an exercise heading ("EXERCISES", "Exercise 3")? */
const EXERCISE_HEADING = /^\s*exercises?\b/i;

/**
 * Headings in the chapter that read as exercise sections, as `{ title, at }` in document order.
 *
 * This is a guess for a NOTE and never a block list. It exists for one question: a chapter came back
 * with no numbered blocks, so does it look like it has exercises anyway? It looks in two places
 * because a book does: `<h1>`-`<h6>` elements whose text starts with "Exercise(s)", and any other
 * element whose whole text is "Exercise(s)" and a number, which is how Busy People Book 2 prints
 * the exercise headings it does not mark up as headings.
 */
export function findExerciseHeadings(html) {
  const source = String(html);
  const found = [];
  const headingSpans = [];
  for (const m of source.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)) {
    headingSpans.push([m.index, m.index + m[0].length]);
    const title = plainText(m[2]);
    if (EXERCISE_HEADING.test(title)) found.push({ title, at: m.index });
  }
  const bare = new RegExp(`>\\s*(exercises?${GAP}(?:\\d+|[IVXLCDM]+))\\s*<`, "gi");
  for (const m of source.matchAll(bare)) {
    if (headingSpans.some(([start, end]) => m.index >= start && m.index < end)) continue;
    found.push({ title: plainText(m[1]), at: m.index });
  }
  return found.sort((a, b) => a.at - b.at);
}

function escapeForRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Roman numerals are COMPUTED rather than listed. The previous version was a literal array that
// stopped at XIV, so a book numbering fifteen or more blocks would have silently mis-reported its
// gaps: `expected` could never contain XV, so a missing XV was invisible in exactly the check
// written to make a missed block visible. A ceiling nobody states is the failure this file exists
// to remove, so there is now no ceiling.
const ROMAN_UNITS = [
  [1000, "M"],
  [900, "CM"],
  [500, "D"],
  [400, "CD"],
  [100, "C"],
  [90, "XC"],
  [50, "L"],
  [40, "XL"],
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
];

export function toRoman(value) {
  let n = Number(value);
  if (!Number.isInteger(n) || n < 1) return null;
  let out = "";
  for (const [size, glyph] of ROMAN_UNITS) {
    while (n >= size) {
      out += glyph;
      n -= size;
    }
  }
  return out;
}

export function fromRoman(text) {
  const upper = String(text).toUpperCase();
  if (!/^[IVXLCDM]+$/.test(upper)) return null;
  const value = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const here = value[upper[i]];
    const next = value[upper[i + 1]] ?? 0;
    total += here < next ? -here : here;
  }
  return toRoman(total) === upper ? total : null;
}

/**
 * `{ chars, sections, groups }` for one chapter's XHTML.
 *
 * `sections` are the headings with the size of the text under each, and the numbered blocks that
 * fall inside them. `groups` collects the numbered blocks by kind and reports any gap in the
 * numbering — a run of I,II,III,V has lost IV, and that is the shape of a block nobody read.
 */
/**
 * How many images the chapter references. Generic, and load-bearing on its own: a chapter with very
 * little text and many images is one whose CONTENT is in the pictures — this book's kana tables are
 * 47 characters of text and dozens of figures — and that is a real shape, not an empty chapter.
 */
export function countImages(html) {
  return [...String(html).matchAll(/<img\b/gi)].length;
}

export function chapterOutline(html, { markers = [] } = {}) {
  const headings = parseHeadings(html);
  const numbered = parseNumberedBlocks(html, markers);

  const sections = headings.map((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].at : String(html).length;
    return {
      level: h.level,
      title: h.title,
      chars: plainText(String(html).slice(h.at, end)).length,
      blocks: numbered.filter((n) => n.at >= h.at && n.at < end).map((n) => n.numeral),
      at: h.at,
      end,
    };
  });

  const groups = [];
  // Kinds come from the book's own markers, in the order it declares them, so a book that numbers
  // something this one has never heard of is reported the same way.
  for (const kind of [...new Set(markers.map((m) => m.label).filter(Boolean))]) {
    const got = numbered.filter((n) => n.kind === kind).map((n) => n.numeral);
    if (got.length === 0) continue;
    // Gaps are judged against a run of the same LENGTH starting at I: the blocks are numbered
    // consecutively by the publisher, so I,II,III,V is five blocks' worth of numbering with four
    // present, and IV is the one to go and look for.
    // A `headingText` marker can number its blocks in digits ("EXERCISE 3"), so the expected run is
    // spelled the way the book spelled the ones it printed.
    const inDigits = got.every((n) => /^\d+$/.test(n));
    const valueOf = (n) => (/^\d+$/.test(n) ? Number(n) : fromRoman(n));
    const highest = Math.max(got.length, ...got.map((n) => valueOf(n) ?? 0));
    const expected = Array.from({ length: highest }, (_, i) =>
      inDigits ? String(i + 1) : toRoman(i + 1),
    );
    groups.push({ kind, numerals: got, missing: expected.filter((r) => !got.includes(r)) });
  }

  return { chars: plainText(html).length, images: countImages(html), sections, groups };
}

/**
 * The key two readings of one heading are compared on: NFKC, no whitespace, no punctuation or
 * symbols, lower case.
 *
 * A heading with furigana parses as "単 語 Vocabulary" (the ruby markup leaves a space where each
 * reading was), and a model that read the same heading reports "単語 Vocabulary". Compared as raw
 * strings, every such heading looked unaccounted for, and on a converted Genki chapter that refused a
 * finished response. Spacing and character width are not what "did you read this section" is about.
 * Nor is punctuation: the book prints "Takeshi’s" and a model writes "Takeshi's" (Genki's Lesson 4),
 * or the book ends a heading with "." and the model with "。" (Lesson 8), and each alone refused a
 * finished chapter reading. Folding one mark at a time only waited for the next one.
 */
export function sectionTitleKey(title) {
  return String(title ?? "")
    .normalize("NFKC")
    .replace(/[\p{P}\p{S}]/gu, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * The titles with each one listed once, in order, in the first spelling it appeared in. Two titles
 * are the same title when `sectionTitleKey` says so.
 *
 * For a role that accounts for a list of names by NAME, such as the two extras miners. A chapter can
 * print one heading many times (Busy People Book 2 prints "VOCABULARY" seven to nine times a
 * chapter), and a list that repeats a name while asking for each entry "exactly once" cannot be
 * answered honestly: the reply either repeats the name, which says nothing about which occurrence it
 * means, or breaks the rule it was given.
 */
export function distinctTitles(titles) {
  const seen = new Set();
  const out = [];
  for (const title of titles ?? []) {
    const key = sectionTitleKey(title);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(title);
  }
  return out;
}

/**
 * A real excerpt of each profile section, for a person checking the labels: the first place in the
 * book the section's name appears (as a heading or a printed title) with at least `minChars` of text
 * after it, and up to `chars` of that text. As `[{ name, holds, chapter, excerpt }]`, with
 * `excerpt: null` when the name appears nowhere. A label is drafted from a heading's name, and only
 * the pages show what the section holds.
 */
export function sectionSamples(htmls, profile, { chars = 240, minChars = 40 } = {}) {
  return (profile?.sections ?? []).map(({ name, holds }) => {
    const key = name.replace(/\s+/g, " ");
    for (let chapter = 0; chapter < htmls.length; chapter++) {
      const html = String(htmls[chapter] ?? "");
      const sections = parseSections(html, profile);
      for (let i = 0; i < sections.length; i++) {
        if (!sections[i].title.startsWith(key)) continue;
        const end = i + 1 < sections.length ? sections[i + 1].at : html.length;
        // A printed title's position is the `>` before it, so cut after the title, wherever it is.
        const whole = plainText(html.slice(sections[i].at, end));
        const cut = whole.indexOf(sections[i].title);
        const text = cut < 0 ? whole : whole.slice(cut + sections[i].title.length);
        if (text.trim().length < minChars) continue;
        return { name, holds, chapter, excerpt: text.trim().slice(0, chars) };
      }
    }
    return { name, holds, chapter: null, excerpt: null };
  });
}
