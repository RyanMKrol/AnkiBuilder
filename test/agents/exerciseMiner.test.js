import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ROLE_ID,
  blockLabel,
  renderExerciseMinerPrompt,
  assertBlocksAccountedFor,
  mineExercises,
  describeUnminedExercises,
} from "../../src/agents/exerciseMiner.js";

const BLOCKS = [
  { kind: "EXERCISES", numeral: "I" },
  { kind: "EXERCISES", numeral: "II" },
];
const BASE = [{ target: "これ" }, { target: "は" }, { target: "です" }, { target: "ペン" }];
const stub = (payload) => () => JSON.stringify(payload);

function withChapter(fn) {
  const dir = mkdtempSync(join(tmpdir(), "exercise-miner-"));
  const file = join(dir, "15.xhtml");
  writeFileSync(file, "<h2>EXERCISES</h2>");
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ok = {
  items: [
    {
      id: "kore-pen",
      target: "これはペンです",
      english: "This is a pen.",
      category: "Everyday Objects",
    },
  ],
  blocks: [
    { block: "EXERCISES I", mined: 1 },
    { block: "EXERCISES II", mined: 0, note: "listening drill" },
  ],
  skipped: [],
};

test("the prompt carries the approved base vocabulary and the blocks to account for", () => {
  withChapter((file) => {
    const prompt = renderExerciseMinerPrompt({
      chapterFilePath: file,
      blocks: BLOCKS,
      baseItems: BASE,
      targetLanguage: "ja",
    });
    assert.match(prompt, /"target": "ペン"/);
    assert.match(prompt, /EXERCISES II/);
    assert.match(prompt, /first lesson/, "no earlier vocabulary says so in words");
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/);
  });
});

test("the prompt judges a drill's word, not its exact inflected string", () => {
  withChapter((file) => {
    const prompt = renderExerciseMinerPrompt({
      chapterFilePath: file,
      blocks: BLOCKS,
      baseItems: BASE,
      targetLanguage: "ja",
    });
    assert.match(prompt, /Judge a word and\s+its inflection separately/);
    assert.match(prompt, /judge the word, not its exact string/);
  });
});

test("items are stamped with the role", () => {
  withChapter((file) => {
    const { items } = mineExercises({
      chapterFilePath: file,
      blocks: BLOCKS,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: stub(ok),
    });
    assert.equal(items[0].producedBy, ROLE_ID);
  });
});

test("a block nobody reached is rejected, so it cannot pass as a block holding nothing", () => {
  withChapter((file) => {
    assert.throws(
      () =>
        mineExercises({
          chapterFilePath: file,
          blocks: BLOCKS,
          baseItems: BASE,
          targetLanguage: "ja",
          runClaude: stub({ ...ok, blocks: [{ block: "EXERCISES I", mined: 1 }] }),
        }),
      /did not account for block\(s\): EXERCISES II/,
    );
  });
});

test("skipping a block for an untaught word counts as accounting for it", () => {
  // Skipping is a correct outcome, and must not be indistinguishable from never reaching the block.
  assert.doesNotThrow(() =>
    assertBlocksAccountedFor(BLOCKS, {
      blocks: [{ block: "EXERCISES I", mined: 2 }],
      skipped: [{ block: "EXERCISES II", reason: "needs でんわばんごう" }],
    }),
  );
});

test("a sentence using an untaught word is REPORTED, never silently dropped", () => {
  withChapter((file) => {
    const { items, unteachable } = mineExercises({
      chapterFilePath: file,
      blocks: BLOCKS,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: stub({
        ...ok,
        items: [
          ...ok.items,
          { id: "tokei", target: "これはとけいです", english: "This is a watch." },
        ],
      }),
    });
    assert.equal(items.length, 2, "nothing was dropped");
    assert.deepEqual(
      unteachable.map((u) => u.residue),
      ["とけい"],
    );
  });
});

test("blockLabel is one spelling, so the prompt and the check cannot disagree", () => {
  assert.equal(blockLabel({ kind: "EXERCISES", numeral: "III" }), "EXERCISES III");
  assert.equal(blockLabel("WORD POWER I"), "WORD POWER I");
});

test("a chapter with no numbered blocks means no call and no items", () => {
  withChapter((file) => {
    const never = () => assert.fail("must not spawn a model when there are no blocks");
    assert.deepEqual(
      mineExercises({
        chapterFilePath: file,
        blocks: [],
        baseItems: BASE,
        targetLanguage: "ja",
        runClaude: never,
      }),
      { items: [], blocks: [], skipped: [], unteachable: [], notRun: true },
      "notRun is what tells no call apart from a call that found nothing",
    );
  });
});

test("a miner that did run never claims it did not", () => {
  withChapter((file) => {
    const result = mineExercises({
      chapterFilePath: file,
      blocks: BLOCKS,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: stub(ok),
    });
    assert.equal(result.notRun, undefined);
  });
});

