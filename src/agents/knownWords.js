// The words the learner already knows, for the phase 1 roles that decide what a chapter teaches.
//
// The chapter reader sees one chapter and is told, rightly, to return a word the chapter uses and
// never glosses. It had no way to know the word was taught in an earlier lesson, so it carded it
// again: across Lessons 18 to 24 of Busy People Book 1, 296 of the 696 cards phase 1 produced were
// exact repeats of an earlier card. The reviews cut 282 of them by hand and kept 14, every one of
// which was the same spelling in a different meaning. With this list the reader returned 4 repeats
// instead of 35 on Book 2 Lesson 1 and 2 instead of 26 on Book 1 Lesson 20, and still returned the
// new meanings.
//
// The gap filler needs the same list. Its evidence is a second reader's enumeration of the chapter,
// so every known word the first reader now leaves out comes back to it as a gap to fill.
//
// NOT the coverage adversary. It reads the chapter independently, and what it is told is what it
// stops looking for.

import { isPredicateShaped } from "../cards/predicateShape.js";
import { parseUnitDir } from "../model/unitDir.js";
import { vocabularyForPrompt } from "./extrasVocabulary.js";

const FIRST_LESSON = "(nothing: no earlier lesson has been built)";

/**
 * Every distinct word card among the earlier units' items. Sentences are left out, because a
 * sentence does not make its words known, and so is any extras card in a language whose sentences
 * cannot be told from its words (`isPredicateShaped` returns null), the rule
 * `loadEarlierTaughtItems` follows.
 */
export function knownWords(priorItems, languageCode) {
  const seen = new Set();
  return vocabularyForPrompt(
    (priorItems ?? []).filter((item) => {
      const sentence = isPredicateShaped(item.target, languageCode);
      if (sentence === true) return false;
      if (sentence === null && parseUnitDir(item.__unit ?? "")?.extras) return false;
      const key = `${item.target}|${item.english}`;
      return !seen.has(key) && seen.add(key);
    }),
  );
}

/** The list as a prompt carries it: one entry per line, since it runs to thousands. */
export function renderKnownWords(priorItems, languageCode) {
  const words = knownWords(priorItems, languageCode);
  if (words.length === 0) return FIRST_LESSON;
  return ["```json", `[\n${words.map((w) => JSON.stringify(w)).join(",\n")}\n]`, "```"].join("\n");
}
