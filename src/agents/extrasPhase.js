// Phase 2: an approved base unit to a reviewable extras corpus, as one ordered script.
//
// Same shape as phase 1 and for the same reason: the order is DATA, so a test can assert it and
// removing a step is a visible edit rather than a path someone did not take.
//
// THE ORDER ENCODES THREE CONSTRAINTS, and each was a decision rather than a convenience:
//
//   - the three MINERS run before the gap author, because a gap is only real if the miners did not
//     already fill it. Computing gaps first would hand the gap author holes that no longer exist and
//     spend a model call closing them twice.
//   - the gaps are computed BETWEEN them, from the base unit plus everything mined so far. That is
//     the only moment the number is true.
//   - the INVENTIVE AUTHOR runs last, because its allowance is a share of what the others produced
//     and its whole job is to add what is missing. Earlier, its allowance would be a guess and it
//     could not avoid reinventing what it had not yet seen.
//
// THE MINERS ARE ALSO HANDED THE BASE PHASE'S FIGURE TRANSCRIPTIONS (the `figures` step). They read
// the chapter as markup, so a drill cued by pictures is an `<img>` tag to them, while phase 1's image
// specialist has already opened and transcribed those pictures into the base unit. Busy People
// Lesson 23 lost its Exercise VI for want of that hand-off. It fails open: a base unit with no
// `image-verdicts.json` gives the miners no figures, and the step is recorded as skipped with the
// reason, so the run report says so rather than the phase quietly running blind.
//
// WHAT PHASE 2 IS GIVEN. The APPROVED base corpus, after a human has signed it off, plus earlier
// lessons. Every role is held to it by `extrasVocabulary`, and the phase reports what each role
// produced that appears to break it rather than dropping anything.
//
// CORPUS.JSON IS WRITTEN ONCE, LAST. `prepare` and `resume` ask one thing of an extras unit before
// they work on it: is there a corpus.json. The reconcile step used to write that file, before either
// deduplicator, so a dedup that threw left an undeduped corpus the documented recovery then
// prepared, and `prepare` recorded its own dedup as skipped because "phase 2 dedups its own miners'
// output". Now the reconcile step writes `candidates/reconciled.json`, and corpus.json is written in
// one place, at the end, after both deduplicators have run and the report has verified. A phase that
// stops anywhere leaves no corpus.json, and `prepare` and `resume` refuse the unit for that reason.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "../util/atomicWrite.js";
import { RECONCILED_FILE } from "./basePhase.js";
import { parseNumberedBlocks, parseSections } from "../corpus/chapterOutline.js";
import { bookProfile } from "../corpus/bookProfile.js";
import { mineExercises, describeUnminedExercises } from "./exerciseMiner.js";
import { mineFillInBlanks } from "./fillInBlankMiner.js";
import { mineExampleSentences } from "./exampleSentenceMiner.js";
import { computeGaps } from "./coverageGaps.js";
import { authorGapFills, assertGapsAddressed } from "./gapAuthor.js";
import { authorInventedPractice } from "./inventiveAuthor.js";
import { reconcile, reconcileReason } from "../cards/unionReconciler.js";
import { writeSnapshot, SNAPSHOT_FILE } from "./snapshot.js";
import { lessonReadiness } from "../cards/readiness.js";
import { failedPasses } from "../cards/passLedger.js";
import { deduplicateCorpus, DEDUP_FILE } from "./semanticDeduplicator.js";
import { deduplicateAgainstEarlier, BACKWARD_FILE } from "./backwardDeduplicator.js";
import { logDirFor, withRunLogDir } from "./runLog.js";
import { readFigureTranscriptions } from "./figureTranscriptions.js";
import {
  startRun,
  recordStep,
  finishRun,
  verifyRun,
  finishedRun,
  unansweredReason,
  RUN_REPORT_FILE,
  STEP_STATUS,
} from "./runReport.js";

