import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

// The prose surfaces describe a system they cannot see, so they drift silently: a script gets
// deleted and the doc telling you to run it stays, a script gets added and no doc mentions it, a
// rename lands everywhere except the walkthrough. Each of those was live in this repo when this test
// was written. None of it is caught by lint, tests or CI, because none of it is code.
//
// What this checks is mechanical only — that a named file exists, that a shipped tool is mentioned
// somewhere, that a renamed artifact is not still called by its old name. Whether a doc's CLAIMS are
// true is a human job; this just removes the class of drift a machine can see.

const REPO = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

// The docs this project OWNS. `docs/designs/` is deliberately out: a design doc names things the
// plan intends to build, and holding a plan to "it exists already" would be backwards.
const DOC_ROOTS = [
  "README.md",
  "CLAUDE.md",
  "docs",
  ".claude/skills/build-anki-deck",
  ".claude/skills/onboard-epub",
  ".harness/custom/docs/DECISIONS.md",
];

/** Every markdown file under the given repo-relative roots, as `{ path, text }`. */
function markdownUnder(roots) {
  const found = [];
  const walk = (path) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
    } else if (path.endsWith(".md") && !path.includes(join("docs", "designs"))) {
      found.push(path);
    }
  };
  for (const root of roots) walk(join(REPO, root));
  return found.map((path) => ({
    path: path.slice(REPO.length + 1),
    text: readFileSync(path, "utf-8"),
  }));
}

const DOCS = markdownUnder(DOC_ROOTS);

// `scripts/foo.mjs`, but not `.harness/scripts/foo.mjs` — that tree belongs to the harness.
const SCRIPT_REFERENCE = /(^|[^/\w])scripts\/([\w.-]+\.mjs)/g;

test("every scripts/ path named in a doc exists on disk", () => {
  const missing = [];
  for (const doc of DOCS) {
    for (const [, , file] of doc.text.matchAll(SCRIPT_REFERENCE)) {
      if (!existsSync(join(REPO, "scripts", file))) missing.push(`${doc.path} → scripts/${file}`);
    }
  }
  assert.deepEqual(missing, [], `docs point at scripts that do not exist:\n${missing.join("\n")}`);
});

test("every script in scripts/ is mentioned by at least one doc", () => {
  const prose = DOCS.map((d) => d.text).join("\n");
  const unmentioned = readdirSync(join(REPO, "scripts")).filter((file) => !prose.includes(file));
  assert.deepEqual(
    unmentioned,
    [],
    `these scripts are undiscoverable — document them or delete them:\n${unmentioned.join("\n")}`,
  );
});

test("the old deck.apkg name appears only on lines explicitly marked legacy", () => {
  const unmarked = [];
  for (const doc of DOCS) {
    doc.text.split("\n").forEach((line, i) => {
      if (line.includes("deck.apkg") && !/legacy/i.test(line)) {
        unmarked.push(`${doc.path}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    unmarked,
    [],
    `packages are named after their folder; say so, or mark the mention "legacy":\n${unmarked.join("\n")}`,
  );
});

// Four prose surfaces describe one system, and nothing said which one wins when they disagree.
test("SKILL.md and PIPELINE.md each declare what they are authoritative for", () => {
  const skill = readFileSync(join(REPO, ".claude/skills/build-anki-deck/SKILL.md"), "utf-8");
  const pipeline = readFileSync(join(REPO, "docs/PIPELINE.md"), "utf-8");
  assert.match(skill, /normative for .*procedure/i);
  assert.match(pipeline, /no procedure/i);
});

// The card rules live in two files, and neither is a subset of the other. The shared file is
// injected into every model pass; the skill reference is what a session reads when it writes cards
// by hand. For months the reference called itself the full statement and the shared file a subset,
// so hand-authoring sessions were sent to the reference alone and never saw the rules only the
// shared file holds (a proper name is not a card, among others).
test("the card-rules reference sends its reader to the shared rules and claims no more than it holds", () => {
  const skillDir = ".claude/skills/build-anki-deck";
  const read = (path) => readFileSync(join(REPO, skillDir, path), "utf-8");
  const reference = read("references/card-authoring-rules.md");

  assert.match(
    reference,
    /docs\/card-rules-shared\.md/,
    "the reference must point at the shared rules",
  );
  assert.doesNotMatch(
    reference,
    /canonical|full statement|full rulebook|cross-pass subset/i,
    "the reference is not the whole rulebook: the shared file holds rules it does not restate",
  );

  // The two places that send a hand-authoring session to the reference have to send it to both.
  for (const pointer of ["SKILL.md", "references/augment-pathway.md"]) {
    assert.match(
      read(pointer),
      /card-rules-shared\.md/,
      `${pointer} must name the shared rules too`,
    );
  }
});

// A spent migration ran once against the live decks, and its header says not to run it again
// (test/scripts/spentMigrations.test.js keeps that header honest). A doc may say what one did. It
// may not show one as a command, because a command in a procedure is a thing an agent session runs:
// card-authoring-rules.md offered `enhance-card-notes.mjs --only <unit>` for months after the script
// was marked spent, and that script rewrites the notes of delivered units.
//
// "Shown as a command" means one of two shapes: the script named inside a fenced code block, or the
// script named straight after `node` anywhere. A bare `scripts/foo.mjs` in a sentence is neither.
test("no spent migration is shown as a runnable command in the procedure docs", () => {
  const spent = readdirSync(join(REPO, "scripts")).filter((name) =>
    /^\/\/ SPENT: \d{4}-\d{2}-\d{2}/m.test(readFileSync(join(REPO, "scripts", name), "utf-8")),
  );
  assert.ok(spent.length > 0, "found no script with a SPENT header, so this test checks nothing");

  const procedureDocs = markdownUnder([
    "README.md",
    "CLAUDE.md",
    "docs/PIPELINE.md",
    ".claude/skills/build-anki-deck",
    ".claude/skills/build-reading-deck",
    ".claude/skills/convert-book",
    ".claude/skills/onboard-epub",
  ]);

  const runnable = [];
  for (const doc of procedureDocs) {
    let fenced = false;
    doc.text.split("\n").forEach((line, i) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return;
      }
      for (const name of spent) {
        if (!line.includes(name)) continue;
        const afterNode = new RegExp(`\\bnode\\s+\\S*${name.replace(/\./g, "\\.")}`).test(line);
        if (fenced || afterNode) runnable.push(`${doc.path}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    runnable,
    [],
    `a spent migration must not be offered as a command. Say what it did, in prose:\n${runnable.join("\n")}`,
  );
});
