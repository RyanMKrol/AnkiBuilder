#!/usr/bin/env node
// Builds one chapter of a book's READING collection into a reviewable unit
// (docs/designs/reading-decks/06-reading-extraction.md; the operator procedure is
// .claude/skills/build-reading-deck/SKILL.md).
//
//   node scripts/build-reading.mjs --output-root output {--epub <book.epub> | --book <slug>} --list-lessons
//   node scripts/build-reading.mjs --output-root output {--epub <book.epub> | --book <slug>}
//                                  --lesson <selector> --lang <code> [--dry | --remerge]
//                                  [--deck-name "<short name>"]
//   node scripts/build-reading.mjs --output-root output {--epub <book.epub> | --book <slug>}
//                                  --book-pass --lang <code> [--dry]
//
// It registers the book's reading collection on first use (`<slug>-reading`, a book plus a deck kind:
// DECISIONS.md), extracts the lesson's chapter to the free cache, and runs the reading phase: three
// readers, a deterministic merge that enforces the card rules, the snapshot, and a coverage adversary
// whose gaps are computed in code. The unit's cards.json is written whole; the next step is the
// content gate in the dashboard.
//
// `--dry` prints the steps, the paths and which paid steps would be reused from an earlier run, and
// spends nothing. `--remerge` re-runs the merge of a built but UNREVIEWED chapter from its saved
// agent output, for free: what to do after a rule in the merge changes. It refuses a reviewed one.
// `--deck-name` sets the Anki deck the collection is filed under (a converted book's own title is
// long); it can be given on any run until the collection is first delivered. A usage-limit stop
// loses only the step that was running: re-run the same command and every finished agent step is
// reused from disk.
//
// `--book-pass` builds every chapter in book order and then the kana unit, for a language whose
// reading scheme has a kana deck (Japanese): chapters card kanji only, and the kana words of the
// whole book are chosen once (src/reading/kanaDeck.js). A chapter already built is reused; one merged
// before the kana deck existed and not reviewed by a person is re-merged for free. With `--dry` it
// prints what would be read and, once every chapter is read, the kana deck it would choose.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import {
  hashEpubFile,
  registerEpub,
  loadBookHints,
  chapterCachePath,
  chapterRangeCachePath,
  loadPriorChapterItems,
  resolveLabelDecoding,
  loadBookMeta,
  bookSlugForKind,
} from "../src/corpus/epubLibrary.js";
import {
  resolveBookSlug,
  materializeBookInOutput,
  resolveBookEpubPath,
  resolveChapterRunDir,
  setCollectionDeckName,
} from "../src/cli/outputPaths.js";
import { withClaim } from "../src/cli/runClaim.js";
import {
  extractChapterToFile,
  extractChapterRangeToFile,
  getBookTitle,
} from "../src/corpus/epubArchive.js";
import { listLessons, resolveLesson } from "../src/corpus/epubLessons.js";
import { READING } from "../src/model/deckKind.js";
import {
  READING_PHASE_STEPS,
  runReadingPhase,
  earlierReadingTargets,
  laterBuiltChapters,
  READING_MERGE_VERSION,
  readingCardId,
} from "../src/reading/readingPhase.js";
import { readingScheme } from "../src/reading/readingSchemes.js";
import { laterVocabulary } from "../src/reading/laterVocabulary.js";
import { buildKanaUnit, collectKanaPool, KANA_CHAPTER_NUMBER } from "../src/reading/kanaDeck.js";
import { selectSoundDeck } from "../src/reading/soundDeck.js";
import {
  applyStudyOrder,
  editedSinceMerge,
  rewriteUnitInPlace,
} from "../src/reading/studyOrder.js";
import {
  characterReadingsIn,
  withCharacterReadings,
  completeCharacterCards,
} from "../src/reading/characterReadings.js";
import {
  CHARACTERS_FILE,
  fillCharacterGaps,
  applyBookCharacters,
  dropCharactersCardedEarlier,
  bookWordReadings,
  reReviewCharacters,
} from "../src/reading/characterGaps.js";
import { writeCharacters, reviewCharacters } from "../src/reading/readingAgents.js";
import { logDirFor, withRunLogDir } from "../src/agents/runLog.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";

