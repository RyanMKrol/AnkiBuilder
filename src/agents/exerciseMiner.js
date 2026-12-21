// The exercise miner: a chapter's drills and worked examples, turned into complete sentences.
//
// The first phase-2 role. Phase 2 runs AFTER the base corpus review, so it is fed vocabulary a human
// has already approved, and its job is to show those words at work rather than to teach new ones.
//
// ITS ACCOUNTABILITY UNIT IS THE EXERCISE BLOCK, for the same reason each phase-1 role has one of
// its own: a block nobody reached and a block that held nothing produce the same empty output. One
// chapter's read once stopped at Exercise V of VIII, two blocks were never seen, and one held the
// only use of two words in the whole book. `assertBlocksAccountedFor` makes that unrepresentable.
//
// `skipped` is a first-class part of the answer, not an apology. A drill needing a word neither list
// teaches MUST be skipped, and saying which and why is how a reviewer tells "this chapter had less
// in it" apart from "this role quietly lowered its standards".

import { renderBookProfile } from "../corpus/bookProfile.js";
import { existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { renderPromptTemplate, extractJsonObjectText } from "../util/promptTemplate.js";
import { renderCardFacesBlock } from "../deck/cardFaces.js";
import { CATEGORIES } from "../model/categories.js";
import { teachableVocabulary, findUnteachable, vocabularyForPrompt } from "./extrasVocabulary.js";
import { runRole } from "./runRole.js";
import { renderFiguresBlock } from "./figureTranscriptions.js";
import { findExerciseHeadings, sectionTitleKey, distinctTitles } from "../corpus/chapterOutline.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const EXERCISE_MINER_PROMPT_PATH = resolve(
  join(MODULE_DIR, "..", "..", "docs", "exercise-miner-prompt.md"),
);

export const ROLE_ID = "exerciseMiner";

const NO_EARLIER = "(this is the book's first lesson — there is no earlier vocabulary)";

/** The prompt for one chapter's exercises. */
export function renderExerciseMinerPrompt({
  chapterFilePath,
  blocks,
  baseItems,
  earlierItems = [],
  targetLanguage,
  figures = [],
  profile = null,
}) {
  const earlier = vocabularyForPrompt(earlierItems);
  return renderPromptTemplate(EXERCISE_MINER_PROMPT_PATH, {
    BOOK_PROFILE: renderBookProfile(profile),
    TARGET_LANGUAGE: targetLanguage,
    CHAPTER_FILE_PATH: chapterFilePath,
    CATEGORY_LIST: CATEGORIES.map((c) => `- ${c}`).join("\n"),
    CARD_FACES: renderCardFacesBlock(),
    BASE_VOCABULARY: JSON.stringify(vocabularyForPrompt(baseItems), null, 2),
    EARLIER_VOCABULARY: earlier.length
      ? ["```json", JSON.stringify(earlier, null, 2), "```"].join("\n")
      : NO_EARLIER,
    // Each label once: a marker image used twice in a chapter must not list one block twice under a
    // rule that says every listed block appears exactly once.
    BLOCKS_JSON: JSON.stringify(distinctTitles(blocks.map(blockLabel)), null, 2),
    FIGURES: renderFiguresBlock(figures),
  });
}

/** The label a block is accounted for by, so the prompt and the check agree on one spelling. */
export function blockLabel(block) {
  return typeof block === "string" ? block : `${block.kind} ${block.numeral}`;
}

/**
 * Checks a response accounted for every exercise block it was given. Returns what it said about
 * blocks it was NOT given, which is a report rather than a rejection.
 *
 * A block may appear under `blocks` or under `skipped`: skipping for an untaught word is a correct
 * outcome and must not be indistinguishable from never reaching the block. THAT is worth refusing a
 * response over, because a block nobody reached leaves no trace otherwise.
 *
 * **An UNASKED-FOR block is not the same failure and must not be treated as one.** The miner is
 * given the chapter's numbered blocks; the chapter also has named sections, and naming one of those
 * is a model reading slightly outside its remit, not inventing coverage it does not have. Refusing
 * over it threw away this miner's entire output and the six agent steps queued behind it, on a
 * chapter whose only sin was having a TARGET DIALOGUE section next to its EXERCISES. The items it
 * found are kept, because union-for-existence is this phase's whole design and a surplus sentence
 * costs a reviewer one click while a lost one is invisible. The stray label is returned so the run
 * report can name it.
 */
