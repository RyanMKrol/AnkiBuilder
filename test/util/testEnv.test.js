import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isTestEnv, assertExternalCallAllowed } from "../../src/util/testEnv.js";
import * as translateRunners from "../../src/translate/runClaude.js";
import * as epubRunners from "../../src/corpus/epubLlmRunClaude.js";

const translateRunClaude = translateRunners.runClaude;
const epubRunClaude = epubRunners.runClaude;

test("isTestEnv detects the node:test runner", () => {
  assert.equal(isTestEnv(), true);
});

test("assertExternalCallAllowed refuses under the runner, and says what to do instead", () => {
  assert.throws(() => assertExternalCallAllowed("spend money"), /inject a stub instead/);
});

// The guard that matters: a test which forgets to inject a stub runner fails loudly instead of
// quietly spawning (and paying for) a real model call.
test("neither runClaude will spawn a real `claude` from a test", () => {
  assert.throws(() => translateRunClaude("hello"), /refusing to spawn/);
  assert.throws(() => epubRunClaude("hello"), /refusing to spawn/);
});

// Same guard, over EVERY per-pass runner. Each pass now has its own wrapper, and a new one wired
// straight to `spawnSync` instead of through the shared core would be a silent hole in the refusal.
test("no per-pass runner will spawn a real `claude` from a test", () => {
  const runners = Object.entries({ ...translateRunners, ...epubRunners }).filter(
    // Functions only: both modules also export their pinning TABLE, which is data and not callable.
    ([name, value]) =>
      typeof value === "function" &&
      name !== "runClaudeAsync" &&
      name !== "runKanjiOrthographyClaude",
  );
  assert.ok(runners.length >= 12, `expected every pass to have a runner, saw ${runners.length}`);
  for (const [name, runner] of runners) {
    assert.throws(() => runner("hello"), /refusing to spawn/, `${name} did not refuse`);
  }
});

test("the async runners refuse too", async () => {
  await assert.rejects(() => translateRunners.runClaudeAsync("hello"), /refusing to spawn/);
  await assert.rejects(
    () => translateRunners.runKanjiOrthographyClaude("hello"),
    /refusing to spawn/,
  );
});

test("an explicit opt-out env var lifts the refusal", () => {
  process.env.ANKI_BUILDER_ALLOW_LLM_IN_TESTS = "1";
  try {
    assert.doesNotThrow(() => assertExternalCallAllowed("spend money"));
  } finally {
    delete process.env.ANKI_BUILDER_ALLOW_LLM_IN_TESTS;
  }
});

// ---------------------------------------------------------------------------
// A test file run directly: `node test/foo.test.js`, no `--test`. node:test runs the tests but sets
// no NODE_TEST_CONTEXT, so a guard keyed on that variable alone is off in exactly this mode. A
// fixture reached the real dedup library that way.
//
// Each probe is a child process with both variables removed, so the ONLY thing separating the two
// is the name of the entry script. It imports the repo's src by absolute path and prints what it
// sees. Neither probe writes anything: libraryHome() only computes a path.
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

function probe(fileName) {
  const dir = mkdtempSync(join(tmpdir(), "test-env-probe-"));
  try {
    const file = join(dir, fileName);
    const src = (path) => JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", path)).href);
    // Dynamic import, so the probe runs whether node reads a bare tmpdir .js as CommonJS or as ESM.
    writeFileSync(
      file,
      `Promise.all([import(${src("model/index.js")}), import(${src("util/testEnv.js")})]).then(
         ([model, env]) => {
           console.log(JSON.stringify({
             libraryHome: model.libraryHome(),
             isTestEnv: env.isTestEnv(),
             underTestRunner: env.underTestRunner(),
           }));
         },
       );`,
    );
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_ENV;
    delete env.ANKI_BUILDER_ALLOW_REAL_LIBRARY_IN_TESTS;
    const result = spawnSync(process.execPath, [file], { env, encoding: "utf-8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a test file run directly, without --test, is still a test context", () => {
  const seen = probe("probe.test.js");
  assert.equal(seen.underTestRunner, true);
  assert.equal(seen.isTestEnv, true);
  assert.ok(
    !seen.libraryHome.startsWith(REPO_ROOT + sep),
    `expected a scratch library outside the checkout, got ${seen.libraryHome}`,
  );
  assert.ok(seen.libraryHome.startsWith(resolve(tmpdir()) + sep), seen.libraryHome);
});

test("the .mjs and .cjs spellings of a test file count too", () => {
  assert.equal(probe("probe.test.mjs").underTestRunner, true);
  assert.equal(probe("probe.test.cjs").underTestRunner, true);
});

// The other half: the same process under any other name is production, and gets the real library.
// Without this pinned, a detection that was simply always true would pass the test above.
test("an ordinary script with the same environment is NOT a test context", () => {
  const seen = probe("probe.js");
  assert.equal(seen.underTestRunner, false);
  assert.equal(seen.isTestEnv, false);
  assert.equal(seen.libraryHome, join(REPO_ROOT, ".anki-builder"));
});