const argv = process.argv.slice(2);
// An unknown flag stops the run here, before the book is opened or anything is spent.
checkScriptArgs(argv, {
  script: import.meta.url,
  flags: ["--dry", "--remerge", "--book-pass", "--list-lessons"],
  valueFlags: ["--output-root", "--epub", "--book", "--lesson", "--lang", "--deck-name"],
});
const flag = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? null : argv[at + 1];
};
const has = (name) => argv.includes(`--${name}`);

const outputRootArg = flag("output-root");
const epubArg = flag("epub");
const bookArg = flag("book");
const lessonArg = flag("lesson");
const lang = flag("lang");
const dry = has("dry");
const remerge = has("remerge");
const deckNameArg = flag("deck-name");
const bookPass = has("book-pass");

function usage(message) {
  if (message) console.error(message);
  console.error(
    "usage: build-reading.mjs --output-root <dir> {--epub <book.epub> | --book <slug>} " +
      "(--list-lessons | --lesson <selector> --lang <code> [--dry | --remerge] | " +
      "--book-pass --lang <code> [--dry])",
  );
  process.exit(1);
}

if (!outputRootArg) usage("--output-root is required");
if (!epubArg === !bookArg) usage("give exactly one of --epub or --book");
const outputRoot = resolve(outputRootArg);
const epubPath = epubArg ? resolve(epubArg) : resolveBookEpubPath(outputRoot, bookArg);
if (!existsSync(epubPath)) usage(`no book at ${epubPath}`);

const labelDecoding = resolveLabelDecoding(epubPath);

if (has("list-lessons")) {
  for (const lesson of listLessons(epubPath, { labelDecoding })) {
    console.log(`[${lesson.number}] ${lesson.label}`);
  }
  process.exit(0);
}
if (!lang || (!lessonArg && !bookPass)) {
  usage("--lang, and --lesson or --book-pass, are required to build");
}

// Hashed, not registered: a dry run writes nothing, not even to the library.
const epubHash = hashEpubFile(epubPath);
const scheme = readingScheme(lang);
const hints = () => loadBookHints(epubHash);

console.log(`book:     ${getBookTitle(epubPath) ?? epubPath}`);
console.log(
  `language: ${lang}${scheme ? ` (reading plugin: ${scheme.language})` : " (no reading plugin: word cards only)"}`,
);

const cachePathFor = (lesson) =>
  lesson.lastChapterNumber > lesson.firstChapterNumber
    ? chapterRangeCachePath(epubHash, lesson.firstChapterNumber, lesson.lastChapterNumber)
    : chapterCachePath(epubHash, lesson.firstChapterNumber);

/** The reading collection: its own folder, marker, corpora, parent deck and note type. */
function registerCollection() {
  registerEpub(epubPath);
  const slug = resolveBookSlug(outputRoot, epubPath, epubHash, { deckKind: READING });
  materializeBookInOutput(outputRoot, slug, epubPath, epubHash, lang, { deckKind: READING });
  const collectionDir = join(outputRoot, "epubs", slug);
  console.log(`collection: ${collectionDir}`);
  if (deckNameArg) {
    const { changed, deckName } = setCollectionDeckName(collectionDir, deckNameArg);
    console.log(`deck name:  ${deckName}${changed ? " (set)" : ""}`);
  }
  return { slug, collectionDir };
}

const readJsonOrNull = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
};

/**
 * The book's chapters after `lesson`, in book order, as `laterVocabulary` takes them: each one's
 * cached chapter file (extracted if missing, which is free) and its unit folder in this collection
 * when it is built. A word this chapter only uses and one of these lists introduces is carded there
 * (card rules 1).
 */
function laterChaptersOf(lesson, collectionDir) {
  const unitByNumber = new Map();
  if (existsSync(collectionDir)) {
    for (const name of readdirSync(collectionDir)) {
      if (!/^chapter-\d+$/.test(name)) continue;
      const meta = readJsonOrNull(join(collectionDir, name, "corpus.json"))?.meta;
      if (typeof meta?.chapterNumber === "number") {
        unitByNumber.set(meta.chapterNumber, join(collectionDir, name));
      }
    }
  }
  return listLessons(epubPath, { labelDecoding })
    .filter((later) => later.firstChapterNumber > lesson.lastChapterNumber)
    .map((later) => {
      const chapterFilePath = cachePathFor(later);
      if (!existsSync(chapterFilePath)) {
        if (later.lastChapterNumber > later.firstChapterNumber) {
          extractChapterRangeToFile(
            epubPath,
            later.firstChapterNumber,
            later.lastChapterNumber,
            chapterFilePath,
          );
        } else extractChapterToFile(epubPath, later.firstChapterNumber, chapterFilePath);
      }
      return {
        label: later.label,
        chapterFilePath,
        unitDir: unitByNumber.get(later.firstChapterNumber) ?? null,
      };
    });
}

