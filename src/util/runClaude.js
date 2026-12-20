import { spawnSync, spawn } from "child_process";
import { assertExternalCallAllowed, isTestEnv } from "./testEnv.js";
import { MODEL_RANK, capabilityRank } from "./modelRank.js";

// One core for every `claude -p` call in the pipeline. Sonnet at medium effort was
// validated empirically for both prompt families (see the two wrapper modules'
// histories); one model/effort across the whole pipeline unless overridden.
const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_EFFORT = "medium";

// A hung `claude` used to hang the build forever with the run-dir claim held; every
// call now has a hard ceiling. 10 minutes is the floor every pass gets; the slow agentic
// passes raise it for themselves (see `defaults` below and the table in PIPELINE.md).
// Override with <SCOPE>_TIMEOUT_MS or ANKI_BUILDER_LLM_TIMEOUT_MS.
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

// How long the one retry waits before it spawns again. The retry used to be immediate, and the
// failures it exists for (a server-side throttle, a dropped connection) are the ones still in
// force a millisecond later, so it mostly spent a second call to fail the same way. Five seconds
// is short beside a pass that runs for minutes. ANKI_BUILDER_LLM_RETRY_DELAY_MS overrides it.
const DEFAULT_RETRY_DELAY_MS = 5000;

/**
 * The wait before the retry, in milliseconds.
 *
 * Zero under the test runner, so the suite's retry tests do not each sit for five seconds. The
 * override is honoured there too, which is how the tests exercise a real wait. `underTest` is a
 * parameter only so a test can ask what a real run would get.
 */
export function retryDelayMs({ underTest = isTestEnv() } = {}) {
  const setting = process.env.ANKI_BUILDER_LLM_RETRY_DELAY_MS;
  if (setting !== undefined && setting !== "") {
    const value = Number(setting);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return underTest ? 0 : DEFAULT_RETRY_DELAY_MS;
}

// The sync runner cannot await a timer: it is called from synchronous pass code and blocks on
// spawnSync already. Atomics.wait on a buffer nobody else holds is a plain blocking sleep.
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms) {
  return ms > 0 ? new Promise((done) => setTimeout(done, ms)) : Promise.resolve();
}

function firstSet(...values) {
  return values.find((value) => value !== undefined && value !== "");
}

/**
 * Model / effort / timeout for one call, most specific source first.
 *
 * `scopeEnvPrefix` is a list of env prefixes, narrowest first — a pass's OWN scope, then the family
 * scope it belongs to. That ordering is the whole point of the split: one knob used to cover chapter
 * extraction (whose misses are silent and unrecoverable) and the pedagogical sort (mechanically
 * validated, fails open), whose blast radii are not comparable. The family prefixes
 * (ANKI_BUILDER_EPUB_LLM, ANKI_BUILDER_TRANSLATE) stay in the chain, so anyone already setting one
 * keeps the behaviour they had.
 *
 * The TIMEOUT resolves through the same chain, and that is not a convenience. A single ceiling
 * shared with the effort knob turns a quality decision into a hard mid-pass abort with a misleading
 * error: raise a slow agentic pass to `high` under a 10-minute cap and it stops finishing, having
 * spent the money. Timeout travels with the scope it belongs to.
 *
 * Exported because a cached whole-book artifact records the model and effort that produced it
 * (src/corpus/artifactMeta.js), and a record derived from a second copy of this resolution order
 * would drift from the real one.
 */
export function resolvePinning(scopeEnvPrefix, defaults = {}) {
  const env = process.env;
  const prefixes = (Array.isArray(scopeEnvPrefix) ? scopeEnvPrefix : [scopeEnvPrefix]).filter(
    Boolean,
  );
  const scoped = (suffix) => prefixes.map((prefix) => env[`${prefix}_${suffix}`]);

  const model = firstSet(
    ...scoped("MODEL"),
    env.ANKI_BUILDER_LLM_MODEL,
    defaults.model,
    DEFAULT_MODEL,
  );
  const effort = firstSet(
    ...scoped("EFFORT"),
    env.ANKI_BUILDER_LLM_EFFORT,
    defaults.effort,
    DEFAULT_EFFORT,
  );
  const timeoutSetting = firstSet(...scoped("TIMEOUT_MS"), env.ANKI_BUILDER_LLM_TIMEOUT_MS);
  const timeout = Number(timeoutSetting) || Number(defaults.timeoutMs) || DEFAULT_TIMEOUT_MS;

  return { model, effort, timeout };
}

