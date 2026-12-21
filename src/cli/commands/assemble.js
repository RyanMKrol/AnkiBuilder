// The `assemble` command: turn a source (template, EPUB chapter, dictated word list)
// into a run directory's corpus.json, then chain into `prepare` unless told not to.
// Moved verbatim from src/cli/index.js when the CLI was split per command.
import { existsSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { withClaim } from "../runClaim.js";
import { assertSpeakingSourceBook } from "../../remaster/speakingSource.js";
import { validateCorpus, projectCorpusItem, isKnownProvenanceField } from "../../model/index.js";
import { recordPass, PASS_OK, PASS_FAILED, PASS_SKIPPED } from "../../cards/passLedger.js";
import { resolveIso639Code } from "../../model/iso639.js";
import { listTemplates } from "../../corpus/templates.js";
import { normalizeDisplayText } from "../../model/scriptSpacing.js";
import { writeJson, runDirOrderContext } from "./shared.js";
import { runPrepare } from "./prepare.js";
import { bookConventionsPath } from "../../corpus/epubLibrary.js";
import { isRetiredCollection, loadBookMarker } from "../outputPaths.js";
import { BOOK_CONVENTIONS_PROMPT_PATH } from "../../corpus/epubBookConventions.js";
import { promptDriftWarning } from "../../corpus/artifactMeta.js";
import { loadSeriesItems } from "../../cards/earlierUnits.js";
import { earlierVolumes } from "../../cards/series.js";

// A RETIRED collection is not a build target. Its Anki deck was deliberately removed and its cards
// are kept only as the record of what it held, so a unit assembled into it can never ship: `deliver`
// skips the whole collection and preflight does not scan it.
//
// A refusal rather than a warning, because the failure is otherwise silent and late: the lesson
// builds, spends model and TTS credits, passes both review gates, and only then goes nowhere.
// Un-retiring is a human decision (clear `retired` from the manifest), not something a build infers,
// so `--force` is the deliberate one-off escape hatch.
function refuseIfRetired(collectionDir, label, force) {
  if (force || !isRetiredCollection(collectionDir)) return;
  throw new Error(
    `${label} is RETIRED. Its Anki deck was deliberately removed, and it is never delivered. ` +
      `Remove "retired" from its manifest to build into it again, or pass --force to build anyway.`,
  );
}

/**
 * `--lang` as the code the rest of the pipeline keys on, or a refusal that names the accepted form.
 *
 * `--lang` used to be free text. Every language table (script spacing, the romaji checks, the TTS
 * language code, the end-marker decision) is keyed by ISO 639-1 code, and `resolveIso639Code`
 * returns null for a name, so `--lang Japanese` built a unit on which all of those quietly did
 * nothing. The name was also written into the collection's tracked `book.json`. Every unit and
 * manifest built so far stores "ja", so nothing that exists becomes invalid.
 *
 * Returns undefined when the flag was not given. Whether that is allowed depends on the source, and
 * each source says so itself.
 */
function canonicalLang(flags) {
  if (flags.lang === undefined) return undefined;
  const code = resolveIso639Code(flags.lang);
  if (!code) {
    throw new Error(
      `--lang must be a two-letter ISO 639-1 language code, such as "ja" for Japanese or "es" for ` +
        `Spanish (got ${JSON.stringify(flags.lang)}). A language name is not accepted: the ` +
        `pipeline's language rules are keyed by code, so a name builds a unit none of them apply to.`,
    );
  }
  return code;
}

/**
 * Settles the language of an EPUB build against what the collection's `book.json` already declares,
 * BEFORE `materializeBookInOutput` rewrites that file.
 *
 * `book.json` is tracked, hand-reviewed config with live readers: the dashboard decides the audio
 * end marker from its `targetLanguage` (src/server/adapters/book.js) and deliver picks the note type
 * from it (src/anki/deliver.js). The marker used to be rewritten first and `--lang` checked second,
 * so a build that forgot `--lang` set the language to null and then failed, leaving the null behind.
 *
 *  - `--lang` given and the book declares another language: refused. A collection has one language.
 *  - `--lang` omitted and the book declares one: that one is used, and the log says so.
 *  - `--lang` omitted and the book declares none: refused, as before, but now before any write.
 *
 * A declared value that is not a code (a name left by an older build) counts as no declaration.
 */
function settleBookLanguage(flags, ctx, bookDir, slug) {
  const declaredRaw = loadBookMarker(bookDir)?.targetLanguage ?? null;
  const declared = resolveIso639Code(declaredRaw);
  if (flags.lang && declared && flags.lang !== declared) {
    throw new Error(
      `--lang ${flags.lang} does not match book "${slug}": its book.json declares ` +
        `"${declared}". A collection has one target language. Leave --lang out to build in ` +
        `"${declared}", or correct book.json by hand if it is the one that is wrong.`,
    );
  }
  if (flags.lang) return;
  if (!declared) {
    throw new Error(
      `--lang is required when assembling from an --epub source` +
        (declaredRaw
          ? ` (book "${slug}" declares ${JSON.stringify(declaredRaw)} in book.json, which is not a language code)`
          : ` (book "${slug}" declares no language in book.json yet)`),
    );
  }
  flags.lang = declared;
  ctx.log(`--lang not given: using "${declared}" from book "${slug}" (book.json)`);
}

function resolveAssembleRunDir(flags, ctx) {
  if (!flags["output-root"]) {
    return flags.run;
  }

  if (flags.template) {
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from a --template source");
    }
    const outputRoot = resolve(flags["output-root"]);
    const runDir = ctx.resolveTemplateRunDir(outputRoot, flags.template, flags.lang);
    ctx.log(`resolved run directory: ${runDir}`);
    return runDir;
  }

  if (flags.words) {
    if (!flags.course) {
      throw new Error("--course <name> is required when assembling from --words");
    }
    if (!flags["lesson-number"]) {
      throw new Error("--lesson-number is required when assembling from --words");
    }
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from --words");
    }

    const outputRoot = resolve(flags["output-root"]);
    const courseSlug = ctx.resolveCourseSlug(outputRoot, flags.course, flags.lang);
    refuseIfRetired(join(outputRoot, "courses", courseSlug), `course "${courseSlug}"`, flags.force);
    const lessonNumber = Number(flags["lesson-number"]);
    // Two lessons dictated at the same time are both told "next is N" by nextLessonNumber, and
    // no filesystem primitive can catch that — the identity is chosen before the path is. So
    // refuse a number this course has already used rather than quietly producing a second
    // "Lesson N" that merges into the deck as a duplicate sub-deck.
    if (!flags.force && ctx.lessonNumberInUse(outputRoot, courseSlug, lessonNumber)) {
      throw new Error(
        `lesson ${lessonNumber} already exists in course "${courseSlug}". ` +
          `The next free number is ${ctx.nextLessonNumber(outputRoot, courseSlug)}. ` +
          `Pass --force to build over the existing lesson.`,
      );
    }
    const runDir = ctx.resolveLessonRunDir(outputRoot, courseSlug, lessonNumber);
    ctx.log(`resolved run directory: ${runDir}`);
    return runDir;
  }

  if (!flags.epub) {
    throw new Error("--output-root can only be used with --template, --epub, or --words");
  }
  if (!flags["chapter-number"]) {
    throw new Error("--chapter-number is required when assembling from --epub");
  }

  const outputRoot = resolve(flags["output-root"]);
  // A book converted for reading or for everything never feeds a speaking deck (purpose.js).
  assertSpeakingSourceBook(flags.epub);
  const { epubHash } = ctx.registerEpub(flags.epub);
  const slug = ctx.resolveBookSlug(outputRoot, flags.epub, epubHash);
  // Before materializeBookInOutput, which rewrites the marker this reads.
  refuseIfRetired(join(outputRoot, "epubs", slug), `book "${slug}"`, flags.force);
  // Also before materializeBookInOutput, and for the same reason: it rewrites book.json.
  settleBookLanguage(flags, ctx, join(outputRoot, "epubs", slug), slug);
  // Keep a durable copy of the EPUB in the book's output folder (+ a book.json marker)
  // so future chapters can be built with `--book <slug>` without re-locating the file.
  ctx.materializeBookInOutput(outputRoot, slug, flags.epub, epubHash, flags.lang);
  const runDir = ctx.resolveChapterRunDir(
    outputRoot,
    slug,
    epubHash,
    Number(flags["chapter-number"]),
  );
  ctx.log(`resolved run directory: ${runDir}`);
  return runDir;
}