export const EXTRAS_PHASE_STEPS = Object.freeze([
  { id: "blocks", kind: "deterministic", artifact: "candidates/blocks.json" },
  { id: "figures", kind: "deterministic", artifact: "candidates/figures.json" },
  {
    id: "exercise-miner",
    kind: "agent",
    role: "exerciseMiner",
    artifact: "candidates/exercises.json",
  },
  {
    id: "fill-in-blank-miner",
    kind: "agent",
    role: "fillInBlankMiner",
    artifact: "candidates/fill-in-blank.json",
  },
  {
    id: "example-sentence-miner",
    kind: "agent",
    role: "exampleSentenceMiner",
    artifact: "candidates/examples.json",
  },
  { id: "gaps", kind: "deterministic", artifact: "candidates/gaps.json" },
  { id: "gap-author", kind: "agent", role: "gapAuthor", artifact: "candidates/gap-fills.json" },
  {
    id: "inventive-author",
    kind: "agent",
    role: "inventiveAuthor",
    artifact: "candidates/invented.json",
  },
  { id: "reconcile", kind: "deterministic", artifact: RECONCILED_FILE },
  { id: "snapshot", kind: "deterministic", artifact: "as-generated.json" },
  { id: "semantic-dedup", kind: "agent", role: "semanticDeduplicator", artifact: DEDUP_FILE },
  {
    id: "backward-dedup",
    kind: "agent",
    role: "backwardDeduplicator",
    artifact: BACKWARD_FILE,
  },
]);

/**
 * The identity an extras unit inherits from the base unit it was built from.
 *
 * Every field here has been typed by hand sixteen times, once per extras unit in the collection, and
 * all sixteen agree. That is the argument for deriving it: a convention nothing enforces is one that
 * holds until the first time someone is in a hurry, and two of these fields are read by the deck
 * build.
 *
 *  - **`chapterLabel` is the base label plus " (Extras)"**, and that suffix is not decoration. It is
 *    what `deckPath.js` splits on to nest the drills under their lesson, so a unit that spells it
 *    differently ships as a sibling deck of the book rather than a child of the lesson.
 *  - **`baseChapterLabel` names the lesson the drills belong to**, which is what `rebuild.js` groups
 *    on.
 *  - **`chapterNumber` is the base unit's**, so the two units sort together.
 *
 * `epubHash` is deliberately NOT carried over, matching all sixteen existing units: an extras unit is
 * built from its base unit's approved cards rather than from the book, and the one thing that does
 * need the book (finding the cached chapter) reads it off the base unit directly.
 */
export function extrasUnitMeta(baseMeta = {}) {
  const label = baseMeta.chapterLabel ?? null;
  const meta = {
    chapterNumber: baseMeta.chapterNumber ?? null,
    chapterLabel: label ? `${label} (Extras)` : null,
  };
  if (label) meta.baseChapterLabel = label;
  if (typeof baseMeta.lastChapterNumber === "number") {
    meta.lastChapterNumber = baseMeta.lastChapterNumber;
  }
  return meta;
}

export const REQUIRED_STEPS = Object.freeze(EXTRAS_PHASE_STEPS.map((s) => s.id));

