import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  EXTRAS_PHASE_STEPS,
  REQUIRED_STEPS,
  runExtrasPhase,
  extrasUnitMeta,
  extrasPhaseReentry,
  unitReadyForReview,
} from "../../src/agents/extrasPhase.js";
import { clearUnfinishedRun } from "../../src/agents/runReport.js";
import { readSnapshot } from "../../src/agents/snapshot.js";
import { writeVerdicts } from "../../src/agents/imageVerdicts.js";
import { gapHandles } from "../../src/agents/gapAuthor.js";

const HTML = `<h2>KEY SENTENCES</h2><img src="e-I.jpg"/><h2>EXERCISES</h2><img src="e-II.jpg"/>`;
const BASE = [
  { id: "kore", target: "これ", english: "This", category: "Everyday Objects" },
  { id: "wa", target: "は", english: "Topic particle", category: "Grammar & Function Words" },
  { id: "desu", target: "です", english: "Is", category: "Grammar & Function Words" },
  { id: "pen", target: "ペン", english: "Pen", category: "Everyday Objects" },
];

const seen = [];
const agents = {
  mineExercises: ({ blocks }) => {
    seen.push("exercise");
    return {
      items: [
        {
          id: "e1",
          target: "これはペンです",
          english: "This is a pen.",
          producedBy: "exerciseMiner",
        },
      ],
      blocks: blocks.map(() => ({})),
      skipped: [],
      unteachable: [],
    };
  },
  mineFillInBlanks: () => {
    seen.push("fib");
    return {
      items: [
        {
          id: "f1",
          target: "それはペンです",
          english: "That is a pen.",
          producedBy: "fillInBlankMiner",
        },
      ],
      frames: [],
      skipped: [],
      unteachable: [],
    };
  },
  mineExampleSentences: () => {
    seen.push("example");
    return {
      items: [
        {
          id: "x1",
          target: "これはほんです",
          english: "This is a book.",
          producedBy: "exampleSentenceMiner",
        },
      ],
      sections: [],
      skipped: [],
      unteachable: [],
    };
  },
  authorGapFills: ({ gaps }) => {
    seen.push(`gap(${gaps.underExampled.length})`);
    return { items: [], unfillable: [], notes: null, unteachable: [] };
  },
  authorInventedPractice: ({ existingItems }) => {
    seen.push(`invent(${existingItems.length})`);
    return {
      items: [],
      allowance: Math.ceil(existingItems.length * 0.2),
      reinvented: [],
      unteachable: [],
    };
  },
};

