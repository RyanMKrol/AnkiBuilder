// The example-sentence miner: the chapter's own model sentences, and the few dialogue lines that
// earn a card.
//
// TWO SOURCES, TWO RULES, AND THE SECOND IS A DELIBERATE NARROWING OF A v1 BAN.
//
// Key Sentences and grammar examples are the chapter's curated core: the author chose them, numbered
// them, and the rest of the chapter refers back to them. There is no cap on those.
//
// The dialogue is different, and v1 banned it outright with good reasoning: a modeled conversation is
// written for listening and rehearsal, so walking it line by line yields reactions, backchannels and
// recap lines that nobody can study alone. That ban was correct about the failure and too wide about
// the remedy. Measured on a real chapter, its dialogues produced zero cards while holding the only
// utterance demonstrating the chapter's own grammar point, and the extras pass then re-added those
// lines by hand months later with reviewNotes saying exactly that.
//
// So the ban is narrowed rather than lifted, and the narrowing has teeth: a dialogue line must NAME
// the form it uniquely demonstrates, at most four come from any one dialogue, and reactions are still
// refused. `assertDialogueEarnsItsPlace` enforces the first two, because a rule that only lives in a
// prompt is a rule that holds until the day it does not.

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
import { sectionTitleKey, distinctTitles } from "../corpus/chapterOutline.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const EXAMPLE_SENTENCE_MINER_PROMPT_PATH = resolve(
  join(MODULE_DIR, "..", "..", "docs", "example-sentence-miner-prompt.md"),
);

export const ROLE_ID = "exampleSentenceMiner";

/** How many lines any one dialogue may contribute, however good the rest are. */
export const DIALOGUE_CAP = 4;

export const SOURCES = Object.freeze(["key-sentence", "grammar-example", "dialogue"]);

const NO_EARLIER = "(this is the book's first lesson — there is no earlier vocabulary)";

export function renderExampleSentenceMinerPrompt({
  chapterFilePath,
  sections,
  baseItems,
  earlierItems = [],
  targetLanguage,
  figures = [],
  profile = null,
}) {
  const earlier = vocabularyForPrompt(earlierItems);
  return renderPromptTemplate(EXAMPLE_SENTENCE_MINER_PROMPT_PATH, {
    BOOK_PROFILE: renderBookProfile(profile),
    TARGET_LANGUAGE: targetLanguage,
    CHAPTER_FILE_PATH: chapterFilePath,
    CATEGORY_LIST: CATEGORIES.map((c) => `- ${c}`).join("\n"),
    CARD_FACES: renderCardFacesBlock(),
    BASE_VOCABULARY: JSON.stringify(vocabularyForPrompt(baseItems), null, 2),
    EARLIER_VOCABULARY: earlier.length
      ? ["```json", JSON.stringify(earlier, null, 2), "```"].join("\n")
      : NO_EARLIER,
    SECTIONS_JSON: JSON.stringify(sections, null, 2),
    FIGURES: renderFiguresBlock(figures),
  });
}

/**
 * Enforces the narrowed dialogue rule.
 *
 * Two checks, and both exist because the ban they replace was doing real work. A dialogue line with
 * no `demonstrates` is a line taken because it seemed useful, which is the failure v1 banned the
 * whole source to avoid. More than four from one dialogue means the role is mining rather than
 * selecting, and at that point the chapter is telling it the dialogue is the wrong source.
 */
