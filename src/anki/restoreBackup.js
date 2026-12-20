// Restoring deck(s) into a running Anki from an anki-backups/<stamp>/ snapshot, as written by
// backupManagedDecks (./deliver.js): one .apkg per parent deck WITH scheduling, plus manifest.json.
// scripts/restore-anki-backup.mjs is the command; it parses arguments and prints, and everything
// that decides or touches Anki is here, behind an injected client, so it can be tested without one.
//
// A restore has to DELETE the live deck and then import the backup. Importing over a live deck
// does not overwrite the notes that are already there: it looks like it worked and restores
// nothing. So the delete is not optional, and it is the dangerous half: once the deck is gone, the
// import is the only thing standing between the owner and Anki's own automatic backups.
//
// That is why nothing is deleted until three things are known:
//
//   1. every package in the plan can be read and holds at least one note. A truncated or empty
//      .apkg used to pass (the old check was "the file exists"), the deck was deleted, and the
//      import then failed;
//   2. Anki is open on the real profile, not a probe one;
//   3. the decks about to be deleted have just been backed up, with scheduling, into a labelled
//      snapshot of their own. If that backup fails, the restore stops with nothing deleted.
//
// Then it deletes and imports one deck at a time. If an import fails, it stops and says which deck
// is now gone and which file holds it.

import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { readApkg } from "../deck/readApkg.js";
import { TEST_PROFILES, backupManagedDecks, defaultBackupRoot } from "./deliver.js";

/** The label on the snapshot a restore takes of the decks it is about to delete. */
export const PRE_RESTORE_LABEL = "pre-restore";

