import { existsSync, readFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { chapterCachePath, chapterRangeCachePath } from "../corpus/epubLibrary.js";
import { describeReadiness, lessonReadiness } from "./readiness.js";

// The gate 1 hand-over, as one ordered plan instead of nine prose steps in SKILL.md (owner decision,
// 2026-12-21). It is finalize-extras.js's sibling for the BASE unit.
//
// What it is for: a review link handed over before every step ran. Each step below already existed
// and was already required; what kept going wrong was a step quietly not happening, because a skipped
// report reads exactly like a clean one. So the plan runs them in order and the link is printed only
// when every one of them RAN and none that gates the link said no.
//
// It decides nothing. The reports are for the operator to read and to summarise with the link (the
// numbered runs, the images that need opening, vocabulary misses, the adversary's clusters). Opening
// the images and auditing a paradigm cell by cell are still the operator's job: a script can list a
// chart, it cannot read one.
//
// Each step's exit codes are sorted three ways, because these scripts were written separately and do
// not agree on what a non-zero means:
//   - `ok`: ran, nothing to say;
//   - `judge`: ran, and has something for a human (a vocabulary miss, an unreviewed ACK finding);
//   - anything else: the step could NOT do its job (no cached chapter, a usage error). That is never
//     "clean", so no link.
// A `gates` step's `judge` also withholds the link: preflight must pass before a review link is
// handed over (SKILL.md), and a final-review blocker is a blocker.

/** What the unit's cards.json says about where it came from, or null when there is no cards.json. */
export function readBaseUnit(runDir) {
  const path = join(resolve(runDir), "cards.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8"));
}

/** The cached chapter file this unit was built from, or null for a unit with no EPUB chapter. */
export function baseChapterFile(meta = {}, deps = {}) {
  const { cachePath = chapterCachePath, rangePath = chapterRangeCachePath } = deps;
  if (!meta.epubHash || typeof meta.chapterNumber !== "number") return null;
  return typeof meta.lastChapterNumber === "number" && meta.lastChapterNumber > meta.chapterNumber
    ? rangePath(meta.epubHash, meta.chapterNumber, meta.lastChapterNumber)
    : cachePath(meta.epubHash, meta.chapterNumber);
}

/**
 * The dashboard path for the unit's review, or null when the folder name is not one the dashboard
 * addresses. `<type>` is the adapter name (book, course), and the unit is the bare FOLDER number,
 * never the book's lesson or file number (SKILL.md Step 3).
 */
export function reviewPath(runDir) {
  const unit = resolve(runDir);
  const collection = dirname(unit);
  const kind = basename(dirname(collection));
  const type = kind === "epubs" ? "book" : kind === "courses" ? "course" : null;
  const m = basename(unit).match(/^(?:chapter|lesson)-(\d+)$/);
  if (!type || !m) return null;
  return `/review/${type}/${basename(collection)}/${m[1]}`;
}

/**
 * Why this unit cannot be handed over at all yet, or null. Checked before any step runs: a unit whose
 * prepare has not finished shows no Mark reviewed button, so every report after this would be about
 * a card set that is about to change.
 */
export function baseUnitBlocker(runDir, cards) {
  if (!cards) return `no cards.json in ${resolve(runDir)}`;
  if (/-extras$/.test(basename(resolve(runDir)))) {
    return "this is an extras unit; finalize it with scripts/finalize-extras.mjs";
  }
  const meta = cards.meta ?? {};
  if (meta.reviewed === true) return "this unit is already reviewed; there is nothing to hand over";
  const readiness = lessonReadiness(meta, cards.items ?? []);
  if (!readiness.ready) {
    return `not ready for review: ${describeReadiness(readiness)} (anki-builder prepare --run ${resolve(runDir)})`;
  }
  return null;
}

/**
 * The ordered steps for handing over a base unit's gate 1, as
 * `{ name, argv, why, ok, judge, gates }`. Steps that need the EPUB chapter are left out for a unit
 * with none (a course lesson), and say so in `skipped`.
 */
export function finalizeBasePlan(runDir, { meta = {}, chapterFile = baseChapterFile(meta) } = {}) {
  const unit = resolve(runDir);
  const collection = dirname(unit);
  const folder = basename(unit).match(/-(\d+)$/)?.[1] ?? null;
  const steps = [];
  const skipped = [];

  if (chapterFile) {
    steps.push(
      {
        name: "chapter outline",
        argv: ["scripts/chapter-outline.mjs", unit, "--summary"],
        why: "the chapter's structure and the book's numbered runs, each of which needs a line with the link",
        ok: [0],
        judge: [],
      },
      {
        name: "chapter images",
        argv: ["scripts/chapter-images.mjs", unit],
        why: "every chart, table or list in this list must be opened before the link goes out",
        ok: [0],
        judge: [],
      },
      {
        name: "vocabulary coverage",
        argv: ["scripts/vocab-coverage.mjs", chapterFile, unit],
        why: "a dropped vocabulary block looks exactly like a chapter with fewer words",
        ok: [0],
        // 2 is a book with no vocabulary-table hint: it checked nothing, and says so.
        judge: [1, 2],
      },
    );
  } else {
    skipped.push("chapter outline, chapter images and vocabulary coverage: no EPUB chapter");
  }

  steps.push({
    name: "adversary learnings",
    argv: ["scripts/adversary-learnings.mjs", unit],
    why: "a cluster in what the adversary recovered is a rule the other passes are missing",
    ok: [0],
    judge: [],
  });

  if (chapterFile && folder !== null) {
    steps.push({
      name: "final review (base)",
      argv: ["scripts/final-review.mjs", collection, folder],
      why: "reads the chapter against the built cards; one Opus call",
      ok: [0],
      judge: [1],
      gates: true,
      spends: true,
    });
  } else {
    skipped.push("final review: it reads the EPUB chapter, and this unit has none");
  }

  steps.push(
    {
      name: "validate",
      argv: ["scripts/validate-decks.mjs"],
      why: "every deck's JSON against the schemas",
      ok: [0],
      judge: [],
    },
    {
      name: "preflight",
      argv: ["scripts/preflight.mjs", collection],
      why: "the deterministic sweep that must pass before a review link is handed over",
      ok: [0],
      judge: [1],
      gates: true,
    },
  );

  return { steps, skipped };
}

/** How one step's exit status reads: "ok", "judge" or "failed". */
export function stepVerdict(step, status) {
  if (step.ok.includes(status)) return "ok";
  if (step.judge.includes(status)) return "judge";
  return "failed";
}

/**
 * Whether the review link may be handed over, from `[{ step, status }]` for EVERY planned step.
 * Returns `{ handOver, reasons }`.
 */
export function handOverVerdict(plan, results) {
  const reasons = [];
  for (const step of plan.steps) {
    const ran = results.find((r) => r.step.name === step.name);
    if (!ran) {
      reasons.push(`${step.name} did not run`);
      continue;
    }
    const verdict = stepVerdict(step, ran.status);
    if (verdict === "failed")
      reasons.push(`${step.name} could not do its job (exit ${ran.status})`);
    else if (verdict === "judge" && step.gates) reasons.push(`${step.name} reported a blocker`);
  }
  return { handOver: reasons.length === 0, reasons };
}
