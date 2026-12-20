import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ROLE_ID,
  COVERAGE_FILE,
  renderCoverageAdversaryPrompt,
  enumerateChapter,
  findGaps,
  buildCoverageArtifact,
} from "../../src/agents/coverageAdversary.js";
import { ROLES, capabilityRank } from "../../src/agents/roles.js";
import { withRunLogDir, readRunLogs } from "../../src/agents/runLog.js";

const ja = { languageCode: "ja" };
function withChapter(fn) {
  const dir = mkdtempSync(join(tmpdir(), "adversary-"));
  const file = join(dir, "15.xhtml");
  writeFileSync(file, "<h2>VOCABULARY</h2>");
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const stub = (payload) => () => JSON.stringify(payload);

test("the prompt carries the chapter and the images, and nothing from the corpus", () => {
  withChapter((file) => {
    const prompt = renderCoverageAdversaryPrompt({
      chapterFilePath: file,
      imagePaths: ["/x/images/p016.jpg"],
      targetLanguage: "ja",
    });
    assert.match(prompt, /p016\.jpg/);
    assert.match(prompt, /not shown\s+\*\*what they produced\*\*|not shown/);
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/);
  });
});

test("renderCoverageAdversaryPrompt has no parameter that could carry the corpus", () => {
  // The independence is a property of the signature, not a habit of its callers: there is nowhere
  // to put the other roles' output even by accident.
  const source = renderCoverageAdversaryPrompt.toString();
  assert.doesNotMatch(source, /corpus|items|candidates/i);
});

test("a chapter with no images says so rather than printing an empty block", () => {
  withChapter((file) => {
    const prompt = renderCoverageAdversaryPrompt({ chapterFilePath: file, targetLanguage: "ja" });
    assert.match(prompt, /references no images/);
  });
});

test("gaps are what the enumeration found and the corpus lacks", () => {
  // The real case: ゼロ and よん are carded in this deck, れい and し are on no card at all.
  const enumerated = [
    { target: "ゼロ", english: "Zero" },
    { target: "れい", english: "Zero (alternate reading)" },
    { target: "し", english: "Four (alternate reading)" },
  ];
  const corpus = [
    { target: "ゼロ", english: "Zero" },
    { target: "いぬ", english: "Dog" },
  ];
  const { gaps, onlyInCorpus, counts } = findGaps(enumerated, corpus, ja);
  assert.deepEqual(
    gaps.map((i) => i.target),
    ["れい", "し"],
  );
  assert.deepEqual(
    onlyInCorpus.map((i) => i.target),
    ["いぬ"],
  );
  assert.deepEqual(counts, { enumerated: 3, corpus: 2, matched: 1, gaps: 2 });
});

test("onlyInCorpus is returned too, because it can mean the adversary read short", () => {
  const { onlyInCorpus } = findGaps([], [{ target: "ねこ", english: "Cat" }], ja);
  assert.equal(onlyInCorpus.length, 1);
});

test("the artifact records the counts, since a gap list with no denominator cannot be judged", () => {
  const gaps = findGaps([{ target: "れい" }], [], ja);
  const artifact = buildCoverageArtifact({ coverage: { sectionsRead: ["VOCABULARY"] }, gaps });
  assert.equal(artifact.role, ROLE_ID);
  assert.equal(artifact.counts.enumerated, 1);
  assert.equal(artifact.gaps.length, 1);
  assert.equal(COVERAGE_FILE, "candidates/coverage.json");
});

test("the enumeration is returned whole, with its own coverage report", () => {
  withChapter((file) => {
    const { items, coverage } = enumerateChapter({
      chapterFilePath: file,
      targetLanguage: "ja",
      runClaude: stub({
        items: [{ target: "れい", english: "Zero", confidence: "probable" }],
        coverage: { sectionsRead: ["VOCABULARY"], imagesOpened: [] },
      }),
    });
    assert.equal(items[0].confidence, "probable");
    assert.deepEqual(coverage.sectionsRead, ["VOCABULARY"]);
  });
});

test("the adversary outranks every role it checks", () => {
  const role = ROLES[ROLE_ID];
  for (const target of role.checks) {
    assert.ok(
      capabilityRank(role) > capabilityRank(ROLES[target]),
      `${ROLE_ID} must outrank ${target}`,
    );
  }
  // All three producers, chapterReader included. It dropped off the list for one commit, when the
  // checkers moved to Sonnet and the two became peers at sonnet-5/high; lowering the chapter reader
  // to `medium` on cost grounds made this role its superior again. The list tracks the pins.
  assert.deepEqual(role.checks, ["tableSpecialist", "chapterReader", "imageSpecialist"]);
});

