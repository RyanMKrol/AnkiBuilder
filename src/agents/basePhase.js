// Phase 1: a chapter to a reviewable base-vocabulary corpus, as one ordered script.
//
// THE STEPS ARE DATA, and that is the point rather than a style. A step in a script always runs; an
// agent deciding for itself whether to do something does not. So the order lives in BASE_PHASE_STEPS
// where a test can assert it, `runBasePhase` walks it, and removing a step is a visible edit to a
// list rather than a path someone did not take.
//
// WHAT THE ORDER ENCODES. Three of the constraints are real and were got wrong somewhere before:
//
//   - the deterministic steps come first, because every agent is fed by one of them. Scripts supply
//     raw material; agents judge. No agent here is handed a selector or a filter.
//   - the reconciler runs after all three specialists and before the snapshot, because the snapshot
//     is the pre-review baseline and a baseline taken mid-merge is not one.
//   - the adversary is fed the chapter, never the corpus, and runs after the merge so its diff has
//     something to compare against. The comparison happens in code afterwards, and the prompt has
//     nowhere to put the corpus even if the order changed.
//   - the deduplicator runs LAST, and after the snapshot. It is the only role that can remove a
//     card, so it acts on the finished set rather than a partial one; and running it after the
//     baseline is taken is what lets the learning pass see what it cut. Before the snapshot, its
//     work would be invisible to the one mechanism built to audit what happens to a corpus between
//     generation and review.
//
// EVERY STEP IS VERIFIED BY ITS ARTIFACT, not by its return value. `verifyRun` re-reads the files at
// the end, so a step that returned cheerfully and wrote nothing is caught here rather than at a
// review gate.

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "../util/atomicWrite.js";
import { parseTables, annotateWithHints } from "../corpus/chapterTables.js";
import { parseSections } from "../corpus/chapterOutline.js";
import { bookProfile } from "../corpus/bookProfile.js";
import { resolveChapterImages } from "../corpus/chapterImages.js";
import { resolveBookReferences } from "../corpus/bookReferences.js";
import { judgeTables } from "./tableSpecialist.js";
import { readChapter } from "./chapterReader.js";
import { judgeImages } from "./imageSpecialist.js";
import { reconcile, reconcileReason, normalizeForCorpus } from "../cards/unionReconciler.js";
import { assignSourceOrder } from "../cards/sourceOrder.js";
import {
  enumerateChapter,
  findGaps,
  buildCoverageArtifact,
  COVERAGE_FILE,
} from "./coverageAdversary.js";
import { writeVerdicts } from "./imageVerdicts.js";
import { fillCoverageGaps, GAP_FILLS_FILE, ROLE_ID as GAP_FILLER_ROLE } from "./gapFiller.js";
import { missingCarriedForms } from "../cards/carriedForms.js";
import { writeSnapshot, SNAPSHOT_FILE } from "./snapshot.js";
import { deduplicateCorpus, DEDUP_FILE } from "./semanticDeduplicator.js";
import { deduplicateAgainstEarlier, BACKWARD_FILE } from "./backwardDeduplicator.js";
import { logDirFor, withRunLogDir } from "./runLog.js";
import {
  startRun,
  recordStep,
  finishRun,
  verifyRun,
  finishedRun,
  unansweredReason,
  reviewedWorkIn,
  RUN_REPORT_FILE,
  STEP_STATUS,
} from "./runReport.js";

/**
 * The phase, in order. `kind` says who does the work; `artifact` is what the step must leave behind
 * for `verifyRun` to check, relative to the unit dir.
 */
/**
 * Where phase 1 leaves its merged items.
 *
 * NOT `corpus.json`. That file has exactly one writer -- `assemble`, after it stamps the unit's
 * identity and runs the backward dedup, the forward flags and the pedagogical sort -- and it used to
 * have two. A crash between them left a corpus with no `epubHash`, `chapterNumber` or `chapterLabel`
 * that a re-run read as finished, and the deck path comes from `chapterLabel`, so the lesson would
 * have been built and shipped somewhere wrong. `resume` could not tell either: it reads the pass
 * ledger, and a crash before the stamping writes none.
 *
 * With one writer, "is this corpus finished?" is answered by the filename.
 *
 * AND IT IS WRITTEN ONCE, LAST. The reconcile step used to write this file too, before the gap
 * filler and both deduplicators, and the end of the phase rewrote it. A dedup that threw in between
 * left the reconcile-time contents under the final name, and a re-run reused them as the finished
 * corpus. Now the reconcile step writes `RECONCILED_FILE` instead, and this name is written in one
 * place: the end of `runBasePhaseInner`, after the report is closed and has verified.
 */
