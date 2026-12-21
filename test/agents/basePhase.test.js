import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  BASE_PHASE_STEPS,
  PHASE_CORPUS_FILE,
  REQUIRED_STEPS,
  runBasePhase,
} from "../../src/agents/basePhase.js";
import { validateCorpus } from "../../src/model/index.js";
import { readRun } from "../../src/agents/runReport.js";
import { readSnapshot } from "../../src/agents/snapshot.js";
import { readVerdicts } from "../../src/agents/imageVerdicts.js";

const HTML = `
  <h2>VOCABULARY</h2>
  <table class="voca"><tr><td>ねこ</td><td>Cat</td></tr></table>
  <h2>WORD POWER</h2>
  <table class="tab1"><tr><td>0</td><td>ゼロ ／ れい</td></tr></table>
  <img src="images/p016.jpg"/>
`;

// Every agent stubbed: the whole phase runs without spawning anything.
const agents = {
  judgeTables: ({ tables }) => ({
    items: [
      {
        id: "neko",
        target: "ねこ",
        english: "Cat",
        category: "Animals",
        producedBy: "tableSpecialist",
      },
    ],
    tables: tables.map((t) => ({ index: t.index, verdict: "vocabulary", reason: "x" })),
  }),
  readChapter: ({ sections }) => ({
    items: [
      { id: "neko", target: "ねこ", english: "Cat", producedBy: "chapterReader" },
      { id: "tenisu", target: "テニス", english: "Tennis", producedBy: "chapterReader" },
    ],
    sections: sections.map((s) => ({ title: s.title, read: true, contributed: 1 })),
  }),
  judgeImages: ({ images }) => ({
    items: [{ id: "rei", target: "れい", english: "Zero", producedBy: "imageSpecialist" }],
    verdicts: images.map((i) => ({
      src: i.src,
      verdict: "reference-chart",
      transcription: "0 ゼロ／れい",
    })),
  }),
  enumerateChapter: () => ({
    items: [
      { target: "ねこ", english: "Cat" },
      { target: "し", english: "Four (alternate reading)" },
    ],
    coverage: { sectionsRead: ["VOCABULARY", "WORD POWER"], imagesOpened: ["images/p016.jpg"] },
  }),
  // The adversary finds し and this fills it, which is the whole point of the pair: its gaps are
  // acted on rather than written to a file for someone to notice.
  fillCoverageGaps: ({ gaps }) => ({
    items: gaps.map((g) => ({
      id: "shi",
      target: g.target,
      english: g.english,
      category: "Numbers",
      fillsGap: g.target,
      producedBy: "gapFiller",
      aiSuggested: true,
    })),
    declined: [],
    unfilled: [],
    skipped: false,
  }),
};