/**
 * Warns when a book's lessons are being built out of order.
 *
 * The backward de-dup library (`.anki-builder/epubs/<hash>/corpora/`) is written by the DASHBOARD's
 * "Mark reviewed", never by a build. So a lesson's de-dup can only see lessons that have been signed
 * off — not lessons that merely exist on disk. Assembling lesson 8 before lesson 7 is reviewed means
 * everything lesson 7 taught goes unflagged as a repeat, silently, and there is nothing in the
 * output afterwards that says so.
 *
 * Warn, never refuse: getting ahead on extraction is a legitimate thing to want, and the cost is
 * duplicate cards a reviewer can still catch. Deliberately placed BEFORE the "corpus.json already
 * exists" branch, so it costs nothing, fires ahead of the multi-minute extraction, and still fires on
 * a resumed assemble that skips extraction entirely.
 */
function warnIfBuiltOutOfOrder(flags, ctx, runDir) {
  // Only sources that live in a numbered book/course folder have an order to be out of. A template
  // is one unit per language; a bare --run or --chapter has no siblings to reason about.
  // `flags.book` is not tested here on purpose: runAssemble desugars `--book <slug>` into
  // `flags.epub` before anything downstream reads it, so by the time this runs a book IS an epub.
  const ordered = flags["output-root"] && (flags.epub || flags.words);
  if (!ordered) return;

  const ownNumber = Number(flags["chapter-number"] ?? flags["lesson-number"]);
  const { unreviewed } = runDirOrderContext(runDir, ownNumber, ctx);
  if (unreviewed.length === 0) return;

  const named = unreviewed.map((unit) => `${unit.label} (${unit.name})`).join(", ");
  ctx.log(
    `assemble: WARNING — ${unreviewed.length} earlier lesson(s) of this book are not marked reviewed ` +
      `yet: ${named}.\n` +
      `  The backward de-dup library is written by the dashboard's "Mark reviewed", so this lesson's ` +
      `de-dup can only see lessons that have been signed off. Building out of order means vocabulary ` +
      `those lessons already taught will NOT be flagged as a repeat.\n` +
      `  Review them first ("npm run serve"), or continue and accept the duplicates.`,
  );
}