export function assertDialogueEarnsItsPlace(items) {
  const dialogue = (items ?? []).filter((item) => item.source === "dialogue");

  const unjustified = dialogue.filter((item) => !item.demonstrates?.trim());
  if (unjustified.length) {
    throw new Error(
      `${unjustified.length} dialogue line(s) name no form they uniquely demonstrate: ` +
        `${unjustified
          .slice(0, 3)
          .map((i) => i.target)
          .join(", ")}. A line taken because it seemed ` +
        `useful is what banning the whole dialogue was avoiding.`,
    );
  }

  // Counted per dialogue on `sectionTitleKey`, so one dialogue named with curly quotes on one line
  // and straight ones on the next is still one dialogue with one cap.
  const perSection = new Map();
  for (const item of dialogue) {
    const name = item.fromSection ?? "(unnamed dialogue)";
    const key = sectionTitleKey(name);
    perSection.set(key, [perSection.get(key)?.[0] ?? name, (perSection.get(key)?.[1] ?? 0) + 1]);
  }
  const over = [...perSection.values()].filter(([, n]) => n > DIALOGUE_CAP);
  if (over.length) {
    throw new Error(
      `dialogue cap of ${DIALOGUE_CAP} exceeded: ${over.map(([s, n]) => `${s} (${n})`).join(", ")}. ` +
        `Choosing between five means the dialogue is the wrong source for them.`,
    );
  }
  return items;
}

/**
 * Rejects a response that did not account for every section it was given.
 *
 * Titles are compared on `sectionTitleKey`, never as raw strings. A heading round-trips through the
 * model with small differences that are not about whether it was read: the parser leaves a space
 * where each furigana reading was, and the book's curly quotes come back straight. Busy People
 * Book 2 has headings like `“Going somewhere to do something” 「 ~ に 行 きます」`, which has both, and
 * an exact match refused the whole reply over it, along with the agent steps queued behind it. The
 * chapter reader and the reading agents already compare this way.
 *
 * A title the chapter prints several times is ONE section here: the miner is shown it once (see
 * `distinctTitles`) and one mention accounts for it. This role takes sentences from Key Sentences,
 * grammar examples and dialogues, and the headings a chapter repeats are boxes like "VOCABULARY"
 * that it reports `mined: 0` for, so asking for nine numbered copies of that answer would be noise.
 * Naming a title more than once is harmless and is not refused.
 */
export function assertSectionsAccountedFor(
  sections,
  { sections: reported = [], skipped = [] } = {},
) {
  const seen = new Set(
    [...reported.map((s) => s.section), ...skipped.map((s) => s.section)].map(sectionTitleKey),
  );
  const missing = distinctTitles(sections).filter((s) => !seen.has(sectionTitleKey(s)));
  if (missing.length) {
    throw new Error(
      `example-sentence miner did not account for section(s): ${missing.join(", ")}. ` +
        `A section nobody read and a section that held nothing look identical otherwise.`,
    );
  }
  return reported;
}

/** Mines one chapter's model sentences. Returns `{ items, sections, skipped, unteachable }`. */
export function mineExampleSentences({
  chapterFilePath,
  sections = [],
  baseItems = [],
  earlierItems = [],
  targetLanguage,
  // The base phase's transcriptions of the chapter's content-bearing pictures
  // (src/agents/figureTranscriptions.js), for a model sentence whose cue is a picture.
  figures = [],
  runClaude,
  profile = null,
} = {}) {
  if (!chapterFilePath || !existsSync(chapterFilePath)) {
    throw new Error(`example-sentence miner needs a chapter file that exists: ${chapterFilePath}`);
  }
  if (!sections.length) return { items: [], sections: [], skipped: [], unteachable: [] };

  // Each heading once, however often the chapter prints it: the prompt asks for every listed
  // section exactly once, and a list that repeats a title makes that unanswerable.
  const listed = distinctTitles(sections);
  const prompt = renderExampleSentenceMinerPrompt({
    profile,
    chapterFilePath,
    sections: listed,
    baseItems,
    earlierItems,
    targetLanguage,
    figures,
  });
  const parsed = JSON.parse(
    extractJsonObjectText(runRole(ROLE_ID, prompt, runClaude ? { runClaude } : {})),
  );
  assertSectionsAccountedFor(listed, parsed);

  const items = (Array.isArray(parsed.items) ? parsed.items : []).map((item) => ({
    ...item,
    producedBy: ROLE_ID,
  }));
  assertDialogueEarnsItsPlace(items);

  const taught = teachableVocabulary({ baseItems, earlierItems }, targetLanguage);
  return {
    items,
    sections: parsed.sections ?? [],
    skipped: parsed.skipped ?? [],
    unteachable: findUnteachable(items, taught, { languageCode: targetLanguage }),
  };
}
