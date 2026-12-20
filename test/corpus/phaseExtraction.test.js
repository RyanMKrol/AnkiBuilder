import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import os from "os";
import { extractBaseCorpus } from "../../src/corpus/phaseExtraction.js";
import {
  PHASE_CORPUS_FILE,
  RECONCILED_FILE,
  basePhaseReentry,
  runBasePhase,
} from "../../src/agents/basePhase.js";
import { RUN_REPORT_FILE } from "../../src/agents/runReport.js";
import { SNAPSHOT_FILE } from "../../src/agents/snapshot.js";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "phase-extract-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function okRun(steps = [{ step: "reconcile", status: "ok", counts: { out: 2 } }]) {
  return { steps };
}

test("returns what the phase actually wrote, not what it reported", () => {
  // The artifact is the truth. A phase that returned items and wrote a different corpus is exactly
  // the failure the run report exists to catch, so the caller carries the file forward.
  return withTempDir(async (unitDir) => {
    const corpus = {
      meta: { targetLanguage: "ja", sourceType: "epub", reviewed: false, phase: "base" },
      items: [{ id: "a", english: "One", category: "Numbers", target: "いち" }],
    };
    const runPhase = () => {
      writeFileSync(join(unitDir, PHASE_CORPUS_FILE), JSON.stringify(corpus));
      writeFileSync(join(unitDir, "as-generated.json"), JSON.stringify({ phase: "base" }));
      return { run: okRun(), verdict: { ok: true, problems: [], notes: [] }, gaps: null };
    };

    const result = extractBaseCorpus({
      unitDir,
      chapterFilePath: join(unitDir, "ch.xhtml"),
      chapterHtml: "<html></html>",
      targetLanguage: "ja",
      runPhase,
    });
    assert.deepEqual(result, corpus);
  });
});