export async function runAssemble(flags, ctx) {
  // First, because it reads nothing and writes nothing: a mistyped --lang should cost nothing to
  // discover. From here on `flags.lang` is either absent or a canonical code ("JA" becomes "ja").
  const lang = canonicalLang(flags);
  if (lang !== undefined) flags.lang = lang;

  // `--book <slug>` builds a new chapter of a previously-worked EPUB straight from its
  // durable output copy — desugar it into the normal `--epub <path>` flow before anything
  // else reads flags.epub (run-dir resolution, registerEpub, dedup, ...).
  if (flags.book && !flags.epub) {
    if (!flags["output-root"]) {
      throw new Error("--book <slug> requires --output-root <dir>");
    }
    const outputRoot = resolve(flags["output-root"]);
    flags.epub = ctx.resolveBookEpubPath(outputRoot, flags.book, {
      libraryHomeDir: ctx.libraryHome(),
    });
    ctx.log(`resolved book "${flags.book}" to ${flags.epub}`);
  }

  // `--list-lessons` prints the book's OWN lessons (from its nav document, as spine-position
  // ranges) so a person can pick one by name/number instead of guessing a raw spine index,
  // then exits without assembling anything.
  if (flags["list-lessons"]) {
    if (!flags.epub) {
      throw new Error("--list-lessons requires --epub <path> or --book <slug>");
    }
    // Which decoder this book's labels get is a property of the BOOK, stamped at
    // registration and frozen thereafter — a label becomes a live Anki deck name, and a deck
    // rename in Anki is a new deck with none of the scheduling.
    const labelDecoding = ctx.resolveLabelDecoding(flags.epub);
    const lessons = ctx.listLessons(flags.epub, { log: ctx.log, labelDecoding });
    if (lessons.length === 0) {
      ctx.log(
        "no navigation document found — this EPUB doesn't declare its own lessons; " +
          "use --chapter-number <spine index> instead",
      );
    }
    for (const lesson of lessons) {
      const range =
        lesson.lastChapterNumber > lesson.firstChapterNumber
          ? `${lesson.firstChapterNumber}-${lesson.lastChapterNumber}`
          : `${lesson.firstChapterNumber}`;
      ctx.log(`[${lesson.number}] (${lesson.type}) spine ${range}: ${lesson.label}`);
    }
    // The lesson list alone answers "what can I select"; it does not answer "will this book
    // work". The shape report does, at the one moment a person is looking at this book and
    // before any pass has been paid for — a book whose every nav entry silently swallows
    // files, or whose labels collide, prints an entirely reasonable-looking list above.
    const cache = ctx.describeBookCache(ctx.hashEpubFile(flags.epub));
    for (const line of ctx.formatShapeReport(
      ctx.buildShapeReport(flags.epub, { cache, labelDecoding }),
    )) {
      ctx.log(line);
    }
    return;
  }

  // `--lesson <selector>` selects one of the book's OWN lessons (by nav-list number or a
  // label substring) and desugars it into the normal --chapter-number flow: the lesson's
  // FIRST spine file becomes the chapter-number (so run-dir allocation, dedup, and the saved
  // corpus all key on it exactly as before), and the resolved range is stashed for the epub
  // assemble branch to extract in full. An explicit --chapter-number wins (manual override).
  if (flags.epub && flags.lesson && !flags["chapter-number"]) {
    const lesson = ctx.resolveLesson(flags.epub, flags.lesson, {
      log: ctx.log,
      labelDecoding: ctx.resolveLabelDecoding(flags.epub),
    });
    flags["chapter-number"] = String(lesson.firstChapterNumber);
    flags.resolvedLesson = lesson;
    const range =
      lesson.lastChapterNumber > lesson.firstChapterNumber
        ? `spine ${lesson.firstChapterNumber}-${lesson.lastChapterNumber}`
        : `spine ${lesson.firstChapterNumber}`;
    ctx.log(`resolved lesson "${flags.lesson}" to "${lesson.label}" (${range})`);
  } else if (flags.lesson && flags["chapter-number"]) {
    ctx.log("both --lesson and --chapter-number given — using --chapter-number (manual override)");
  }

  // Both checks happen here, before anything is resolved or extracted, so a bad value costs nothing.
  // A typo caught after the chapter has been pulled has already spent the expensive part of the
  // build. Phase 1 reads a chapter, so it has nothing to do on a template or a dictated word list;
  // only an EXPLICIT --extraction phase trips that, since the default is false without --epub.
  assertExtractionFlag(flags);
  if (flags.extraction === "phase" && !flags.epub) {
    throw new Error("--extraction phase needs an --epub source; phase 1 reads a chapter");
  }

  const runDir = resolveAssembleRunDir(flags, ctx);
  if (!runDir) {
    throw new Error(
      "--run <dir> is required (or --output-root <dir> with --template, --epub, or --words)",
    );
  }
  const paths = ctx.runPaths(runDir);

  warnIfBuiltOutOfOrder(flags, ctx, runDir);

  // `corpus.json` now has exactly ONE writer -- this command, after the stamping -- so its presence
  // means the build finished. It used to be written by the phase too, and a crash between the two
  // left a corpus this branch read as complete; `corpusStoppedMidAssemble` guessed the difference
  // from a missing `epubHash`. The phase writes `phase-corpus.json` instead, so the guess is gone.
  if (existsSync(paths.corpus)) {
    ctx.log(`corpus.json already exists at ${paths.corpus} — reusing`);
  } else {
    // A FAILED assemble deliberately keeps its claim (clearOnFailure: false): the run dir was
    // reserved up front but has no corpus.json yet, so the claim is the only thing that lets the
    // retry reclaim this directory instead of leaking a fresh sequence number. See runClaim.js.
    await withClaim(runDir, { stage: "assemble" }, () => assembleIntoRunDir(flags, ctx, runDir), {
      clearOnFailure: false,
    });
  }

  // corpus.json is NOT a place a lesson stops. Everything from here to the first human review —
  // translate, drill enrichment, de-dup, cross-lesson notes — is one `prepare` stage, chained
  // automatically so no lesson can be left sitting un-translated by a session that simply ended.
  // Falling through the reuse branch above is what makes re-running `assemble` the resume command
  // for a lesson whose prepare was interrupted.
  if (flags["no-prepare"]) {
    ctx.log(
      "--no-prepare given — stopping at corpus.json. This lesson is NOT reviewable yet; " +
        `run "prepare --run ${runDir}" to finish it.`,
    );
    return;
  }
  return runPrepare({ ...flags, run: runDir }, ctx);
}

