# AnkiBuilder

A CLI that turns vocabulary — from a real-life lesson, a book, or a ready-made word list — into a
studyable Anki deck, complete with translations, pronunciation guides, and spoken audio.

> **Status:** see [Implementation status](#implementation-status) below for what's done. The
> project was first built by an autonomous harness (`.harness/`), which is retired: work now
> happens by hand or in ordinary agent sessions, following [`CLAUDE.md`](./CLAUDE.md).

## How it works

Every deck moves through the same CLI stages, and a human reviews it in the local dashboard
(`npm run serve`), which is where you exclude items, fix fields and pick audio; the CLI advances it.
Everything between assembling a lesson and its first review runs as one uninterrupted `prepare`
stage, so a lesson is never left half-built and offered for review.

**A chapter of a book is one unit of work and passes three gates**, because it produces two decks:
its base vocabulary and its extras drills, which share a single audio review at the end.

| Gate                 | What you check                   | On what            |
| -------------------- | -------------------------------- | ------------------ |
| **1. Base corpus**   | English + target + pronunciation | `chapter-N`        |
| **2. Extras corpus** | the same, on the drill sentences | `chapter-N-extras` |
| **3. Audio**         | every clip, both units together  | the chapter        |

The order is the design. Extras sentences are written against vocabulary a human has already
approved, so cutting a base card can never orphan a sentence built on it, and no TTS credit is spent
on a card that might still be dropped. A template or a dictated word list is one unit, so it has a
corpus gate and an audio gate and no extras phase.

A fourth review, **Additions**, is not a chapter state: it covers cards retrofitted into a unit that
is already finished, and its two gates are per card rather than per unit.

| Stage        | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **assemble** | Pull a word list together — from a bundled template, an EPUB chapter, or a lesson you dictate. On an EPUB chapter the extraction step is a scripted phase: a table specialist, a whole-chapter reader and an image specialist each find vocabulary independently, their results are unioned rather than voted on, and a coverage adversary pinned to a stronger model enumerates the chapter separately so the difference can be diffed in code. Pages the chapter sends the learner to elsewhere in the same book (an appendix table, say) are followed and read as part of the chapter. Writes the English corpus, then chains straight into `prepare`. |
| **prepare**  | Everything between assembling and the first review, as one stage: translate each term and give it a pronunciation guide (via Claude), then write each card's cross-lesson notes and spell out any digit the voice would misread. Runs under one build claim so the card set is final — and complete — before anyone reviews it. On a dictated lesson it also mines the source's fill-in-the-blank drills; on a phase-built chapter it does not, because sentences are the extras phase's job. The **base corpus** review is the first gate.                                                                                                               |
| **extras**   | A chapter's second unit, built from the vocabulary gate 1 approved. Three miners pull every complete sentence the chapter contains (drills, worked examples, Key Sentences, dialogue), a gap author fills what a script computed as missing, and one inventive author adds practice sentences the book does not contain, capped at 20% of what the miners found so the unit cannot fill with padding. The **extras corpus** review is the second gate.                                                                                                                                                                                                    |
| **audio**    | Both of a chapter's units at once, so one review covers the chapter. Each term gets one spoken recording (the default take), via ElevenLabs. A card may carry an optional `ttsText` (a phonetic spelling in the target script) that TTS speaks instead of `target`; it is never rendered on a card face. For a language with an "alt audio" transform (Japanese appends `。`) the default is the with-`。` take. Every other variant — the no-`。` take, comma/bracket forms, kana+kanji — is generated on demand in the dashboard's audio review, not up front.                                                                                          |
| **deck**     | Everything is packaged into a `.apkg` file, ready to import into Anki.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

For books and courses, each chapter/lesson goes through this individually and then gets merged
into one deck with a sub-deck per chapter/lesson.

**For the full walkthrough — including how to pick a source, review each stage, and generate
audio — use the [`build-anki-deck`](./.claude/skills/build-anki-deck/SKILL.md) Claude Code skill.**
For a book that has never been built here, run
[`onboard-epub`](./.claude/skills/onboard-epub/SKILL.md) first: it surveys the archive and drafts
the book's config, free and read-only.
It drives the CLI commands below for you and knows when to pause for your review.

## Quick start

```sh
# From a bundled template — no source material needed. Templates are
# language-agnostic (English terms + categories only); --lang picks the language.
# --output-root files the deck under output/templates/<name>/<language>/.
anki-builder assemble --output-root output --template travel-essentials --lang es
RUN=output/templates/travel-essentials/es      # the dir assemble just resolved
# assemble already chained into `prepare`, so $RUN is translated and reviewable.
# Corpus review in the dashboard (npm run serve): check the English AND the target +
# pronunciation together, exclude/fix anything, then click "Mark reviewed" — that's the
# gate `audio` checks (don't spend TTS credits on an un-reviewed lesson).
anki-builder audio --run "$RUN" --voice <voiceId>
# ...audition audio + generate variants in the dashboard...
anki-builder deck --run "$RUN" --name "Travel Spanish"
```

```sh
# From a book — organizes everything under output/epubs/<book-slug>/ and keeps a copy of
# the EPUB (book.epub) inside that folder.
#
# Prefer selecting by the book's OWN lesson (from its table of contents) rather than a raw
# spine index: an EPUB "chapter" is just one internal content file, which is NOT guaranteed
# to line up with a lesson — a lesson can span several files, and dividers/quizzes/front
# matter are their own files. First list the book's lessons, then pick one:
anki-builder assemble --output-root output --epub mybook.epub --list-lessons --lang ja
# --list-lessons also prints a shape report: what the book's own table of contents does and
# does not cover, and every silent degradation the parser is about to accept. For a new book
# it's worth reading before anything is built. The same report standalone, with per-file
# detail (read-only, no LLM or TTS spend, nothing registered):
node scripts/epub-probe.mjs mybook.epub
# What a book has cached and when it was generated — a parser or prompt fix is inert for a
# book whose artifacts already exist. --clear takes the free chapter cache by default; the
# paid whole-book passes must be named; corpora/ is never touched. <hash> is the directory
# name under .anki-builder/epubs/.
anki-builder epub cache <hash>
anki-builder epub cache <hash> --clear
# Build the book's taught-content index ONCE, before its first lesson. The forward-flag pass
# reads it to judge whether an item is premature; a build never builds it. One model pass over
# every chapter, and the only time this book pays for it. Without one, every lesson falls back
# to having the model read all the chapters after it — which works, but costs more each time.
anki-builder epub taught-index <hash> --lang ja
anki-builder assemble --output-root output --epub mybook.epub --lesson "Lesson 3" --lang ja
# --lesson takes a [number] from --list-lessons or a label substring, resolves it to the
# right span of spine files (however many), and extracts them all as one unit. A bare number
# is the nav ordinal, and one that another entry's label also carries ("20" when "Lesson 20"
# sits at [46]) is refused as ambiguous rather than guessed.
#
# --chapter-number <N> still works as a low-level escape hatch (the Nth spine file), e.g.
# for a book whose EPUB has no usable table of contents:
anki-builder assemble --output-root output --epub mybook.epub --chapter-number 1 --lang ja
# For a later lesson of a book you've already worked on, pick it by slug instead of
# re-locating the file — assemble reads the copy it kept:
anki-builder assemble --output-root output --book <book-slug> --lesson "Lesson 4" --lang ja
# ...Corpus-review in the dashboard, then audio for that lesson; repeat per lesson...
anki-builder deck --book-dir output/epubs/<book-slug>   # merges every chapter into one deck
# If a build was interrupted (a usage window, a timeout), don't diagnose it — the unit already
# recorded which passes failed. This reads that ledger and re-runs exactly those, in pipeline
# order. --dry prints the same plan without spending anything.
anki-builder resume --run <runDir> --dry
anki-builder resume --run <runDir>
```

Audio generation needs an ElevenLabs API key — copy `.env.example` to `.env` and add
`ELEVENLABS_API_KEY=...`. Everything else works without any external account.

Optional: install `ffmpeg` (`brew install ffmpeg`) to auto-trim the trailing silence/artifact
ElevenLabs leaves on each clip. It's best-effort — audio still builds fine without it.

Run the local dashboard (`npm run serve`). Readiness is tracked **per lesson (sub-deck)**, not per
deck: a lesson passes a **corpus review** and then an **audio review**, and becomes **Built** only
when you click **Mark done** — the final human sign-off. A v2 chapter is signed off three times,
once per unit at the corpus gate and once for the chapter's shared audio; the flags on disk
(`reviewed`, `done`) are the same two either way. The home page splits your lessons into **Not finished**
(a build that stopped before there was anything to review — re-run `assemble` to resume it),
**In review** (each with a _Review_ action) and **Built · ready to study** (a single **Open** action)
— with a deck's lessons grouped under its heading. A deck with some lessons done and others still in
review appears (grouped) in **both** sections, so a finished lesson is never stranded behind an
in-progress sibling. **Open** on a built lesson lands on the same edit-audio view — browsing and
audio-editing are one page, not two. The two views behind them:

- **Review** (`/review/:type/:id` for the whole deck, or `/review/:type/:id/:unit` for one lesson) —
  the guided, editable workflow, **two steps**: **① Corpus** (English **+ target + pronunciation**
  together — verify the list and the translation at one gate; exclude items, fix target/pronunciation
  inline, **Mark reviewed**) → **② Audio** (play a clip, **Replace** it, or **Generate** fresh
  ElevenLabs variants to audition and pick — including, for Japanese, **Generate (kanji)**, which
  turns the card's kana reading into natural kanji+kana orthography that ElevenLabs voices more
  naturally than all-kana), then **Mark done**. A lesson edits at the audio stage on its own,
  independent of its siblings' stages, on its own page and on the whole-book page alike: a lesson
  still at the corpus review does not hide the audio tools on the others. **Marking a lesson done never locks it**: done only decides
  what ships (the merged `.apkg` and AnkiConnect delivery include done lessons only), and a done
  lesson keeps every edit tool, with each edit rebuilding the package automatically. AI-suggested /
  uncertain items are badged at every step.
- **Browse** (`/deck/:type/:id`, or `/deck/:type/:id/:unit` for one lesson) — a **read-only** look
  at a finished deck: collapsible lessons, audio played inline (served over HTTP, so no size limit).
  No editing.

There is **one `.apkg` per group** (a book/course, or a template) — never a per-lesson file. It's the
merge of **only done lessons** (`deck --book-dir`, or the dashboard rebuild), so an in-review lesson
is never packaged into the shippable deck. The dashboard keeps that file current automatically —
marking a lesson done rebuilds it, and audio edits to an already-done lesson
rebuild it too. There's **no download button**: the dashboard runs on your machine, so the `.apkg` is
already on disk (`output/<…>/<deck-name>.apkg`) — import it into Anki directly.

**Delivering updates to an existing collection: use the deliver tool, not drag-and-drop.** Once you
already study these decks, re-importing an `.apkg` won't apply note-type structure changes (a new field,
a template/CSS tweak) and you don't want to touch scheduling. `scripts/deliver-to-anki.mjs` (or the
dashboard's **Deliver to Anki** button, which lives in the header of every dashboard page: a slim
bar pins to the top as you scroll, keeping navigation and Deliver in reach without going back to
the home page) pushes the on-disk state into a running Anki over AnkiConnect:
it backs up first (with scheduling), force-syncs the note type to the code's definition, and updates
each note's fields in place by GUID — deterministic, idempotent, scheduling preserved. It also syncs with
AnkiWeb before and after (default; `--no-sync` to skip). Preview with
`node scripts/deliver-to-anki.mjs --dry`.

