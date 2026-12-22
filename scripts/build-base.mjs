#!/usr/bin/env node
// Phase 1: a chapter to a reviewable base-vocabulary corpus, in one command.
//
// Usage:
//   node scripts/build-base.mjs <unitDir> <epubHash> <chapterNumber> [--lang <code>]
//   --lang    only for a unit outside a collection that declares its language
//   --dry     print the ordered steps and what each would write, and spend nothing
//
// The steps live in src/agents/basePhase.js as DATA, and this file only drives them. That split is
// deliberate: an ordering constraint that lives in a script is a constraint nothing can assert, and
// three of the constraints here are load-bearing (raw material before judgement, the merge before
// the snapshot, the adversary last and never shown the corpus).
//
// WHAT IT IS FOR. Running phase 1 on its own, to look at what the agents produce. It is NOT how a
// lesson is built: `anki-builder assemble` runs this same phase as its extraction step and then does
// everything a reviewable unit also needs (the unit's identity, the forward flags, the sort,
// corpus.json, prepare). This script stops at phase-corpus.json, and says so when it finishes.
//
// ⚠️ It SPENDS: seven agent steps, one of them pinned to a higher effort. --dry first.
import { existsSync, readFileSync, mkdirSync } from "fs";
import { dirname, resolve } from "path";
import {
  chapterCachePath,
  chapterRangeCachePath,
  loadBookHints,
  loadPhaseBookMeta,
} from "../src/corpus/epubLibrary.js";
import { BASE_PHASE_STEPS, runBasePhase } from "../src/agents/basePhase.js";
import { bookProfile, unconfirmedProfileWarning } from "../src/corpus/bookProfile.js";
import { basePhaseReentry, PHASE_CORPUS_FILE } from "../src/agents/basePhase.js";
import { clearUnfinishedRun, reviewedWorkIn } from "../src/agents/runReport.js";
import { loadEarlierUnitItems } from "../src/cards/earlierUnits.js";
import { ROLES } from "../src/agents/roles.js";
import { assertSpeakingSourceHash } from "../src/remaster/speakingSource.js";
import { assertCollectionKind } from "../src/cli/outputPaths.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";
import { settleScriptLanguage } from "../src/cli/scriptLanguage.js";

const argv = process.argv.slice(2);
// An unknown flag stops the run here. `--dry-run` used to match nothing and build for real.
const { positional } = checkScriptArgs(argv, {
  script: import.meta.url,
  flags: ["--dry"],
  valueFlags: ["--lang"],
});
const dry = argv.includes("--dry");
const langAt = argv.indexOf("--lang");
const givenLang = langAt === -1 ? null : argv[langAt + 1];

if (positional.length < 3) {
  console.error(
    "usage: build-base.mjs <unitDir> <epubHash> <chapterNumber> [--lang <code>] [--dry]",
  );
  process.exit(1);
}

