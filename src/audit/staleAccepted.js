/**
 * Acceptances that no longer match any finding.
 *
 * An ACK finding is accepted into `.preflight-accepted.json` under its check id and its key
 * (src/audit/accepted.js), and from then on a finding with that id and key is treated as reviewed.
 * Nothing ever takes an acceptance out. When the card is fixed, cut or renamed the finding goes away
 * and its acceptance stays behind, matching nothing. On 2026-12-20 that was 17 of the 138
 * acceptances on disk.
 *
 * A leftover acceptance is not harmless. It is keyed by card, so if that card ever raises the same
 * check again with the same message, the new finding arrives already accepted. (A different message
 * is unreviewed again: see `isAccepted` in accepted.js.) This module only makes the
 * leftovers visible, as a note in the report. It deletes nothing and it does not change how a
 * finding is matched: both of those are a human's call.
 *
 * WHAT IS NOT JUDGED. "Matches nothing" is only a fact when the check actually looked. An acceptance
 * is left out when its check was not selected for this run (`--only`, `--scope`, `--schema-only`),
 * when the check was skipped for want of input, and when the check threw. For a unit-scope check
 * that is decided per unit, so one skipped unit does not hide the others.
 *
 * ISOLATION (CLAUDE.md golden rule 7): each acknowledgement file is compared with the findings of
 * its own directory and nothing else.
 */

const CHECK_ERROR = /::check-error$/;

/**
 * `acceptScopes` is `[{ dir, label, accepted }]`: one per collection, plus the output root.
 * `results` are the run's results, `selectedIds` the ids of the checks this run selected, and
 * `knownIds` every check id that exists at all (so an acceptance left behind by a check that was
 * renamed or removed can be told from one whose check simply was not part of this run).
 *
 * Returns `[{ dir, label, entries: [{ checkId, key, at, message, note, why }] }]`, only for the
 * directories that have at least one.
 */
export function findStaleAcceptances({ acceptScopes, results, selectedIds, knownIds }) {
  const selected = new Set(selectedIds);
  const known = new Set([...knownIds, ...selectedIds]);
  const out = [];

  for (const scope of acceptScopes) {
    const record = scope.accepted?.accepted ?? {};
    const entries = [];

    for (const checkId of Object.keys(record).sort()) {
      const keys = Object.keys(record[checkId] ?? {}).sort();
      if (!keys.length) continue;

      let judge;
      if (!known.has(checkId)) {
        judge = () => "no check has this id any more";
      } else if (!selected.has(checkId)) {
        continue; // this run did not run the check, so it cannot say what the check would find
      } else {
        judge = judgeAgainst(results.filter((r) => r.id === checkId && r.acceptDir === scope.dir));
      }

      for (const key of keys) {
        const why = judge(key);
        if (!why) continue;
        const { at = null, message = null, note = null } = record[checkId][key] ?? {};
        entries.push({ checkId, key, at, message, note, why });
      }
    }

    if (entries.length) out.push({ dir: scope.dir, label: scope.label, entries });
  }
  return out;
}

/** For one check's results in one directory: `key -> why it is stale`, or null when it is not. */
function judgeAgainst(checkResults) {
  // The check is selected and produced no result here, so it does not apply to this collection and
  // an acceptance filed under it can never match.
  if (!checkResults.length) return () => "its check does not run on this collection";

  const current = new Set();
  const unjudgedUnits = [];
  let unjudgedWhole = false;
  for (const result of checkResults) {
    const looked = !result.skipped && !result.findings.some((f) => CHECK_ERROR.test(f.key));
    if (looked) {
      for (const finding of result.findings) current.add(finding.key);
    } else if (result.unit) {
      unjudgedUnits.push(`${result.unit}/`);
    } else {
      unjudgedWhole = true;
    }
  }

  return (key) => {
    if (current.has(key)) return null;
    if (unjudgedWhole) return null;
    if (unjudgedUnits.some((prefix) => key.startsWith(prefix))) return null;
    return "no current finding has this key";
  };
}