/**
 * Removes the properties a corpus item may not carry, and says on the log which they were.
 *
 * **Called before every validation, not only before the write.** The first attempt put it at the
 * write alone, which read as the one boundary every path crosses -- and it is, but the EPUB branch
 * validates the corpus itself several steps earlier, so the projection ran after the check it was
 * meant to satisfy. Chapter 17 then failed a second time, on `fillsGap` from the gap author, in the
 * same place and for the same reason as the first time. A guard that runs after the thing it guards
 * is not a guard.
 *
 * The fields are real provenance an agent volunteered -- `fromTable` from the table specialist,
 * `foundIn` from the chapter reader, `fillsGap` from the gap author -- each already persisted in the
 * candidate artifact that step wrote, and read by nothing downstream. `corpus.json` is a closed
 * schema on purpose, being the contract the dashboard, the deck build and the delivery share. What
 * was wrong was letting a field nobody needed abort a pipeline that had already been paid for.
 *
 * Logged rather than swallowed: a field named here is either a prompt to stop asking for it or a
 * schema that should grow a home for it, and hiding it would make a closed schema quietly lossy.
 */
function dropVolunteeredFields(corpus, ctx) {
  const volunteered = new Set();
  corpus.items = corpus.items.map((item) => {
    const { item: projected, dropped } = projectCorpusItem(item);
    for (const field of dropped) volunteered.add(field);
    return projected;
  });
  if (volunteered.size) {
    const all = [...volunteered].sort();
    const provenance = all.filter(isKnownProvenanceField);
    const surprises = all.filter((f) => !isKnownProvenanceField(f));
    if (provenance.length) {
      ctx.log(`dropped provenance: ${provenance.join(", ")} — kept in the candidate artifacts`);
    }
    // Loud, and separate, because this is the one that has cost something: a real card property
    // with no schema home reads exactly like harmless provenance in a combined list.
    if (surprises.length) {
      ctx.log(
        `⚠ dropped UNRECOGNISED field(s): ${surprises.join(", ")} — if any of those is a card ` +
          `property rather than provenance, it needs a home in the schema or it is being lost`,
      );
    }
  }
  return [...volunteered].sort();
}

