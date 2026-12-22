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

A one-off migration is deleted once it has run against the live decks; git keeps it. The fourteen
removed on 2026-12-21 are readable with `git show c3f200d:scripts/<name>.mjs`. Until a new one is
deleted, its header starts `// SPENT:` and it exits 1 and explains itself unless it is given
`--i-know-this-is-spent`. `test/scripts/spentMigrations.test.js` classifies every script.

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
  the unit.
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
  unreviewed again, with what was accepted printed under it. `INFO` never affects the exit code; its
  findings are counted in the default report and listed under `--verbose`.

One ACK check guards the rule that a card the deck wrote works for someone studying the book in
order (QA rulings 5 and 6, 2026-10-18). `untaught-words` (`src/audit/checks/untaughtWords.js`) takes
every `aiSuggested` or `addition` sentence card, marks what the book has taught by that card's unit in
book position (the earlier units by `meta.chapterNumber`, plus its own chapter's base unit and word
cards), and names any content word left over that the card's note does not gloss. The fix is a gloss
in the note, a swap for a word the learner has met, or a cut when the grammar is untaught. A word the
note does gloss is listed by the INFO check `untaught-words-glossed` instead. It is a containment
test over kana, not a parser, so a finding can be a false match (an unmarked name, an inflection it
cannot see), which is why it is ACK and not FAIL. Verbs are also found a second way, by their
endings (`src/cards/uncardedVerbs.js`): ます, てください, ないでください or まえに is walked back to
the ます entry the deck would card, which catches a verb whose kana sit inside an unrelated word
(おきます inside おおきい).

A second ACK check reads each Japanese card's kana against its own romaji. `small-kana`
(`src/audit/checks/romanization.js`) is for books converted from page images, where the scan can
turn a small kana into a large one: しょくじ (`shokuji`, "meal") arrives as しよくじ. The romaji is
made from the word that was meant, so the two disagree. A large や, ゆ or よ after an i-column kana
is two syllables, and the check flags the card when the romaji does not spell both (`shiyo`,
`kiya`). びよういん (`biyōin`) and おみやげ (`omiyage`) pass. It cannot see a wrong kana whose romaji
agrees with it, or a lost small っ.

One FAIL check is about git and not about cards. `reviewed-untracked`
(`src/audit/checks/tracked.js`) names any `cards.json` or `corpus.json` of a reviewed or done unit
that git does not track. Git is the only backup the reviewed JSON has, and a new unit's files stay
untracked until somebody adds them. An unreviewed unit is not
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
it.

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
unknown flag, `--scope` or `--only` id exits 2 with the valid values, and a run that selects no
checks says so instead of saying clean.

An acceptance is never removed, so one can outlive its finding: the card was fixed or cut and the
entry in `.preflight-accepted.json` now matches nothing. Each collection's section ends with a note
counting those (`N accepted finding(s) no longer match anything`), and `--verbose` lists them with
the message that was accepted. It is a note and not a finding, it never blocks, and nothing edits
the file. An acceptance is only judged when its check ran and looked, so `--only` and a skipped
check leave it out (`src/audit/staleAccepted.js`).

`npm run validate:decks` is now `preflight --schema-only` through the same loader, so the two
commands cannot disagree about which directories are units. Both schemas require `meta`, `items`,
`meta.targetLanguage` and `meta.sourceType`.

`npm run check` is `ci && validate:decks && preflight`: the full gate over tracked code and on-disk
deck state. Run it before handing over a review link and before a deliver. It is deliberately NOT in
the `pre-push` hook, which stays `npm run ci` only, because preflight asserts on deck state git
does not hold.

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

What is built, grouped by area of the tool. Each entry says what exists now, where it lives and what
to watch for; how it got that way is in git. `[~]` marks an area still being built.

### Sources and corpus building

- [x] **Bundled templates**: language-agnostic English vocabulary with categories
      (`travel-essentials`, `numbers`); the language is chosen at build time.
