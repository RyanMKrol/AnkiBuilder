# Pipeline internals

This is the detailed technical reference for how each stage of the AnkiBuilder pipeline works
internally — file formats, caching, dedup logic, prompt wiring. If you just want to use the tool,
see the [README](../README.md) and the `build-anki-deck` skill instead; come here when you need to
understand or modify the implementation.

**This file describes how the code is wired, and carries no procedure.** Anything that tells an
operator what to do, in what order, or when to stop and wait for a human belongs in
`.claude/skills/build-anki-deck/SKILL.md`, which is normative for that; if a procedure has ended up
here, move it rather than maintaining it twice. This file's job is to stay true to the code.

## Pipeline stages

`assemble` → `prepare` → `audio` → `deck`, each stage reading/writing JSON in a run
directory (`--run <dir>`) — or, for an `--epub`-sourced run, an auto-resolved chapter directory
under a book-organized `output/` tree (`--output-root <dir>`; see [Output layout](#output-layout)).
`prepare` is itself five passes (`translate` → fill-in-the-blank → semantic de-dup → cross-lesson
notes → number readings, the last running only when a card still has a digit in its reading or
romaji) run under a single claim, and `assemble` chains into it automatically.

**Review happens in the dashboard** (`serve`), not as a CLI stage — see
[Deck dashboard](#deck-dashboard-serve). There are exactly **two review gates**, and they are the only
states a lesson rests in: the **Corpus** review (English + target + pronunciation, on `cards.json`,
signed off with "Mark reviewed") and the **Audio** review (signed off with "Mark done"). The one gate
the CLI enforces is `audio`, which refuses to run until `cards.meta.reviewed` is set.

A run dir with `corpus.json` but no `cards.json` is **not** a stage — it is `INCOMPLETE`, a build that
stopped partway through `prepare`. Every one of those passes changes what a reviewer would be signing
off, so a lesson stopped among them has nothing reviewable in it. The dashboard lists it under "Not
finished" rather than "In review", and re-running `assemble` (or `prepare` directly) completes it.

### `assemble`

**`--lang` is a language code.** It must be a two-letter ISO 639-1 code (`ja`, `es`; case is
ignored and the lowercase code is what gets stored). A language name such as `Japanese` is refused
before anything is read or written, because every language table is keyed by code and a name built
a unit none of them applied to. For an `--epub` or `--book` build under `--output-root`, the
language is then settled against the collection's `book.json` before that file is rewritten
(`settleBookLanguage`, `src/cli/commands/assemble.js`): a `--lang` that disagrees with the declared
language is refused, an omitted `--lang` takes the declared one, and an omitted `--lang` on a book
that declares none is refused. `materializeBookInOutput` never writes null over a language the
marker already has. The other sources still require `--lang`.

The scripts that work on an existing collection (`build-base`, `build-extras`, `build-audio`,
`final-review`, `learning-pass`, `shadow-run`) do not need the flag at all. They read the language
from the collection's `book.json` or `course.json`, or from the unit for a template
(`settleScriptLanguage`, `src/cli/scriptLanguage.js`). A `--lang` that is given must be a code and
must agree with that.

Four sources:

- `--template <name> --lang <language>`: bundled word lists (language-agnostic; `--lang` picks the
  target language at build time). Pass `--run <dir>` for an ad hoc build, or `--output-root <dir>`
  to file the deck under the organized `output/templates/<name>/<language>/` tree
  (`resolveTemplateRunDir`) — see [Output layout](#output-layout).
- `--chapter <path> --lang <language>`: one already-extracted EPUB chapter `.xhtml` file, read
  directly by a model (no book-level context, no dedup/registry tracking) — a manual/ad hoc mode.
- `--words <path> --course <name> --lesson-number <N> --lang <language>`: a plain text file, one
  English phrase per line, dictated from a real-life lesson rather than extracted from a book —
  for example, vocabulary you learned in an in-person class. Unlike `--chapter`/`--epub`, there's
  no bilingual source text to extract a translation from, so every item's `target` stays `null`
  (`assembleCorpusFromLessonWords`, `src/corpus/lessonCorpus.js`) — it flows into `translate` the
  same way a template's items do. The only judgment call this source makes itself is category
  assignment, via a single Sonnet-medium pass (same "fail open, never block" idiom as the rest of
  this project — a response that fails to parse defaults to category `"Other"` rather than blocking
  assembly; the corpus review gate is where a wrong category actually gets fixed). Optional
  `--lesson-label <text>` overrides the sub-deck's display name, defaulting to `"Lesson <N>"`.
  Like `--epub`, pass `--output-root <dir>` instead of `--run <dir>`; `assemble` resolves (or
  creates) the named course's folder (`resolveCourseSlug`, keyed by course name rather than a
  content hash, since there's no source file to hash) and then that lesson's `lesson-<seq>/`
  folder within it (`resolveLessonRunDir`) — see [Output layout](#output-layout).
- `--epub <path> --chapter-number <N> --lang <language>`: reads chapter `N` directly out of a
  real `.epub` archive in spine (reading) order (`src/corpus/epubArchive.js` — a dependency-free
  zip reader + `META-INF/container.xml`/OPF spine parser), registers the book into the local
  library, and automatically runs two passes before writing `corpus.json` — both non-destructive:
  a backward pass (`dedupBackward`, `src/corpus/epubDedup.js`) flags anything that exact-matches
  (case-insensitive `english`, or exact `target`) an item already introduced in an earlier
  (reviewed) chapter of the same book, deterministically and with zero API cost (both sides of the
  target comparison are display-normalized first, so editorial spaces / a trailing `。` never defeat
  the match); a forward pass
  (`flagForwardConcerns`, `src/corpus/epubForwardFlags.js`) asks a Sonnet-medium model to flag
  anything that looks premature, either because a later chapter explicitly re-teaches it or
  because it relies on grammar/vocabulary the book hasn't introduced yet. The forward pass judges
  from a once-per-book **taught-content index** (`src/corpus/epubTaughtIndex.js`): one whole-book
  model pass, cached as `taught-index.json` under the book's hash dir, recording what each chapter
  introduces. The per-lesson forward call then hands the model that compact index instead of
  re-materializing every later chapter (which repeated a near-whole-book read on each assemble).
  A build only ever READS that index — building it is `anki-builder epub taught-index <hash>`, a
  deliberate one-off, because a pass over every chapter of the book firing unannounced in the
  middle of one lesson is the worst thing a dwindling usage window can be spent on. Index coverage
  is verified mechanically (every spine chapter must appear, or the build is rejected); a book with
  no index falls back to the original read-the-later-chapters behavior and says so, naming the
  command that would make every later lesson cheaper. Either way the outcome lands on the unit's
  pass ledger (`meta.passes.taughtIndex`, `ok` when the index was used, `skipped` when it wasn't),
  so which source a lesson was judged against is a fact on the unit rather than a log line. Neither pass ever drops
  an item — each flagged item comes back with `uncertain: true` and a note appended (`"Possibly
already taught — ..."` for a backward match, `"Possibly premature — ..."` for a forward one), so
  the corpus review gate is where the human actually decides, rather than the item silently
  vanishing before anyone sees it. Every flagged item is logged individually, naming the item and
  the reason — never just a count. The _first_ `assemble --epub` call for a never-before-seen book
  also triggers a one-time, whole-book conventions pass (`src/corpus/epubBookConventions.js`) — a
  Sonnet-medium agent reads every chapter and characterizes this specific book's own structural
  conventions (placeholder notation, what content markup vs. exercise markup looks like, and which
  chapters embed real teaching content inside images rather than extractable text — see
  `## Image-Embedded Content` in
  [`epub-book-conventions-prompt.md`](./epub-book-conventions-prompt.md)), caching the result at
  `.anki-builder/epubs/<hash>/conventions.md`. Every subsequent chapter for that book (this run or
  a future one) reuses the cache and feeds it into the extraction prompt as grounding context,
  instead of each chapter re-inferring the book's conventions from just its own content. Manual
  `--chapter` mode has no book identity to cache this under, so it doesn't get this context.

  **Precedence, and how the cache is kept honest.** The conventions doc is authoritative about
  MARKUP and about where things are. It is never authoritative about what to extract: on any
  conflict the extraction prompt's own rules win, and the conventions block is rendered at the END
  of the extraction prompt, after those rules, saying so. This is not theoretical. The cached doc
  for the one book built so far (14 Jul) names a chapter's paradigm image as exercise material to
  skip, while the extraction prompt (9 Aug) uses that exact shape as its worked example of
  "reference material, extract in full"; the chapter shipped none of those eight forms. A cached
  artifact silently outranking a prompt edited a month later is the failure, so both cached
  artifacts (conventions.md, taught-index.json) now carry a sibling `<artifact>.meta.json` with the
  prompt path, a sha256 of the prompt TEMPLATE, the model and effort that ran it, the chapter count,
  and a timestamp (`src/corpus/artifactMeta.js`). When the template's hash no longer matches, the
  next `assemble` prints a WARNING naming the drift. It never regenerates: that is a paid whole-book
  pass and a judgement call, so it stays a human decision. An artifact cached before this existed has
  no meta sibling and warns about that instead of staying silent.

**Pedagogical sort (every source).** As the final step before writing `corpus.json` — for _every_
source, not just EPUB — `assemble` re-orders the items for learning flow via `sortItemsPedagogically`
(`src/corpus/pedagogicalSort.js`): a Sonnet-medium `claude -p` pass that returns the items
re-sequenced so a learner meets vocabulary **before** the sentences built from it (atoms → molecules),
keeping topical groups together. Textbooks routinely print a Key Sentence before the words inside it
(これは さんぜんえんです。 before さんぜん / えん); this undoes that. It is purely a re-ordering — the model
returns only a permutation of the item ids, and `reorderByIds` defensively appends any id the model
omitted, ignores ids it invents, and de-dupes, so a malformed answer can never add, drop, or rewrite a
card (worst case it degrades toward the extracted order). On by default; `--no-sort` opts out; and it
fails open — any parse/shape error leaves the extracted order untouched and logs why. The re-ordered
corpus is what the review gate then shows, so the human is always the final check on the sequence.

**Space-free scripts — normalize the display text (`src/model/scriptSpacing.js`, `normalizeDisplayText`).**
For a language written without spaces between words (Japanese today), a card's stored `target`/`ttsText`
is normalized so the deck renders natural script: **(1)** editorial spaces are stripped (the JBP kana
textbook uses 分かち書き word-separation as a beginner aid, which isn't part of real written Japanese),
and **(2)** a trailing sentence-final `。` is stripped — **a card never ends in a period by default**. A
mid-string `。` (two sentences) is kept. `assemble` applies it to `corpus.json` and `translate` to the
resulting `cards.json`. This is independent of the romaji (which keeps its own spacing/punctuation) and
the audio-side space strip (`src/audio/ttsText.js`). Languages whose spaces/terminal punctuation are
meaningful (Spanish, French, …) are untouched.

The stripped display text is dot-less, but the `。` lives on in the **audio**, via the TTS end
marker (`src/audio/ttsMarker.js`): for a marker-using language (Japanese) the text sent to
ElevenLabs gets `。ででで` appended, so the voice reads the card with sentence-final prosody — the
`。` anchors a sentence boundary, which measurably steadies short/bare clips — and the throwaway
ででで syllables absorb ElevenLabs' end-of-clip artifacts. The automatic trim then finds and cuts
the marker back off the clip (with a "Marker audible" review badge on the rare card where it
cannot). The displayed face and `target` stay dot-less throughout; there is no separate with-dot /
without-dot take to choose between.

The `--epub` source has two ways to choose _what_ to assemble.
`--epub <path> --lesson <selector> --lang <language>` (or `--book <slug> --lesson ...`) is the
preferred one, because a `--chapter-number` is a raw spine index (the Nth
internal content file) and a spine file is **not guaranteed** to correspond to a lesson — a lesson
can span several files, and dividers/quizzes/front matter are their own files. `--lesson` selects one
of the book's **own** lessons from its navigation document via `resolveLesson`/`listLessons`
(`src/corpus/epubLessons.js`, built on `listExternalChapters`): a purely-numeric selector is the
nav-list ordinal (`--list-lessons` prints these), anything else is a unique case-insensitive label
substring. The selector resolves to a spine-position **range**; `extractChapterRangeToFile`
(`src/corpus/epubArchive.js`) concatenates that whole range into one cache file (a distinct
`<first>-<last>.xhtml` path, so it never clobbers the per-spine-file caches the conventions/forward
passes use) before the single-file extractor runs, so a multi-file lesson isn't under-covered.
Internally `--lesson` desugars to `--chapter-number <first spine file>` (so run-dir allocation, the
backward dedup, and the saved corpus all key on it exactly as before) plus a stashed range;
`corpus.meta.lastChapterNumber` records the last spine file only when a lesson spans more than one,
and the forward pass checks chapters _after_ that last file so the lesson's own later files aren't
mistaken for "taught later". `--list-lessons` prints the book's lessons (number, type, spine range,
label) and exits. A book with no usable nav document has no selectable lessons — `--list-lessons`
says so and the raw `--chapter-number` path remains the fallback.

### The shape report

`--list-lessons` also prints a **shape report** (`src/corpus/epubShapeReport.js`), and the same
report is available standalone as `node scripts/epub-probe.mjs <book.epub>` (add `--json` for the
raw structure, and the probe prints the per-entry and per-file detail the CLI summary omits). Both
are read-only: they open the archive, count, and print. Nothing is registered, extracted or spent.

The report exists because an EPUB that the parser handles badly looks exactly like one it handles
well: nothing throws, and every degradation is a silent fallback. It reports the nav source (`nav`
vs `ncx` vs none), the spine size, and per nav entry: its spine range, how many files in that range
the nav actually **named** (the rest are swallowed into the entry above them), the
`classifyLesson` type as an annotation, and the Anki deck path `unitDeckSegments` turns its label
into. Then the things that have no other reporting at all — nav entries that resolve to no spine
file, entries collapsed onto an earlier entry's file, spine files falling before the first nav entry
(reachable only by `--chapter-number`, never by `--lesson`), labels that collide with each other or
with a `describeChapter` `<title>` fallback, image filenames from different archive directories that
resolve to one path in the shared `chapters/` cache, per-file text length against image count,
chapters that are not UTF-8 (this reader decodes and caches every chapter as UTF-8, so their text
would reach the model mangled), and a size warning for a book materially larger than the one book
this pipeline is proven on.

Warnings are advisory, never a gate — every one of them describes a book that still builds, just
not the way its own table of contents suggests. Run the probe before spending a pass on a new book.

### Books of page images: eligibility and the remaster

The shape report's warnings are advisory, which is right for a book with a few thin chapters and
wrong for a book with no text at all. A PDF run through Calibre's "PDF Reflow" becomes an EPUB of
page pictures with a one-entry table of contents: it parses, warns twice, and would build every page
as one lesson. `src/corpus/epubEligibility.js` reads the same shape report and gives one verdict:
`native` (build it), `remaster` (under 20 characters of text per image across at least 10 images),
`glyphs` (a text book whose words are printed as pictures, below) or `blocked` (with the reason). Run it with `node scripts/remaster-epub.mjs check <book.epub>`.

**A PDF is also a source.** The pipeline reads EPUBs, so a PDF is never `native`: its pages are
rendered to images by a compiled PDFKit helper (`src/remaster/pdf-render.swift`, about 17 seconds
for 393 pages) and it joins the conversion exactly where a page-image EPUB does, at a numbered list
of page pictures. `src/remaster/sourceBook.js` is the only place that knows which kind of file the
conversion started from. The renderer also reports how much selectable text the PDF carries, which
is zero for a scan; nothing branches on it yet.

A `remaster` book is converted once into an ordinary EPUB by `scripts/remaster-epub.mjs`, and the
converted file then goes through onboarding and the stages below with no special handling. The steps
are separate subcommands so each paid one can be checked before the next:

- `ocr`: Apple Vision reads every page (free, local, macOS only; `src/remaster/vision-ocr.swift`
  is compiled once into the library's `remaster/bin/`).
- `outline`: one text-only model call over the OCR's margins and contents pages writes
  `outline.json`, the lesson page ranges that replace the missing table of contents.
  `parseOutline` refuses gaps, overlaps and repeated labels. Read it before going further, because
  every deck name comes from it. The model names each entry with the book's own name and says
  whether it is a study unit (`kind: "lesson"`); code then numbers the study units in page order as
  `Chapter NN: <the book's own name>` (`numberChapters`), and only those chapters go into the
  converted book. Every command takes `--chapter <n>` as well as `--entry <outline number>`. The
  rule and why are in `DECISIONS.md` ("Converted books number their study units as chapters").
- `select --purpose <p>`, then `decide`: which study units are worth converting, for a purpose:
  `speaking-listening` (the default, what the speaking deck pipeline builds), `reading-writing`, or
  `everything` (every study unit, for a reading deck) (`src/remaster/purpose.js`). The speaking entry
  points (`assemble --epub`, `build-base.mjs`, `build-extras.mjs`) read a converted book's purpose from
  its OPF `dc:source` and refuse anything but `speaking-listening` (`src/remaster/speakingSource.js`). The purpose swaps the agent's criteria, gets its own
  `selection-<purpose>.json`, and names the converted book; each purpose's book is its own
  collection (`DECISIONS.md`, "A conversion has a purpose…"). One Opus call
  (`docs/remaster-select-prompt.md`, pin `SELECT`) reads each unit's opening pages and recommends
  include, exclude or ask, with a category, a reason and the units it repeats; it is told how the
  backward dedup will treat a unit that re-presents earlier material, so it can warn about it.
  `selection.json` keeps the recommendation beside the owner's decision, which `decide` records
  (`--accept-recommendations`, then `--include` / `--exclude <entry>` to override or to settle an
  `ask`). Chapters are numbered from the included units only, and `transcribe`, `settle` and
  `build` refuse to run while any unit is undecided (`src/remaster/selection.js`). The decision
  belongs here rather than in the deck pipeline because it is about the whole book, and the
  pipeline only ever sees one chapter.
- `transcribe --entry <n>`: one Claude vision call per page (`docs/remaster-page-prompt.md`,
  pinned in `REMASTER_PASS_PINS`), writing XHTML with `<ruby>` for furigana and
  `class="vocabulary"` on vocabulary tables. The model is never shown the OCR, so the two
  readings stay independent. A saved reply is re-read before a page is paid for again. A reply
  that cannot be used (a refusal, a summary, broken markup) is asked again with the same prompt, up
  to 3 attempts (`src/remaster/transcribeRetry.js`), and each rejected reply is kept as
  `page-NNN.attempt-N.txt`. A usage-limit refusal is not retried: it stops the run, and the async
  runner's breaker keeps the remaining pages from spawning.
- `crosscheck`: counts kana, kanji and English words in each transcript against the OCR, ignoring
  order, and flags a page that dropped or invented text. It also looks for each OCR line in the
  transcript and reports gaps in numbered items (`src/remaster/ocrCrossCheck.js`, which records
  how the thresholds were measured).
- `transcribe --reading b`, then `settle --entry <n>`: a second, independent transcription into
  `transcripts-b/`, compared with the first in order (`src/remaster/compareReadings.js`; markup,
  case, punctuation, ruby grouping and moved text are ignored). Pages that agree keep reading B.
  Pages that disagree go to the `SETTLE` pin (Opus, above the Sonnet transcriber it checks) with the
  image and both readings, and its answer is rejected if it adds content neither reading has or
  drops content both agreed on (`src/remaster/settle.js`). The result is `settled/`, which the
  build prefers over a single reading.
- `build --out <file>`: one XHTML file per outline entry plus a nav document. The output is
  deterministic, so the same transcripts give the same bytes and the same library hash. A lesson
  with a missing page stops the build, whether or not it was named with `--entry`;
  `--allow-missing` puts a visible placeholder in instead, with the whole page image so the image
  passes can still read it. Every figure the transcript boxed (`data-box`, fractions of the page)
  is cut out of the page image with `sips` and placed in its `<figure>` as a real `<img>`
  (`src/remaster/figureCrops.js`), so the pipeline's image passes work on a converted book as they
  do on any other.
- `audit`: every page the cross-check flagged, judged against its image by the `AUDIT` pin (Opus,
  above the Sonnet transcriber it checks). One call per flagged page, about the flagged spans only;
  a correction is an exact find-and-replace that is applied only if its text occurs exactly once and
  the audit changes under 200 characters, so a spot-check cannot become a rewrite
  (`src/remaster/auditFlags.js`). Confirmed and corrected pages drop off the build's "read these
  yourself" list; `unclear`, rejected and failed pages stay on it. The cross-check reads the page the
  BUILD would use (settled where there is one), so its flags describe what actually ships.
- `verify --book <file>`: reads the built EPUB back and checks every page of the outline is in it
  exactly once, in its lesson, in order, with no placeholders, and that every image a page shows
  is in the book (`src/remaster/verifyRemaster.js`).
  With no `--entry` it expects the whole book. `build` runs it on its own output every time.
  `check` cannot do this job: a book missing a lesson is still a readable book, so it says
  `native`.

Every run leaves a record a checker can read afterwards (`src/remaster/journal.js`):
`agent-logs/NN-<role>.json` holds every model call in full, rejected replies included, in the same
format as a unit's agent transcripts (so `readRunLogs` reads it); `journal.jsonl` holds one line per
decision (a retried attempt and why, a cross-check, a comparison, a settle verdict and its guard, a
build, a verify), each naming the agent log behind it; and every transcript has a
`page-NNN.meta.json` recording the model, effort and prompt hash that wrote it. `build` counts the
pages by the model that wrote them, so a pin that changed part way through a book is visible.

Everything lives under `.anki-builder/remaster/<source hash>/`, which is gitignored. Transcripts are
a commercial book's text and this repository is public, so none of them is ever committed. Design,
results from the first lesson, and open questions: `docs/designs/image-epub-remaster.md`.

### Words printed as pictures inside a text book

Some publishers' EPUBs are ordinary text books except that every kanji word carrying a reading is a
small picture (the kanji with its furigana underneath) dropped into a line of kana. The alt text is
blank or an internal id, so the word is simply missing: 食べもの (tabemono, food) reads "べもの".
Japanese for Busy People Book 2 (4th edition) and II (Revised 3rd edition) are both like this.
Until 2026-10-15 the check said `native` for them.

`src/corpus/inlineGlyphs.js` finds these without opening an image: an `<img>` inside a paragraph,
table cell, list item or heading that also holds Japanese text, or sits inside a `lang="ja"`
element. `inspectEpubStructure` counts them per file and in `totals.distinctGlyphImages`, and the
eligibility check says **`glyphs`** at 300 or more distinct ones (ordinary books have at most 82,
all bullets or stroke-order crops; the two Busy People books have 1,556 and 1,794).

`scripts/glyph-images.mjs` fixes such a book in place rather than converting it page by page,
because everything except the pictures is already good text:

- `scan` lists every distinct picture (by its bytes, so one file under several names is read once)
  with up to three sentences it is used in, and copies it to `images/g-NNNN.jpg`. For collecting it
  widens the net to any picture inside a line with text (`anyText`), because the 4th edition prints
  a dialogue's speaker as a picture on a line of its own, `<p><img/> :</p>`.
- `ocr`: Apple Vision on every picture, free. It reads multi-character words well, writes small kana
  full size, and often reads nothing on a single kanji.
- `read --reading a` and `--reading b`: two independent Sonnet readings (`GLYPH_READ` pin,
  `docs/glyph-read-prompt.md`), 20 pictures a call. The readers are not shown the sentence, so they
  cannot both guess the same word from it. Each picture is `text` (the word and its printed reading)
  or `other` (a bullet, an icon), and a reading that is not kana is rejected.
- `settle`: a picture is accepted outright only when A, B and the OCR all agree (small kana folded,
  `src/glyphs/glyphRead.js`). Everything else, including every picture the OCR could not read, goes
  to the `GLYPH_SETTLE` pin (Opus) with the picture, all three readings and the sentences it sits in.
- `build --out <fixed.epub>`: each picture read as `text` is replaced where it stands by
  `<ruby>食<rt>た</rt></ruby>` (the same markup the page converter writes, which `plainText` already
  reads), every other byte of the book is kept, and `mimetype` stays first and stored
  (`src/glyphs/rewriteEpub.js`). It refuses while any picture is unsettled unless told to leave those
  as pictures, then runs the check on its output, which must say `native`.

The work lives in `.anki-builder/glyphs/<book hash>/` (gitignored, with a `journal.jsonl` and every
model call under `agent-logs/`), and the book that onboards is the fixed copy, never the original.

### What the nav parser now refuses to drop quietly

Four things used to disappear without a word, all of them in `src/corpus/epubArchive.js`:

- **NCX labels with attributes or inline markup.** `<navLabel xml:lang="en">` or
  `<text><span>Lesson 1</span></text>` is what a real EPUB2 toolchain emits, and the old bare-shape
  match dropped every such navPoint. This is the live path: an EPUB2 book resolves source `ncx`.
  Each skipped navPoint is now logged with its reason.
- **Comments and CDATA.** `stripInertMarkup` runs before every scan (container, OPF, nav, NCX,
  `<title>`, image srcs). A commented-out nav anchor used to become a phantom lesson, which shifts
  every ordinal after it, so `--lesson 7` builds lesson 6. A commented-out `<item properties="nav">`
  could be picked as the navigation document. Chapter content written to disk is still raw: the
  extraction model reads the real file.
- **Inverted ranges.** A nav document not in reading order produces arithmetic like spine 5-2.
  `extractChapterRangeToFile` throws on it, `assemble` falls back to single-file extraction, and
  `flagForwardConcerns` treats the lesson's own files as later chapters. The range is now clamped to
  the entry's own file and logged loudly, and `resolveLesson` asserts the invariant so a
  hand-constructed lesson fails at the gate rather than mid-build.
- **Anchors the parser could not read.** The gap between how many entries the nav document declares
  and how many parsed is logged and reported.

### DRM, and how the navigation document is found

Two rejections and three discovery tiers, all in `src/corpus/epubArchive.js`:

- **Zip-level encryption** (general-purpose bit 0) throws while walking the central directory.
- **`META-INF/encryption.xml`** throws only when an encrypted `<CipherReference URI>` names a
  **spine document**. Adobe ADEPT (the DRM on most retail EPUBs) leaves the zip perfectly readable,
  so without this a retail book parses "successfully" into ciphertext and hands 40+ garbage files to
  a paid whole-book pass. The check is narrow on purpose: IDPF and Adobe **font obfuscation** use
  this same file on completely readable books, so the file's presence alone means nothing.

Navigation discovery tries, in order: the OPF manifest item with `properties="nav"` (EPUB3), then
`toc.ncx` via `<spine toc="...">` or the NCX media type (EPUB2), then — last resort — a sweep of
every XHTML manifest item for a `<nav>` whose `*:type` token list includes `toc` (prefix-agnostic;
the `epub` prefix is only a convention) or whose `role` is `doc-toc`. The sweep runs only when both
spec-blessed tiers came up empty, so no book that resolves today changes behaviour, and it reports
`source: "nav-sweep"` so the probe says how the book was actually resolved.

### Per-book config: invariants and hints

`book.json` has two sections and they are not interchangeable, because they grant different powers
(`src/corpus/bookConfig.js`).

- **`invariants`** are facts code may branch on, because they really are stable for this book.
  `labelDecoding` is the archetype: stamped once, frozen forever, because a chapter label flows into
  a live Anki deck name. `bookInvariants` returns **only** keys named in `INVARIANT_KEYS`.
- **`hints`** are what onboarding noticed about this publisher, for example that vocabulary tables
  tend to carry `class="voca"`. They reach **prompts only** (`renderBookHints`), as orientation for
  a model that is free to disagree. Nothing branches on them, so a wrong or missing hint costs
  recall and can never cost correctness.

A third block, **`profile`**, says what the book calls its sections, what each one holds (a fixed
set of kinds: model sentences, dialogue, drill, vocabulary, explanation, listening, reading,
culture, other), its notation and its script policy (`src/corpus/bookProfile.js`). It is drafted at
onboarding and confirmed by the owner. Every chapter-reading role gets it rendered into its prompt
(`{{BOOK_PROFILE}}`), so a prompt speaks in kinds ("the sections that hold model sentences") and the
profile supplies this book's names. Code uses it for one thing beyond prompts: `parseSections`
(`src/corpus/chapterOutline.js`) adds every place a chapter prints a profile name as text outside a
heading element to the list of sections a role must account for, in the base and extras phases.
Headings alone see 68% of Busy People Book 2's section titles. Like a hint, it never decides what
becomes a card.

The separation is enforced rather than merely documented: a hint cannot become a code dependency by
being read, only by being **promoted** into `INVARIANT_KEYS`, which is a reviewed change to code.
`assertConfigSeparation` rejects a book that declares the same key as both.

Why the split exists at all: three modules once hardcoded one publisher's markup, and the
vocabulary-table selector failed silently: on a book that marks tables differently the regex
matched nothing and the coverage check reported zero misses, which is indistinguishable from a
chapter that was fully carded. Moving those selectors into config without the split would have kept
the same failure and merely relocated it, because no EPUB is reliably consistent enough for a
selector to be a guarantee.

A book registered before this split keeps its flat file and is **never rewritten**; `bookInvariants`
reads the legacy top-level shape too. A pinned config a delivered deck depends on is not migrated as
a side effect of a refactor.

### Label decoding is versioned per book

A chapter label is not just text a person reads: `unitDeckSegments` turns it into a live Anki deck
name, and renaming a deck in Anki is not a rename — it is a new deck, and the existing notes stay in
the old one with all their scheduling. So the decoder that produces labels is **versioned per book**,
stamped once into `book.json` at registration by `registerEpub` and read back by
`resolveLabelDecoding` (`src/corpus/epubLibrary.js`). It lives under that file's `invariants`
section, which is the section code is permitted to branch on — see _Per-book config_ below.

- **v1** — the five original entities (`&amp;` `&lt;` `&gt;` `&quot;` `&#39;`), tags removed with
  nothing in their place. Any book registered before this existed stays here forever.
- **v2** — full numeric (`&#8212;`), hex (`&#x2026;`) and common named entity decoding; a space
  where an inline tag was, so `<span>Lesson</span><span>5</span>` is "Lesson 5" rather than
  "Lesson5" (which also defeats `deckPath`'s grouped-label regex, flattening the deck); ruby
  annotations dropped from labels, so `漢<rt>かん</rt>字` is 漢字 and not 漢かん字. `&nbsp;` becomes
  an ordinary space, since a non-breaking space in a deck name is invisible and unsearchable.

Migrating an already-delivered book to v2 is a deliberate, previewed, one-time re-file — never a
side effect of the decoder improving. An unknown entity is left visible (`&notarealentity;`) rather
than turned into a replacement character: a visible oddity is a better bug report than a silent one.

For an `--epub` source, pass `--output-root <dir>` instead of `--run <dir>` and `assemble` picks
the run directory itself: it derives a filesystem-safe slug from the book's own `<dc:title>`
(`getBookTitle`/`slugify`, falling back to the book's content hash when there's no title), then
resolves (or reuses, if this exact chapter was already assembled) `<dir>/<slug>/chapter-<seq>/` —
a simple sequential index scoped to that book, unrelated to the book's own internal chapter
numbering. The resolved path is printed (`resolved run directory: ...`) for you to reuse as
`--run <dir>` on every later stage for that chapter. See [Output layout](#output-layout).

Any chapter number shown to a person — in a flagged item's log line or note, or the corpus review
page's meta row — is the book's own human-readable title (e.g. `"Lesson 6: Going Places (1)"`),
never the raw 1-indexed spine position that's an internal implementation detail with no
relationship to how the book itself numbers or names its chapters (an "internal chapter" — a
spine file — vs. an "external chapter" — the book's own declared chapter). `describeChapter`
(`src/corpus/epubArchive.js`) resolves this through a layered fallback: the EPUB's own navigation
document first (`nav.xhtml`'s `<nav epub:type="toc">` for EPUB3, or `toc.ncx`'s `<navMap>` for
EPUB2/legacy — both parsed by `listExternalChapters`, the new primitive this sits on top of, which
represents each external chapter as a spine-position **range** since one human chapter can span
several spine files or vice versa), falling back to the original `<title>`-tag heuristic (comma/
colon splitting) when a book has no usable nav document, falling back further to plain
`"chapter N"` wording when even that yields nothing. `corpus.meta.chapterLabel` stores the current
chapter's own label (computed once per `assemble --epub` call); `flagForwardConcerns` resolves a
flagged item's `laterChapter` (the raw spine number the model reports, matching the file list it
was given) to this same label rather than trusting the model to transcribe the book's title text
itself; `loadPriorChapterItems` carries a saved chapter's label forward as `__chapterLabel` so
`dedupBackward`'s flag log can name it too, without that pure function needing epub access itself.

Both the `--chapter` and `--epub` paths call the same extractor (`src/corpus/epubLlmCorpus.js` /
`src/corpus/epubLlmExtract.js` — `claude -p`, pinned to Sonnet at medium effort by default). The
prompt template lives at [`epub-extraction-prompt.md`](./epub-extraction-prompt.md), parameterized
by target language, chapter file path, the canonical category list (`src/model/categories.js`) and
`{{CARD_FACES}}` — it also instructs the model not to rule out images as a content source purely
because their `alt` text is empty, and to open image files directly with its Read tool when they sit
in a content section.

**`{{CARD_FACES}}` shows the authoring model what a card looks like** (`src/deck/cardFaces.js`): both
fronts and both backs, rendered from the real `CARD_TEMPLATES` with one example card filled in, and
injected into the extraction and fill-in-the-blank prompts. It is generated, never retyped, so it
cannot drift from the templates. The reason it exists: the field semantics were defined entirely by
prose about a rendering the model had never seen, which is why the three most valuable authoring
rules (the scene must not leak the answer, the hint must not restate the gloss, a note must add
something the card does not already show) were claims about a rendered front no surface showed
anyone. A leaky scene is obvious on a face and invisible in a JSON row. `CARD_TEMPLATES` lives in
`src/deck/cardTemplates.js` rather than `collection.js` so rendering a prompt does not open a sqlite
database. For the `--epub` path, `extractChapterToFile`
(`src/corpus/epubArchive.js`) makes this possible by also extracting every image the chapter's
`<img src>` tags reference, at the same relative path from the cached chapter file that the src
attribute encodes from the original chapter file inside the archive — so those references resolve
to real files on disk instead of a directory that was never unpacked.

That path is not decorative: the model opens these files, so a wrong image is wrong card content
with nothing to show for it. Three detectors guard it (all in `extractReferencedImages` /
`copyImageAsset`):

- **Collision byte-compare.** Every chapter's images land in one shared `chapters/` directory, so
  two chapters in different archive directories referencing the same relative filename (the standard
  Sigil/InDesign layout) overwrite each other. On write, differing bytes are logged loudly naming
  both archive paths, both referring chapters, and the shared destination; identical bytes stay
  quiet. The count is also computed statically in the shape report, before any extraction.
- **Containment.** An image `src` comes from the archive and `../` in it is unfiltered, so a crafted
  zip could write through the cache into repo source. Any destination resolving outside the book's
  own cache directory is refused and logged. A legitimate `../images/foo.png` is unaffected.
- **SVG wrappers.** An `.svg` is very often a wrapper whose whole content is
  `<image href="the-real-page.jpg">`. A copied SVG is re-scanned one level deep and what it
  references is copied too, and every copied SVG is logged so the shape report's SVG count can be
  read as "these may be wrappers".

**The extraction response is an ENVELOPE, and its coverage half is checked.** The model replies with
`{ items, coverage }`, where `coverage` is `{ imagesOpened, imagesSkippedAsDecorative, concerns }`:
its own account of which images it opened, which it dismissed without opening, and anything that
stopped it covering the chapter fully. `referencedImageSrcs` (`src/corpus/epubArchive.js`, the same
function that decides which images get written to disk) gives the set the chapter actually
references, and `diffImageCoverage` reports every image in neither list, matching on basename since
the model reports the path it resolved. Each unaccounted-for image and each stated concern is logged
as a WARNING and nothing more: the model's account of its own work is evidence, not proof, and an
extraction is not worth discarding over a side-channel. A **bare array** is still accepted forever
(older cached responses, smaller models, partial answers), and reported as "coverage unknown" rather
than treated as full coverage. The gap this closes: a chapter the model could not read produced
exactly the output shape of a chapter with nothing in it — `taught-index.json` records
`teaches: []` for the two image-only kana chapters, indistinguishable from "read it, nothing taught".

All three paths produce the
same superset item shape: `{ id, english, category, hint, note, reviewNote, target }` — the three
note fields are strictly separated (`hint` front-of-card cue, `note` back-of-card context,
`reviewNote` internal review-only rationale; a legacy blended `notes` folds into `reviewNote`) —
with the note fields and `target` explicitly `null` when the source path can't populate them, plus
an optional `ttsText` (what TTS speaks when the written target would be misread) and two optional flags
carried through when the extractor sets them: `uncertain` (the model wasn't sure the item
belonged) and `aiSuggested` (a critical-gap item the model added itself, not present in the
source).

### The review gates check state, not history

A lesson is only offered for review once **every pre-review pass has recorded a complete run**.
`lessonReadiness(cards.meta)` (`src/cards/readiness.js`) is the single answer, a pure function of the
meta so the CLI, the dashboard's render and its write-back cannot disagree. It requires
`enriched` (drills + semantic de-dup) and `notesEnhanced` (cross-lesson notes), both set by `prepare`
only when the pass had everything it needed.

It is enforced in three places, all reading the same verdict:

- `markCardsReviewed` refuses with a 409 naming what is still to run
- the review view withholds the **Mark reviewed** button entirely
- the home page files the lesson under **Not finished**, so "In review" means exactly one thing

Two carve-outs: a **template** is always ready (no source drills, no sibling lessons — `prepare` skips
both passes by design), and an **already-reviewed** lesson stays ready, so tightening the rule never
retroactively unreviews finished work.

The second gate has its own precondition: `setLessonDone` refuses a lesson that has not passed the
corpus review, because `done` is what puts a lesson into the merged `.apkg` and from there into the
live Anki collection.

This replaces trusting the route. Previously any `cards.json` was reviewable, so a bare
`anki-builder translate --run <dir>`, a `prepare` that died after translate, and a lesson built before
a pass existed all rendered identically to a finished lesson.

### Corpus review (in the dashboard)

There is no `review` CLI command — the **Corpus review** is performed in the dashboard, on the
**translated** cards (English + target + pronunciation together), and it is a **hard gate before
`audio`** (not before `translate`, which now runs unconditionally right after `assemble`). Open the
run's deck, exclude anything wrong (a reversible `excluded` flag on the card — the deck build drops
those), fix target/pronunciation inline, and click **Mark reviewed** to set `cards.meta.reviewed:
true`. For an `--epub`-sourced run, marking reviewed also saves the approved corpus (excluded items
filtered out, derived from the cards) into the local library (`src/corpus/epubLibrary.js`
`saveChapterCorpus`), so later chapters' backward-dedup pass has something to check against
(`markCardsReviewed` in `src/server/adapters/applyCards.js`). See
[Deck dashboard](#deck-dashboard-serve) for the routes.

Every exclusion carries its provenance: optional `excludedBy` (`"human"`, or the name of the script
or pass that applied it) and `excludedReason`. Both are optional and absent means human-or-legacy, so
files written before the fields existed still validate. It matters because the machine exclusions are
the ones worth re-reading: `extras-duplicate-check --apply` false-positives on roughly a third of the
groups it reports, and on disk its sweep used to look exactly like a reviewed decision. The dashboard
review badges a script-authored exclusion above the card's review note, and `npm run preflight`
reports the per-unit counts.

### Build a book's lessons in order

**A lesson's build reads the book's already-REVIEWED history, not its already-built history.** Three
passes depend on earlier lessons, and they read two different things:

| Pass                           | Reads                                                             | Written by                        |
| ------------------------------ | ----------------------------------------------------------------- | --------------------------------- |
| backward dedup (`assemble`)    | `.anki-builder/epubs/<hash>/corpora/<n>.json` for every lower `n` | the dashboard's **Mark reviewed** |
| fill-in-the-blank (`prepare`)  | each earlier unit's `cards.json`                                  | `prepare` (translate)             |
| cross-lesson notes (`prepare`) | each earlier unit's `cards.json`                                  | `prepare` (translate)             |

So assembling lesson N before lesson N-1 has been **marked reviewed** means N's de-dup cannot see
N-1 at all — every word N-1 already taught goes unflagged. And preparing lesson N before N-1 has
been **built** means the drill and note passes treat N as though it opened the book.

Neither is refused; both are reported. `assemble` warns and names the un-reviewed lessons
(`warnIfBuiltOutOfOrder`), and `prepare` warns and, crucially, **leaves `cards.meta.enriched` /
`notesEnhanced` unset** with a `prepareDegraded` breadcrumb, so re-running once the earlier lessons
exist redoes the passes rather than skipping them (`lessonOrderContext`, `src/cli/index.js`).

Building several lessons at once is not supported, and this is why: two lessons of one book are not
independent units of work. Running them concurrently guarantees the later one is built against a
history the earlier one hasn't finished writing.

### `prepare`

Everything between `assemble` and the first human review, as one stage
(`runPrepare`/`runPrepareInner` in `src/cli/index.js`):

1. **translate** — the pass below, skipped when `cards.json` already exists.
2. **fill-in-the-blank enrichment** (`src/cards/fillInBlank.js`) — mines the source's drills into
   practice cards, appended as a contiguous block at the END and marked `fillInBlank` + `aiSuggested`.
   Skipped for a `template` source.
3. **semantic de-dup** (`src/cards/semanticDedup.js`) — excludes (never deletes) practice cards that
   only repeat a pattern the lesson already covers, recording the reason in `reviewNote`.
4. **cross-lesson notes** (`src/cards/crossLessonNotes.js`) — one backward-only pass over this lesson
   with every earlier lesson as context. It writes back-of-card `note`s, plus a front-of-card `hint` on
   the cards that need one to be studiable at all: two cards reachable from the SAME English prompt with
   different answers (なんにん (nan-nin) and なんめいさまですか (nanmeisama desu ka), both glossed "How
   many people?"). That collision is invisible inside a single chapter, so this whole-book pass is the
   only place it can be caught. `hint` is written only when the model returns one, so cards it says
   nothing about keep the hints they have. Skipped for a `template` source.

`assemble` chains into it unless `--no-prepare` is given, which is what removes the un-translated
resting state: falling through assemble's "corpus.json already exists — reusing" branch into `prepare`
is also what makes re-running `assemble` the resume command for an interrupted build.

Each pass is **idempotent** — `cards.meta.enriched` and `cards.meta.notesEnhanced` record that steps
2–3 and 4 have run, so a re-run resumes instead of re-spending model calls (and never re-mines a lesson
whose source simply had no usable drills). Each **fails open**: a model or parse error logs and leaves
the cards as they were rather than blocking the build. A lesson already marked `reviewed` is skipped
entirely — growing or rewriting a signed-off card set is the one thing this stage must never do.

Unlike every other stage, `prepare` keeps its claim on failure (`clearOnFailure: false`), so a crash
mid-prepare surfaces in the dashboard as _interrupted_ instead of looking finished.

**Every pass here merges, it never overwrites.** Each one reads `cards.json`, spends minutes in a
model call, and writes back — and the dashboard is editable for that whole window, since a lesson at
the translate stage is exactly what someone reviews while `prepare` is still running. Writing back
the object read at the start would silently discard any exclude or inline edit made in between.
`mergeIntoCardsFile` (`src/cards/mergeIntoCardsFile.js`) is the shared path: re-read the file, apply
only the fields the calling pass owns (plus its own appends, removals and meta markers), then write
through `writeUnitJson` — validate, stamped backup, atomic write, re-read and validate. What each
pass owns:

| pass                                | owns                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fill-in-the-blank + semantic de-dup | the drill block: stale drills removed, mined drills appended (already carrying the de-dup pass's exclusion marks), `meta.enriched` / `meta.prepareDegraded` |
| cross-lesson notes                  | `note` and `hint` on this lesson's cards, plus the same fields in `corpus.json`                                                                             |
| number readings                     | `ttsText`, `pronunciation`, `uncertain`, `reviewNote` on the cards it fixed                                                                                 |
| audio (a later stage)               | each item's audio filenames — its own merge, with extra rules about clips the reviewer chose by hand                                                        |

The backups are STAMPED (`cards.json.pre-prepare-fib-<YYYYMMDDHHmm>.bak`), so a second run of a pass
does not clobber the restore point for the state it actually found.

### `translate`

Runs as the first pass of `prepare` — there is **no review gate before it** (the review moved onto its
output). Items with `target: null` get a full translation; items with a real `target` already set
(e.g. from the EPUB path) only ever get a pronunciation guide — the model cannot override a
pre-existing target (see `src/translate/index.js`). The resulting `cards.json` is what the **Corpus
review** operates on.

**Spoken form (`ttsText`).** `ttsText` is the text TTS speaks instead of the target whenever the
written target would be misread (numerals AND kanji-bearing targets); it is never rendered on any
card face. It is the target rewritten in the language's own phonetic script, with whatever the
romanizer or the voice mishandles spelled out. The case that needs it today is **numbers**:
kuroshiro leaves a digit verbatim (`2,000えん` → `2 , 000 en`) and ElevenLabs may read it as an
English number, so extraction keeps the digits in `target` (natural card display) and emits
`ttsText: "にせんえん"`. When present, `ttsText` drives BOTH the romaji `pronunciation` (the
romanizer and pronunciation prompt romanize `ttsText ?? target`) and the `audio` (the audio stage's
`speechText` speaks `ttsText ?? target`); the deck still shows `target`. Absent a `ttsText`,
everything falls back to `target`, so only cards that need it are affected.

The field was called `reading` until the 2026-08 rename. `reading` read like a display field, and
the deck's own Anki note type has a field of that name, so the two were easy to confuse; nothing
renders either one. The Anki field is still named "Reading" (the live collection was not touched)
and `src/deck/collection.js`'s `fieldValue` maps `ttsText` onto it in one line.
A one-time data migration did the rename (key only, no value touched, through `writeUnitJson`).
It has been removed from `scripts/`; an older unit that turns up can be migrated with it from git,
`git show c3f200d:scripts/migrate-reading-to-ttstext.mjs`, and it is a no-op on a file already migrated.

Prompts are Markdown-structured (Overview / Input Format /
Example Input / Output Format / Example Output / Important / Input Data). How `pronunciation` gets
filled in depends on whether the target language has a configured romanization library
(`src/translate/romanizationLibraries.js`, keyed by ISO 639-1 code — currently Japanese, Mandarin,
Korean, Russian and Hindi; only ja/zh/ko are proven, and Arabic and Hebrew were removed because both
libraries return a vowel-less consonant skeleton, see below): with a library configured, the model is asked for
`target` only, the library romanizes it deterministically, and a Sonnet-medium pass then **corrects that
output in place** — the library (kuroshiro et al.) is a starting point, not ground truth (it mis-splits
words, mishandles the sokuon っ, and spells unfamiliar kana letter-by-letter), so the model returns the
right romanization for every item, keeping the library's when it's already correct and fixing it when
it's not (see `correctRomanizations` in `src/translate/romanizationEval.js`). The correction lands
directly in `pronunciation` — no `uncertain` flag or note; the fix IS the resolution. It fails open (a
malformed/missing response keeps the library value). With no library configured, the
model is asked for `pronunciation` directly, preferring a standard romanization system when one
exists and falling back to a phonetic respelling otherwise, unchanged from before this distinction
existed.

**Which languages the romanization path is actually proven for.** Only ja / zh / ko have been run end
to end. Hindi is configured but half right: Sanscript's devanagari→IAST is a _Sanskrit_ scheme, so it
writes the inherent schwa that spoken Hindi deletes (कमल → `kamala` for `kamal`) and can leak a raw
combining nukta (सड़क → `saḍa़ka` for `saṛak`); it keeps its library and gets explicit schwa-deletion
and nukta rules in the prompt instead. Arabic and Hebrew were REMOVED from the registry: both scripts
omit short vowels and neither library restores them (كتاب → `ktab`, مدرسة → `mdrsa`, ספר → `spr`,
שלום → `šlwm`), and since the prompt presents the library's value as a trustworthy starting point,
leaving them wired in anchored the model on an unpronounceable answer. They now take the LLM-only
path, which can supply the vowels.

Everything language-specific in the romanization prompt is a placeholder fed from
`src/translate/languageRules.js` — the style rules, the romanization system's name, what that
language's library gets wrong, and the few-shot pair. It used to be written into the template, so a
Hindi or Arabic run was shown ろっかい / こんにちは and told about the small っ; few-shot examples
dominate a one-line instruction, so the model was being anchored on Japanese regardless of the input.

All four of these prompts are hand-editable Markdown templates in `docs/`, rendered through
`renderPromptTemplate`: [`translate-full-prompt.md`](./translate-full-prompt.md),
[`translate-target-only-prompt.md`](./translate-target-only-prompt.md),
[`translate-pronunciation-prompt.md`](./translate-pronunciation-prompt.md) and
[`romanization-prompt.md`](./romanization-prompt.md). They were string arrays inside
`src/translate/` until the 2026-08 move, which made them the only prompts requiring a code change to
edit and the only ones with no automated contract; `test/docs/promptTemplates.test.js` now pins each
one's placeholders and output contract. [`translate-prompts.md`](./translate-prompts.md) says which
prompt runs when and which language fragments each takes, and
`DECISIONS.md` covers the dependency
trade-offs this introduces.

**One pinned romanization spec, three prompts, one lint.** `src/translate/romajiStyle.js` holds the
target language's romanization style as `{ id, rule, detect }` triples: `rule` is the prose injected
verbatim into every prompt that produces a `pronunciation` (the romanization-correction pass, the
number-reading pass, the fill-in-the-blank pass, via `languageRules.js`'s `romanizationStyle`), and
`detect` is what `preflight`'s `romaji-style` check runs over the finished cards. Prose and detector
live in the same object so a rule cannot be linted without being taught, or taught without being
checked. A rule that no regex can decide (proper-noun casing; a missing ん apostrophe) carries
`detect: null` and the check names it as taught-but-not-linted rather than letting it read as
checked. Before this constant existed, four passes each described the style in their own words and
the output drifted per batch — a trailing ASCII period on 253 cards, `-san` hyphenated in one unit
and spaced in the next, `kombini` beside `konbini`.

**Optional simplified target script (`--simple-script`).** A language may define a beginner/learner
script constraint in the language plug-in `src/translate/targetScript.js` (`getSimpleScriptRule`, keyed
by ISO code — Japanese → "kana only, no kanji"). When `translate --simple-script` is passed,
`translateCorpus` resolves that rule for the target language and injects it into the target-generation
prompt; the translate core is script-agnostic (it just forwards the instruction string), and a language
with no rule ignores the flag. This is the same per-language plug-in pattern as voices / alt-audio /
romanization / fonts — nothing language-specific lives in the core.

**The retry halves the failed set.** Each group goes to the model as one unbatched call, so when the
whole response is unusable — truncated, unparseable — every item in the group fails at once. Retrying
that set at the same size would rebuild a byte-for-byte identical prompt and fail identically, having
spent a second full-size call to learn nothing. The retry therefore sends it as two half-size prompts,
which is a genuinely different request: it fits where one did not, and a response that still breaks
costs only half the lesson. Only items that fail both attempts surface in `meta.translateErrors`.

**Provenance flags carry forward.** The corpus's `aiSuggested` / `uncertain` flags are copied onto the
translated card by `translateCorpus` (matched by `id`), so they persist into `cards.json` and every
downstream review rather than being lost at translate. `aiSuggested` is a field on both
`CORPUS_SCHEMA` and `CARDS_SCHEMA`; the dashboard badges both at every review stage
(`src/server/adapters/runDir.js` render mappers → `deckViewChrome`). They're never auto-cleared.

### `audio`

`generateAudio` (`src/audio/index.js`) resolves `cards.meta.targetLanguage` against
`src/model/iso639.js`'s `resolveIso639Code` (the full ISO 639-1 code set) once per run and, when
it's a real code (not a full language name like `"Japanese"`, which resolves to `null`), passes it
through to `fetchTts` as a 4th argument. The default `fetchTts` (`src/cli/index.js`) includes it in
the ElevenLabs request body as `language_code` only when non-null — omitted entirely otherwise, so
ElevenLabs falls back to its own auto-detection exactly as it always did before this parameter
existed. This is on top of `voiceId` (sent as part of the request URL path,
`.../text-to-speech/<voiceId>`, not the body) and `model_id` (`src/audio/ttsModel.js`'s `TTS_MODEL`,
default `eleven_v3` — noticeably more natural than the older `eleven_multilingual_v2` at the same
1-credit/character cost; override with `ANKI_BUILDER_TTS_MODEL`). The audio cache is **segmented by
model** (`audio/<voiceId>/<model>/…`) so switching models never serves a stale clip generated by a
different one. `--voice
<voiceId>` can be omitted once a language has a configured default (`src/audio/voiceLibrary.js`'s
`DEFAULT_VOICES`, keyed by the same ISO 639-1 code) — an explicit `--voice` always overrides it;
with neither, the stage still throws asking for one.

**Default take only (end marker per language).** The stage generates exactly ONE clip per card — the
default (`audio`). For a marker-using language (`src/audio/ttsMarker.js`'s `MARKED_LANGUAGES`,
Japanese today) the text sent to TTS carries the `。ででで` end marker described above, and the trim
strips it from the recording. Every OTHER variant — comma/bracket forms and kana+kanji — is
generated **on demand** in the dashboard (see the audio review below), not up front; the variant
set is comma × brackets (1 to 4 takes, `src/audio/variants.js`). The displayed `target`/`ttsText`
never carries a `。`; the sentence-final prosody is audio-only.

**Per-language TTS text normalization (`src/audio/ttsText.js`'s `normalizeTtsText`).** The exact text
sent to TTS (and used as the cache key) is the card's spoken text run through a per-language
normalizer. Japanese strips whitespace: `target`/`ttsText` keep their editorial spaces for the learner
(これは フランスの ワインです。), but the audio is generated from the space-free form
(これはフランスのワインです。) — because ElevenLabs voices each space as an audible pause (a spaced clip
runs ~20-25% longer than its unspaced twin). Languages whose spaces are real word boundaries (Spanish,
etc.) have no transform and are sent unchanged. The `。` default transform composes on top of the
normalized text.

**Trailing-silence trim (`src/audio/trimSilence.js`).** ElevenLabs leaves ~0.3s of silence plus a tiny
end artifact ("blip") on every clip. The mechanism: ffmpeg `silencedetect` locates the last real speech
segment (≥ `minSpeechSec`, so a short trailing blip is skipped and a genuine mid-clip pause is
preserved) and the clip is cut at the **midpoint of the trailing silence** (never at the speech edge —
the buffer scales with the silence, with `padSec` as a floor) and re-encoded. **Best-effort:** if
ffmpeg isn't installed (a one-time warning) or any step fails or the result isn't smaller, the input is
returned unchanged — the audio build never breaks. Off with `ANKI_BUILDER_TRIM_AUDIO=0`; thresholds via
`ANKI_BUILDER_TRIM_SILENCE_DB` / `_MIN_SILENCE_SEC` / `_MIN_SPEECH_SEC` / `_PAD_SEC`.

**Background-noise cleanup (`src/audio/cleanupFilter.js`).** ElevenLabs clips carry low-frequency
rumble under the voice. Measured across this project's own decks, the noise floor in a clip's silence
sits around -37 to -51 dBFS where clean audio is below -70, and **~94% of that energy is below 80 Hz**
— it reads as a low whoosh, not a hiss. Speech has nothing down there (a Japanese TTS voice's
fundamental is comfortably above 100 Hz), so a steep low-cut removes it without touching anything
audible. `asubcut` (a high-order Butterworth) is the workhorse: at the same corner frequency a
20th-order cut attenuates 50 Hz by ~60 dB where two cascaded 2-pole `highpass` stages manage ~24 dB.

Three chains, picked by ear against measurements over 14 clips spanning every deck:

| chain                | noise    | voice peak | worst voice | notes                                                          |
| -------------------- | -------- | ---------- | ----------- | -------------------------------------------------------------- |
| `standard` (default) | -35.0 dB | -0.94 dB   | -3.20 dB    | low-cut + FFT denoise + downward expander                      |
| `gentle`             | -21.1 dB | -0.19 dB   | -2.90 dB    | plain highpass + light denoise; least invasive                 |
| `aggressive`         | -29.1 dB | -0.69 dB   | -5.70 dB    | 130 Hz corner — cleans LESS than standard and costs more voice |

`aggressive` is not the strongest cleaner despite the name; its higher corner cuts into the
fundamental of lower-pitched clips. Both alternatives exist as escape hatches for the occasional clip
the default handles badly, selectable per card in the trim modal and stored on the card as
`audioFilter` so a later re-trim re-applies the same one. `ANKI_BUILDER_AUDIO_CLEANUP` sets the
default (or `off` to disable), and chains are only ever selected BY NAME from a fixed table — a
request can never supply a raw ffmpeg filter string that would reach a command line.

**Cleanup runs BEFORE the trim, in the same pass.** Not cosmetic ordering: rumble peaks around -38 dB,
above `silencedetect`'s -40 dB threshold, so on a noisy clip the trailing "silence" reads as sound and
the trim gives up entirely — measured at roughly 1 clip in 16 on this project's decks. The chain is
prepended to BOTH of `trimTrailingSilence`'s ffmpeg invocations (the detect pass and the cut pass)
rather than cleaning into a temp file that is then trimmed, so detection sees cleaned audio while the
output stays a SINGLE encode from the original instead of two stacked lossy generations.

**Japanese end marker (`src/audio/ttsMarker.js`).** ElevenLabs frequently clips the end of an
utterance — it usually gets the last mora out, but the release is cut short so the clip ends abruptly
instead of decaying. Measured on this project's decks, a substantial share of Japanese clips came back
with speech running to the final sample and no trailing silence at all.

The fix is to give the model something it is ALLOWED to truncate: `ででで` is appended to Japanese TTS
text, so whatever gets clipped is the marker rather than the card's words.
The marker is cut back off before the clip ships. It is part of the text SENT and therefore part of the
cache key, so a marked clip is never reused as an unmarked one. Japanese only — it relies on ja being
written without spaces and on で being a clean repeated syllable no card ends with three of. Off with
`ANKI_BUILDER_TTS_END_MARKER=0`.

**The marker is `。ででで`, and the `。` is load-bearing.** It is what makes the model treat the marker
as a separate utterance and leave a gap in front of it — and that gap is what makes the marker findable
at all. Measured: `はちじ。ででで` leaves a 1.12s gap and strips cleanly, while `はちじででで` leaves 0.24s
and is not recognised, so the clip ships the marker AND all its silence (0.82s becomes 3.20s). `ふん`
without the dot came back as a single 0.96s segment with no separation whatever.

That `。` used to be a per-language "alt audio" transform appended to the card's TEXT, which also made
every Japanese card offer a with-dot / without-dot pair of takes. It existed to work around clipping and
mis-rendered short clips; the marker covers both. Folding the dot into the marker produces a
byte-identical string, so that whole module was deleted with no change to what is sent and no cache
invalidation. `cardAudioVariants` keeps its other two axes — brackets and commas — because those choose
WHICH WORDS are spoken (`おつかれさま（でした）` with or without the optional part) rather than working around
a TTS defect.

Removing it takes **two independent checks**, and both must agree:

- **Position** (`markerCandidates`) proposes the windows the marker could occupy, longest first. The
  voice renders the three `で` either as one blob or as up to three separate utterances, and
  `silencedetect` splits the latter into three segments — so how many segments the marker occupies
  isn't knowable from position alone. Each candidate is a trailing run of at most three segments (`。
ででで` never has more). A LONE trailing segment must sit behind a 0.3s gap — the original rule, and
  the only evidence it isn't just the phrase's last word — and may be up to 1.0s wide, since it can
  hold all three `で` at once. A segment JOINED to a run needs only a 0.15s gap but must be at most
  **0.35s** wide, because it has to be a single `で` on its own: measured, one `で` runs 0.22–0.32s
  while the real-speech segments this walk otherwise swallowed (`いろの` in はいいろの, `なんですか` in
  あれはなんですか, `かい` in じゅっかい) run 0.39–0.98s, with nothing in between.
- **Shape** (`src/audio/pulseShape.js`) then **decides between the candidates**, not merely vetoes the
  one: the marker is one syllable three times, so its amplitude envelope rises and falls 2–4 times, and
  a window that has swallowed a real word reads as more. The first candidate to pass wins. "Exactly
  three" was deliberately NOT required — it identified the marker only 11 times in 12 (one clip merged
  two で into a single 0.245s pulse), which would leave audible nonsense on roughly one card in six.

**Why shape has to choose, rather than a gap threshold.** The gaps do not separate the two cases. On
`ら` the pause opening the marker is 0.25s while the `で` sit ~0.9s apart; on `あれはわにです` the opening
pause is 1.09s and the `で` sit ~0.28s apart. So the same ~0.28s gap means "inside the marker" on one
clip and "the marker starts here" on the other, and no threshold reads both correctly. Selecting by
shape does: on `じゅっかい` the two-segment window reads as 5 pulses and is rejected, leaving the correct
one-segment window; on `あれはわにです` the one-segment window reads as 1 pulse and is rejected, leaving
the correct three-segment one. Taking only the last segment — the original behaviour — shipped the
whole marker on 39 cards, concentrated in the short single-mora lessons where the voice has most room
to draw it out.

If no candidate passes, nothing is cut. A reviewer then hears a stray marker and fixes it by hand,
which is a far better failure than silently cutting the words off a card. Note that an unstripped
marker also defeats the trim entirely (the marker becomes the last speech, so there is nothing after it
to cut), so the failure is loud rather than subtle. `audioMarked` records that a card's original still
carries the marker, so a later cleanup switch or re-trim strips it too.

**Both takes are kept.** The trim used to run inside `fetchElevenLabsTts` — the single choke point — so
every clip arrived pre-trimmed and the raw take was discarded before it reached disk. That made the
algorithm's mistakes permanent and invisible: it only ever cuts the END, so leading silence survives
every clip by design, and when it cut too early the clipped audio was simply gone. `fetchElevenLabsTts`
now returns the raw bytes and each producer derives the trimmed take itself with `autoTrim`, storing
the pair side by side:

| Where                 | Untouched take                     | Trimmed take                |
| --------------------- | ---------------------------------- | --------------------------- |
| audio cache / run dir | `<hash>.orig.mp3`                  | `<hash>.mp3`                |
| Generate preview      | `<hash>-gen-<bytes>.orig.mp3`      | `<hash>-gen-<bytes>.mp3`    |
| Replace upload        | `<cardId>-user-<bytes>.orig.<ext>` | `<cardId>-user-<bytes>.mp3` |

`<hash>.mp3` keeps its long-standing meaning (the trimmed clip the deck embeds), so existing caches and
`isDefaultClipFilename`'s staleness rule are untouched, and a MISSING `.orig.mp3` means exactly one
thing: that clip predates this change. Those cards get an original again the next time they're
regenerated or replaced; nothing already on disk is reinterpreted, and a missing original never
triggers a refetch (that would spend credits re-rolling a non-deterministic voice, changing how an
already-approved card sounds). The cache writes the original FIRST, so a crash mid-write leaves the
shipping clip missing and self-heals on the next run rather than orphaning a clip whose absent sibling
would read as "predates originals" forever.

Because the trimmer re-encodes to mp3, a take it actually changed is stored as `.mp3` regardless of
what it arrived as — writing mp3 bytes under a `.wav` name would be a worse bug than not trimming. An
upload the trim left alone is stored once, under its own extension, and ships as-is. Uploads and
generated clips go through the identical path, so a hand-uploaded Replace never sits next to generated
clips that had their silence removed.

`generateAudio` fetches only the default clip per card (cache misses only). The legacy `altAudio`
field is no longer written — the **Generate** button synthesizes fresh comma/bracket variants
(1 to 4 takes, `src/audio/variants.js`; per-take Re-roll costs one credit) to audition and pick,
not a pre-baked second recording. There is no with-`。` / no-`。` choice any more — every take gets
the sentence-final prosody via the end marker. The schema still tolerates `altAudio` on cards from
older runs; the deck build never embeds it.

A second on-demand action, **Generate (kanji)** (Japanese decks only — `src/audio/generateKanjiVariants.js`),
addresses ElevenLabs mis-parsing all-kana input: it first asks Claude (`src/audio/kanjiOrthography.js`,
via the same `runClaude` as translate) to render the card's kana reading as natural kanji+kana
orthography — preserving the exact reading, only the script changes — then synthesizes fresh no-`。` /
with-`。` takes from THAT text and shows the produced kanji in the audition modal. Both on-demand paths
write content-addressed preview files (`-gen-` / `-genkanji-` infixes) that never collide with the
built clip, and neither touches `cards.json` until you pick a take.

**Kanji-orthography TTS, opt-in per unit (`meta.kanjiTts` + `ttsKanji`).** ElevenLabs mis-parses
all-kana Japanese — it is out of distribution against how the language is actually written — so a
kanji+kana form often voices more naturally. Two separate things control it, and keeping them apart
is the point:

- **`ttsKanji` on a card** is the orthography itself, produced by
  `scripts/generate-kanji-tts.mjs --run <unit-dir> --apply` (one model call per card, no TTS). It is
  never rendered: the learner sees `target`, exactly as with `ttsText`. The audio review shows it
  under the kana so a human can read the conversions.
- **`meta.kanjiTts` on a unit** is whether the voice actually reads it, set at unit creation with
  `translate --kanji-tts`. `clipSourceText` consults it; nothing else does.

The split exists because kana→kanji is ONE-TO-MANY (はし is 橋 / 箸 / 端, いま is 今 / 居間), so a
conversion can put a different word in the audio of a card whose kana face gives the learner no way
to notice. Storing the text first makes that catchable on screen, for free, before a credit is spent.

Opt-in **per unit**, never globally: `defaultClipText` feeds both the ElevenLabs cache key and the
staleness filename, so flipping it for Japanese wholesale would invalidate every existing ja clip
(paid refetches, discarded trim tuning) while hand-touched cards stayed exempt from regeneration —
a silently mixed-orthography deck. Whether it is worth doing at all is unmeasured;
`scripts/kanji-tts-ab.mjs` is the blind A/B that would settle it, written and never run (it spends
credits, which is the owner's call).

**What text a clip actually says (`audioTextHash`, `src/audio/textHash.js`).** The stage's own
staleness rule (`clipIsCurrent` in `src/cli/commands/audio.js`) asks whether the card's stored clip
name still matches a hash of its current text — but it short-circuits to "current" whenever
`isStageOwnedCard` is false, which it is for every picked variant, every Replace upload and every
hand trim. About 200 live cards are therefore exempt from the text-changed check permanently, while
the dashboard's inline edit rewrites `target` and `ttsText` freely.

`audioTextHash` closes that. Every path that installs audio records the 16-hex hash of the text the
take was generated from, read off the take's own content-addressed name rather than computed from
the card:

| Take             | Name                               | Hash is over                        |
| ---------------- | ---------------------------------- | ----------------------------------- |
| audio stage      | `<hash>.orig.mp3`                  | `defaultClipText` (marker included) |
| Generate         | `<hash>-gen-<bytes>.orig.mp3`      | the picked variant's text           |
| Generate (kanji) | `<hash>-genkanji-<bytes>.orig.mp3` | the generated kanji text            |
| Replace upload   | `<cardId>-user-<bytes>.orig.<ext>` | nothing — unverifiable              |

The audio review compares that hash against every hash the card's CURRENT text can produce and
badges a card whose clip no longer matches with **Text changed**. `npm run preflight` counts the
same three outcomes per collection under `audio text hash`.

"Can produce" is deliberately wide, because the text sent to TTS has changed twice without any
card's own text changing: each spoken form (the default clip, each comma/bracket variant, the stored
`ttsKanji`) is accepted bare, with the end marker, with the legacy Japanese trailing `。` the marker
replaced, and with both. That last pair is not indulgence — 52 of the 53 clips the first live run
flagged were generated under the with-`。` convention and speak their card's words perfectly. Badging
them would have put 52 false positives on screen on landing day and buried the one card whose clip
really is of other words.

Three rules make the record trustworthy rather than decorative:

- It is **never bulk-stamped from a card's current text.** That would declare every drifted clip
  correct in one pass and permanently destroy the signal. Existing clips were backfilled from their
  filenames by a one-off backfill, since removed (2,143 of 2,173 recoverable; 30 hand-named or
  uploaded takes carry no hash and report as unverifiable).
- It is a **badge, never a gate.** "Mark done" has no gate of any kind, and a mismatch has no exit
  that does not destroy the reviewer's trim or pick — so a block would only teach an override habit.
- The reviewer's exit is the **Keep this clip** button beside the player. It re-stamps the hash from
  the card's current text and records `audioTextHashAcceptedBy` / `audioTextHashAcceptedAt`, so a
  one-click certification of drift is at least auditable. It installs no audio and spends nothing.

### `deck`

**Two note types per language.** A speaking collection's notes use `AnkiBuilder <lang>` (Recognition
and Production, two cards per note). A reading collection's use `AnkiBuilder <lang> Reading`
(`READING_TEMPLATES`, `src/deck/cardTemplates.js`): one card per note, the written form alone on the
front, English, romaji and audio on the back. The builder writes as many card rows per note as the note type
has templates, and the model's `req` comes from each template's `requiredField`. Design:
`docs/designs/reading-decks/02-reading-note-type.md`.

**What the package is called (`src/deck/deckFileName.js`).** A built `.apkg` is named after the deck
it contains, not the legacy `deck.apkg` — otherwise every package is indistinguishable the moment it leaves its
folder, and picking the right one in a downloads directory or Anki's import dialog means reading the
path. The name is derived from the directory PATH alone, never from a title read out of a metadata
file: the writer and any reader looking for the same package compute it independently, so they cannot
disagree and no failed lookup can invent a different name. The folder slugs are already derived from
the human names (a book's from its `<dc:title>`, a course's from its name), so naming after the folder
IS naming after the EPUB or course, canonicalized once at assemble time rather than twice.

| directory                          | package                       |
| ---------------------------------- | ----------------------------- |
| `output/epubs/<book-slug>/`        | `<book-slug>.apkg`            |
| `output/courses/<course-slug>/`    | `<course-slug>.apkg`          |
| `output/templates/<name>/<lang>/`  | `<name>-<lang>.apkg`          |
| `output/…/<course-slug>/lesson-3/` | `<course-slug>-lesson-3.apkg` |
| any other run dir                  | `<folder>.apkg`               |

The last two shapes fold their parent in because their own basename identifies nothing — every course
has a `lesson-3`, every template a `ja`. Readers go through `resolveDeckPathForDir`, which prefers the
named file but falls back to the legacy `deck.apkg` left by an older build, so a deck built before this
convention is still readable. The one-off script that renamed existing packages has been removed now
that every package on disk uses the new names; the fallback stays because it costs nothing.

**What the package was built from (`src/deck/packageInputs.js`).** Every package build (`deck
--book-dir`, `deck --run`, and the dashboard's rebuild at Mark done) writes `<package>.apkg.inputs.json`
after the package itself: a SHA-256 of each unit's parsed cards as the build read them, keyed by unit
folder (`.` for a run dir that is its own only unit). It is gitignored with the package. Three readers
ask "is the package current?" and all go through `unitPackageFreshness`: preflight's
`package-freshness` check, the gate 2 watcher (`src/review/gateState.js`, behind `await-review.mjs` and
`check-done.mjs`), and the `packaged` flag in `src/audit/state.js`. Comparing content means a checkout
or branch switch that rewrites a `cards.json` unchanged is not staleness, which the old file-time
comparison could not tell. A package with no record (built before this existed) falls back to file
times, and the result says which basis answered. The record is written after the package, never
before, so a failed write can only make a package look stale, never vouch for content it lacks.

Builds a two-template Anki note type: **Recognition** (ordinal 0 — question shows `Target` and
autoplays `Audio`, the target-language listening/recall direction; answer reveals `English`) and
**Production** (ordinal 1 — question shows `English`, answer reveals `Target`/`Pronunciation`/`Audio`
for the native-pronunciation check). Both directions play the target-language audio; Recognition
plays it on the question side, since that's the direction meant to exercise listening comprehension,
not just script recognition. The ordinals are a contract, not a detail — a card's `dirSuspended`
names them.

The note type is assembled by `src/deck/collection.js` out of three modules, each the single source
for its half: `cardTemplates.js` (the two `{name, qfmt, afmt}` templates), `cardStyles.js` (the CSS)
and `noteFields.js` (the field list and the card → field mapping). They are separate because
`collection.js` opens a sqlite database at import time, and the surfaces that only DESCRIBE a card —
the authoring prompts' `{{CARD_FACES}}` block, the reviewer's card-face preview — must not pay for
that to do it.

**What each face shows, and why.** `scene` renders on the front of BOTH directions (it sets the
situation and must never leak the answer either way); `hint` renders on the Production front and the
Recognition BACK (it describes the target word, which on a Target→English front IS the answer); the
category chip renders on the **Production front only** — on a Recognition front it is an uncontrolled
answer cue, stronger than any scene the collision doctrine permits, on 2,150 fronts of which 86% have
no scene at all. `Reading` (the note type's field holding `ttsText`) is rendered by NO template, on
purpose. The prompt on either front is wrapped in `.prompt` and set at the answer's 26px/600, because
the same sentence used to render at 20px as a question and 26px bold as an answer — sizing the harder
direction smaller. Every text style clears WCAG AA against both the light and night-mode backgrounds,
computed and asserted in `test/deck/cardStyles.test.js` rather than eyeballed.

**Per-card direction (`dirSuspended`).** A card may name the template ordinals it should not be
studied in — `dirSuspended: [1]` is "Recognition only". The `.apkg` builder still emits **both** card
rows for it; the DELIVERER suspends the unwanted ordinal
(`src/anki/directionSuspension.js`). Both halves of that are load-bearing. Gating a template's front
on a field produces an EMPTY card, which Anki's Tools → Empty Cards deletes along with its interval
and review log; omitting the card row at build time is inert on the AnkiConnect path (`addNote` makes
Anki generate one card per template) and self-reversing on the `.apkg` path (Check Database and any
template update regenerate it). Suspension is the only per-note direction suppression that survives
routine housekeeping.

Consent is graded. A note **this deliver created** is suspended unconditionally and tagged
`dir-suspended::<ord>` — it has never been studied, so there is no scheduling to disturb. A note that
was **already in the collection** is left alone and the unapplied flag is reported; applying it needs
`--suspend-delivered`, which is itself refused until two behaviour probes are recorded
(`suspend-on-filtered`, `housekeeping-unsuspends` — see `src/anki/probeResults.js`). A card that is
unsuspended AND already carries its tag was turned back on by a **person**, and that decision is
permanent unless the distinct second flag `--re-suspend-human-unsuspended` is passed. Suspending
every direction is refused by name: that is a note with no studiable card, which is what `excluded`
is for.

**Deletion is not on this path at all.** `deleteNotes` and `deleteDecks` exist on the client
(`src/anki/ankiConnect.js`) and nothing in the delivery code calls either. Deliver reports a card
that left the corpus as `orphaned` and stops there, because deleting a note takes its cards and its
whole review log with it and Anki cannot undo that. The two actions are there for retiring a whole
collection, which is a decision a person makes once. `deleteDecks` defaults `cardsToo` to `false`, so
a deck that turns out not to be empty gives its cards up to Default rather than to deletion; that
default is a safety property rather than a convenience, and a test asserts it.

**Stated consequence:** because the `.apkg` keeps both rows while delivery suspends one, a built
package deliberately no longer reproduces the delivered deck card-for-card. That is the right trade —
the two builders must not drift STRUCTURALLY — but it is a real difference and the freshness check
compares packages, not scheduling.

⚠️ **Any edit to those templates or that CSS is a change to a SHARED note type.** It is keyed on
language alone, so the next deliver of any deck in that language rewrites the card faces of every
other deck using it and flips Anki's schema, forcing a one-way full AnkiWeb sync the owner completes
by hand. `deliver --dry` prints the unified diff plus every deck and card count it reaches;
`--allow-model-change` is the consent step (`syncStructure`, `src/anki/deliver.js`).

It is **per-language**: named `AnkiBuilder <lang>` (the resolved ISO 639-1 code, e.g.
`AnkiBuilder ja`) with a stable, language-derived id (`languageModelId`). Anki keys note types by
id, so every deck of a language shares ONE note type — no pile-up of duplicates on repeated imports
— and different languages never collide. When the language has a configured deck font
(`fontLibrary.js`'s `LANGUAGE_FONTS`; Japanese → Klee One), the builder auto-embeds it: the font
file goes into the deck's media (`embedLanguageFont`, `src/deck/index.js`) and the model's CSS gains
the scoped `@font-face` + `.card` rule (`languageFontCss`), so kana/kanji render in the textbook font
on every client while Latin stays Latin. (`restyle-font` applies the same to third-party decks.)

- `--run <dir>`: the ordinary one-chapter/one-lesson mode — one `cards.json` in, one `.apkg`
  out.
- `--book-dir <dir>`: the book/course-level merge mode — scans `<dir>/chapter-*/cards.json` AND
  `<dir>/lesson-*/cards.json` (in ascending folder-seq order; an EPUB book only ever has the
  former, a lesson-sourced course only ever has the latter). It merges **only FINISHED lessons** —
  those whose `cards.meta.done === true` (the human's final "Mark done" sign-off in the dashboard);
  a lesson not yet translated or not marked done is **skipped**, so an un-reviewed lesson never gets
  baked into the package (`rebuildBookDir`, `src/deck/rebuild.js`). If no lesson is done it errors
  clearly. The finished lessons merge into a SINGLE
  `<dir>/<slug>.apkg`, each as its own real Anki sub-deck (`Book/Course Title::Chapter/Lesson
Label`, via `buildMultiDeckCollection`) nested under one parent deck named for the book or
  course (title looked up from the local library by the first chapter's `epubHash`, or from the
  course folder's own `course.json` marker when there's no `epubHash` — `loadCourseMeta`,
  `src/cli/outputPaths.js` — falling back to `--name` then a generic string). Always rebuilds from
  scratch — no "already exists, reusing" short-circuit — since it's merging inputs that can change
  between runs (a re-translated chapter, a newly added one, regenerated audio), and reusing a
  stale merge would be a correctness footgun for a recompute this cheap.

**The zip builder refuses past 65,535 entries.** `buildZip` (`src/deck/zip.js`) writes a plain
no-zip64 archive, and the end-of-central-directory record holds the entry count in a uint16. Past
65,535 that count wraps, and what comes out is still a structurally valid zip that any reader
trusting the EOCD opens happily — just missing 65,536 entries. A `.apkg` is exactly that kind of
consumer, so the corruption would surface as cards that quietly never arrived rather than as an
import error. It throws instead. Current decks run to roughly 1,900 entries, so this guards a future
that has not happened; the point is that its failure mode is invisible.

### `restyle-font`

`restyle-font --apkg <path> --lang <code> [--out <path>]` embeds a language's configured deck font
into an existing `.apkg` and points every note type at it — including third-party decks not built
here. The per-language font map is `src/deck/fontLibrary.js`'s `LANGUAGE_FONTS` (keyed by the same
ISO 639-1 code as voices/alt-audio); Japanese → **Klee One**, a Kyōkashō (教科書体, "textbook") face
that keeps the hand-written stroke separations screen Gothic fonts smooth over, so kana/kanji read
correctly for a learner. The font ships in `assets/fonts/` under the SIL OFL (`KleeOne-OFL.txt`).

`restyleApkgBuffer` (`src/deck/restyleFont.js`) reads the archive (`readZip`, `src/deck/zip.js`),
rewrites each note type's CSS (`restyleModelsCss`: drops any external-URL `@font-face`, adds an
`@font-face` for the embedded file — scoped to the target script via `unicode-range`, so it renders
only kana/kanji and leaves English/romaji/numbers in a Latin font — and appends a
`.card { font-family: "<font>", <Latin sans>… }` rule that wins over the deck's own), registers the
font in the `media` manifest under a `_`-prefixed name (so
Anki's Check Media never purges it), and re-zips (`buildZip`). It's idempotent, and embeds the font
so it renders identically on every client. Only the classic `.apkg` format (a `media` JSON map +
`collection.anki2`/`.anki21`) is supported — the newer `anki21b`/protobuf-media export is rejected
with a clear error.

## Local library

**A collection is a book plus a deck kind** (`src/model/deckKind.js`; DECISIONS.md). One registered
book can carry a speaking-listening collection (`output/epubs/<slug>/`, as always) and a reading one
(`output/epubs/<slug>-reading/`, with a `.deck-kind` file and `deckKind: "reading"` in its
`book.json`). Book facts in the library are shared (the EPUB, hints, chapter cache, conventions);
the dedup corpora are per kind. The library's `book.json` keeps `slug` for the speaking collection
and records others under `slugByKind`. The kind picks the note type and the Anki parent deck
(`<title> (Reading)`), and every speaking entry point refuses a reading collection
(`assertCollectionKind`, `src/cli/outputPaths.js`). A marker with no `deckKind` is speaking-listening,
so no existing file changed.

All durable state that survives between runs — the ElevenLabs audio cache and the EPUB registry —
lives inside this checkout at `.anki-builder/` (gitignored, never committed or pushed), via
`libraryHome()` in `src/model/index.js`. There's no env-var override and nothing to configure; it's
always relative to the repo itself, regardless of which directory you invoke the CLI from.

```
.anki-builder/
  audio/<voiceId>/<model>/<hash>.mp3            # ElevenLabs TTS cache (segmented by model)
  epubs/<epubHash>/book.epub                    # idempotent copy of a registered .epub
  epubs/<epubHash>/book.json                    # { title, slug, invariants, hints } — title from
                                                 #   <dc:title>, slug filled in lazily on first
                                                 #   --output-root use. See "Per-book config".
  epubs/<epubHash>/cache-v<N>/chapters/<chapterNumber>.xhtml   # extracted-chapter cache
  epubs/<epubHash>/cache-v<N>/images/<...>          # images the cached chapters reference,
                                                     #   at whatever relative path their own
                                                     #   <img src> resolves to from chapters/
  epubs/<epubHash>/corpora/<chapterNumber>.json     # reviewed corpus, saved on "Mark reviewed"
  epubs/<epubHash>/reading/corpora/<chapterNumber>.json  # the same, for the book's READING
                                                     #   collection (its own dedup library)
  epubs/<epubHash>/conventions.md               # one-time whole-book conventions analysis
  epubs/<epubHash>/conventions.md.meta.json     # which prompt/model/effort produced it, and when
  epubs/<epubHash>/taught-index.json            # one-time whole-book taught-content index
  epubs/<epubHash>/taught-index.json.meta.json  # same provenance record, for that index
```

Three of those are **tracked in git** rather than ignored — the reviewed corpora, `conventions.md`
and `taught-index.json` (see the `.gitignore` re-include block). They are months of human review and
two expensive one-time model passes, and they are what the eval fixtures below read as their
reference data.

### Cache versioning and clearing

`CACHE_VERSION` (`src/corpus/epubLibrary.js`) names the `cache-v<N>` root. Bump it whenever
chapter extraction or image resolution changes: a cached chapter file is treated as a COMPLETE
extraction forever, which is what makes a parser fix inert for a book already read once. The
chapter file sits one level inside the versioned root so an image's own `../images/foo.png` still
resolves within it — a bump therefore invalidates chapters and their images together. Output from
an older version is orphaned, never deleted behind your back. (v1 was the flat
`<book>/chapters/` + `<book>/images/` layout.)

Only the free zip-inflate cache is versioned. `conventions.md` and `taught-index.json` are outputs
of paid whole-book passes and are never invalidated automatically. Each one does carry a
`<artifact>.meta.json` sibling naming the prompt template (by path and sha256), the model, the
effort and the chapter count that produced it, so a later run can say the artifact predates the
current prompt. It says so and stops there: regenerating is a paid pass and a judgement call.

```sh
anki-builder epub cache <hash>                    # what is cached, and when it was generated
anki-builder epub cache <hash> --clear            # chapters only (free to rebuild)
anki-builder epub cache <hash> --clear --conventions --taught-index --dry
```

`--clear` takes the free chapter cache by default; the paid artifacts must be named. `corpora/` is
never touched, whatever is asked for, and the refusal is checked at the point of deletion rather
than assumed from how the target list was built — it holds human-reviewed chapters that no amount
of compute can rebuild, one directory away from everything the command does delete.

## The pass ledger, and `resume`

Every model pass in a build records its outcome on the unit, at `meta.passes`:

```json
"passes": {
  "forwardFlags": { "status": "failed", "reason": "usage limit reached" },
  "pedagogicalSort": { "status": "ok" },
  "taughtIndex": { "status": "skipped", "reason": "this book has no cached taught index — ..." }
}
```

`recordPass` / `failedPasses` live in `src/cards/passLedger.js`. The ledger travels corpus -> cards
(translate copies `meta` verbatim), so an entry written during `assemble` survives into the deck.

**Three stages write to it:** `assemble` (taught index, forward flags, pedagogical sort), `translate`
(romanization), and `prepare` (translate, drill mining, semantic de-dup, cross-lesson notes, number
readings). `prepare`'s half matters more than it looks: a hand-authored **extras** unit never runs
`assemble` or `translate`, so before `prepare` stamped its own passes those units carried no ledger at
all — and the `pass-ledger` check goes silent on a unit with no ledger by design. "preflight clean"
therefore said strictly less about an extras unit than about a base lesson, and said so nowhere. Each
stage merges into what is already recorded rather than overwriting, so the halves coexist.

This extends a convention that already existed rather than inventing a second one. `prepare`'s two
enrichment passes have always written markers (`enriched`, `notesEnhanced`), which is exactly why a
failure there was trivially recoverable: no marker means not done, so a re-run retries those and
only those. The passes outside `prepare` — the taught index, the forward flags, the pedagogical
sort, the romanization correction — wrote nothing at all. Nothing on disk knew they had failed, so
nothing could retry them, and the failure surfaced weeks later as one wrong card.

Three things read the ledger:

- **`preflight`'s `pass-ledger` check** (FAIL tier, `src/audit/checks/passLedger.js`) refuses to let
  a unit with an incomplete pass present itself as ready for a review gate. Silent for units built
  before the ledger existed — no `meta.passes`, nothing to report.
- **`prepare`'s closing line** names what did not complete instead of saying "ready for the corpus
  review" regardless.
- **`anki-builder resume --run <dir>`** (`src/cli/commands/resume.js`) re-runs exactly what failed.

### `resume`

The plan is data (`planResume`, `src/cards/resumePasses.js`), so `--dry` and the real run cannot
disagree. Passes split three ways:

| group         | passes                                                                            | how                                                                            |
| ------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **resumable** | `forwardFlags`, `pedagogicalSort`, `romanization`                                 | driven directly against the files on disk — all three only annotate or reorder |
| **delegated** | `translate`, `fillInBlank`, `semanticDedup`, `crossLessonNotes`, `numberReadings` | `runPrepare`, which already recovers them through its markers                  |
| **blocked**   | `extraction`, `bookConventions`, `taughtIndex`                                    | reported with the command that fixes each; none can be repaired in place       |

Three properties are load-bearing:

- **Romanization runs LAST**, after `prepare`. `prepare` can mine a whole drill block, and those
  cards need correcting too. (Re-running `translate` is not a substitute: it short-circuits on an
  existing `cards.json`, and when it doesn't it rebuilds the file from the corpus, discarding the
  drill block, every audio reference and the cross-lesson notes.)
- **Writes go through `patchUnitItems`**, which applies the same patch to `corpus.json` and
  `cards.json`, refuses any patch that changes the item count, and writes through `writeUnitJson`
  (validate, stamped backup, atomic write, re-validate). The count assertion is what makes the
  resumable passes safe by construction: a patch that adds or drops an item has done something its
  pass is not allowed to do.
- **The ledger is updated after each pass.** A resume that fixed a unit but left it reading "failed"
  would keep `preflight` blocking the review and make the next resume redo work that already
  succeeded. It **stops at the first pass that fails again**: a usage window that just refused one
  pass will refuse the next four too, and the retry is recorded so the next `resume` picks up there.

`resume` refuses a unit that is `reviewed` or `done` — every pass it runs would change what was
signed off.

## Model passes: pinning, env scopes and timeouts

### The adversary's gap list is evidence about the passes it checks

`candidates/coverage.json` and `candidates/coverage-fills.json` are written every phase-1 build and
were, until Lesson 17, read once and discarded. `scripts/adversary-learnings.mjs` reads them back:
decline reasons grouped, recoveries clustered by the section the adversary saw them in, and a flag
when one section accounts for half or more of what got carded.

**The counting is mechanism and the verdict is not.** A cluster means the upstream passes lacked a
rule OR that this chapter genuinely concentrates its new material in one table, and no code can tell
those apart. So the script stops at the cluster and the operator decides, which is the same
script-proposes/agent-disposes split the duplicate and collision audits use.

Two calibration facts worth knowing before reading a report. The adversary is tuned for recall, told
in its prompt to be exhaustive rather than tidy, so a high gap count is normal rather than alarming.
And it reads ONE chapter with no dedup library, deliberately, so "already taught in an earlier
chapter" dominating the declines is it working, not failing: the gap filler holds the earlier-unit
knowledge and drops those.

### Shadow-running phase 1 against a corpus a human already reviewed

`node scripts/shadow-run.mjs <unitName>` runs phase 1 over a chapter that already has a reviewed
corpus and diffs the two. `--list` names the eligible units, `--dry` prints what it would spend,
`--keep` leaves the scratch output for inspection.

It is the cheapest validation available because the ground truth is already paid for: a reviewed
corpus is a human's own answer to "what should this chapter have produced", and there are 33 of them.

**Read the diff in both directions.**

- `extra`: produced by v2, absent from the reviewed corpus. **Candidate gaps in v1**, which is the
  reason for the rewrite.
- `missing`: kept by a human, not produced by v2. **Regressions in v2**, and the half most likely to
  go unlooked-at, because the instinct is to search only for improvements.

Neither is automatically a defect. The reviewed corpus is one human's answer on one day, not a
specification, and an item it excluded was a decision rather than a miss. Excluded cards are
filtered out of the comparison for exactly that reason, since counting one as a gap would send a
reviewer to re-add what they just cut.

**It writes nowhere near the deck.** The run is given a throwaway unit directory under the system
temp dir and the real one is only ever read. The reviewed corpora are what it is judged against, and
they are months of human review with no backup anywhere but git, so a comparison that could edit its
own yardstick is not a comparison. Golden rule 6 covers exactly this: a check runs against a scratch
resource, never the product.

### An extras unit's identity is derived, not typed

Phase 2 writes `corpus.json` into a new unit directory, and that unit needs three fields the phase
itself knows nothing about: which chapter it belongs to, what it is called, and which lesson its
drills hang under. `extrasUnitMeta` derives all three from the base unit's approved `cards.json`.

They had been typed by hand sixteen times, once per extras unit in the collection, and all sixteen
agree. That agreement is the argument for deriving it rather than evidence that typing it is fine: a
convention nothing enforces holds until the first time someone is in a hurry, and two of the fields
are read by the deck build.

`chapterLabel` is the base label plus `" (Extras)"`, and the suffix is not decoration:
`src/deck/deckPath.js` splits on it to nest the drills under their lesson, so a unit that spells it
differently ships as a sibling deck of the book rather than a child of the lesson, with nothing to
say that was not intended. `baseChapterLabel` is what `src/deck/rebuild.js` groups on.

`epubHash` is deliberately not carried over, matching all sixteen existing units. An extras unit is
built from its base unit's approved cards rather than from the book, and the one thing that does
need the book, finding the cached chapter, reads the hash off the base unit directly.

### The backward deduplicator, and the blind spot it closes

Backward dedup ran in exactly one place, `assemble`, comparing exact strings against the
reviewed-corpus library. Two consequences followed, and neither was visible from inside the feature:

- **An `-extras` unit never ran it at all**, because it is built by `build-extras.mjs` and never goes
  through `assemble`.
- **Extras content never entered the library.** The library is keyed `(epubHash, chapterNumber)`, and
  an extras unit shares its base unit's chapter number, so writing one would overwrite the base
  chapter's entry and later chapters would be deduped against the drills instead of the lesson. The
  dashboard refuses the write and the `extras-library-write` check enforces it.

Measured on the live book: **a new chapter was deduped against 1,176 targets and blind to 1,163
more** that its own extras units already teach. Half the collection.

**The fix does not touch the library.** That key collision is a property of how the file is stored,
not of the comparison, so `loadEarlierUnitItems` reads every earlier unit off disk instead, base and
extras alike. Phase 1 gets that list from `extractBaseCorpus`, which did not pass it until
2026-09-22: Lessons 17 to 20 each ran the base judge against zero prior cards (`priorItems: 0` in
every `candidates/backward.json`), so near misses and exact repeats of extras cards went unflagged.
The build now logs how many earlier cards the judge reads, so a zero is visible. A base unit counts as earlier than its own extras sibling, because the extras unit is
built from the base unit's approved vocabulary.

The same list is used one step earlier. `renderKnownWords` (`src/agents/knownWords.js`) shows the
chapter reader and the gap filler every word the earlier units teach, so a word the chapter merely
uses again is not carded and then flagged. The coverage adversary is not shown it, because its value
is an independent reading; the words it lists that are already known reach the gap filler as gaps and
are declined there.

"Earlier" means earlier in the book: units are ordered by `meta.chapterNumber` (the spine index),
the same key the dedup library and the taught index use, never by the `<n>` in the folder name. Until
2026-10-18 both loaders sorted by folder number, so `chapter-25` (built late, spine 40, between
Lessons 17 and 18) was treated as later than Lessons 18 to 24. Every caller passes the unit's
`chapterNumber`, because a unit on its first build has no `cards.json` to read it from, and the
loader throws rather than fall back to the folder number.

A book that declares a series (`series.follows` in its collection's `book.json`) has the earlier
volumes put in front of its own units by these same two loaders, so every caller gets them without
asking. `earlierVolumes` (`src/cards/series.js`) resolves the chain and throws on one it cannot
follow. Cards from another volume carry `__series` and a label that names the book, because both
books have a "Lesson 4". Two callers do not go through the loaders and are wired separately:
`assemble`'s exact-repeat matcher gets the earlier volumes' base cards (`loadSeriesItems`), and the
forward-flag prompt gets their taught indexes, so it stops calling an earlier volume's grammar
premature. The cross-lesson note pass is told the learner finished the earlier book and must not
cite it; it is not sent the cards.

**The pre-filter is fuzzy on purpose.** Exact matching already finds what exact matching can find, so
everything left is a near miss: `おかし` against `かし`, or two glosses that say the same thing in
different words. Three signals propose a pair, and all three thresholds were set by running the
unfiltered version over a real chapter:

- **same target**, which the base path suppresses (`skipExactMatches`) for a prior in a BASE unit,
  because `assemble` flags those itself -- but keeps for a prior in an EXTRAS unit, because
  `assemble`'s matcher reads the library and the library has no extras content in it. Suppressing
  both was the original form of this code and it reopened the very blind spot the section above says
  was closed: on Lesson 17 the phase raised zero candidates, and the reviewer excluded まち
  (chapter-13-extras) and おとうと (chapter-9-extras) by hand after recognising them. The extras path
  keeps every exact match, since nothing else ever checks an extras unit.
- **one target a prefix or suffix of the other**, at half its length or more. Plain substring
  matching proposed `せん` inside `いきませんか` and `です` inside `どうですか`, because grammatical
  endings are substrings of everything built from them; the ratio then drops `ちょっと` inside
  `ちょっとまってください` at 0.36
- **glosses agree**, via the existing `glossesAgree`

Each candidate shows at most five prior cards, strongest signal first, because one real card matched
dozens on gloss overlap alone and the judge should not have to read a wall to answer one question.

**It flags and never removes**, which is `dedupBackward`'s existing philosophy and the right one: a
word deliberately re-taught in a new grammatical role is a legitimate card, and only a human reading
both can say. An `already-taught` verdict sets `uncertain` and appends a note naming the earlier
unit, without discarding whatever the card already said.

### Inflected forms, as a per-language plugin

A learner who meets `あいます` and never meets `あいました`, `あいません` or `あいませんでした` knows
one form and cannot use the word. On chapter 9, **fifteen of the coverage adversary's forty-eight
gaps were exactly that**: conjugations printed in the chapter and carded by nobody.

`src/cards/inflectionSchemes.js` declares the paradigms worth carding, keyed by ISO 639-1 like every
other language registry here. Japanese declares five verb forms (dictionary, polite present, past,
negative, past-negative) and four adjective forms. Every other language is deliberately absent, and
an unconfigured one returns `null` so its prompt is told to card each word once rather than to invent
a paradigm.

The list is not a whitelist, and the prompt text says so. A chapter that teaches a form the list
does not name (Lesson 21's て-form table) still has every cell carded; the table specialist once read
the list as complete and skipped that table.

**It states what is worth carding, not what must exist.** A form earns a card in the chapter that
teaches it, and nowhere else. That boundary is not a detail: `card-authoring-rules.md` records that
supplying forms the source has not reached was tried on this deck in 2026-09, reviewed, and stripped
back out, because a citation form carded before the lesson that explains it means the learner meets a
form before the explanation that makes sense of it. The owner reaffirmed that on 2026-09-08 after
considering the alternative. The rule is one rule with two halves: **card what the chapter teaches,
all of it, and nothing it has not reached.**

**Why a script cannot generate the forms.** The polite forms are mechanical from the `ます` stem, but
the dictionary form is not: `あいます → あう` and `たべます → たべる` differ by verb class, and the
`ます` form alone does not say which class a verb is in. So the scheme states the requirement, the
prompts carry it, and the agents produce the forms.

It reaches three prompts, chosen because they are the three that decide what earns a card: the table
specialist and the chapter reader, which should card a printed form on the way in, and the gap
filler, which catches what they missed. The gap filler's decline list says so explicitly, because its
first draft would have refused these as "a bare inflection of a word the corpus has" and declined the
entire class.

### The gap filler, and the snapshot rule it forced

The coverage adversary enumerates a chapter independently and a set operation diffs that against the
corpus. That worked from the first run: on chapter 9 it found 48 items the corpus lacked, including
`あまり…〜ません` and `ぜんぜん…〜ません`, paired constructions the specialists had carded only as bare
adverbs, losing the pairing that makes them usable.

**And nothing consumed any of it.** `candidates/coverage.json` was written, a line was printed
suggesting somebody read it, and no code path anywhere opened the file. The review page did not know
it existed, no audit check looked at it, and phase 2's `computeGaps` is a different notion of gap
entirely. The most expensive role in phase 1 produced findings into a file nobody opens.

The owner's ruling (2026-09-08) was that the adversary should FILL its gaps rather than surface them:
a review is a light human check that nothing is missing, not a worklist of holes to chase. So
`gapFiller` takes the diff and writes finished cards, or declines a gap with a reason.

**Why it is a separate role from the adversary.** The adversary must never see the corpus, because a
list written after reading someone else's answer agrees with it, and that independence is what makes
the diff mean anything. The filler sees everything: the gaps, the corpus, the chapter. Splitting them
keeps the enumeration honest and lets the filling be informed enough to decline a gap an earlier
chapter already covers.

**It defaults to filling.** An unfilled gap is a card that never gets made, and there is no longer a
human downstream reading the list. Declining is for a concrete reason: an earlier chapter teaches it,
it is a sentence belonging to the extras unit, it is a fragment of an existing card, or the chapter
never taught it at all.

**And it forced the snapshot's rule into the open.** The snapshot is the pre-review baseline the
learning pass diffs against, so a card ADDED after it looks like the reviewer added it, and an
exclusion made BEFORE it is invisible. The step order now states that directly:

```
reconcile → coverage-adversary → gap-filler → SNAPSHOT → semantic-dedup → backward-dedup
                  everything that adds  ↑  everything that removes
```

Producing happens above the line; pruning happens below it. Both halves are asserted.

**The filler also gets gaps the adversary cannot see: carried forms.** A textbook introduces a form
once and then prints later verbs without it. Busy People teaches the dictionary form in Lesson 15 and
prints every later verb as a ます form, so by Lesson 22 thirty-five verbs had no dictionary form
anywhere in the deck. The adversary reads one chapter and the chapter never prints the form, so it can
never report one. `missingCarriedForms` (`src/cards/carriedForms.js`) finds them by arithmetic
instead: once an earlier unit holds a card marked `(dictionary form)`, every verb this chapter teaches
needs one too. The unit that introduces the form owes it for every earlier verb as well. Those gaps are
appended to the adversary's, carry a `carriedForm` field, and the filler stamps what it writes for
them `aiSuggested`, because unlike the adversary's gaps they really are not in the book. The
`carried-forms` preflight check (ACK) runs the same function over finished lessons. Owner ruling
2026-10-12.

On 2026-10-30 the same machinery took on the て-form (Busy People Lesson 18) and the ない-form
(Lesson 22). Those two are not left to the model: once a verb has its dictionary-form card its class
is settled, so the gap carries `expected`, the exact form, and the filler's target is replaced with it
if they disagree. Each carried gap also has a `key` (`のみます (て-form)`) for `fillsGap` to answer
with, because a verb taught after Lesson 22 owes three forms in one run. The check passes later
lessons in as well, so a form carded later than the rule would have placed it is not reported. The
casual past and the polite forms were deliberately not added: they are mechanical once these two are
known.

### The semantic deduplicator: the one agent that reconciles rather than produces

Every other agent in the pipeline is a producer. Nine of them across the two phases, and each either
finds content or authors it. Reconciliation, the one place where "is this the same as that?" is
asked, was a script comparing normalised strings.

That script is strict on purpose. `reconcile` merges on target AND gloss so that `はし` (bridge) and
`はし` (chopsticks) cannot collapse into one card and silently lose a sense. The cost is measurable:
on the first live phase-1 run, **19 of 83 items were a target already present in the same corpus**,
differing only in whether the gloss used a comma or a semicolon. No normalisation separates
"Watch, clock." from "Watch; clock." while keeping "Bridge" apart from "Chopsticks", because the
difference is meaning rather than spelling.

**So the work is split.** `findDuplicateCandidates` (`src/cards/dedupGroups.js`) groups items that
share a normalised target, or share a gloss with different targets. It removes nothing and decides
nothing. The agent judges each group `duplicate` (naming which id to keep) or `distinct`.

**It is pinned to Opus, above every producer in both phases**, and for a sharper reason than the
coverage adversary's: this role can DELETE. A wrong `duplicate` verdict removes a card and nobody
notices it is gone, which is why the prompt's tie-breaker is to return `distinct` when unsure, and
why `applyVerdicts` validates every verdict against its own group before applying it. A verdict
naming an id outside the group, or emptying it, is discarded with the group left intact: a malformed
answer costs nothing rather than costing a card.

**It excludes rather than deletes**, stamping `excludedBy: "semantic-dedup"` so the card stays in the
file, the reviewer sees why, and the learning pass can tell it from a human's decision.

**It runs last, after the snapshot**, and both halves of that matter. Last, because it acts on the
finished set. After the snapshot, because the snapshot is the pre-review baseline: run before it, the
deduplicator's work would be invisible to the one mechanism built to audit what happens to a corpus
between generation and review.

A corpus with no look-alike groups skips the call entirely rather than paying an Opus round trip to
be told there is nothing to do.

### Every pass declares its model, including the v1 ones that survived

Both the v2 role registry (`src/agents/roles.js`) and the two v1 families
(`EPUB_PASS_PINS`, `TRANSLATE_PASS_PINS`) declare a model and an effort per pass, and
`test/agents/survivingPassPins.test.js` holds the v1 tables to the same two rules the role registry
is held to: every pass names both, and a checking pass outranks what it checks.

The v1 passes were not previously unpinned in the sense of inheriting the operator's model.
`resolvePinning` falls through to a hardcoded `DEFAULT_MODEL` of `claude-sonnet-5`, so they had a
pin; it just lived in a constant three files away that would have moved eight passes at once if
anyone had changed it.

**What was actually wrong is the forward-flag pass.** It reads items the extraction just produced
and judges whether any are premature, which makes it a checking role, and it was running at the same
rank as the pass it checks with nothing saying that was a choice. It is now Opus against the
extraction's Sonnet, and the ordering is derived from a `checks` field rather than stated in a
comment, so getting it backwards fails the build.

They stay in their own tables rather than moving into `ROLES`, and that is now a decision rather
than a deferral: the v1 families group passes that share an env knob and a blast radius, and the v2
roles deliberately do not share one. The table specialist and the coverage adversary are pinned apart
on purpose, and a single knob moving both would undo the ranking the registry exists to assert.

### The base/extras split, checked rather than trusted

The `base-split` audit check flags cards in a base unit whose target reads as a sentence. The split
is the reason phase 2 exists, and until now nothing enforced it: the phases put a card where their
prompt says, and a prompt is a rule that holds until the day it does not.

**The test is lexical entry versus utterance, never length**, so it is not a character count. A fixed
expression the book glosses as a unit is an entry at twelve characters; a short clause is an utterance
at four.

`src/cards/predicateShape.js` holds the rule, per language, in the registry shape
`romanizationLibraries.js` established: keyed by ISO 639-1, with an absent language returning `null`
rather than an empty list. Only `ja` is worked out, and every other language is deliberately absent,
because a wrong marker list would flag correct vocabulary as misfiled and send a reviewer to move
cards that were already right.

A target is an utterance when it has **both** a sentence-final predicate ending **and** clause
structure, and the second half is what makes the check usable. This deck cards verbs in their polite
ます form, so `あるきます` ("Walk") and `あります` ("Be, exist") are lexical entries that end in a
predicate marker; requiring a particle as well drops every one of them, along with the fixed
greetings that end the same way. The structure test runs on what is left once the predicate is
removed, because `です` contains `で` and would otherwise prove itself a clause.

**Its limit is that a particle is an ordinary kana.** There is no way to tell the topic marker `は`
from the `は` inside `はな` without morphological analysis, so every particle in the set also fires
word-internally. Which particles are in it is a measured recall/noise trade, recorded in the module
against the 1,224 shipping cards of the live base units. The upgrade path, if the noise justifies it,
is kuromoji, which this repo already depends on for Japanese romanization.

**Only phase-built units are judged, and the check is ACK.** A v1 base unit is 20-30% utterances by
this measure and that is the convention those chapters were built under, so they are counted and
named as a permanent exemption rather than flagged: not rewriting them is an explicit non-goal. ACK
rather than FAIL because a fixed expression is an entry however sentence-like it looks, and a tier
that blocked would be overridden the first time it fired.

### One source of card rules, included rather than restated

`docs/card-rules-shared.md` holds the rules every pass that writes, edits or deletes a card has to
obey. `renderPromptTemplate` substitutes it at each prompt's `{{CARD_RULES}}` marker, so no caller
passes it and no caller can forget it.

It exists because `card-authoring-rules.md` opened by claiming it governed "every pass that writes
cards" and nothing made that true. The passes are separate prompts in separate files, each written
when its pass was, so a rule added to one after another was written never reached the other. That is
not hypothetical: the extraction prompt protects forms the source marks irregular from being sampled
away, `semantic-dedup-prompt.md` had never mentioned the word, and a correctly-mined irregular card
was deleted as "the third example of a frame the source teaches twice". Both passes did exactly what
their own prompt said.

**A test enumerates every `docs/*-prompt.md` and insists each one either carries the marker or is
named in `NO_CARD_RULES` with a reason.** There is no third state, which is the point: a pass added
later cannot quietly opt out by being new. Five prompts are exempt today, and each says why (they
write a book-level doc, an index, a flag, or a permutation, not card content).

**The file is short and language-neutral, and both are enforced consequences rather than style.** It
is prepended to every card-writing call, so its length is multiplied by the number of passes. And it
reaches every language's prompts including the generic romanization one, which an existing test holds
to containing no Japanese: that test caught the first draft, which used Japanese examples. A rule
illustrated in one script reads as a rule about that script.

The longer reference stays where it was, at
`.claude/skills/build-anki-deck/references/card-authoring-rules.md`. Most of it concerns a single
pass, and a rule earns a place in the shared file only by being cross-pass. Neither file is a subset
of the other: the shared file holds rules the reference does not restate, so a session writing cards
by hand reads both.

### Onboarding a book: evidence, not conclusions

`scripts/epub-hints.mjs` samples spine files spread across a book and prints frequency tables for the
four things a `hints` entry is about: classes on `<table>`, classes inside tables, image filename
stems, and the first word of each nav label. It is free, read-only, and it concludes nothing.

The judgement-free part is the whole design. `class="voca"` was hardcoded in `vocabCoverage` for
months, and on any book but the one it was written for it returned an empty list, reported zero
uncovered headwords, and printed clean. A frequency table cannot make that mistake because it does
not claim anything, and a script that proposed a value would be the same bug with a longer fuse.

Two details are there because the counts were unreadable without them. A trailing counter is stripped
including roman numerals, because the proven book numbers its exercise blocks `enum-I` through
`enum-VIII` and stripping only digits left eight stems of six instead of one stem of fifty. And the
prefix every stem shares is reported once and removed from the listing, because publishers put the
ISBN on every asset and the distinguishing half of a filename can start forty characters in.

The sample is spread across the book rather than taken from the front: front matter is the part least
likely to look like a lesson.

**It deliberately does not read the book's prose.** That is `conventions.md`, it costs a paid
whole-book pass, and it stays a separate step. Onboarding produces structure; the paid passes produce
meaning, and keeping them apart is what makes onboarding runnable on a book still being considered.

### Phase 1 as `assemble`'s extraction step

`anki-builder assemble --epub …` runs phase 1 as its extraction step and changes nothing else about
the build. `--extraction v1` selects the old single pass instead.

That is the whole seam, and the narrowness is the point. v2 replaces one thing about an EPUB build:
how a chapter becomes a list of candidate items. Everything `assemble` does around that step is
wanted unchanged, and it is most of the build: registering the book, the cached whole-book
conventions, extracting the chapter's bytes, stamping `epubHash` / `chapterNumber` / `chapterLabel`,
the backward dedup against what the book already taught, the forward flags for vocabulary a later
chapter introduces, the pedagogical sort, the pass ledger, the run claim, and chaining into
`prepare`. Every item on that list has been got wrong at least once, and the order is load-bearing.

Re-implementing that order inside the phase script was the alternative, and it is risk without
reward: a second copy of a sequence whose only value is that this one is proven.

**An EPUB chapter gets the phase by default, and `--extraction v1` is the opt-out.** It was the
other way round while the rewrite was being written, when `main` was still finishing a book with the
old pass and both had to work side by side. The default inverted when the rewrite landed, for a
reason worth stating: a unit built by the old pass is indistinguishable from a phase-built one
afterwards. Same `corpus.json`, same schema, same review page, minus the coverage adversary, the
image verdicts and both deduplicators. Forgetting a flag is easy and nothing downstream would ever
report it, so the flag is not what stands between a chapter and the pipeline meant to build it.

The old pass keeps working and stays selectable, because chapters 0-16 were built with it and
comparing against it is how a regression gets found. A typo in the value is an error either way,
checked at the top of the command before the book is registered or the chapter pulled, so a
misspelling costs nothing to discover.

**The default is per source, not global.** Phase 1 reads a chapter, so a template or a dictated word
list defaults to the only extraction it can have, and asking for the phase there is an error rather
than a silent downgrade.

**A re-run reuses a finished phase, and runs an unfinished one again from the start.** `assemble`
is this project's resume command, so re-running it on a half-built lesson has to be cheap. Phase 1
is finished when two things are true (`basePhaseReentry`, `src/agents/basePhase.js`): its
`run-report.json` is closed and still verifies against the files it names, and `phase-corpus.json`
is on disk. Both are written after the last step. The report has one writer, `finishRun`, so a phase
that threw or was killed leaves none, and `phase-corpus.json` is written once, after the report has
verified.

This used to read "the presence of `as-generated.json` beside the phase corpus is what says the phase
finished", and that was wrong. Both files were on disk before either deduplicator ran, so a dedup
that timed out left a unit the next `assemble` reused as complete: no gap-filler cards, neither
dedup, no source order, and no error. The reconcile step now writes its merge to
`candidates/reconciled.json`, so the final name only ever holds the final corpus.

An unfinished phase is never continued. The next `assemble` removes what it left
(`as-generated.json`, `run-report.json`, `phase-corpus.json`, `candidates/reconciled.json`, whichever
exist), logs each file it removed, and runs all the steps again. Removing the snapshot is safe in
exactly this state: it is the baseline of a corpus nobody reviewed. So it is refused, with the
command to run instead, when the unit has a `cards.json` or a reviewed `corpus.json`. A unit that
already has `corpus.json` never gets this far, because `assemble` reuses that file before it looks
at the phase.

**`corpus.json` has exactly one writer, and that is the point of the separate name.** It used to be
written by the phase as well, so a crash between the phase and the stamping left a corpus with no
`epubHash`, `chapterNumber` or `chapterLabel` that a re-run read as complete -- and the deck path
comes from `chapterLabel`, so the lesson would have been built and shipped somewhere wrong. `resume`
could not tell either: it reads the pass ledger, and a crash before the stamping writes none. With
one writer, "is this corpus finished?" is answered by the filename rather than by a heuristic that
sniffed for a missing stamp.

### From a phase corpus to a reviewable unit

A phase script ends at `corpus.json`. The review gate reads `cards.json`. `anki-builder prepare
--run <unitDir>` is still what spans the two, unchanged: translate, then the cross-lesson note pass,
then number readings.

What changed is the one pass in that chain phase 2 now owns. `prepare` mines fill-in-the-blank
drills and semantically dedups them, and running that on a v2 unit is wrong in both directions: it
would put sentences into a base unit, which is defined as lexical entries only, and it would stack a
second differently-mined drill block onto an extras unit that already holds the miners' output.

**`meta.phase` is what says so**, stamped on the corpus by the phase script that wrote it and
carried into `cards.json` by translate. Absent is the v1 answer: the corpus came from `assemble`, so
`prepare` still owns the drill mining. The field is on the corpus rather than derived from
`as-generated.json`, which records the phase too, because the snapshot is build scratch: untracked,
deletable, and a correctness rule resting on a deletable file fails in the direction that costs a
card set.

**`drillPassExpected(meta)` in `src/cards/readiness.js` is the only place that rule is written.**
Three callers have to agree with each other, and the failure when they don't is not a wrong report:

- `prepare` decides whether to run the pass.
- `lessonReadiness` decides whether the `enriched` marker is required before a human may sign off.
  This one is the sharp edge: readiness required that marker for every non-template unit, so a
  phase-built unit would never have shown a **Mark reviewed** button. The phase would have produced
  a corpus nobody could sign off on.
- `resume` decides whether to send the operator back to `prepare`, which for a phase unit would have
  been a recommendation that never stopped recommending itself.

The `readiness-exemptions` audit check reads it too, for a different reason: it lists done units
carrying no record of the pre-review passes, described as signed off before those markers existed.
That is true of the v1 units it was written for and false of every v2 unit, so it asks the same
question rather than counting them.

### The learning pass: reading the review back

`node scripts/learning-pass.mjs <unitDir>` diffs a unit's `as-generated.json` against its approved
`cards.json` and attributes every difference to the role that produced the item.

It exists because moving extraction to agents removed the eval fixtures' replay seam for that half of
the pipeline: there is no recorded stdout to diff when the work is a judgement spread across several
roles. What replaces it is the reviewer, who already looks at every card and already excludes and
edits. Those actions are ground truth about where a role was wrong, they cost nothing extra, and
until now nothing read them back.

**Only a human exclusion is feedback.** An exclusion carries `excludedBy`, and the difference between
`human` and a script name is the difference between "a person judged this card wrong" and "the
pipeline did its job". Counting a `semantic-dedup` exclusion against the role that produced the card
would punish it for being deduplicated, which is usually the system working. The two are counted
apart and can never be added together.

**A changed field is reported as changed, never as a rejection.** A card records no author for a
field, so a reviewer's edit and a later pass's edit are indistinguishable. Claiming the reviewer
rejected a wording would send someone to fix a prompt that was never at fault.

**An item no role claimed is unattributed**, which is a real category rather than a rounding error: a
card can reach the corpus by a route no role was recorded for, and inventing an attribution is worse
than admitting the gap.

A unit built by v1 has no snapshot and says so plainly. That is a gap in the record, not an error:
the snapshot is written by the phase script before the review, so it only exists for units v2 built.

Run against a real phase-1 output with a simulated review, it reports per role: produced, kept, cut
by human, cut by script, and edited, with the human cuts named alongside their reasons.

### Phase 3: a chapter's audio, and the refetch audit that guards it

`node scripts/build-audio.mjs <collectionDir> <n>` generates a chapter's audio for
**both** its units in one run, because they share one audio review. `--dry` runs the readiness check
and the refetch audit and fetches nothing.

**The cache hit rate is the wrong question.** The obvious check is whether every card's text still
resolves to a file in `.anki-builder/audio`, and against the real deck that is **76%**. It is not a
regression: the cache is documented as disposable, `rm -rf` on it is sanctioned whenever audio
generation changes, and it has been dropped. The clips live in each unit's `audio/` directory,
296 MB against the cache's 171 MB.

**The real invariant is that no shipping card is refetched.** A default clip is named for the hash of
the text it speaks, so if the derivation still produces that hash the clip stands and nothing is
fetched. If the derivation drifts, every card's name stops matching at once and the stage re-buys
roughly 4,400 clips silently, because a refetch looks exactly like a first fetch.

`src/audio/refetchAudit.js` measures it, and counts **hand-curated takes separately**: a manual trim,
an upload or a generated variant keeps its own filename by design, and folding those into "stale"
would make the check cry wolf on 326 real cards and be ignored within a week. Across the whole book
today: 2,062 current, 326 hand-curated, **0 would be refetched**.

A non-zero refetch count **stops the run** rather than warning, because the money is spent the moment
it proceeds.

The generation itself is v1's, driven rather than reimplemented: `src/audio` is the most portable
code in the repo and the most expensive to get wrong.

### The combined audio review page

`GET /chapter/<type>/<id>/<n>` renders a chapter's base unit and its `-extras` sibling on one page,
and `POST /api/deck/<type>/<id>/chapter/<n>/done` signs both off at once.
Both take `<n>` as the lesson number from the unit folder name (`chapter-21`, `chapter-21-extras`),
never `meta.chapterNumber`, which for a book is the EPUB file index and does not match.

It is a **scope on the existing renderer**, not a new page. `renderReviewPage` already rendered N
units together (that is how the deck-level view works), so the chapter view is a filter on
`u.number` alongside the unit filter it already had. The task that produced this was scoped as a new
page in a 4,472-line surface; reading the code first made it a few lines.

`meta.done` is still set **per unit**, because that is what the package build and the deliverer
select on. Only the sign-off is shared.

The handler **refuses before writing anything** when the chapter is not ready, reusing
`chapterAudioReadiness` rather than re-deriving the rule, so the dashboard and the CLI cannot
disagree about when a chapter may proceed. A partial sign-off would ship half a chapter, so the check
runs across both units before either is touched.

`safeCollectionDir` derives the collection directory from the adapter's own `unitDir`, so the three
collection shapes stay the adapters' business and this does not become a fourth place that knows
where books live on disk.

### The chapter-level audio gate

A chapter's two units share **one** audio review, which is why v2 has three gates per chapter where
v1 had four. `src/review/chapterGate.js` holds the rule.

Worth stating what did **not** change, because the task that produced this was scoped as adding a
stage. The per-unit machinery is untouched: each unit still moves `corpus` then `audio`, and
`meta.reviewed` and `meta.done` keep their exact meanings, which matters because those two booleans
drive package selection and delivery.

`chapterAudioReadiness` refuses in three distinguishable ways, because "not yet", "this chapter has
no readable cards" and "the extras unit was never built" call for different next actions and a caller
that cannot tell them apart will guess:

- **a unit not signed off**: audio covers both units, so it waits for both reviews rather than
  splitting into two and re-introducing the second visit the design removed.
- **an absent `-extras` unit**: phase 2 runs after the base review and before audio, so its absence
  means the chapter is not finished, never that it legitimately has no drills.
- **an unreadable `cards.json`**: reported as itself rather than collapsing into "unreviewed".

### Phase 2 as one ordered script

`node scripts/build-extras.mjs <baseUnitDir> <extrasUnitDir>` takes an **approved**
base unit to a reviewable extras corpus. `--dry` prints the twelve steps and says seven of them
spend.

It refuses an unreviewed base unit. Phase 2 exists to show approved vocabulary at work, so running it
earlier means every sentence rests on words a human may still cut, which is how v1's extras units
ended up audited against a card set that no longer existed.

**The extras `corpus.json` is written once, at the very end**, after both deduplicators have run and
the run report has verified. The reconcile step writes its merge to `candidates/reconciled.json`
instead. It used to write `corpus.json` itself, before either dedup, and `prepare` and `resume` ask
nothing more of an extras unit than that file, so a dedup that timed out left an undeduped corpus
that the documented recovery went on to prepare. A phase that stops early now leaves no
`corpus.json`, and both commands refuse the unit because of it. The snapshot rule is unchanged:
`as-generated.json` is taken after everything that adds and before anything that cuts.

**What the script does about a unit that already holds something** is decided by
`extrasPhaseReentry` (`src/agents/extrasPhase.js`) before the first model call, and `--dry` gets the
same answer. It refuses, naming the unit and the command to run instead, when the unit has a
`cards.json`, a reviewed `corpus.json`, or an unreviewed `corpus.json` (a finished phase wants
`prepare`, not a second run). When there is no `corpus.json` and only a failed run's leftovers
(`as-generated.json`, `run-report.json`, `candidates/reconciled.json`), it removes those by name,
logs each one, and runs every step again. It never removes `corpus.json` or `cards.json`. Before
this guard a second run on a delivered unit spent five agent calls, overwrote the tracked
`corpus.json` with unreviewed output and then threw at the snapshot.

The script's closing `Next: the extras corpus review` line is printed only when `prepare` left the
unit reviewable (`unitReadyForReview`). `prepare` fails open and returns normally, so the script asks
the unit, and exits 2 with what is missing otherwise.

The order carries three constraints, each asserted by a test:

- **The three miners run before the gaps are computed.** A gap is only real if a miner did not
  already fill it, and computing first would hand the gap author holes that no longer exist and spend
  a call closing them twice.
- **The gaps are computed between the miners and the gap author**, from the base unit plus everything
  mined so far. That is the only moment the number is true.
- **The inventive author runs last.** Its allowance is a share of what the others produced, and its
  job is to add what is missing; earlier, the allowance would be a guess and it could not avoid
  reinventing what it had not yet seen.

**The miners are handed what phase 1 read off the chapter's pictures.** They read the chapter as
markup, so a drill cued by pictures (a circled picture beside a crossed-out one) is only an `<img>`
tag to them. Phase 1's image specialist has already opened those pictures and written a
transcription for each content-bearing one into the base unit's `image-verdicts.json`. The `figures`
step (`src/agents/figureTranscriptions.js`) reads it from `baseUnitDir`, keeps the content-bearing
entries that have a transcription (never the specialist's `note`, which answers the base unit's
question), writes them to `candidates/figures.json`, and passes them to all three miners keyed by the
`<img src>` they match. Busy People Lesson 23's fill-in-the-blank miner dropped Exercise VI as "cued
only by illustrations" while the base unit held a transcription of every one of its pictures. It fails
open: no verdicts file means the miners run exactly as before, and the step is recorded as `skipped`
with the reason, which `build-extras` prints among its notes.

It is also given every **earlier lesson's** cards, so the vocabulary rule is judged against what the
learner has actually met rather than against this chapter alone. That means every earlier base unit,
plus the lexical entries of every earlier extras unit (`loadEarlierTaughtItems`), where earlier means
a lower `meta.chapterNumber` (book position), not a lower folder number. A drill sentence
does not teach the words inside it, so extras sentences stay out, but a word carded in an extras unit
is taught: pathway 2 retrofits land there. Leaving extras out entirely made Lesson 20's miners drop
the chapter's title question, because its どうやって is carded only in Lesson 7's extras.

Findings are surfaced before the review rather than after: sentences that appear to use an untaught
word, gaps left open for want of taught vocabulary, invented sentences that repeat a mined one, and
targets carrying more than one sense.

### The reading phase: a chapter to a reading unit

`node scripts/build-reading.mjs --output-root output {--epub <book> | --book <slug>} --lesson <sel>
--lang <code>` builds one chapter of a book's READING collection (docs/designs/reading-decks/06). It
registers the collection on first use (`<slug>-reading`), caches the chapter, and walks
`READING_PHASE_STEPS` (`src/reading/readingPhase.js`): the same raw material as phase 1, three reading
agents (`src/reading/readingAgents.js`: tables, the whole chapter, images; each prompt carries
`docs/card-rules-reading.md` and the language plugin's block), a deterministic merge, the snapshot,
and a coverage adversary that never sees the corpus and whose gaps are a set difference in code.

The merge (`reconcileReading`) is where the reading rules the code can see are enforced: one card per
written form (English joined, two readings noted), a kana word printed with an optional ending in
brackets (`おやすみ(なさい)`) is carded as the full form, the word wins over a single character, no
kana taught as a letter (a kana a reader calls a word, like に "Two", is kept), a character card carries no reading, and a written form already carded earlier in the
collection is dropped. Card rules 1 cards a word from anywhere in the chapter (owner ruling,
2026-10-18), so the chapter reader says `where` it saw each item and whether the book `glossed` it.
A word this chapter only uses (outside a list or kanji table) that a later chapter's vocabulary list
introduces is dropped with `laterChapter` set: `build-reading.mjs` passes `laterTaught`, which
`laterVocabulary` (`src/reading/laterVocabulary.js`) reads from the collection's own later chapters
(a built chapter's table reader verdicts, else the cached chapter file's vocabulary tables). A card
whose English the book does not give carries `aiSuggested`, and so does a kana deck card from such a
word. Every drop is in `reading-report.json` with its reason. One drop does more:
a single kanji taught here as a word that an earlier chapter carded as a character comes back as
`earlierWords`, and after the romaji step the phase rewrites that earlier card in place as the word,
same id, in `cards.json` and `corpus.json` (`rewriteEarlierCard`, `src/reading/characterGaps.js`;
see docs/designs/reading-decks/10-character-cards.md for the two exceptions). The snapshot records
each card's `kind`. There is no `prepare`:
the phase writes `corpus.json` and `cards.json` itself (`meta.phase: "reading"`, which the readiness
gate accepts with no speaking passes), and the card id is `r-<sha1 of the written form>`, stable
across rebuilds. Each agent step reuses its artifact if one is already on disk, so a stop costs only
the step that was running. A word the book prints with two readings keeps the first as `ttsText`
(the audio) and carries the rest as `alternateReadings` into the romaji step only, which romanises
each and joins them into `pronunciation` (`shichi-nin / nana-nin`); the phase then strips the field,
so neither schema has it. A cached romaji listing fewer readings than the word has is redone.
The romaji (`src/reading/readingRomaji.js`) is cached per card, but only
when its correction pass succeeded: a failed correction leaves the library's romaji on the cards and
the next run tries again. `--dry` spends nothing, and `--remerge` re-runs the merge of an unreviewed
chapter from its saved agent output, which is what to do after a merge rule changes. It calls no
reader; the one call it can make is the romaji correction, for cards with no cached romaji.

For a language whose reading scheme has a kana deck (Japanese), the merge also takes a chapter's
kana-only words out of the chapter and keeps them in `reading-report.json` as `kanaPool`
(docs/designs/reading-decks/09). `build-reading.mjs --book-pass` builds every chapter in book order
(re-merging, for free, any merged before this rule), then the kana unit (`src/reading/kanaDeck.js`):
`chapter-N/` with `meta.chapterNumber` 0 and the label `Chapter 00: Kana`, chosen from every pool by
`selectKanaDeck` (`src/reading/kanaUnits.js`: sound-unit coverage first, then a budget per script).
A chapter left with no cards is written marked reviewed and done, so a re-run finds its folder, and
`selectDoneChapterDecks` and the dashboard's `scanNumberedUnits` skip a unit with no cards.

Every reading unit's cards are written in a fixed shuffle (`readingStudyOrder`,
`src/reading/studyOrder.js`), not book order, and `sourceOrder` is renumbered to it, so the dashboard,
the package's new-card order and delivery all follow. `applyStudyOrder` reorders a unit written before
the rule in place (the book pass does this), leaving a done unit alone.

The book pass then completes each chapter's characters (`src/reading/characterGaps.js`, gated on the
language plugin's `characterSource`): it drops a single-kanji card the chapter repeats from an earlier
one, logging each drop in `reading-report.json` `dropped` (a word it drops rewrites the earlier
character card as the word, the same `rewriteEarlierCard` the merge uses), gives the book's meaning and readings to an earlier generated card for each character the
chapter's table teaches (`applyBookCharacters`), and fills the chapter's gaps, every character its
words use with no card yet, from the dictionary, then the `readingCharacterWriter` role, then one
`readingCharacterReviewer` call. All in place; `candidates/characters.json` records what was generated.

A reading collection's Anki layout is flat, one deck per chapter directly under the parent
(`unitDeckSegments(label, { deckKind: "reading" })`, shared by the package and delivery), and its
parent deck is the owner's `deckName` when the marker has one (`setCollectionDeckName`, refused once
the collection has been delivered).

Preflight knows a collection's kind (`collection.deckKind`, `src/audit/units.js`). A reading
collection runs the reading checks (`src/audit/checks/reading.js`: the front gives nothing away, one
card per written form, single kana acknowledged as words, word-sized, kanji words carry a kana reading, the kanji
spelling was used, English present, silent cards stay silent, a kanji the book teaches as a word is
the word's card) and skips the speaking-only ones listed
in `src/audit/checks/index.js`, reporting which it skipped. A speaking collection runs no reading
check.

### Phase 1 as one ordered script

`node scripts/build-base.mjs <unitDir> <epubHash> <n>` runs phase 1 on its own and
stops at `phase-corpus.json`. `--dry` prints the steps and what each would write, and spends nothing.

It is a way to look at what the agents produce, not the way a lesson is built. `assemble` runs the
same phase as its extraction step and then does what a reviewable unit also needs: the unit's
identity, the forward flags, the sort, `corpus.json` and `prepare`. The script says so when it
finishes, and prints the `assemble --run <unitDir>` command, which finds the finished phase and
reuses it. It makes the same re-entry decision as `assemble` and refuses a unit that holds reviewed
work.

**The steps are data** (`BASE_PHASE_STEPS`, `src/agents/basePhase.js`), and the script only drives
them. An ordering constraint that lives inside a script is one nothing can assert; three of the
constraints here are load-bearing and a test pins each:

- **Raw material before judgement.** Every agent is fed by a deterministic step, and no agent is
  handed a selector or a filter.
- **The merge before the snapshot.** The snapshot is the pre-review baseline, and a baseline taken
  mid-merge is not one.
- **The adversary last, and never shown the corpus.** Last only so its diff has something to compare
  against; the comparison happens in code afterwards, and its prompt has nowhere to put the corpus
  even if the order changed.

| #   | step                     | kind          | artifact                     |
| --- | ------------------------ | ------------- | ---------------------------- |
| 1-3 | tables, sections, images | deterministic | `candidates/*-raw.json`      |
| 3b  | references               | deterministic | `candidates/references.json` |
| 4   | table specialist         | agent         | `candidates/tables.json`     |
| 5   | chapter reader           | agent         | `candidates/chapter.json`    |
| 6   | image specialist         | agent         | `candidates/images.json`     |
| 7   | reconcile                | deterministic | `candidates/reconciled.json` |
| 8   | snapshot                 | deterministic | `as-generated.json`          |
| 9   | coverage adversary       | agent         | `candidates/coverage.json`   |

Four of the nine spend, one of them at a higher pinning. `--dry` says so before you commit to it.

**The run verifies itself against its own artifacts.** `verifyRun` re-reads the files at the end with
every step id required, so a step that returned cheerfully and wrote nothing is caught here rather
than at a review gate, and the script exits 2 rather than handing over a link.

Three things it surfaces before the review rather than after: targets carrying more than one sense
(kept, and named), coverage gaps the adversary found, and any image that came back `unreadable`.

### Following the chapter's pointers to the rest of the book

`src/corpus/bookReferences.js` runs right after the image dump. A textbook often teaches a point by
sending the learner elsewhere ("see the appendix, pp. 244, 245, for the past form") and prints one
example in the chapter itself. Before this step every reader was handed only the chapter, so Busy
People's Casual Style 2 reached review with the whole casual past carded once.

It finds page references in the chapter text ("p. 12", "pp. 30, 31", "pages 4-6", "12ページ") and
resolves them through the EPUB page-break markers (`epub:type="pagebreak"`, `role="doc-pagebreak"`)
in the same book's chapter cache. Both are standards, so nothing here is specific to one publisher.
A referenced page later in the book is followed: its text goes into the chapter reader's, the
adversary's and the gap filler's prompts as `{{REFERENCED_MATERIAL}}`, and its tables and images join
the chapter's own with `referencedFrom` set, so the table and image specialists judge them like any
other. Because the image verdicts carry them, the extras phase's figures step sees them too.

Every page named is recorded with what happened to it: `followed`, `in-chapter` (the chapter already
holds it), `earlier` (an earlier part of the book taught it), `over-cap` (more than six pages), or
`unresolved` (the cache has no such page). An unresolved page also puts a reason on the step. It
never reads another book.

### The coverage adversary: enumerate, then diff in code

`src/agents/coverageAdversary.js` is the check on the three phase-1 roles, and it is deliberately
**not asked what they missed**.

Asked directly whether something is absent from a document, a reader performs at close to chance:
absence has no text to attend to, so there is nothing to notice. Asked to enumerate a source
independently, the same reader does well, and comparing the two lists finds the gaps reliably. So the
role returns a **list**, and `findGaps` does the comparison in JavaScript. Absence detection is a set
operation, and a set operation belongs in code.

It is shown **neither the corpus nor the other roles' prompts**. A list written after reading someone
else's answer agrees with it. That independence is a property of the function signature rather than a
habit of its callers: `renderCoverageAdversaryPrompt` has nowhere to put the other roles' output even
by accident, and a test asserts that.

It is pinned to Opus, above the three Sonnet roles it checks, for the two reasons the role registry
enforces generally: noticing an omission is harder than producing content, and a checker drawn from
the same family as its generator leans toward approving it.

`findGaps` uses the same matcher as the reconciler and the eval fixtures, so three callers cannot
drift on what counts as the same item. It returns `onlyInCorpus` as well, which is not noise: an item
the corpus has and the adversary did not enumerate is either a legitimate addition or a sign the
adversary read short, and both are worth a glance before trusting the gap list.

The artifact at `candidates/coverage.json` records the counts alongside the gaps, because a gap list
with no denominator cannot be judged: four gaps means something different against an enumeration of
twelve than against one of two hundred.

**It decides nothing.** Its output is candidate gaps for a human at the review gate, and `confidence`
travels with each so a reviewer can start where the evidence is strongest.

**An empty answer is not an answer.** A reply with no `items` list used to be read as an empty
enumeration: zero gaps, the gap filler skipped, every step ok. So did an empty list against a corpus
that holds cards, which is the specialists finding vocabulary in a chapter this reader then says has
none. `readEnumeration` treats both the way `runRole` treats a reply that does not parse: the same
prompt is sent once more, and a second such reply stops the phase with both replies in the unit's
`agent-logs/`. Zero gaps from a real enumeration is still the answer to hope for. The phase passes
the adversary the corpus's size, a number, for that one check; it never reaches the prompt.

### Phase 2 roles, and the vocabulary rule they are all held to

Phase 2 runs **after** the base corpus review, so every extras role is fed vocabulary a human has
already approved. Its job is to show those words at work, never to teach new ones.

**Every word a produced sentence uses must already be taught**, from this chapter's approved base
unit or an earlier lesson. v1 calls this the rule most likely to be broken and the most damaging when
it is, because a sentence built on an untaught word cannot be studied and sits in the deck looking
finished.

`src/agents/extrasVocabulary.js` checks it mechanically rather than trusting the prompt. Three
prompts will state the rule and three models will mostly follow it, and "mostly" is the problem: the
violation is invisible at review, because a sentence using one unfamiliar word reads perfectly well
to anyone who knows the language.

The check is **coverage, not parsing**: walk the sentence marking every character a taught form
accounts for, and report the residue. `これはとけいです` against a set holding これ/は/です/ペン
leaves `とけい`, which is a finding a person can act on.

It is a **report, never a filter**. Substring containment over a space-free script cannot be certain,
so a silent drop would remove a good sentence for a bad reason and say nothing about it.

**"Taught" is judged on the word, not on its exact inflected form.** The vocabulary lists a role is
handed (`vocabularyForPrompt`) hold each word in the form it was carded in, so a verb carded only in
the present is absent from them in the past even when the past tense was taught lessons earlier. The
rule that a taught word in a taught inflection counts as taught lives in `docs/card-rules-shared.md`,
because every card-writing pass reads these lists, and each miner's prompt points at it. It was
written after Busy People Lesson 23's example-sentence miner declined the book's own example
`たなかさんには あいましたが、やまださんには あいませんでした` (Tanaka-san ni wa aimashita ga, Yamada-san
ni wa aimasen deshita: "I met Tanaka-san, but not Yamada-san") as needing an untaught past tense, and
every card for the chapter's contrast rule was lost with it.

**Grammar is held to the same rule as words.** The example-sentence miner, the inventive author and
the gap author are each told that a sentence uses only grammar frames its chapter or an earlier one
teaches, and that a frame counts as taught only when something the prompt gives them uses it: the
chapter, the base cards, the earlier lessons. For the miner the book's own Key Sentences and grammar
examples settle it, and the test falls on dialogue lines. The named example is the frame that slips in most
easily, a verb clause modifying a noun, as in ははがくれるおかし (haha ga kureru okashi, "the sweets
my mother gives me"). The prompts used to say that frame "is not taught in this book". That was true
of Busy People Book 1 and is false of Book 2, whose Lesson 12 teaches it, and a standing prompt must
not assert what a particular book teaches. The cross-lesson note pass has the matching rule for
notes: a note explains a word only with words the learner has met, or glosses what it introduces.

**The rule is checked again after the fact, on the finished deck.** The extras roles' own report
only sees one run's output, and the additions pathway (class-note retrofits) runs no such step at
all. Preflight's `untaught-words` check (ACK, `src/audit/checks/untaughtWords.js`) runs the same
`findUnteachable` coverage over every `aiSuggested` or `addition` card in a collection, against what
the book has taught by that card's unit in book position (`loadEarlierTaughtItems`). A word the
card's note glosses is reported by the INFO check `untaught-words-glossed` instead, since that is
ruling 5's default fix already applied.

Containment has one blind spot that cost a real card: a piece "seen inside an earlier card" counts
as met, and in kana that can be an unrelated word. Two class-notes sentences in Lesson 9 used おきます
("get up") with no card anywhere, and passed, because おき is inside おおきい ("big"). So verbs are
also found by their endings (`src/cards/uncardedVerbs.js`), walking ます, てください, ないで or まえに
back to the ます entry and looking that up exactly. kuromoji was tried first and rejected: with no
kanji it cannot find word boundaries, and over Busy People it reported 445 fragments. Nouns have no
ending to walk back from, so they stay with containment.

#### The inventive author (F5), the only capped role

It writes practice the book does not supply, and it is the only phase-2 role with a ceiling:
`allowanceFor(priorCount)` is 20% of what the other roles produced, rounded up.

The miners are uncapped because they mine. If the book prints a sentence, that is a fact about the
chapter and there is no reason to stop at any number. This role invents, and an inventive role with
no ceiling is how a unit fills with padding: another sentence is always possible, each looks
reasonable alone, and the unit ends up twice the size with no more teaching in it.

**It runs last**, and is given every sentence the other roles produced, so it can tell "this context
is missing" from "I have not seen it yet". Running it earlier would make its allowance a guess and
its duplicate-avoidance impossible.

**The cap is enforced, not requested.** `assertWithinAllowance` refuses a response that exceeds it
rather than trimming, because trimming would hide a role ignoring its brief and would make the module
choose which cards to drop, which is a content judgement it has no basis for. Returning fewer is fine
and often correct.

Two things are reported rather than refused, both because they are judgements: a sentence that
**reinvents** one the miners already produced (matched on the reconciler's own key, so this cannot
disagree with the merge that follows), and a sentence using an **untaught word**. This role is the
likeliest to slip there, since it writes freely rather than copying and a natural sentence is exactly
where an untaught word gets in. A **reinvented** sentence also counts a base card repeated as it
stands, matched on the target alone since a re-carded one tends to come back with a shorter gloss.

**It sees the base unit as cards, not a word list.** `baseCardsForPrompt` passes each approved base
card with its scene and hint, and the prompt says they are already in the deck. Shown only the bare
vocabulary list the other roles get, it read a missing scene as a gap: on Casual Style 2 it spent four
of its five slots re-carding base replies, and the duplicate check cut all four.

Every item must carry a `why`: what a learner gets from it that the existing sentences do not give
them. A sentence that cannot be justified in one line is one that should not have been written, and
writing the line is the cheapest way to find that out.

`ALLOWANCE_SHARE` is a named constant, because 20% is a dial rather than a law and it is the first
number to tune if extras units come out thin or bloated.

#### The gap author (F4), and why its holes are counted

The three miners work from what the chapter contains. The gap author works from what the lesson's
own cards are **missing**, and the difference is that the holes are found by arithmetic
(`src/agents/coverageGaps.js`) rather than by a model's sense of what feels thin.

That matters because a role asked "what is this unit missing" answers from impression and produces
plausible work with no relationship to the deck's actual shape. Handed a computed list, it writes
against evidence. Same scripts-supply-agents-judge split as everywhere else, with arithmetic as the
raw material.

Two sources are computed, one is supplied:

- **`neverUsed`**: `findTaughtNeverUsed` reports a word the lesson teaches and then uses in nothing longer.
  Every card counts as a place a word gets used, but only a **base** card can be reported (`gapIds`).
  Without that, a miner's own two-word reply was shorter than the lesson's median, contained in
  nothing, and came back as an unused word: Lesson 24 handed the gap author ten of them.
- **`underExampled`**: function words with fewer than three sentences showing them at work.
  Counting is the honest test: `の` once had ten examples in this deck and all ten were the same
  `[company]の[person]` shape, so presence was never the question.
- **`paradigm`**: deliberately **not** computed. A grid's spec is hand-authored per chapter because
  knowing which paradigm a chapter teaches is a judgement, not a count. With no spec it reports
  `null` rather than `[]`, because "nobody checked" and "nothing missing" are different answers.

`assertGapsAddressed` refuses a response that leaves a computed gap unmentioned. `unfillable` is a
correct outcome: a hole that cannot be closed without an untaught word must stay open, since filling
it with one turns one gap into two.

A lesson with no gaps costs **no model call at all**, which is the common case for a well-covered
chapter and should not be paid for.

#### The line between the two miners

**The exercise miner mines what the book PRINTS; the fill-in-the-blank miner expands what the book
IMPLIES.** A worked `e.g.` line is a sentence the author wrote, so mining it is a fact about the
chapter and that role is unbounded. A frame with six fillers beside it is a recipe for six sentences
the author did not write, so how many deserve a card is a judgement, and that role is capped at three
per frame.

Drawing that line late cost a near-duplicate: the exercise miner's first prompt claimed substitutions
too, which would have produced the same sentences twice under two role names and made the provenance
meaningless. The prompts now name each other's territory.

Two exceptions the cap never applies to, both learned by getting it wrong in v1: an **irregular** form
is kept whatever the cap says, because sampling is for cells a learner can derive and an irregular is
by definition the one they cannot; and a **distinct derivation** is not a repeat, since
`かいます→かう`, `のみます→のむ` and `かえります→かえる` are three row shapes rather than one.

#### Unresolved slots are refused, not reported

Everything else in this pipeline reports and lets a human decide, because most judgements are
genuinely close. This one is not. A target still holding `___`, an empty full-width paren or a bare
`〜` cannot be studied by anyone in any context, so there is nothing for a reviewer to weigh, and
`assertNoUnresolvedSlots` throws at parse time rather than adding a card whose only future is
deletion. An ellipsis is a slot only with words after it: one that ends the sentence is speech
trailing off, which Busy People Lesson 16 teaches as the polite way to decline
(`にちようびは ちょっと…`).

`frameYield` records what each frame offered against what it kept, so "this chapter was thin" and
"this role capped hard" are told apart by reading rather than guessing.

#### The exercise miner (F1)

Turns drills and worked examples into complete sentences, and accounts for **every numbered exercise
block**. One chapter's read once stopped at Exercise V of VIII with two blocks never seen, one of
which held the only use of two words in the whole book.

`skipped` is a first-class part of its answer rather than an apology. A drill needing a word neither
list teaches must be skipped, and naming which and why is how a reviewer tells "this chapter had less
in it" apart from "this role quietly lowered its standards". A block may be accounted for by either
list, so skipping is never indistinguishable from never arriving.

Its blocks come only from the book's `numberedBlockMarkers`, and with no blocks it makes no model
call. That step is recorded as `skipped` with the reason, never as `ok` with zero in and zero out,
which is how it read for a chapter with no exercises and for a book whose exercises the config did
not describe. When the chapter has no blocks but prints exercise headings anyway
(`findExerciseHeadings`), the reason opens with `NOTE:` and says how many, and that the miner did not
run. It is a note in the run report and in the notes `build-extras.mjs` prints, not a problem that
fails the phase. On the eight Book 1 units built this way the exercise miner alone supplied 121 of
669 extras cards, so the note is worth acting on: add a marker to the book's `book.json` and rebuild.

#### How the two miners match the names they account for

The exercise miner accounts for block labels and the example-sentence miner for section titles, and
both compare what came back on `sectionTitleKey` (`src/corpus/chapterOutline.js`), as the chapter
reader and the reading agents do. A title round-trips through a model with differences that say
nothing about whether it was read: the parser leaves a space where each furigana reading was, and
curly quotes come back straight. Busy People Book 2 has headings like
`“Going somewhere to do something” 「 ~ に 行 きます」` (ni ikimasu, "go to do"), which has both, and
an exact match refused the example-sentence miner's whole reply over it.

A name the chapter repeats is listed once and accounted for once (`distinctTitles`). Book 2 prints
"VOCABULARY" seven to nine times a chapter, and a list that repeats a title under the rule "every
listed section appears exactly once" has no honest answer. Collapsing is the right reading for these
two roles because the headings a chapter repeats are boxes they take nothing from. The chapter
reader is different and still counts occurrences.

### Alternate readings are split in code, before the merge

A cell like `ゼロ ／ れい` teaches two readings. The first live shadow run showed both ways of
getting that wrong at once: some roles emitted the raw cell as a **target** (four of them, and a
target holding two readings is not a word), while others recorded the second reading as a **note** on
the first, so no card taught it either. Both are the same v1 miss arriving by different routes, from
roles whose prompts warn about it explicitly.

`expandAlternates` splits them, and it lives in code rather than a prompt because splitting a cell on
a separator is not a judgement. It runs **before** the merge, which is what makes the halves join up:
one role's `ゼロ／れい` becomes `ゼロ` and `れい`, and that `ゼロ` then merges with the bare `ゼロ`
another role found rather than shipping as a third card.

Each half carries a note naming its sibling, because two cards glossed "Zero" with nothing else
separating them is precisely the collision the deck's cue rules exist for.

Verified against the real agent output kept from the shadow run, at no cost: 83 items became 87,
`れい`, `し`, `しち` and `く` all appear as entries, and no target contains a separator.

### The union reconciler: union for existence, never a vote

`src/cards/unionReconciler.js` merges the three phase-1 roles into one candidate corpus. Nothing in
it decides an item is wrong. It decides only when two candidates are **the same item**, and what the
merged version should say.

**An item only one role found is kept.** That is the entire reason three roles exist: a majority vote
would delete exactly the singletons, and in a recall task the minority report is what you want. In
this deck, `テニス` was lost for appearing only in a drill's cue and `れい` only in a chart, and both
are singletons.

**The match key is target AND gloss together, not target alone.** Two roles finding `はし` may have
found one word glossed twice, or two senses sharing a spelling: bridge and chopsticks. v1's duplicate
check already says roughly a third of same-target groups are cards that should stay. So same target
with a different gloss stays two items and is reported in `senseCollisions` for the reviewer, because
a rule cannot tell those apart and a deleted sense is invisible.

**A role that found only half the key folds into the role that found both.** The image specialist
reading `れい` off a chart with no gloss is agreeing with the table specialist that glossed it, not
describing something else.

Two smaller guarantees: the richer record wins the fields so information is never lost to a tie-break
(and the thinner role is still credited), and ids are made unique on merge, because a card id becomes
an Anki note GUID and a duplicate makes the package build refuse outright, which used to surface only
at **Mark done**, after both reviews were signed off.

It also makes two repairs so a stray agent answer cannot fail the corpus write after every paid
step has run. A field the corpus schema has no home for (`fromTable`, `foundIn`) is dropped and
listed in `droppedFields`. A `category` that is not on the list becomes `Other` and is listed in
`recategorized` with what the agent wrote. Both show up in the reconcile step's reason line in
`run-report.json`. The second exists because Lesson 20's inventive author wrote "Daily Life" with the
list in its prompt, and `prepare` then died on the schema. Both phases call the same function, so
this covers phase 1 and phase 2.

**The gap filler's cards get the same repairs** (`normalizeForCorpus`, the per-item half of
`reconcile`). They join the corpus after the merge and used to be pushed on as written, so they
missed all three: the category repair, the dropped fields, and the id made unique against the cards
already there. The filler is shown the corpus's targets and English but not its ids, so a reused id
is easy, and it was caught nowhere. What was repaired is on the `gap-filler` step's reason line.

`agreement` is recorded as evidence for the review gate, never applied as a threshold in code.

### The image specialist, and why the dull verdicts are kept

`src/agents/imageSpecialist.js` opens every image a chapter references and says what each one is,
transcribing the ones that carry teaching content. It is the **only** pass that looks: every text
pass in this pipeline is blind to a chart that was drawn rather than marked up, and an `<img>` tag's
`alt` is usually empty even when the picture is the whole lesson.

The failure being closed is not "the model judged an image wrongly", it is "nobody looked and the
output says nothing about it". So every image it was given must carry a verdict, decorative ones
included. An image the first response skipped is asked about again, on its own, and the first
response is kept; only an image still unjudged after that second ask makes
`assertImagesAccountedFor` stop the chapter. It reuses `unaccountedImages` from the storage module so
the check and the artifact cannot drift apart on what "accounted for" means.

Two guards worth knowing:

- **An image absent from disk is forced to `unreadable`**, whatever the response claims. A file that
  does not exist cannot have been opened, so a `decorative` verdict for it is a statement about a
  picture nobody saw.
- **The prompt tells the role that a file it did not open must take `unreadable`.** Deciding a
  picture was decorative without opening it is precisely the failure here, and from the outside it is
  indistinguishable from having looked.

### The chapter reader, and why it overlaps the table specialist

`src/agents/chapterReader.js` reads the whole bounded chapter and returns vocabulary found anywhere,
independent of markup. Its results are **unioned** with the table specialist's rather than either
deferring to the other.

The overlap is the design, not waste. A role reasoning from structure has a blind spot shaped like
that structure, and no EPUB is reliably consistent. What only this role can find is the word taught
somewhere a table is not: in a note, a caption, or a drill's cue. Two words were once dropped from a
lesson on the reasoning that scaffolding is mechanical, and turned out to be carded nowhere in the
entire book.

**Its accountability unit is the section, because its failure mode is a short read.** A chapter you
stopped reading looks exactly like a chapter that ended. One lesson's read stopped at line 780 of
942, two exercises were never seen, and one held the only use of `みなみぐち` and `しんじゅく` in
the whole book. So the role returns a line per heading and `assertSectionsAccountedFor` rejects a
response that does not, in either direction.

Two answers it is explicitly allowed to give, so that honesty is cheaper than silence:
`contributed: 0` with a reason (a listening drill whose answers live in a separate download), and
`read: false` (`unreadSections` surfaces those rather than burying them).

Headings are matched by title **and count**, since a chapter may legitimately print `EXERCISES`
twice and demanding unique titles would make an honest response unrepresentable.

### The table specialist, and why it must account for every table

`src/agents/tableSpecialist.js` is fed the raw dump from `parseTables` and returns two things: the
entries it read, and **a verdict for every table it was shown** (`vocabulary`, `paradigm`,
`reference`, `example`, `layout`, `unreadable`).

The second half is not bookkeeping. The failure this role replaces was a CSS-class selector that, on
a book marking tables any other way, matched nothing and reported the chapter's vocabulary fully
covered. So a table nobody judged and a table holding nothing have to be distinguishable in the
output, or the same silence returns wearing a model's name.

`assertAccountedFor` enforces it: a response missing a verdict for any table it was given is
**rejected rather than merged**, as is a table given two different verdicts, or a verdict outside the
fixed set. The prompt states the rule and the code checks it, because a rule stated only in a prompt
holds until the day it does not.

Two slips are dropped and reported instead of refused, because neither hides a table nobody judged
and refusing the reply over either discards every item the specialist extracted. A verdict for a
table that was never sent goes to `unaskedFor`. The same verdict given twice for one table is
collapsed to the first and the table's index goes to `repeated`. Both lists are in
`candidates/tables.json`.

Three things the prompt is explicit about, each from a real miss in this deck:

- **A headword is not always in column 0.** The numbers chart prints the digit first and the reading
  second.
- **One cell can hold two entries.** `ゼロ ／ れい` teaches two readings; `ゼロ` and `よん` are
  carded in this deck and `れい`, `し`, `しち`, `く` appear on no card at all.
- **Hints are orientation, not instructions.** Where a hint disagrees with the table in front of it,
  the table wins and the role says so in that table's `reason`.

Items are stamped `producedBy`, which is what lets the as-generated snapshot attribute a reviewer's
later correction back to the role that caused it.

`src/agents/runRole.js` is the one place a role's pinning is applied. It deliberately has **no family
fallback**: v1's families group passes that share a blast radius, and v2's roles do not share one, so
a single knob moving both the adversary and what it checks would undo the ranking the registry
asserts.

It is also where an unusable reply gets its one retry. Every role answers with a JSON object, so a
reply that `extractJsonObjectText` cannot turn into one is requested again once, and a second bad
reply goes back to the caller unchanged, to fail at its parse as before.

### Numbered blocks come from the book's own markers

`chapterOutline` reports a chapter's numbered runs (`EXERCISES: 8 block(s) — I … VIII`) and names
any hole in them, because a gap is a block nobody read. Those markers used to be a literal
`(enum|wnum)` regex mapped to two hardcoded labels. They now come from `book.json`'s
`hints.numberedBlockMarkers`, so a publisher that numbers its blocks differently is describable
rather than unsupported.

A marker takes one of two forms. `{ "filenamePrefix": "enum", "label": "EXERCISES" }` is a block
headed by a roman-numeral image (`enum-VII.jpg`). `{ "headingText": "EXERCISE", "label": "EXERCISE" }`
is a block headed by printed words and a number (`EXERCISE 3`, `PRACTICE IV`). The text form matches
any element whose whole text is those words and a number, heading tag or not, because Japanese for
Busy People Book 2 prints 36 of its 63 lesson exercise headings as `<h3>` and the other 27 as a
styled `<div><p>`. The words are matched as the book prints them, case included. A run numbered in
digits has its holes reported in digits.

**A book with no markers gets no checklist, and the script says so in words.** That distinction is
the whole reason this signal was demoted to a bonus in the first place: an empty result must read as
"this book does not number things", never "there is nothing to read here". The completeness
guarantee is the file bounds, which are universal; the checklist is a bonus this publisher happens
to make possible.

While making it configurable, a silent ceiling came out with it. The roman numerals were a literal
array stopping at `XIV`, so on a book numbering fifteen or more blocks the expected run could never
contain `XV` and a missing `XV` was invisible **in the check written to make a missed block
visible**. They are computed now, and there is no ceiling.

### Image verdicts are persisted, whatever the verdict is

`src/agents/imageVerdicts.js` records what the image specialist concluded about **every** image a
chapter references, and `unaccountedImages` reports the ones carrying no verdict at all.

That last function is the check. v1 already required the extraction model to report which images it
opened, and `diffImageCoverage` already computed which were never accounted for. Both work. Then
`epubLlmCorpus.js` destructures the result down to `{ items }`, so after a build a grammar table the
model skipped and a chapter that never had one produce byte-identical output. Publishers put exactly
the grid-shaped content that carries a paradigm into pictures, which is what makes that the sharpest
silent failure in the pipeline.

Two distinctions the vocabulary keeps apart:

- **`decorative` is worth recording.** The point is not to keep the interesting verdicts. What makes
  the failure invisible is an image with no entry, and that is only detectable when the
  uninteresting ones are present too.
- **`unreadable` is a verdict, not an error.** An image the specialist could not open or could not
  make sense of is a real state, and separating it from `decorative` is what stops "looked and could
  not tell" being filed as "looked and it was nothing". It is the one verdict that should make a
  human look.

An unknown verdict string is refused at write time rather than sorting as not-content-bearing, which
would quietly reintroduce the failure.

The file is read again in phase 2: the `figures` step hands the content-bearing transcriptions to the
extras miners, so a drill cued only by pictures is answerable (see "Phase 2 as one ordered script").

### Dumping a chapter's tables, so a script never decides which are vocabulary

`node scripts/chapter-tables.mjs <runDir> | <epubHash> <n>` prints **every** `<table>` a chapter
contains (`src/corpus/chapterTables.js`), with its class, row and column counts, and cell text.
Which of them are vocabulary is a judgement, and this script does not make it.

It replaces a selector that made that judgement badly. `vocabCoverage` found vocabulary blocks by
matching `<table class="voca">`, and on chapter file 15 of the only book in the library that sees 6
tables and misses 3:

| table | class        | what it holds                                      |
| ----- | ------------ | -------------------------------------------------- |
| 4     | `tab1 FS-95` | the numbers chart, `0 ゼロ／れい` and `4 よん／し` |
| 1     | `tab1 FS-95` | the です / でした paradigm                         |
| 2     | (none)       | `これは わたしの ペンです。` and its gloss         |

The readings in that first row (`れい`, `し`, `しち`, `く`) are the target of no card anywhere in
the deck. On a different publisher the same selector matches nothing at all and the coverage check
reports zero misses, which reads exactly like a fully carded chapter.

**A book hint annotates; it never filters.** Where `book.json`'s `hints.vocabularyTableClass` is
set, a matching table is flagged, and nothing is ever removed for failing to match: the failure mode
of a hint is that it is out of date, and the table it missed is the one that mattered. A book with
no hint gets `hintMatch: null`, meaning "not asked", which is deliberately distinct from `false`.

`columnCounts` is a list rather than a number because raggedness is signal: a vocabulary block whose
rows are mostly two cells with a few threes usually means indented sub-entries.

### A phase reports what it produced, and the check is the file

Each phase script writes a `run-report.json` into the unit dir
(`src/agents/runReport.js`): one entry per step, with its status, role, model, effort, duration,
counts and the artifact it produced. `verifyRun` then checks the report **against the files**, and
that is what the main thread reads. Never the log.

The report is written once, by `finishRun`, after the last step. A phase that throws partway leaves
no report at all, and `finishedRun` reads that absence as "this phase did not finish".

**An ok step that carries a reason is a note**, and `assemble`, `build-base` and `build-extras`
print the notes. That is how three lists that were only ever written to candidate files get read:
the gaps the filler neither filled nor declined (`unfilled`), and the groups or candidates each
deduplicator returned no usable verdict for (`unaccounted`). When one is not empty its count is the
step's reason. None of them fails the run.

The distinction matters because a log is prose a step writes about itself, and a step that skipped
its work writes the same prose as one that did it. A report is a set of claims each naming a file.

What separates "found nothing" from "never ran" is shape, not counts: **a declared artifact must
exist even when it holds an empty list.** A missing file is a problem and blocks the review
handover; an empty list is a note for a person. A failed step must carry a reason, and a
non-terminal status is refused when it is recorded rather than surfacing as a puzzle afterwards.

### The as-generated snapshot, and why it comes first

`as-generated.json` (`src/agents/snapshot.js`) is the corpus exactly as the agents produced it,
before any human touched it. The learning pass diffs it against what the reviewer approved, so every
edit and exclusion becomes feedback on the role that caused it.

It is written **once**: `writeSnapshot` refuses to overwrite, and the dashboard never imports the
module, so a review cannot rebase its own baseline. A re-run that overwrote it would report that the
reviewer changed nothing.

Provenance lives here rather than on the card, because "which role produced this" is a fact about
the build and the card schema is a contract with a live Anki collection. It maps an id to a **list**
of roles, since the phase-1 roles deliberately overlap and are unioned. An item nobody claimed
reports nobody rather than a guess.

The file is build scratch and stays out of git under `.gitignore`'s existing `/output/**` rule.

### v2 agent roles are pinned in a registry, and a missing pin fails the build

`src/agents/roles.js` declares every v2 agent role with its own `model`, `effort` and `timeoutMs`.
It exists because the operator thread runs Opus 5 and an agent that does not state a model inherits
whatever spawned it, so an unpinned role silently bills Opus rates for work Sonnet does well and
nothing in the output says so. Pinning is the whole reason running this work in scripts is cheaper
than doing it in the operator's own context, so it is enforced rather than remembered:
`test/agents/roles.test.js` fails the build for a role missing a model, an effort or a timeout.

Two further invariants the same test pins:

- **A verification role outranks what it verifies.** A role that checks others declares
  `checks: [...]`, and must be pinned strictly above every id it names, ordered by `MODEL_RANK`.
  Noticing that something is absent is harder than producing it, and a checker drawn from the same
  family as its generator is biased toward approving it. Getting this backwards would leave the
  pipeline looking fully verified while the verification was its weakest link.
- **Every model a role names is ranked.** An unranked model fails rather than sorting as unknown, so
  adding a model is the deliberate act of saying where it sits.

Overrides go through `ANKI_BUILDER_<SCOPE>_MODEL` / `_EFFORT` / `_TIMEOUT_MS` and resolve through
the same `resolvePinning` the v1 passes use, so there is one resolution order in the codebase rather
than two. A role's own declaration is the floor, never a fallback for a missing one, and a caller
cannot upgrade a role for a single run.

The thirteen v1 passes below still declare their pinning at their call sites and are deliberately
not migrated into the registry: Stages D to F of the v2 plan rewrite them, so moving them first
would be work thrown away.

Every `claude -p` call in the pipeline goes through `runClaudeWithPrompt` (`src/util/runClaude.js`):
prompt on stdin, a hard timeout, one retry. What differs per pass is the **pinning** — model, effort
and timeout — and each pass now has its own knobs rather than sharing one with a pass whose blast
radius is nothing like it. Chapter extraction, whose misses are silent and unrecoverable, used to
share a knob with the pedagogical sort, which is a permutation that is checked mechanically and fails
open.

The one retry waits five seconds before it spawns again (`ANKI_BUILDER_LLM_RETRY_DELAY_MS` changes
that), because the failures it exists for are still in force a moment later. A quota refusal is
never retried and never waits.

Resolution order, most specific wins:

```
ANKI_BUILDER_<PASS>_MODEL   →  ANKI_BUILDER_<FAMILY>_MODEL   →  ANKI_BUILDER_LLM_MODEL
ANKI_BUILDER_<PASS>_EFFORT  →  ANKI_BUILDER_<FAMILY>_EFFORT  →  ANKI_BUILDER_LLM_EFFORT
ANKI_BUILDER_<PASS>_TIMEOUT_MS → ANKI_BUILDER_<FAMILY>_TIMEOUT_MS → ANKI_BUILDER_LLM_TIMEOUT_MS
```

…then the pass's own built-in default, then Sonnet / medium / 10 minutes. The two family prefixes
(`ANKI_BUILDER_EPUB_LLM`, `ANKI_BUILDER_TRANSLATE`) still work exactly as before, so anything you
already set keeps moving the passes it always moved.

**The timeout travels with the scope, and that is load-bearing.** Effort and wall clock are the same
decision. Raising a slow agentic pass to `high` under a shared 10-minute ceiling does not buy quality,
it buys a hard mid-pass abort with a misleading error, after the money is spent.

**An override cannot quietly invert a checker.** The tables are tested to keep every checking pass
above what it checks, but the environment is not a table: `ANKI_BUILDER_LLM_MODEL=claude-sonnet-5`
moves every pass at once and leaves 14 checkers on the same footing as the passes they check, and
`ANKI_BUILDER_LLM_EFFORT=medium` alone does it to the coverage adversary. So every pin table
registers itself with the runner (`registerPinFamily`), and before a process's first model call the
runner resolves every registered pin under the current environment and refuses to start if any
checker would be at or below what it checks (`pinOrderProblems` in `src/util/runClaude.js`, ranked
by `src/util/modelRank.js`). `ANKI_BUILDER_ALLOW_PIN_INVERSION=1` turns the refusal into a warning
for a deliberate cheap run. The remaster's passes use the scopes `ANKI_BUILDER_REMASTER_OUTLINE`,
`_TRANSCRIBE` and `_SETTLE`, with no family prefix.

| pass                | module                              | prompt                                   | model / effort              | env scope                      | batched?                                        | typical wall clock |
| ------------------- | ----------------------------------- | ---------------------------------------- | --------------------------- | ------------------------------ | ----------------------------------------------- | ------------------ |
| chapter extraction  | `src/corpus/epubLlmExtract.js`      | `docs/epub-extraction-prompt.md`         | sonnet / **high**, 25 min   | `ANKI_BUILDER_EXTRACT`         | no — one call per chapter                       | 4-8 min            |
| book conventions    | `src/corpus/epubBookConventions.js` | `docs/epub-book-conventions-prompt.md`   | sonnet / medium, 15 min     | `ANKI_BUILDER_CONVENTIONS`     | **yes** — chapter ranges, merged                | 3-6 min per batch  |
| taught index        | `src/corpus/epubTaughtIndex.js`     | `docs/epub-taught-index-prompt.md`       | sonnet / medium, 15 min     | `ANKI_BUILDER_TAUGHT_INDEX`    | no — once per book, and only when asked for     | 3-8 min            |
| forward flags       | `src/corpus/epubForwardFlags.js`    | `docs/epub-forward-flag-index-prompt.md` | sonnet / medium, 10 min     | `ANKI_BUILDER_FORWARD_FLAGS`   | no                                              | 30-90 s            |
| pedagogical sort    | `src/corpus/pedagogicalSort.js`     | `docs/pedagogical-sort-prompt.md`        | sonnet / medium, 10 min     | `ANKI_BUILDER_SORT`            | no                                              | 30-90 s            |
| fill-in-the-blank   | `src/cards/fillInBlank.js`          | `docs/fill-in-blank-prompt.md`           | sonnet / medium, 10 min     | `ANKI_BUILDER_FILL_BLANK`      | no                                              | 1-3 min            |
| translation         | `src/translate/index.js`            | `docs/translate-*-prompt.md` (three)     | sonnet / medium, 10 min     | `ANKI_BUILDER_TRANSLATE`       | one call per group; retry halves the failed set | 1-4 min            |
| romanization eval   | `src/translate/romanizationEval.js` | `docs/romanization-prompt.md`            | sonnet / medium, 10 min     | `ANKI_BUILDER_ROMANIZATION`    | yes                                             | 30-90 s            |
| category assignment | `src/corpus/lessonCorpus.js`        | inline                                   | sonnet / medium, 10 min     | `ANKI_BUILDER_CATEGORIZE`      | yes                                             | 20-60 s            |
| semantic de-dup     | `src/cards/semanticDedup.js`        | `docs/semantic-dedup-prompt.md`          | sonnet / medium, 10 min     | `ANKI_BUILDER_DEDUP`           | no                                              | 30-90 s            |
| number readings     | `src/cards/numberReadings.js`       | `docs/number-reading-prompt.md`          | sonnet / medium, 10 min     | `ANKI_BUILDER_NUMBER_READINGS` | no                                              | 20-60 s            |
| cross-lesson notes  | `src/cards/crossLessonNotes.js`     | `docs/cross-lesson-note-prompt.md`       | sonnet / medium, **20 min** | `ANKI_BUILDER_CROSS_LESSON`    | no — one call, prompt grows with book progress  | 2-6 min            |
| kanji orthography   | `src/audio/kanjiOrthography.js`     | inline                                   | sonnet / medium, 10 min     | `ANKI_BUILDER_KANJI`           | no — per card, on demand                        | 5-15 s             |

Family fallbacks: everything in the first six rows also honors `ANKI_BUILDER_EPUB_LLM_*`; everything
in the last seven also honors `ANKI_BUILDER_TRANSLATE_*`.

Two of those defaults are deliberate departures from Sonnet-medium-10-minutes:

- **Extraction runs at `high`.** It is the only pass whose failure is both silent and unrecoverable,
  and it is agentic — the model reads the chapter file itself, against several competing inclusion
  rules, which is exactly where effort buys reading discipline. Its ceiling goes to 25 minutes to
  match: a measured live run of one mid-book chapter at medium already took over four minutes.
- **The conventions pass is batched.** It used to hand the model all 57 chapter files in one call
  under a 10-minute cap and then self-certify ("All 57 chapter files were read in full") with no
  partial-progress path — the silent-degradation signature, in the artifact that then steers every
  chapter extraction. It now runs over chapter ranges and merges, and each batch has to quote a
  per-chapter anchor that is verified against the cached file (see below).

## Per-pass eval fixtures

**What these cover today.** Five passes that predate the v2 phases: the single-pass chapter
extraction (`assemble --extraction v1`), the forward-flag review, the pedagogical sort, lesson-word
categories, and the fill-in-the-blank semantic de-dup. Only `extraction` has a recording, made on
2026-08-14, so the other four run with `--live` or not at all.

**What they do not cover.** No v2 agent role (`src/agents/roles.js`) has a fixture, whether a
specialist, a miner, an author, a deduplicator, the coverage adversary or the final review. The check
for a phase role's prompt, or for a rule in `docs/card-rules-shared.md`, is
`node scripts/shadow-run.mjs` (see
[Shadow-running phase 1](#shadow-running-phase-1-against-a-corpus-a-human-already-reviewed)): after
the edit, run it over a reviewed unit and read what it now misses and what it now adds (`--extras`
runs phase 2 as well). It spends agent calls, so `--dry` first, and it reads Busy People Book 1 only
(the path is fixed in the script). The final review and the reading roles have no such check.

Every prompt in `docs/` is edited by hand. Chapter extraction is the worst case: an item the prompt
stops picking up is never seen by anyone again, so a narrowed rule or a reworded precedence line can
cost a whole class of cards and leave no trace downstream. The fixtures exist so that an edit to one
of the five prompts above is an **observed** change rather than a plausible one.

```sh
node scripts/eval-pass.mjs --list                    # what fixtures exist and what each one reads
node scripts/eval-pass.mjs extraction                # offline: replay a recorded response, spend nothing
node scripts/eval-pass.mjs extraction --live         # against the real model, at the pass's own pinning
node scripts/eval-pass.mjs extraction --live --save  # ... and store the response as the new recording
```

The before/after workflow around a prompt edit:

```sh
node scripts/eval-pass.mjs extraction --live > /tmp/before.txt
$EDITOR docs/epub-extraction-prompt.md
node scripts/eval-pass.mjs extraction --live > /tmp/after.txt
diff /tmp/before.txt /tmp/after.txt
```

| fixture         | pass                            | module                           | input                                                                 | reference                                                           |
| --------------- | ------------------------------- | -------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `extraction`    | chapter extraction              | `src/corpus/epubLlmExtract.js`   | `test/fixtures/evals/chapters/25.xhtml` + the book's `conventions.md` | the reviewed `corpora/25.json`, minus the drills a later pass mined |
| `forward-flags` | premature-item review           | `src/corpus/epubForwardFlags.js` | the same chapter's items + `taught-index.json`                        | the items the reviewer left flagged `uncertain`                     |
| `sort`          | pedagogical sort                | `src/corpus/pedagogicalSort.js`  | those items in a fixed shuffle                                        | the reviewed order of `corpora/25.json`                             |
| `categories`    | lesson-word category assignment | `src/corpus/lessonCorpus.js`     | the English glosses only                                              | the reviewed category on each item                                  |
| `dedup`         | semantic de-dup                 | `src/cards/semanticDedup.js`     | `chapter-10/cards.json` with its exclusions undone                    | the practice cards that run excluded                                |

**It never passes or fails.** Extraction is generative: two good runs disagree about a handful of
borderline items, so an exact-match assertion would either sit permanently red or force the prompt to
be tuned toward one historical sample. The output is evidence for a person to read. The exit code
says whether the fixture ran, never whether the result was good.

Some mechanics worth knowing before you add a fixture:

- **The replay seam is `runClaude`, and the recording is the model's raw stdout** — not the parsed
  result. That is what makes the offline mode worth having: a replay still runs the pass's own
  fence-stripping, JSON parse, schema validation and merge logic, so the free run exercises
  everything except the network. A recording with fewer responses than the pass now asks for throws,
  rather than reading as a quiet zero-diff.
- **Matching is by content, never by `id`.** Ids are model-authored slugs that a rewritten prompt
  renames freely, which would report an unchanged chapter as total churn. Items pair on the
  display-normalized `target` first (so editorial spaces or a trailing `。` never split a match), then
  on `english` for the leftovers (so a resolved placeholder still pairs with its reference).
- **The spoken-form field is read under either name** (`ttsText`, and the pre-2026-08 `reading`), so
  a recording or a corpus predating that rename does not diff as a change to every spoken form.
- **CI never spends money.** The suite only ever runs the recorded mode, and `--live` is hard-blocked
  under `node --test` by `assertExternalCallAllowed` (`src/util/testEnv.js`).
- The chapter `.xhtml` under `test/fixtures/evals/chapters/` is committed because the extracted-chapter
  cache is not tracked and a fixture with no input is not a fixture. This is a private repo; see
  a comment at the site that respects it.

## Output layout

When you pass `assemble --output-root <dir>`, every source type lands under its own **reserved
top-level segment** of that root — `epubs/` for books, `courses/` for courses, `templates/` for
templates — so a book slug, a course slug, and a template name can never collide at the root
(`EPUBS_DIR`/`COURSES_DIR`/`TEMPLATES_DIR`, `src/cli/outputPaths.js`).

For an `--epub`-sourced book, artifacts land under `epubs/`, organized by book then by chapter —
instead of an arbitrary flat `--run <dir>` per chapter:

```
output/epubs/<book-slug>/
  .epub-hash                     # binds this slug to one epubHash (collision guard — see
                                  #   resolveBookSlug, src/cli/outputPaths.js)
  book.epub                      # copy of the source EPUB, kept so a later chapter can be built
                                  #   with `--book <slug>` (no need to re-find the original file)
  book.json                      # { title, slug, epubHash, targetLanguage } — written by
                                  #   materializeBookInOutput, read back by listBooks for book
                                  #   discovery (the course.json analogue for books). The
                                  #   language is settled before the write: see "--lang is a
                                  #   language code" below
  chapter-0/corpus.json, cards.json, audio/    # ordinary per-chapter artifacts,
  chapter-1/...                                               #   unchanged in shape
  <book-slug>.apkg               # single merged book-level package (`deck --book-dir`)
```

`chapter-<seq>` is a simple sequential index scoped to that book folder (`0`, `1`, `2`, ...) —
unrelated to the EPUB's own internal spine/chapter numbering (still tracked faithfully inside each
chapter's own `corpus.meta`/`cards.meta`: `epubHash`, `chapterNumber`, `chapterLabel`).
Re-assembling the same `(epubHash, chapterNumber)` pair reuses its existing folder rather than
allocating a new one. A manual `--chapter` source has no identity to organize by, so it keeps
using a plain, freely-named `--run <dir>`.

Every `--epub` assemble also copies the source file to `book.epub` and refreshes `book.json`
(`materializeBookInOutput`), making the book folder a self-contained record. A later chapter can
then be assembled with `--book <slug>` in place of `--epub <path>`: the CLI desugars it to the kept
copy via `resolveBookEpubPath` (preferring `output/epubs/<slug>/book.epub`, falling back to the
local-library copy through `.epub-hash` for a book worked on before this copy existed), then the
flow proceeds identically to `--epub`. `listBooks` enumerates these folders (by `book.json`,
`book.epub`, or the legacy `.epub-hash`) so a caller can offer "pick a previously-worked book".

A `--words`-sourced course (see [`assemble`](#assemble) above) mirrors this exact shape under its
own `courses/` segment — `courses/<course-slug>/lesson-<seq>/` instead of
`epubs/<book-slug>/chapter-<seq>/` — since both sourceTypes need the same "numbered sub-deck of a
bigger merged collection" structure:

```
output/courses/<course-slug>/
  course.json                    # { name, targetLanguage } — written by resolveCourseSlug on
                                  #   first use, read back by loadCourseMeta for deck --book-dir's
                                  #   course-name fallback and by listCourses for course discovery
  lesson-0/corpus.json, cards.json, audio/    # ordinary per-lesson artifacts,
  lesson-1/...                                               #   same shape as a chapter's
  <course-slug>.apkg             # single merged course-level package (`deck --book-dir`)
```

`lesson-<seq>` is likewise a simple sequential folder index, unrelated to the lesson number you
gave `--lesson-number` (tracked faithfully in `corpus.meta.chapterNumber`, reused as-is for a
lesson's number rather than adding a near-duplicate `lessonNumber` field — see the `courseSlug`
comment on `CORPUS_SCHEMA` in `src/model/index.js`). Re-assembling the same `(courseSlug,
lessonNumber)` pair reuses its existing folder rather than allocating a new one, exactly like
`resolveChapterRunDir`.

A `--template`-sourced deck assembled via `assemble --output-root <dir>` lands under a reserved
`templates/` segment, keyed by template name then target language:

```
output/templates/<template-name>/<language>/
  corpus.json, cards.json, audio/    # ordinary per-run artifacts, same shape
  <template>-<lang>.apkg                             # this deck's final package (`deck --run`)
```

Unlike a book or course, a template yields exactly one unit per `(template, language)`, so the
`<language>` folder IS the run directory — there's no `chapter-<seq>`/`lesson-<seq>` level and no
book-level `deck --book-dir` merge (nothing to merge; the `deck --run` output is already final).
The path is a pure deterministic function of `(template, language)` (`resolveTemplateRunDir`), both
segments slugified (`assemble` only ever passes it a language code, so the folder is `ja` or `es`);
re-assembling the same pair reuses the folder via assemble's "corpus.json already
exists — reusing" guard. A template built with a plain `--run <dir>` (no `--output-root`) still
lands wherever you point it, unchanged.

## Deck dashboard (`serve`)

`anki-builder serve` runs a local `node:http` web app (`src/server/index.js`) over the runs under
`output/`. The **home page splits by status at the sub-deck (lesson) level** (`renderDashboard`) into
two sections — **In review** (lessons where `cards.meta.done !== true`, each with a _Review_ action)
and **Built · ready to study** (done lessons → a single **Open** action) — with a deck's lessons
grouped under its heading. A deck with lessons in both states appears (grouped) in **both** sections,
so a finished lesson is never stranded behind an in-progress sibling. Every page shares one chrome
(`pageChrome` in `pages.js`): the full header plus a slim `.topbar` that pins once the header
scrolls out, carrying the back link, the page title, and (editable servers) the **Deliver to Anki**
button. Deliver is global — it pushes every managed deck over AnkiConnect from whichever page you
press it on (`DELIVER_SCRIPT` is class-wired, one flow driving both button instances). In a git
checkout it then commits and pushes the files the dashboard wrote (`src/server/dashboardGit.js`).
Ordinary dashboard writes are attributed by what changed during the request (`record`); the delivery
is attributed by the paths its report names (`recordPaths` with `deliveryWrittenPaths`), because it
runs long enough for something else to edit the checkout. Both the preview and the real run attach
`report.preflight`: the audit's blocking tiers over the served root, run once per request by
`advisoryPreflight` (`src/anki/deliverPreflight.js`) after the deliverer has answered. It is advice
only and can neither refuse nor fail a delivery. There is
**no download action** —
the server is local, so the single group `.apkg` is already on disk. A built lesson's **Open** goes to
the unit-scoped Review view: the audio-review page is a superset of read-only Browse (same cards +
inline players, plus Replace/Generate and Mark done), so it's the one default view — not a
separate Browse. A done lesson opens into the same editable review; done gates delivery, not
editing. Actions are per-lesson and link to the **unit-scoped** views:

- **Browse** — `GET /deck/:type/:id` (whole deck) or `GET /deck/:type/:id/:unit` (one lesson)
  (`renderDeckPage`, `unit` filters `deck.units` to that lesson): a **read-only** look at a deck's
  cards, lessons as collapsible `<details>` sections with an inline `<audio>` per card, in the same
  editorial style as the `view-deck` artifact (shared chrome in `src/review/deckViewChrome.js`). Audio
  is **served over HTTP** from `/media/...` rather than base64-inlined, so a whole deck renders on one
  page with no ~16 MB Artifact ceiling. No editing.
- **Review** — `GET /review/:type/:id` (whole deck) or `GET /review/:type/:id/:unit` (one lesson)
  (`renderReviewPage`): the guided, editable per-stage workflow (see
  [Dashboard editing](#dashboard-editing-the-review-view-review-editable-by-default) below). The
  corpus stage shows English, target and romaji in one table; the audio stage adds players,
  generate/pick and **Mark done**; provenance flags badge on both. An out-of-range `:unit` (no
  matching lesson) 404s.
- **Card faces** — `GET /faces/:type/:id` (whole deck) or `GET /faces/:type/:id/:unit` (one lesson)
  (`renderFacesPage`, linked from the Review lede): every card rendered through the note type's real
  `qfmt`/`afmt` (`src/deck/cardTemplates.js`) and real CSS (`src/deck/cardStyles.js`), against the
  real field mapping (`src/deck/noteFields.js`) — both directions, front and back, flippable per card
  or all at once. This is a **render, not a reimplementation**: `src/deck/cardFacePreview.js` restates
  nothing a template says, so a template edit changes the preview in the same commit, and it shares
  its Mustache subset with the authoring prompts' `{{CARD_FACES}}` block. The three most valuable
  rules in `references/card-authoring-rules.md` (answerable alone, a scene must not leak the answer,
  a hint belongs on the Production front) are all claims about a rendered FRONT, and nothing showed
  that front to anyone before this. **Read-only**: it renders the note type, never pushes it, so it
  is not behind `deliver --allow-model-change`. `[sound:x]` and `<img>` become a chip or a real
  `/media/...` image, and a card whose front renders EMPTY is called out by name (an empty front is
  an empty card, which Anki's Tools → Empty Cards deletes along with its scheduling).

Discovery is pluggable through a **format-adapter registry** (`src/server/adapters/`). Each adapter
(`book`, `course`, `template`) implements `listDecks(outputRoot)`, `loadDeck(outputRoot, id)`, and
`resolveMedia(outputRoot, id, unit, file)`, and is registered in `adapters/index.js`. Books/courses
scan their `chapter-*/`/`lesson-*/` units and order them by `meta.chapterNumber` (not folder seq);
templates have a single unit (the `<lang>` folder). The deck `id` is the slug (books/courses) or
`<template>__<lang>` (templates). **Contract: a new on-disk deck format ⇒ a new adapter module +
registry line** — that one change is what makes the dashboard ingest it. `/media` enforces
path-safety (filename regex + a `realpath`-within-`outputRoot` check) and supports `Range` requests.

### Dashboard editing (the Review view, `/review`, editable by default)

The **Review view** (`renderReviewPage`) surfaces every unit at its **stage**
(`src/server/adapters/stage.js` `detectStage`: `cards.json` with no audio → `corpus`; a card has audio
→ `audio`; `corpus.json` only → `INCOMPLETE`) and renders the stage-appropriate columns + review
controls (the Browse view at `/deck` renders the same units read-only). The badge word IS the stage
name — there is no remapping between what the code calls a stage and what the UI shows. An `INCOMPLETE`
unit renders **read-only** with the command that completes its build, and is bucketed on the home page
under "Not finished" rather than "In review". Beyond the read routes, the server
(`src/server/index.js`) exposes, gated on `editable` (disable all editing with `serve --read-only`):

**Corpus review** (`src/server/adapters/applyCards.js`) — the combined first review, on `cards.json`:
English + target + pronunciation with an Exclude checkbox, inline-editable target/pronunciation cells
(contentEditable, saved on blur), AI/Uncertain provenance ticks, and a per-lesson Mark reviewed
button:

- `POST …/unit/:unit/card/:cardId/review/exclude` `{excluded}` — toggle the card's reversible
  `excluded` flag (the deck build drops excluded cards).
- `POST …/unit/:unit/card/:cardId/review/edit` `{target?,pronunciation?,ttsText?}` — whitelisted
  field edit.
- `POST …/unit/:unit/review/reviewed` — set `cards.meta.reviewed: true` (the gate `audio` checks);
  for an EPUB source, also `saveChapterCorpus` the excluded-filtered corpus (derived from the cards)
  to the dedup library (injected as a server dep) — `markCardsReviewed`.

**Audio review** (a unit-scoped review `/review/:type/:id/:unit` edits when THAT lesson is at the audio
stage — independent of its siblings; a whole-deck `/review/:type/:id` edits only when EVERY unit is at
audio; `done` never blocks editing). A not-yet-done audio lesson shows **Mark done**
(`.../unit/:unit/done`) — `setLessonDone` in `applyCards.js` sets `cards.meta.done`, the final
sign-off that gates the merge; the handler then `rebuildGroupQuiet` (best-effort group rebuild) so
the single package tracks the done-set. A done lesson shows a badge instead; there is no un-done
control (clear `meta.done` by hand if a lesson must be pulled from the shipping deck).

The editable audio review carries **two audio columns**, so the transformation is on screen rather than
implied:

| Column       | Plays                                                         | Controls                                                                                         |
| ------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Original** | `audioOriginal` — the untouched take                          | Replace · Generate · Generate (kanji) — these mint a NEW recording, which is what that column is |
| **In use**   | `audio` — the auto-trimmed take, or the hand cut once applied | Trim…                                                                                            |

Both columns are gated on `canEdit`, via `renderLessonSections`' optional `originalCell` hook (the same
mechanism the Exclude column uses). The read-only **Browse** view and the `view-deck` artifact are about
what the deck sounds like, not how it got there, so they pass no `originalCell` and render exactly one
audio column, byte-identically to before.

**The audio editor** (`AUDIO_TRIM_SCRIPT`). **Edit** opens a modal showing the card's ORIGINAL as a
waveform with draggable start/end handles, a **Snap to speech** starting point, and selection/original
playback. The handles open at where the clip is CURRENTLY trimmed, not at the ends of the original:
trimming happens by default, so opening on the full clip would misrepresent every card as untrimmed
and dragging from there would silently undo the automatic cut. A saved hand cut is authoritative;
otherwise the range is derived as `[0, length of the clip in use]` — exact, because the automatic trim
only ever removes from the end — which needs no stored value and so works for clips built before the
editor existed. The waveform is computed client-side — the browser already fetches the mp3 to play it and
`decodeAudioData` gives the samples for free, so there's no dependency, no extra round trip and no peaks
file to keep in step. One clip is decoded per modal open, not one per row.

Only the `{ start, end }` pair is sent; the server re-cuts from the real file with
`src/audio/trimToRange.js`, so nothing the browser computed is trusted. That cutter uses an OUTPUT-side
`-ss` (after `-i`) for sample accuracy and expresses length as `-t <duration>` — what `-to` measures
against depends on whether `-ss` was an input or output option, so the pair is a genuine footgun.

Crucially the cut is **always made from the original, never from the previous cut**: re-trimming a cut
clip would compound the edits, so a selection made slightly too tight could only ever get tighter and
the handles would be one-way. Cutting from the full-length take every time is what lets a reviewer drag
the end handle back OUT past where the automatic trim landed — the whole reason originals are kept.
`audioTrim` stores the applied range so reopening the modal restores the selection.

Each drag is applied **as soon as you let go** — on `pointerup`, never on `pointermove`, so a drag
costs one ffmpeg cut rather than one per pixel. Overlapping drags collapse to the latest position
instead of racing, and the previous `-manual-` clip is deleted as the new one lands (a manual file is
named for its own card, so nothing else can reference it) — otherwise iterating on an edge would leave
a dead file per nudge. Everything a request needs is captured before it goes out, so closing the modal
mid-flight cannot orphan it; failures are reported on the ROW as well as in the modal, since a modal
that has been closed can't show anything.

Unlike every other trim in this codebase, `trimToRange` **throws** rather than failing open. A reviewer
who drags a selection and gets a silent no-op has been told their edit landed when it didn't, and would
sign the lesson off believing the clip was fixed.

The audio-review write endpoints:

- `POST …/card/:cardId/audio?ext=<mp3|m4a|ogg|wav>` — raw-body upload of a replacement clip
  (`applyCardAudio`, 10 MB cap). Stored as the card's new original with the trimmed take derived from
  it, exactly like a generated clip; any manual trim from the previous recording is cleared.
- `POST …/card/:cardId/generate` — FRESH ElevenLabs takes of the card's variant axes
  (`generateCardVariants` + `src/audio/variants.js`), written `…-gen-<hash>.mp3` with their
  `.orig.mp3` originals; no cache reuse; does not modify cards.json.
- `POST …/card/:cardId/generate-kanji` — **Japanese only** (422 otherwise). Generates a kanji
  orthography from the kana reading via `runClaude` (`src/audio/kanjiOrthography.js`) and synthesizes
  fresh takes from it (`generateCardKanjiVariants`, `…-genkanji-<hash>.mp3`); returns the produced
  kanji text for the audition modal.
- `POST …/card/:cardId/audio/select` — apply a generated variant (`selectCardAudio`). Body carries
  `{ audio, original }` so the pick brings its own untouched take along and stays re-trimmable.

Both of those install a whole NEW recording, so both answer with the full set of takes plus
`mediaUrl` AND `originalUrl` (`takeUrls`). The client repoints the row's `data-original-url`, swaps
BOTH players, and drops the stale `data-trim-*`; without that the editor would go on offering the
previous recording to cut from. Note the in-use swap must select `td.au:not(.au-orig)` — a bare
`td.au` matches the Original column, which renders first.

- `POST …/card/:cardId/audio/trim` — body `{ start, end }` in seconds. Cuts that range out of
  `audioOriginal` (`trimCardAudio`), writes `<cardId>-manual-<hash>.mp3`, and sets `audioManual` +
  `audioTrim`. 422 with the reason if the range is nonsensical or ffmpeg can't apply it.
- `POST …/card/:cardId/audio/trim/revert` — drop the hand cut (`revertCardAudio`); `audio` falls back to
  `audioAuto`. The cut file is left on disk, so re-applying the same range costs nothing.
- `POST …/card/:cardId/audio/clean` — body `{ filter }`, one of the chain names. Re-derives the card's
  takes under a different cleanup chain (`recleanCardAudio`), always from the untouched original so
  chains can never stack on one another; a saved hand trim is re-cut under the new chain rather than
  dropped. 400 on any name that isn't in the table.
- `POST /api/deck/:type/:id/rebuild` (`handleRebuild`) — regenerate the **single group package**
  `<deckDir>/<name>.apkg` via `adapter.rebuild` → `rebuildBookDir` (`src/deck/rebuild.js`) — the **same**
  assembly the CLI's `deck --book-dir` uses, so a browser rebuild is byte-identical, and it packages
  **only done lessons** (409 if none are done). This is the ONLY rebuild endpoint — there is no
  per-lesson rebuild and no per-lesson `.apkg`. Rebuilds are **fully automatic — there is no manual
  button**: `DECK_EDIT_SCRIPT` auto-fires this endpoint after every successful Replace/Generate, but
  only when the lesson in view is already done (`#deckctx` `data-done="1"`), so finishing a fresh
  lesson doesn't trigger pointless whole-book rebuilds (Mark done folds it in and rebuilds then). There
  is **no download route** — the file is served off the local disk directly.

Card targeting is by cards.json/corpus.json item `id`; all written filenames are server-generated +
validated, and every write path is realpath-checked to stay inside `outputRoot`. Note the same
folder-seq vs `chapterNumber` nuance as a CLI rebuild: the merged deck orders sub-decks by folder seq,
the dashboard displays by `chapterNumber` (they coincide unless a book was built out of order).