function write(unitDir, relative, body) {
  const path = join(unitDir, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
  return relative;
}

/** What an unfinished phase 2 can leave in a unit, and so what a re-run removes first. */
export const EXTRAS_PHASE_LEFTOVERS = Object.freeze([
  SNAPSHOT_FILE,
  RUN_REPORT_FILE,
  RECONCILED_FILE,
]);

function readMeta(path) {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")).meta ?? {}) : null;
}

/**
 * What `build-extras` should do about a unit dir that may already hold an extras unit. Reads the
 * disk and changes nothing; the script acts on the answer, before its first model call.
 *
 *   run      nothing of phase 2 is here
 *   clean    an unfinished run left `leftovers` and no corpus.json; remove them and run again
 *   refuse   the unit holds something a re-run would replace or contradict; `message` names the
 *            unit, says what is there, and gives the command to run instead
 *
 * WHY IT EXISTS. The script had no guard at all. A second run on a finished unit spent five model
 * calls, overwrote corpus.json with unreviewed output, and only then threw, at `writeSnapshot`. On a
 * delivered unit that replaced a tracked, hand-reviewed file, with git as the only way back.
 *
 * NOTHING HERE EVER REMOVES corpus.json OR cards.json. Those are the product. The only files a
 * `clean` names are the three in EXTRAS_PHASE_LEFTOVERS, and only when there is no corpus.json, which
 * since the corpus is written last means the phase did not finish.
 */
export function extrasPhaseReentry(unitDir) {
  const refuse = (message) => ({ action: "refuse", leftovers: [], message });
  const cards = readMeta(join(unitDir, "cards.json"));
  const corpus = readMeta(join(unitDir, "corpus.json"));
  const rebuild =
    `To rebuild it from nothing you would be discarding deck data, so do that part yourself: move ` +
    `cards.json and corpus.json out of ${unitDir}, then run this again.`;

  if (cards) {
    const state = cards.done ? "done" : cards.reviewed ? "reviewed" : "built and prepared";
    return refuse(
      `${unitDir} already holds an extras unit (cards.json, ${state}). Running phase 2 again would ` +
        `replace its corpus with unreviewed output. Nothing was run and nothing was changed. ` +
        (cards.reviewed || cards.done
          ? `Edit its cards in the dashboard instead. `
          : `Carry on from where it is: node scripts/finalize-extras.mjs ${unitDir}, then its ` +
            `corpus review. `) +
        rebuild,
    );
  }
  if (corpus && (corpus.reviewed === true || corpus.done === true)) {
    return refuse(
      `${unitDir} has a reviewed corpus.json. Running phase 2 again would replace it with ` +
        `unreviewed output. Nothing was run and nothing was changed. If its cards.json is missing ` +
        `by accident, restore it with "git restore ${join(unitDir, "cards.json")}". ${rebuild}`,
    );
  }
  if (corpus) {
    const report = finishedRun(unitDir, { phase: "extras", requiredSteps: REQUIRED_STEPS });
    return refuse(
      report.finished
        ? `phase 2 already finished in ${unitDir}: its corpus.json is written and its run report ` +
            `verifies. Nothing was run. Finish the unit with: anki-builder prepare --run ${unitDir}`
        : `${unitDir} has a corpus.json that no finished phase 2 run accounts for ` +
            `(${report.problems.join("; ")}). It may be an undeduped corpus left by a run that ` +
            `failed, from when the phase wrote corpus.json before its deduplicators. Nothing was ` +
            `run and nothing was removed. If that is what it is, delete ` +
            `${join(unitDir, "corpus.json")} yourself and run this again.`,
    );
  }
  const leftovers = EXTRAS_PHASE_LEFTOVERS.filter((file) => existsSync(join(unitDir, file)));
  return { action: leftovers.length ? "clean" : "run", leftovers, message: null };
}

/**
 * Whether a unit `prepare` has just run on can be handed to its corpus review.
 *
 * `prepare` fails open and returns normally either way, printing "is NOT ready" when a pass did not
 * complete. A script that chains into it therefore cannot tell from the call, and `build-extras`
 * used to print "Next: the extras corpus review" whatever had happened. This asks the unit: the same
 * readiness the dashboard gates Mark reviewed on, plus the pass ledger.
 *
 * Returns `{ ready, why }`, where `why` lists what is missing.
 */
export function unitReadyForReview(unitDir) {
  const meta = readMeta(join(unitDir, "cards.json"));
  if (!meta) return { ready: false, why: ["prepare wrote no cards.json"] };
  const readiness = lessonReadiness(meta);
  const why = [
    ...readiness.missing.map((pass) => `${pass.label} did not complete`),
    ...(readiness.translateErrors.length
      ? [`${readiness.translateErrors.length} item(s) failed to translate`]
      : []),
    ...failedPasses(meta).map(([name, reason]) => `${name} failed${reason ? ` (${reason})` : ""}`),
  ];
  return { ready: why.length === 0, why };
}

/**
 * Runs phase 2 for one chapter into `unitDir` (the `-extras` sibling).
 *
 * Every model-calling collaborator is injectable, so the whole phase is exercisable without spawning
 * anything: an ordering bug costs a test run rather than five paid calls.
 */
function runExtrasPhaseInner({
  unitDir,
  chapterFilePath,
  chapterHtml,
  baseItems = [],
  earlierItems = [],
  targetLanguage,
  meta = null,
  paradigmMisses = null,
  // Deliberately NOT `earlierItems`. That one is the vocabulary the miners are permitted to use, and
  // it excludes extras units on purpose. This is prior ART for the backward judge, and it must
  // include them: extras content being invisible is the whole blind spot this closes.
  priorItems = [],
  // The approved base unit this extras unit is built from. Read for one thing only: the image
  // specialist's `image-verdicts.json`, whose transcriptions the miners are handed. Absent, the phase
  // runs as it always did and the `figures` step says why it was skipped.
  baseUnitDir = null,
  agents = {},
  now,
} = {}) {
  const run = startRun({ phase: "extras", unitDir, ...(now ? { now } : {}) });
  const impl = {
    mineExercises,
    mineFillInBlanks,
    mineExampleSentences,
    authorGapFills,
    authorInventedPractice,
    deduplicateCorpus,
    deduplicateAgainstEarlier,
    ...agents,
  };
  const pass = (fn) => {
    const started = Date.now();
    const value = fn();
    return { value, durationMs: Date.now() - started };
  };
  const unteachable = [];
  // The book's own section names and notation (src/corpus/bookProfile.js), for every role's prompt.
  const profile = bookProfile(meta);
  const shared = { baseItems, earlierItems, targetLanguage, profile, runClaude: agents.runClaude };

  // --- deterministic: what the chapter offers ------------------------------------------------
  const markers = meta?.hints?.numberedBlockMarkers ?? [];
  const blocks = parseNumberedBlocks(chapterHtml, markers);
  // Headings plus the section names the book profile says it prints as plain text.
  const sections = parseSections(chapterHtml, profile).map((h) => h.title);
  recordStep(run, {
    step: "blocks",
    status: STEP_STATUS.OK,
    counts: { out: blocks.length },
    artifact: write(unitDir, "candidates/blocks.json", { blocks, sections }),
  });

  // --- deterministic: what phase 1 already read off the chapter's pictures ---------------------
  const read = readFigureTranscriptions(baseUnitDir);
  const figures = read?.figures ?? [];
  const figuresArtifact = write(unitDir, "candidates/figures.json", {
    source: read?.source ?? null,
    figures,
  });
  recordStep(run, {
    step: "figures",
    // SKIPPED, not OK-with-zero, when there is no file: "the chapter's pictures were all decorative"
    // and "nobody could tell the miners what the pictures said" are different answers, and only the
    // second is worth a reader's attention.
    status: read ? STEP_STATUS.OK : STEP_STATUS.SKIPPED,
    reason: read
      ? null
      : `no image-verdicts.json in the base unit${baseUnitDir ? ` (${baseUnitDir})` : ""}; ` +
        `the miners read the chapter without figure transcriptions, so a picture-cued drill ` +
        `may be skipped`,
    counts: { out: figures.length },
    artifact: figuresArtifact,
  });
  const mining = { ...shared, figures };

  // --- the three miners: what the book prints and implies -------------------------------------
  const exercises = pass(() => impl.mineExercises({ chapterFilePath, blocks, ...mining }));
  unteachable.push(...exercises.value.unteachable);
  // SKIPPED, not OK-with-zero, when the miner made no call for want of blocks. The reason says
  // whether the chapter simply has no exercises or has some the book config does not describe, and
  // the second is a NOTE the operator must see: it reaches the run report and the verdict's notes.
  const notMined = exercises.value.notRun ? describeUnminedExercises(chapterHtml, markers) : null;
  recordStep(run, {
    step: "exercise-miner",
    role: "exerciseMiner",
    status: notMined ? STEP_STATUS.SKIPPED : STEP_STATUS.OK,
    // A block it named that it was not given: kept as a note rather than a refusal, because the
    // miner reading one section wide is not the same failure as a block it never reached.
    reason:
      notMined ??
      (exercises.value.unaskedFor?.length
        ? `reported ${exercises.value.unaskedFor.length} block(s) it was not given: ${exercises.value.unaskedFor.join(", ")}`
        : null),
    durationMs: exercises.durationMs,
    counts: { in: blocks.length, out: exercises.value.items.length },
    artifact: write(unitDir, "candidates/exercises.json", exercises.value),
  });

  const drills = pass(() => impl.mineFillInBlanks({ chapterFilePath, ...mining }));
  unteachable.push(...drills.value.unteachable);
  recordStep(run, {
    step: "fill-in-blank-miner",
    role: "fillInBlankMiner",
    status: STEP_STATUS.OK,
    durationMs: drills.durationMs,
    counts: { out: drills.value.items.length },
    artifact: write(unitDir, "candidates/fill-in-blank.json", drills.value),
  });

  const examples = pass(() => impl.mineExampleSentences({ chapterFilePath, sections, ...mining }));
  unteachable.push(...examples.value.unteachable);
  recordStep(run, {
    step: "example-sentence-miner",
    role: "exampleSentenceMiner",
    status: STEP_STATUS.OK,
    durationMs: examples.durationMs,
    counts: { in: sections.length, out: examples.value.items.length },
    artifact: write(unitDir, "candidates/examples.json", examples.value),
  });

  // --- gaps, computed only now: a hole a miner already filled is not a hole --------------------
  const mined = [...exercises.value.items, ...drills.value.items, ...examples.value.items];
  const gaps = computeGaps([...baseItems, ...mined], {
    languageCode: targetLanguage,
    paradigmMisses,
    // Only a base card can be a gap. The miners' sentences count as uses, never as unused words.
    gapIds: new Set(baseItems.map((item) => item.id)),
  });
  recordStep(run, {
    step: "gaps",
    status: STEP_STATUS.OK,
    counts: {
      in: baseItems.length + mined.length,
      out: gaps.neverUsed.length + gaps.underExampled.length + (gaps.paradigm?.length ?? 0),
    },
    artifact: write(unitDir, "candidates/gaps.json", gaps),
  });

  const fills = pass(() => impl.authorGapFills({ chapterFilePath, gaps, ...shared }));
  unteachable.push(...fills.value.unteachable);
  recordStep(run, {
    step: "gap-author",
    role: "gapAuthor",
    status: STEP_STATUS.OK,
    durationMs: fills.durationMs,
    counts: {
      in: gaps.neverUsed.length + gaps.underExampled.length,
      out: fills.value.items.length,
    },
    artifact: write(unitDir, "candidates/gap-fills.json", fills.value),
  });
  // Enforced HERE, after the artifact is on disk, so a rejected response can be read rather than
  // only counted. A gap left silently is still indistinguishable from one that was filled, so this
  // still stops the phase.
  assertGapsAddressed(gaps, { items: fills.value.items, unfillable: fills.value.unfillable });

  // --- the inventive author, last, and the only capped role ------------------------------------
  const existing = [...mined, ...fills.value.items];
  const invented = pass(() => impl.authorInventedPractice({ existingItems: existing, ...shared }));
  unteachable.push(...invented.value.unteachable);
  recordStep(run, {
    step: "inventive-author",
    role: "inventiveAuthor",
    status: STEP_STATUS.OK,
    durationMs: invented.durationMs,
    counts: { in: existing.length, out: invented.value.items.length },
    artifact: write(unitDir, "candidates/invented.json", invented.value),
  });

  // --- merge and freeze the baseline -----------------------------------------------------------
  const merged = reconcile(
    [
      exercises.value.items,
      drills.value.items,
      examples.value.items,
      fills.value.items,
      invented.value.items,
    ],
    { languageCode: targetLanguage },
  );
  recordStep(run, {
    step: "reconcile",
    // A field an agent volunteered that the corpus has no home for. Recorded on the step rather
    // than discarded in silence, so the next person can decide whether the prompt should stop
    // asking for it or the schema should grow a place for it.
    reason: reconcileReason(merged),
    status: STEP_STATUS.OK,
    counts: { in: existing.length + invented.value.items.length, out: merged.items.length },
    // NOT corpus.json: neither deduplicator has cut from this yet. See the header.
    artifact: write(unitDir, RECONCILED_FILE, { items: merged.items }),
  });

  writeSnapshot(unitDir, { phase: "extras", items: merged.items, provenance: merged.provenance });
  recordStep(run, {
    step: "snapshot",
    status: STEP_STATUS.OK,
    counts: { out: merged.items.length },
    artifact: "as-generated.json",
  });

  // --- the deduplicator, last, on the finished corpus and after the baseline -------------------
  // Five authoring roles feed this phase and three of them mine the same chapter, so two miners
  // returning one sentence is the normal case rather than the unlucky one.
  const dedup = pass(() =>
    impl.deduplicateCorpus({
      items: merged.items,
      targetLanguage,
      languageCode: targetLanguage,
      ...(agents.runClaude ? { runClaude: agents.runClaude } : {}),
    }),
  );
  recordStep(run, {
    step: "semantic-dedup",
    role: "semanticDeduplicator",
    reason: unansweredReason(
      dedup.value.unaccounted,
      "look-alike group(s) got no usable verdict and were left uncut",
      `"unaccounted" in ${DEDUP_FILE}`,
    ),
    status: STEP_STATUS.OK,
    durationMs: dedup.durationMs,
    counts: { in: dedup.value.groups.length, out: dedup.value.excluded.length },
    artifact: write(unitDir, DEDUP_FILE, {
      groups: dedup.value.groups.length,
      skipped: dedup.value.skipped,
      excluded: dedup.value.excluded,
      distinct: dedup.value.distinct,
      unaccounted: dedup.value.unaccounted,
    }),
  });

  // --- prior art, after the within-corpus merge so nothing about-to-be-cut is judged -----------
  const backward = pass(() =>
    impl.deduplicateAgainstEarlier({
      items: merged.items,
      earlierItems: priorItems,
      targetLanguage,
      languageCode: targetLanguage,
      ...(agents.runClaude ? { runClaude: agents.runClaude } : {}),
    }),
  );
  recordStep(run, {
    step: "backward-dedup",
    role: "backwardDeduplicator",
    reason: unansweredReason(
      backward.value.unaccounted,
      "candidate(s) got no usable verdict and were left unflagged",
      `"unaccounted" in ${BACKWARD_FILE}`,
    ),
    status: STEP_STATUS.OK,
    durationMs: backward.durationMs,
    counts: { in: backward.value.candidates.length, out: backward.value.flagged.length },
    artifact: write(unitDir, BACKWARD_FILE, {
      priorItems: priorItems.length,
      candidates: backward.value.candidates.length,
      skipped: backward.value.skipped,
      flagged: backward.value.flagged,
      cleared: backward.value.cleared,
      unaccounted: backward.value.unaccounted,
    }),
  });

  finishRun(run, now ? { now } : {});
  const verdict = verifyRun(run, { unitDir, requiredSteps: REQUIRED_STEPS });

  // THE ONLY WRITE OF corpus.json, after both deduplicators and after the report has verified. A
  // run that does not verify writes none: the caller prints the problems and stops, and there is
  // then nothing for `prepare` to pick up by mistake.
  if (verdict.ok) {
    const corpus = {
      meta: {
        targetLanguage,
        sourceType: "epub",
        reviewed: false,
        ...(meta?.unit ?? {}),
        phase: "extras",
      },
      items: merged.items,
    };
    writeFileAtomic(join(unitDir, "corpus.json"), `${JSON.stringify(corpus, null, 2)}\n`);
  }

  return {
    run,
    verdict,
    dedup: dedup.value,
    backward: backward.value,
    items: merged.items,
    provenance: merged.provenance,
    senseCollisions: merged.senseCollisions,
    gaps,
    unfillable: fills.value.unfillable,
    reinvented: invented.value.reinvented,
    allowance: invented.value.allowance,
    unteachable,
  };
}

/**
 * runExtrasPhase, with every agent call inside it teeing its raw response into the unit's
 * `agent-logs/` directory.
 *
 * The wrapper is here rather than inside the body so the logging scope is exactly the phase: it is
 * restored on the way out even when the phase throws, which is the run whose transcript is most
 * worth having.
 */
export function runExtrasPhase(options = {}) {
  const dir = options.unitDir ? logDirFor(options.unitDir) : null;
  return withRunLogDir(dir, () => runExtrasPhaseInner(options));
}