/**
 * Whether this build's extraction step is phase 1.
 *
 * **An EPUB chapter defaults to the phase extraction.** It was opt-in while the rewrite was being
 * written and `main` was still finishing a book with the old single pass; both had to work side by
 * side, so the flag said which one you meant. Once the rewrite landed that default inverted for a
 * specific reason: an unflagged build getting the old extraction produces a unit that looks exactly
 * like a phase-built one, minus the adversary, the image verdicts and both deduplicators. A missing
 * flag is the easiest thing in the world to forget, and nothing downstream would ever say so.
 *
 * `--extraction v1` stays sayable, because the old pass is what chapters 0-16 were built with and
 * comparing against it is how a regression gets found. A typo is an error rather than a silent
 * fallback either way.
 *
 * A template or a dictated word list has no chapter to read, so the phase cannot run on one and the
 * default is false there. Asking for it explicitly on such a source is an error, not a downgrade.
 */
function usePhaseExtraction(flags) {
  assertExtractionFlag(flags);
  if (flags.extraction === "phase") return true;
  if (flags.extraction === "v1") return false;
  return Boolean(flags.epub);
}

/**
 * Reject an unrecognised `--extraction` value.
 *
 * Split out from the branch above so it can be called at the very top of the command, before the
 * book is registered and the chapter is pulled. A misspelled flag is a typo, and a typo should cost
 * nothing to discover.
 */
