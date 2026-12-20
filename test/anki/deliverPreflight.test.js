import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ALL_CHECKS } from "../../src/audit/index.js";
import {
  NOT_ABOUT_DELIVERY,
  advisoryPreflight,
  preflightFailure,
} from "../../src/anki/deliverPreflight.js";
import { card, makeOutputRoot, writeUnit } from "../audit/fixture.js";
import { scratchRepo } from "../support/scratchRepo.js";

// The advisory preflight line on the Deliver button. It describes and never refuses: every shape
// it can return has a `line` to print, including the one for an audit that could not run.

const result = (over) => ({
  id: "spacing",
  tier: "FAIL",
  target: "book/chapter-1",
  acceptDir: "/out/epubs/book",
  unreviewed: [],
  ...over,
});
const fakeAudit = (results) => () => ({
  results,
  workspace: {
    collections: [
      { dir: "/out/epubs/book", label: "book" },
      { dir: "/out/courses/trip", label: "trip" },
    ],
  },
});
const finding = (message) => ({ key: message, message });

test("a clean root says so", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { items: [card("one"), card("two")] });
    const summary = advisoryPreflight(root);
    assert.equal(summary.ok, true);
    assert.equal(summary.clean, true, JSON.stringify(summary.findings));
    assert.equal(summary.line, "Preflight clean.");
  } finally {
    cleanup();
  }
});

test("a FAIL finding from the real audit is counted against its collection and named", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    // Two cards sharing an id in one collection: the card-ids check fails on it.
    writeUnit(root, "epubs/book/chapter-1", { items: [card("same"), card("same")] });
    const summary = advisoryPreflight(root);
    assert.equal(summary.ok, true);
    assert.equal(summary.clean, false);
    assert.ok(summary.blocking >= 1);
    const ids = summary.findings.find((f) => f.check === "card-ids");
    assert.ok(ids, JSON.stringify(summary.findings));
    assert.equal(ids.collection, "book");
    assert.equal(ids.tier, "FAIL");
    assert.equal(summary.collections[0].collection, "book");
    assert.ok(summary.collections[0].fail >= 1);
    assert.match(summary.line, /^Preflight \(advisory, the delivery is not blocked\): \d+ finding/);
    assert.match(summary.line, /book: \d+ FAIL/);
    assert.match(summary.line, /card-ids in book/);
  } finally {
    cleanup();
  }
});

test("FAIL findings and unaccepted ACK findings are counted per collection, accepted ones are not", () => {
  const summary = advisoryPreflight("/out", {
    audit: fakeAudit([
      result({ unreviewed: [finding("a"), finding("b")] }),
      // An ACK result lists only what nobody has accepted in `unreviewed`.
      result({ id: "untaught-words", tier: "ACK", target: "book", unreviewed: [finding("c")] }),
      result({ id: "audio-markers", tier: "ACK", target: "book", unreviewed: [] }),
      result({
        id: "card-ids",
        target: "trip",
        acceptDir: "/out/courses/trip",
        unreviewed: [finding("d")],
      }),
    ]),
  });
  assert.equal(summary.blocking, 4);
  assert.deepEqual(summary.collections, [
    { collection: "book", fail: 2, unaccepted: 1 },
    { collection: "trip", fail: 1, unaccepted: 0 },
  ]);
  assert.equal(
    summary.line,
    "Preflight (advisory, the delivery is not blocked): 4 finding(s). " +
      "book: 2 FAIL, 1 not accepted; trip: 1 FAIL. " +
      "First: spacing in book/chapter-1; spacing in book/chapter-1; untaught-words in book; " +
      "and 1 more. Run npm run preflight to read them.",
  );
});

test("only the first few findings are carried, with a count of the rest", () => {
  const many = Array.from({ length: 12 }, (_, i) => finding(`finding ${i}`));
  const summary = advisoryPreflight("/out", { audit: fakeAudit([result({ unreviewed: many })]) });
  assert.equal(summary.blocking, 12);
  assert.equal(summary.findings.length, 5);
  assert.equal(summary.more, 7);
});

test("the package checks and the INFO tier are not run", () => {
  let ran;
  advisoryPreflight("/out", {
    audit: ({ checks }) => {
      ran = checks;
      return { results: [], workspace: { collections: [] } };
    },
  });
  const ids = ran.map((check) => check.id);
  for (const id of NOT_ABOUT_DELIVERY) {
    assert.ok(!ids.includes(id), `${id} is about the .apkg, which a delivery never reads`);
    assert.ok(
      ALL_CHECKS.some((check) => check.id === id),
      `${id} is still a real check id, so the exclusion is not a typo`,
    );
  }
  assert.ok(ran.length > 0);
  assert.ok(ran.every((check) => check.tier !== "INFO"));
  assert.ok(ids.includes("card-ids") && ids.includes("schema"));
});

test("an audit that throws is reported in the line, never thrown", () => {
  const summary = advisoryPreflight("/out", {
    audit: () => {
      throw new Error("cards.json would not parse");
    },
  });
  assert.deepEqual(summary, {
    ok: false,
    error: "cards.json would not parse",
    line: "Preflight could not run: cards.json would not parse",
  });
  assert.equal(preflightFailure("boom").line, "Preflight could not run: boom");
});

test("it reads and never writes, so it cannot dirty the checkout a delivery commits from", () => {
  // The dashboard treats any changed file it did not write as someone else's and refuses to
  // commit. A cache or a sidecar written from here would block the delivery it was describing.
  const cards = { meta: { targetLanguage: "ja", sourceType: "epub" }, items: [card("same")] };
  const { work, git } = scratchRepo({
    files: {
      "output/epubs/book/chapter-1/cards.json": JSON.stringify(cards),
      "output/epubs/book/chapter-2/cards.json": JSON.stringify(cards),
    },
  });
  const summary = advisoryPreflight(join(work, "output"));
  assert.equal(summary.ok, true);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
});
