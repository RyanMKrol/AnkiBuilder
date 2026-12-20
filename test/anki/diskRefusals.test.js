import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { deliverToAnki, missingClipFiles } from "../../src/anki/deliver.js";
import { noteTypeSpec, fieldValue, FIELD_NAMES } from "../../src/deck/collection.js";

/**
 * The refusals a delivery can make from the deck files alone, and WHEN it makes them: before the
 * AnkiWeb sync, the backup, the note-type sync and any deck's writes.
 *
 *   - a card to be added or updated that names a clip which is not on disk. It used to be delivered
 *     anyway and land in the live collection pointing at audio that is not there, with nothing on
 *     the dashboard saying so;
 *   - the older disk-only refusals (duplicate ids, a card with no audio), which used to fire only
 *     when the content loop reached that deck, after the backup and every earlier deck's writes.
 */

const SPEC = noteTypeSpec("ja");

// Everything a delivery may call before it has decided to go ahead: reads only.
const READS = new Set(["version", "findNotes", "notesInfo"]);

function course(root, slug, name, items, { clips = [] } = {}) {
  const dir = join(root, "courses", slug);
  mkdirSync(join(dir, "lesson-0", "audio"), { recursive: true });
  writeFileSync(join(dir, "course.json"), JSON.stringify({ name, targetLanguage: "ja" }));
  const cards = {
    meta: {
      targetLanguage: "ja",
      sourceType: "manual",
      reviewed: true,
      done: true,
      chapterNumber: 1,
      chapterLabel: "Lesson 1",
      courseSlug: slug,
    },
    items,
  };
  writeFileSync(join(dir, "lesson-0", "cards.json"), JSON.stringify(cards));
  writeFileSync(join(dir, "lesson-0", "corpus.json"), JSON.stringify(cards));
  for (const clip of clips) writeFileSync(join(dir, "lesson-0", "audio", clip), "clip");
  return dir;
}

const CAT = { id: "cat", target: "猫", english: "Cat", category: "Animals", audio: "cat.mp3" };
const DOG = { id: "dog", target: "犬", english: "Dog", category: "Animals", audio: "dog.mp3" };

// A note exactly as a delivery of `card` would have left it, so the card plans as unchanged.
const deliveredNote = (noteId, card, overrides = {}) => ({
  noteId,
  tags: [`abid:${card.id}`],
  cards: [],
  fields: Object.fromEntries(
    FIELD_NAMES.map((f) => [f, { value: overrides[f] ?? fieldValue(card, f) }]),
  ),
});

// A client that records the name of every call, so a test can say what was sent before a refusal.
function recordingClient(notes = []) {
  const calls = [];
  const answers = {
    version: () => 6,
    exportPackage: () => true,
    deckNames: () => ["Pets", "Pets::Lesson 01"],
    modelNames: () => [SPEC.modelName],
    modelFieldNames: () => [...SPEC.fields],
    modelTemplates: () =>
      Object.fromEntries(SPEC.templates.map((t) => [t.name, { Front: t.qfmt, Back: t.afmt }])),
    modelStyling: () => ({ css: SPEC.css }),
    findCards: () => [],
    getDecks: () => ({}),
    cardsInfo: () => [],
    findNotes: () => notes.map((n) => n.noteId),
    notesInfo: (ids) => notes.filter((n) => ids.includes(n.noteId)),
    addNote: () => 99,
  };
  const client = new Proxy(
    {},
    {
      get: (_target, name) => {
        if (name === "then") return undefined;
        return async (...args) => {
          calls.push(name);
          return answers[name]?.(...args);
        };
      },
    },
  );
  return { client, calls };
}

async function withRoots(fn) {
  const root = mkdtempSync(join(tmpdir(), "disk-refusals-"));
  const backupRoot = mkdtempSync(join(tmpdir(), "disk-refusals-backup-"));
  try {
    return await fn(root, backupRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(backupRoot, { recursive: true, force: true });
  }
}

const sentOnlyReads = (calls) => {
  const writes = calls.filter((name) => !READS.has(name));
  assert.deepEqual(writes, [], "nothing but reads was sent before the refusal");
};

test("a NEW card naming a clip that is not on disk refuses before anything is sent", async () => {
  await withRoots(async (root, backupRoot) => {
    course(root, "pets", "Pets", [CAT, DOG], { clips: ["cat.mp3"] }); // dog.mp3 is missing
    const { client, calls } = recordingClient();
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, backupRoot }),
      (error) => {
        assert.match(error.message, /1 card\(s\) this delivery would add or update/);
        assert.match(error.message, /Pets::Lesson 01: dog \(dog\.mp3\)/, "deck, card id, filename");
        assert.doesNotMatch(error.message, /cat\.mp3/, "the clip that exists is not named");
        assert.match(error.message, /Nothing was sent to Anki/);
        return true;
      },
    );
    sentOnlyReads(calls);
    assert.ok(!calls.includes("sync"), "no AnkiWeb sync");
    assert.ok(!calls.includes("exportPackage"), "no backup");
    assert.deepEqual(readdirSync(backupRoot), [], "and no backup folder was made");
    assert.ok(!existsSync(join(root, "courses", "pets", "anki-delivered.json")));
  });
});

