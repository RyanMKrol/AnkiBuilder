#!/usr/bin/env node
// Phase 2: an APPROVED base unit to a reviewable extras corpus, in one command.
//
// Usage:
//   node scripts/build-extras.mjs <baseUnitDir> <extrasUnitDir> [--lang <code>] [--dry] [--no-prepare]
//
// It chains into `prepare` when the phase succeeds, exactly as `assemble` does, so the unit arrives
// reviewable rather than as a corpus somebody still has to finish.
//
// The base unit must be REVIEWED. Phase 2 exists to show approved vocabulary at work, and running it
// against an unreviewed base means every sentence rests on words a human may still cut, which is how
// v1's extras units ended up audited against a card set that no longer existed.
//
// ⚠️ It SPENDS: up to five agent steps, plus whatever `prepare` costs after them. --dry first.
import { existsSync, readFileSync, mkdirSync } from "fs";
import { dirname, join, resolve } from "path";
import {
  chapterCachePath,
  chapterRangeCachePath,
  loadPhaseBookMeta,
} from "../src/corpus/epubLibrary.js";
import { EXTRAS_PHASE_STEPS, runExtrasPhase, extrasUnitMeta } from "../src/agents/extrasPhase.js";
import { extrasPhaseReentry, unitReadyForReview } from "../src/agents/extrasPhase.js";
import { clearUnfinishedRun } from "../src/agents/runReport.js";
import { ROLES } from "../src/agents/roles.js";
import { assertSpeakingSourceHash } from "../src/remaster/speakingSource.js";
import { assertCollectionKind } from "../src/cli/outputPaths.js";
import { loadEarlierUnitItems, loadEarlierTaughtItems } from "../src/cards/earlierUnits.js";
import { earlierVolumes } from "../src/cards/series.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";
import { settleScriptLanguage } from "../src/cli/scriptLanguage.js";

const argv = process.argv.slice(2);
// An unknown flag stops the run here. `--dry-run` used to match nothing and build for real.
const { positional } = checkScriptArgs(argv, {
  script: import.meta.url,
  flags: ["--dry", "--no-prepare"],
  valueFlags: ["--lang"],
});
const dry = argv.includes("--dry");
const noPrepare = argv.includes("--no-prepare");
const langAt = argv.indexOf("--lang");
const givenLang = langAt === -1 ? null : argv[langAt + 1];

if (positional.length < 2) {
  console.error(
    "usage: build-extras.mjs <baseUnitDir> <extrasUnitDir> [--lang <code>] [--dry] [--no-prepare]",
  );
  process.exit(1);
}

const baseDir = resolve(positional[0]);
const extrasDir = resolve(positional[1]);
const cardsPath = join(baseDir, "cards.json");
if (!existsSync(cardsPath)) {
  console.error(`no base unit at ${cardsPath}`);
  process.exit(1);
}

