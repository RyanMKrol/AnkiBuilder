import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { writeFileAtomic } from "../util/atomicWrite.js";

/**
 * The acknowledgement file behind the ACK tier: `<collectionDir>/.preflight-accepted.json`.
 *
 * Why it exists. A read-only preflight run has, for months, printed two lines that have never once
 * been zero — "17 target group(s) spanning units" and "7 clip(s) flagged marker-audible" — and then
 * printed "preflight clean". Both are real findings; both are also findings a human has looked at
 * and decided to live with. With no way to record that decision, the eighteenth duplicate group
 * renders identically to the noise the operator has already learned to scroll past, and the count is
 * wallpaper. An ACK check therefore reports UNREVIEWED instances: the ones nobody has said "yes, I
 * know" about yet. Drive that number to zero and it becomes a real gate again, because the next
 * non-zero it shows is genuinely new.
 *
 * Written ONLY by an explicit `preflight --accept`. Nothing in the pipeline ever writes it as a side
 * effect — an acknowledgement that a tool can grant itself is not an acknowledgement.
 *
 * Nothing removes an entry either, so an acceptance can outlive its finding. `staleAccepted.js`
 * reports those as a note; it does not edit this file.
 *
 * It lives in the collection's own directory (and, for workspace-scope checks, at the output root)
 * so a collection carries its own decisions, and it is git-TRACKED (see .gitignore) because the
 * acknowledgement state is the only reason the ACK tier means anything: lose it and every accepted
 * finding silently goes red again.
 */

export const ACCEPTED_FILENAME = ".preflight-accepted.json";
const FORMAT_VERSION = 1;

/** Path of the acknowledgement file for a collection directory (or the output root). */
export function acceptedPath(dir) {
  return join(dir, ACCEPTED_FILENAME);
}

/**
 * Reads a directory's acknowledgements as `{ version, accepted: { <checkId>: { <key>: entry } } }`.
 *
 * A missing file is an empty record. An unreadable one THROWS rather than degrading to empty: an
 * acknowledgement file that will not parse would otherwise re-red every accepted finding at once,
 * and the operator would reasonably read that as fifteen new problems.
 */
export function readAccepted(dir) {
  const path = acceptedPath(dir);
  if (!existsSync(path)) return { version: FORMAT_VERSION, accepted: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(
      `${path} will not parse (${error.message}). Fix or delete it — leaving it broken would ` +
        `silently un-accept every finding recorded in it.`,
    );
  }
  return {
    version: parsed?.version ?? FORMAT_VERSION,
    accepted: parsed?.accepted && typeof parsed.accepted === "object" ? parsed.accepted : {},
  };
}

/**
 * True when this check's finding has been explicitly acknowledged for this directory, AS IT READS
 * NOW.
 *
 * An acceptance is keyed by check and card, so on its own it outlives a rewrite of the card: in
 * Japan Trip Phrases a finding accepted for この機械の使い方がわかりません was rewritten to
 * これはどうやって使いますか, and the new card's finding showed as already accepted. So the entry's
 * stored `message` is compared too, and a finding whose message has changed since it was accepted
 * is unreviewed again (owner decision, 2026-12-21). An entry with no stored message predates the
 * field and still matches by key alone. `message` undefined means the caller is asking about the
 * key only.
 */
export function isAccepted(record, checkId, key, message) {
  const entry = record?.accepted?.[checkId]?.[key];
  if (!entry) return false;
  return !acceptanceChanged(entry, message);
}

/** The accepted entry for a finding whose message no longer matches it, or null. */
export function changedAcceptance(record, checkId, key, message) {
  const entry = record?.accepted?.[checkId]?.[key];
  return entry && acceptanceChanged(entry, message) ? entry : null;
}

function acceptanceChanged(entry, message) {
  return typeof entry.message === "string" && message !== undefined && entry.message !== message;
}

/**
 * Records acknowledgements for one directory and writes the file.
 *
 * `entries` is `[{ checkId, key, message }]`. Re-accepting an already-accepted key with the same
 * message keeps the ORIGINAL timestamp, so the file records when a decision was first made rather
 * than when preflight was last run with `--accept`. Re-accepting one whose message has changed is
 * a new decision about new content, so it replaces the entry. Returns `{ path, added }`.
 */
export function writeAccepted(dir, entries, { note = null, now = () => new Date() } = {}) {
  const record = readAccepted(dir);
  const at = now().toISOString();
  let added = 0;

  for (const { checkId, key, message } of entries) {
    const forCheck = (record.accepted[checkId] ||= {});
    if (forCheck[key] && !acceptanceChanged(forCheck[key], message ?? null)) continue;
    forCheck[key] = { at, message: message ?? null, ...(note ? { note } : {}) };
    added++;
  }

  const path = acceptedPath(dir);
  writeFileAtomic(
    path,
    JSON.stringify({ version: FORMAT_VERSION, accepted: sortRecord(record.accepted) }, null, 2) +
      "\n",
  );
  return { path, added };
}

// Stable key order, so accepting one finding produces a one-line diff rather than a reshuffle.
function sortRecord(accepted) {
  const out = {};
  for (const checkId of Object.keys(accepted).sort()) {
    out[checkId] = {};
    for (const key of Object.keys(accepted[checkId]).sort()) {
      out[checkId][key] = accepted[checkId][key];
    }
  }
  return out;
}
