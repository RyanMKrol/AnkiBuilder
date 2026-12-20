import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { makeOutputRoot, writeUnit, writeRaw, card } from "../audit/fixture.js";

/**
 * End-to-end tests for the two `scripts/` entry points, against a THROWAWAY output root.
 *
 * `scripts/` was thirteen files and 1,653 lines with no tests at all, and it is where roughly ten
 * new tools are about to land. The rule this workstream adopts, which the codebase already
 * half-followed: anything that reasons about or mutates `output/` keeps its logic in `src/` behind
 * unit tests, and the `.mjs` is arg parsing plus reporting. These tests cover the half that is left
 * — that the arg parsing, the scope filter and the EXIT CODE are what the pipeline docs claim. A
 * shipped arg-parsing bug was once fixed with a defensive comment rather than a test.
 *
 * Every run points at a tmpdir. Nothing here can see the repo's own `output/`, which the suite-wide
 * durable-write guard would fail the build over anyway.
 */

const REPO = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

function run(script, args) {
  const out = spawnSync(process.execPath, [join(REPO, "scripts", script), ...args], {
    cwd: REPO,
    encoding: "utf-8",
  });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

/** A book, a course, a template deck, and one deliberately broken unit of each kind. */
function fixtureRoot() {
  const { root, cleanup } = makeOutputRoot();
  writeUnit(root, "epubs/book/chapter-1", {
    meta: { epubHash: "h", chapterNumber: 11, reviewed: true },
    items: [card("ok")],
  });
  writeUnit(root, "epubs/book/chapter-1-extras", { items: [card("drill")] });
  writeUnit(root, "courses/course/lesson-1", { items: [card("lesson")] });
  writeUnit(root, "templates/numbers/ja", {
    meta: { sourceType: "template" },
    items: [card("one")],
  });
  return { root, cleanup };
}

test("preflight --all reports a coverage header naming every collection and unit shape", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { status, stdout } = run("preflight.mjs", ["--all", root]);
    assert.match(stdout, /2 unit, 1 extras, 1 template/);
    assert.match(stdout, /1 course, 1 epub, 1 template/);
    assert.equal(status, 0, stdout);
  } finally {
    cleanup();
  }
});

test("preflight exits 1 on a FAIL finding and names the unit", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    // A hand-authored extras unit with editorial spaces — the exact drift the spacing check exists
    // for, and the one shape that can still produce it.
    writeUnit(root, "epubs/book/chapter-2-extras", {
      items: [card("spaced", { target: "これは ペン です" })],
    });
    const { status, stdout } = run("preflight.mjs", ["--all", root]);
    assert.equal(status, 1);
    assert.match(stdout, /chapter-2-extras\/spaced\.target/);
    assert.match(stdout, /FAIL finding\(s\)/);
  } finally {
    cleanup();
  }
});

/**
 * There is deliberately no end-to-end ACK case here: after the collection-isolation ruling
 * (2026-08-14) the registry has no ACK-tier check left, because the only two were the
 * cross-collection comparisons that ruling removed. The tier, the acceptance file and the
 * --accept plumbing are all still live and are covered in-process, with a synthetic check, in
 * test/audit/registry.test.js. What is asserted here is the CLI half that has no other home: that
 * --accept parses, reports honestly when there is nothing to accept, and exits 0.
 */
test("--accept says so when there is nothing to accept, and never invents a finding", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { status, stdout } = run("preflight.mjs", ["--all", root, "--accept", "--note", "x"]);
    assert.equal(status, 0);
    assert.match(stdout, /nothing to accept — no unreviewed ACK findings/);
  } finally {
    cleanup();
  }
});

test("no ACK-tier check is registered, so preflight cannot ask for a cross-collection judgement", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { stdout } = run("preflight.mjs", ["--all", root, "--verbose"]);
    assert.doesNotMatch(stdout, /\[ACK\]/);
    assert.doesNotMatch(stdout, /cross-collection|cross-deck/);
  } finally {
    cleanup();
  }
});

test("preflight --scope runs only that scope's checks", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const unitOnly = run("preflight.mjs", ["--all", root, "--scope", "unit", "--verbose"]);
    assert.match(unitOnly.stdout, /✓ schema/);
    assert.doesNotMatch(unitOnly.stdout, /card ids/, "card-ids is collection scope");

    // `workspace` selects nothing today: the only workspace-scope checks compared two collections,
    // and collections are isolated. The scope itself stays as a mechanism.
    const workspace = run("preflight.mjs", ["--all", root, "--scope", "workspace", "--verbose"]);
    assert.match(workspace.stdout, /0 check\(s\) declared/);
    assert.equal(workspace.status, 0);
    // Nothing ran, so it must not say clean.
    assert.match(workspace.stdout, /no checks were selected, so nothing was checked/);
    assert.doesNotMatch(workspace.stdout, /preflight clean/);
  } finally {
    cleanup();
  }
});

test("preflight on ONE collection dir works for a book, a course and a template deck", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    for (const [dir, expect] of [
      [join(root, "epubs/book"), /1 epub/],
      [join(root, "courses/course"), /1 course/],
      [join(root, "templates/numbers/ja"), /1 template/],
    ]) {
      const { stdout } = run("preflight.mjs", [dir]);
      assert.match(stdout, expect, dir);
    }
  } finally {
    cleanup();
  }
});