// ---------------------------------------------------------------------------------------------
// Pin order, checked where it is used
// ---------------------------------------------------------------------------------------------
//
// Every pin table declares which of its passes checks which (`checks: [...]`), and a test holds the
// TABLES to "a checker is pinned strictly above what it checks". The environment is not held to
// it: ANKI_BUILDER_LLM_MODEL=claude-sonnet-5 moves every pass at once, checkers included, and
// silently leaves a checker judging a pass on the same footing. So before a process's first model
// call, every table loaded in that process is resolved the way the calls will resolve it, and an
// inversion stops the run. ANKI_BUILDER_ALLOW_PIN_INVERSION=1 turns the refusal into a warning, for
// a deliberate cheap run.

const pinFamilies = [];

/**
 * A pin table announces itself here when its module loads. `pins` is `{ scope: { model, effort,
 * timeoutMs?, checks? } }`, and `prefixesFor(scope)` gives the env prefixes its runner resolves
 * with, narrowest first, exactly as that runner passes them to `resolvePinning`.
 */
export function registerPinFamily({ family, pins, prefixesFor }) {
  if (!pinFamilies.some((f) => f.family === family))
    pinFamilies.push({ family, pins, prefixesFor });
}

/** Every inversion the current environment produces, as sentences. Empty when all is in order. */
export function pinOrderProblems() {
  const problems = [];
  for (const { family, pins, prefixesFor } of pinFamilies) {
    const resolved = (scope) => resolvePinning(prefixesFor(scope), pins[scope]);
    for (const [scope, pin] of Object.entries(pins)) {
      for (const target of pin.checks ?? []) {
        if (!pins[target]) continue;
        const checker = resolved(scope);
        const checked = resolved(target);
        for (const side of [checker, checked]) {
          if (MODEL_RANK[side.model] === undefined) {
            problems.push(
              `${family}/${scope}: "${side.model}" is not in MODEL_RANK, so its order is unknown`,
            );
          }
        }
        if (capabilityRank(checker) <= capabilityRank(checked)) {
          problems.push(
            `${family}/${scope} (${checker.model}, ${checker.effort}) checks ${target} ` +
              `(${checked.model}, ${checked.effort}) but no longer outranks it`,
          );
        }
      }
    }
  }
  return [...new Set(problems)];
}

let pinOrderChecked = false;

function assertPinOrder() {
  if (pinOrderChecked) return;
  pinOrderChecked = true;
  const problems = pinOrderProblems();
  if (!problems.length) return;
  const message =
    `the environment's model overrides put a checking pass at or below what it checks:\n  - ` +
    `${problems.join("\n  - ")}\n` +
    `Unset the override (ANKI_BUILDER_LLM_MODEL moves every pass at once), or set ` +
    `ANKI_BUILDER_ALLOW_PIN_INVERSION=1 to run anyway.`;
  if (process.env.ANKI_BUILDER_ALLOW_PIN_INVERSION) {
    console.warn(`WARNING: ${message}`);
    return;
  }
  throw new Error(message);
}

/** Test seam: forget that the check ran, so a test can run it again under a different env. */
export function resetPinOrderCheck() {
  pinOrderChecked = false;
}

/**
 * Invokes the local `claude -p` CLI with the given prompt and returns its stdout.
 *
 * - The prompt rides on STDIN, not argv — several prompts embed whole card sets plus
 *   every earlier lesson's vocabulary and grow with book progress, heading for the OS
 *   ARG_MAX limit when passed as an argument.
 * - Each call has a timeout (default 10 min) and ONE retry on any failure (spawn
 *   error, non-zero exit, timeout), since a transient CLI hiccup shouldn't fail a
 *   whole prepare pass whose siblings all succeeded. The retry waits `retryDelayMs()`
 *   first. A quota refusal is never retried and never waits.
 * - Model/effort/timeout resolution, most specific wins: the pass's own scope
 *   (e.g. ANKI_BUILDER_EXTRACT_MODEL) → its family scope (ANKI_BUILDER_EPUB_LLM_MODEL) →
 *   the unified ANKI_BUILDER_LLM_MODEL → the pass's own built-in default → Sonnet-medium.
 *   See `resolvePinning` and the per-pass table in docs/PIPELINE.md.
 *
 * `scopeEnvPrefix` is the env prefix (or list of prefixes, narrowest first) to honor;
 * `defaults` is that pass's own built-in `{ model, effort, timeoutMs }`. `spawn` and
 * `sleep` are injectable for tests only.
 */
