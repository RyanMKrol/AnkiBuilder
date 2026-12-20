// The `prepare` command: everything between assemble and the first human review,
// as one stage (translate, drill enrichment, semantic de-dup, cross-lesson notes,
// number readings). Moved verbatim from src/cli/index.js when the CLI was split
// per command.
import { existsSync } from "fs";
import { withClaim, updateClaim } from "../runClaim.js";
import { resolveIso639Code } from "../../model/iso639.js";
import { findUnreadableNumbers, describeUnreadableNumbers } from "../../cards/spokenNumbers.js";
import { mergeIntoCardsFile } from "../../cards/mergeIntoCardsFile.js";
import {
  recordPass,
  failedPasses as ledgerFailures,
  PASS_OK,
  PASS_FAILED,
  PASS_SKIPPED,
} from "../../cards/passLedger.js";
import { drillPassExpected } from "../../cards/readiness.js";
import { readJson, runDirOrderContext } from "./shared.js";
import { runTranslateInner } from "./translate.js";

// The tag in this pass's stamped backup names: `cards.json.pre-prepare-fib-<YYYYMMDDHHmm>.bak`.
// Was an unstamped `.pre-fib.bak`, which keeps the FIRST snapshot forever and so leaves a second
// run of the pass with no restore point for the state it actually found.
const FIB_BACKUP_REASON = "prepare-fib";

// What the number-readings pass owns on a card it fixed, and nothing else.
const NUMBER_READING_FIELDS = ["ttsText", "pronunciation", "uncertain", "reviewNote"];

/**
 * The breadcrumb left on a lesson whose enrichment ran without everything it needed. Its presence is
 * what tells a later `prepare` that the un-set markers are deliberate — and what lets that run drop
 * the previous, thinner drill block instead of appending a second one on top of it.
 */
function degradedMarker(order) {
  return {
    at: new Date().toISOString(),
    reason: order.status,
    missing: order.missing.map((unit) => unit.name),
  };
}

/**
 * Write a batch of pass outcomes onto the unit's ledger, merging into whatever is already recorded.
 *
 * Read-modify-write per call rather than from a snapshot: assemble may already have stamped
 * forwardFlags / pedagogicalSort / taughtIndex, translate may have stamped romanization, and a
 * whole-object overwrite would erase them. `mergeIntoCardsFile` re-reads the file for the same reason
 * everything else in this stage does — the dashboard is editable throughout.
 */
function stampPasses(cardsPath, outcomes) {
  if (outcomes.length === 0) return;
  const meta = { passes: { ...(readJson(cardsPath).meta?.passes ?? {}) } };
  for (const { name, status, reason } of outcomes) recordPass(meta, name, status, reason);
  mergeIntoCardsFile(cardsPath, { meta, reason: "prepare-ledger" });
}

/**
 * `prepare` — EVERYTHING between assemble and the first human review, as one stage:
 * translate → fill-in-the-blank enrichment → semantic de-dup → cross-lesson notes.
 *
 * This exists so a lesson has no resting state between "assembled" and "reviewable". Those four
 * steps all change what the reviewer will sign off on, so a lesson that stops partway through them
 * is a half-built lesson, not a pipeline stage — and the dashboard says so rather than offering it
 * for review. The claim is held across the whole span (its `stage` field naming the current step) and
 * deliberately NOT cleared on failure, so a crash mid-prepare surfaces as "interrupted" instead of
 * looking finished.
 *
 * Every step is idempotent and fails open, so re-running `prepare` on a partly-prepared lesson picks
 * up where it stopped. A lesson already marked reviewed is left completely alone — growing or
 * rewriting a card set someone has signed off on is the one thing this stage must never do.
 */
export async function runPrepare(flags, ctx) {
  if (!flags.run) {
    throw new Error("--run <dir> is required");
  }
  return withClaim(flags.run, { stage: "prepare" }, () => runPrepareInner(flags, ctx), {
    clearOnFailure: false,
  });
}

