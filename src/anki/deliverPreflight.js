// The advisory preflight line on the dashboard's Deliver button.
//
// Nothing ran the audit when Deliver was clicked. The agent runs preflight before it hands over a
// review link, but a card edited at the gate after that was delivered without anything having
// looked at it again. So the button now runs the audit's blocking tiers over the output root it
// is about to deliver and says what it found, in one line.
//
// ADVISORY ONLY, and that is a ruling, not a shortcut. DECISIONS.md ("Preflight is not in
// `npm run ci`, and deliberately not in the pre-push hook") says that when preflight is wired in
// anywhere it prints and never blocks. There is a second reason on this path: the button delivers
// every collection at once, so a refusal would let one finding in one book stop the delivery of an
// unrelated one. This module therefore never throws and never returns anything a caller could
// mistake for a refusal. An audit that cannot run is reported in the same line.
//
// It reads and never writes. The dashboard commits what a delivery wrote and treats any other
// changed file as someone else's (src/server/dashboardGit.js), so a write from here would block the
// commit of the very delivery it was describing.

import { ALL_CHECKS, audit as runAudit } from "../audit/index.js";

/**
 * Checks that say nothing about an AnkiConnect delivery. Both are about the `.apkg` on disk (is it
 * the right file, was it rebuilt since the cards changed), and a delivery never reads the package:
 * it pushes the cards themselves. A stale package is the normal state between a gate edit and the
 * next Mark done, so leaving these in would put a finding on most clicks.
 */
export const NOT_ABOUT_DELIVERY = ["stray-package", "package-freshness"];

// How many findings the summary carries in full, and how many the one-line form names.
const MAX_FINDINGS = 5;
const MAX_NAMED = 3;

/**
 * Run the audit's blocking tiers over `outputRoot` and summarise them. Never throws.
 *
 * "Blocking" is what makes `npm run preflight` exit non-zero: every FAIL finding, and every ACK
 * finding nobody has accepted. INFO checks are not run at all, since they can never block and
 * this runs on a click.
 *
 * Returns `{ ok: true, clean, blocking, collections, findings, more, line }`, where `collections`
 * is `[{ collection, fail, unaccepted }]` for the collections with findings, `findings` is the
 * first few as `{ collection, target, check, tier, message }`, and `line` is the sentence the
 * dashboard shows. When the audit itself fails: `{ ok: false, error, line }`.
 */
export function advisoryPreflight(outputRoot, { audit = runAudit, checks = ALL_CHECKS } = {}) {
  try {
    const selected = checks.filter(
      (check) => check.tier !== "INFO" && !NOT_ABOUT_DELIVERY.includes(check.id),
    );
    const run = audit({ outputRoot, checks: selected });
    const labelOf = new Map(run.workspace.collections.map((c) => [c.dir, c.label]));

    const byCollection = new Map();
    const findings = [];
    for (const result of run.results) {
      if (!result.unreviewed.length) continue;
      const collection = labelOf.get(result.acceptDir) ?? result.target;
      if (!byCollection.has(collection)) {
        byCollection.set(collection, { collection, fail: 0, unaccepted: 0 });
      }
      const count = byCollection.get(collection);
      if (result.tier === "FAIL") count.fail += result.unreviewed.length;
      else count.unaccepted += result.unreviewed.length;
      for (const finding of result.unreviewed) {
        findings.push({
          collection,
          target: result.target,
          check: result.id,
          tier: result.tier,
          message: finding.message,
        });
      }
    }

    const summary = {
      ok: true,
      clean: findings.length === 0,
      blocking: findings.length,
      collections: [...byCollection.values()],
      findings: findings.slice(0, MAX_FINDINGS),
      more: Math.max(0, findings.length - MAX_FINDINGS),
    };
    return { ...summary, line: preflightLine(summary) };
  } catch (error) {
    return preflightFailure(error);
  }
}

/** The summary for an audit that could not run. Shaped like the others, so a caller prints it. */
export function preflightFailure(error) {
  const message = error?.message ?? String(error);
  return { ok: false, error: message, line: `Preflight could not run: ${message}` };
}

/** The one line the dashboard shows. Plain text: it goes into a confirm dialog and a status span. */
function preflightLine({ clean, blocking, collections, findings }) {
  if (clean) return "Preflight clean.";
  const counts = collections
    .map(({ collection, fail, unaccepted }) => {
      const parts = [fail && `${fail} FAIL`, unaccepted && `${unaccepted} not accepted`];
      return `${collection}: ${parts.filter(Boolean).join(", ")}`;
    })
    .join("; ");
  const named = findings.slice(0, MAX_NAMED).map((f) => `${f.check} in ${f.target}`);
  const rest = blocking - named.length;
  return (
    `Preflight (advisory, the delivery is not blocked): ${blocking} finding(s). ${counts}. ` +
    `First: ${named.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}. ` +
    `Run npm run preflight to read them.`
  );
}