function withUnit(fn) {
  const dir = mkdtempSync(join(tmpdir(), "extras-phase-"));
  const chapterFile = join(dir, "15.xhtml");
  writeFileSync(chapterFile, HTML);
  const unitDir = join(dir, "chapter-2-extras");
  mkdirSync(unitDir, { recursive: true });
  try {
    return fn({ unitDir, chapterFile });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const run = (ctx) => {
  seen.length = 0;
  return runExtrasPhase({
    unitDir: ctx.unitDir,
    chapterFilePath: ctx.chapterFile,
    chapterHtml: HTML,
    baseItems: BASE,
    targetLanguage: "ja",
    meta: { hints: { numberedBlockMarkers: [{ filenamePrefix: "e", label: "EXERCISES" }] } },
    agents,
  });
};

test("the order is data, with the miners before the gaps and the inventor last", () => {
  assert.deepEqual(
    EXTRAS_PHASE_STEPS.map((s) => s.id),
    [
      "blocks",
      "figures",
      "exercise-miner",
      "fill-in-blank-miner",
      "example-sentence-miner",
      "gaps",
      "gap-author",
      "inventive-author",
      "reconcile",
      "snapshot",
      "semantic-dedup",
      "backward-dedup",
    ],
  );
  assert.deepEqual(
    REQUIRED_STEPS,
    EXTRAS_PHASE_STEPS.map((s) => s.id),
  );

  // Same invariant as phase 1, and it matters more here: five authoring roles feed this phase and
  // three of them mine the same chapter, so two miners returning one sentence is the normal case.
  const at = (id) => EXTRAS_PHASE_STEPS.findIndex((s) => s.id === id);
  assert.ok(at("snapshot") < at("semantic-dedup"), "the baseline is taken before anything is cut");
  assert.equal(at("backward-dedup"), EXTRAS_PHASE_STEPS.length - 1);
  assert.ok(at("semantic-dedup") < at("backward-dedup"), "cut duplicates before judging prior art");
});

test("the figure transcriptions are read before any miner runs", () => {
  const at = (id) => EXTRAS_PHASE_STEPS.findIndex((s) => s.id === id);
  for (const miner of ["exercise-miner", "fill-in-blank-miner", "example-sentence-miner"]) {
    assert.ok(at("figures") < at(miner), `figures must precede ${miner}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The base phase's figure transcriptions, handed to the miners.
//
// The miners here are the REAL ones, so what is asserted is the prompt each of them actually
// renders. Only the model call is faked: it records the prompt and answers by the prompt's heading.
// ---------------------------------------------------------------------------------------------

const FIGURE = {
  src: "../images/Page_224_Image_0002.jpg",
  verdict: "labelled-figure",
  transcription: "1. Sun (circled) / Sat (crossed out)",
  note: "nothing to card",
};

function recordingClaude(prompts) {
  return (prompt) => {
    if (prompt.startsWith("# Task: Mine This Chapter's Exercises")) {
      prompts.exerciseMiner = prompt;
      return JSON.stringify({
        // With the other two miners' sentences, every base word is used and every function word has
        // three examples, so the computed gap list is empty and the faked gap author is honest.
        items: [{ id: "e1", target: "これはペンです", english: "This is a pen." }],
        blocks: [
          { block: "EXERCISES I", mined: 0 },
          { block: "EXERCISES II", mined: 0 },
        ],
        skipped: [],
      });
    }
    if (prompt.startsWith("# Task: Resolve This Chapter's Blanks")) {
      prompts.fillInBlankMiner = prompt;
      return JSON.stringify({
        items: [{ id: "f1", target: "それはペンです", english: "That is a pen." }],
        frames: [],
        skipped: [],
      });
    }
    if (prompt.startsWith("# Task: Card This Chapter's Own Sentences")) {
      prompts.exampleSentenceMiner = prompt;
      return JSON.stringify({
        items: [
          {
            id: "x1",
            target: "これはほんです",
            english: "This is a book.",
            source: "key-sentence",
            fromSection: "KEY SENTENCES",
          },
        ],
        sections: [
          { section: "KEY SENTENCES", mined: 0 },
          { section: "EXERCISES", mined: 0 },
        ],
        skipped: [],
      });
    }
    throw new Error(`unexpected prompt: ${prompt.slice(0, 60)}`);
  };
}

const runWithRealMiners = (ctx, extra = {}) => {
  const prompts = {};
  const result = runExtrasPhase({
    unitDir: ctx.unitDir,
    chapterFilePath: ctx.chapterFile,
    chapterHtml: HTML,
    baseItems: BASE,
    targetLanguage: "ja",
    meta: { hints: { numberedBlockMarkers: [{ filenamePrefix: "e", label: "EXERCISES" }] } },
    agents: {
      runClaude: recordingClaude(prompts),
      authorGapFills: agents.authorGapFills,
      authorInventedPractice: agents.authorInventedPractice,
      deduplicateCorpus: () => ({
        groups: [],
        skipped: null,
        excluded: [],
        distinct: [],
        unaccounted: [],
      }),
      deduplicateAgainstEarlier: () => ({
        candidates: [],
        skipped: null,
        flagged: [],
        cleared: [],
        unaccounted: [],
      }),
    },
    ...extra,
  });
  return { result, prompts };
};

test("the base phase's figure transcriptions reach every miner's prompt", () => {
  // Busy People Lesson 23: the fill-in-the-blank miner dropped Exercise VI as "cued only by
  // illustrations" while the base unit held a transcription of every one of those pictures.
  withUnit((ctx) => {
    const baseUnitDir = join(ctx.unitDir, "..", "chapter-2");
    mkdirSync(baseUnitDir, { recursive: true });
    writeVerdicts(baseUnitDir, [
      FIGURE,
      { src: "../images/audio-224.jpg", verdict: "decorative", note: "audio marker" },
      { src: "../images/blurry.jpg", verdict: "unreadable", transcription: "???" },
    ]);

    const { result, prompts } = runWithRealMiners(ctx, { baseUnitDir });

    for (const role of ["exerciseMiner", "fillInBlankMiner", "exampleSentenceMiner"]) {
      const prompt = prompts[role];
      assert.ok(prompt, `${role} was called`);
      assert.match(prompt, /Sun \(circled\) \/ Sat \(crossed out\)/, `${role} got the figure`);
      assert.match(prompt, /Page_224_Image_0002\.jpg/, `${role} can match it to the <img src>`);
      assert.match(prompt, /A picture-cued item is answerable from its transcription/);
      // Only content a miner can build on: no decorative or unreadable picture, and not the
      // specialist's note, which was written for the base unit's question.
      assert.doesNotMatch(prompt, /audio-224\.jpg|blurry\.jpg|nothing to card/);
    }

    const step = result.run.steps.find((s) => s.step === "figures");
    assert.equal(step.status, "ok");
    assert.equal(step.counts.out, 1);
    const artifact = JSON.parse(
      readFileSync(join(ctx.unitDir, "candidates/figures.json"), "utf-8"),
    );
    assert.deepEqual(
      artifact.figures.map((f) => f.transcription),
      [FIGURE.transcription],
    );
    assert.equal(result.verdict.ok, true, result.verdict.problems.join("; "));
  });
});

test("no transcriptions file: the phase runs as before and the run report says so", () => {
  withUnit((ctx) => {
    const baseUnitDir = join(ctx.unitDir, "..", "chapter-2");
    mkdirSync(baseUnitDir, { recursive: true });

    const { result, prompts } = runWithRealMiners(ctx, { baseUnitDir });

    assert.equal(result.verdict.ok, true, result.verdict.problems.join("; "));
    const step = result.run.steps.find((s) => s.step === "figures");
    assert.equal(step.status, "skipped");
    assert.match(step.reason, /no image-verdicts\.json in the base unit/);
    assert.ok(
      result.verdict.notes.some((n) => /^figures: skipped/.test(n)),
      "the skip reaches the notes build-extras prints",
    );
    for (const role of ["exerciseMiner", "fillInBlankMiner", "exampleSentenceMiner"]) {
      assert.match(prompts[role], /no figure transcriptions were available/);
    }
    assert.equal(result.items.length, 3, "the miners' output is untouched");
  });
});

// ---------------------------------------------------------------------------------------------
// The exercise miner's no-op. With no numbered blocks it makes no call, and that used to be recorded
// as `ok`, 0 in, 0 out, 0 ms: the same line a chapter with no exercises and a book whose exercises
// the config does not describe both produce.
// ---------------------------------------------------------------------------------------------

// Busy People Book 2's shape: exercises headed by text, one as <h3> and one as a styled <div><p>.
const TEXT_HEADED_HTML =
  `<h3>VOCABULARY</h3><p>これ</p>` +
  `<h3 class="heading_s1kh"><span class="class_s21">EXERCISE 1</span></h3><p>これはペンです</p>` +
  `<div class="heading_s1kh1"><p class="class_sy"><span class="class_s25">EXERCISE 2</span></p></div>`;

// The REAL exercise miner, so "no call was made" is a fact about it; everything after it is faked.
// The gap author declines every gap, because with one miner silent the gap list is not empty.
const runExerciseMinerOnly = (ctx, { chapterHtml, meta }) => {
  const calls = [];
  const result = runExtrasPhase({
    unitDir: ctx.unitDir,
    chapterFilePath: ctx.chapterFile,
    chapterHtml,
    baseItems: BASE,
    targetLanguage: "ja",
    meta,
    agents: {
      mineFillInBlanks: agents.mineFillInBlanks,
      mineExampleSentences: agents.mineExampleSentences,
      authorInventedPractice: agents.authorInventedPractice,
      runClaude: (prompt) => {
        calls.push(prompt);
        return JSON.stringify({
          items: [{ id: "e1", target: "これはペンです", english: "This is a pen." }],
          blocks: [
            { block: "EXERCISE 1", mined: 1 },
            { block: "EXERCISE 2", mined: 0 },
          ],
          skipped: [],
        });
      },
      authorGapFills: ({ gaps }) => ({
        items: [],
        unfillable: gapHandles(gaps).map((gap) => ({ gap, reason: "declined by the test" })),
        notes: null,
        unteachable: [],
      }),
      deduplicateCorpus: () => ({
        groups: [],
        skipped: null,
        excluded: [],
        distinct: [],
        unaccounted: [],
      }),
      deduplicateAgainstEarlier: () => ({
        candidates: [],
        skipped: null,
        flagged: [],
        cleared: [],
        unaccounted: [],
      }),
    },
  });
  return { result, calls };
};

test("no blocks: the exercise miner is recorded as skipped, with the reason, not as ok", () => {
  withUnit((ctx) => {
    const { result, calls } = runExerciseMinerOnly(ctx, {
      chapterHtml: `<h2>KEY SENTENCES</h2><p>これはペンです</p>`,
      meta: { hints: {} },
    });

    assert.deepEqual(calls, [], "no model call was made");
    const step = result.run.steps.find((s) => s.step === "exercise-miner");
    assert.equal(step.status, "skipped");
    assert.match(step.reason, /no numbered blocks/);
    assert.doesNotMatch(step.reason, /NOTE/, "a chapter with no exercises is not a warning");
    assert.equal(result.verdict.ok, true, result.verdict.problems.join("; "));
    assert.ok(result.verdict.notes.some((n) => /^exercise-miner: skipped/.test(n)));
  });
});

test("no blocks but the chapter prints exercise headings: a NOTE in the report and the verdict", () => {
  withUnit((ctx) => {
    const { result, calls } = runExerciseMinerOnly(ctx, {
      chapterHtml: TEXT_HEADED_HTML,
      meta: { hints: {} },
    });

    assert.deepEqual(calls, [], "no model call was made");
    const step = result.run.steps.find((s) => s.step === "exercise-miner");
    assert.equal(step.status, "skipped");
    assert.match(step.reason, /^NOTE: this chapter appears to have 2 exercise section\(s\)/);
    assert.match(step.reason, /the book config names no block markers/);

    // A note, never a problem: the phase still hands over a reviewable unit.
    assert.equal(result.verdict.ok, true, result.verdict.problems.join("; "));
    const note = result.verdict.notes.find((n) => /^exercise-miner: skipped/.test(n));
    assert.match(note, /NOTE: this chapter appears to have 2 exercise section\(s\)/);

    // And it is in the report on disk, which is what a later reader has.
    const onDisk = JSON.parse(readFileSync(join(ctx.unitDir, "run-report.json"), "utf-8"));
    const saved = onDisk.steps.find((s) => s.step === "exercise-miner");
    assert.equal(saved.status, "skipped");
    assert.match(saved.reason, /EXERCISE 1, EXERCISE 2/);
  });
});

test("a headingText marker gives the miner its blocks, so it runs and is recorded ok", () => {
  withUnit((ctx) => {
    const { result, calls } = runExerciseMinerOnly(ctx, {
      chapterHtml: TEXT_HEADED_HTML,
      meta: { hints: { numberedBlockMarkers: [{ headingText: "EXERCISE", label: "EXERCISE" }] } },
    });

    assert.equal(calls.length, 1, "the miner was called once");
    assert.match(calls[0], /"EXERCISE 1"/);
    assert.match(calls[0], /"EXERCISE 2"/);
    const step = result.run.steps.find((s) => s.step === "exercise-miner");
    assert.equal(step.status, "ok");
    assert.deepEqual(step.counts, { in: 2, out: 1 });
    assert.equal(result.verdict.ok, true, result.verdict.problems.join("; "));
  });
});

test("gaps are computed AFTER the miners, so a hole one filled is not a hole", () => {
  const at = (id) => EXTRAS_PHASE_STEPS.findIndex((s) => s.id === id);
  for (const miner of ["exercise-miner", "fill-in-blank-miner", "example-sentence-miner"]) {
    assert.ok(at(miner) < at("gaps"), `${miner} must precede the gap computation`);
  }
  assert.ok(at("gaps") < at("gap-author"));
  assert.equal(at("inventive-author"), at("reconcile") - 1, "the inventor is the last agent");
});

test("a full run writes every artifact and verifies clean", () => {
  withUnit((ctx) => {
    const { verdict } = run(ctx);
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    for (const step of EXTRAS_PHASE_STEPS) {
      assert.ok(existsSync(join(ctx.unitDir, step.artifact)), `missing ${step.artifact}`);
    }
  });
});

test("the roles actually run in the declared order", () => {
  withUnit((ctx) => {
    run(ctx);
    assert.deepEqual(seen.slice(0, 3), ["exercise", "fib", "example"]);
    assert.match(seen[3], /^gap\(/);
    assert.match(seen[4], /^invent\(/);
  });
});

test("the inventor is given everything the others produced, so its allowance is real", () => {
  withUnit((ctx) => {
    run(ctx);
    // three mined sentences plus zero gap fills
    assert.equal(seen[4], "invent(3)");
  });
});

test("the snapshot is the merged extras corpus with provenance", () => {
  withUnit((ctx) => {
    const { items } = run(ctx);
    const snap = readSnapshot(ctx.unitDir);
    assert.equal(snap.phase, "extras");
    assert.equal(snap.counts.items, items.length);
  });
});

test("a role's unteachable findings are surfaced, never dropped", () => {
  withUnit((ctx) => {
    const { unteachable, items } = runExtrasPhase({
      unitDir: ctx.unitDir,
      chapterFilePath: ctx.chapterFile,
      chapterHtml: HTML,
      baseItems: BASE,
      targetLanguage: "ja",
      agents: {
        ...agents,
        mineExercises: () => ({
          items: [{ id: "bad", target: "これはとけいです", producedBy: "exerciseMiner" }],
          blocks: [],
          skipped: [],
          unteachable: [{ id: "bad", target: "これはとけいです", residue: "とけい" }],
        }),
      },
    });
    assert.deepEqual(
      unteachable.map((u) => u.residue),
      ["とけい"],
    );
    assert.ok(
      items.some((i) => i.id === "bad"),
      "reported, not removed",
    );
  });
});

test("the gaps artifact records what was computed, for the reviewer to read", () => {
  withUnit((ctx) => {
    run(ctx);
    const gaps = JSON.parse(readFileSync(join(ctx.unitDir, "candidates/gaps.json"), "utf-8"));
    assert.ok(Array.isArray(gaps.neverUsed));
    assert.equal(gaps.paradigm, null, "no grid spec means nobody checked, not nothing missing");
  });
});

test("an extras unit inherits its identity from its base unit, suffix included", () => {
  // The " (Extras)" suffix is what deckPath splits on to nest the drills under their lesson. A unit
  // that spells it differently ships as a sibling of the book instead of a child of the lesson, and
  // the deck build has no way to tell that was not intended.
  const meta = extrasUnitMeta({
    targetLanguage: "ja",
    sourceType: "epub",
    reviewed: true,
    epubHash: "1fab0f99d1195ad9",
    chapterNumber: 38,
    chapterLabel: "Lesson 16: Making an Invitation: Shall We Go Together?",
  });

  assert.deepEqual(meta, {
    chapterNumber: 38,
    chapterLabel: "Lesson 16: Making an Invitation: Shall We Go Together? (Extras)",
    baseChapterLabel: "Lesson 16: Making an Invitation: Shall We Go Together?",
  });
  // Matches all sixteen hand-authored units: an extras unit carries no epubHash.
  assert.equal("epubHash" in meta, false);
});

test("a multi-file lesson's span carries over, so the extras unit spans the same range", () => {
  const meta = extrasUnitMeta({ chapterNumber: 38, lastChapterNumber: 40, chapterLabel: "L16" });
  assert.equal(meta.lastChapterNumber, 40);
  assert.equal(
    extrasUnitMeta({ chapterNumber: 38, chapterLabel: "L16" }).lastChapterNumber,
    undefined,
  );
});

// Both deduplicators stubbed, so what each does to the corpus is known exactly.
const cuttingDedups = {
  deduplicateCorpus: ({ items }) => {
    const cut = items.find((i) => i.id === "f1");
    cut.excluded = true;
    cut.excludedBy = "semantic-dedup";
    cut.excludedReason = "duplicate of e1";
    return {
      items,
      groups: [{ key: "pen" }],
      excluded: [{ id: "f1", keep: "e1", reason: "duplicate of e1" }],
      distinct: [],
      unaccounted: [],
      skipped: false,
    };
  },
  deduplicateAgainstEarlier: ({ items }) => ({
    items,
    candidates: [],
    flagged: [],
    cleared: [],
    unaccounted: [],
    skipped: true,
  }),
};

const runWith = (ctx, overrides) =>
  runExtrasPhase({
    unitDir: ctx.unitDir,
    chapterFilePath: ctx.chapterFile,
    chapterHtml: HTML,
    baseItems: BASE,
    targetLanguage: "ja",
    meta: {
      hints: { numberedBlockMarkers: [{ filenamePrefix: "e", label: "EXERCISES" }] },
      unit: { chapterNumber: 15, chapterLabel: "Lesson 2 (Extras)", baseChapterLabel: "Lesson 2" },
    },
    agents: { ...agents, ...overrides },
  });

test("a clean run's corpus.json is the deduped corpus, byte for byte", () => {
  // Pinned to the exact bytes because this file is a contract: `prepare` reads it next, and it is
  // tracked in git once the unit is reviewed. Written when the corpus moved to being written once,
  // at the end, to show the move changed nothing about what a clean run leaves.
  withUnit((ctx) => {
    const { items, verdict } = runWith(ctx, cuttingDedups);
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    assert.equal(items.find((i) => i.id === "f1").excluded, true);
    const expected = {
      meta: {
        targetLanguage: "ja",
        sourceType: "epub",
        reviewed: false,
        chapterNumber: 15,
        chapterLabel: "Lesson 2 (Extras)",
        baseChapterLabel: "Lesson 2",
        phase: "extras",
      },
      items: [
        { id: "e1", target: "これはペンです", english: "This is a pen." },
        {
          id: "f1",
          target: "それはペンです",
          english: "That is a pen.",
          excluded: true,
          excludedBy: "semantic-dedup",
          excludedReason: "duplicate of e1",
        },
        { id: "x1", target: "これはほんです", english: "This is a book." },
      ],
    };
    assert.equal(
      readFileSync(join(ctx.unitDir, "corpus.json"), "utf-8"),
      `${JSON.stringify(expected, null, 2)}\n`,
    );
  });
});

test("a deduplicator that throws leaves no corpus.json for prepare to pick up", () => {
  // The bug this guards: corpus.json was written at the reconcile step, so a dedup that timed out
  // left an undeduped corpus, and `prepare` and `resume` need nothing else to carry on.
  for (const failing of ["deduplicateCorpus", "deduplicateAgainstEarlier"]) {
    withUnit((ctx) => {
      assert.throws(
        () =>
          runWith(ctx, {
            ...cuttingDedups,
            [failing]: () => {
              throw new Error("claude timed out after 900000 ms");
            },
          }),
        /timed out/,
      );
      assert.equal(existsSync(join(ctx.unitDir, "corpus.json")), false, failing);
      assert.equal(existsSync(join(ctx.unitDir, "run-report.json")), false, failing);
      // What it does leave: the merge as reconciled, and the snapshot taken before the cuts.
      assert.ok(existsSync(join(ctx.unitDir, "candidates", "reconciled.json")));
      assert.ok(existsSync(join(ctx.unitDir, "as-generated.json")));
    });
  }
});

test("a run that does not verify writes no corpus.json either", () => {
  withUnit((ctx) => {
    const { verdict } = runWith(ctx, {
      ...cuttingDedups,
      deduplicateAgainstEarlier: (input) => {
        rmSync(join(ctx.unitDir, "candidates", "gaps.json"));
        return cuttingDedups.deduplicateAgainstEarlier(input);
      },
    });
    assert.equal(verdict.ok, false);
    assert.equal(existsSync(join(ctx.unitDir, "corpus.json")), false);
  });
});

test("the snapshot is still taken after everything that adds and before anything that cuts", () => {
  withUnit((ctx) => {
    runWith(ctx, cuttingDedups);
    const snap = readSnapshot(ctx.unitDir);
    assert.equal(snap.counts.items, 3);
    assert.ok(
      snap.items.every((i) => !i.excluded),
      "the baseline holds no dedup cut",
    );
  });
});

// --- re-entry: what build-extras does about a unit dir that already holds something -------------

const timedOut = {
  ...cuttingDedups,
  deduplicateCorpus: () => {
    throw new Error("claude timed out after 900000 ms");
  },
};
const writeUnitFile = (ctx, name, meta) =>
  writeFileSync(join(ctx.unitDir, name), JSON.stringify({ meta, items: [] }));

test("an empty unit dir, or one that does not exist yet, just runs", () => {
  withUnit((ctx) => {
    assert.deepEqual(extrasPhaseReentry(ctx.unitDir), {
      action: "run",
      leftovers: [],
      message: null,
    });
    assert.equal(extrasPhaseReentry(join(ctx.unitDir, "nope")).action, "run");
  });
});

test("a failed run's leftovers are named for removal, and the run after it completes", () => {
  withUnit((ctx) => {
    assert.throws(() => runWith(ctx, timedOut), /timed out/);

    const reentry = extrasPhaseReentry(ctx.unitDir);
    assert.equal(reentry.action, "clean");
    assert.deepEqual(reentry.leftovers, ["as-generated.json", "candidates/reconciled.json"]);

    // Without the removal the second run reaches writeSnapshot after five agent calls and throws.
    assert.deepEqual(clearUnfinishedRun(ctx.unitDir, reentry.leftovers), reentry.leftovers);
    const { verdict } = runWith(ctx, cuttingDedups);
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    assert.ok(existsSync(join(ctx.unitDir, "corpus.json")));
  });
});

test("a finished phase is not run twice: the answer is prepare", () => {
  withUnit((ctx) => {
    runWith(ctx, cuttingDedups);
    const reentry = extrasPhaseReentry(ctx.unitDir);
    assert.equal(reentry.action, "refuse");
    assert.match(reentry.message, /already finished/);
    assert.ok(reentry.message.includes(`anki-builder prepare --run ${ctx.unitDir}`));
  });
});

test("a corpus.json no finished run accounts for is refused, and never removed", () => {
  // What a unit that failed BEFORE the corpus was written last looks like: an undeduped corpus.json
  // and a snapshot, with no report. corpus.json is the product, so a person removes it, not a script.
  withUnit((ctx) => {
    writeUnitFile(ctx, "corpus.json", { reviewed: false, phase: "extras" });
    writeFileSync(join(ctx.unitDir, "as-generated.json"), "{}");
    const reentry = extrasPhaseReentry(ctx.unitDir);
    assert.equal(reentry.action, "refuse");
    assert.deepEqual(reentry.leftovers, []);
    assert.match(reentry.message, /no finished phase 2 run accounts for/);
    assert.match(reentry.message, /delete .*corpus\.json yourself/);
  });
});

test("a unit with cards.json, or a reviewed corpus, is refused and names the unit", () => {
  for (const [file, meta, expected] of [
    ["cards.json", { reviewed: true, done: true }, /cards\.json, done/],
    ["cards.json", { reviewed: true }, /cards\.json, reviewed/],
    ["cards.json", { reviewed: false }, /finalize-extras\.mjs/],
    ["corpus.json", { reviewed: true }, /reviewed corpus\.json/],
  ]) {
    withUnit((ctx) => {
      // Leftovers beside it change nothing: reviewed work is never cleaned around.
      writeFileSync(join(ctx.unitDir, "as-generated.json"), "{}");
      writeUnitFile(ctx, file, meta);
      const reentry = extrasPhaseReentry(ctx.unitDir);
      assert.equal(reentry.action, "refuse", file);
      assert.deepEqual(reentry.leftovers, []);
      assert.ok(reentry.message.includes(ctx.unitDir), "names the unit");
      assert.match(reentry.message, expected);
      assert.match(reentry.message, /Nothing was run/);
    });
  }
});

test("the closing line asks the unit whether prepare left it reviewable", () => {
  withUnit((ctx) => {
    assert.deepEqual(unitReadyForReview(ctx.unitDir), {
      ready: false,
      why: ["prepare wrote no cards.json"],
    });

    writeUnitFile(ctx, "cards.json", { phase: "extras", notesEnhanced: true });
    assert.equal(unitReadyForReview(ctx.unitDir).ready, true);

    // The note pass failed open: prepare returned normally and withheld the marker.
    writeUnitFile(ctx, "cards.json", { phase: "extras" });
    const missing = unitReadyForReview(ctx.unitDir);
    assert.equal(missing.ready, false);
    assert.match(missing.why.join("; "), /cross-lesson notes did not complete/);

    // A failure an earlier stage left on the ledger.
    writeUnitFile(ctx, "cards.json", {
      phase: "extras",
      notesEnhanced: true,
      passes: { romanization: { status: "failed", reason: "usage limit" } },
    });
    assert.deepEqual(unitReadyForReview(ctx.unitDir).why, ["romanization failed (usage limit)"]);
  });
});

test("verdicts a deduplicator did not return are counted on its step and in the notes", () => {
  withUnit((ctx) => {
    const { run: report, verdict } = runWith(ctx, {
      deduplicateCorpus: (input) => ({
        ...cuttingDedups.deduplicateCorpus(input),
        unaccounted: [{ group: 2, reason: "no verdict returned" }],
      }),
      deduplicateAgainstEarlier: (input) => ({
        ...cuttingDedups.deduplicateAgainstEarlier(input),
        unaccounted: [{ candidate: 1 }, { candidate: 4 }, { candidate: 5 }],
      }),
    });
    const reasonOf = (id) => report.steps.find((s) => s.step === id).reason;
    assert.match(reasonOf("semantic-dedup"), /1 look-alike group\(s\) got no usable verdict/);
    assert.match(reasonOf("backward-dedup"), /3 candidate\(s\) got no usable verdict/);
    assert.match(reasonOf("backward-dedup"), /"unaccounted" in candidates\//);
    assert.equal(verdict.ok, true, "reported, never fatal");
    assert.ok(verdict.notes.some((n) => n.startsWith("backward-dedup: 3 candidate")));
  });
});

test("a deduplicator that answered for everything leaves its step without a reason", () => {
  withUnit((ctx) => {
    const { run: report } = runWith(ctx, cuttingDedups);
    assert.equal(report.steps.find((s) => s.step === "semantic-dedup").reason, null);
    assert.equal(report.steps.find((s) => s.step === "backward-dedup").reason, null);
  });
});