async function runPrepareInner(flags, ctx) {
  const runDir = flags.run;
  const paths = ctx.runPaths(runDir);

  if (!existsSync(paths.corpus)) {
    throw new Error(`corpus.json not found at ${paths.corpus} — run "assemble" first`);
  }

  updateClaim(runDir, { stage: "translate" });
  await runTranslateInner({ ...flags, __fromPrepare: true }, ctx);

  const cards = readJson(paths.cards);
  const meta = cards.meta || {};

  // Enriching an incompletely-translated lesson would mine drills and write notes against a card
  // set with holes in it. Stop here instead — the markers stay unset, readiness keeps the lesson
  // out of review, and re-running prepare retries the errored items first.
  if (Array.isArray(meta.translateErrors) && meta.translateErrors.length > 0) {
    stampPasses(paths.cards, [
      {
        name: "translate",
        status: PASS_FAILED,
        reason: `${meta.translateErrors.length} item(s) failed to translate`,
      },
    ]);
    ctx.log(
      `prepare: stopping — ${meta.translateErrors.length} item(s) failed to translate. ` +
        `Re-run "prepare --run ${runDir}" to retry them; enrichment runs once translation is complete.`,
    );
    return;
  }

  if (meta.reviewed === true) {
    ctx.log(
      "prepare: this lesson is already marked reviewed — skipping enrichment and notes " +
        "(they would change cards that have been signed off)",
    );
    return;
  }

  const targetLanguage = meta.targetLanguage;
  // A template is a fixed vocabulary list: there are no drills to mine and no sibling lessons to
  // cross-reference, so both enrichment and the note pass are no-ops for it by design.
  const isTemplate = meta.sourceType === "template";
  // Whether the drill block is this stage's to mine. False for a template, and false for a v2
  // phase-built unit: phase 2's miners produced this chapter's sentences into its EXTRAS unit, and
  // a base unit is lexical entries only. Mining here would put sentences into a base unit and a
  // second, differently-mined drill block into an extras one.
  const minesDrills = drillPassExpected(meta);
  // Every pass below this line except translate FAILS OPEN, so prepare can finish having skipped the
  // drill mining or the note pass. It used to sign off with "ready for the corpus review" regardless,
  // which is how a lesson missing two passes reads as a lesson ready to review: the markers were
  // right and the closing line was wrong. Collect what failed and say so at the end.
  const failedPasses = [];
  // The ledger side of the same story. `failedPasses` is prose for the closing line; this is the
  // record that survives on the unit, and it is what `resume` and preflight's pass-ledger check read.
  //
  // Until now ONLY assemble and translate wrote to meta.passes, so a unit that never runs them — any
  // hand-authored extras unit, which is half of this collection — carried no ledger at all, and the
  // FAIL-tier check went silent on it by design ("no meta.passes, nothing to report"). "preflight
  // clean" therefore said strictly less about an extras unit than about a base lesson, without
  // saying so. Every pass prepare owns now reports here.
  const passOutcomes = [];
  const notePass = (name, status, reason = null) => passOutcomes.push({ name, status, reason });

  // Both remaining passes read this lesson's EARLIER siblings, so their result is only as complete
  // as what those siblings have already written. Worked out once, up front, and used to decide both
  // what to tell the operator and whether the result is worth marking done.
  const order = isTemplate
    ? { status: "unknown", earlier: [], missing: [], unreviewed: [], vocab: null }
    : runDirOrderContext(runDir, meta.chapterNumber, ctx);
  const complete = order.status === "ok" || order.status === "first";

  if (!isTemplate) {
    if (order.status === "degraded") {
      ctx.log(
        `prepare: WARNING — ${order.missing.length} earlier lesson(s) of this book have no cards.json yet ` +
          `(${order.missing.map((u) => u.name).join(", ")}). The fill-in-the-blank and cross-lesson-note ` +
          `passes only see PREPARED lessons, so this lesson is being built as if those did not exist. ` +
          `Finish them first, then re-run "prepare --run ${runDir}" — both passes are deliberately left ` +
          `un-marked so the re-run redoes them.`,
      );
    } else if (order.status === "unknown") {
      ctx.log(
        `prepare: could not place this lesson among its siblings — treating it as standalone. The ` +
          `enrichment markers are left unset so a later run can redo the passes.`,
      );
    } else if (order.status === "first") {
      ctx.log("prepare: no earlier lessons — building this as the first lesson of the book.");
    } else {
      ctx.log(
        `prepare: ${order.earlier.length} earlier lesson(s) fed to the drill and note passes as context.`,
      );
    }
  }

  if (minesDrills && meta.enriched === true) {
    // The marker IS the record: this pass, and the semantic de-dup that runs inside it, completed in
    // an earlier run, which is exactly why this branch is being skipped. Stamping the ledger from
    // what THIS run did instead would assert something false about the unit — the first version of
    // this recorded `semanticDedup: skipped, "no drill cards were mined"` on a unit that had eleven
    // of them, because this run mined none.
    notePass("fillInBlank", PASS_OK, "completed in an earlier run (enriched marker set)");
    notePass("semanticDedup", PASS_OK, "completed in an earlier run (enriched marker set)");
  }

  if (minesDrills && meta.enriched !== true) {
    updateClaim(runDir, { stage: "fill-in-the-blank" });

    // Reaching here means this lesson has no `enriched` marker, so the pass is about to run — and
    // mining APPENDS. Any practice cards already present therefore came from a run that never got
    // marked: a degraded one, or a lesson built before the marker existed at all. Drop them rather
    // than stack a second block on top. Precise and safe: only AI-authored practice cards carry
    // `fillInBlank`, and this whole branch is already skipped for a lesson someone has signed off.
    const staleIds = cards.items.filter((item) => item.fillInBlank).map((item) => item.id);
    if (staleIds.length > 0) {
      cards.items = cards.items.filter((item) => !item.fillInBlank);
      ctx.log(
        `fill-in-the-blank: dropped ${staleIds.length} unmarked practice card(s) from an earlier run — ` +
          `re-mining so the lesson ends up with exactly one drill block`,
      );
    }

    // The source document to mine drills from, for an --epub lesson. A dictated (--words) lesson has
    // none, and composes its drills from the lesson's own patterns instead.
    let chapterFilePath = null;
    if (meta.epubHash && typeof meta.chapterNumber === "number") {
      chapterFilePath =
        typeof meta.lastChapterNumber === "number" && meta.lastChapterNumber > meta.chapterNumber
          ? ctx.chapterRangeCachePath(meta.epubHash, meta.chapterNumber, meta.lastChapterNumber)
          : ctx.chapterCachePath(meta.epubHash, meta.chapterNumber);
    }

    const mined = ctx.mineFillInBlankCards({
      items: cards.items,
      targetLanguage,
      chapterFilePath,
      earlierVocab: order.vocab,
      log: ctx.log,
    });

    if (mined.added.length > 0) {
      cards.items = mined.items;
      ctx.log(`fill-in-the-blank: added ${mined.added.length} practice card(s)`);

      updateClaim(runDir, { stage: "semantic-dedup" });
      const deduped = ctx.dedupeByPattern({
        items: cards.items,
        targetLanguage,
        patterns: mined.patterns,
        log: ctx.log,
      });
      cards.items = deduped.items;
      for (const { id, reason } of deduped.excluded) {
        ctx.log(
          `[dedup:semantic] excluded "${id}" — ${reason || "repeats a pattern the lesson covers"}`,
        );
      }
      ctx.log(
        `semantic de-dup: ${deduped.excluded.length} of ${mined.added.length} practice card(s) excluded as pattern repeats`,
      );
      notePass("semanticDedup", PASS_OK);
    }

    // The marker means "this pass ran with everything it needed", NOT "this pass ran". Marked even
    // when nothing was mined — a lesson whose source has no usable drills has still been through the
    // pass, and re-running would just re-spend the model call. But NOT marked when the pass was
    // flying blind, or a degraded result would be frozen in and no re-run could ever repair it —
    // and NOT marked when the pass itself FAILED (a model/parse error), or a transient outage
    // would permanently skip this lesson's drills.
    if (mined.failed) {
      notePass("fillInBlank", PASS_FAILED, mined.reason ?? "the drill pass did not complete");
      failedPasses.push("fill-in-the-blank");
      ctx.log(
        "fill-in-the-blank: pass failed — enrichment marker left unset so a re-run retries it",
      );
    } else {
      notePass("fillInBlank", PASS_OK);
      // Merge, don't overwrite. `cards` was read before two model calls that together take minutes,
      // and the dashboard is editable for that whole window. What this pass OWNS is the drill block:
      // the stale drills it retired, the ones it mined (already carrying the de-dup pass's exclusion
      // marks), and its own markers. Everything else on the file is whoever else's — see
      // mergeIntoCardsFile.
      mergeIntoCardsFile(paths.cards, {
        remove: staleIds,
        append: mined.added.length > 0 ? cards.items.filter((item) => item.fillInBlank) : [],
        meta: complete
          ? { enriched: true, prepareDegraded: undefined }
          : { prepareDegraded: degradedMarker(order) },
        reason: FIB_BACKUP_REASON,
      });
    }
  }

  if (!isTemplate && meta.notesEnhanced === true) {
    notePass("crossLessonNotes", PASS_OK, "completed in an earlier run (notesEnhanced marker set)");
  }

  if (!isTemplate && meta.notesEnhanced !== true) {
    updateClaim(runDir, { stage: "cross-lesson-notes" });
    const { changed, skipped, failed } = ctx.enhanceRunDirNotes({
      runDir,
      targetLanguage,
      log: ctx.log,
    });
    if (skipped) {
      ctx.log(`cross-lesson notes: skipped — ${skipped}`);
    } else if (!failed) {
      ctx.log(`cross-lesson notes: wrote ${changed} note(s) for this lesson`);
    }
    if (failed) {
      notePass("crossLessonNotes", PASS_FAILED, "the note pass did not complete");
      // A failed pass is not a completed pass: leave notesEnhanced unset so a re-run retries,
      // rather than freezing a transient outage in as "done".
      failedPasses.push("cross-lesson notes");
      ctx.log("cross-lesson notes: pass failed — marker left unset so a re-run retries it");
    } else {
      notePass("crossLessonNotes", skipped ? PASS_SKIPPED : PASS_OK, skipped || null);
      // Markers only — the note pass has already written the notes themselves, through the same
      // re-read-and-merge path.
      mergeIntoCardsFile(paths.cards, {
        meta: complete ? { notesEnhanced: true } : { prepareDegraded: degradedMarker(order) },
        reason: "prepare-notes",
      });
    }
  }

  // Last pass before the review, and the only one that runs on demand rather than always: spell out
  // any numeral still sitting in a card's ttsText or romaji. Placed here so it covers everything the
  // earlier passes produced, drills included, and so the reviewer is handed cards that are already as
  // good as the pipeline can make them rather than a list of things to go and fix by hand.
  const fresh = readJson(paths.cards);
  const before = findUnreadableNumbers(fresh.items, resolveIso639Code(targetLanguage));
  if (before.length > 0) {
    updateClaim(runDir, { stage: "number-readings" });
    ctx.log(
      `number readings: ${before.length} card(s) have a numeral to spell out — filling them in`,
    );
    const { items, fixed, remaining } = ctx.fillNumberReadings({
      items: fresh.items,
      targetLanguage,
      log: ctx.log,
    });
    if (fixed.length > 0) {
      // Same merge discipline: this pass owns the spoken form and the romaji of the cards it fixed,
      // and nothing else on the file.
      mergeIntoCardsFile(paths.cards, {
        byId: new Map(items.map((item) => [item.id, item])),
        ownedFields: NUMBER_READING_FIELDS,
        reason: "prepare-numbers",
      });
      for (const f of fixed) {
        ctx.log(`  ${f.target} -> ${f.ttsText} (${f.pronunciation})`);
      }
      ctx.log(
        `number readings: filled ${fixed.length} card(s), each flagged uncertain so you check the counter`,
      );
    }
    if (remaining.length === 0) notePass("numberReadings", PASS_OK);
    if (remaining.length > 0) {
      notePass(
        "numberReadings",
        PASS_FAILED,
        `${remaining.length} numeral(s) still reach the romaji or the spoken text`,
      );
      failedPasses.push(`${remaining.length} unreadable numeral(s)`);
      ctx.log(
        `prepare: WARNING — ${remaining.length} card(s) still have a numeral that reaches the romaji ` +
          `or the spoken text. The review gate holds this lesson back until each has a "ttsText" with ` +
          `the number spelled out (and a romaji to match):\n` +
          describeUnreadableNumbers(remaining),
      );
    }
  }

  // Translation is the one pass whose success is already proven by everything above it running: the
  // stage stops dead when translateErrors is non-empty, so reaching here means the card set is whole.
  notePass("translate", PASS_OK);
  if (isTemplate) {
    // Not failures and not silence: a template has no siblings to cross-reference and no source text
    // to mine, so these two are skipped BY DESIGN. Recording that is what stops a later reader
    // wondering whether they were forgotten.
    notePass("fillInBlank", PASS_SKIPPED, "a template has no source text to mine drills from");
    notePass("crossLessonNotes", PASS_SKIPPED, "a template has no sibling lessons to reference");
  } else if (!minesDrills) {
    // Same shape, different owner. The note pass still runs on a phase unit, so only the drill pair
    // is recorded here.
    notePass(
      "fillInBlank",
      PASS_SKIPPED,
      meta.phase === "base"
        ? "phase 2 mines this chapter's drills into its extras unit; a base unit is vocabulary only"
        : "phase 2's own miners produced this unit's sentences",
    );
    // True by construction, not by hope: the extras phase writes corpus.json once, after both of its
    // deduplicators have run (src/agents/extrasPhase.js), so a unit that reached this line was
    // deduped. When the phase wrote the corpus first, a dedup that threw left this reason on a unit
    // nothing had deduped.
    notePass("semanticDedup", PASS_SKIPPED, "phase 2 dedups its own miners' output");
  }
  if (!passOutcomes.some((o) => o.name === "semanticDedup")) {
    notePass(
      "semanticDedup",
      PASS_SKIPPED,
      "no drill cards were mined, so there was nothing to dedup",
    );
  }
  if (!passOutcomes.some((o) => o.name === "numberReadings")) {
    notePass("numberReadings", PASS_OK, null);
  }
  stampPasses(paths.cards, passOutcomes);

  // A failure prepare did not cause can still be on the ledger. Translate stamps `romanization`
  // there and fails open, keeping the library's mis-split romaji, and on Lesson 23's extras unit
  // that failure sat on the unit while this function signed off with "ready for the corpus review".
  // Preflight's pass-ledger check would have caught it, but the closing line is what the operator
  // reads first. `resume` re-runs exactly the recorded failures, so that is the command to give.
  const owned = new Set(passOutcomes.map((o) => o.name));
  const earlierFailures = ledgerFailures(readJson(paths.cards).meta)
    .map(([name]) => name)
    .filter((name) => !owned.has(name));
  if (earlierFailures.length > 0) {
    ctx.log(
      `prepare: ${runDir} is NOT ready for the corpus review — the pass ledger records ` +
        `${earlierFailures.join(", ")} as failed. Re-run exactly those with:\n` +
        `  anki-builder resume --run ${runDir}`,
    );
  }

  if (failedPasses.length > 0) {
    // Say NOT ready, name what is missing, and give the command that fixes it. The dashboard already
    // withholds Mark reviewed in this state, so the only thing a cheerful closing line changed was
    // whether the operator knew.
    ctx.log(
      `prepare: ${runDir} is NOT ready for the corpus review — ${failedPasses.join(", ")} did not ` +
        `complete, so the card set is not final and gate 1 must see the final set. The marker for each ` +
        `failed pass is unset, so re-running retries exactly those:\n` +
        `  anki-builder prepare --run ${runDir}`,
    );
    return;
  }
  if (earlierFailures.length > 0) return;

  ctx.log(
    `prepare: ${runDir} is ready for the corpus review — open the dashboard ("npm run serve") and sign it off`,
  );
}
