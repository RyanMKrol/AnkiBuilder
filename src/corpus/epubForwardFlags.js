import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";
import { listChapters, extractChapterToFile, describeChapter } from "./epubArchive.js";
import {
  hashEpubFile,
  chapterCachePath,
  resolveLabelDecoding,
  loadTaughtIndex,
} from "./epubLibrary.js";
import { getTaughtIndex as defaultGetTaughtIndex } from "./epubTaughtIndex.js";
import { runForwardFlagsClaude as defaultRunClaude } from "./epubLlmRunClaude.js";
import { extractJsonObjectText } from "../util/promptTemplate.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

// Lives in docs/ (not src/) for the same reason as the extraction prompt —
// a plain, human-editable Markdown file meant to be tuned by hand.
const DEFAULT_TEMPLATE_PATH = resolve(
  join(MODULE_DIR, "..", "..", "docs", "epub-forward-flag-prompt.md"),
);
// The index-based variant: judges from the once-per-book taught-content index
// instead of having the model re-read every later chapter on every assemble.
const INDEX_TEMPLATE_PATH = resolve(
  join(MODULE_DIR, "..", "..", "docs", "epub-forward-flag-index-prompt.md"),
);

const NO_EARLIER_BOOKS = "This book is the learner's first. Nothing was taught before it.";

/**
 * What the volumes before this one taught (src/cards/series.js), so their grammar and words are not
 * reported as premature. Each volume's own taught index when it has one, else its title alone.
 */
function describeEarlierBooks(earlierVolumes, { libraryHomeDir } = {}) {
  if (!earlierVolumes?.length) return NO_EARLIER_BOOKS;
  return [
    "The learner finished the book(s) below before starting this one. Everything they teach is " +
      "already learned: never flag an item for relying on it.",
    ...earlierVolumes.map(({ title, epubHash }) => {
      const index = epubHash ? loadTaughtIndex(epubHash, { libraryHomeDir }) : null;
      const teaches = (index?.chapters ?? []).filter((entry) => entry.teaches?.length);
      if (teaches.length === 0) return `### ${title}\n\n(no index of what it teaches is available)`;
      return `### ${title}\n\n\`\`\`json\n${JSON.stringify(teaches, null, 2)}\n\`\`\``;
    }),
  ].join("\n\n");
}

const NO_BOOK_CONVENTIONS = "(no book-wide conventions available for this source)";

function substitute(template, values) {
  let rendered = template;
  for (const [key, value] of Object.entries(values)) {
    rendered = rendered.split(`{{${key}}}`).join(value);
  }
  return rendered;
}

export function renderForwardFlagPrompt({
  targetLanguage,
  chapterNumber,
  candidateItems,
  laterChapterFilePaths,
  bookConventions = null,
  earlierBooks = NO_EARLIER_BOOKS,
  templatePath = DEFAULT_TEMPLATE_PATH,
} = {}) {
  const template = readFileSync(templatePath, "utf-8");
  const candidateData = candidateItems.map(({ id, english, target }) => ({ id, english, target }));

  const rendered = substitute(template, {
    TARGET_LANGUAGE: targetLanguage,
    CHAPTER_NUMBER: String(chapterNumber),
    ITEM_COUNT: String(candidateItems.length),
    CANDIDATE_ITEMS_JSON: JSON.stringify(candidateData, null, 2),
    LATER_CHAPTER_FILE_PATHS: laterChapterFilePaths.map((path) => `- ${path}`).join("\n"),
    BOOK_CONVENTIONS: bookConventions || NO_BOOK_CONVENTIONS,
    EARLIER_BOOKS: earlierBooks,
  });

  const unresolved = rendered.match(/\{\{[A-Z_]+\}\}/);
  if (unresolved) {
    throw new Error(`Prompt template has an unresolved placeholder: ${unresolved[0]}`);
  }

  return rendered;
}