/** Deletes what the merge and the adversary diff wrote, keeping the agents' own output. */
function clearMerge(unitDir) {
  for (const file of ["cards.json", "corpus.json", "reading-report.json", "as-generated.json"]) {
    rmSync(join(unitDir, file), { force: true });
  }
  rmSync(join(unitDir, "candidates", "coverage.json"), { force: true });
}

/**
 * Builds one chapter. Returns an exit code: 0 built or already built, 2 refused or did not verify.
 * `remerge` re-runs the merge from saved agent output; a unit a person reviewed is refused.
 */
async function buildChapter(
  lesson,
  { slug, collectionDir, unitDir: knownDir = null, remerge: redo = false, quiet = false },
) {
  const first = lesson.firstChapterNumber;
  const last = lesson.lastChapterNumber;
  const chapterFilePath = cachePathFor(lesson);
  console.log(`\nlesson:   ${lesson.label} (spine ${first}${last > first ? `-${last}` : ""})`);
  if (!existsSync(chapterFilePath)) {
    if (last > first) extractChapterRangeToFile(epubPath, first, last, chapterFilePath);
    else extractChapterToFile(epubPath, first, chapterFilePath);
  }
  // Resolved ONCE per chapter: resolving reserves a new folder with a claim in this process's name,
  // so a second resolve in the same run finds a live claim and refuses. The book pass resolves it
  // first to see whether the chapter needs re-merging, and passes it in.
  const unitDir = knownDir ?? resolveChapterRunDir(outputRoot, slug, epubHash, first);
  if (redo && existsSync(join(unitDir, "cards.json"))) {
    const cards = JSON.parse(readFileSync(join(unitDir, "cards.json"), "utf-8"));
    // A unit with no cards was marked reviewed by the phase itself (a chapter with no kanji): there
    // is no human review to lose, so it re-merges like an unreviewed one.
    if (cards.meta?.reviewed === true && (cards.items ?? []).length > 0) {
      console.error(
        `${unitDir} is reviewed. Re-merging it would discard the review; withdraw the review in the ` +
          `dashboard first if the merge really has to change.`,
      );
      return 2;
    }
    clearMerge(unitDir);
    console.log(`re-merging ${unitDir} from its saved agent output`);
  }
  if (existsSync(join(unitDir, "cards.json"))) {
    console.log(
      `${join(unitDir, "cards.json")} already exists: this chapter is built. Review it in the ` +
        `dashboard; --remerge to re-run the merge after a rule change (free); or delete the unit ` +
        `folder to build it again from scratch.`,
    );
    return 0;
  }
  console.log(`unit:       ${unitDir}\n`);

  const earlier = earlierReadingTargets(
    collectionDir,
    first,
    loadPriorChapterItems(epubHash, first, { deckKind: READING }),
  );
  const result = await withClaim(
    unitDir,
    { stage: "reading" },
    () =>
      runReadingPhase({
        unitDir,
        chapterFilePath,
        targetLanguage: lang,
        unit: {
          epubHash,
          chapterNumber: first,
          chapterLabel: lesson.label,
          ...(last > first ? { lastChapterNumber: last } : {}),
        },
        hints: hints(),
        earlier,
        laterTaught: laterVocabulary(laterChaptersOf(lesson, collectionDir), {
          targetLanguage: lang,
          vocabularyTableClass: hints().vocabularyTableClass ?? null,
        }),
        log: (line) => console.log(line),
      }),
    // A failed run keeps its claim so the retry reclaims this folder rather than allocating another.
    { clearOnFailure: false },
  );

  const kanaWords = (result.dropped ?? []).filter((d) => /kana deck/.test(d.reason)).length;
  console.log(
    `\n${result.items.length} card(s) written to ${join(unitDir, "cards.json")}` +
      (kanaWords ? `; ${kanaWords} kana word(s) set aside for the kana deck` : ""),
  );
  const ruled = result.dropped.filter((d) => !/kana deck/.test(d.reason));
  if (ruled.length && !quiet) {
    console.log(`${ruled.length} item(s) left out by the rules (see reading-report.json):`);
    for (const d of ruled.slice(0, 15)) console.log(`  - ${d.target}: ${d.reason}`);
  }
  if (result.readingConflicts.length) {
    console.log(
      `${result.readingConflicts.length} word(s) with more than one reading in the book:`,
    );
    for (const c of result.readingConflicts) {
      console.log(`  - ${c.target}: ${c.readings.join(", ")}`);
    }
  }
  console.log(
    `coverage: the adversary listed ${result.gaps.counts.enumerated}, the unit has ` +
      `${result.gaps.counts.unit}, ${result.gaps.counts.gaps} gap(s)` +
      (result.gaps.gaps.length
        ? `:\n${result.gaps.gaps.map((g) => `  - ${g.target}${g.english ? ` (${g.english})` : ""}`).join("\n")}`
        : ""),
  );
  // Built out of book order: the later chapters were merged without this one, so a written form both
  // teach is now carded twice. Re-merging them is free and fixes it; preflight would catch it anyway.
  const later = laterBuiltChapters(collectionDir, first);
  if (later.length && !bookPass) {
    console.log(
      `\nBUILT OUT OF ORDER: ${later.length} later chapter(s) were built before this one and do not ` +
        `know what it cards. Re-merge each (free), in book order:`,
    );
    for (const unit of later) {
      console.log(
        unit.reviewed
          ? `  - ${unit.label}: reviewed, so it is not re-merged automatically; preflight will name any repeat`
          : `  - ${unit.label}: node scripts/build-reading.mjs --output-root ${outputRootArg} ` +
              `--epub <book> --lesson "${unit.label}" --lang ${lang} --remerge`,
      );
    }
  }
  if (!result.verdict.ok) {
    console.error(`\nthe run did not verify:\n  ${result.verdict.problems.join("\n  ")}`);
    return 2;
  }
  return 0;
}

