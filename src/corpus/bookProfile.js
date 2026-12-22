// A book's profile: what its sections are called and what each one holds, how it writes its
// notation, and which script its cards use. Lives in the library's `book.json` as `profile`, drafted
// at onboarding and confirmed by the owner (docs/designs/book-series-and-book-profile-2026-12.md).
//
// WHY. The roles were written against Busy People Book 1, and two things followed from that. Prompts
// named that book's sections (Key Sentences, Target Dialogue), which another book does not print.
// And the code knew a section only when it was an HTML heading: 94% of Book 1's section titles are,
// and 68% of Book 2's, so a role could skip every Speaking Practice in Book 2 and the accounting
// that exists to notice a skipped section would pass. The profile fixes both: prompts speak in kinds
// ("every section that holds model sentences") with this book's own names filled in, and code finds
// a section by its printed name as well as by its tag.
//
// WHAT CODE MAY DO WITH IT. Like a hint (src/corpus/bookConfig.js), a profile never decides what
// becomes a card. Code uses it for two things only: to add printed section names to the list a role
// must account for, and to fill a prompt. A wrong name costs a role one "nothing here" line; a
// missing one leaves that section to the headings, which is where every book was before.

/** What a section can hold. A prompt refers to sections by these, never by one book's names. */
export const SECTION_KINDS = Object.freeze([
  "model-sentences", // the sentences the book presents as models: key sentences, grammar examples
  "dialogue", // a modeled conversation
  "drill", // an exercise or practice with items to answer
  "vocabulary", // word lists and glossaries
  "explanation", // grammar or usage notes in prose
  "listening", // a task built around audio the deck does not have
  "reading", // a reading passage
  "culture", // background notes
  "other",
]);

/**
 * The profile from a loaded library `book.json`, normalized, or null when the book has none.
 * Malformed entries are dropped rather than thrown on, and `problems` says which, so a typo in a
 * hand-edited file is visible without stopping a build that would have run without the profile.
 */
export function bookProfile(meta) {
  const raw = meta?.profile;
  if (!raw || typeof raw !== "object") return null;
  const problems = [];
  const sections = [];
  for (const entry of Array.isArray(raw.sections) ? raw.sections : []) {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!name) {
      problems.push(`a section with no name: ${JSON.stringify(entry)}`);
      continue;
    }
    const holds = SECTION_KINDS.includes(entry.holds) ? entry.holds : "other";
    if (holds !== entry.holds) {
      problems.push(
        `"${name}" holds "${entry.holds}", which is not one of ${SECTION_KINDS.join(", ")}`,
      );
    }
    sections.push({ name, holds, numbered: entry.numbered === true });
  }
  return {
    // `confirmed` is true only once the owner has checked the labels against real pages
    // (.claude/skills/onboard-epub/SKILL.md, step 5). A drafted label comes from a heading's NAME,
    // and a name can mislead: Busy People Book 2's "PHRASE POWER" was drafted as a word list and
    // its pages turned out to print numbered ready-made sentences. `openQuestions` keeps what the
    // drafter was unsure of, so whoever confirms the profile sees it. Neither reaches a prompt.
    confirmed: raw.confirmed === true,
    openQuestions: (Array.isArray(raw.openQuestions) ? raw.openQuestions : []).filter(
      (q) => typeof q === "string" && q.trim(),
    ),
    script: typeof raw.script === "string" && raw.script.trim() ? raw.script.trim() : null,
    sections,
    notation: (Array.isArray(raw.notation) ? raw.notation : []).filter(
      (n) => typeof n === "string" && n.trim(),
    ),
    problems,
  };
}

/** This book's names for the sections that hold `kind`, in the order the profile lists them. */
export function sectionNames(profile, kind) {
  return (profile?.sections ?? []).filter((s) => s.holds === kind).map((s) => s.name);
}

const NO_PROFILE =
  "This book has no profile yet, so its section names and notation are not known in advance. " +
  "Read the chapter's own headings and printed section titles, and judge each section by what it holds.";

const KIND_WORDS = {
  "model-sentences": "model sentences",
  dialogue: "dialogue",
  drill: "drills and exercises",
  vocabulary: "vocabulary lists",
  explanation: "grammar or usage explanation",
  listening: "listening tasks (audio the deck does not have)",
  reading: "reading passages",
  culture: "background notes",
  other: "other material",
};

/**
 * The profile as a prompt block. Groups this book's section names under the kind of content they
 * hold, which is the vocabulary every prompt uses, so "the sections that hold model sentences" in a
 * prompt can be looked up here.
 */
export function renderBookProfile(profile) {
  if (!profile || (!profile.sections.length && !profile.notation.length && !profile.script)) {
    return NO_PROFILE;
  }
  const lines = [];
  if (profile.sections.length) {
    lines.push("This book's sections, by what they hold:");
    for (const kind of SECTION_KINDS) {
      const names = profile.sections.filter((s) => s.holds === kind);
      if (!names.length) continue;
      const shown = names.map((s) => `"${s.name}"${s.numbered ? " (numbered)" : ""}`).join(", ");
      lines.push(`- ${KIND_WORDS[kind]}: ${shown}`);
    }
    lines.push(
      "A section the book prints under another name is judged by what it holds, not by its name.",
    );
  }
  if (profile.notation.length) {
    lines.push("", "This book's notation:");
    for (const n of profile.notation) lines.push(`- ${n}`);
  }
  if (profile.script) lines.push("", `Script: ${profile.script}`);
  return lines.join("\n");
}

const GAP = "(?:\\s|&#160;|&nbsp;)+";
const escape = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where the chapter prints one of the profile's section names as a whole text node, as
 * `{ title, at }`. The name may be followed by a number ("SPEAKING PRACTICE 2", "EXERCISE IV"),
 * and matches as printed, case included, so a sentence mentioning "exercise 3" is not a section.
 * The same reasoning as the `headingText` marker in chapterOutline.js, which this generalises.
 */
export function findProfileSections(html, profile) {
  const source = String(html);
  const found = [];
  for (const { name } of profile?.sections ?? []) {
    const words = name.split(/\s+/).map(escape).join(GAP);
    const pattern = new RegExp(`>\\s*(${words}(?:${GAP}(?:\\d+|[IVXLCDM]+))?)\\s*<`, "g");
    for (const m of source.matchAll(pattern)) {
      found.push({ title: m[1].replace(/(?:\s|&#160;|&nbsp;)+/g, " ").trim(), at: m.index });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/**
 * The profile's section names that never appear in any of the given chapters. Run when a profile is
 * written: a name that matches nothing is a typo or a guess, and finding it then costs nothing.
 */
export function unmatchedSectionNames(profile, chapterHtmls) {
  return (profile?.sections ?? [])
    .map((s) => s.name)
    .filter(
      (name) =>
        !chapterHtmls.some((html) => findProfileSections(html, { sections: [{ name }] }).length),
    );
}

/**
 * One line to print before a build when the profile is not confirmed, or null when it is (or the
 * book has none). Printed, never fatal: a book mid-build keeps building, but nobody starts a book
 * believing a drafted profile was checked.
 */
export function unconfirmedProfileWarning(profile) {
  if (!profile || profile.confirmed) return null;
  const open = profile.openQuestions.length
    ? ` Open questions: ${profile.openQuestions.join(" ")}`
    : "";
  return (
    "! This book's profile is a draft the owner has not confirmed against the book's pages " +
    `(run node scripts/book-profile.mjs <hash>, onboard-epub step 5).${open}`
  );
}
