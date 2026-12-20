// A test file by this repo's naming: test/**/*.test.js, plus the .mjs and .cjs spellings.
const TEST_FILE = /\.test\.[cm]?js$/;

/**
 * Is this process running tests? The one definition of a test context, shared by isTestEnv() below
 * and by libraryHome() in src/model/index.js so the two cannot drift.
 *
 * Two signals, either is enough:
 *
 * - NODE_TEST_CONTEXT, which `node --test` sets in every child it spawns. That covers `npm test`
 *   and `node --test test/foo.test.js`, and it is inherited by anything those children spawn.
 * - The entry script is itself a test file (`node test/foo.test.js`, no `--test`). node:test still
 *   runs the tests in that mode but sets no variable at all. A fixture from
 *   test/server/index.test.js reached the real dedup library on 2026-10-19, two months after
 *   libraryHome() got its redirect, and this is the mode that redirect could not see.
 *
 * What this does NOT cover: a process spawned by a directly-run test file. It inherits no
 * NODE_TEST_CONTEXT and its own entry script is not a test file, so it looks like production. A test
 * that spawns the CLI or a script has to hand it scratch paths itself.
 */
export function underTestRunner() {
  return Boolean(process.env.NODE_TEST_CONTEXT) || TEST_FILE.test(process.argv[1] ?? "");
}

/**
 * underTestRunner(), or NODE_ENV=test. Use this for a REFUSAL, where being wrong is loud and names
 * its own way out. A silent redirect (libraryHome) must use underTestRunner() instead: a real build
 * run from a shell that exports NODE_ENV=test would otherwise write somewhere else without a word.
 */
export function isTestEnv() {
  return underTestRunner() || process.env.NODE_ENV === "test";
}

/**
 * Guard for anything that spends real money or real time on an external service. Every LLM pass in
 * this pipeline takes an injectable `runClaude`, and a test is expected to pass a stub — but forgetting
 * to inject one is silent: the test simply passes, slowly, having spawned a real model call. So the
 * refusal lives in the code rather than in the discipline of whoever writes the next test.
 *
 * Set ANKI_BUILDER_ALLOW_LLM_IN_TESTS=1 for a deliberate end-to-end check against the real CLI.
 */
export function assertExternalCallAllowed(what) {
  if (isTestEnv() && !process.env.ANKI_BUILDER_ALLOW_LLM_IN_TESTS) {
    throw new Error(
      `refusing to ${what} under the test runner — inject a stub instead ` +
        `(or set ANKI_BUILDER_ALLOW_LLM_IN_TESTS=1 if you really mean to call the live model)`,
    );
  }
}