/** Prints what a kana deck choice holds: counts, and the sounds under the minimum. */
function describeKanaChoice({
  selected,
  perScript,
  budgets,
  minPerUnit,
  coverage,
  short,
  unselected,
}) {
  console.log(
    `kana deck: ${selected} word(s): ` +
      Object.keys(budgets)
        .map((name) => `${perScript[name]} ${name} (budget ${budgets[name]})`)
        .join(", ") +
      `; ${unselected.length} left out`,
  );
  const under = Object.entries(coverage).filter(([u, n]) => n < minPerUnit && !short.includes(u));
  if (under.length) {
    console.log(`  sounds under ${minPerUnit}: ${under.map(([u, n]) => `${u}×${n}`).join(" ")}`);
  }
  if (short.length) {
    console.log(
      `  sounds the whole book has fewer than ${minPerUnit} words for: ${short.join(" ")}`,
    );
  }
}

if (bookPass) {
  if (!scheme?.kanaDeck) usage(`--book-pass needs a language whose reading scheme has a kana deck`);
  const lessons = listLessons(epubPath, { labelDecoding });

  if (dry) {
    // The slug the library already recorded for this book's reading collection, if any: a dry run
    // registers nothing, so it only looks.
    const slug = bookSlugForKind(loadBookMeta(epubHash), READING) ?? null;
    const collectionDir = slug ? join(outputRoot, "epubs", slug) : null;
    const byNumber = new Map();
    if (collectionDir && existsSync(collectionDir)) {
      for (const name of readdirSync(collectionDir)) {
        const meta = readJsonOrNull(join(collectionDir, name, "corpus.json"))?.meta;
        if (meta?.epubHash === epubHash)
          byNumber.set(meta.chapterNumber, join(collectionDir, name));
      }
    }
    const agentSteps = READING_PHASE_STEPS.filter((st) => st.kind === "agent");
    let calls = 0;
    console.log(`\n${lessons.length} chapter(s):`);
    for (const lesson of lessons) {
      const dir = byNumber.get(lesson.firstChapterNumber);
      const todo = agentSteps.filter((st) => !dir || !existsSync(join(dir, st.artifact))).length;
      const merged =
        dir &&
        readJsonOrNull(join(dir, "reading-report.json"))?.mergeVersion === READING_MERGE_VERSION;
      const cards = dir && readJsonOrNull(join(dir, "cards.json"));
      const reviewed = cards?.meta?.reviewed === true && (cards.items ?? []).length > 0;
      const state = merged
        ? ", merged"
        : reviewed
          ? ", REVIEWED under older merge rules, so it is not re-merged: withdraw its review to re-merge it"
          : dir && !todo
            ? ", to re-merge (free)"
            : "";
      calls += todo;
      console.log(`  ${lesson.label}: ${todo ? `${todo} paid call(s)` : "read"}${state}`);
    }
    console.log(`\nabout ${calls} paid call(s) to read the rest of the book, then the kana deck.`);
    if (collectionDir) {
      const { pool, missing } = collectKanaPool(collectionDir);
      if (pool.length) {
        const { budgets, minPerUnit, units, script } = scheme.kanaDeck;
        const choice = selectSoundDeck(pool, { budgets, minPerUnit, units, script });
        const perScript = Object.fromEntries(Object.keys(budgets).map((name) => [name, 0]));
        for (const e of choice.selected) perScript[script(e.target)]++;
        console.log(
          `\nfrom the ${pool.length} kana word(s) merged so far` +
            (missing.length ? ` (${missing.length} chapter(s) not yet merged)` : "") +
            ":",
        );
        describeKanaChoice({
          ...choice,
          selected: choice.selected.length,
          perScript,
          budgets,
          minPerUnit,
        });
      }
    }
    process.exit(0);
  }

  const { slug, collectionDir } = registerCollection();
  const failed = [];
  // Whether a chapter before this one was merged IN THIS RUN. Only that makes a later chapter's
  // merge out of date for ordering (it cards a word once, in the first chapter that teaches it). It
  // used to be read from file times, and reordering one chapter in place (study order) then made every
  // later chapter look out of date: on 2026-09-27 that re-merged Chapters 06-26 and discarded an edit.
  let earlierChanged = false;
  const isCharacter = (item) => Boolean(scheme.isCharacterTarget?.(item.target));
  // Characters carded by the chapters so far, and which chapter generated each generated one
  // (src/reading/characterGaps.js).
  const earlierCharacters = new Set();
  // And which chapter cards each one: a kanji a later chapter teaches as a word rewrites that card.
  const characterCardIn = new Map();
  const generatedIn = new Map();
  const characterAgents = (unitDir) => ({
    writeCharacters: (entries) =>
      withRunLogDir(logDirFor(unitDir), () => writeCharacters({ entries, targetLanguage: lang })),
    reviewCharacters: (entries) => {
      const { corrections, unreviewed } = withRunLogDir(logDirFor(unitDir), () =>
        reviewCharacters({ entries, targetLanguage: lang }),
      );
      if (unreviewed.length)
        console.log(`  not reviewed (no verdict given): ${unreviewed.join(" ")}`);
      return corrections;
    },
  });
  // A chapter's characters, after its merge: a character it teaches that an earlier chapter already
  // carded loses this chapter's repeat card, and the book's meaning and readings go to the earlier
  // card if it was generated; then every character its words use with no card yet gets one.
  async function completeCharacters(lesson, unitDir) {
    if (!scheme.characterSource) return;
    const chapterPath = cachePathFor(lesson);
    const taught = existsSync(chapterPath)
      ? characterReadingsIn(readFileSync(chapterPath, "utf-8"), scheme)
      : new Map();
    // A word this chapter teaches is not lost to an earlier character card: that card becomes the
    // word, in place (owner ruling, 2026-10-18). Every drop is logged in reading-report.json.
    const dropped = dropCharactersCardedEarlier(unitDir, earlierCharacters, {
      scheme,
      cardedIn: characterCardIn,
      chapterLabel: lesson.label,
      bookReadings: bookWordReadings(dirname(unitDir), scheme),
    });
    const corrected = [];
    for (const [character, entry] of taught) {
      const earlierDir = generatedIn.get(character);
      if (!earlierDir) continue;
      const book = { meaning: entry.meaning, readings: entry, chapterLabel: lesson.label };
      corrected.push(...applyBookCharacters(earlierDir, new Map([[character, book]]), { scheme }));
      generatedIn.delete(character);
    }
    // Cards generated before the review prompt last changed are checked again (one call).
    const again = await reReviewCharacters(unitDir, { scheme, agents: characterAgents(unitDir) });
    if (again.reviewed) {
      console.log(
        `  characters: ${again.reviewed} generated card(s) re-reviewed, ${again.corrected} corrected`,
      );
    }
    const result = await fillCharacterGaps(unitDir, {
      scheme,
      earlier: earlierCharacters,
      cardId: readingCardId,
      agents: characterAgents(unitDir),
      log: (line) => console.log(`  ${line}`),
    });
    const now = readJsonOrNull(join(unitDir, "cards.json"));
    for (const item of now?.items ?? []) {
      if (!item.excluded && isCharacter(item)) {
        earlierCharacters.add(item.target);
        if (!characterCardIn.has(item.target)) characterCardIn.set(item.target, unitDir);
      }
    }
    for (const entry of readJsonOrNull(join(unitDir, CHARACTERS_FILE))?.generated ?? []) {
      if (!entry.replacedByBook && !entry.taughtAsWord) generatedIn.set(entry.target, unitDir);
    }
    // Last, every character card's readings completed to the language's reference list (the book's
    // first), and a character with exactly one reading voiced (src/reading/characterReadings.js).
    const record = readJsonOrNull(join(unitDir, CHARACTERS_FILE));
    const base = new Map(
      (record?.generated ?? []).filter((g) => !g.replacedByBook).map((g) => [g.target, g.readings]),
    );
    for (const [character, entry] of bookCharacters) base.set(character, entry);
    let completed = 0;
    let nextRecord = null;
    rewriteUnitInPlace(unitDir, (unitCards) => {
      const result = completeCharacterCards(unitCards.items ?? [], { scheme, base, record });
      completed = result.changed;
      nextRecord = result.record;
      return result.changed ? { ...unitCards, items: result.items } : null;
    });
    if (nextRecord && JSON.stringify(nextRecord) !== JSON.stringify(record)) {
      writeFileSync(join(unitDir, CHARACTERS_FILE), `${JSON.stringify(nextRecord, null, 2)}\n`);
    }
    const said = [
      completed && `${completed} character card(s) completed to the reference readings`,
      dropped.removed.length &&
        `${dropped.removed.length} repeat single-kanji card(s) dropped (carded earlier; see reading-report.json)`,
      ...dropped.rewritten.map((r) =>
        r.fate === "word"
          ? `${r.target} is taught here as a word: the earlier card is now the word (${r.unitDir})`
          : `${r.target} is taught here as a word the book reads two ways: the earlier card stays silent with both senses (${r.unitDir})`,
      ),
      corrected.length && `the book's data given to ${corrected.length} earlier generated card(s)`,
      result.added &&
        `${result.added} character card(s) generated (${result.fromModel} by the model, ${result.corrected} corrected by review)`,
      result.skipped && result.skipped,
      result.reopened && "its review is withdrawn: the new cards need one",
    ].filter(Boolean);
    if (said.length) console.log(`  characters: ${said.join("; ")}`);
  }
  // Every character's readings the language plugin finds in the book, so a character card gets them
  // whichever chapter lists them (src/reading/characterReadings.js).
  const bookCharacters = new Map();
  for (const lesson of lessons) {
    const path = cachePathFor(lesson);
    if (!existsSync(path)) continue;
    for (const [character, readings] of characterReadingsIn(readFileSync(path, "utf-8"), scheme)) {
      if (!bookCharacters.has(character)) bookCharacters.set(character, readings);
    }
  }
  for (const lesson of lessons) {
    const unitDir = resolveChapterRunDir(outputRoot, slug, epubHash, lesson.firstChapterNumber);
    const report = readJsonOrNull(join(unitDir, "reading-report.json"));
    const cards = readJsonOrNull(join(unitDir, "cards.json"));
    // Re-merged (free: no reader is called) when it was merged under older merge rules, or after an
    // earlier chapter changed in this run: a retried Lesson 4 once left 69 words carded twice in the
    // chapters after it. NEVER when a person has reviewed or edited it: a re-merge rebuilds cards.json
    // from the saved readings, and would discard their work. Those are named instead.
    const stale =
      Boolean(cards) && (report?.mergeVersion !== READING_MERGE_VERSION || earlierChanged);
    const humanReviewed = cards?.meta?.reviewed === true && (cards.items ?? []).length > 0;
    const edited = Boolean(cards) && editedSinceMerge(unitDir);
    // Every unit is studied in a fixed shuffle (src/reading/studyOrder.js). A chapter built before
    // that rule is reordered in place, keeping any review edits; a done one is left as delivered.
    if (applyStudyOrder(unitDir, { isCharacter })) {
      console.log(`\n${lesson.label}: put into study order (shuffled, characters first)`);
    }
    let filled = 0;
    rewriteUnitInPlace(unitDir, (unitCards) => {
      const result = withCharacterReadings(unitCards.items ?? [], bookCharacters, scheme);
      filled = result.filled;
      return filled ? { ...unitCards, items: result.items } : null;
    });
    if (filled) console.log(`\n${lesson.label}: readings added to ${filled} character card(s)`);
    if (stale && (humanReviewed || edited)) {
      console.log(
        `\n${lesson.label}: out of date (older merge rules, or an earlier chapter changed), but ` +
          `${humanReviewed ? "reviewed" : "edited since its merge"}, so it is NOT re-merged: that ` +
          `would discard the ${humanReviewed ? "review" : "edits"}. Preflight names any repeat; ` +
          `re-merge it by hand (--lesson ... --remerge) only if losing that is intended.`,
      );
      // Its characters still count as carded for the chapters after it, and an edited chapter's
      // gaps are filled in place like any other's (only a re-merge would lose the edits).
      await completeCharacters(lesson, unitDir);
      continue;
    }
    // One chapter's failure does not stop the pass: the others are still worth reading, and a re-run
    // retries only what is missing. A usage limit does stop it, since every chapter after it would
    // fail the same way.
    try {
      const code = await buildChapter(lesson, {
        slug,
        collectionDir,
        unitDir,
        remerge: stale,
        quiet: true,
      });
      if (code !== 0) failed.push(`${lesson.label}: did not verify`);
      if (!cards || stale) earlierChanged = true;
      await completeCharacters(lesson, unitDir);
    } catch (error) {
      if (error.quotaExhausted) {
        console.error(`\n${error.message}`);
        process.exit(1);
      }
      console.error(`\n${lesson.label} FAILED: ${error.message}`);
      failed.push(`${lesson.label}: ${error.message.split("\n")[0]}`);
    }
  }
  // The kana deck is chosen from EVERY chapter's words. A chapter that failed has no merged pool,
  // and choosing without it would silently leave its words out, so the choice waits for a re-run.
  if (failed.length) {
    console.error(
      `\n${failed.length} chapter(s) failed, so the pass stopped before the kana deck. Re-run the ` +
        `same command: finished steps are reused.\n  - ${failed.join("\n  - ")}`,
    );
    process.exit(2);
  }

  const kanaDir = resolveChapterRunDir(outputRoot, slug, epubHash, KANA_CHAPTER_NUMBER);
  console.log(`\nkana unit: ${kanaDir}`);
  const kanaCards = readJsonOrNull(join(kanaDir, "cards.json"));
  if (kanaCards?.meta?.reviewed === true) {
    console.log("the kana deck is reviewed; it is not chosen again");
    process.exit(0);
  }
  const report = await withClaim(
    kanaDir,
    { stage: "reading" },
    () =>
      buildKanaUnit({
        unitDir: kanaDir,
        collectionDir,
        targetLanguage: lang,
        epubHash,
        log: (line) => console.log(line),
      }),
    { clearOnFailure: false },
  );
  describeKanaChoice(report);
  if (report.romajiFailed) {
    console.log(`the romaji correction failed (${report.romajiFailed}); re-run to retry it`);
  }
  console.log(
    "\nNext: review the kana deck in the dashboard, then each chapter with kanji, one at a time.",
  );
  process.exit(0);
}

const lesson = resolveLesson(epubPath, lessonArg, { labelDecoding });
if (dry) {
  const chapterFilePath = cachePathFor(lesson);
  console.log(`lesson:   ${lesson.label} (spine ${lesson.firstChapterNumber})`);
  console.log(
    `\nchapter cache: ${chapterFilePath}${existsSync(chapterFilePath) ? "" : " (not yet extracted; free)"}`,
  );
  console.log("\nsteps:");
  for (const [i, step] of READING_PHASE_STEPS.entries()) {
    const paid = step.kind === "agent" ? `  PAID (${step.role ?? step.id})` : "";
    console.log(
      `  ${i + 1}. ${step.id.padEnd(20)} ${step.kind.padEnd(13)} ${step.artifact}${paid}`,
    );
  }
  console.log(
    "\nThe reading collection is registered on the real run, not here. Paid steps whose artifact\n" +
      "already exists in the unit are reused, not re-run.",
  );
  process.exit(0);
}

const { slug, collectionDir } = registerCollection();
const code = await buildChapter(lesson, { slug, collectionDir, remerge });
if (code === 0) {
  console.log(
    "\nNext: review the chapter in the dashboard (the content gate), then generate its audio.",
  );
}
process.exit(code);