const cards = JSON.parse(readFileSync(cardsPath, "utf-8"));
const meta = cards.meta ?? {};
let targetLanguage;
try {
  targetLanguage = settleScriptLanguage(givenLang, {
    collectionDir: dirname(baseDir),
    unitMeta: meta,
  });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
if (!meta.reviewed) {
  console.error(
    `${baseDir} is not reviewed. Phase 2 shows APPROVED vocabulary at work; running it now means ` +
      `every sentence rests on words a human may still cut.`,
  );
  process.exit(2);
}

try {
  assertCollectionKind(dirname(baseDir), "speaking-listening");
  assertSpeakingSourceHash(meta.epubHash);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

// ── what is already in the extras unit, decided before anything spends ──────────────────────────
//
// This script had no guard. A second run on a finished unit spent five agent calls, overwrote
// corpus.json and then threw at the snapshot, and on a delivered unit that corpus.json is a tracked,
// hand-reviewed file. The decision is `extrasPhaseReentry` (src/agents/extrasPhase.js), so it is
// tested; this only acts on it. `--dry` gets the same answer, so the refusal shows up on the free run.
const reentry = extrasPhaseReentry(extrasDir);
if (reentry.action === "refuse") {
  console.error(`\n${reentry.message}`);
  process.exit(2);
}

const chapterFilePath =
  typeof meta.lastChapterNumber === "number" && meta.lastChapterNumber > meta.chapterNumber
    ? chapterRangeCachePath(meta.epubHash, meta.chapterNumber, meta.lastChapterNumber)
    : chapterCachePath(meta.epubHash, meta.chapterNumber);
if (!existsSync(chapterFilePath)) {
  console.error(`chapter not cached at ${chapterFilePath}`);
  process.exit(2);
}

const baseItems = (cards.items ?? []).filter((i) => !i.excluded);

// What the learner has met before this chapter, which is the vocabulary the miners may USE. See
// `loadEarlierTaughtItems` for why extras units count only for their lexical entries.
const collection = dirname(baseDir);
// The book position, `meta.chapterNumber` (first spine index), NOT the folder's `<n>`: taught means
// taught by the book's order, so a supplement built late is judged where the book puts it.
const thisNumber = typeof meta.chapterNumber === "number" ? meta.chapterNumber : Infinity;
const earlierItems = loadEarlierTaughtItems(collection, thisNumber, targetLanguage);

const spends = EXTRAS_PHASE_STEPS.filter((s) => s.kind === "agent");
console.log(`base:    ${baseDir}  (${baseItems.length} approved card(s))`);
// `thisNumber` is a BOOK POSITION (spine index), not a unit count. Printing it after the words
// "earlier unit(s)" read as a count and cost a real abort: 17 looked like a loss of half the
// collection against the 34 units on disk, with a paid run about to start.
console.log(
  `earlier: ${earlierItems.length} card(s) from every unit the book puts before spine position ${
    thisNumber === Infinity ? "?" : thisNumber
  }`,
);
for (const { title } of earlierVolumes(collection)) {
  console.log(`series:  that includes everything "${title}" teaches`);
}
console.log(`chapter: ${chapterFilePath}`);

if (reentry.action === "clean") {
  console.log(
    `extras:  an earlier phase 2 run stopped before it wrote corpus.json. ` +
      `${dry ? "A real run removes" : "Removing"} what it left, then runs every step again.`,
  );
  if (dry) console.log(`         would remove: ${reentry.leftovers.join(", ")}`);
}

if (dry) {
  console.log();
  for (const [i, step] of EXTRAS_PHASE_STEPS.entries()) {
    const role = step.role ? ROLES[step.role] : null;
    console.log(
      `${String(i + 1).padStart(2)}. ${step.id.padEnd(22)} ${step.kind.padEnd(14)} → ${step.artifact}` +
        (role ? `  [${role.model} / ${role.effort}]` : ""),
    );
  }
  console.log(
    `\n${spends.length} of ${EXTRAS_PHASE_STEPS.length} steps spend. Re-run without --dry.`,
  );
  process.exit(0);
}

if (reentry.action === "clean") {
  for (const file of clearUnfinishedRun(extrasDir, reentry.leftovers)) {
    console.log(`         removed ${file}, left by the unfinished run`);
  }
}

mkdirSync(extrasDir, { recursive: true });
const result = runExtrasPhase({
  unitDir: extrasDir,
  chapterFilePath,
  chapterHtml: readFileSync(chapterFilePath, "utf-8"),
  baseItems,
  earlierItems,
  targetLanguage,
  meta: { ...loadPhaseBookMeta(meta.epubHash), unit: extrasUnitMeta(meta) },
  // Distinct from `earlierItems` above, which is the vocabulary the miners may USE and leaves out
  // extras sentences. This is prior art for the backward judge and must include them.
  priorItems: loadEarlierUnitItems(collection, extrasDir.split("/").pop(), {
    chapterNumber: meta.chapterNumber,
  }),
  // Where phase 1 left its image verdicts: the miners are handed the figure transcriptions, so a
  // drill cued only by pictures is answerable. Missing, the `figures` step is skipped and says so.
  baseUnitDir: baseDir,
});

for (const step of result.run.steps) {
  const c = step.counts ? ` (${step.counts.in ?? "-"} → ${step.counts.out ?? "-"})` : "";
  console.log(`  ${step.status === "ok" ? "·" : "!"} ${step.step.padEnd(22)}${c}`);
}

console.log(
  `\n${result.items.length} extras card(s); the inventive author's allowance was ${result.allowance}.`,
);
if (result.unteachable.length) {
  console.log(
    `${result.unteachable.length} sentence(s) appear to use an untaught word — read them before the ` +
      `review: ${result.unteachable
        .slice(0, 3)
        .map((u) => `${u.target} (${u.residue})`)
        .join(", ")}`,
  );
}
if (result.unfillable.length)
  console.log(`${result.unfillable.length} gap(s) left open for want of taught vocabulary.`);
if (result.reinvented.length)
  console.log(
    `${result.reinvented.length} invented sentence(s) repeat a mined sentence or a base card.`,
  );
if (result.senseCollisions.length) {
  console.log(`${result.senseCollisions.length} target(s) carry more than one sense and are KEPT.`);
}

if (!result.verdict.ok) {
  console.error(`\nthis run cannot be handed to a review:`);
  for (const problem of result.verdict.problems) console.error(`  ✗ ${problem}`);
  process.exit(2);
}
for (const note of result.verdict.notes) console.log(`  · ${note}`);
console.log(`\nverified against its own artifacts.`);

// ── into prepare, so a phase-2 unit has no resting state between corpus and reviewable ──────────
//
// `assemble` chains into `prepare` for a reason it states plainly: corpus.json is not a place a
// lesson stops, and a unit that halts there is a half-built unit nobody can sign off on. Phase 2 had
// the same shape and not the same chaining, so building an extras unit was two commands and the
// second was easy to forget. The review gate would then refuse the unit, correctly, and the operator
// would be looking at a corpus wondering why.
//
// Same escape hatch as assemble's, and for the same reason: `--no-prepare` for a debugging run,
// which says plainly that the unit is not reviewable yet.
if (noPrepare) {
  console.log(
    `--no-prepare given: stopping at corpus.json. ${extrasDir} is NOT reviewable yet.\n` +
      `  finish it with:  anki-builder prepare --run ${extrasDir}`,
  );
  process.exit(0);
}

console.log(`\nprepare: translating and running the cross-lesson passes…`);
const { runCli } = await import("../src/cli/index.js");
await runCli(["prepare", "--run", extrasDir]);

// `prepare` fails open: it returns normally and prints "is NOT ready" when a pass did not complete.
// This line used to follow it unconditionally, so the last thing on screen sent the operator to a
// review the dashboard would refuse. Ask the unit instead.
const review = unitReadyForReview(extrasDir);
if (!review.ready) {
  console.error(
    `\n${extrasDir} is NOT ready for its corpus review: ${review.why.join("; ")}.\n` +
      `  prepare printed the command that retries it, above. Run that, not the review.`,
  );
  process.exit(2);
}
console.log(`\nNext: the extras corpus review for ${extrasDir}`);