test("a missing chapter file is a hard error, not an empty enumeration", () => {
  assert.throws(
    () => enumerateChapter({ chapterFilePath: "/nope.xhtml", targetLanguage: "ja" }),
    /needs a chapter file that exists/,
  );
});

// --- an empty answer is not an answer -----------------------------------------------------------

/** A runner that returns each reply in turn and counts the calls. */
function replies(...payloads) {
  const calls = { count: 0 };
  const runClaude = () => JSON.stringify(payloads[Math.min(calls.count++, payloads.length - 1)]);
  return { runClaude, calls };
}
const good = { items: [{ target: "れい", english: "Zero" }], coverage: null };

test("a reply with no items list is asked for once more, and the second reply is used", () => {
  // It used to be read as an empty enumeration: zero gaps, the filler skipped, every step ok.
  withChapter((file) => {
    const { runClaude, calls } = replies({ coverage: { sectionsRead: [] } }, good);
    const { items } = enumerateChapter({ chapterFilePath: file, targetLanguage: "ja", runClaude });
    assert.equal(calls.count, 2);
    assert.deepEqual(items, good.items);
  });
});

test("two replies with no items list stop the phase, with both kept in the agent logs", () => {
  withChapter((file) => {
    const unitDir = mkdtempSync(join(tmpdir(), "adversary-logs-"));
    try {
      const { runClaude, calls } = replies({ note: "ready when you are" });
      assert.throws(
        () =>
          withRunLogDir(join(unitDir, "agent-logs"), () =>
            enumerateChapter({ chapterFilePath: file, targetLanguage: "ja", runClaude }),
          ),
        /did not return an enumeration, twice.*no `items` list.*agent-logs/s,
      );
      assert.equal(calls.count, 2, "one re-ask, not a loop");
      const logged = readRunLogs(unitDir);
      assert.equal(logged.length, 2);
      assert.ok(logged.every((entry) => entry.response.includes("ready when you are")));
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });
});

test("an empty enumeration against a corpus that holds cards is asked for again, then refused", () => {
  withChapter((file) => {
    const empty = { items: [], coverage: null };

    const retried = replies(empty, good);
    const { items } = enumerateChapter({
      chapterFilePath: file,
      targetLanguage: "ja",
      corpusSize: 42,
      runClaude: retried.runClaude,
    });
    assert.equal(retried.calls.count, 2);
    assert.deepEqual(items, good.items);

    const twice = replies(empty);
    assert.throws(
      () =>
        enumerateChapter({
          chapterFilePath: file,
          targetLanguage: "ja",
          corpusSize: 42,
          runClaude: twice.runClaude,
        }),
      /enumerated nothing in a chapter the corpus holds 42 card\(s\) from/,
    );
    assert.equal(twice.calls.count, 2);
  });
});

test("an empty enumeration of a chapter the corpus is also empty for is a real answer", () => {
  withChapter((file) => {
    const { runClaude, calls } = replies({ items: [], coverage: null });
    const { items } = enumerateChapter({
      chapterFilePath: file,
      targetLanguage: "ja",
      corpusSize: 0,
      runClaude,
    });
    assert.deepEqual(items, []);
    assert.equal(calls.count, 1, "nothing to re-ask about");
  });
});

test("zero GAPS from a real enumeration is the answer to hope for, not a malformed one", () => {
  withChapter((file) => {
    const { runClaude, calls } = replies(good);
    const { items } = enumerateChapter({
      chapterFilePath: file,
      targetLanguage: "ja",
      corpusSize: 1,
      runClaude,
    });
    assert.equal(calls.count, 1);
    assert.equal(findGaps(items, [{ target: "れい", english: "Zero" }], ja).counts.gaps, 0);
  });
});

test("the corpus size reaches the check and never the prompt", () => {
  withChapter((file) => {
    let prompt = null;
    enumerateChapter({
      chapterFilePath: file,
      targetLanguage: "ja",
      corpusSize: 4217,
      runClaude: (text) => {
        prompt = text;
        return JSON.stringify(good);
      },
    });
    assert.doesNotMatch(prompt, /4217/);
  });
});