test("no blocks and no exercise headings: the reason says the miner made no call", () => {
  const html = `<h2>KEY SENTENCES</h2><p>これはペンです</p>`;
  const reason = describeUnminedExercises(html, []);
  assert.match(reason, /^no numbered blocks \(the book config names no block markers\)/);
  assert.match(reason, /made no model call/);
  assert.doesNotMatch(reason, /NOTE/);
});

test("no blocks but the chapter prints exercise headings: the reason is a NOTE that counts them", () => {
  // Busy People Book 2's markup: some exercise headings are <h3>, the rest a styled <div><p>.
  const html =
    `<h3 class="heading_s1kh"><span class="class_s21">EXERCISE 1</span></h3><p>drill</p>` +
    `<div class="heading_s1kh1"><p class="class_sy"><span class="class_s25">EXERCISE 2</span></p></div>` +
    `<h3>VOCABULARY</h3>`;
  const reason = describeUnminedExercises(html, []);
  assert.match(reason, /^NOTE: this chapter appears to have 2 exercise section\(s\)/);
  assert.match(reason, /\(EXERCISE 1, EXERCISE 2\)/);
  assert.match(reason, /the book config names no block markers/);
  assert.match(reason, /did NOT run/);
  assert.match(reason, /numberedBlockMarkers/, "it says what to add");
});

test("markers that matched nothing are named as such, not as absent", () => {
  const html = `<h2>EXERCISES</h2><p>drill</p>`;
  const reason = describeUnminedExercises(html, [{ filenamePrefix: "enum", label: "EXERCISES" }]);
  assert.match(reason, /^NOTE: this chapter appears to have 1 exercise section\(s\)/);
  assert.match(reason, /none of the book config's 1 block marker\(s\) matched/);
});

test("a block the miner was NOT given is reported, not thrown, and its items survive", () => {
  // Lesson 17's first live phase-2 run died here. The miner is handed the chapter's NUMBERED blocks
  // (WORD POWER I-II, EXERCISES I-VI); it also named TARGET DIALOGUE, a real section sitting next to
  // them. Refusing over that discarded the miner's whole output and the six agent steps behind it.
  //
  // Naming an adjacent real section is a model reading one section wide, not inventing coverage.
  // The missing-block check is the one that matters and it still throws: a block nobody reached
  // leaves no trace otherwise.
  const blocks = [{ kind: "EXERCISES", numeral: "I", at: 10 }];
  const response = {
    blocks: [{ block: "EXERCISES I" }, { block: "TARGET DIALOGUE" }],
    skipped: [],
  };

  const { reported, unaskedFor } = assertBlocksAccountedFor(blocks, response);
  assert.deepEqual(unaskedFor, ["TARGET DIALOGUE"]);
  assert.equal(reported.length, 2, "the response's own blocks are returned untouched");
});

test("a block it WAS given and never mentioned still throws", () => {
  const blocks = [
    { kind: "EXERCISES", numeral: "I", at: 10 },
    { kind: "EXERCISES", numeral: "II", at: 20 },
  ];
  assert.throws(
    () => assertBlocksAccountedFor(blocks, { blocks: [{ block: "EXERCISES I" }], skipped: [] }),
    /did not account for block\(s\): EXERCISES II/,
  );
});

test("a block label that comes back spelled slightly differently is the same block", () => {
  const blocks = [
    { kind: "EXERCISES", numeral: "I", at: 10 },
    { kind: "EXERCISE", numeral: "2", at: 20 },
  ];
  const { unaskedFor } = assertBlocksAccountedFor(blocks, {
    blocks: [{ block: "Exercises  I" }, { block: "“TARGET DIALOGUE”" }],
    skipped: [{ block: "EXERCISE 2.", reason: "listening drill" }],
  });
  assert.deepEqual(
    unaskedFor,
    ["“TARGET DIALOGUE”"],
    "only the block it was not given is reported",
  );
  // Close is not the same: EXERCISES II is another block, and still missing.
  assert.throws(
    () =>
      assertBlocksAccountedFor([{ kind: "EXERCISES", numeral: "II" }], {
        blocks: [{ block: "EXERCISES I" }],
      }),
    /did not account for block\(s\): EXERCISES II/,
  );
});

test("a block the chapter marks twice is listed once and accounted for once", () => {
  const twice = [
    { kind: "EXERCISES", numeral: "I", at: 10 },
    { kind: "EXERCISES", numeral: "I", at: 90 },
    { kind: "EXERCISES", numeral: "II", at: 120 },
  ];
  withChapter((file) => {
    const prompt = renderExerciseMinerPrompt({
      chapterFilePath: file,
      blocks: twice,
      baseItems: BASE,
      targetLanguage: "ja",
    });
    const listed = JSON.parse(prompt.slice(prompt.lastIndexOf("\n[")));
    assert.deepEqual(listed, ["EXERCISES I", "EXERCISES II"]);
  });
  assert.doesNotThrow(() =>
    assertBlocksAccountedFor(twice, {
      blocks: [{ block: "EXERCISES I" }, { block: "EXERCISES II" }],
    }),
  );
  assert.throws(
    () => assertBlocksAccountedFor(twice, { blocks: [{ block: "EXERCISES II" }] }),
    /did not account for block\(s\): EXERCISES I\./,
  );
});