export function runClaudeWithPrompt(
  prompt,
  {
    scopeEnvPrefix,
    defaults,
    maxBuffer = 20 * 1024 * 1024,
    spawn = spawnSync,
    sleep = sleepSync,
  } = {},
) {
  assertExternalCallAllowed("spawn `claude -p`");
  assertPinOrder();

  const { model, effort, timeout } = resolvePinning(scopeEnvPrefix, defaults);

  if (quotaExhausted) throw new QuotaExhaustedError(quotaExhausted);

  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    // Only the retry waits, and only after a failure that was not a quota refusal: that one
    // throws below and never comes back round the loop.
    if (attempt > 0) sleep(retryDelayMs());
    try {
      return invokeOnce(prompt, { model, effort, timeout, maxBuffer, spawn });
    } catch (error) {
      lastError = error;
      // A quota refusal is not a transient hiccup: do not spend the retry, and do not let the rest
      // of the run spend anything either.
      if (looksLikeQuotaExhaustion(error.message)) {
        quotaExhausted = error.message;
        throw new QuotaExhaustedError(error.message);
      }
    }
  }
  throw lastError;
}

/**
 * The reason a `claude -p` run failed, from wherever the CLI put it.
 *
 * It reports a usage/quota refusal on STDOUT, not stderr, and this message used to interpolate
 * stderr alone — so a whole run of passes died with "exited with status 1: " and nothing after the
 * colon, and quota was indistinguishable from a bad flag or a malformed prompt. Both streams, always,
 * trimmed and capped so a megabyte of half-written JSON cannot bury the one line that explains it.
 */
/**
 * Every phrasing that means "the account is out of budget", not "the call was wrong".
 *
 * Kept as a list rather than one alternation because the CLI's wording is not ours to control and
 * this set only ever grows. Each entry is one FAMILY of phrasing, so a new variant usually means
 * widening an entry rather than appending a literal.
 *
 * The `<period> limit` entry is the one that matters most: the CLI says "You've hit your session
 * limit", and an earlier version of this predicate listed only "usage limit". "session limit"
 * matched nothing, so the breaker below never tripped on the single most common refusal there is.
 */
const QUOTA_PHRASINGS = [
  // "session limit", "usage limit", "weekly limit", "5-hour limit reached", …
  /\b(?:session|usage|rate|token|output|context|weekly|monthly|daily|hourly|\d+-hour)\s+limits?\b/i,
  // "you've hit your limit", "you have reached the limit for …"
  /\b(?:hit|reached|exceeded)\s+(?:your|the|its)\b[^.\n]{0,40}\blimits?\b/i,
  /\blimits?\s+(?:reached|exceeded)\b/i,
  /\bquota\b/i,
  /\btoo many requests\b/i,
  /\b429\b/i,
  /upgrade to increase/i,
];

/**
 * Does this failure look like the account's usage limit rather than a bad call?
 *
 * Worth distinguishing because a quota refusal is the one failure where retrying, and where
 * CONTINUING AT ALL, is pure waste: every remaining pass in the run will fail the same way. One
 * lesson build burned ten spawns after the limit was already reached, then reported five separate
 * "failed" passes as if they were five separate problems.
 *
 * Bias the matching WIDE. The two ways to be wrong are not symmetric: calling a real error "quota"
 * stops the run with a message saying to re-run when the window rolls over, and the next run finds
 * out otherwise in one pass. Missing a real quota refusal is the expensive one, because every
 * remaining pass then fails the same way and each reports itself as a separate problem.
 */
// The one throttle the CLI says, in words, is NOT the account's budget: "API Error: Server is
// temporarily limiting requests (not your usage limit) · Rate limited". It contains "usage limit",
// so the wide net above caught it, and a 1,650-picture glyph run stopped a third of the way in on
// 2026-10-15 while its twin run, throttled the same minute, carried on. It is transient: the
// caller's ordinary retry is the right response, not stopping the run.
const NOT_QUOTA = /not your usage limit|temporarily limiting requests/i;