export function renderForwardFlagIndexPrompt({
  targetLanguage,
  chapterNumber,
  candidateItems,
  laterChaptersIndex,
  bookConventions = null,
  earlierBooks = NO_EARLIER_BOOKS,
  templatePath = INDEX_TEMPLATE_PATH,
} = {}) {
  const template = readFileSync(templatePath, "utf-8");
  const candidateData = candidateItems.map(({ id, english, target }) => ({ id, english, target }));

  const rendered = substitute(template, {
    TARGET_LANGUAGE: targetLanguage,
    CHAPTER_NUMBER: String(chapterNumber),
    ITEM_COUNT: String(candidateItems.length),
    CANDIDATE_ITEMS_JSON: JSON.stringify(candidateData, null, 2),
    LATER_CHAPTERS_INDEX_JSON: JSON.stringify(laterChaptersIndex, null, 2),
    BOOK_CONVENTIONS: bookConventions || NO_BOOK_CONVENTIONS,
    EARLIER_BOOKS: earlierBooks,
  });

  const unresolved = rendered.match(/\{\{[A-Z_]+\}\}/);
  if (unresolved) {
    throw new Error(`Prompt template has an unresolved placeholder: ${unresolved[0]}`);
  }

  return rendered;
}

/**
 * The `{ flag: [...] }` entries out of a model response. Exported for the forward-flag eval fixture
 * (src/evals/fixtures.js), which runs this pass at the prompt/parse seam: the enclosing
 * `flagForwardConcerns` needs the .epub itself for chapter listing and labels, and the .epub is not
 * tracked, while what an eval actually judges is which ids come back flagged.
 */
export function parseForwardFlagResponse(raw) {
  const parsed = JSON.parse(extractJsonObjectText(raw));

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.flag)) {
    throw new Error('model response must be a JSON object with a "flag" array');
  }

  for (const entry of parsed.flag) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.id !== "string" ||
      typeof entry.reason !== "string" ||
      (entry.laterChapter !== undefined && typeof entry.laterChapter !== "number")
    ) {
      throw new Error(
        'each "flag" entry must have a string id and reason, and an optional number laterChapter',
      );
    }
  }

  return parsed.flag;
}

function noteWithFlag(existingReviewNote, reason, laterChapterLabel) {
  const concern =
    laterChapterLabel !== undefined
      ? `Possibly premature — explicitly taught later in ${laterChapterLabel} (${reason})`
      : `Possibly premature — ${reason}`;
  return existingReviewNote ? `${existingReviewNote} | ${concern}` : concern;
}

/**
 * Forward-looking, LLM-driven, non-destructive review. Asks a Sonnet-medium
 * model to flag which candidate items look premature for this point in the
 * book — either because a later chapter explicitly re-teaches them, or
 * because they rely on grammar/vocabulary not yet introduced. The model
 * judges from the once-per-book taught-content index (epubTaughtIndex.js,
 * built lazily and cached under the EPUB hash); when that index can't be
 * built it falls back to the original behavior of materializing every later
 * chapter (shared cache — see epubLibrary.js's chapterCachePath) and having
 * the model read them directly.
 * Flagged items are never removed: they come back with `uncertain: true` and
 * a "Possibly premature — ..." note appended, so the human reviewer sees and
 * decides, rather than the item silently vanishing before review.
 *
 * Returns `{ items, flagged }`: `items` is `candidateItems` in the same
 * order and count, annotated where flagged; `flagged` is the subset actually
 * flagged, each paired with its original (pre-annotation) item, for logging.
 *
 * No-ops (returns candidateItems unchanged, `flagged: []`) when there's
 * nothing to check — either candidateItems is empty, or chapterNumber is
 * already the last chapter in the book — without ever invoking runClaude.
 * Fails open on any parse/shape/thrown error: logs a warning naming the
 * actual failure and returns candidateItems unannotated, never blocking
 * assemble.
 */
