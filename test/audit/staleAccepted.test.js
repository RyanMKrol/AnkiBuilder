import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import { ACCEPTED_FILENAME, audit, defineCheck, formatReport } from "../../src/audit/index.js";
import { makeOutputRoot, writeUnit, writeRaw, card } from "./fixture.js";

/**
 * Acceptances that no longer match a finding: reported as a note, never a finding, never rewritten.
 */

const text = (run, opts) => formatReport(run, opts).join("\n");

/** An ACK check, collection scope, that reports the card ids it is given. */
const flags = (id, ids, extra = {}) =>
  defineCheck({
    id,
    title: id,
    scope: "collection",
    tier: "ACK",
    run: () => ({ findings: ids.map((cardId) => ({ key: cardId, message: `${cardId} flagged` })) }),
    ...extra,
  });

/** Writes a collection's acknowledgement file: `{ checkId: [key, ...] }`. */
function accept(root, collection, byCheck) {
  const accepted = {};
  for (const [checkId, keys] of Object.entries(byCheck)) {
    accepted[checkId] = Object.fromEntries(
      keys.map((key) => [key, { at: "2026-09-20T10:00:00.000Z", message: `${key} as accepted` }]),
    );
  }
  return writeRaw(
    root,
    join(collection, ACCEPTED_FILENAME),
    JSON.stringify({ version: 1, accepted }, null, 2) + "\n",
  );
}

function book(root) {
  writeUnit(root, "epubs/book/chapter-1", { items: [card("a")] });
  writeUnit(root, "epubs/book/chapter-2", { items: [card("b")] });
}

test("an acceptance whose finding is gone is counted in a note, and listed under --verbose", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    const path = accept(root, "epubs/book", { flagged: ["still-here", "fixed-since"] });
    const before = readFileSync(path, "utf-8");

    const run = audit({ outputRoot: root, checks: [flags("flagged", ["still-here"])] });
    assert.deepEqual(
      run.staleAccepted.map((s) => [s.label, s.entries.map((e) => `${e.checkId}/${e.key}`)]),
      [["book", ["flagged/fixed-since"]]],
    );

    const quiet = text(run);
    assert.match(quiet, /accepted findings\s+1 accepted finding\(s\) no longer match anything/);
    assert.match(quiet, /--verbose lists them/);
    assert.doesNotMatch(quiet, /fixed-since/, "the list is for --verbose");

    const verbose = text(run, { verbose: true });
    assert.match(verbose, /flagged {2}fixed-since {2}\(accepted 2026-09-20\): no current finding/);
    assert.match(verbose, /was: fixed-since as accepted/);
    assert.doesNotMatch(verbose, /flagged {2}still-here/, "a live acceptance is not listed");

    assert.equal(readFileSync(path, "utf-8"), before, "the acknowledgement file is not rewritten");
  } finally {
    cleanup();
  }
});

test("a leftover acceptance is a note: it does not block and the verdict stays the last line", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { flagged: ["fixed-since"] });
    const run = audit({ outputRoot: root, checks: [flags("flagged", [])] });
    assert.equal(run.exitCode, 0);
    assert.equal(run.failCount, 0);
    assert.equal(run.unreviewedCount, 0);
    assert.match(text(run), /no longer match anything[^\n]*\n\npreflight clean$/);
  } finally {
    cleanup();
  }
});

test("a collection with no leftovers gets no note", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { flagged: ["still-here"] });
    const run = audit({ outputRoot: root, checks: [flags("flagged", ["still-here"])] });
    assert.deepEqual(run.staleAccepted, []);
    assert.doesNotMatch(text(run, { verbose: true }), /no longer match anything/);
  } finally {
    cleanup();
  }
});

test("an acceptance is not judged when its check was left out of the run", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { flagged: ["fixed-since"], other: ["gone-too"] });
    const checks = [flags("flagged", []), flags("other", [])];
    const run = audit({ outputRoot: root, checks, only: ["other"] });
    assert.deepEqual(
      run.staleAccepted.flatMap((s) => s.entries.map((e) => e.checkId)),
      ["other"],
      "--only other says nothing about what `flagged` would find",
    );
  } finally {
    cleanup();
  }
});

test("an acceptance is not judged when its check was skipped or threw", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { skipped: ["a"], threw: ["b"] });
    const checks = [
      flags("skipped", [], { run: () => ({ skipped: "its input is not on this machine" }) }),
      flags("threw", [], {
        run: () => {
          throw new Error("boom");
        },
      }),
    ];
    assert.deepEqual(audit({ outputRoot: root, checks }).staleAccepted, []);
  } finally {
    cleanup();
  }
});

test("a unit-scope check is judged unit by unit, so one skipped unit does not hide the rest", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { perUnit: ["chapter-1/x", "chapter-1/gone", "chapter-2/gone"] });
    const perUnit = defineCheck({
      id: "perUnit",
      title: "perUnit",
      scope: "unit",
      tier: "ACK",
      run: ({ unit }) =>
        unit.name === "chapter-2"
          ? { skipped: "no corpus in this unit" }
          : { findings: [{ key: "x", message: "x flagged" }] },
    });
    const run = audit({ outputRoot: root, checks: [perUnit] });
    assert.deepEqual(
      run.staleAccepted.flatMap((s) => s.entries.map((e) => e.key)),
      ["chapter-1/gone"],
    );
  } finally {
    cleanup();
  }
});

test("an acceptance under a check id that no longer exists is a leftover", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { "renamed-long-ago": ["a"] });
    const run = audit({ outputRoot: root, checks: [flags("flagged", [])] });
    assert.deepEqual(
      run.staleAccepted.flatMap((s) => s.entries.map((e) => [e.checkId, e.why])),
      [["renamed-long-ago", "no check has this id any more"]],
    );
  } finally {
    cleanup();
  }
});

test("an acceptance under a check that does not run on this collection is a leftover", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    accept(root, "epubs/book", { coursesOnly: ["a"] });
    const coursesOnly = flags("coursesOnly", ["a"], {
      appliesTo: (collection) => collection.kind === "course",
    });
    const run = audit({ outputRoot: root, checks: [coursesOnly] });
    assert.deepEqual(
      run.staleAccepted.flatMap((s) => s.entries.map((e) => e.why)),
      ["its check does not run on this collection"],
    );
    // No check produced a result for the collection, and its section is still printed for the note.
    assert.match(text(run), /── book ─+\n {2}· accepted findings/);
  } finally {
    cleanup();
  }
});

test("each collection is judged against its own findings only", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    book(root);
    writeUnit(root, "epubs/other/chapter-1", { items: [card("c")] });
    // The same key, accepted in both. Only `book` still raises it.
    accept(root, "epubs/book", { flagged: ["shared-key"] });
    accept(root, "epubs/other", { flagged: ["shared-key"] });
    const perCollection = defineCheck({
      id: "flagged",
      title: "flagged",
      scope: "collection",
      tier: "ACK",
      run: ({ collection }) => ({
        findings: collection.slug === "book" ? [{ key: "shared-key", message: "flagged" }] : [],
      }),
    });
    const run = audit({ outputRoot: root, checks: [perCollection] });
    assert.deepEqual(
      run.staleAccepted.map((s) => s.label),
      ["other"],
      "a finding in one collection does not keep another collection's acceptance alive",
    );
  } finally {
    cleanup();
  }
});