export function looksLikeQuotaExhaustion(text) {
  const subject = String(text ?? "");
  if (NOT_QUOTA.test(subject)) return false;
  return QUOTA_PHRASINGS.some((pattern) => pattern.test(subject));
}

/**
 * Set once a quota refusal is seen, so the rest of the run stops spawning. Process-scoped on
 * purpose: a fresh invocation gets a fresh chance, which is exactly right when the window has rolled
 * over.
 */
let quotaExhausted = null;

/** Test seam, and the way a caller signals a new window is worth trying. */
export function resetQuotaState() {
  quotaExhausted = null;
}

/** What stopped the run, if it was the quota. Callers use this to record WHY a pass never ran. */
export function quotaFailure() {
  return quotaExhausted;
}

class QuotaExhaustedError extends Error {
  constructor(detail) {
    super(
      `claude -p refused: the account's usage limit appears to be reached.\n${detail}\n` +
        `Every remaining model pass in this run would fail the same way, so the run stopped here ` +
        `rather than spending attempts on it. Re-run when the window has rolled over; passes that ` +
        `completed are recorded and will not be redone.`,
    );
    this.quotaExhausted = true;
  }
}

function describeFailure(status, stdout, stderr) {
  const cap = (text) => {
    const trimmed = String(text ?? "").trim();
    return trimmed.length > 600 ? `${trimmed.slice(0, 600)}…` : trimmed;
  };
  const parts = [];
  if (cap(stderr)) parts.push(`stderr: ${cap(stderr)}`);
  if (cap(stdout)) parts.push(`stdout: ${cap(stdout)}`);
  const detail = parts.length ? parts.join(" | ") : "no output on either stream";
  return `claude -p exited with status ${status} (${detail})`;
}

function invokeOnce(prompt, { model, effort, timeout, maxBuffer, spawn }) {
  const result = spawn("claude", ["-p", "--model", model, "--effort", effort], {
    input: prompt,
    encoding: "utf-8",
    maxBuffer,
    timeout,
  });

  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(`claude -p timed out after ${timeout} ms`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(describeFailure(result.status, result.stdout, result.stderr));
  }

  return result.stdout;
}

/**
 * Async twin of `runClaudeWithPrompt` — same stdin prompt, timeout, one retry and env
 * resolution, but built on `spawn` so it never blocks the event loop. This is what a
 * SERVER-side caller must use: the dashboard runs one single-threaded HTTP handler, and a
 * spawnSync model call in it froze every page, player and edit for the duration.
 *
 * The retry waits `retryDelayMs()` first, as the sync runner's does, through an awaited timer.
 */
export async function runClaudeWithPromptAsync(
  prompt,
  {
    scopeEnvPrefix,
    defaults,
    maxBuffer = 20 * 1024 * 1024,
    spawnImpl = spawn,
    sleep = sleepAsync,
  } = {},
) {
  assertExternalCallAllowed("spawn `claude -p`");
  assertPinOrder();

  const { model, effort, timeout } = resolvePinning(scopeEnvPrefix, defaults);

  // The same breaker as the sync runner, and the same process-scoped state. The async runner had
  // none, which was harmless while its only caller was one dashboard request at a time. The
  // remaster transcribes hundreds of pages four at a time through it: without the breaker, a quota
  // refusal on page 40 would be followed by every remaining page spawning, failing, and retrying.
  if (quotaExhausted) throw new QuotaExhaustedError(quotaExhausted);

  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(retryDelayMs());
    try {
      return await invokeOnceAsync(prompt, { model, effort, timeout, maxBuffer, spawnImpl });
    } catch (error) {
      lastError = error;
      if (looksLikeQuotaExhaustion(error.message)) {
        quotaExhausted = error.message;
        throw new QuotaExhaustedError(error.message);
      }
    }
  }
  throw lastError;
}

function invokeOnceAsync(prompt, { model, effort, timeout, maxBuffer, spawnImpl }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnImpl("claude", ["-p", "--model", model, "--effort", effort], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`claude -p timed out after ${timeout} ms`));
    }, timeout);

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    child.on("error", fail);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > maxBuffer) {
        child.kill("SIGKILL");
        fail(new Error("claude -p stdout exceeded maxBuffer"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(describeFailure(code, stdout, stderr)));
      } else {
        resolvePromise(stdout);
      }
    });

    child.stdin.on("error", () => {}); // a dead child mustn't crash the writer
    child.stdin.end(prompt);
  });
}