test("the preview refuses it too, so the owner sees it before clicking through", async () => {
  await withRoots(async (root) => {
    course(root, "pets", "Pets", [CAT], { clips: [] });
    const { client, calls } = recordingClient();
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, dry: true }),
      /Pets::Lesson 01: cat \(cat\.mp3\)/,
    );
    sentOnlyReads(calls);
  });
});

test("an UPDATED card naming a missing clip refuses as well", async () => {
  await withRoots(async (root, backupRoot) => {
    course(root, "pets", "Pets", [CAT], { clips: [] });
    // Anki holds the note with an older gloss, so this delivery would update it.
    const { client, calls } = recordingClient([deliveredNote(1, CAT, { English: "Kitty" })]);
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, backupRoot }),
      /Pets::Lesson 01: cat \(cat\.mp3\)/,
    );
    sentOnlyReads(calls);
  });
});

test("a card Anki already holds unchanged does not need its clip, and does not block", async () => {
  // A clip lost from disk for a lesson delivered long ago must not stop today's delivery of
  // something else: nothing is written for that card, so nothing can point at missing audio.
  await withRoots(async (root, backupRoot) => {
    course(root, "pets", "Pets", [CAT, DOG], { clips: ["dog.mp3"] }); // cat.mp3 is missing
    const { client, calls } = recordingClient([deliveredNote(1, CAT)]);
    const report = await deliverToAnki(root, "all", { client, backupRoot, sync: false });
    assert.equal(report.content[0].skipped, 1, "the cat is unchanged");
    assert.equal(report.content[0].added, 1, "and the dog was delivered");
    assert.equal(report.content[0].addedWithoutAudio, 0);
    assert.equal(calls.filter((name) => name === "storeMediaFile").length, 1);
  });
});

test("a whole audio folder gone is every clip in the unit missing", async () => {
  await withRoots(async (root, backupRoot) => {
    const dir = course(root, "pets", "Pets", [CAT, DOG], { clips: ["cat.mp3", "dog.mp3"] });
    rmSync(join(dir, "lesson-0", "audio"), { recursive: true });
    const { client } = recordingClient();
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, backupRoot }),
      /2 card\(s\) this delivery would add or update/,
    );
  });
});

test("missingClipFiles leaves a card with no audio field alone", () => {
  // A reading deck's single kanji is silent by design and names no clip. Whether a card may be
  // silent is assertDeliverableAudio's question; this one only asks about clips that are named.
  const dir = mkdtempSync(join(tmpdir(), "disk-refusals-unit-"));
  try {
    writeFileSync(join(dir, "word.mp3"), "clip");
    const deck = {
      units: [
        {
          ankiDeck: "Genki::Lesson 01",
          audioDir: dir,
          cards: [
            { id: "kanji-ichi", target: "一", english: "one" },
            { id: "word", target: "一つ", english: "one thing", audio: "word.mp3" },
            { id: "gone", target: "二つ", english: "two things", audio: "gone.mp3" },
          ],
        },
      ],
    };
    assert.deepEqual(missingClipFiles(deck), [
      { deck: "Genki::Lesson 01", card: "gone", file: "gone.mp3" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a duplicate card id in a LATER collection refuses before the first one is written", async () => {
  // It used to fire inside the content loop, when the loop reached that collection: after the
  // sync, after the backup, and after every collection before it had been delivered.
  await withRoots(async (root, backupRoot) => {
    course(root, "a-pets", "Pets", [CAT], { clips: ["cat.mp3"] });
    course(root, "b-more", "More", [DOG, { ...DOG, target: "いぬ" }], { clips: ["dog.mp3"] });
    const { client, calls } = recordingClient();
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, backupRoot }),
      /course:b-more has duplicate card ids/,
    );
    assert.deepEqual(calls, ["version"], "nothing was read or written past the version check");
    assert.deepEqual(readdirSync(backupRoot), []);
    assert.ok(!existsSync(join(root, "courses", "a-pets", "anki-delivered.json")));
  });
});

test("a card with no audio at all in a LATER collection refuses before the first one is written", async () => {
  await withRoots(async (root, backupRoot) => {
    course(root, "a-pets", "Pets", [CAT], { clips: ["cat.mp3"] });
    course(root, "b-more", "More", [{ ...DOG, audio: undefined }]);
    const { client, calls } = recordingClient();
    await assert.rejects(
      () => deliverToAnki(root, "all", { client, backupRoot }),
      /course:b-more has 1 card\(s\) with no audio/,
    );
    assert.deepEqual(calls, ["version"]);
  });
});