function withUnit(fn) {
  const dir = mkdtempSync(join(tmpdir(), "base-phase-"));
  const chapterFile = join(dir, "chapter", "15.xhtml");
  mkdirSync(join(dir, "chapter", "images"), { recursive: true });
  writeFileSync(chapterFile, HTML);
  writeFileSync(join(dir, "chapter", "images", "p016.jpg"), "x");
  const unitDir = join(dir, "unit");
  mkdirSync(unitDir, { recursive: true });
  try {
    return fn({ unitDir, chapterFile });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const run = ({ unitDir, chapterFile }) =>
  runBasePhase({
    unitDir,
    chapterFilePath: chapterFile,
    chapterHtml: HTML,
    targetLanguage: "ja",
    meta: { hints: { vocabularyTableClass: "voca" } },
    agents,
  });

test("the order is data, so removing a step is a visible edit rather than a path not taken", () => {
  assert.deepEqual(
    BASE_PHASE_STEPS.map((s) => s.id),
    [
      "tables",
      "sections",
      "images",
      "references",
      "table-specialist",
      "chapter-reader",
      "image-specialist",
      "reconcile",
      "coverage-adversary",
      "gap-filler",
      "snapshot",
      "semantic-dedup",
      "backward-dedup",
    ],
  );
  assert.deepEqual(
    REQUIRED_STEPS,
    BASE_PHASE_STEPS.map((s) => s.id),
    "none is optional",
  );
});

test("the ordering invariants: raw material, then the merge, then the baseline, then the judge", () => {
  const at = (id) => BASE_PHASE_STEPS.findIndex((s) => s.id === id);

  assert.ok(at("reconcile") < at("snapshot"), "a baseline taken mid-merge is not a baseline");
  for (const agentStep of ["table-specialist", "chapter-reader", "image-specialist"]) {
    assert.ok(at("tables") < at(agentStep), "scripts supply raw material before agents judge");
  }
  assert.ok(at("reconcile") < at("coverage-adversary"), "the diff needs something to compare to");

  // The deduplicator runs LAST, and the two reasons are separate. It acts on the finished set
  // because it is the only role that can remove a card; and it runs after the snapshot so the
  // learning pass can see what it cut. Before the baseline, its work would be invisible to the one
  // mechanism built to audit what happens to a corpus between generation and review.
  // The snapshot's rule, and both halves matter: it is the pre-review baseline the learning pass
  // diffs against, so a card added after it looks like the reviewer added it, and an exclusion made
  // before it is invisible. Producing happens above the line, pruning below.
  assert.ok(at("gap-filler") < at("snapshot"), "the last step that ADDS runs before the baseline");
  assert.ok(at("snapshot") < at("semantic-dedup"), "the baseline is taken before anything is cut");
  assert.ok(at("coverage-adversary") < at("gap-filler"), "you cannot fill a gap nobody found yet");

  // The two dedup judges are ordered against each other: the within-corpus one cuts first, so the
  // backward one is never asked about a card that is about to be excluded anyway.
  assert.equal(at("backward-dedup"), BASE_PHASE_STEPS.length - 1);
  assert.ok(at("semantic-dedup") < at("backward-dedup"));
});

test("a page the chapter points to joins what the specialists and the readers are given", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-phase-refs-"));
  try {
    const chapters = join(dir, "chapters");
    mkdirSync(join(dir, "images"), { recursive: true });
    mkdirSync(chapters, { recursive: true });
    const pb = (n) => `<span epub:type="pagebreak" role="doc-pagebreak" title="${n}"/>`;
    const html = `${pb(10)}<h2>NOTES</h2><p>See the appendix (p. 90) for the past form.</p>`;
    writeFileSync(join(chapters, "12.xhtml"), html);
    writeFileSync(
      join(chapters, "30.xhtml"),
      `${pb(90)}<table><tr><td>write</td><td>wrote</td></tr></table><img src="../images/t.jpg"/>`,
    );
    writeFileSync(join(dir, "images", "t.jpg"), "x");
    const unitDir = join(dir, "unit");
    mkdirSync(unitDir);
    const seen = {};
    runBasePhase({
      unitDir,
      chapterFilePath: join(chapters, "12.xhtml"),
      chapterHtml: html,
      targetLanguage: "ja",
      agents: {
        ...agents,
        judgeTables: (input) => ((seen.tables = input.tables), agents.judgeTables(input)),
        judgeImages: (input) => ((seen.images = input.images), agents.judgeImages(input)),
        readChapter: (input) => ((seen.reader = input.references), agents.readChapter(input)),
        enumerateChapter: (input) => ((seen.adversary = input), agents.enumerateChapter(input)),
      },
    });
    assert.equal(seen.tables.at(-1).referencedFrom, "page 90");
    assert.equal(seen.images.at(-1).referencedFrom, "page 90");
    assert.equal(seen.reader.counts.followed, 1);
    assert.ok(seen.adversary.imagePaths.some((p) => p.endsWith("t.jpg")));
    const artifact = JSON.parse(
      readFileSync(join(unitDir, "candidates", "references.json"), "utf-8"),
    );
    assert.equal(artifact.followed[0].page, "90");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a full run writes every artifact and verifies clean", () => {
  withUnit((ctx) => {
    const { verdict, run: report } = run(ctx);
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    for (const step of BASE_PHASE_STEPS) {
      assert.ok(existsSync(join(ctx.unitDir, step.artifact)), `missing ${step.artifact}`);
    }
    assert.equal(report.steps.length, BASE_PHASE_STEPS.length);
    assert.ok(readRun(ctx.unitDir).finishedAt);
  });
});

test("the three roles are unioned, keeping what only one of them found", () => {
  withUnit((ctx) => {
    const { items, provenance } = run(ctx);
    const targets = items.map((i) => i.target).sort();
    // ねこ from two roles, テニス from the reader alone, れい from the image specialist alone, and
    // し from the gap filler acting on what the adversary found. Union for existence: the minority
    // report is exactly what a recall task wants to keep.
    assert.deepEqual(targets, ["ねこ", "テニス", "れい", "し"].sort());
    assert.deepEqual(provenance[items.find((i) => i.target === "ねこ").id].sort(), [
      "chapterReader",
      "tableSpecialist",
    ]);
  });
});

test("a gap the adversary found is FILLED, not filed away for someone to read", () => {
  // The finding that prompted this role: on chapter 9 the adversary produced 48 real gaps into
  // candidates/coverage.json and no code path anywhere opened the file.
  withUnit((ctx) => {
    const { items, provenance } = run(ctx);
    const filled = items.find((i) => i.target === "し");
    assert.ok(filled, "the adversary's gap became a card");
    assert.deepEqual(provenance[filled.id], ["gapFiller"], "and it is credited to the filler");
    assert.equal(filled.aiSuggested, true, "flagged as authored rather than found in the chapter");
  });
});

test("the snapshot is the merged corpus with its provenance, taken before any review", () => {
  withUnit((ctx) => {
    const { items } = run(ctx);
    const snap = readSnapshot(ctx.unitDir);
    assert.equal(snap.phase, "base");
    assert.equal(snap.counts.items, items.length);
    assert.equal(Object.keys(snap.provenance).length, items.length);
  });
});

test("image verdicts are persisted for every image, and the adversary's gaps are recorded", () => {
  withUnit((ctx) => {
    const { gaps } = run(ctx);
    assert.equal(readVerdicts(ctx.unitDir).counts.total, 1);
    // し was enumerated and is in no merged item, so it is a gap. ねこ matched, so it is not.
    assert.deepEqual(
      gaps.gaps.map((i) => i.target),
      ["し"],
    );
    const artifact = JSON.parse(
      readFileSync(join(ctx.unitDir, "candidates/coverage.json"), "utf-8"),
    );
    assert.equal(artifact.counts.gaps, 1);
    assert.deepEqual(artifact.coverage.sectionsRead, ["VOCABULARY", "WORD POWER"]);
  });
});

test("a step that writes nothing is caught by verifyRun, not by a reviewer", () => {
  withUnit((ctx) => {
    const { verdict } = runBasePhase({
      unitDir: ctx.unitDir,
      chapterFilePath: ctx.chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      agents: { ...agents, judgeImages: () => ({ items: [], verdicts: [] }) },
    });
    // Still verifies: the images artifact exists and holds an empty list, which is the honest
    // "this chapter's images produced nothing" rather than a missing file.
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    assert.ok(verdict.notes.some((n) => /produced nothing/.test(n)));
  });
});

test("a form an earlier lesson taught reaches the gap filler for this chapter's verbs", () =>
  withUnit(({ unitDir, chapterFile }) => {
    let seen = null;
    runBasePhase({
      unitDir,
      chapterFilePath: chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      meta: { hints: { vocabularyTableClass: "voca" } },
      priorItems: [{ id: "taberu", target: "たべる", english: "Eat (dictionary form)" }],
      agents: {
        ...agents,
        readChapter: ({ sections }) => ({
          items: [
            { id: "nemasu", target: "ねます", english: "Sleep", producedBy: "chapterReader" },
          ],
          sections: sections.map((s) => ({ title: s.title, read: true, contributed: 1 })),
        }),
        fillCoverageGaps: ({ gaps }) => {
          seen = gaps;
          return { items: [], declined: [], unfilled: [], skipped: false };
        },
      },
    });
    const carried = seen.filter((g) => g.carriedForm);
    assert.deepEqual(
      carried.map((g) => [g.target, g.carriedForm]),
      [["ねます", "dictionary form"]],
    );
    const fills = JSON.parse(readFileSync(join(unitDir, "candidates", "coverage-fills.json")));
    assert.deepEqual(fills.carriedForms, ["ねます"]);
  }));

// --- the gap filler's cards get the reconciler's repairs, because they join the corpus after it ---

const fillWith = (item) => ({
  ...agents,
  fillCoverageGaps: ({ gaps }) => ({
    items: gaps.map((g) => ({
      target: g.target,
      english: g.english,
      fillsGap: g.target,
      producedBy: "gapFiller",
      ...item,
    })),
    declined: [],
    unfilled: [],
    skipped: false,
  }),
});
const runFilling = (ctx, item) =>
  runBasePhase({
    unitDir: ctx.unitDir,
    chapterFilePath: ctx.chapterFile,
    chapterHtml: HTML,
    targetLanguage: "ja",
    agents: fillWith(item),
  });
const readJson = (ctx, relative) => JSON.parse(readFileSync(join(ctx.unitDir, relative), "utf-8"));

test("a gap filler's category off the list becomes Other instead of failing the corpus later", () => {
  // The filler validates nothing and the corpus schema enforces the category list, so this used to
  // survive seven agent calls and die at validateCorpus in assemble, on every re-run.
  withUnit((ctx) => {
    const { items, run: report, verdict } = runFilling(ctx, { id: "shi", category: "Daily Life" });
    assert.equal(verdict.ok, true, verdict.problems.join("; "));
    assert.equal(items.find((i) => i.id === "shi").category, "Other");
    assert.match(
      report.steps.find((s) => s.step === "gap-filler").reason,
      /moved 1 item\(s\) with a category not on the list to Other: shi \("Daily Life"\)/,
    );
    // The schema is what refused it. Checked on the filler's card alone, because the other stubbed
    // roles in this file write cards with no category at all.
    const corpus = readJson(ctx, PHASE_CORPUS_FILE);
    const card = corpus.items.find((i) => i.id === "shi");
    assert.doesNotThrow(() => validateCorpus({ ...corpus, items: [card] }));
    assert.throws(
      () => validateCorpus({ ...corpus, items: [{ ...card, category: "Daily Life" }] }),
      /category/,
    );
  });
});

test("a gap filler's id that an existing card already has is made unique", () => {
  // The filler is shown the corpus's targets and English, never its ids. A reused id was caught
  // nowhere, and it overwrote the existing card's provenance with the filler's.
  withUnit((ctx) => {
    const { items, provenance, run: report } = runFilling(ctx, { id: "neko" });
    const ids = items.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length, `ids are unique: ${ids.join(", ")}`);

    const filled = items.find((i) => i.target === "し");
    assert.equal(filled.id, "neko-2");
    assert.deepEqual(provenance["neko-2"], ["gapFiller"]);
    assert.deepEqual(
      provenance.neko.sort(),
      ["chapterReader", "tableSpecialist"],
      "the card that had the id keeps its own credit",
    );
    assert.match(
      report.steps.find((s) => s.step === "gap-filler").reason,
      /renamed 1 id\(s\) that were missing or already taken: neko to neko-2/,
    );
    // The artifact and the snapshot both carry the id the corpus has.
    assert.deepEqual(readJson(ctx, "candidates/coverage-fills.json").filled, [
      { id: "neko-2", target: "し", fillsGap: "し" },
    ]);
    assert.deepEqual(readSnapshot(ctx.unitDir).provenance["neko-2"], ["gapFiller"]);
  });
});

test("a gap filler's card goes into the corpus without its bookkeeping or a volunteered field", () => {
  withUnit((ctx) => {
    const { items, run: report } = runFilling(ctx, { id: "shi", fromTable: 3 });
    const filled = items.find((i) => i.id === "shi");
    assert.deepEqual(Object.keys(filled).sort(), ["english", "id", "target"]);
    assert.match(
      report.steps.find((s) => s.step === "gap-filler").reason,
      /dropped 1 volunteered field\(s\) not in the corpus schema: fromTable/,
    );
  });
});

test("a gap filler's cards that need no repair leave the step without a reason", () => {
  withUnit((ctx) => {
    const { run: report } = run(ctx);
    assert.equal(report.steps.find((s) => s.step === "gap-filler").reason, null);
  });
});

// --- answers a role left out are on the step and in the notes, not only in a candidates file -----

test("gaps the filler neither filled nor declined are counted on its step", () => {
  withUnit((ctx) => {
    const { run: report, verdict } = runBasePhase({
      unitDir: ctx.unitDir,
      chapterFilePath: ctx.chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      agents: {
        ...agents,
        fillCoverageGaps: () => ({ items: [], declined: [], unfilled: ["し"], skipped: false }),
      },
    });
    const reason = report.steps.find((s) => s.step === "gap-filler").reason;
    assert.match(reason, /1 gap\(s\) were neither filled nor declined/);
    assert.match(reason, /"unfilled" in candidates\/coverage-fills\.json/);
    assert.equal(verdict.ok, true, "reported, never fatal");
    assert.ok(verdict.notes.includes(`gap-filler: ${reason}`));
  });
});

test("verdicts a deduplicator did not return are counted on its step", () => {
  withUnit((ctx) => {
    const quiet = (extra) => ({
      items: [],
      groups: [],
      candidates: [],
      excluded: [],
      distinct: [],
      flagged: [],
      cleared: [],
      skipped: false,
      ...extra,
    });
    const { run: report, verdict } = runBasePhase({
      unitDir: ctx.unitDir,
      chapterFilePath: ctx.chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      agents: {
        ...agents,
        deduplicateCorpus: () => quiet({ unaccounted: [{ group: 1 }, { group: 2 }] }),
        deduplicateAgainstEarlier: () => quiet({ unaccounted: [{ candidate: 1 }] }),
      },
    });
    const reasonOf = (id) => report.steps.find((s) => s.step === id).reason;
    assert.match(reasonOf("semantic-dedup"), /2 look-alike group\(s\) got no usable verdict/);
    assert.match(reasonOf("backward-dedup"), /1 candidate\(s\) got no usable verdict/);
    assert.ok(verdict.notes.some((n) => n.startsWith("semantic-dedup: 2 look-alike")));
    assert.ok(verdict.notes.some((n) => n.startsWith("backward-dedup: 1 candidate")));
  });
});

test("the adversary is told how many cards the corpus holds, and nothing else about it", () => {
  withUnit((ctx) => {
    let seen = null;
    runBasePhase({
      unitDir: ctx.unitDir,
      chapterFilePath: ctx.chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      agents: {
        ...agents,
        enumerateChapter: (input) => ((seen = input), agents.enumerateChapter(input)),
      },
    });
    assert.equal(seen.corpusSize, 3, "ねこ, テニス and れい");
    assert.equal("items" in seen, false);
    assert.equal("corpus" in seen, false);
  });
});

test("the reader and the gap filler are told what is known, and the adversary is not", () =>
  withUnit(({ unitDir, chapterFile }) => {
    const priorItems = [{ id: "inu", target: "いぬ", english: "Dog", __unit: "chapter-1" }];
    const got = {};
    const spy = (name, fn) => (args) => {
      got[name] = args.priorItems;
      return fn(args);
    };
    runBasePhase({
      unitDir,
      chapterFilePath: chapterFile,
      chapterHtml: HTML,
      targetLanguage: "ja",
      priorItems,
      agents: {
        ...agents,
        readChapter: spy("reader", agents.readChapter),
        enumerateChapter: spy("adversary", agents.enumerateChapter),
        fillCoverageGaps: spy("filler", () => ({
          items: [],
          declined: [],
          unfilled: [],
          skipped: false,
        })),
      },
    });
    assert.deepEqual(got, { reader: priorItems, adversary: undefined, filler: priorItems });
  }));
