import test from "node:test";
import assert from "node:assert/strict";
import {
  baseChapterFile,
  baseUnitBlocker,
  finalizeBasePlan,
  handOverVerdict,
  reviewPath,
  stepVerdict,
} from "../../src/cards/finalizeBase.js";

const RUN = "/repo/output/epubs/mybook/chapter-5";
const COLLECTION = "/repo/output/epubs/mybook";
const EPUB_META = { epubHash: "abc", chapterNumber: 19 };
const names = (plan) => plan.steps.map((s) => s.name);

const ready = (meta = {}) => ({
  meta: { enriched: true, notesEnhanced: true, ...EPUB_META, ...meta },
  items: [],
});

test("an EPUB base unit runs every gate 1 step, in order", () => {
  assert.deepEqual(names(finalizeBasePlan(RUN, { meta: EPUB_META, chapterFile: "/c/19.xhtml" })), [
    "chapter outline",
    "chapter images",
    "vocabulary coverage",
    "adversary learnings",
    "final review (base)",
    "validate",
    "preflight",
  ]);
});

test("the final review is given the FOLDER number, and preflight the collection", () => {
  const plan = finalizeBasePlan(RUN, { meta: EPUB_META, chapterFile: "/c/19.xhtml" });
  const review = plan.steps.find((s) => s.name === "final review (base)");
  assert.deepEqual(review.argv.slice(1), [COLLECTION, "5"]);
  assert.equal(plan.steps.find((s) => s.name === "preflight").argv.at(-1), COLLECTION);
  assert.deepEqual(plan.steps.find((s) => s.name === "vocabulary coverage").argv.slice(1), [
    "/c/19.xhtml",
    RUN,
  ]);
});

test("a unit with no EPUB chapter skips the chapter steps and says so", () => {
  const plan = finalizeBasePlan("/repo/output/courses/c/lesson-2", { meta: {}, chapterFile: null });
  assert.deepEqual(names(plan), ["adversary learnings", "validate", "preflight"]);
  assert.equal(plan.skipped.length, 2);
});

test("a lesson built from a range of spine files reads the range cache", () => {
  const deps = {
    cachePath: (h, n) => `one:${h}:${n}`,
    rangePath: (h, a, b) => `range:${h}:${a}-${b}`,
  };
  assert.equal(baseChapterFile(EPUB_META, deps), "one:abc:19");
  assert.equal(baseChapterFile({ ...EPUB_META, lastChapterNumber: 21 }, deps), "range:abc:19-21");
  assert.equal(baseChapterFile({}, deps), null);
});

test("the link is withheld unless every step ran and no gating step said no", () => {
  const plan = finalizeBasePlan(RUN, { meta: EPUB_META, chapterFile: "/c/19.xhtml" });
  const all = (status) => plan.steps.map((step) => ({ step, status: status(step) }));

  assert.equal(
    handOverVerdict(
      plan,
      all(() => 0),
    ).handOver,
    true,
  );
  // A vocabulary miss is for the reviewer to hear about, not a reason to withhold the link.
  assert.equal(
    handOverVerdict(
      plan,
      all((s) => (s.name === "vocabulary coverage" ? 1 : 0)),
    ).handOver,
    true,
  );
  // Preflight must pass before a link goes out.
  const pf = handOverVerdict(
    plan,
    all((s) => (s.name === "preflight" ? 1 : 0)),
  );
  assert.equal(pf.handOver, false);
  assert.match(pf.reasons[0], /preflight reported a blocker/);
  // A step that could not do its job is never clean.
  const broken = handOverVerdict(
    plan,
    all((s) => (s.name === "chapter images" ? 1 : 0)),
  );
  assert.match(broken.reasons[0], /chapter images could not do its job/);
  // A step that never ran.
  const missing = handOverVerdict(plan, all(() => 0).slice(1));
  assert.match(missing.reasons[0], /chapter outline did not run/);
});

test("a step that could not be spawned at all is a failure", () => {
  assert.equal(stepVerdict({ ok: [0], judge: [1] }, null), "failed");
});

test("the review path uses the adapter name and the bare folder number", () => {
  assert.equal(reviewPath(RUN), "/review/book/mybook/5");
  assert.equal(reviewPath("/repo/output/courses/trip/lesson-0"), "/review/course/trip/0");
  assert.equal(reviewPath("/repo/output/templates/numbers/ja"), null);
});

test("nothing is handed over for a unit that is not ready, reviewed, or an extras unit", () => {
  assert.equal(baseUnitBlocker(RUN, ready()), null);
  assert.match(baseUnitBlocker(RUN, null), /no cards.json/);
  assert.match(baseUnitBlocker(RUN, ready({ notesEnhanced: false })), /not ready for review/);
  assert.match(baseUnitBlocker(RUN, ready({ reviewed: true })), /already reviewed/);
  assert.match(baseUnitBlocker(`${RUN}-extras`, ready()), /finalize-extras/);
});