const [unitDirArg, epubHash, chapterArg] = positional;
const unitDir = resolve(unitDirArg);
let targetLanguage;
try {
  targetLanguage = settleScriptLanguage(givenLang, { collectionDir: dirname(unitDir) });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const chapterNumber = Number(chapterArg);
const lastArg = positional[3] ? Number(positional[3]) : null;
const chapterFilePath =
  lastArg && lastArg > chapterNumber
    ? chapterRangeCachePath(epubHash, chapterNumber, lastArg)
    : chapterCachePath(epubHash, chapterNumber);

if (!existsSync(chapterFilePath)) {
  console.error(
    `chapter not cached at ${chapterFilePath} — it is a free re-inflate of the EPUB, so extract it first`,
  );
  process.exit(2);
}

try {
  // A speaking phase never runs on a reading collection (DECISIONS.md, "A collection is a book plus
  // a deck kind"), nor on a book converted for anything but speaking and listening.
  assertCollectionKind(dirname(unitDir), "speaking-listening");
  assertSpeakingSourceHash(epubHash);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const hints = loadBookHints(epubHash);

// ── what is already in the unit, decided before anything spends ─────────────────────────────────
//
// The same decision `assemble` makes (`basePhaseReentry`), plus one refusal of this script's own:
// it has no business in a unit that already holds reviewed work, where a fresh snapshot would be
// taken for the baseline that review was made against. `--dry` gets the same answer.
const held = reviewedWorkIn(unitDir);
if (held) {
  console.error(
    `${unitDir} ${held}. This script only runs phase 1 into a unit that has not been built. ` +
      `Nothing was run.`,
  );
  process.exit(2);
}
const reentry = basePhaseReentry(unitDir);
if (reentry.action === "reuse") {
  console.log(
    `phase 1 already finished in ${unitDir} (its run report verifies). Nothing to run. ` +
      `Its corpus is ${PHASE_CORPUS_FILE}.`,
  );
  process.exit(0);
}
if (reentry.action === "clean") {
  console.log(
    `an earlier phase 1 run did not finish here (${reentry.reason}). ` +
      `${dry ? `A real run removes ${reentry.leftovers.join(", ")} first` : "Running it again"}.`,
  );
}

if (dry) {
  console.log(`unit:    ${unitDir}`);
  console.log(`chapter: ${chapterFilePath}`);
  console.log(
    `hints:   ${Object.keys(hints).length ? Object.keys(hints).join(", ") : "none recorded"}\n`,
  );
  for (const [i, step] of BASE_PHASE_STEPS.entries()) {
    const role = step.role ? ROLES[step.role] : null;
    const pin = role ? `  [${role.model} / ${role.effort}]` : "";
    console.log(
      `${String(i + 1).padStart(2)}. ${step.id.padEnd(20)} ${step.kind.padEnd(14)} → ${step.artifact}${pin}`,
    );
  }
  const spends = BASE_PHASE_STEPS.filter((s) => s.kind === "agent").length;
  console.log(
    `\n${spends} of ${BASE_PHASE_STEPS.length} steps spend. Re-run without --dry to build.`,
  );
  process.exit(0);
}

if (reentry.action === "clean") {
  for (const file of clearUnfinishedRun(unitDir, reentry.leftovers)) {
    console.log(`  removed ${file}, left by the unfinished run`);
  }
}

{
  const warning = unconfirmedProfileWarning(bookProfile(loadPhaseBookMeta(epubHash)));
  if (warning) console.log(warning);
}
mkdirSync(unitDir, { recursive: true });
const result = runBasePhase({
  unitDir,
  chapterFilePath,
  chapterHtml: readFileSync(chapterFilePath, "utf-8"),
  targetLanguage,
  meta: loadPhaseBookMeta(epubHash),
  // Every earlier unit of this collection, extras included. That inclusion is the point: the dedup
  // library cannot hold extras units, so they are invisible to the string matcher in `assemble`.
  // Ordered by book position (`chapterNumber`, the spine index), not by folder number.
  priorItems: loadEarlierUnitItems(dirname(unitDir), unitDir.split("/").pop(), { chapterNumber }),
});

for (const step of result.run.steps) {
  const counts = step.counts ? ` (${step.counts.in ?? "-"} → ${step.counts.out ?? "-"})` : "";
  console.log(`  ${step.status === "ok" ? "·" : "!"} ${step.step.padEnd(20)}${counts}`);
}

console.log(`\n${result.items.length} candidate item(s).`);
if (result.senseCollisions.length) {
  console.log(
    `${result.senseCollisions.length} target(s) carry more than one sense and are KEPT: ` +
      result.senseCollisions.map((c) => c.target).join(", "),
  );
}
if (result.gaps.counts.gaps) {
  console.log(
    `${result.gaps.counts.gaps} coverage gap(s) the adversary found and the corpus lacks — read ` +
      `candidates/coverage.json before the review.`,
  );
}
if (result.unreadable.length) {
  console.log(`${result.unreadable.length} image(s) came back UNREADABLE — go and look at them.`);
}

if (!result.verdict.ok) {
  console.error(`\nthis run cannot be handed to a review:`);
  for (const problem of result.verdict.problems) console.error(`  ✗ ${problem}`);
  process.exit(2);
}
for (const note of result.verdict.notes) console.log(`  · ${note}`);
// It used to end "Next: the corpus review", which was never true of this script: there is no
// corpus.json and no cards.json here, and the review gate reads cards.json.
console.log(
  `\nverified against its own artifacts. This wrote ${PHASE_CORPUS_FILE} only, so ${unitDir} is NOT ` +
    `reviewable yet.\n` +
    `  build the unit with:  anki-builder assemble --epub <book.epub> --chapter-number ` +
    `${chapterNumber} --lang ${targetLanguage} --run ${unitDir}\n` +
    `  (it finds this finished phase, reuses it, and goes on to corpus.json and prepare)`,
);