function assertExtractionFlag(flags) {
  const value = flags.extraction;
  if (value === undefined || value === "phase" || value === "v1") return;
  throw new Error(`--extraction must be "phase" or "v1" (got "${value}")`);
}

async function assembleIntoRunDir(flags, ctx, runDir) {
  const paths = ctx.runPaths(runDir);
  let corpus;
  // Hoisted so the pedagogical-sort pass below can pass the book's conventions as grounding on the
  // --epub path (null for every other source).
  let bookConventions = null;
  if (flags.words) {
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from --words");
    }
    if (!flags.course) {
      throw new Error("--course <name> is required when assembling from --words");
    }
    if (!flags["lesson-number"]) {
      throw new Error("--lesson-number is required when assembling from --words");
    }

    const englishWords = readFileSync(flags.words, "utf-8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    corpus = ctx.assembleCorpusFromLessonWords({
      englishWords,
      targetLanguage: flags.lang,
      log: ctx.log,
    });

    const lessonNumber = Number(flags["lesson-number"]);
    const outputRoot = resolve(flags["output-root"]);
    const courseSlug = ctx.resolveCourseSlug(outputRoot, flags.course, flags.lang);
    corpus.meta = {
      ...corpus.meta,
      courseSlug,
      chapterNumber: lessonNumber,
      chapterLabel: flags["lesson-label"] || `Lesson ${lessonNumber}`,
    };
    dropVolunteeredFields(corpus, ctx);
    validateCorpus(corpus);
  } else if (flags.chapter) {
    if (flags.epub) {
      ctx.log("both --chapter and --epub given — using --chapter (manual mode, no dedup/registry)");
    }
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from a --chapter source");
    }
    corpus = ctx.assembleCorpusFromChapter({
      chapterFilePath: flags.chapter,
      targetLanguage: flags.lang,
      log: ctx.log,
    });
  } else if (flags.epub) {
    if (!flags["chapter-number"]) {
      throw new Error("--chapter-number is required when assembling from --epub");
    }
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from an --epub source");
    }

    const chapterNumber = Number(flags["chapter-number"]);
    assertSpeakingSourceBook(flags.epub);
    const { epubHash } = ctx.registerEpub(flags.epub);

    bookConventions = ctx.loadBookConventions(epubHash);
    if (bookConventions) {
      // The cached doc is months old by the time a book is half-built, and it competes with a
      // prompt that has been edited since. Say so; never rebuild it here (a paid whole-book pass
      // and a judgement call). See src/corpus/artifactMeta.js.
      const drift = promptDriftWarning(
        bookConventionsPath(epubHash),
        BOOK_CONVENTIONS_PROMPT_PATH,
        { label: "book conventions" },
      );
      if (drift) ctx.log(`WARNING — ${drift}`);
    } else {
      ctx.log(
        `no cached book conventions for epub ${epubHash} — running a one-time whole-book analysis pass`,
      );
      const analyzed = ctx.analyzeBookConventions({
        epubPath: flags.epub,
        targetLanguage: flags.lang,
      });
      // `{ markdown, meta }` since the provenance record landed; a plain string is still accepted,
      // because an injected test double (and any older caller) returns one.
      const markdown = typeof analyzed === "string" ? analyzed : analyzed.markdown;
      const meta = typeof analyzed === "string" ? null : analyzed.meta;
      bookConventions = markdown;
      ctx.saveBookConventions(epubHash, bookConventions, meta ? { meta } : {});
      ctx.log(`saved book conventions to the local library (epub ${epubHash})`);
    }

    // A resolved --lesson may span several spine files; extract the whole range as one
    // unit. Falls back to single-file extraction for a plain --chapter-number (or a
    // one-file lesson). Range content is cached under a distinct `<first>-<last>.xhtml`
    // path so it never clobbers the per-spine-file caches other passes rely on.
    const lesson = flags.resolvedLesson;
    const lastChapterNumber = lesson ? lesson.lastChapterNumber : chapterNumber;
    const chapterFilePath =
      lastChapterNumber > chapterNumber
        ? ctx.extractChapterRangeToFile(
            flags.epub,
            chapterNumber,
            lastChapterNumber,
            ctx.chapterRangeCachePath(epubHash, chapterNumber, lastChapterNumber),
            { log: ctx.log },
          )
        : ctx.extractChapterToFile(
            flags.epub,
            chapterNumber,
            ctx.chapterCachePath(epubHash, chapterNumber),
            { log: ctx.log },
          );

    // The one thing v2 changes about an EPUB build: how a chapter becomes candidate items.
    // Read before anything is spent: a series that cannot be followed stops the build here.
    const volumes = earlierVolumes(dirname(resolve(runDir)));
    for (const { title } of volumes) {
      ctx.log(`series: this book follows "${title}", so what that book teaches counts as learned`);
    }
    // Everything below this line is the same work in the same order for either extraction.
    corpus = usePhaseExtraction(flags)
      ? ctx.extractBaseCorpus({
          unitDir: runDir,
          chapterFilePath,
          targetLanguage: flags.lang,
          epubHash,
          chapterNumber,
          log: ctx.log,
        })
      : ctx.assembleCorpusFromChapter({
          chapterFilePath,
          targetLanguage: flags.lang,
          bookConventions,
          log: ctx.log,
        });
    const chapterLabel = lesson
      ? lesson.label
      : ctx.describeChapter(flags.epub, chapterNumber, {
          labelDecoding: ctx.resolveLabelDecoding(flags.epub),
        });
    corpus.meta = { ...corpus.meta, epubHash, chapterNumber, chapterLabel };
    if (lastChapterNumber > chapterNumber) {
      corpus.meta.lastChapterNumber = lastChapterNumber;
    }

    const backward = ctx.dedupBackward(
      corpus.items,
      // The volumes a series puts before this book, then this book's own signed-off chapters.
      [
        ...loadSeriesItems(dirname(resolve(runDir)), { baseOnly: true }),
        ...ctx.loadPriorChapterItems(epubHash, chapterNumber),
      ],
      {
        // Candidates here still carry editorial spaces / trailing 。 (display normalization runs
        // later), while the stored library is post-normalization — the dedup normalizes both sides.
        languageCode: resolveIso639Code(flags.lang),
      },
    );
    for (const { item, matchedField, matchedPriorItem } of backward.flagged) {
      ctx.log(
        `[dedup:backward] flagged "${item.english}" (id: ${item.id}) — already introduced in ` +
          `${matchedPriorItem.__chapterLabel} (matched on ${matchedField})`,
      );
    }

    // Record how each model pass turned out, so a failure is a fact on the unit rather than a line
    // in a log nobody kept. See src/cards/passLedger.js.
    const forward = ctx.flagForwardConcerns({
      candidateItems: backward.items,
      epubPath: flags.epub,
      // Check chapters AFTER this lesson's last spine file, so a multi-file lesson's own
      // later files aren't mistaken for "taught later" (for a single-file lesson this is
      // just chapterNumber).
      chapterNumber: lastChapterNumber,
      targetLanguage: flags.lang,
      bookConventions,
      earlierVolumes: volumes,
      log: ctx.log,
    });
    recordPass(
      corpus.meta,
      "forwardFlags",
      forward.failed ? PASS_FAILED : forward.skipped ? PASS_SKIPPED : PASS_OK,
      forward.failed ? forward.reason : (forward.skipped ?? null),
    );
    // The taught index is never built by a lesson build — it is read if the book has one. Record
    // WHICH it was, so `resume` and preflight can tell a lesson judged against the compact
    // whole-book index from one judged by re-reading later chapters.
    recordPass(
      corpus.meta,
      "taughtIndex",
      forward.usedTaughtIndex ? PASS_OK : PASS_SKIPPED,
      forward.usedTaughtIndex
        ? null
        : "this book has no cached taught index — the forward pass read later chapters directly",
    );
    for (const { item, laterChapterLabel, reason } of forward.flagged) {
      const where = laterChapterLabel
        ? `explicitly taught later in ${laterChapterLabel}`
        : "flagged";
      ctx.log(`[flag:forward] "${item.english}" (id: ${item.id}) — ${where} (${reason})`);
    }

    corpus.items = forward.items;
    ctx.log(
      `dedup: ${corpus.items.length} item(s) total ` +
        `(${backward.flagged.length} flagged as already-taught, ${forward.flagged.length} flagged as possibly premature)`,
    );

    dropVolunteeredFields(corpus, ctx);
    validateCorpus(corpus);
  } else if (flags.template) {
    if (!flags.lang) {
      throw new Error("--lang is required when assembling from a --template source");
    }
    corpus = ctx.loadTemplate(flags.template, flags.lang);
  } else {
    throw new Error(
      `either --template <name>, --chapter <path>, --epub <path> --chapter-number <N>, or --words <path> --course <name> --lesson-number <N> is required. Available templates: ${listTemplates().join(", ")}`,
    );
  }

  // Pedagogical sort — a dependency-aware re-ordering so a learner meets vocabulary before the
  // sentences built from it (atoms → molecules), rather than the raw textbook order (which often
  // prints a Key Sentence before the words inside it). On by default for every source; --no-sort
  // opts out. Fail-open: any trouble leaves the extracted order untouched.
  if (!flags["no-sort"]) {
    const sortResult = ctx.sortItemsPedagogically({
      items: corpus.items,
      targetLanguage: flags.lang,
      bookConventions,
      log: ctx.log,
    });
    corpus.items = sortResult.items;
    recordPass(
      corpus.meta,
      "pedagogicalSort",
      sortResult.failed ? PASS_FAILED : PASS_OK,
      sortResult.failed ? sortResult.reason : null,
    );
    ctx.log(
      sortResult.changed
        ? `pedagogical sort: reordered ${corpus.items.length} item(s) into a vocabulary-first learning sequence`
        : `pedagogical sort: extracted order left unchanged`,
    );
  }

  // For space-free scripts (e.g. Japanese), strip editorial spaces from the display text so the
  // corpus (and its review) renders as natural spaceless script — translate does the same on the
  // resulting cards. No-op for languages whose spaces are real word boundaries.
  const displayLang = resolveIso639Code(flags.lang);
  for (const item of corpus.items) {
    if (item.target) item.target = normalizeDisplayText(item.target, displayLang);
    if (item.ttsText) item.ttsText = normalizeDisplayText(item.ttsText, displayLang);
  }

  // The backstop for any path that never reached a validation above (a template, say). Idempotent,
  // so running it twice on the same corpus costs nothing and finds nothing.
  dropVolunteeredFields(corpus, ctx);

  writeJson(paths.corpus, corpus);
  ctx.log(`wrote corpus with ${corpus.items.length} item(s) to ${paths.corpus}`);
}