export function assertBlocksAccountedFor(blocks, { blocks: reported = [], skipped = [] } = {}) {
  // Compared on `sectionTitleKey`, as section titles are everywhere else: a label that comes back
  // with different spacing, case or punctuation ("Exercises III", "EXERCISES  III") names the same
  // block, and refusing a whole reply over that discards every sentence it mined.
  const want = distinctTitles(blocks.map(blockLabel));
  const wanted = new Set(want.map(sectionTitleKey));
  const named = distinctTitles([...reported.map((b) => b.block), ...skipped.map((s) => s.block)]);
  const seen = new Set(named.map(sectionTitleKey));
  const missing = want.filter((label) => !seen.has(sectionTitleKey(label)));
  if (missing.length) {
    throw new Error(
      `exercise miner did not account for block(s): ${missing.join(", ")}. ` +
        `A block nobody reached and a block that held nothing look identical otherwise.`,
    );
  }
  return {
    reported,
    unaskedFor: named.filter((label) => !wanted.has(sectionTitleKey(label))),
  };
}

/**
 * Why the miner did not run on a chapter with no numbered blocks, as one sentence for the run report.
 *
 * Blocks come only from the markers the book's `book.json` names (`hints.numberedBlockMarkers`), so
 * "no blocks" has two very different causes and they must not read the same. A chapter with no
 * exercises is a normal outcome. A chapter whose exercises the markers do not describe is a loss:
 * on the eight Busy People Book 1 units built this way, 121 of 669 extras cards came from this miner
 * alone, and the fill-in-the-blank prompt leaves `e.g.` lines to it. So when the chapter's own
 * headings look like exercises, the reason opens with NOTE and says what to add.
 */
export function describeUnminedExercises(chapterHtml, markers = []) {
  const named = markers.length
    ? `none of the book config's ${markers.length} block marker(s) matched in this chapter`
    : `the book config names no block markers`;
  const headings = findExerciseHeadings(chapterHtml ?? "");
  if (!headings.length) {
    return `no numbered blocks (${named}), so the exercise miner made no model call`;
  }
  const titles = headings.map((h) => h.title);
  const shown = titles.length > 6 ? [...titles.slice(0, 6), "..."] : titles;
  return (
    `NOTE: this chapter appears to have ${headings.length} exercise section(s) ` +
    `(${shown.join(", ")}) and ${named}, so the exercise miner did NOT run and their drills were ` +
    `not mined. To mine them, add a numberedBlockMarkers entry to the book's book.json that ` +
    `describes how this book heads its exercises (filenamePrefix for a numbered image, ` +
    `headingText for printed text) and rebuild the extras unit`
  );
}

/**
 * Mines one chapter's exercises. Returns `{ items, blocks, skipped, unteachable }`.
 *
 * `unteachable` is a REPORT, never a filter. Substring containment over a space-free script cannot be
 * certain, so a silent drop would remove a good sentence for a bad reason and say nothing about it.
 */
export function mineExercises({
  chapterFilePath,
  blocks = [],
  baseItems = [],
  earlierItems = [],
  targetLanguage,
  // The base phase's transcriptions of the chapter's content-bearing pictures
  // (src/agents/figureTranscriptions.js), so a picture-cued drill is answerable.
  figures = [],
  runClaude,
  profile = null,
} = {}) {
  if (!chapterFilePath || !existsSync(chapterFilePath)) {
    throw new Error(`exercise miner needs a chapter file that exists: ${chapterFilePath}`);
  }
  // No blocks, no call: there is nothing to hold the model accountable for. `notRun` says so, because
  // an empty answer and no answer are the same four empty lists otherwise, and the extras phase
  // records this step as skipped rather than as a run that found nothing.
  if (!blocks.length) return { items: [], blocks: [], skipped: [], unteachable: [], notRun: true };

  const prompt = renderExerciseMinerPrompt({
    profile,
    chapterFilePath,
    blocks,
    baseItems,
    earlierItems,
    targetLanguage,
    figures,
  });
  const parsed = JSON.parse(
    extractJsonObjectText(runRole(ROLE_ID, prompt, runClaude ? { runClaude } : {})),
  );
  const { unaskedFor } = assertBlocksAccountedFor(blocks, parsed);

  const items = (Array.isArray(parsed.items) ? parsed.items : []).map((item) => ({
    ...item,
    producedBy: ROLE_ID,
  }));
  const taught = teachableVocabulary({ baseItems, earlierItems }, targetLanguage);

  return {
    items,
    blocks: parsed.blocks ?? [],
    skipped: parsed.skipped ?? [],
    // Blocks the miner named that it was never given. A report, so the run says so rather than the
    // phase dying over it; see assertBlocksAccountedFor.
    unaskedFor,
    unteachable: findUnteachable(items, taught, { languageCode: targetLanguage }),
  };
}