// The real phase with every agent stubbed, so the completion rule is tested against what the phase
// actually leaves on disk rather than against files a test invented.
const HTML = `<h2>VOCABULARY</h2><table><tr><td>ねこ</td><td>Cat</td></tr></table>`;
const stubAgents = {
  judgeTables: () => ({
    items: [
      { id: "neko", target: "ねこ", english: "Cat", producedBy: "tableSpecialist" },
      { id: "neko-2", target: "ネコ", english: "Cat (katakana)", producedBy: "tableSpecialist" },
    ],
    tables: [],
  }),
  readChapter: () => ({ items: [], sections: [] }),
  judgeImages: () => ({ items: [], verdicts: [] }),
  enumerateChapter: () => ({
    items: [
      { target: "ねこ", english: "Cat" },
      { target: "いぬ", english: "Dog" },
    ],
    coverage: null,
  }),
  fillCoverageGaps: ({ gaps }) => ({
    items: gaps.map((g) => ({
      id: "inu",
      target: g.target,
      english: g.english,
      fillsGap: g.target,
      producedBy: "gapFiller",
    })),
    declined: [],
    unfilled: [],
    skipped: false,
  }),
  // Cuts the katakana spelling, so a finished corpus can be told from an undeduped one.
  deduplicateCorpus: ({ items }) => {
    const cut = items.find((i) => i.id === "neko-2");
    cut.excluded = true;
    cut.excludedBy = "semantic-dedup";
    return {
      items,
      groups: [{ key: "cat" }],
      excluded: [{ id: "neko-2", keep: "neko", reason: "same word" }],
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

function withChapter(fn) {
  return withTempDir(async (root) => {
    const unitDir = join(root, "chapter-3");
    mkdirSync(unitDir, { recursive: true });
    const chapterFilePath = join(root, "ch.xhtml");
    writeFileSync(chapterFilePath, HTML);
    const extract = (agents, log = () => {}) =>
      extractBaseCorpus({
        unitDir,
        chapterFilePath,
        chapterHtml: HTML,
        targetLanguage: "ja",
        chapterNumber: 16,
        log,
        runPhase: (opts) => runBasePhase({ ...opts, agents }),
      });
    return fn({ unitDir, extract });
  });
}

const throwingDedup = {
  ...stubAgents,
  deduplicateCorpus: () => {
    throw new Error("claude timed out after 900000 ms");
  },
};

test("a re-run reuses a FINISHED phase instead of re-spending its agent calls", () => {
  // `assemble` is the resume command for a half-built lesson, so re-running it has to be cheap.
  return withChapter(({ unitDir, extract }) => {
    const first = extract(stubAgents);

    const logged = [];
    let ran = false;
    const second = extract(
      {
        ...stubAgents,
        judgeTables: () => {
          ran = true;
          return stubAgents.judgeTables();
        },
      },
      (line) => logged.push(line),
    );

    assert.equal(ran, false);
    assert.deepEqual(second, first);
    assert.match(logged.join("\n"), /already finished/);
    assert.equal(basePhaseReentry(unitDir).action, "reuse");
  });
});

test("a dedup that throws leaves a unit the next run does NOT reuse", () => {
  // The bug this guards: the snapshot and a reconcile-time phase corpus were both on disk by the time
  // a deduplicator ran, their presence was the whole completion test, and so a timeout there left a
  // unit that read as finished. It had no gap-filler cards, no dedup and no source order.
  return withChapter(({ unitDir, extract }) => {
    assert.throws(() => extract(throwingDedup), /timed out/);

    assert.ok(existsSync(join(unitDir, SNAPSHOT_FILE)), "the snapshot was taken before the dedup");
    assert.ok(existsSync(join(unitDir, RECONCILED_FILE)));
    assert.equal(
      existsSync(join(unitDir, PHASE_CORPUS_FILE)),
      false,
      "no corpus under the final name",
    );
    assert.equal(existsSync(join(unitDir, RUN_REPORT_FILE)), false, "and no report");

    const reentry = basePhaseReentry(unitDir);
    assert.equal(reentry.action, "clean");
    assert.deepEqual(reentry.leftovers, [SNAPSHOT_FILE, RECONCILED_FILE]);
  });
});

test("the re-run after a failed dedup completes, with the gap filler's cards and the dedup's cuts", () => {
  return withChapter(({ unitDir, extract }) => {
    assert.throws(() => extract(throwingDedup), /timed out/);

    const logged = [];
    const corpus = extract(stubAgents, (line) => logged.push(line));

    // Removed by name, and said so: the leftover snapshot would otherwise stop writeSnapshot.
    assert.match(logged.join("\n"), /did not finish in this unit/);
    assert.match(logged.join("\n"), /removed as-generated\.json, left by the unfinished run/);
    assert.match(logged.join("\n"), /removed candidates\/reconciled\.json/);

    const byId = new Map(corpus.items.map((i) => [i.id, i]));
    assert.ok(byId.has("inu"), "the gap filler's card is in the corpus");
    assert.equal(byId.get("neko-2").excluded, true, "and the deduplicator's cut is applied");
    assert.equal(typeof byId.get("neko").sourceOrder, "number", "and the source order is stamped");
    assert.deepEqual(corpus, JSON.parse(readFileSync(join(unitDir, PHASE_CORPUS_FILE), "utf-8")));
    assert.equal(basePhaseReentry(unitDir).action, "reuse");
  });
});

test("an unfinished phase in a unit that has cards.json is refused, and nothing is removed", () => {
  return withChapter(({ unitDir, extract }) => {
    assert.throws(() => extract(throwingDedup), /timed out/);
    writeFileSync(join(unitDir, "cards.json"), JSON.stringify({ meta: {}, items: [] }));

    let ran = false;
    assert.throws(
      () =>
        extract({
          ...stubAgents,
          judgeTables: () => {
            ran = true;
            return stubAgents.judgeTables();
          },
        }),
      (err) => {
        assert.match(err.message, /did not finish/);
        assert.match(err.message, /has a cards\.json/);
        assert.match(err.message, /Nothing was removed/);
        assert.match(err.message, /git restore .*corpus\.json/);
        return true;
      },
    );
    assert.equal(ran, false, "no agent was called");
    assert.ok(existsSync(join(unitDir, SNAPSHOT_FILE)), "the snapshot is still there");
  });
});

test("a reviewed corpus.json refuses the cleanup too", () => {
  return withChapter(({ unitDir, extract }) => {
    assert.throws(() => extract(throwingDedup), /timed out/);
    writeFileSync(
      join(unitDir, "corpus.json"),
      JSON.stringify({ meta: { reviewed: true }, items: [] }),
    );
    assert.equal(basePhaseReentry(unitDir).action, "refuse");
    assert.throws(() => extract(stubAgents), /has a reviewed corpus\.json/);
  });
});

test("a phase corpus with no report beside it is not a finished phase, and runs again", () => {
  // What a unit that failed BEFORE the corpus was written last can look like: the reconcile-time
  // phase corpus and the snapshot, both present, and no report because the phase never closed one.
  return withTempDir(async (unitDir) => {
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, PHASE_CORPUS_FILE), JSON.stringify({ meta: {}, items: [] }));
    writeFileSync(join(unitDir, SNAPSHOT_FILE), JSON.stringify({ phase: "base" }));

    let ran = false;
    const logged = [];
    extractBaseCorpus({
      unitDir,
      chapterFilePath: join(unitDir, "ch.xhtml"),
      chapterHtml: "",
      targetLanguage: "ja",
      log: (line) => logged.push(line),
      runPhase: () => {
        ran = true;
        assert.equal(existsSync(join(unitDir, SNAPSHOT_FILE)), false, "cleared before the run");
        writeFileSync(join(unitDir, PHASE_CORPUS_FILE), JSON.stringify({ meta: {}, items: [] }));
        return { run: okRun([]), verdict: { ok: true, problems: [] } };
      },
    });
    assert.equal(ran, true);
    assert.match(logged.join("\n"), /removed phase-corpus\.json/);
  });
});

test("a run that finished but does not verify writes no phase corpus, and the next run starts over", () => {
  return withChapter(({ unitDir, extract }) => {
    // The image step claims ok and its artifact is then deleted, which is what verifyRun exists for.
    const broken = {
      ...stubAgents,
      deduplicateAgainstEarlier: (input) => {
        rmSync(join(unitDir, "candidates", "images.json"));
        return stubAgents.deduplicateAgainstEarlier(input);
      },
    };
    assert.throws(() => extract(broken), /did not verify/);
    assert.equal(existsSync(join(unitDir, PHASE_CORPUS_FILE)), false);
    assert.ok(existsSync(join(unitDir, RUN_REPORT_FILE)), "the report was closed");
    assert.equal(basePhaseReentry(unitDir).action, "clean");

    const corpus = extract(stubAgents);
    assert.ok(corpus.items.some((i) => i.id === "inu"));
  });
});

test("a phase that does not verify stops the build, with the artifacts left in place", () => {
  return withTempDir(async (unitDir) => {
    mkdirSync(unitDir, { recursive: true });
    assert.throws(
      () =>
        extractBaseCorpus({
          unitDir,
          chapterFilePath: join(unitDir, "ch.xhtml"),
          chapterHtml: "",
          targetLanguage: "ja",
          runPhase: () => ({
            run: okRun([]),
            verdict: {
              ok: false,
              problems: ["image-specialist: reported ok but its artifact is missing"],
            },
          }),
        }),
      /did not verify.*artifact is missing/s,
    );
  });
});

test("the adversary's gaps are surfaced, because nobody reads a JSON file they were not told about", () => {
  return withTempDir(async (unitDir) => {
    mkdirSync(unitDir, { recursive: true });
    const logged = [];
    extractBaseCorpus({
      unitDir,
      chapterFilePath: join(unitDir, "ch.xhtml"),
      chapterHtml: "",
      targetLanguage: "ja",
      log: (line) => logged.push(line),
      runPhase: () => {
        writeFileSync(join(unitDir, PHASE_CORPUS_FILE), JSON.stringify({ meta: {}, items: [] }));
        return {
          run: okRun([]),
          verdict: { ok: true, problems: [] },
          gaps: { counts: { gaps: 3 } },
        };
      },
    });
    assert.match(logged.join("\n"), /adversary found 3 item\(s\)/);
    assert.match(logged.join("\n"), /coverage\.json/);
  });
});

test("the run's notes are printed, because a reason that is only in the report is not read", () => {
  return withChapter(({ extract }) => {
    const logged = [];
    extract(
      {
        ...stubAgents,
        fillCoverageGaps: () => ({ items: [], declined: [], unfilled: ["いぬ"], skipped: false }),
        deduplicateCorpus: (input) => ({
          ...stubAgents.deduplicateCorpus(input),
          unaccounted: [{ group: 1, reason: "no verdict returned" }],
        }),
      },
      (line) => logged.push(line),
    );
    const text = logged.join("\n");
    assert.match(
      text,
      /\[phase:base\] note: gap-filler: 1 gap\(s\) were neither filled nor declined/,
    );
    assert.match(text, /\[phase:base\] note: semantic-dedup: 1 look-alike group\(s\)/);
  });
});

test("the phase's backward judge is handed every earlier unit, extras included", () => {
  // It never was: Lessons 17 to 20 each ran it against zero prior cards, which is how Lesson 20
  // re-carded ごふん and じゅっぷん from Lesson 3's extras without a flag.
  return withTempDir(async (root) => {
    const unitDir = join(root, "chapter-3");
    mkdirSync(unitDir, { recursive: true });
    // Book positions are spine indices; "earlier" is decided by them, not by the folder number.
    for (const [unit, id, chapterNumber] of [
      ["chapter-1", "bus", 14],
      ["chapter-1-extras", "five-minutes", 14],
      ["chapter-4", "later", 17],
    ]) {
      mkdirSync(join(root, unit), { recursive: true });
      writeFileSync(
        join(root, unit, "cards.json"),
        JSON.stringify({ meta: { chapterNumber }, items: [{ id, target: id, english: id }] }),
      );
    }
    let seen = null;
    extractBaseCorpus({
      unitDir,
      chapterFilePath: join(unitDir, "ch.xhtml"),
      chapterHtml: "",
      targetLanguage: "ja",
      chapterNumber: 16,
      runPhase: (opts) => {
        seen = opts.priorItems;
        writeFileSync(join(unitDir, PHASE_CORPUS_FILE), JSON.stringify({ meta: {}, items: [] }));
        return { run: okRun(), verdict: { ok: true, problems: [] } };
      },
    });
    assert.deepEqual(
      seen.map((i) => `${i.__unit}/${i.id}`),
      ["chapter-1/bus", "chapter-1-extras/five-minutes"],
    );
  });
});