export const PHASE_CORPUS_FILE = "phase-corpus.json";

/**
 * What the reconcile step leaves behind: the merge of the three specialists, before the gap filler
 * adds to it and before either deduplicator cuts from it. A record of that step, never the corpus.
 */
export const RECONCILED_FILE = "candidates/reconciled.json";

export const BASE_PHASE_STEPS = Object.freeze([
  { id: "tables", kind: "deterministic", artifact: "candidates/tables-raw.json" },
  { id: "sections", kind: "deterministic", artifact: "candidates/sections.json" },
  { id: "images", kind: "deterministic", artifact: "candidates/images-raw.json" },
  { id: "references", kind: "deterministic", artifact: "candidates/references.json" },
  {
    id: "table-specialist",
    kind: "agent",
    role: "tableSpecialist",
    artifact: "candidates/tables.json",
  },
  {
    id: "chapter-reader",
    kind: "agent",
    role: "chapterReader",
    artifact: "candidates/chapter.json",
  },
  {
    id: "image-specialist",
    kind: "agent",
    role: "imageSpecialist",
    artifact: "candidates/images.json",
  },
  { id: "reconcile", kind: "deterministic", artifact: RECONCILED_FILE },
  { id: "coverage-adversary", kind: "agent", role: "coverageAdversary", artifact: COVERAGE_FILE },
  { id: "gap-filler", kind: "agent", role: "gapFiller", artifact: GAP_FILLS_FILE },
  { id: "snapshot", kind: "deterministic", artifact: "as-generated.json" },
  { id: "semantic-dedup", kind: "agent", role: "semanticDeduplicator", artifact: DEDUP_FILE },
  {
    id: "backward-dedup",
    kind: "agent",
    role: "backwardDeduplicator",
    artifact: BACKWARD_FILE,
  },
]);

/** Steps `verifyRun` insists on. Every one of them: none of these is optional. */
export const REQUIRED_STEPS = Object.freeze(BASE_PHASE_STEPS.map((s) => s.id));