/** Every snapshot folder under `backupRoot`, newest first. Reads only. */
export function listSnapshots(backupRoot) {
  let entries;
  try {
    entries = readdirSync(backupRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

/**
 * The decks in one snapshot, as `[{ deck, path, fromFilename? }]`. Reads only.
 *
 * The manifest records each .apkg's REAL deck name (filenames are sanitized and cannot be trusted
 * to round-trip). Snapshots from before the manifest existed fall back to filename-derived names,
 * marked `fromFilename`, which is why the plan is always printed before anything runs.
 */
export function snapshotDecks(backupRoot, stamp) {
  const dir = join(backupRoot, stamp);
  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      return JSON.parse(readFileSync(manifestPath, "utf-8")).decks.map((d) => ({
        deck: d.deck,
        path: d.path,
      }));
    } catch {
      // fall through to the filename scan
    }
  }
  return readdirSync(dir)
    .filter((f) => f.endsWith(".apkg"))
    .map((f) => ({ deck: f.replace(/\.apkg$/, ""), path: join(dir, f), fromFilename: true }));
}

/**
 * The restore plan for a snapshot: all its decks, or just the ones named in `wanted`. Throws a
 * plain-language error when the snapshot is missing, a named deck is not in it, or it is empty.
 * Reads only.
 */
export function planRestore(backupRoot, stamp, wanted = []) {
  if (!existsSync(join(backupRoot, stamp))) {
    throw new Error(`no snapshot ${JSON.stringify(stamp)} under ${backupRoot} (try --list)`);
  }
  let plan = snapshotDecks(backupRoot, stamp);
  if (wanted.length > 0) {
    plan = plan.filter((d) => wanted.includes(d.deck));
    const missing = wanted.filter((name) => !plan.some((d) => d.deck === name));
    if (missing.length > 0) throw new Error(`not in this snapshot: ${missing.join(", ")}`);
  }
  if (plan.length === 0) throw new Error("nothing to restore in this snapshot");
  return plan;
}

/**
 * Can this package be restored from? `{ ok: true, notes }` or `{ ok: false, problem }`. Reads the
 * file and never Anki.
 *
 * It is read with the repo's own reader (src/deck/readApkg.js), the whole way through: the zip's
 * directory, every entry inflated, the collection database opened and its notes counted. That is
 * what catches a file cut short partway (no end-of-directory record), a zero-byte file, a zip with
 * no collection in it, and a collection with no notes. It is not a promise that Anki will accept
 * the file, only that the file is a whole package with something in it, which is everything that
 * can be known without importing it.
 *
 * AnkiConnect's exportPackage writes the legacy collection format this reader understands. A
 * package in the newer zstd format is reported as unreadable, with the reader's own message.
 */
export function checkRestorePackage(path, { readPackage = readApkg } = {}) {
  if (!existsSync(path)) return { ok: false, problem: "the file is missing" };
  let notes;
  try {
    notes = readPackage(path).totalCards;
  } catch (e) {
    return { ok: false, problem: `it cannot be read as an Anki package (${e.message})` };
  }
  if (!(notes > 0)) return { ok: false, problem: "it holds no notes" };
  return { ok: true, notes };
}

/** checkRestorePackage for every deck in a plan, in plan order. */
export function checkRestorePlan(plan, options) {
  return plan.map((d) => ({ ...d, ...checkRestorePackage(d.path, options) }));
}

/**
 * Restore every deck in `plan`: check, back up, then delete and import one deck at a time.
 *
 * Returns `{ profile, preRestoreDir, restored }`. `preRestoreDir` is the snapshot taken of the
 * live decks just before they were deleted, or null when none of them existed in Anki (restoring a
 * deck that was deleted outright, where there is nothing to back up and nothing to lose).
 *
 * Throws, with NOTHING deleted, when a package fails its check, Anki is on a probe profile, or the
 * pre-restore backup fails. Throws partway when a delete or an import fails; the error then says
 * which deck is gone and where its pre-restore copy is, and carries the same facts as fields
 * (`deletedDeck`, `recoveryPath`, `preRestoreDir`, `restored`, `untouched`).
 */
export async function restoreBackup({
  client,
  plan,
  backupRoot = defaultBackupRoot("restoreBackup"),
  allowTestProfile = false,
  readPackage = readApkg,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!client) throw new Error("restoreBackup requires an AnkiConnect client");
  if (!plan?.length) throw new Error("nothing to restore");

  // 1. Every package, before Anki is asked anything. All of them are checked so the refusal names
  // every bad file at once, not the first.
  const checked = checkRestorePlan(plan, { readPackage });
  const bad = checked.filter((d) => !d.ok);
  if (bad.length) {
    throw new Error(
      `${bad.length} backup file(s) cannot be restored from, so nothing was deleted:\n` +
        bad.map((d) => `- ${d.path} ("${d.deck}"): ${d.problem}`).join("\n"),
    );
  }
  for (const d of checked) log(`checked ${d.path}: ${d.notes} note(s)`);

  // 2. The profile. A restore into a probe profile deletes scratch decks and imports the owner's
  // real ones beside them, and leaves the real collection exactly as broken as it was.
  const profile = await client.invoke("getActiveProfile");
  if (TEST_PROFILES.includes(profile) && !allowTestProfile) {
    throw new Error(
      `Anki is open on the probe profile "${profile}", not the real collection. Nothing was ` +
        `deleted. Switch profiles in Anki (File > Switch Profile), then run the restore again.`,
    );
  }

  // 3. A copy of what is about to be deleted. Only decks that exist are backed up: restoring a deck
  // the owner already deleted is an ordinary reason to be here, and there is nothing of it to copy.
  // A deck that does exist MUST export, or the restore stops (backupManagedDecks, mustExist).
  const live = new Set(await client.deckNames());
  const toBackUp = plan.map((d) => d.deck).filter((deck) => live.has(deck));
  let preRestoreDir = null;
  const recovery = new Map();
  if (toBackUp.length) {
    let backup;
    try {
      backup = await backupManagedDecks(client, toBackUp, {
        backupRoot,
        label: PRE_RESTORE_LABEL,
        now,
        log,
      });
    } catch (e) {
      throw new Error(`${e.message}. The restore did not start and nothing was deleted.`);
    }
    preRestoreDir = backup.backupDir;
    for (const { deck, path } of backup.backedUp) recovery.set(deck, path);
    log(`backed up the live deck(s) first: ${preRestoreDir}`);
  } else {
    log("none of these decks exist in Anki now, so there is nothing to back up first");
  }

  // 4. One deck at a time: delete, then import.
  const restored = [];
  for (let i = 0; i < plan.length; i++) {
    const d = plan[i];
    const partway = (message, fields) => {
      const done = restored.length ? ` Restored before this: ${restored.join(", ")}.` : "";
      const left = plan.slice(i + 1).map((p) => p.deck);
      const rest = left.length ? ` Not touched: ${left.join(", ")}.` : "";
      return Object.assign(new Error(`${message}${done}${rest}`), {
        preRestoreDir,
        restored: [...restored],
        untouched: left,
        ...fields,
      });
    };

    log(`deleting live deck "${d.deck}"`);
    try {
      await client.invoke("deleteDecks", { decks: [d.deck], cardsToo: true });
    } catch (e) {
      throw partway(
        `deleting "${d.deck}" failed (${e.message}), so it was not restored. Check in Anki ` +
          `whether the deck is still there.` +
          (recovery.has(d.deck) ? ` Its copy from just now is ${recovery.get(d.deck)}.` : ""),
        { deletedDeck: null, recoveryPath: recovery.get(d.deck) ?? null },
      );
    }

    log(`importing ${d.path}`);
    let failure = null;
    try {
      // AnkiConnect answers false, without an error, when it had no collection to import into.
      const ok = await client.invoke("importPackage", { path: d.path });
      if (ok === false) failure = "AnkiConnect reported that nothing was imported";
    } catch (e) {
      failure = e.message;
    }
    if (failure) {
      const recoveryPath = recovery.get(d.deck) ?? null;
      throw partway(
        `importing ${d.path} failed (${failure}). The live deck "${d.deck}" has been DELETED ` +
          `and was not restored. ` +
          (recoveryPath
            ? `It is in the backup taken just before the delete: ${recoveryPath}. Import that ` +
              `file in Anki (File > Import), or fix the problem and run the restore again.`
            : `It did not exist in Anki before this restore, so nothing was lost that was not ` +
              `already gone.`),
        { deletedDeck: d.deck, recoveryPath },
      );
    }
    restored.push(d.deck);
    log(`restored "${d.deck}"`);
  }

  return { profile, preRestoreDir, restored };
}
