// Fills the holes the coverage adversary found, instead of reporting them.
//
// WHY THIS EXISTS. The adversary enumerates the chapter independently and a set operation in code
// diffs that against the corpus. That machinery worked from the first run: on chapter 9 it found 48
// items the corpus lacked, including two paired constructions (あまり…〜ません, ぜんぜん…〜ません)
// that the specialists had carded only as bare adverbs, losing the pairing that makes them usable.
//
// And nothing consumed any of it. `candidates/coverage.json` was written, a line was printed
// suggesting somebody read it, and no code path anywhere opened the file. The most expensive role in
// phase 1 produced findings into a file nobody opens, which is the exact failure this project names
// as its signature: an absent thing looks exactly like a working one.
//
// The owner's ruling, 2026-09-08: the adversary should FILL the gaps, not surface them. A review is
// a light human check that nothing is missing, not a worklist of holes to chase.
//
// WHY IT IS A SEPARATE ROLE FROM THE ADVERSARY. The adversary must never see the corpus: a list
// written after reading someone else's answer agrees with it, and that independence is the whole
// reason the diff means anything. This role sees everything — the gaps, the corpus, the chapter —
// because its job is the opposite one. Splitting them keeps the enumeration honest and lets the
// filling be informed.
//
// WHY IT MAY DECLINE. Not every gap is a card. An earlier chapter may already teach the word, it may
// be a sentence belonging to the extras unit, or it may be a name the chapter never taught. But the
// default is to FILL: an unfilled gap is a card that does not get made, and nobody reads the file.

import { renderBookProfile } from "../corpus/bookProfile.js";
import { renderReferencedMaterial } from "../corpus/bookReferences.js";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { renderPromptTemplate, extractJsonObjectText } from "../util/promptTemplate.js";
import { CATEGORIES } from "../model/categories.js";
import { describeScheme } from "../cards/inflectionSchemes.js";
import { runRole } from "./runRole.js";
import { renderKnownWords } from "./knownWords.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const GAP_FILLER_PROMPT_PATH = resolve(
  join(MODULE_DIR, "..", "..", "docs", "gap-filler-prompt.md"),
);

export const ROLE_ID = "gapFiller";

/**
 * The artifact the phase writes: what was filled, what was declined, and why.
 *
 * Named for COVERAGE rather than "gap-fills", because phase 2 has a different gap author writing
 * `candidates/gap-fills.json` into its own unit dir, and two files with one name in sibling
 * directories is a trap for whoever reads them next.
 */
export const GAP_FILLS_FILE = "candidates/coverage-fills.json";

/** The corpus as the prompt sees it: enough to recognise a duplicate, and nothing more. */
function corpusForPrompt(items) {
  return (items ?? [])
    .filter((i) => !i.excluded)
    .map((i) => ({ target: i.target ?? null, english: i.english ?? null }));
}

export function renderGapFillerPrompt({
  gaps,
  items,
  chapterFilePath,
  targetLanguage,
  references = null,
  priorItems = [],
  profile = null,
}) {
  return renderPromptTemplate(GAP_FILLER_PROMPT_PATH, {
    BOOK_PROFILE: renderBookProfile(profile),
    TARGET_LANGUAGE: targetLanguage,
    CHAPTER_FILE_PATH: chapterFilePath,
    CORPUS_JSON: JSON.stringify(corpusForPrompt(items), null, 2),
    GAPS_JSON: JSON.stringify(gaps ?? [], null, 2),
    CATEGORY_LIST: CATEGORIES.join(", "),
    INFLECTION_SCHEME: describeScheme(targetLanguage),
    REFERENCED_MATERIAL: renderReferencedMaterial(references),
    KNOWN_WORDS: renderKnownWords(priorItems, targetLanguage),
  });
}

/**
 * The gaps a response neither filled nor declined.
 *
 * Reported rather than thrown, and written before it is judged: the gap author's guard used to throw
 * straight after parsing, and a real run failed with a count and no artifact to say why.
 */