**The button also commits.** Clicking Deliver to Anki is taken as the decision to keep what the
dashboard changed, so after a successful delivery the dashboard commits the files it wrote (the
`cards.json` pointer to a replaced clip, an inline gloss fix, the delivered marker) and pushes them.
It commits only files it can prove it wrote: the server records every file each dashboard request
changed, with the content it left behind. If anything else in the checkout is dirty (an agent
session's half-finished edit, or a file the dashboard wrote that something else has since changed),
the delivery is refused before Anki is touched, and the refusal names the files. It also refuses
when the checkout is not on `main`, or `main` has commits nobody pushed. Untracked files are left
alone and never block. The push runs the pre-push CI hook, so it takes a minute, and the dashboard
refuses edits until it finishes. A failed push leaves the commit local and says so. A delivery runs
for minutes, so of the files that change while it runs only the ones it reports writing (the
delivered markers) count as the dashboard's. Any other tracked file that changed in that time is
left uncommitted: Anki has the delivery, the result names the file, and the next click is refused
until it is dealt with. The CLI (`scripts/deliver-to-anki.mjs`) does not commit; a session that
delivers from the CLI commits its own work.

The button's preview and its result also carry one advisory preflight line: `Preflight clean.`, or
how many blocking findings the audit has (FAIL, and ACK nobody has accepted), counted per
collection, with the first few named. It is advice. It never disables the button or refuses a
delivery, and an audit that cannot run is reported in the same line.

The button delivers **every** collection, so a collection whose Anki deck has been deliberately
deleted (its material absorbed elsewhere, or the deck abandoned) needs `"retired": true` in its own
`book.json` / `course.json`. Deliver then skips it. Without that flag the "delivered before but no
notes found" guard fires — it cannot tell a deleted deck from a renamed one — and because one guard
failure aborts the whole run, a retired collection blocks every other collection from uploading.
Only set it by hand: only a human knows whether a missing deck is intentional.

The flag is honored everywhere a collection is discovered, not just at delivery: `assemble` refuses
to build a new unit into a retired collection (`--force` overrides), `preflight` skips it and says so
in its coverage header, and the dashboard moves it to its own **Retired** section instead of listing
it among the built decks. `isRetiredCollection` (`src/cli/outputPaths.js`) is the single definition;
`listBooks` / `listCourses` both report it so callers can filter. `materializeBookInOutput` preserves
the flag when it refreshes a marker, because it replaces the file wholesale, so a field it did not carry
forward would be silently dropped, turning a retired deck back into a deliverable one.

Backups land in `anki-backups/<stamp>/` and are pruned
automatically (the newest 10 plus one per older week; `ANKI_BUILDER_BACKUP_KEEP` tunes it). To back
up every managed deck without delivering, run `node scripts/backup-anki-decks.mjs --label <text>`:
same snapshot layout, written to `anki-backups/<stamp>-<label>/`, refused on the probe profiles, and
never pruned, since labelled snapshots are exempt from pruning. To roll a
deck back, use `node scripts/restore-anki-backup.mjs --list` then
`... <stamp> [deckName] --yes` — it deletes the live deck first and imports the snapshot, because a
plain re-import does not overwrite existing scheduling and silently restores nothing. Before the
first delete it checks that every backup file is a readable package with notes in it, refuses a
probe profile, and backs up the live decks into `anki-backups/<now>-pre-restore/`; if an import then
fails it names the deleted deck and the file that holds it (`src/anki/restoreBackup.js`). Deliver refuses outright if two cards in a deck share an `id`,
because the note key is `abid:<card.id>` deck-wide: two such cards would resolve to one Anki note and
the later one would quietly overwrite the earlier. It also refuses a card it would add or update
whose `audio` names a clip that is not on disk, listing each one. Both refusals, and the one for a
card with no audio at all, come before the sync, the backup and any write. See the
[skill](./.claude/skills/build-anki-deck/SKILL.md) for details.

To study new cards from a few chosen chapters each day, set the top-level deck's new cards/day to 0
in Anki and use the **+N new** button on each finished lesson of a delivered deck on the dashboard,
or run `node scripts/queue-new-cards.mjs --chapters 0,6,8,12` (`--per` sets how many per chapter,
default 5; `--deck` picks the top-level deck, default `Genki I (Reading)`; `--dry-run` previews).
Anki fills a parent deck's new cards in deck order under one shared limit, so it cannot do this on
its own. Both turn the next new cards in a chapter into learning cards due now, and studying the
top-level deck then shows them. Each row shows how many of the day's number that chapter has had,
and a second click or run the same day only tops a chapter up to the target. The number is 5 unless
the collection's `book.json` (or `course.json`) sets `newCardsPerLesson`. Both Busy People books set
it to 60, so one click there queues up to 60 of a lesson's new cards, or all of them if fewer are
left. Rebuilding a chapter keeps the setting. Those cards never pass
through "new", so the chapter decks in Anki keep showing their full blue count afterwards: that
number is only the day's allowance, not cards waiting.

Every queue is guarded the same way, from the button or the script: sync with AnkiWeb, back up the
deck with its scheduling to `anki-backups/queue-new/` (rotated on its own, so it never pushes out a
delivery's snapshots), make the change, sync again. If the first sync or the backup fails, nothing
is changed. Each run is logged with the cards it moved and their original positions to
`anki-backups/queue-new-cards.jsonl`, and `node scripts/queue-new-cards.mjs --undo-last` puts the
last batch back as new cards. A card already studied is left alone, because its review is real
history.

Four guards run on every delivery, because the same routine command against a collection something
has happened to is how a whole book gets re-inserted with no scheduling: it **aborts if the marker
says this collection was delivered but the lookup finds zero notes** (the deck was renamed — the
parent deck's name is the book title, and it is editable in Anki); it records the delivered card ids
and **aborts when more than 10% of them stop resolving**; adding more than 200 notes at once needs
`--allow-bulk-add`; and a falsy `exportPackage` is treated as a failed backup, because AnkiConnect
answers `{result: false}` with no error for a deck that does not exist. Every AnkiConnect call also
gives up after two minutes (fifteen for `sync` and `exportPackage`), so a dialog left open in Anki
fails the delivery with a message saying so instead of hanging it and locking the dashboard. Two further steps are opt-in
and previewed with `--dry`: `--refile` (move cards whose deck no longer matches their unit's name)
and `--suspend-orphans` (retire a delivered note whose card left the corpus). Both refuse to run
until the live-Anki behaviour probes have been answered — see
[`references/deliver.md`](./.claude/skills/build-anki-deck/references/deliver.md).

Start with `--read-only` to disable all editing (Review becomes read-only too).

```sh
npm run serve                 # then open the printed http://localhost:… URL (Ctrl+C to stop)
npm run serve -- --read-only  # browse only, no editing
```

(`npm run serve` is just `anki-builder serve`; pass a different port with `npm run serve -- --port 5000`.
The server binds to `127.0.0.1` only, refuses writes whose Host header isn't localhost, and refuses
writes whose Origin is another web page (so a site open in your browser cannot post to it), since the
dashboard can edit run files, spend TTS credits and push into a live Anki collection.)

Or render a single finished deck to a self-contained, shareable HTML page (audio embedded inline;
auto-split into parts for a large deck):

```sh
anki-builder view-deck --apkg output/epubs/<book-slug>/<book-slug>.apkg
```

For the full command reference (every flag, every source type), see the skill's
[Command Reference](./.claude/skills/build-anki-deck/SKILL.md#command-reference).

## Where things live

- Each run's artifacts (`corpus.json`, `cards.json`, `<name>.apkg`) live in its run
  directory, wherever you pointed `--run`. (Review happens live in the dashboard, not as a per-stage
  HTML file.)
- Every source type lives under its own reserved folder of `output/` when you pass `--output-root`:
  EPUB books under `output/epubs/<book-slug>/`, lesson-based courses under
  `output/courses/<course-slug>/` (each one folder per chapter/lesson, plus a merged `<slug>.apkg` at
  the top), and bundled templates under `output/templates/<template-name>/<language>/` (one folder
  per language, its `<template>-<lang>.apkg` right inside — no merge step, since there's only ever one unit per
  language).
- An EPUB book folder also keeps its own copy of the source file (`book.epub`) and a `book.json`
  marker, so it's a self-contained record of a book you've worked on. That's what lets you build a
  later chapter with `--book <book-slug>` (no need to re-find the original `.epub`), and lets the
  skill offer a list of previously-worked books to pick from.
- A chapter may also have an **extras** unit beside it, `chapter-<n>-extras/`, holding the drill cards
  built from the same chapter (the skill's Step 3b). It is an ordinary unit with its own two review
  gates. It ships as a **sibling** of its base lesson under a shared, card-less grouping deck
  (`Book::Lesson 5::Shopping (2)…` and `Book::Lesson 5::Shopping (2)… (Extras)`), so you can study
  the lesson alone, the drills alone, or both by clicking the group. A deck that holds cards is never
  given children: Anki studies a parent together with everything beneath it, so a card-holding parent
  could not be studied on its own. A Busy People "Casual Style N" section, which has no title of its
  own, groups the same way with the child named after the parent (`Book::Casual Style 1::Casual
Style 1` and `…::Casual Style 1 (Extras)`). `src/deck/deckPath.js` decides the path for the
  `.apkg` and for AnkiConnect delivery alike. An extras unit deliberately carries **no** `epubHash`, so marking it
  reviewed can't overwrite its base lesson's entry in the dedup library.
- Cached audio and a registry of EPUBs you've used live in `.anki-builder/` inside this repo
  so re-runs don't redo expensive work. The audio cache, the extracted chapters and the extracted
  images are gitignored; the dedup corpora and the two cached LLM artifacts are not (see below).
  A book being converted from page images keeps its work in `.anki-builder/remaster/<hash>/`, which
  is gitignored in full and must stay that way: its transcripts are a book's text, and this
  repository is public.
- **The hand-reviewed JSON is version-controlled.** `output/` and `.anki-builder/` are mostly
  gitignored, but the files that hold human review are deliberately tracked: every `cards.json`,
  `corpus.json`, `book.json`, `course.json`, `anki-delivered.json` and `.preflight-accepted.json`
  under `output/`, plus `.anki-builder/epubs/*/corpora/`, `conventions.md` and `taught-index.json`.
  Those files exist on one disk and cannot be regenerated, so a bad `--apply` or a stray `rm` is
  recoverable from git. Audio, images, `.apkg` files and `.bak` files stay untracked; the only
  audio in git is the seven marker-audible clips and their `.orig.mp3` originals. Recovering any
  other clip means re-billing ElevenLabs or restoring its `.orig.mp3` sibling by hand. The
  `.gitignore` mechanics are fiddly on purpose (an excluded directory is never descended into, so
  the re-include lines have a required order) and there's a comment there explaining how to verify
  a change.

The exact folder layouts and caching rules are documented in
[`docs/PIPELINE.md`](./docs/PIPELINE.md).

## Development

Definition of Done (mirrored verbatim in `.github/workflows/ci.yml`):

```sh
npm ci
npm run format:check
npm run lint
npm test
npm run build
```

`npm test` runs `node --test` through `scripts/test-with-write-guard.mjs`, which snapshots
`output/`, `.anki-builder/` and `anki-backups/` before the suite and diffs them after. The run fails,
naming the paths, if the suite changed anything in them, even when every test passed. The suite has
no business writing into hand-reviewed decks, the dedup library or the owner's Anki backups; it once
did, and stayed green for months. Set `ANKI_BUILDER_ALLOW_DURABLE_WRITES=1` for the rare deliberate
case. The same wrapper compares the repository's git config before and after, leaving out the
`[branch "..."]` sections, which another worktree pushing a branch edits while the suite runs.

Four related guards live in the code rather than in test-author discipline. `libraryHome()` resolves
to a throwaway tmpdir under `node --test`. `fetchElevenLabsTts` throws instead of calling the paid
API when a test forgets to inject a `fetchImpl`. `createAnkiConnect` does the same for the live Anki
collection: a client built without a `fetchImpl` refuses at its first call
(`ANKI_BUILDER_ALLOW_ANKICONNECT_IN_TESTS=1` lifts it for a deliberate check). A real delivery,
a standalone backup and the "+N new" safety net all refuse to default their `backupRoot` to
`anki-backups/`, since they write snapshots there and prune old ones; a test passes a tmpdir, and a
dry run needs none. `createDeckServer` likewise refuses to default its `outputRoot` to `output/`,
and leaves the "+N new" backup root to that same refusal. All four also hold when a test file is run directly (`node test/foo.test.js`), which sets no `NODE_TEST_CONTEXT`:
`underTestRunner()` in `src/util/testEnv.js` treats an entry script named `*.test.js` as a test
context too. A process that such a test spawns is not covered, so a test that spawns the CLI passes
it scratch paths.

Five older passes have eval fixtures (none of the v2 agent roles does: check a role prompt with
`node scripts/shadow-run.mjs` instead, as PIPELINE.md describes). Before and after editing one of
those five prompts, run its fixture and read the diff:

```sh
node scripts/eval-pass.mjs --list             # the five fixtures and what each one reads
node scripts/eval-pass.mjs extraction         # offline, replays a recorded response, spends nothing
node scripts/eval-pass.mjs extraction --live  # against the real model
```

It never passes or fails: extraction is generative, so the output is a diff against the human-reviewed
corpus for a person to judge. CI only ever runs the offline mode, and `--live` is blocked outright
under `node --test`. See [Per-pass eval fixtures](./docs/PIPELINE.md#per-pass-eval-fixtures).

Anything under `scripts/` that rewrites a unit's `cards.json` or `corpus.json` goes through
`writeUnitJson` (`src/util/unitWrite.js`): validate the document, snapshot the old file to
`<file>.pre-<reason>-<YYYYMMDDHHmm>.bak`, write atomically, then re-read and validate what landed.
The timestamp is the point. An unstamped `.bak` gives you the state before the _first_ run of a tool
and nothing else, so undoing the second run means throwing away the first run's work too. Stamped
backups accumulate, so `node scripts/prune-baks.mjs` (dry by default, `--apply` to delete, `--keep N`
per unit) ages them out. Name a directory to prune only that one; with none it walks all of
`output/`. Naming one without `--keep` used to be ignored, so the whole of `output/` was pruned.

The scripts that spend, delete or touch Anki refuse a flag they do not know, through
`checkScriptArgs` (`src/cli/scriptArgs.js`): they name the flag, list the ones they accept and exit
non-zero before doing anything, and `--help` prints the header comment. Flags used to be read with
`args.includes("--dry")`, so `--dry-run` matched nothing and the real run went ahead. Covered:
`build-base`, `build-extras`, `build-audio`, `final-review`, `build-reading`, `clean-audio`,
`prune-baks`, `undone-unit`, `finalize-base`, `finalize-extras`, `extras-order`, `generate-kanji-tts`,
`remaster-epub`, `glyph-images` and `restore-anki-backup`. `deliver-to-anki`, `backup-anki-decks`
and `queue-new-cards` already refused with their own code. The remaining scripts still ignore one.

Fourteen scripts under `scripts/` are spent migrations: each ran once against the live decks and is
kept as a record (its header starts `// SPENT:`). A spent one exits 1 and explains itself unless it
is given `--i-know-this-is-spent`. `test/scripts/spentMigrations.test.js` lists them.

### The final review: `node scripts/final-review.mjs`

One Opus pass at each corpus gate: on the base unit before its review is signed off, and on both
units after the extras review, before any audio is bought. It is the step that reads the CHAPTER against the built cards, which is the question the other loops do
not ask: `preflight` computes facts and declines to judge them, the coverage adversary re-derives
the chapter's items for a code-side diff, the learning pass attributes a reviewer's edits back to a
role. All of them are narrow on purpose.

It exists because of what fell between them. A unit passed every one of those while half its
sentences drilled a pattern its chapter does not teach. No individual card was wrong; the SHAPE was,
and only reading the chapter against the unit shows that.

The split between code and model here is a measured result. `src/cards/drillShape.js` computes how
concentrated a unit's drilling is and deliberately attaches no verdict, because the obvious
deterministic version (flag a unit where one frame dominates) was calibrated against every unit in
the live book and fires on the ones that are correct: a chapter with one grammar point _should_ drill
it heavily. What separates good concentration from bad is whether the dominant frame is the
chapter's own point, which no arithmetic over cards can know. So code supplies the facts, the agent
supplies the grammar point, and the comparison is mechanical again.

Two things stop it becoming another report nobody reads. It consumes the deterministic findings and
the agent transcripts rather than duplicating them, so the INFO tier feeds something instead of
accumulating. And it answers six fixed questions with a guard that rejects a response leaving any of
them out, because for a reviewing agent, a miss and a clean run otherwise look identical.

Agent transcripts (`<unit>/agent-logs/`) are written by `runRole` for every call including failed
ones. That closes a gap this repo carried knowingly: the guards parse, validate and throw, so a
rejected response used to be destroyed by the act of judging it. A reply with no parseable JSON object
is asked for once more before the caller sees it, and both replies are logged.

### The deterministic gate: `npm run preflight`

`src/audit/` holds every deterministic check that should pass before a unit is handed to a human
reviewer, and before a deliver. `scripts/preflight.mjs` is arg parsing, a scope filter and a printer;
the checks themselves are library code behind unit tests, because this is the one gate the whole
pipeline funnels through.

Three things make it a gate rather than a wall of text:

- **One unit loader.** `src/audit/units.js` knows all three unit shapes: `chapter-<n>` /
  `lesson-<n>`, the `-extras` variant, and `templates/<name>/<lang>`, where the language folder IS
  the unit. Four hand-copied regexes used to answer this question, each with a slightly different
  idea of the answer; preflight's could not match a template unit at all, so a template deck was
  skipped in silence and the run still printed "preflight clean".
- **Three scopes.** A check declares `unit`, `collection` or `workspace`. Every check that exists
  today is one of the first two, and that is a rule, not an accident: **collections are isolated**
  (see CLAUDE.md). Two decks built from two different sources are two separate products, and nothing
  compares them. A `workspace` check may walk the whole tree to apply per-collection logic; it must
  never read a second collection's cards to answer its question. The one exception is a declared
  series: see `src/cards/series.js`.
- **Three tiers.** `FAIL` blocks. `ACK` blocks only while instances are _unreviewed_. An instance is
  acknowledged with `preflight --accept`, recorded in the collection's own tracked
  `.preflight-accepted.json`, and still reported afterwards as a standing count. The acceptance
  stores the finding's message, and a finding whose message has changed since (a rewritten card) is
  unreviewed again, with what was accepted printed under it (2026-12-21). `INFO` never affects
  the exit code. A number that has been non-zero on every run since it was written teaches the
  operator to skim past it, which is what the ACK tier exists to stop. An INFO check's findings
  are COUNTED in the default report and LISTED under `--verbose`: the list is the whole value of a
  reporting check, and 400 lines of it by default is the wallpaper the tiers exist to prevent.

One ACK check guards the rule that a card the deck wrote works for someone studying the book in
order (QA rulings 5 and 6, 2026-10-18). `untaught-words` (`src/audit/checks/untaughtWords.js`) takes
every `aiSuggested` or `addition` sentence card, marks what the book has taught by that card's unit in
book position (the earlier units by `meta.chapterNumber`, plus its own chapter's base unit and word
cards), and names any content word left over that the card's note does not gloss. The fix is a gloss
in the note, a swap for a word the learner has met, or a cut when the grammar is untaught. A word the
note does gloss is listed by the INFO check `untaught-words-glossed` instead. It is a containment
test over kana, not a parser, so a finding can be a false match (an unmarked name, an inflection it
cannot see), which is why it is ACK and not FAIL. Its first run on Busy People Book 1 found 8
unglossed instances and 5 glossed ones. Verbs are also found a second way, by their endings
(`src/cards/uncardedVerbs.js`): ます, てください, ないでください or まえに is walked back to the
ます entry the deck would card, which catches a verb whose kana happen to sit inside an unrelated
word (おきます inside おおきい, missed for weeks until 2026-10-30).

A second ACK check reads each Japanese card's kana against its own romaji. `small-kana`
(`src/audit/checks/romanization.js`) is for books converted from page images, where the scan can
turn a small kana into a large one: しょくじ (`shokuji`, "meal") arrives as しよくじ. The romaji is
made from the word that was meant, so the two disagree. A large や, ゆ or よ after an i-column kana
is two syllables, and the check flags the card when the romaji does not spell both (`shiyo`,
`kiya`). びよういん (`biyōin`) and おみやげ (`omiyage`) pass. It cannot see a wrong kana whose romaji
agrees with it, or a lost small っ. On the live decks the pattern occurs 77 times and none is
flagged; on Lesson 16 of Busy People as first built it flags the eight cards that had the damage.

One FAIL check is about git and not about cards. `reviewed-untracked`
(`src/audit/checks/tracked.js`) names any `cards.json` or `corpus.json` of a reviewed or done unit
that git does not track. Git is the only backup the reviewed JSON has, and a new unit's files stay
untracked until somebody adds them, which nothing used to notice. An unreviewed unit is not
reported, an ignored file is not reported, and a folder that is not inside a git work tree (or a
machine with no git) gets a skip with the reason. It asks git once per collection, about that
collection's own unit files only.

Every run opens with a coverage line (collections by kind, units by shape, directories nobody could
place, checks skipped for want of input), so "clean" can never mean "I did not look".

Some of what it prints is deliberately not a finding at all. A handful of INFO checks exist to make
legitimate but invisible states legible: which done units carry no record of the pre-review passes
(a permanent carve-out — waiving it retroactively would unreview finished work), where a course's
lesson numbers have a gap, where `corpus.json` and `cards.json` have
drifted apart, whether a collection's package writes namespaced or bare note guids, and the
collection's own state line — `authored / reviewed / done / packaged / delivered`. That last one is
computed by `src/audit/state.js`, which is also what every mutating tool now asks before it writes:
`--force` covers a unit a human signed off, and a separate `--force-delivered` covers a collection
whose cards are already in Anki with real scheduling.

One of those states blocks. A unit whose `epubHash` or `courseSlug` names a different source than
the `book.json` or `course.json` of the collection it sits in is a FAIL of the `unit-marker` check.
A chapter in that state dedups against another book's library and saves its reviewed corpus into
it. It was a note until 2026-12, and no scanned collection has an instance. The retired
`nihongo-101-course-n5` has one (`lesson-0`), which shows only when preflight is pointed at that
folder directly.

Four INFO checks come from the 2026-10 QA learner pass. They tell whoever fixes cards where to look,
and never block:

- `builder-note`: a note, hint or scene that points at something the learner cannot see in a
  shuffled review, such as `GRAMMAR 2`, "see NOTES", `Exercise 4`, "the card above" or "below",
  "Member 3 of the set", or "this lesson's dialogue". `reviewNote` is not read, since it is written
  for the builder.
- `cue-leak`: a cue that shows the answer on a face it renders on. A `scene` is on both fronts, so
  it may hold neither the English (Recognition) nor the target or its romaji (Production). A `hint`
  is on the Production front only, so it may not hold the target or its romaji. A hint holding the
  English is fine.
- `polite-form-label`: a note or hint on a ます, ました, ません or でした form that calls the card
  the "plain" or "dictionary" form. A note naming some other word's dictionary form is not flagged.
- `romaji-consistency`: across one collection, a kana word romanized two ways (`iie` on one card,
  `īe` on another), and a doubled `uu`, `ee` or `aa` where the collection otherwise writes macrons.
  Case and hyphens are ignored, so にほん as `Nihon` and as `ni-hon` (two bottles) are not variants.

```sh
npm run preflight                      # every collection under output/
node scripts/preflight.mjs <dir>       # one book / course / template deck
node scripts/preflight.mjs --all --verbose        # print passing checks too
node scripts/preflight.mjs --all --scope unit     # one scope
node scripts/preflight.mjs <dir> --only <check-id> --accept --note "why this instance is fine"
```

`--accept` records what the run reported, so the last form accepts one check's findings in one
collection. `--all --accept` still works and accepts everything unreviewed everywhere, which is
rarely what was judged. The report prints the scoped command under each unreviewed finding. An
unknown flag, `--scope` or `--only` id exits 2 with the valid values (each used to run nothing and
print `preflight clean`), and a run that selects no checks says so instead of saying clean. A long
report piped to `tail` or `grep` now arrives whole; it used to be cut off before the verdict.

An acceptance is never removed, so one can outlive its finding: the card was fixed or cut and the
entry in `.preflight-accepted.json` now matches nothing. Each collection's section ends with a note
counting those (`N accepted finding(s) no longer match anything`), and `--verbose` lists them with
the message that was accepted. It is a note and not a finding, it never blocks, and nothing edits
the file. An acceptance is only judged when its check ran and looked, so `--only` and a skipped
check leave it out (`src/audit/staleAccepted.js`). The first run counted 17 of 138.

`npm run validate:decks` is now `preflight --schema-only` through the same loader, so the two
commands can no longer disagree about which directories are units. Both schemas require `meta`,
`items`, `meta.targetLanguage` and `meta.sourceType`. `cards.json` used to require none of them, so
an empty object validated.

`npm run check` is `ci && validate:decks && preflight`: the full gate over tracked code and on-disk
deck state. Run it before handing over a review link and before a deliver. It is deliberately NOT in
the `pre-push` hook, which stays `npm run ci` only. Preflight asserts on `output/`, whose bulk is
gitignored and untracked, so wiring it into the hook would couple `git push` to unversioned deck
state, be a no-op in CI and a fresh clone by construction, and block a README typo behind a deck
rebuild.

### The learner pass: `qa/`

A read-only review of a finished collection from the learner's side (every card studied in
isolation, both faces, knowing only what earlier units taught) and from the book's side (every
chapter checked against its cards). It runs as agent roles whose prompts live in `qa/prompts/`, on
two scripts that only read: `node scripts/qa-render-unit.mjs <unitDir>` prints a unit's shipping
cards as the faces Anki renders, and `node scripts/qa-ledger.mjs <unitDir>` prints everything
taught before that unit in book order (both share `scripts/qa-units.mjs`, which knows a
collection's units and their study order). The result is a backlog (`qa/<collection>/<date>/
findings.jsonl`) and a themes file for a fixing agent to work through. The method, the finding
schema and the run procedure are in `qa/README.md`.

### Two tools that talk to real Anki

Neither is part of any automatic gate, and both are documented in
`.claude/skills/build-anki-deck/references/deliver.md`.

- `node scripts/verify-apkg-import.mjs --smoke` imports a package into a **throwaway collection**
  using the pinned `anki` Python package in a virtualenv it bootstraps. No running Anki, nothing on
  port 8765. Three shipped `.apkg` format bugs passed every synthetic check in this repo because
  nothing ever ran a real import; this is the tool that can disagree with our own writer. A smoke
  version of it (`npm run test:apkg-import`) now runs in CI as its own job, outside `npm run ci`.
- `node scripts/anki-behaviour-probe.mjs --check` answers what AnkiConnect actually does to a live
  card (template regeneration, `changeDeck` and `suspend` on a card in a filtered deck) against a
  **separate throwaway profile**, behind a fail-closed interlock that is re-asserted before every
  single write. `--check` runs the interlock and writes nothing; there is no default action.

Adding a check is one `defineCheck` in `src/audit/checks/` plus one line in
`src/audit/checks/index.js`; nothing in `scripts/` changes. The standing rule: **a check promoted to
FAIL ships in the same commit as the fix, or the ACK, for its live instances.** A red gate the
operator has to override on the day it lands is worse than no gate.

## Learn more

- [`docs/PIPELINE.md`](./docs/PIPELINE.md) — how each stage works internally: dedup logic, prompt
  wiring, caching, file formats.
- [`CLAUDE.md`](./CLAUDE.md): working conventions for contributing.
- [`.harness/docs/HARNESS.md`](./.harness/docs/HARNESS.md): the retired build loop that first
  built this project, kept as a historical record.

## Implementation status

What is built, newest last:

- [x] Project scaffold, CI
- [x] Pipeline data contracts + run-directory conventions
- [x] Bundled template corpora (language-agnostic; `travel-essentials`, `numbers`)
- [x] EPUB → candidate corpus extraction (with dedup + convention-awareness). The response is an
      envelope, `{ items, coverage }`: the model reports which images it opened and which it dismissed
      as decorative, diffed against the set the chapter really references, so a chapter it could not
      read no longer looks like a chapter with nothing in it. The prompt carries `{{CARD_FACES}}` —
      both card fronts and backs rendered from the real templates — so the rules about what a front
      may reveal are checkable rather than imagined
- [x] Coverage checks for what extraction can silently drop: `scripts/vocab-coverage.mjs` (the
      chapter's own vocabulary headwords vs the built cards) and `scripts/paradigm-grid.mjs` (a
      grammar paradigm audited cell by cell across the whole collection, in predicate position and
      excluding the paradigm's own longer forms). A headword the book glosses as "(fictitious ...)"
      is a name, not vocabulary, so neither the script nor `preflight`'s `vocab-coverage` lists it
      as uncarded
- [x] `preflight`'s `place-name-card` check (INFO) names a Japanese base-unit word card that is a
      kana name plus a place noun (タワー, えき, どおり, デパート, ホテル, こうえん) and was not
      authored by an agent: とうきょうタワー or えびすえき carded because the book's list carried it.
      A named facility is a name even then, so the fix is to card the common noun. The shape is not
      proof (ビジネスホテル is a common noun), so the verdict stays with the reviewer
- [x] Cached whole-book artifacts carry provenance — `conventions.md.meta.json` /
      `taught-index.json.meta.json` record the prompt (with a hash), model, effort and chapter count,
      and a later `assemble` warns when the prompt has been edited since. Nothing regenerates
      automatically: that is a paid pass and a judgement call
- [x] Pedagogical sort — every assembled corpus is re-ordered (dependency-aware LLM pass) so a
      learner meets vocabulary before the sentences built from it; on by default, `--no-sort` opts out
- [x] Every model pass records its outcome on the unit (`meta.passes`: ok / failed / skipped, with a
      reason) — written by `assemble`, `translate` AND `prepare`, so a hand-authored extras unit that
      runs only the last of those still gets a ledger. A FAIL-tier preflight check refuses to let a
      unit with an incomplete pass reach a review gate, and `anki-builder resume --run <dir>` reads that ledger back and re-runs exactly
      what failed — `--dry` first for the plan. A refusal from the usage limit is recognised, never
      retried, and trips a breaker so the passes queued behind it don't spawn at all. Any other
      failed call is retried once, five seconds later (it used to be retried at once). The whole-book
      taught index is its own command (`anki-builder epub taught-index <hash>`) rather than something
      a lesson build fires unannounced
- [x] Translation stage (Claude — one Sonnet-medium call per group, no batching)
- [x] Every corpus item field has a recorded decision about whether `translate` copies it onto the
      card (`test/model/corpusFieldCarry.test.js`). The test fails when the corpus schema gains a
      field the table does not mention, when a field declared carried does not arrive, and when it
      is not in the cards schema. `fillInBlank`, `alternateOf` and `repeatOf` are recorded as not
      carried and undecided
- [x] One pinned romanization spec per language (`src/translate/romajiStyle.js`): each rule is the
      prose injected into all three romanizing prompts AND the detector `preflight`'s `romaji-style`
      check runs, in the same object, so neither can drift from the other. Rules no regex can decide
      are marked taught-but-not-linted and named in the report instead of reading as checked. The
      inline `(roman)` spellings inside a note or hint are separately checked against that same
      collection's own audited `pronunciation` field (`inline-romaji`)
- [x] The three card-quality rules the authoring doc states in prose are now mechanically detected
      (`src/cards/faceQuality.js`, reported by `preflight` at INFO): `answerable-alone` (English that
      reads as a reply with no `scene` naming the question), `production-length` (a Production face at
      or over 60 characters — split it, or ship it Recognition-only), and `near-siblings` (one
      sentence frame drilled 3+ times with only a name or number swapped). All three detect a shape;
      whether the shape is a defect stays the reviewer's call
- [x] Four more INFO shapes from the 2026-10 QA learner pass (`src/audit/checks/cardQuality.js` and
      `romanization.js`): `builder-note`, `cue-leak`, `polite-form-label` and `romaji-consistency`,
      described under the preflight section above. The `counter-hyphen` lint now also catches a fused
      minute counter (`gofun`, `yonpun`)
- [x] Card-face fixes (a note-type SPEC change: reaching a live collection needs
      `deliver --dry` then `--allow-model-change`). Both prompts are wrapped in `.prompt` at the
      answer's 26px/600, so the string the learner has to decode is no longer 20px as a question and
      26px bold as an answer; `.note-back` and the cue styles clear WCAG AA in light mode (they were
      3.5:1 and 3.1:1, computed and asserted in `test/deck/cardStyles.test.js`); the category chip is
      gone from the Recognition front, where it was an uncontrolled answer cue on 2,150 fronts, 86%
      of which have no scene; scene and hint get distinct treatment instead of two identical
      unlabelled grey lines. `Reading` is still rendered by nothing, deliberately
- [x] Per-card direction control (`dirSuspended: [1]` = Recognition only), by suspending the unwanted
      card ordinal at delivery — the only form of direction suppression in Anki that survives routine
      housekeeping (an empty front is an EMPTY card, which Tools → Empty Cards deletes with its
      review log; a build-side omission is inert on the AnkiConnect path and regenerated on the
      `.apkg` one). Unconditional for notes the deliver creates (nothing studied, nothing to
      disturb); a human unsuspend is respected forever via the per-ordinal `dir-suspended::<ord>`
      tag. Applying it to already-delivered notes is opt-in AND **currently refused**, gated on two
      unrun behaviour probes it names. Stated consequence: the `.apkg` keeps both card rows, so it no
      longer reproduces the delivered deck card-for-card. The cards schema validates the field as a
      list of whole numbers from 0 up; until 2026-12-20 it rejected every value, `[1]` included,
      because the validator had no branch for an array on a card
- [x] A notes truth-check at Gate 1 (`note-claims`): every note asserting a decomposition,
      derivation, distinction or identity, with — for each target-script form the claim names —
      whether this collection teaches a card for it. Deterministic list, human verdict. Every other
      note check in the repo is structural, and a shipped note teaching a false morphological
      analysis survived all of them
- [x] A card-face preview at the review gate (`/faces/<type>/<id>[/<unit>]`, linked from the review
      page): every card rendered through the note type's REAL `qfmt`/`afmt` and REAL CSS, both
      directions, front and back, flippable per card or all at once. The three most valuable
      authoring rules are claims about a rendered front that no surface used to show anyone. Strictly
      read-only — it renders the note type, it never pushes it, so it is not behind
      `--allow-model-change`
- [x] Spoken-form `ttsText` field (renamed from `reading`, 2026-08) — the text TTS speaks instead of the
      target whenever the written target would be misread, never rendered on any card face. Numbers stay
      as digits in `target` (natural display, e.g. `2,000えん`) while a spelled-out `ttsText`
      (`にせんえん`) drives BOTH the romaji pronunciation and the audio, since digits break the romanizer
      and TTS
- [x] Audio stage (ElevenLabs `eleven_v3`, cache segmented by model; speaks the per-card `ttsText` when set; default take only, other variants generated on demand in the dashboard; per-language TTS text normalization — Japanese strips editorial spaces so they aren't voiced as pauses)
- [x] Every clip keeps its untouched original beside the auto-trimmed take (`<hash>.orig.mp3` next to
      `<hash>.mp3`, and the same pair for Generate previews and Replace uploads). The trailing-silence
      trim used to run inside the ElevenLabs fetch and throw the raw take away, which made its mistakes
      permanent — it only ever cuts the end, so leading silence always survived and an over-eager cut
      was unrecoverable. A card now carries `audioOriginal` / `audioAuto` / `audioManual`, and the
      `audio` the deck embeds is derived from them
- [x] Kanji-orthography TTS as a per-unit opt-in. ElevenLabs mis-parses all-kana Japanese, so a
      kanji+kana form often voices more naturally — but kana→kanji is one-to-many, and a mis-pick
      puts a different word in the audio of a card whose kana face gives the learner no way to
      notice. So the conversion is stored on the card (`ttsKanji`, shown in the audio review, free to
      read and correct) separately from whether the voice reads it (`translate --kanji-tts`, set at
      unit creation because the value feeds the TTS cache key). Whether it is worth doing is still
      unmeasured: `scripts/kanji-tts-ab.mjs` is the blind A/B that would settle it, written and not
      run
- [x] The "marker audible" flag follows the clip that actually ships. It used to describe the take
      the audio stage produced and could only ever be cleared by a whole new recording — so a
      reviewer who fixed the clip by hand, which is exactly what the badge asks for, left the card
      asserting a fault it no longer had. Installing, re-cleaning or reverting a hand cut now re-asks
      the question of the shipping take, and `scripts/audit-marker-stuck.mjs` re-checks the existing
      ones. All seven live instances had already been hand-cut clear; none needed regenerating
- [x] Every clip records what text it was generated from (`audioTextHash`), read off the take's own
      content-addressed filename and never computed from the card. The audio stage's staleness check
      exempted every hand-picked, uploaded or hand-trimmed clip — about 200 live cards — so editing a
      card's text left it shipping a recording of the old words with nothing to say so. The audio
      review now badges those cards **Text changed** and offers **Keep this clip**, which records that
      a human vouched for the take (with a timestamp) rather than regenerating over their work.
      Preflight counts the same three outcomes; nothing blocks. The `audio` stage names the same
      cards when it runs, since it keeps their clips rather than regenerating them
- [x] Manual trim editor in the audio review — the table shows **Original** (with Replace / Generate)
      beside **In use** (the auto-trimmed take, or your hand cut), and **Trim…** opens a waveform with
      draggable start/end handles, snap-to-speech, and selection playback. Every cut is made from the
      original, so the handles drag freely in both directions — including back out past where the
      automatic trim landed, and "revert to automatic" is always one click away. The same
      waveform also sits inline under every In use player, the original with the cut shaded, so
      a cut that lands inside speech (an audible end marker, a clipped word) shows without
      opening anything; clicking it opens the editor. Strips decode lazily as rows scroll in
- [x] Background-noise cleanup, on by default. ElevenLabs clips carry low-frequency rumble under the
      voice (~94% of the noise energy sits below 80 Hz), which a steep low-cut removes without touching
      speech. It runs BEFORE the trim, because the rumble is loud enough to defeat silence detection
      and make the trim give up. Three chains (`standard` / `gentle` / `aggressive`) are selectable per
      card in the trim modal for the occasional clip the default handles badly;
      `ANKI_BUILDER_AUDIO_CLEANUP` sets the default or turns it off
- [x] `.apkg` deck builder (two-template model; per-language `AnkiBuilder <lang>` note type that
      auto-embeds the language's font, e.g. Japanese → Klee One). The note type carries night-mode
      CSS, HTML-escapes text fields, stores the card's `ttsText` in a note field named `Reading` (deliberately never
      rendered), and splits the front cue in two: `Scene` (the situation, e.g. "answering whose bag
      this is", shown on the front of BOTH directions and never containing the answer) and `Hint` (an
      English-side disambiguator like "the object you read", shown on the Production front only; on
      the Recognition front it is part of the answer, so there it shows on the back)
- [x] Per-language deck font — embeds a script-appropriate font (Japanese → Klee One, a Kyōkashō
      textbook face) so kana/kanji render the same on every client; `restyle-font` applies it to any
      existing `.apkg`, including third-party decks
- [x] Two review gates in the dashboard — **corpus** (exclude / inline-edit target + pronunciation /
      mark reviewed) and **audio** (audition + Generate variants, incl. Japanese kana+kanji) — with
      write-back to the run's JSON. Replaces the old per-stage HTML artifacts + `review`/`render-review`
      CLI commands
- [x] `view-deck` — reads a built `.apkg` back and renders a read-only deck-browser artifact (cards
      grouped by sub-deck, audio embedded inline per card; auto-splits large decks into parts)
- [x] `serve` — local deck-dashboard web app (Node builtins only) with two views per deck: a
      **Review** view (`/review/...`) — the guided, editable workflow across the gates (corpus →
      audio, with exclude / edit / mark-reviewed / generate / rebuild write-back and
      AI-suggested/uncertain badges) — and a read-only **Browse** view (`/deck/...`) that streams audio
      over HTTP with no size cap. A multi-lesson deck's home-page heading links to the deck-level
      review (every lesson's cards on one page, editable in place) for whole-book spot checks.
      Pluggable per-format adapters (`src/server/adapters/`); `--read-only`
      disables all editing
- [x] Deliver commits what it shipped: the dashboard's Deliver to Anki commits and pushes the files
      the dashboard wrote, and refuses (before touching Anki) when the checkout holds changes it did
      not make, is off `main`, or has unpushed commits (`src/server/dashboardGit.js`). Of what
      changes during the delivery itself, only the files the delivery reports writing are the
      dashboard's; anything else is left uncommitted and named
- [x] Deliver refuses from disk first: duplicate ids, a card with no audio, and a card to be added
      or updated whose named clip file is missing are all refused before the sync, the backup and
      any write, on the preview too (`assertDeliverableFromDisk` in `src/anki/deliver.js`)
- [x] Deliver shows an advisory preflight line: the dashboard's preview and result name the
      audit's blocking findings per collection, without the `.apkg` checks, and never block
      (`src/anki/deliverPreflight.js`)
- [x] Restore checks before it deletes: `scripts/restore-anki-backup.mjs` reads every backup file,
      refuses a probe profile, and snapshots the live decks into `<now>-pre-restore/` before the
      first delete; a failed import names the deleted deck and the file holding it
      (`src/anki/restoreBackup.js`)
- [x] `prepare` — translate → fill-in-the-blank enrichment → semantic de-dup → cross-lesson notes as
      ONE stage, chained automatically from `assemble` (`--no-prepare` opts out), so a lesson has no
      resting state between "assembled" and "reviewable". Idempotent and fail-open per step; keeps its
      claim on failure so a crash shows as interrupted. A corpus-only run dir is `incomplete` — not a
      review stage — and the dashboard files it under **Not finished**
- [x] CLI orchestrator (resumable run directories)
- [x] Build-aware dashboard — a lesson a CLI stage is currently writing renders read-only with a
      badge naming the stage, and the server refuses writes to it (409) so a stale browser tab can't
      clobber the run; a crashed build shows as interrupted and can be cleared. The audio stage merges
      its results into the current file rather than overwriting, so edits made while it ran survive
- [x] Safe deck rebuilds — the merged `.apkg` is published by atomic rename, so a reader never sees a
      half-written package, and a rebuild reads the done-set and publishes in one event-loop turn, so
      two dashboard-triggered rebuilds can't interleave
- [x] Write-once chapter cache — an extracted chapter is published images-first, chapter-file-last and
      then reused, so a re-run (or a later lesson of the same book) neither re-extracts the same 30-50
      files nor hands the extractor a chapter whose images haven't landed yet
- [x] Reserved run directories — a chapter/lesson folder is created and claimed the moment it is
      allocated, so a crashed build's claim lets the retry reclaim its own folder instead of leaking a
      fresh sequence number, and an accidental second run of the same chapter is refused outright
      rather than quietly building it twice
- [x] Review gates that check state, not history — a lesson is only offered for review once every
      pre-review pass has recorded a complete run, and only mergeable into the deck once it has passed
      that review. Enforced in the write-back, the render and the home-page bucketing from one shared
      verdict, so however a lesson got here (a bare `translate`, an interrupted `prepare`, a lesson
      built before a pass existed) it cannot present as finished when it isn't
- [x] Build lessons in order — `assemble` warns when an earlier lesson of the same book hasn't been
      marked reviewed, since the backward-dedup library is written by that sign-off; and `prepare`
      leaves its enrichment markers unset when the earlier lessons it reads aren't built yet, so a
      re-run repairs the result instead of freezing a thin one in. "Earlier" is the book's order:
      the phase builds' prior art and taught vocabulary (`src/cards/earlierUnits.js`) order units by
      `meta.chapterNumber` (spine index) with base before extras, not by folder number, so a
      supplement built late is judged where the book puts it
- [x] Atomic artifact writes — every file written while something else may be reading it (`cards.json`,
      `corpus.json`, the TTS cache, the EPUB copies, the dedup library, the markers) is published by
      writing a temp file beside it and renaming into place. The dashboard (`serve`) runs for the whole
      of a build and `JSON.parse`s these files with no try/catch, so a torn read would be a hard
      failure, not a glitch
- [x] `build-anki-deck` conversational skill
- [x] Absorbing one collection into another (2026-08-24). The Nihongo 101 course and two PDFs of
      class notes were folded into the book's extras units and the course retired, so what was two
      overlapping decks studied daily is one product. 133 cards moved keeping their card ids, which
      is what lets `deliver-to-anki.mjs` find their live Anki notes by `abid:` tag and update them in
      place with their review history rather than adding them fresh. Design, the full routing table
      and the commands that re-derive its claims: `docs/designs/nihongo-absorption-2026-08.md`
- [x] The corpus generation rewritten as scripted phases (2026-09, git tag `v2`). A chapter's base
      vocabulary and its extras drills are each built by one script whose steps cannot be skipped,
      and every semantic judgement inside them is a `claude -p` agent pinned to an explicit model and
      effort rather than an inherited one. What that buys, in the order it was needed: three
      specialists find vocabulary independently and are unioned rather than voted on, so a minority
      report survives; every image gets a verdict recorded whatever it is, so "nobody looked" stops
      reading like "nothing there", and the extras miners are handed those pictures' transcriptions
      so a drill cued only by pictures is still answerable; a coverage adversary enumerates the chapter without seeing the
      corpus, diffed in code, and a gap author turns what it found into cards rather than into a
      report for a human, along with any form an earlier lesson taught that this chapter's verbs
      lack (`src/cards/carriedForms.js`, checked on finished lessons by the `carried-forms` check:
      the dictionary form, the て-form and the ない-form, the last two computed exactly from the
      dictionary form so the gap filler cannot write the wrong one); two deduplicators decide which look-alikes are one card, one within the
      unit being built and one against every unit the collection already shipped; and each unit keeps
      an immutable as-generated snapshot, so `scripts/learning-pass.mjs` can attribute every
      reviewer edit and exclusion back to the role that produced the item. Base units hold lexical
      entries and extras hold sentences, enforced by a check rather than by convention. One shared
      card-rules document is injected into every prompt that writes cards, asserted by a test,
      because the rule that a paradigm's irregular forms are never sampled away used to live in one
      prompt and be unknown to the next. Chapters 0-16 keep their v1 conventions and are not
      rewritten; that is a stated non-goal. Design and acceptance criteria:
      `docs/designs/v2-goals-2026-09.md`
- [x] A phase that stopped early is never taken for a finished one. Phase 1 counts as finished only
      when its run report is closed and verifies and `phase-corpus.json` is on disk, and both are
      written after the last step. Re-running `assemble` on a unit where the phase threw runs the
      whole phase again, after removing and naming the files the failed run left. It refuses to
      remove anything from a unit that has cards or a reviewed corpus. Phase 2 follows the same rule:
      an extras unit's `corpus.json` is written once, after both deduplicators, so a phase that
      stopped early leaves none and `prepare` and `resume` refuse the unit. `build-extras.mjs`
      refuses an extras unit that is already built before it spends anything, cleans up after a
      failed run of its own, and only prints its closing "Next" line when `prepare` left the unit
      reviewable. The gap filler's cards go through the reconciler's per-item repairs (category,
      volunteered fields, unique id) like every other card. A coverage adversary that returns no
      enumeration is asked once more and then stops the phase, and the counts of gaps left unfilled
      and of dedup verdicts not returned are printed as notes.
- [~] Books of page images (prototype). `node scripts/remaster-epub.mjs check <book.epub>` says
  whether the pipeline can read a book (`native`, `remaster`, `glyphs` or `blocked`). A `remaster` book,
  such as a PDF converted to EPUB, is rebuilt as a text EPUB: Apple Vision OCR, one outline
  call that rebuilds the table of contents, an agent that recommends which units are worth
  converting (the owner decides), one Claude vision call per page, an OCR cross-check, a second
  reading settled against the first by Opus, figures cut out of the page images, and an end-to-end
  `verify`, then an ordinary EPUB that onboards like any other. A PDF is a source too: its pages
  are rendered and it joins the same path. Genki I is converted whole (14 chapters, 265 pages) and
  its first chapter is built. A book can be converted for `speaking-listening`, `reading-writing` or
  `everything`, and the speaking pipeline refuses a book converted for anything but the first; the
  procedure is the `convert-book` skill and the results are in
  `docs/designs/image-epub-remaster.md`. A book rebuilt after its collection exists (a new
  selection renumbers its chapters) is moved onto with `scripts/rebase-collection.mjs`, which keeps
  the slug, card ids, audio and review state.
- [x] Text books whose words are pictures. The check says `glyphs` when an otherwise ordinary EPUB
      prints hundreds of its kanji words as small pictures inside the text (Japanese for Busy People
      Book 2, 4th edition: 1,650 distinct pictures). `scripts/glyph-images.mjs` reads each picture
      twice with Sonnet and once with Apple Vision, sends any picture the three did not all agree on to
      Opus with its sentence, and writes a copy of the book with every pictured word replaced in place
      by ruby text. Nothing else in the book changes. Procedure: the `convert-book` skill, "Words
      printed as pictures".
- [x] Package freshness judged by content (2026-10-15). Every package build writes
      `<package>.apkg.inputs.json`, a digest of each unit's cards as the build read them, and
      preflight's `package-freshness` check, the gate 2 watcher and the `packaged` state all compare
      against it through one function (`src/deck/packageInputs.js`). A checkout or branch switch that
      only touches file times no longer fails preflight. A package built before the record existed is
      judged by file times until its next rebuild.
- [x] The collision check matches English more loosely (2026-10-18). Preflight's `collisions` check
      and `scripts/extras-collision-audit.mjs` group Production fronts by an English key that drops
      square brackets (keeping the word inside them) and a leading article, so "May I sit [here]?"
      meets "May I sit here?" and "A watch" meets "Watch". Round-bracketed cues such as "(casual)"
      still separate two cards. Target groups are compared exactly as before
      (`englishCollisionKey`, `src/cards/extrasTools.js`)
- [x] The exercise miner says when it did not run (2026-12-20). With no numbered blocks it makes no
      model call, and that step is now recorded as `skipped` with the reason instead of `ok` with
      nothing in and nothing out. If the chapter prints exercise headings the book config does not
      describe, the reason is a `NOTE:` that counts them, in the run report and in the notes
      `build-extras.mjs` prints. A book that heads its exercises with printed text can now describe
      them: a `numberedBlockMarkers` entry takes `{ "headingText": "EXERCISE", "label": "EXERCISE" }`
      as well as the image form (`parseNumberedBlocks`, `src/corpus/chapterOutline.js`).
- [x] The extras miners match section and block names loosely (2026-12-20). The example-sentence
      miner and the exercise miner compare the names in a reply on `sectionTitleKey`, so curly
      quotes that came back straight or a furigana-gap space no longer refuse a finished reply, and
      a heading the chapter repeats is listed once in the prompt and accounted for once
      (`distinctTitles`, `src/corpus/chapterOutline.js`).
- [x] A repeated table verdict no longer refuses the reply (2026-12-20). The table specialist
      giving one table the same verdict twice is collapsed to one and listed under `repeated` in
      `candidates/tables.json`. Two different verdicts for one table are still refused.
- [x] `assemble --lang` is checked before anything is written (2026-12-20). It must be an ISO
      639-1 code (`ja`, `es`); a language name is refused, where it used to build a unit that none
      of the language rules applied to. For a book that already has a collection the language in
      `book.json` is used when `--lang` is left out, a `--lang` that disagrees with it is refused,
      and `book.json` is never rewritten with a null language.
- [x] The build scripts take the language from the collection (2026-12-21). `--lang` is optional on
      `build-base`, `build-extras`, `build-audio`, `final-review`, `learning-pass` and `shadow-run`,
      and is refused when it is not a code or disagrees with what the collection declares. Two of
      them used to assume Japanese when it was missing, and the value after `--lang` was also
      counted as a positional argument, so `build-audio.mjs --lang ja <dir> <n>` read "ja" as the
      collection folder (`src/cli/scriptLanguage.js`).
- [x] Phase 1 is told what the learner already knows (2026-12-21). The chapter reader and the gap
      filler get the list of words earlier lessons taught and leave them out unless the meaning is
      new. Before, 296 of the 696 cards phase 1 made for Lessons 18 to 24 repeated an earlier card,
      and the reviews cut 282 of them by hand (`src/agents/knownWords.js`). The coverage adversary
      is not told, so its reading stays independent.
- [x] A book can follow another book (2026-12-21). `"series": { "follows": "<slug>" }` in a
      collection's `book.json` makes everything the earlier volume teaches count as learned: in the
      phase 2 authors' vocabulary, the backward and forward flags, the carried verb forms, and the
      `untaught-words` and `carried-forms` checks. It runs one way, chains for a third volume, and is
      refused when it cannot be followed (`src/cards/series.js`, the `series-marker` check). The
      decks stay separate. Busy People Book 2 follows Book 1 (declared 2026-12-21).
- [x] A book can choose where its folder numbers start (2026-12-21). `"firstChapterFolder": 1` in
      a collection's `book.json` puts its first unit in `chapter-1` instead of `chapter-0`, so a book
      with no front-matter unit keeps Lesson N in `chapter-N` (`bookFirstChapterFolder`,
      `src/cli/outputPaths.js`). It only applies before the first folder exists. Busy People Book 2
      sets it.
- [x] A book profile (2026-12-21). The library `book.json` can hold `profile`: what the book calls
      each section and what it holds, its notation and its script (`src/corpus/bookProfile.js`).
      Every chapter-reading role in phases 1 and 2 gets it as `{{BOOK_PROFILE}}`, and the prompts
      that named Busy People Book 1's sections now speak in kinds. Sections a book prints as styled
      text rather than headings are added to what a role must account for (`parseSections`), which
      takes Book 2 from 669 section titles to 938. A heading with no text, such as a lesson's title
      image, is not on that list, since a role has no title to report it by. `node scripts/book-profile.mjs <hash>` checks a
      profile against its book, and the onboarding survey now counts printed titles, so it can
      suggest a `headingText` marker. Both Busy People books have a drafted profile.
- [x] Kanji as the book prints it (2026-12-21). `docs/card-rules-shared.md` tells every card-writing
      pass to write the target as printed and put a printed reading in `ttsText`, with no furigana on
      the card; before, only the v1 prompt said so. The taught-word check (`findUnteachable`,
      `src/agents/extrasVocabulary.js`) also compares a card's `ttsText`, so 友だち is not reported
      as untaught where ともだち was taught. Busy People Book 2 needs this from Lesson 2.
- [x] Gate 1 is handed over by one command (2026-12-21). `node scripts/finalize-base.mjs <unit>`
      runs the chapter outline, the image list, the vocabulary diff, the adversary learnings, the
      base final review, validate and preflight in order, and prints the review link only if every
      step ran and neither preflight nor the final review said no (`src/cards/finalizeBase.js`).
- [x] Phase 1 no longer makes pattern cards (2026-12-21). The table specialist and the chapter
      reader were told to keep a `〜` in a target, which the shared rules forbid and the
      `placeholder-target` check fails; six such cards in chapters 18 to 20 were cut by hand. Both
      prompts now card the bare word (`さん`) or a complete example the book prints, and the shared
      card rules say so for every pass, after the gap filler carded `〜め` on a Lesson 19 test run.
- [x] One gap-author sentence can close several gaps (2026-12-21). `fillsGap` may name them in one
      string, split on `;` or `,` with a trailing note in brackets ignored, or as an array
      (`namedHandles`, `src/agents/gapAuthor.js`). An exact match had failed Lesson 19's extras
      phase over a gap the model had filled.
- [x] A book hint that is a list of objects reaches the agents as text (2026-12-21). Busy People
      Book 1's `numberedBlockMarkers` had been printed in the phase 1 prompts as
      "[object Object],[object Object]" (`renderBookHints`, `src/corpus/bookConfig.js`).
- [x] The extras prompts no longer state what a book teaches (2026-12-20). The example-sentence
      miner, the inventive author and the gap author said a noun-modifying verb clause "is not
      taught in this book", which was true of Busy People Book 1 only. They now say a grammar frame
      counts as taught when something the prompt gives them uses it, and name that clause as the one
      most likely to slip in.
- [~] Reading decks (in progress; design and build order in `docs/designs/reading-decks/`). A
  second deck kind whose card shows the written form alone on a silent front, with the English, the
  romaji and the audio on the back. Built so far: the `everything` conversion purpose, and the reading note
  type (`AnkiBuilder <lang> Reading`, one template, its own id), which the `.apkg` builder writes
  one card per note for, and collection identity: a collection is a book plus a deck kind, so one
  book carries a speaking and a reading collection with separate folders, dedup corpora, Anki
  parent decks and note types. The reading card rules (`docs/card-rules-reading.md`) and the
  Japanese reading plugin (`src/reading/readingSchemes.js`: the kanji spelling is the card, single
  kanji are carded without audio, kanji words carry a kana reading for the romaji and the voice is given the written form) are built. A word the
  book prints with two readings (七人) lists both on its romaji line (`shichi-nin / nana-nin`) and is
  voiced from the first. The
  reading extraction is built (`scripts/build-reading.mjs`: three reading agents, a merge that
  enforces the rules, a coverage adversary), and so are its preflight checks
  (`src/audit/checks/reading.js`; a reading collection skips the speaking-only checks and says
  which, and `reading-phrase` flags a front that reads as a sentence or a particle phrase, since
  the deck cards words only; `reading-distinct-english` flags two different words or two kanji in
  one collection that give the same English answer). A Japanese reading collection cards its kana words once, in one kana deck chosen from the
  whole book (`--book-pass`; sound coverage first, then 150 hiragana and 150 katakana words), and its
  chapters card kanji only. Every kanji a word uses gets its own silent card with its readings on the
  romaji line, generated in the first chapter that uses it from a kanji dictionary
  (`scripts/build-kanji-dictionary.mjs`, KANJIDIC2) and checked by a review agent, until the book's own
  kanji table replaces the data. Every kanji card's readings are completed to the official school
  list (常用漢字表, `scripts/build-joyo-readings.mjs`), and a kanji with exactly one reading is voiced.
  The list's narrow-use readings are kept apart and are never added by default; one already on a card
  (a deck word uses it) survives a rebuild.
  A kanji an earlier chapter carded as a character and a later chapter teaches as a word becomes the
  voiced word card, rewritten in place under the same id, both at the later chapter's merge and in the
  book pass, and every drop is logged in `reading-report.json`. A kanji the book reads two ways as a
  word (年, 後) stays silent with both senses, and the colour nouns 赤 青 白 黒 count as taught words.
  Preflight's `reading-kanji-taught-as-word` (ACK) names a silent kanji card a chapter teaches as a
  word, and `reading-uncarded-kanji` (ACK) names a kanji a shipping word uses that has no card
  anywhere in the collection, which is what a word added outside the chapter build (an addition, the
  vocabulary scan) leaves behind unless its kanji are carded with it. The existing Genki chapters were done before this rule and were fixed by a one-shot backfill,
  `scripts/backfill-reading-word-cards.mjs` (SPENT, 2026-10-18: 39 kanji cards became voiced words,
  年 and 後 kept silent with both senses; 有 stays silent, since the reading a reader gave it was 有る's).
  A chapter cards every word it puts in front of the learner, wherever it appears (dialogues,
  exercises, Culture Notes too), except a word a later chapter's vocabulary list introduces, which the
  merge holds back for that chapter (`src/reading/laterVocabulary.js`); English the book does not give
  is flagged AI-suggested. `scripts/reading-vocab-scan.mjs <collectionDir> [--dry]` runs the chapter
  reader with that rule over a collection built before it (one call per chapter) and writes the
  candidate words to `qa/<slug>/<date>/vocab-scan.jsonl` for the owner to choose from; it changes no
  deck data. A form the deck holds as an excluded card is reported as `excluded` with the reason,
  not as a candidate, so a decision already made is not put to the owner a second time.
  The operator procedure is the `build-reading-deck` skill.
- [ ] End-to-end: build a real travel deck and verify it in Anki

There is no limitations log: a correction goes where the thing is enforced, which is a prompt, a
check, `SKILL.md`, or a comment at the code site (CLAUDE.md golden rule 5). A choice that is settled
rather than pending lives in [`DECISIONS.md`](./.harness/custom/docs/DECISIONS.md), and an unshaped
thought goes in `.harness/tracking/IDEAS.jsonl`. The `TASKS.json` backlog belongs to the retired build
harness and is a historical record: nothing reads it.