- [x] **Dictated lessons**: `assemble --words` builds a course lesson from a word list.
- [x] **EPUB chapters, phase 1 (base vocabulary)**: one script whose steps cannot be skipped, every
      semantic judgement a `claude -p` agent pinned to an explicit model and effort (design:
      `docs/designs/v2-goals-2026-09.md`, git tag `v2`). Three specialists (tables, the whole
      chapter, images) find vocabulary independently and are unioned rather than voted on. Every
      image gets a recorded verdict and transcription. A coverage adversary enumerates the chapter
      without seeing the corpus, diffed in code, and a gap author turns what it found into cards,
      along with the dictionary, て- and ない-forms an earlier lesson taught that this chapter's verbs
      lack (`src/cards/carriedForms.js`; the て- and ない-forms are computed, not written by a model).
      Two deduplicators decide which look-alikes are one card, within the unit and against every
      unit the collection already shipped. Each unit keeps an immutable `as-generated.json`
      snapshot. Base units hold lexical entries, enforced by a check. Phase 1 never makes a pattern
      (`〜`) card. The chapter reader and gap filler are given the words earlier lessons taught
      (`src/agents/knownWords.js`) and leave them out unless the meaning is new; the adversary is
      not, so its reading stays independent.
- [x] **EPUB chapters, v1 extraction**: the older single pass, still selectable with
      `assemble --extraction v1`. Chapters 0-16 of Busy People Book 1 were built with it and are
      not rewritten. Its response reports which images the model opened or dismissed, diffed
      against what the chapter references, and its prompt carries `{{CARD_FACES}}`.
- [x] **Phase 2 (the extras unit)**: `scripts/build-extras.mjs`, built from the vocabulary gate 1
      approved. Three miners take every complete sentence the chapter prints (drills, model
      sentences, dialogue), handed the base unit's picture transcriptions so picture-cued drills
      are answerable; a gap author fills computed gaps (one sentence may close several, `fillsGap`
      split on `;` or `,`); an inventive author adds at most 20% on top. The exercise miner runs
      only on blocks the book's `numberedBlockMarkers` describe (image markers, or
      `{ "headingText": "EXERCISE", "label": "EXERCISE" }`) and records itself `skipped` with a
      reason, plus a `NOTE:` counting exercise headings the config does not describe. The miners
      match section names loosely (`sectionTitleKey`, `distinctTitles`). The prompts state no
      book-specific grammar: a frame counts as taught when something in the prompt uses it.
- [x] **One shared card-rules document** (`docs/card-rules-shared.md`) is injected into every
      prompt that writes cards, asserted by a test. It includes writing the target as the book
      prints it, with any printed reading in `ttsText` and no furigana.
- [x] **Pedagogical sort**: every assembled corpus is reordered so vocabulary comes before the
      sentences built from it; `--no-sort` opts out.
- [x] **`prepare`**: translate → fill-in-the-blank enrichment → semantic de-dup → cross-lesson
      notes → number readings as one stage, chained from `assemble` (`--no-prepare` opts out).
      Idempotent; keeps its claim on failure so a crash shows as interrupted. The drill steps are
      skipped on templates and on phase-built units.
- [x] **Translation**: one Sonnet-medium call per group. Every corpus field has a recorded
      decision about whether `translate` copies it onto the card
      (`test/model/corpusFieldCarry.test.js`, which fails on a field it does not mention).