export function flagForwardConcerns({
  candidateItems,
  epubPath,
  chapterNumber,
  targetLanguage,
  bookConventions = null,
  // The volumes a series puts before this book: `[{ title, epubHash }]`.
  earlierVolumes = [],
  log = () => {},
  // Deliberately undefined-by-default rather than defaulted here: the taught index is a DIFFERENT
  // pass with its own pinning (see epubLlmRunClaude.js), and defaulting here would have forwarded
  // this pass's runner into it. An injected stub is still forwarded, which is what tests rely on.
  runClaude,
  getTaughtIndex = defaultGetTaughtIndex,
  libraryHomeDir,
} = {}) {
  const runFlagClaude = runClaude ?? defaultRunClaude;
  if (candidateItems.length === 0) {
    return { items: candidateItems, flagged: [], skipped: "no candidate items" };
  }

  const { chapters } = listChapters(epubPath);
  const laterChapters = chapters.filter((chapter) => chapter.number > chapterNumber);

  if (laterChapters.length === 0) {
    log(`chapter ${chapterNumber} is the last chapter — forward flag pass skipped`);
    return { items: candidateItems, flagged: [], skipped: "no later chapters to check against" };
  }

  const lastChapterNumber = chapters[chapters.length - 1].number;

  // Preferred path: consult the book's cached taught-content index instead of materializing and
  // re-reading every later chapter on every assemble. It is only ever READ here — building it is a
  // whole-book paid pass and belongs to `anki-builder epub taught-index`, not to whichever lesson
  // happened to be the first one built. When it is absent, fall back to the whole-chapters read
  // below and say so, rather than silently downgrading to "no flags".
  const taughtIndex = getTaughtIndex({
    epubPath,
    targetLanguage,
    runClaude,
    libraryHomeDir,
    log,
  });

  const earlierBooks = describeEarlierBooks(earlierVolumes, { libraryHomeDir });
  let prompt;
  if (taughtIndex) {
    const laterChaptersIndex = taughtIndex.chapters.filter(
      (entry) => entry.chapter > chapterNumber,
    );
    log(
      `forward flag pass: checking ${candidateItems.length} item(s) against the taught index ` +
        `of chapters ${chapterNumber + 1}-${lastChapterNumber}`,
    );
    prompt = renderForwardFlagIndexPrompt({
      targetLanguage,
      chapterNumber,
      candidateItems,
      laterChaptersIndex,
      bookConventions,
      earlierBooks,
    });
  } else {
    const epubHash = hashEpubFile(epubPath);
    const laterChapterFilePaths = laterChapters.map((chapter) => {
      const dest = chapterCachePath(epubHash, chapter.number, { libraryHomeDir });
      return extractChapterToFile(epubPath, chapter.number, dest);
    });

    log(
      `forward flag pass: checking ${candidateItems.length} item(s) against chapters ` +
        `${chapterNumber + 1}-${lastChapterNumber} by reading those chapters directly — this book ` +
        `has no taught index. Building one costs a single whole-book pass and makes every later ` +
        `lesson of this book cheaper: anki-builder epub taught-index ${hashEpubFile(epubPath)}`,
    );

    prompt = renderForwardFlagPrompt({
      targetLanguage,
      chapterNumber,
      candidateItems,
      laterChapterFilePaths,
      bookConventions,
      earlierBooks,
    });
  }

  let flagEntries;
  try {
    flagEntries = parseForwardFlagResponse(runFlagClaude(prompt));
  } catch (error) {
    log(`forward flag pass: failed (${error.message}) — leaving all items unflagged by this pass`);
    // `failed` is what the caller records on the unit's pass ledger. Without it a failure here is
    // indistinguishable from "nothing looked premature" — which is exactly the shape of silent
    // degradation the ledger exists to end. See src/cards/passLedger.js.
    return { items: candidateItems, flagged: [], failed: true, reason: error.message };
  }

  const flagById = new Map(flagEntries.map((entry) => [entry.id, entry]));
  const flagged = [];
  const items = candidateItems.map((item) => {
    const entry = flagById.get(item.id);
    if (!entry) {
      return item;
    }
    // The model reports laterChapter as the raw spine number matching the file list it
    // was given — translated here to the book's own chapter label (e.g. "Lesson 6: Going
    // Places (1)") rather than trusting the model to transcribe the book's title text
    // itself, since that's cheap and deterministic to resolve from the chapter it's
    // naming anyway.
    const laterChapterLabel =
      entry.laterChapter !== undefined
        ? describeChapter(epubPath, entry.laterChapter, {
            labelDecoding: resolveLabelDecoding(epubPath, { libraryHomeDir }),
          })
        : undefined;
    flagged.push({
      item,
      reason: entry.reason,
      laterChapter: entry.laterChapter,
      laterChapterLabel,
    });
    return {
      ...item,
      uncertain: true,
      reviewNote: noteWithFlag(item.reviewNote, entry.reason, laterChapterLabel),
    };
  });

  // `usedTaughtIndex` tells the caller WHICH source this judgement came from, so a lesson built
  // against the compact index and one built by re-reading later chapters are distinguishable after
  // the fact rather than both reading as "the forward pass ran".
  return { items, flagged, usedTaughtIndex: Boolean(taughtIndex) };
}