test("an empty output root exits 0 and says so, rather than reading as clean", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    const { status, stdout } = run("preflight.mjs", ["--all", root]);
    assert.equal(status, 0);
    assert.match(stdout, /\(no collections found under/);
  } finally {
    cleanup();
  }
});

test("preflight --schema-only is what validate-decks runs, and both see the template unit", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    // A template unit with a bad field type: only reachable at all because the shared loader knows
    // the templates/<name>/<lang> shape. The old preflight regex could not match it.
    writeUnit(root, "templates/numbers/ja", {
      meta: { sourceType: "template" },
      items: [card("bad", { english: 7 })],
    });
    const preflight = run("preflight.mjs", ["--all", root, "--schema-only"]);
    const validate = run("validate-decks.mjs", [root]);
    assert.equal(preflight.status, 1);
    assert.equal(validate.status, 1);
    for (const out of [preflight.stdout, validate.stdout]) {
      assert.match(out, /numbers\/ja/);
      assert.match(out, /cards\.json/);
    }
  } finally {
    cleanup();
  }
});

test("a foreign .apkg in a collection dir is a FAIL, and the collection's own package is not", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    writeRaw(root, "courses/course/course.apkg", "own");
    const clean = run("preflight.mjs", ["--all", root, "--only", "stray-package"]);
    assert.equal(clean.status, 0, clean.stdout);

    writeRaw(root, "courses/course/some-other-book.apkg", "FOREIGN");
    const dirty = run("preflight.mjs", ["--all", root, "--only", "stray-package"]);
    assert.equal(dirty.status, 1);
    assert.match(dirty.stdout, /some-other-book\.apkg is not this collection's package/);
  } finally {
    cleanup();
  }
});

test("extras-duplicate-check reports without --apply and exits 2, writing nothing", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    writeUnit(root, "epubs/book/chapter-4", {
      items: [card("pen-a", { target: "ペン", english: "Pen" })],
    });
    writeUnit(root, "epubs/book/chapter-5", {
      items: [card("pen-b", { target: "ペン", english: "Pen" })],
    });
    const { status, stdout } = run("extras-duplicate-check.mjs", [join(root, "epubs/book")]);
    // Exit 2 is the script's "found something, changed nothing" code.
    assert.equal(status, 2);
    assert.match(stdout, /would exclude/);
    assert.doesNotMatch(stdout, /wrote /);
  } finally {
    cleanup();
  }
});

test("extras-duplicate-check --apply refuses a group whose glosses disagree", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    // The live に case in miniature: a number and a particle sharing one spelling.
    writeUnit(root, "epubs/book/chapter-4", {
      items: [card("num-2", { target: "に", english: "2" })],
    });
    writeUnit(root, "epubs/book/chapter-5", {
      items: [card("ni-particle", { target: "に", english: "To (particle)" })],
    });
    const { status, stdout } = run("extras-duplicate-check.mjs", [
      join(root, "epubs/book"),
      "--apply",
    ]);
    assert.equal(status, 0);
    assert.match(stdout, /two senses, not a duplicate/);
    assert.match(stdout, /excluded 0 duplicate/);
    assert.doesNotMatch(stdout, /wrote /);
  } finally {
    cleanup();
  }
});

/**
 * A filter that selects nothing is a usage error, exit 2. Each of these used to run zero checks,
 * print "preflight clean" and exit 0, which is the one thing a gate must never do.
 */
test("an unknown check id exits 2 and lists the valid ids", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { status, stdout, stderr } = run("preflight.mjs", ["--all", root, "--only", "card-idz"]);
    assert.equal(status, 2);
    assert.match(stderr, /unknown check id: card-idz\. Valid ids: .*\bcard-ids\b/);
    assert.match(stderr, /Nothing was checked\./);
    assert.doesNotMatch(stdout, /preflight clean/);

    // One typo among several ids is still refused, and so is a real id under --schema-only.
    const mixed = run("preflight.mjs", ["--all", root, "--only", "card-ids,spacng"]);
    assert.equal(mixed.status, 2);
    assert.match(mixed.stderr, /unknown check id: spacng\./);
    const narrowed = run("preflight.mjs", ["--all", root, "--schema-only", "--only", "card-ids"]);
    assert.equal(narrowed.status, 2);
    assert.match(narrowed.stderr, /unknown check id: card-ids\. Valid ids: schema$/m);
  } finally {
    cleanup();
  }
});

test("an unknown scope exits 2 and lists the valid scopes", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { status, stdout, stderr } = run("preflight.mjs", ["--all", root, "--scope", "unti"]);
    assert.equal(status, 2);
    assert.match(stderr, /unknown scope: unti\. Valid scopes: unit, collection, workspace/);
    assert.doesNotMatch(stdout, /preflight clean/);

    // A real check in a scope the run left out selects nothing either.
    const crossed = run("preflight.mjs", ["--all", root, "--scope", "unit", "--only", "card-ids"]);
    assert.equal(crossed.status, 2);
    assert.match(
      crossed.stderr,
      /check card-ids is collection scope, which --scope unit leaves out/,
    );
  } finally {
    cleanup();
  }
});

