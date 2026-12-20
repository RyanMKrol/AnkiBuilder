// Phase 1 as `assemble`'s extraction step.
//
// WHY THIS SEAM EXISTS AT ALL. v2 replaces ONE thing about an EPUB build: how a chapter becomes a
// list of candidate items. Everything `assemble` does around that step survives unchanged and is
// wanted unchanged — registering the book, the cached whole-book conventions, extracting the
// chapter's bytes, stamping the unit's identity, the backward dedup against what the book already
// taught, the forward flags for vocabulary a later chapter introduces, the pedagogical sort, the
// pass ledger, the run claim, and the automatic chaining into `prepare`. That list is most of the
// build, every item on it has been got wrong at least once, and the order it runs in is load-bearing.
//
// So phase 1 is wired in AS the extraction step rather than around it. `assemble --extraction phase`
// substitutes `runBasePhase` for `assembleCorpusFromChapter` and changes nothing else. The
// alternative was to re-implement the surrounding order inside the phase script, which is the risk
// without the reward: a second copy of a sequence whose whole value is that this one is proven.
//
// WHAT THE PHASE OWNS AND WHAT IT DOES NOT. The phase produces candidate items and the artifacts
// that justify them (per-image verdicts, the adversary's coverage diff, the as-generated snapshot).
// It knows nothing about the book those items belong to. `assemble` stamps epubHash, chapterNumber
// and chapterLabel afterwards, exactly as it does for a v1 extraction.
//
// WHY A RE-RUN REUSES INSTEAD OF RE-SPENDING. `assemble` is this project's resume command: re-running
// it on a half-built lesson is the documented recovery, and it already reuses an existing
// corpus.json. The phase has to behave the same way or recovery costs seven agent calls every time.
//
// WHAT COUNTS AS FINISHED, AND WHAT HAPPENS WHEN IT IS NOT. `basePhaseReentry` decides, and the rule
// is there. In short: a phase is reused only when its run report is closed and verifies and the
// phase corpus is on disk, and both of those are written after the last step. A phase that stopped
// early is run again from the start, never continued. `writeSnapshot` refuses to overwrite, on
// purpose, so the leftover snapshot is removed first and by name: it is the baseline of a corpus
// nobody reviewed. That removal is refused when the unit has cards or a reviewed corpus, because
// there the snapshot may be a baseline a review was made against.

import { readFileSync } from "fs";
import { basename, dirname, join } from "path";
import { PHASE_CORPUS_FILE, basePhaseReentry, runBasePhase } from "../agents/basePhase.js";
import { clearUnfinishedRun } from "../agents/runReport.js";
import { loadBookHints } from "./epubLibrary.js";
import { loadEarlierUnitItems } from "../cards/earlierUnits.js";

/**
 * Runs phase 1 into `unitDir` and returns its corpus in `assemble`'s shape.
 *
 * `runPhase` is injectable for the same reason every model-calling collaborator in this codebase is:
 * so the seam is exercisable without spawning anything.
 */
export function extractBaseCorpus({
  unitDir,
  chapterFilePath,
  chapterHtml,
  targetLanguage,
  epubHash,
  chapterNumber,
  log = () => {},
  runPhase = runBasePhase,
} = {}) {
  // The PHASE's own output, not corpus.json. Reusing from corpus.json meant reading a file assemble
  // also writes, so "phase 1 already ran" and "assemble already finished" were the same question
  // asked of one filename.
  const corpusPath = join(unitDir, PHASE_CORPUS_FILE);
  const reentry = basePhaseReentry(unitDir);
  if (reentry.action === "reuse") {
    const existing = JSON.parse(readFileSync(corpusPath, "utf-8"));
    log(
      `phase 1 already finished for this unit (its run report verifies): reusing its ` +
        `${existing.items.length} item(s) rather than re-spending seven agent calls`,
    );
    return existing;
  }
  if (reentry.action === "refuse") {
    throw new Error(
      `phase 1 did not finish in ${unitDir} (${reentry.reason}), and the unit ${reentry.held}. ` +
        `Running the phase again means removing ${reentry.leftovers.join(", ")}, and that is ` +
        `refused here: the snapshot may be the baseline a review was made against. Nothing was ` +
        `removed. If corpus.json is missing by accident, restore it with ` +
        `"git restore ${join(unitDir, "corpus.json")}" and re-run assemble, which then reuses it and ` +
        `never runs the phase. To rebuild this lesson from nothing, move its cards.json and ` +
        `corpus.json out of the unit yourself first, then re-run assemble with --run ${unitDir}.`,
    );
  }
  if (reentry.action === "clean") {
    log(`phase 1 did not finish in this unit (${reentry.reason}): running it again from the start`);
    for (const file of clearUnfinishedRun(unitDir, reentry.leftovers)) {
      log(`  removed ${file}, left by the unfinished run`);
    }
  }

  const hints = epubHash ? loadBookHints(epubHash) : {};
  // Every earlier unit of this collection, base and extras, for the phase's backward judge. This
  // was never passed, so on Lessons 17 to 20 the judge ran against ZERO prior cards: every
  // candidates/backward.json reads `priorItems: 0`. The v1 string matcher in `assemble` still
  // flagged exact repeats of BASE cards, which hid it, but it reads the dedup library, and the
  // library cannot hold an extras unit. So an exact repeat of an extras card, and every near miss,
  // went through: Lesson 20 re-carded ごふん and じゅっぷん, already live in Lesson 3's extras.
  // `chapterNumber` places this unit in the BOOK (spine), which is what "earlier" means; on a first
  // build the unit has no cards.json to read it from.
  const priorItems = loadEarlierUnitItems(dirname(unitDir), basename(unitDir), { chapterNumber });
  log(`[phase:base] backward dedup reads ${priorItems.length} card(s) from earlier units`);
  const result = runPhase({
    unitDir,
    chapterFilePath,
    chapterHtml: chapterHtml ?? readFileSync(chapterFilePath, "utf-8"),
    targetLanguage,
    meta: { hints },
    priorItems,
  });

  for (const step of result.run.steps) {
    const counts = step.counts ? ` (${step.counts.in ?? "-"} → ${step.counts.out ?? "-"})` : "";
    log(`[phase:base] ${step.status === "ok" ? "·" : "!"} ${step.step}${counts}`);
  }
  // What a step had to say about itself though it finished: a repair, a skipped step, a role that
  // left answers out. These were in run-report.json and nowhere on screen.
  for (const note of result.verdict.notes ?? []) log(`[phase:base] note: ${note}`);
  if (!result.verdict.ok) {
    // Artifact-based verification, and it is the only kind that means anything here: a step can
    // return cheerfully having written nothing, and the next thing to look at this unit is a human.
    throw new Error(
      `phase 1 did not verify: ${result.verdict.problems.join("; ")}. The unit is left as it is so ` +
        `the artifacts can be read.`,
    );
  }
  if (result.gaps?.counts?.gaps > 0) {
    log(
      `[phase:base] the coverage adversary found ${result.gaps.counts.gaps} item(s) the corpus does ` +
        `not have — read candidates/coverage.json before the review`,
    );
  }

  // The phase wrote its corpus as its last act, after verifying. Read it back rather than rebuilding
  // it from `result`, so what assemble carries forward is exactly what the artifact says.
  return JSON.parse(readFileSync(corpusPath, "utf-8"));
}