export function unfilledGaps(gaps, { items = [], declined = [] } = {}) {
  const filled = new Set(items.map((i) => i.fillsGap).filter(Boolean));
  const refused = new Set(declined.map((d) => d.gap).filter(Boolean));
  return (gaps ?? [])
    .map((g) => g.key ?? g.target)
    .filter(Boolean)
    .filter((target) => !filled.has(target) && !refused.has(target));
}

/**
 * Fills what it can. Returns `{ items, declined, unfilled, skipped }`.
 *
 * `items` carry `producedBy`, so the reconciler credits them and the learning pass can attribute a
 * reviewer's correction back here. They do NOT carry `aiSuggested`, and that distinction matters:
 * the flag means "not from the source" (card-authoring-rules.md), and everything this role fills is
 * a gap the coverage adversary found IN THE CHAPTER. Stamping it said the opposite of the truth --
 * on Lesson 17 it marked 19 of the 20 cells of a conjugation table the book prints verbatim as model
 * inventions, which is backwards for a reviewer deciding what to scrutinise. Which PASS produced a
 * card is a different question from whether the BOOK contains it, and `producedBy` plus the
 * as-generated snapshot already answer the first.
 *
 * Costs nothing when the adversary found no gaps, which is the result to hope for.
 */
export function fillCoverageGaps({
  gaps,
  items = [],
  chapterFilePath,
  targetLanguage,
  references = null,
  priorItems = [],
  runClaude,
  profile = null,
} = {}) {
  if (!gaps || gaps.length === 0) {
    return { items: [], declined: [], unfilled: [], skipped: true };
  }

  const raw = runRole(
    ROLE_ID,
    renderGapFillerPrompt({
      profile,
      gaps,
      items,
      chapterFilePath,
      targetLanguage,
      references,
      priorItems,
    }),
    runClaude ? { runClaude } : {},
  );
  const parsed = JSON.parse(extractJsonObjectText(raw));

  // `...item` first, so an `uncertain` the model set on a gap it read off a chart without a gloss
  // survives. That is the right flag for a shaky reading; `aiSuggested` is not.
  //
  // The one exception is a CARRIED form (src/cards/carriedForms.js): a form an earlier lesson taught
  // that this chapter never prints. That card really is not from the source, so it is stamped, and
  // the reviewer sees why on the card rather than having to guess.
  //
  // A carried gap with `expected` has had its form computed (the て-form and ない-form follow from
  // the dictionary form), and the computed form wins over whatever the model wrote. The card is
  // still the model's, English and note included; only a wrong target is replaced, and the
  // reviewNote says so.
  const carried = new Map(gaps.filter((g) => g.carriedForm).map((g) => [g.key ?? g.target, g]));
  const filled = (Array.isArray(parsed.items) ? parsed.items : []).map((item) => {
    const gap = carried.get(item.fillsGap);
    if (!gap) return { ...item, producedBy: ROLE_ID };
    const corrected = gap.expected && item.target !== gap.expected;
    const why =
      item.reviewNote ??
      `The book taught the ${gap.carriedForm} in an earlier lesson and never prints it for ` +
        `${gap.target}, so it was added here (owner rulings 2026-10-12 and 2026-10-30).`;
    return {
      ...item,
      ...(corrected ? { target: gap.expected } : {}),
      producedBy: ROLE_ID,
      aiSuggested: true,
      reviewNote: corrected
        ? `${why} The filler wrote ${item.target}; the target was set to the computed ` +
          `${gap.carriedForm}, ${gap.expected}.`
        : why,
    };
  });
  const declined = Array.isArray(parsed.declined) ? parsed.declined : [];

  return {
    items: filled,
    declined,
    unfilled: unfilledGaps(gaps, { items: filled, declined }),
    skipped: false,
  };
}