- [x] **Book hints** (in the book's `book.json`), drafted by the `onboard-epub` skill; a hint that is a list of objects reaches the
      agents as text (`renderBookHints`, `src/corpus/bookConfig.js`).
- [x] **Book profile** (`profile` in the library `book.json`): what the book calls each section and what it holds, its notation and script
      (`src/corpus/bookProfile.js`). Every chapter-reading role in phases 1 and 2 gets it as
      `{{BOOK_PROFILE}}`. Sections printed as styled text rather than headings are added to what a
      role must account for (`parseSections`); a heading with no text is not.
      `node scripts/book-profile.mjs <hash>` checks a profile against its book and prints a real
      excerpt under each label, since a label drafted from a heading's name can be wrong. A profile
      stays `"confirmed": false`, with its doubts in `openQuestions`, until the owner confirms it
      against the pages; until then that script and `build-base.mjs` print a warning. Both Busy
      People books have a draft, neither confirmed: Book 2's was parked on 2026-12-22 until the
      printed book is to hand, with PHRASE POWER likely model sentences rather than a word list.
- [x] **A book that follows another**: `series: { "follows": "<slug>" }` in the collection's
      `book.json` means everything the earlier volume teaches counts as learned
      (authors' vocabulary, backward and forward flags, carried verb forms, `untaught-words`,
      `carried-forms`). One way only, chains for a third volume, decks stay separate
      (`src/cards/series.js`, the `series-marker` check). Busy People Book 2 follows Book 1.
- [x] **Where folder numbers start**: `firstChapterFolder: 1` in `book.json` puts the first unit in `chapter-1` so Lesson N lives in `chapter-N`
      (`bookFirstChapterFolder`, `src/cli/outputPaths.js`); it applies only before the first
      folder exists. Book 2 sets it.
- [x] **Language checks**: `--lang` must be an ISO 639-1 code. For an existing collection it is
      optional on `assemble`, `build-base`, `build-extras`, `build-audio`, `final-review`,
      `learning-pass` and `shadow-run`, taken from the collection, and refused when it disagrees
      (`src/cli/scriptLanguage.js`).
- [x] **Whole-book artifacts** (`conventions.md`, `taught-index.json`) record the prompt hash,
      model, effort and chapter count beside them, and `assemble` warns when the prompt has changed.
      Nothing regenerates them automatically. The taught index is its own command,
      `anki-builder epub taught-index <hash>`.

### Build safety and recovery

- [x] **Pass ledger and `resume`**: every model pass records ok / failed / skipped with a reason in
      `meta.passes` (written by `assemble`, `translate` and `prepare`). A FAIL-tier preflight check
      keeps a unit with an incomplete pass from a review gate, and `anki-builder resume --run <dir>`
      re-runs exactly what failed (`--dry` first). A usage-limit refusal is never retried and stops
      the passes queued behind it; any other failed call is retried once after five seconds.
- [x] **A phase that stopped early is never taken for a finished one.** Phase 1 counts as finished
      only when its run report is closed and `phase-corpus.json` exists; phase 2 writes
      `corpus.json` once, after both deduplicators. Re-running removes and names the failed run's
      files, and never touches a unit with cards or a reviewed corpus. `build-extras.mjs` refuses an
      extras unit that is already built before spending anything. A coverage adversary that returns
      nothing is asked once more and then stops the phase.
- [x] **Reserved run directories**: a chapter or lesson folder is claimed when allocated, so a
      crashed build's retry reclaims it and a second run of the same chapter is refused.
- [x] **Write-once chapter cache**: images first, chapter file last, then reused.
- [x] **Atomic writes**: `cards.json`, `corpus.json`, the TTS cache, EPUB copies, the dedup library
      and the markers are written to a temp file and renamed into place, because the dashboard reads
      them during builds.
- [x] **Build lessons in order**: `assemble` warns when an earlier lesson is not yet reviewed, and
      `prepare` leaves its markers unset when the lessons it reads are not built. "Earlier" is book
      order (`meta.chapterNumber`, base before extras; `src/cards/earlierUnits.js`).
- [x] **Gates check state, not history**: a lesson is offered for review only when every pre-review
      pass recorded a complete run, and merged into the deck only once reviewed, from one shared
      verdict used by the write-back, the render and the home page.

### Card content and checks

- [x] **Romanization**: one pinned spec per language (`src/translate/romajiStyle.js`) holds both the
      prose injected into the three romanizing prompts and the detector preflight's `romaji-style`
      runs. Rules no regex can decide are named as not linted. Inline `(roman)` spellings in notes are
      checked against the collection's own `pronunciation` (`inline-romaji`), and `counter-hyphen`
      catches fused minute counters (`gofun`).
- [x] **`ttsText`**: the text TTS speaks instead of the target when the written form would be
      misread (digits stay in `target`, `にせんえん` drives the romaji and the audio). Never rendered on
      a face. The taught-word check (`findUnteachable`, `src/agents/extrasVocabulary.js`) compares it
      too, so 友だち counts as taught where ともだち was.
- [x] **Coverage scripts**: `scripts/vocab-coverage.mjs` (the chapter's vocabulary headwords against
      the cards) and `scripts/paradigm-grid.mjs` (a paradigm cell by cell across the collection). A
      headword the book glosses "(fictitious …)" is a name and is not reported.
- [x] **Card-shape checks** (preflight INFO, `src/cards/faceQuality.js`,
      `src/audit/checks/cardQuality.js`): `answerable-alone`, `production-length` (60+ characters),
      `near-siblings`, `builder-note`, `cue-leak`, `polite-form-label`, `romaji-consistency`, and
      `place-name-card` (a kana name plus a place noun, such as えびすえき). Each detects a shape and
      leaves the verdict to the reviewer.
- [x] **`note-claims`**: lists every note asserting a decomposition, derivation, distinction or
      identity, and whether the collection cards each form it names. The truth of each is the
      reviewer's call at gate 1.
- [x] **Collision matching** ignores square brackets and a leading article in the English key, so
      "May I sit [here]?" meets "May I sit here?"; round-bracketed cues still separate cards
      (`englishCollisionKey`, `src/cards/extrasTools.js`).
- [x] **Table verdicts**: a repeated identical verdict is collapsed and listed under `repeated` in
      `candidates/tables.json`; two different verdicts for one table are refused.
- [x] **Gate 1 handover**: `node scripts/finalize-base.mjs <unit>` runs the outline, image list,
      vocabulary diff, adversary learnings, base final review, validate and preflight, and prints the
      review link only if all ran and neither preflight nor the final review said no
      (`src/cards/finalizeBase.js`).

### Audio

- [x] **Audio stage**: ElevenLabs `eleven_v3`, cache segmented by model, speaks `ttsText` when set.
      One default take per card; other variants are generated on demand in the dashboard. Per-language
      text normalisation (Japanese strips editorial spaces).
- [x] **Originals are kept**: every clip keeps its untouched original beside the trimmed take
      (`<hash>.orig.mp3`). A card carries `audioOriginal` / `audioAuto` / `audioManual`, and the
      embedded `audio` is derived from them.
- [x] **Noise cleanup**, on by default, runs before the trim: a steep low-cut for ElevenLabs' rumble.
      Three chains (`standard` / `gentle` / `aggressive`) per card; `ANKI_BUILDER_AUDIO_CLEANUP` sets
      the default or turns it off.
- [x] **Manual trim editor**: **Original** beside **In use**, a waveform with draggable handles and
      snap-to-speech, every cut made from the original. A waveform strip with the cut shaded sits
      under every In use player.
- [x] **"Marker audible" follows the shipping clip**: installing, re-cleaning or reverting a hand cut
      re-checks the take that ships, and `scripts/audit-marker-stuck.mjs` re-checks existing flags.
- [x] **Text-changed detection**: every clip records the text it was generated from
      (`audioTextHash`, read from the take's filename). The audio review badges a mismatch **Text
      changed** and offers **Keep this clip**; preflight counts the outcomes; nothing blocks.
- [x] **Kanji-orthography TTS** as a per-unit opt-in (`translate --kanji-tts`): the conversion is
      stored on the card (`ttsKanji`) for review. Whether it sounds better is unmeasured:
      `scripts/kanji-tts-ab.mjs` is the blind A/B, written and not run.

### Deck packages and the note type

- [x] **`.apkg` builder**: two templates (Recognition and Production) on a per-language
      `AnkiBuilder <lang>` note type with night-mode CSS, escaped fields, the language's embedded
      font (Japanese → Klee One), and `ttsText` stored in a `Reading` field that is never rendered.
      `Scene` shows on both fronts and never holds the answer; `Hint` shows on the Production front
      only. Both prompts render at the answer's size, the cue styles meet WCAG AA in light mode
      (`test/deck/cardStyles.test.js`), and the Recognition front carries no category chip. A change
      to the note type reaches a live collection only through `deliver --dry` then
      `--allow-model-change`.
- [x] **Per-card direction**: `dirSuspended: [1]` makes a card Recognition-only by suspending that
      card at delivery (an empty front would be deleted by Empty Cards with its review log). Applied
      to notes the deliver creates; a human unsuspend is respected via a `dir-suspended::<ord>` tag;
      applying it to already-delivered notes is refused until two behaviour probes are run. The
      `.apkg` keeps both cards.
- [x] **Safe rebuilds**: the merged `.apkg` is published by atomic rename, and a rebuild reads the
      done-set and publishes in one event-loop turn.
- [x] **Freshness by content**: every build writes `<package>.apkg.inputs.json`, a digest of each
      unit's cards, compared by preflight's `package-freshness`, the gate 2 watcher and the
      `packaged` state through `src/deck/packageInputs.js`.
- [x] **`restyle-font`** embeds the language font into any `.apkg`, third-party decks included.
- [x] **`view-deck`** renders a built `.apkg` as a read-only browser page, splitting large decks.
- [x] **Real import test**: `npm run test:apkg-import` imports a built package into a throwaway
      collection with the pinned `anki` Python package; it runs as its own GitHub CI job.

### The dashboard (`serve`)

- [x] **Review** view (`/review/...`): the editable gates (corpus: exclude, inline edits, Mark
      reviewed; audio: audition, Generate variants including kana+kanji, Replace, trim, Mark done),
      with AI-suggested and Uncertain badges. A deck-level review puts every lesson on one page.
- [x] **Browse** view (`/deck/...`): read-only, audio streamed over HTTP with no size cap.
- [x] **Card faces** (`/faces/...`): every card through the note type's real templates and CSS, both
      directions, read-only.
- [x] **Build-aware**: a lesson a CLI stage is writing renders read-only with a badge, and writes to
      it get 409. The audio stage merges its results into the current file, so edits made while it
      ran survive.
- [x] Pluggable per-format adapters (`src/server/adapters/`); `--read-only` disables all editing.
      Writes must come from localhost with the dashboard's own Origin.

### Delivery to Anki

- [x] **Deliver commits what it shipped**: the dashboard's Deliver commits and pushes the files it
      wrote, and refuses before touching Anki when the checkout holds changes it did not make, is
      off `main`, or has unpushed commits (`src/server/dashboardGit.js`).
- [x] **Refuses from disk first**: duplicate ids, a card with no audio, or a missing clip file are
      refused before the sync, the backup and any write, on the preview too
      (`assertDeliverableFromDisk`, `src/anki/deliver.js`).
- [x] **Advisory preflight line** in the preview and result, never blocking
      (`src/anki/deliverPreflight.js`).
- [x] **AnkiConnect calls time out** after 2 minutes (15 for `sync` and `exportPackage`).
- [x] **Restore checks before it deletes**: `scripts/restore-anki-backup.mjs` reads every backup
      file, refuses a probe profile, and snapshots the live decks into `<now>-pre-restore/` first
      (`src/anki/restoreBackup.js`).
- [x] **Absorbing one collection into another**: the Nihongo 101 course and two PDFs of class
      notes were folded into Busy People Book 1's extras units, keeping card ids so delivery updated
      the live notes in place (`docs/designs/nihongo-absorption-2026-08.md`).

### Books the pipeline cannot read directly

- [~] **Books of page images** (prototype). `node scripts/remaster-epub.mjs check <book>` says
  `native`, `remaster`, `glyphs` or `blocked`. A `remaster` book (a PDF, or an EPUB of page
  images) is rebuilt as a text EPUB: Apple Vision OCR, an outline call for the table of contents,
  an agent recommending which units to convert (the owner decides), one Claude vision call per
  page, an OCR cross-check, a second reading settled by Opus, figures cut from the pages, and an
  end-to-end `verify`. A book is converted for `speaking-listening`, `reading-writing` or
  `everything`, and the speaking pipeline refuses anything but the first. Genki I is converted
  (14 chapters, 265 pages). A book rebuilt after its collection exists is moved onto with
  `scripts/rebase-collection.mjs`, keeping slug, card ids, audio and review state. Procedure: the
  `convert-book` skill; results in `docs/designs/image-epub-remaster.md`.
- [x] **Words printed as pictures**: for a `glyphs` book (Busy People Book 2, 4th edition: 1,650
      distinct pictures), `scripts/glyph-images.mjs` reads each picture twice with Sonnet and once
      with Apple Vision, sends disagreements to Opus with their sentence, and writes a copy of the
      book with each pictured word replaced by ruby text. Procedure: `convert-book`, "Words printed
      as pictures".

### Reading decks

- [~] **Reading decks** (design and build order in `docs/designs/reading-decks/`): a second deck
  kind whose card shows the written form on a silent front, with the English, romaji and audio
  on the back. A collection is a book plus a deck kind, so one book has separate speaking and
  reading folders, dedup corpora, parent decks and note types. Procedure: the
  `build-reading-deck` skill. Built so far:
- [x] Reading: the note type (`AnkiBuilder <lang> Reading`, one template, its own id, one card
      per note in the `.apkg`) and the `everything` conversion purpose.
- [x] Reading: the card rules (`docs/card-rules-reading.md`) and the Japanese plugin
      (`src/reading/readingSchemes.js`): the kanji spelling is the card, kanji words carry a kana
      reading for the romaji, and a word with two readings (七人) lists both and is voiced from the
      first.
- [x] Reading: extraction (`scripts/build-reading.mjs`: three reading agents, a merge that enforces the
      rules, a coverage adversary). A chapter cards every word it shows the learner, except one a
      later chapter's vocabulary list introduces (`src/reading/laterVocabulary.js`); English the
      book does not give is flagged AI-suggested.
- [x] Reading: kana words carded once per book in one kana deck (`--book-pass`: sound coverage first, then
      150 hiragana and 150 katakana words), with chapters carding kanji only.
- [x] Reading: a silent card for every kanji a word uses, made in the first chapter that uses it from
      KANJIDIC2 (`scripts/build-kanji-dictionary.mjs`) and checked by a review agent, its readings
      completed to the 常用漢字表 (`scripts/build-joyo-readings.mjs`; narrow-use readings kept apart).
      A kanji with exactly one reading is voiced. A kanji an earlier chapter carded as a character
      and a later chapter teaches as a word becomes the voiced word card under the same id; one the
      book reads two ways as a word (年, 後) stays silent with both senses; drops are logged in
      `reading-report.json`.
- [x] Reading: preflight checks (`src/audit/checks/reading.js`): speaking-only checks are skipped and named;
      `reading-phrase`, `reading-distinct-english`, `reading-kanji-taught-as-word` (ACK) and
      `reading-uncarded-kanji` (ACK).
- [x] Reading: `scripts/reading-vocab-scan.mjs <collectionDir> [--dry]`: runs the chapter reader over an
      older collection and writes candidate words to `qa/<slug>/<date>/vocab-scan.jsonl` for the
      owner to choose from, reporting forms the deck already excluded as `excluded`.

### Not yet done

- [ ] End-to-end: build a real travel deck and verify it in Anki.

There is no limitations log: a correction goes where the thing is enforced, which is a prompt, a
check, `SKILL.md`, or a comment at the code site (CLAUDE.md golden rule 5). A choice that is settled
rather than pending lives in [`DECISIONS.md`](./.harness/custom/docs/DECISIONS.md), and an unshaped
thought goes in `.harness/tracking/IDEAS.jsonl`. The `TASKS.json` backlog belongs to the retired build
harness and is a historical record: nothing reads it.