function writeArtifact(unitDir, relative, body) {
  const path = join(unitDir, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
  return path;
}

/**
 * Runs phase 1 for one chapter into `unitDir`.
 *
 * Every model-calling collaborator is injectable, so the whole phase is exercisable without spawning
 * anything. That is the v1 idiom and it is what makes an ordering bug cost a test run rather than a
 * paid build.
 */
function runBasePhaseInner({
  unitDir,
  chapterFilePath,
  chapterHtml,
  targetLanguage,
  meta = null,
  // Every earlier unit's shipping items, base and extras alike. The backward judge compares against
  // them, and the chapter reader and the gap filler are told which words they teach
  // (src/agents/knownWords.js). The coverage adversary is told nothing.
  priorItems = [],
  agents = {},
  now,
} = {}) {
  const run = startRun({ phase: "base", unitDir, ...(now ? { now } : {}) });
  const impl = {
    judgeTables,
    readChapter,
    judgeImages,
    enumerateChapter,
    fillCoverageGaps,
    deduplicateCorpus,
    deduplicateAgainstEarlier,
    ...agents,
  };

  const timed = (fn) => {
    const started = Date.now();
    const value = fn();
    return { value, durationMs: Date.now() - started };
  };

  // --- deterministic: raw material -----------------------------------------------------------
  const hints = meta?.hints ?? {};
  const tables = annotateWithHints(parseTables(chapterHtml), {
    vocabularyTableClass: hints.vocabularyTableClass ?? null,
  });
  recordStep(run, {
    step: "tables",
    status: STEP_STATUS.OK,
    counts: { out: tables.length },
    artifact: writeRelative(unitDir, "candidates/tables-raw.json", tables),
  });

  // Headings plus the section names the book profile says it prints as plain text.
  const sections = parseSections(chapterHtml, bookProfile(meta));
  recordStep(run, {
    step: "sections",
    status: STEP_STATUS.OK,
    counts: { out: sections.length },
    artifact: writeRelative(unitDir, "candidates/sections.json", sections),
  });

  const images = resolveChapterImages(chapterFilePath, chapterHtml);
  recordStep(run, {
    step: "images",
    status: STEP_STATUS.OK,
    counts: { out: images.length },
    artifact: writeRelative(unitDir, "candidates/images-raw.json", images),
  });

  // Pages the chapter sends the learner to elsewhere in the same book ("see the appendix, pp. 244,
  // 245"). Their text goes to every reader of the chapter, and their tables and images join the
  // chapter's own, marked `referencedFrom`, so the specialists judge them the same way and the image
  // verdicts (which the extras phase reads as figures) carry them too. src/corpus/bookReferences.js.
  const references = resolveBookReferences({ chapterFilePath, chapterHtml });
  const referencedImages = references.followed.flatMap((page) =>
    page.images.map((image) => ({ ...image, referencedFrom: `page ${page.page}` })),
  );
  const ownImagePaths = new Set(images.map((i) => i.path));
  const allImages = [...images, ...referencedImages.filter((i) => !ownImagePaths.has(i.path))];
  const allTables = [
    ...tables,
    ...references.followed.flatMap((page) =>
      annotateWithHints(page.tables, {
        vocabularyTableClass: hints.vocabularyTableClass ?? null,
      }).map((table) => ({ ...table, referencedFrom: `page ${page.page}` })),
    ),
  ].map((table, index) => ({ ...table, index }));
  recordStep(run, {
    step: "references",
    reason: references.counts.unresolved
      ? `${references.counts.unresolved} referenced page(s) not found in the book's chapter cache`
      : null,
    status: STEP_STATUS.OK,
    counts: { in: references.counts.references, out: references.counts.followed },
    artifact: writeRelative(unitDir, "candidates/references.json", references),
  });

  // --- agents: judgement ---------------------------------------------------------------------
  const tableResult = timed(() =>
    impl.judgeTables({ tables: allTables, targetLanguage, meta, runClaude: agents.runClaude }),
  );
  recordStep(run, {
    step: "table-specialist",
    // A table/section it named that it was not given: recorded, never fatal.
    reason: tableResult.value.unaskedFor?.length
      ? `reported ${tableResult.value.unaskedFor.length} it was not given: ${tableResult.value.unaskedFor.join(", ")}`
      : null,
    role: "tableSpecialist",
    status: STEP_STATUS.OK,
    durationMs: tableResult.durationMs,
    counts: { in: allTables.length, out: tableResult.value.items.length },
    artifact: writeRelative(unitDir, "candidates/tables.json", tableResult.value),
  });

  const readerResult = timed(() =>
    impl.readChapter({
      chapterFilePath,
      sections,
      targetLanguage,
      meta,
      references,
      priorItems,
      runClaude: agents.runClaude,
    }),
  );
  recordStep(run, {
    step: "chapter-reader",
    // A table/section it named that it was not given: recorded, never fatal.
    reason: readerResult.value.unaskedFor?.length
      ? `reported ${readerResult.value.unaskedFor.length} it was not given: ${readerResult.value.unaskedFor.join(", ")}`
      : null,
    role: "chapterReader",
    status: STEP_STATUS.OK,
    durationMs: readerResult.durationMs,
    counts: { in: sections.length, out: readerResult.value.items.length },
    artifact: writeRelative(unitDir, "candidates/chapter.json", readerResult.value),
  });

  const imageResult = timed(() =>
    impl.judgeImages({ images: allImages, targetLanguage, meta, runClaude: agents.runClaude }),
  );
  writeVerdicts(unitDir, imageResult.value.verdicts);
  recordStep(run, {
    step: "image-specialist",
    role: "imageSpecialist",
    status: STEP_STATUS.OK,
    durationMs: imageResult.durationMs,
    counts: { in: allImages.length, out: imageResult.value.items.length },
    artifact: writeRelative(unitDir, "candidates/images.json", imageResult.value),
  });

  // --- deterministic: merge, then freeze the baseline -----------------------------------------
  const merged = reconcile(
    [tableResult.value.items, readerResult.value.items, imageResult.value.items],
    { languageCode: targetLanguage },
  );
  recordStep(run, {
    step: "reconcile",
    // A field an agent volunteered that the corpus has no home for. Recorded on the step rather
    // than discarded in silence, so the next person can decide whether the prompt should stop
    // asking for it or the schema should grow a place for it.
    reason: reconcileReason(merged),
    status: STEP_STATUS.OK,
    counts: {
      in:
        tableResult.value.items.length +
        readerResult.value.items.length +
        imageResult.value.items.length,
      out: merged.items.length,
    },
    // NOT the phase corpus: see RECONCILED_FILE. The gap filler has not added to this yet and
    // neither deduplicator has cut from it.
    artifact: writeRelative(unitDir, RECONCILED_FILE, { items: merged.items }),
  });

  // --- the adversary: enumerate independently, diff in code -----------------------------------
  const adversary = timed(() =>
    impl.enumerateChapter({
      chapterFilePath,
      imagePaths: allImages.map((i) => i.path),
      targetLanguage,
      references,
      // A count, not the corpus: it decides whether an empty enumeration is believable and goes
      // nowhere near the prompt. See `readEnumeration`.
      corpusSize: merged.items.length,
      // The book's section names and notation: structure, not content, so the adversary's reading
      // stays independent of what the other roles found.
      profile: bookProfile(meta),
      runClaude: agents.runClaude,
    }),
  );
  const gaps = findGaps(adversary.value.items, merged.items, { languageCode: targetLanguage });
  recordStep(run, {
    step: "coverage-adversary",
    role: "coverageAdversary",
    status: STEP_STATUS.OK,
    durationMs: adversary.durationMs,
    counts: { in: merged.items.length, out: gaps.counts.gaps },
    artifact: writeRelative(
      unitDir,
      COVERAGE_FILE,
      buildCoverageArtifact({ coverage: adversary.value.coverage, gaps }),
    ),
  });

  // --- the gap filler: ACT on that diff, rather than writing it down ---------------------------
  //
  // The adversary's findings used to end here, in a file nothing opened. Its gaps are evidence, not
  // suggestions: another reader found them in the chapter and a set operation confirmed the corpus
  // lacks them. So they are filled, and what is declined says why.
  //
  // The carried forms ride along: a form an EARLIER lesson taught (the dictionary form, from Lesson
  // 15 of Busy People) that a verb in this chapter does not have yet. The chapter never prints it, so
  // the adversary cannot find it; arithmetic over the cards can (src/cards/carriedForms.js).
  const carried = missingCarriedForms(merged.items, { priorItems, languageCode: targetLanguage });
  const fills = timed(() =>
    impl.fillCoverageGaps({
      gaps: [...gaps.gaps, ...(carried ?? [])],
      items: merged.items,
      chapterFilePath,
      targetLanguage,
      references,
      priorItems,
      profile: bookProfile(meta),
      runClaude: agents.runClaude,
    }),
  );
  // THE SAME REPAIRS THE RECONCILER MAKES, because these cards join the corpus after it has run.
  // They used to be pushed on as the filler wrote them. The filler is shown the corpus's targets and
  // English but not its ids, and nothing checks its categories, so an id it reused or a category off
  // the list went all the way to `assemble`: the category died at validateCorpus after seven agent
  // calls, and the duplicate id was not caught at all. A duplicate id here also overwrote the
  // existing card's provenance entry, crediting the filler with a card a specialist found.
  const takenIds = new Set(merged.items.map((i) => i.id));
  const fillRepairs = { droppedFields: new Set(), recategorized: [], renamed: [] };
  const filled = [];
  for (const raw of fills.value.items) {
    // `fillsGap` is this role's own bookkeeping, kept in coverage-fills.json below. Taken off by
    // name, like `producedBy`, so it is not reported as a surprise field on every run.
    const { fillsGap, ...candidate } = raw;
    const fixed = normalizeForCorpus(candidate, takenIds);
    for (const field of fixed.dropped) fillRepairs.droppedFields.add(field);
    if (fixed.recategorized) fillRepairs.recategorized.push(fixed.recategorized);
    if (fixed.item.id !== raw.id) fillRepairs.renamed.push({ from: raw.id, to: fixed.item.id });
    merged.items.push(fixed.item);
    merged.provenance[fixed.item.id] = [GAP_FILLER_ROLE];
    filled.push({ id: fixed.item.id, target: fixed.item.target, fillsGap });
  }
  recordStep(run, {
    step: "gap-filler",
    role: "gapFiller",
    // What was repaired on the way in, in the reconcile step's own words, plus the ids that had to
    // change and the gaps left unanswered. Null when there is nothing to say.
    reason:
      [
        reconcileReason({
          droppedFields: [...fillRepairs.droppedFields].sort(),
          recategorized: fillRepairs.recategorized,
        }),
        fillRepairs.renamed.length
          ? `renamed ${fillRepairs.renamed.length} id(s) that were missing or already taken: ` +
            fillRepairs.renamed.map((r) => `${r.from ?? "(none)"} to ${r.to}`).join(", ")
          : null,
        // A gap the filler neither filled nor declined is a card that silently does not get made.
        unansweredReason(
          fills.value.unfilled,
          "gap(s) were neither filled nor declined",
          `"unfilled" in ${GAP_FILLS_FILE}`,
        ),
      ]
        .filter(Boolean)
        .join("; ") || null,
    status: STEP_STATUS.OK,
    durationMs: fills.durationMs,
    counts: { in: gaps.counts.gaps + (carried?.length ?? 0), out: fills.value.items.length },
    artifact: writeRelative(unitDir, GAP_FILLS_FILE, {
      gaps: gaps.counts.gaps,
      carriedForms: carried === null ? null : carried.map((g) => g.target),
      skipped: fills.value.skipped,
      // The ids as they are in the corpus, after any rename, so this file can be read against it.
      filled,
      declined: fills.value.declined,
      unfilled: fills.value.unfilled,
    }),
  });

  // --- the baseline, AFTER everything that adds and BEFORE anything that removes ---------------
  //
  // That is the rule the snapshot encodes, and both halves matter. It is the pre-review baseline the
  // learning pass diffs against, so a card added after it would look like the reviewer added it, and
  // an exclusion made before it would be invisible. Producing happens above this line; pruning
  // happens below it.
  writeSnapshot(unitDir, {
    phase: "base",
    items: merged.items,
    provenance: merged.provenance,
  });
  recordStep(run, {
    step: "snapshot",
    status: STEP_STATUS.OK,
    counts: { out: merged.items.length },
    artifact: "as-generated.json",
  });

  // --- the deduplicator, last, on the finished corpus and after the baseline -------------------
  const dedup = timed(() =>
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
    artifact: writeRelative(unitDir, DEDUP_FILE, {
      groups: dedup.value.groups.length,
      skipped: dedup.value.skipped,
      excluded: dedup.value.excluded,
      distinct: dedup.value.distinct,
      unaccounted: dedup.value.unaccounted,
    }),
  });

  // --- prior art, after the within-corpus merge so nothing about-to-be-cut is judged -----------
  const backward = timed(() =>
    impl.deduplicateAgainstEarlier({
      items: merged.items,
      earlierItems: priorItems,
      targetLanguage,
      languageCode: targetLanguage,
      // `assemble` runs the v1 string matcher after this phase and flags exact repeats itself.
      skipExactMatches: true,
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
    artifact: writeRelative(unitDir, BACKWARD_FILE, {
      priorItems: priorItems.length,
      candidates: backward.value.candidates.length,
      skipped: backward.value.skipped,
      flagged: backward.value.flagged,
      cleared: backward.value.cleared,
      unaccounted: backward.value.unaccounted,
    }),
  });

  // Where each card's word sits in the chapter, so a review can be read alongside the book. The
  // stored order stays pedagogical and is what reaches the deck; this is a second, independent
  // answer the review view sorts by. Stamped here because it is the last point still holding the
  // chapter text.
  const positions = assignSourceOrder(merged.items, chapterHtml, { languageCode: targetLanguage });
  for (const item of merged.items) {
    const at = positions.get(item.id);
    if (typeof at === "number") item.sourceOrder = at;
  }

  finishRun(run, now ? { now } : {});
  const verdict = verifyRun(run, { unitDir, requiredSteps: REQUIRED_STEPS });

  // THE ONLY WRITE OF THE PHASE CORPUS, and it comes after the report is closed and has verified.
  // So the file's presence means every step ran and left its artifact, and a phase that threw
  // anywhere above leaves no file under this name at all. A run that does not verify writes none
  // either: the caller reports the problems, and the next run starts the phase again.
  //
  // The SNAPSHOT is not rewritten: it was taken before the deduplicators ran, on purpose.
  if (verdict.ok) {
    const corpus = {
      meta: {
        targetLanguage,
        sourceType: "epub",
        reviewed: false,
        ...(meta?.unit ?? {}),
        phase: "base",
      },
      items: merged.items,
    };
    writeFileAtomic(join(unitDir, PHASE_CORPUS_FILE), `${JSON.stringify(corpus, null, 2)}\n`);
  }

  return {
    run,
    verdict,
    dedup: dedup.value,
    backward: backward.value,
    fills: fills.value,
    items: merged.items,
    provenance: merged.provenance,
    senseCollisions: merged.senseCollisions,
    gaps,
    unreadable: imageResult.value.verdicts.filter((v) => v.verdict === "unreadable"),
  };
}

function writeRelative(unitDir, relative, body) {
  writeArtifact(unitDir, relative, body);
  return relative;
}

/**
 * What an unfinished phase 1 can leave in a unit, and so what a re-run removes first.
 *
 * The snapshot is on the list because `writeSnapshot` refuses a second write, and it is safe to
 * remove here for a reason worth stating: a snapshot from a phase that never finished is not a
 * baseline anyone reviewed against. The report and the phase corpus are on it because a stale copy of
 * either beside a fresh partial run is exactly the state that reads as finished.
 */
export const BASE_PHASE_LEFTOVERS = Object.freeze([
  SNAPSHOT_FILE,
  RUN_REPORT_FILE,
  PHASE_CORPUS_FILE,
  RECONCILED_FILE,
]);

/**
 * What to do about phase 1 in a unit that may already hold some of it. Reads the disk and changes
 * nothing; `extractBaseCorpus` acts on the answer.
 *
 *   reuse    the phase finished: its report is closed and verifies, and the phase corpus is there
 *   run      nothing of the phase is here
 *   clean    an unfinished run left `leftovers`; remove them and run the phase from the start
 *   refuse   an unfinished run left `leftovers`, but the unit holds reviewed work (`held`), so
 *            nothing may be removed and a person has to decide
 *
 * FINISHED IS THE REPORT AND THE CORPUS TOGETHER. The corpus alone would do for a unit built by this
 * code, since it is written last. The report is asked as well because a unit that failed before
 * that was true can hold a reconcile-time `phase-corpus.json`, and no failed run has ever left a
 * report.
 */
export function basePhaseReentry(unitDir) {
  const report = finishedRun(unitDir, { phase: "base", requiredSteps: REQUIRED_STEPS });
  const hasCorpus = existsSync(join(unitDir, PHASE_CORPUS_FILE));
  if (report.finished && hasCorpus) {
    return { action: "reuse", leftovers: [], reason: null, held: null };
  }
  const leftovers = BASE_PHASE_LEFTOVERS.filter((file) => existsSync(join(unitDir, file)));
  if (!leftovers.length) return { action: "run", leftovers, reason: null, held: null };
  const reason = report.finished
    ? `its report verifies but ${PHASE_CORPUS_FILE} was never written`
    : report.problems.join("; ");
  const held = reviewedWorkIn(unitDir);
  return { action: held ? "refuse" : "clean", leftovers, reason, held };
}

/**
 * runBasePhase, with every agent call inside it teeing its raw response into the unit's
 * `agent-logs/` directory.
 *
 * The wrapper is here rather than inside the body so the logging scope is exactly the phase: it is
 * restored on the way out even when the phase throws, which is the run whose transcript is most
 * worth having.
 */
export function runBasePhase(options = {}) {
  const dir = options.unitDir ? logDirFor(options.unitDir) : null;
  return withRunLogDir(dir, () => runBasePhaseInner(options));
}