test("an unknown flag exits 2 and lists the known flags, and a value flag needs its value", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const { status, stdout, stderr } = run("preflight.mjs", ["--all", root, "--verbsoe"]);
    assert.equal(status, 2);
    assert.match(stderr, /unknown flag --verbsoe\. Nothing was done\./);
    assert.match(stderr, /known flags: --all, --schema-only, --verbose, --accept, --scope <value>/);
    assert.equal(stdout, "");

    const noValue = run("preflight.mjs", ["--all", root, "--only"]);
    assert.equal(noValue.status, 2);
    assert.match(noValue.stderr, /--only needs a value/);

    // No target at all is the same kind of mistake, so it is the same exit code.
    const noTarget = run("preflight.mjs", ["--verbose"]);
    assert.equal(noTarget.status, 2);
    assert.match(noTarget.stderr, /usage: preflight\.mjs/);
  } finally {
    cleanup();
  }
});

/**
 * The scoped accept, end to end, with the command taken from the report itself.
 *
 * The hint used to read `preflight.mjs --accept --only <id>`, which names no target and exits with
 * the usage message. This runs what the report prints, as printed, and checks that it accepted the
 * one collection it named and left the other collection's identical finding unreviewed.
 */
test("the accept command the report prints runs as written and accepts only what it names", () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const stuck = (id) => card(id, { audioMarkerStuck: true });
    writeUnit(root, "epubs/book/chapter-3", { items: [stuck("book-clip")] });
    writeUnit(root, "courses/course/lesson-3", { items: [stuck("course-clip")] });
    const book = join(root, "epubs/book");
    const course = join(root, "courses/course");
    const only = ["--only", "audio-markers"];

    const before = run("preflight.mjs", [book, ...only]);
    assert.equal(before.status, 1, before.stdout);
    const hint = before.stdout.match(/accept these with: {2}(node scripts\/preflight\.mjs .*)$/m);
    assert.ok(hint, before.stdout);
    assert.equal(
      hint[1],
      `node scripts/preflight.mjs ${book} --only audio-markers --accept --note "why these are fine"`,
    );

    // Split the printed command the way a shell would. The fixture path has no spaces, so the only
    // quoted argument is the note.
    const [, script, ...printed] = hint[1]
      .match(/"[^"]*"|\S+/g)
      .map((a) => a.replace(/^"|"$/g, ""));
    assert.equal(script, "scripts/preflight.mjs");
    const accepted = run("preflight.mjs", printed);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stdout, /accepted 1 finding\(s\) into 1 acknowledgement file\(s\)/);

    const record = JSON.parse(readFileSync(join(book, ".preflight-accepted.json"), "utf-8"));
    assert.deepEqual(Object.keys(record.accepted), ["audio-markers"]);
    assert.deepEqual(Object.keys(record.accepted["audio-markers"]), ["chapter-3/book-clip"]);
    assert.equal(
      record.accepted["audio-markers"]["chapter-3/book-clip"].note,
      "why these are fine",
    );

    // The book is clear; the course's finding was never looked at and still blocks.
    assert.equal(run("preflight.mjs", [book, ...only]).status, 0);
    assert.equal(existsSync(join(course, ".preflight-accepted.json")), false);
    const courseRun = run("preflight.mjs", [course, ...only]);
    assert.equal(courseRun.status, 1);
    assert.match(courseRun.stdout, /lesson-3\/course-clip ships a clip with the TTS end marker/);
  } finally {
    cleanup();
  }
});

test("a long report through a pipe still ends with the verdict", () => {
  // The script used to call process.exit() straight after printing. On macOS a pipe is written
  // asynchronously, so anything past the pipe's buffer was dropped, and what was dropped was the
  // end of the report: the verdict. `preflight --all | tail -3` showed three findings instead.
  const { root, cleanup } = fixtureRoot();
  try {
    const items = Array.from({ length: 4000 }, (_, i) =>
      card(`spaced-card-with-a-long-id-${i}`, { target: `これは ペン です ${i}` }),
    );
    writeUnit(root, "epubs/book/chapter-2-extras", { items });

    for (const script of ["preflight.mjs", "validate-decks.mjs"]) {
      const args = script === "preflight.mjs" ? ["--all", root] : [root];
      const { status, stdout } = run(script, args);
      const lines = stdout.trimEnd().split("\n");
      if (script === "preflight.mjs") {
        assert.equal(status, 1);
        assert.ok(stdout.length > 200_000, "the report is long enough to overrun a pipe buffer");
        // The verdict is the last few lines; an INFO count may follow it.
        const end = lines.slice(-4).join("\n");
        assert.match(end, /^\d+ FAIL finding\(s\) in \d+ check run\(s\)$/m, script);
        assert.match(end, /^FAIL blocks\./m, script);
      } else {
        assert.equal(status, 0);
        assert.equal(lines.at(-1), "preflight clean", script);
      }
    }
  } finally {
    cleanup();
  }
});
