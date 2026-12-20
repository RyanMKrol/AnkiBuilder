import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_CHECKS, audit, formatReport } from "../../src/audit/index.js";
import { listUntrackedFiles, makeReviewedUntrackedCheck } from "../../src/audit/checks/tracked.js";
import { makeOutputRoot, writeUnit, card } from "./fixture.js";

/**
 * The reviewed-untracked check: a signed-off unit whose JSON git does not hold.
 *
 * Most of these hand the check a fake git answer, so they need no repository. The last two run the
 * real call: once in a plain tmpdir (not a work tree), once in a scratch repository created there.
 */

const ID = "reviewed-untracked";

function runWith(root, listUntracked) {
  const calls = [];
  const check = makeReviewedUntrackedCheck({
    listUntracked: (dir, paths) => {
      calls.push({ dir, paths });
      return listUntracked(dir, paths);
    },
  });
  const run = audit({ outputRoot: root, checks: [check] });
  return { run, calls, findings: run.results.flatMap((r) => r.findings) };
}

const everythingUntracked = (dir, paths) => ({ untracked: paths });

test("reviewed-untracked: a reviewed unit git does not track is a FAIL naming the file", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { meta: { reviewed: true }, items: [card("a")] });
    const { run, findings } = runWith(root, everythingUntracked);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "chapter-1/cards.json");
    assert.match(
      findings[0].message,
      /chapter-1\/cards\.json is reviewed and git does not track it/,
    );
    assert.match(findings[0].message, /git add ".*chapter-1\/cards\.json"/);
    assert.equal(run.failCount, 1);
    assert.equal(run.exitCode, 1);
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: both files of a done unit are checked, in one call per collection", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    const corpus = { meta: { targetLanguage: "ja", sourceType: "epub" }, items: [] };
    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")], corpus });
    writeUnit(root, "epubs/book/chapter-2", { meta: { reviewed: true }, items: [card("b")] });
    const { calls, findings } = runWith(root, everythingUntracked);
    assert.equal(calls.length, 1, "one git call for the whole collection");
    assert.deepEqual(calls[0].paths.sort(), [
      "chapter-1/cards.json",
      "chapter-1/corpus.json",
      "chapter-2/cards.json",
    ]);
    assert.deepEqual(findings.map((f) => f.key).sort(), calls[0].paths);
    assert.match(findings.find((f) => f.key === "chapter-1/corpus.json").message, /is done/);
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: a corpus marked reviewed counts, even before its cards say so", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    const corpus = {
      meta: { targetLanguage: "ja", sourceType: "epub", reviewed: true },
      items: [],
    };
    writeUnit(root, "epubs/book/chapter-1", { items: [card("a")], corpus });
    const { findings } = runWith(root, (dir, paths) => ({
      untracked: paths.filter((path) => path.endsWith("corpus.json")),
    }));
    assert.deepEqual(
      findings.map((f) => f.key),
      ["chapter-1/corpus.json"],
    );
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: an unreviewed unit is not reported, and git is not asked about it", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { items: [card("a")] });
    const alone = runWith(root, everythingUntracked);
    assert.deepEqual(alone.findings, []);
    assert.equal(alone.calls.length, 0, "a build in progress costs no git call");

    writeUnit(root, "epubs/book/chapter-2", { meta: { reviewed: true }, items: [card("b")] });
    const beside = runWith(root, everythingUntracked);
    assert.deepEqual(beside.calls[0].paths, ["chapter-2/cards.json"]);
    assert.deepEqual(
      beside.findings.map((f) => f.key),
      ["chapter-2/cards.json"],
    );
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: a tracked or ignored file is not a finding", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")] });
    const { run, findings } = runWith(root, () => ({ untracked: [] }));
    assert.deepEqual(findings, []);
    assert.equal(run.exitCode, 0);
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: a snapshot folder beside the units is never asked about", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")] });
    // A copy of the collection taken before a migration: unit-shaped folders one level down.
    writeUnit(root, "epubs/book/pre-migration-2026-09-24/chapter-1", {
      meta: { done: true },
      items: [card("a")],
    });
    const { calls, findings } = runWith(root, (dir, paths) => ({
      untracked: [...paths, "pre-migration-2026-09-24/chapter-1/cards.json"],
    }));
    assert.deepEqual(calls[0].paths, ["chapter-1/cards.json"]);
    assert.deepEqual(
      findings.map((f) => f.key),
      ["chapter-1/cards.json"],
      "a path git volunteers that is not a unit file is not a finding",
    );
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: with no git answer the check is skipped with the reason, and does not block", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")] });
    const { run } = runWith(root, () => ({ unavailable: "git is not installed" }));
    assert.equal(run.results[0].skipped, "git is not installed");
    assert.deepEqual(run.results[0].findings, []);
    assert.equal(run.exitCode, 0);
    assert.match(
      formatReport(run).join("\n"),
      /reviewed, not in git\s+skipped: git is not installed/,
    );
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: the real git call reports a folder outside any work tree, without throwing", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")] });
    const answer = listUntrackedFiles(join(root, "epubs/book"), ["chapter-1/cards.json"]);
    assert.equal(answer.unavailable, "this collection is not inside a git work tree");

    // The registered check, as preflight runs it: skipped, never a finding and never a throw.
    const [result] = audit({ outputRoot: root, checks: ALL_CHECKS, only: [ID] }).results;
    assert.equal(result.skipped, "this collection is not inside a git work tree");
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: the real git call reports a folder that does not exist, without throwing", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    const answer = listUntrackedFiles(join(root, "no-such-folder"), ["cards.json"]);
    assert.ok(answer.unavailable, "an unanswerable question is reported, not thrown");
  } finally {
    cleanup();
  }
});

test("reviewed-untracked: in a real scratch repository, only the untracked file is found", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    // The scratch repository lives in the fixture's tmpdir. GIT_* is stripped for the same reason
    // the check strips it: under a git hook those variables point every git at the real repository.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf-8" });

    writeUnit(root, "epubs/book/chapter-1", { meta: { done: true }, items: [card("a")] });
    writeUnit(root, "epubs/book/chapter-2", { meta: { done: true }, items: [card("b")] });
    writeUnit(root, "epubs/book/chapter-3", { meta: { done: true }, items: [card("c")] });
    writeUnit(root, "epubs/book/chapter-4", { items: [card("d")] });
    writeFileSync(join(root, ".gitignore"), "/epubs/book/chapter-3/\n");

    git("init", "--quiet", "--initial-branch=main");
    git("add", ".gitignore", "epubs/book/chapter-1/cards.json");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(root, "no-hooks")}`,
      "commit",
      "--quiet",
      "-m",
      "init",
    );

    const run = audit({ outputRoot: root, checks: ALL_CHECKS, only: [ID] });
    const [result] = run.results;
    assert.equal(result.skipped, null);
    assert.deepEqual(
      result.findings.map((f) => f.key),
      ["chapter-2/cards.json"],
      "chapter-1 is tracked, chapter-3 is ignored, chapter-4 is unreviewed",
    );
    assert.equal(run.exitCode, 1);
  } finally {
    cleanup();
  }
});
