---
name: build-anki-deck
description: Build or extend an Anki deck. Three pathways - continue an EPUB book, retrofit lesson notes into finished units, or build an ad-hoc deck from a word list or template.
---

# Build an Anki Deck

This skill covers every way cards get made here. **Step 0 picks the pathway**, and the three are
genuinely different jobs, not variations on one: they have different sources, different gates, and
different failure modes.

This file is the workflow spine: the steps, the commands, and the gates. Depth lives in the reference
files below; load one when its topic comes up.

**This file is normative for operator procedure.** When SKILL.md and any other document disagree
about what to DO — the order of steps, which command to run, what a gate means — SKILL.md wins and
the other document is wrong and should be fixed. `docs/PIPELINE.md` is authoritative for the
complementary question of how the code is wired internally; `README.md` for what is currently
implemented. If SKILL.md disagrees with the CODE, the code wins: fix the doc in that same commit.

## Reference files

- [references/card-authoring-rules.md](references/card-authoring-rules.md): rules about card
  content and card-set shape (glosses, scenes/hints/notes, collisions, number readings, verb citation
  forms, ordering, the cross-lesson note pass). Load it whenever you author, edit, or audit cards,
  together with [docs/card-rules-shared.md](../../../docs/card-rules-shared.md). The shared file is
  what every model pass is given, and it holds rules the reference does not restate (a proper name
  is not a card, for one), so a session writing cards by hand has to open it itself.
- [references/augment-pathway.md](references/augment-pathway.md): the whole of pathway 2, retrofitting
  notes into units that are already finished. Routing, the duplicate traps, the merge, the additions
  gates. Load it whenever the work is a retrofit rather than a build.
- [references/extras-pass.md](references/extras-pass.md): what an extras unit is FOR, the rules its
  cards must not break, and the duplicate/collision audits. Phase 2 automates the mining; this file
  is still what the phase's output is judged against.
- [references/template-creation.md](references/template-creation.md): the flow for adding a new
  reusable bundled template. Load it when the user wants a template that doesn't exist yet.
- [references/audio-pipeline.md](references/audio-pipeline.md): audio internals (the TTS end marker,
  variant takes, trim/cleanup, the cache, re-run semantics). Load it for any audio question beyond
  "run the stage and review the clips".
- [references/deliver.md](references/deliver.md): deliver-to-anki, backups and restore, rules for
  the AnkiConnect-managed collection. Load it before delivering to or restoring the user's Anki.
- [docs/PIPELINE.md](../../../docs/PIPELINE.md): the implementation-internals companion, covering
  how the stages are wired in code.

## Prerequisites and setup

- A run directory where artifacts will be stored.
- Optional: an EPUB file if building from a book.
- Optional (needed for audio): `ELEVENLABS_API_KEY`. Get a key at https://elevenlabs.io, then
  `cp .env.example .env` and add `ELEVENLABS_API_KEY=sk_...` to `.env`. The CLI loads `.env`
  automatically; the file is gitignored.

That is the only required env var. Local state always lives in `.anki-builder/` inside this repo
(gitignored), nothing to configure. Optional knobs (`ANKI_BUILDER_TTS_MODEL`,
`ANKI_BUILDER_TRIM_AUDIO`, `ANKI_BUILDER_AUDIO_CLEANUP`, `ANKI_BUILDER_TTS_END_MARKER`,
`ANKI_BUILDER_TRANSLATE_EFFORT`, `ANKI_BUILDER_BACKUP_KEEP`, `ANKI_BUILDER_BACKUP_ROOT`) are covered
where they apply in the reference files.

## The shape of the workflow

**A chapter is the unit of work, and it passes THREE gates.** Not a lesson: a chapter produces two
units, its base vocabulary and its extras drills, and they share one audio review at the end.

| Gate | What you check | On what | Sign-off |
| --- | --- | --- | --- |
| **1. Base corpus** | English + target + pronunciation | `chapter-N` | **Mark reviewed** |
| **2. Extras corpus** | the same, on the drill sentences | `chapter-N-extras` | **Mark reviewed** |
| **3. Audio** | every clip, both units at once | the chapter | **Mark done** |

```
1. BASE     chapter → vocabulary corpus → GATE 1
2. EXTRAS   approved vocabulary → sentence corpus → GATE 2
3. AUDIO    both units → ElevenLabs → GATE 3 → done
                                   → the learning pass
```

**The order is the design, not a convention.** Extras sentences are authored against vocabulary a
human has ALREADY approved, so excluding a base card can never orphan a sentence built on it. And no
TTS credit is spent on any card that might still be cut, because audio comes after both content
gates.

**Three gates is one fewer than v1 had**, and the one that went is the point. v1 ran
base→corpus→audio→done and then started extras as a whole second arc months later, which meant a
chapter's two units were audio-reviewed months apart and every chapter cost four visits. Moving audio
to the end keeps the ordering and drops a gate.

**There is a fourth review, and it is not a chapter state.** The **Additions** review
(`/additions/<type>/<id>`) covers cards RETROFITTED into a unit that is already finished, which is
pathway 2. Its gates are per CARD, not per unit, and there are TWO of them:

| Gate | What you check | Sign-off | Field |
| --- | --- | --- | --- |
| **Additions, content** | English + target + pronunciation | **Approve** | `additionReviewed` |
| **Additions, audio** | the card's clip | **Mark ready** | `additionDone` |

A retrofitted card carries an `addition` batch and ships only once it has BOTH, while the unit it
landed in keeps its own sign-offs untouched. Audio is generated between the two, for the same reason
it is generated between gates 2 and 3: nothing spends TTS credits on a card that might be cut.

That distinction is the whole reason pathway 2 exists separately. Approving a dozen new cards through
a unit's own corpus gate would mean clearing `done`, withdrawing the sign-off, and re-reading every
card in it; doing exactly that across fifteen units by hand is what caused the additions gate to be
built.

**Never hand over a gate and stop. Arm a watcher and continue by yourself when the sign-off lands.**
Handing over a review link and then waiting to be told "I've reviewed it" costs the user a message
every single time, three times per chapter. Instead, the moment you give them a review link, start a
background watcher that polls the flag the dashboard writes and exits once it is set. Its completion
notification is your cue to carry straight on: phase 2 after gate 1, phase 3 after gate 2, and the
merge or the deliver after gate 3.

**Run the watcher SILENTLY, and speak only when the owner has acted.** Start it as a background
command (Bash with `run_in_background`, output redirected to a file) so the only message it produces
is its completion. Say once, when you hand over the link, that it is armed. After that, say nothing
until it fires. Do NOT run it under the Monitor tool: Monitor turns the script's heartbeat lines into
chat messages, so the owner got "still waiting" every four minutes while reviewing, and its 30-minute
cap forced re-arms that added more. On 2026-10-13 the owner ruled: "Ping me when I've done something.
Don't ping me optimistically for no reason." The heartbeat still goes to the log file, where it is
useful if you need to check the watcher is alive. Give it a long `--timeout` (a review can take
hours), and if it does time out, re-arm it silently.

| Chapter gate | Watcher | When it exits 0 |
| --- | --- | --- |
| 1. Base corpus | `node scripts/await-review.mjs <baseUnitDir> --gate 1` | the learning pass, then build the extras unit (Step 3b) |
| 2. Extras corpus | `node scripts/await-review.mjs <extrasUnitDir> --gate 1` | the learning pass, the chapter run of the final review (Step 3c), then the audio (Step 4) |
| 3. Audio | `node scripts/await-review.mjs <baseUnitDir> --gate 3` | Step 4c, then the deliver (Step 7) |

**`--gate` counts per UNIT, not per chapter.** `--gate 1` waits for Mark reviewed; `--gate 2` waits
for Mark done and its rebuild, and `--gate 3` is another name for it. So the chapter's second gate is
`--gate 1` on the extras directory, never `--gate 2`. A single-unit lesson (pathway 3) takes
`--gate 1` and then `--gate 2` on its one directory, with the audio stage between them. Pass a long
`--timeout` (default 30m, so something like `12h`); `--interval` sets how often it polls (default
15s). To run the next stage the instant the flag flips, chain it after `&&`: the watcher exits 0
only on a sign-off.

Exit codes, so you know what happened without reading the log: **0** signed off (for Mark done, the
collection package really did rebuild too), **1** timed out with no sign-off, **2** the unit could
not be read, which is a bug: this watch could never have fired, **3** Mark done only: marked done
but the package is missing or was not built from the current `cards.json`, and still is after two
minutes. The wait is there because Mark done writes the flag before it rebuilds: on Lesson 20 the
watcher polled inside that six-second gap and reported a rebuild that had worked as failed. Missing
means the rebuild failed. Not built from the current cards has two causes the check cannot tell
apart: a failed rebuild, or a successful one followed by an edit (an exclusion or a trim made after
Mark done). Rebuild with `deck --book-dir`: if it succeeds, it was the edit, and nothing was wrong.
On Lesson 19 it was the edit.

Use the script; do not hand-roll a poll loop. It encodes four rules, each of which was learned by
getting it wrong in a real build:

- **"Cannot read the file" must never look like "not signed off yet."** This is the one bug that
  silently defeats the whole mechanism, and it has actually happened: a watcher armed with a
  RELATIVE run path, after an earlier `cd` had moved the shell's persistent working directory, so
  every poll threw `MODULE_NOT_FOUND`. A `2>/dev/null` swallowed the error and the non-zero exit was
  indistinguishable from "still waiting". The reviewer clicked **Mark reviewed**, nothing happened,
  and they had to send exactly the message the watcher was supposed to save. So the script resolves
  the path to an absolute one and prints it on its first line (a wrong path is visible immediately,
  not never), and it treats unreadable as its own state, exiting 2 rather than polling a path that
  can never resolve. Pass an absolute `<runDir>` anyway, since the shell's cwd drifts.
- **After Mark done, the flag is not the outcome: CHECK THE REBUILD.** `Mark done` does two things:
  it sets `meta.done`, and it rebuilds the collection package. A watcher polling only `meta.done`
  reports success on the first even when the second FAILED, because the flag really did flip. That
  has happened: a duplicate card id made the package build refuse, the dashboard showed
  `✓ done — but deck rebuild FAILED`, and the watcher announced the unit was done and moved on. So
  `--gate 2` checks that the package was built from the unit's current `cards.json` and exits 3
  when it was not, or is missing. Every package build writes `<package>.apkg.inputs.json` beside it,
  a digest of each unit's cards as the build read them, so this is a content comparison: a checkout
  or branch switch that only touches file times no longer reads as stale. A package built before
  that record existed is still judged by file times until its next rebuild. Preflight's
  `package-freshness` check and the collection state line use the same function
  (`src/deck/packageInputs.js`), so the three cannot disagree. It derives the package path from the
  collection directory itself, so a mistyped slug cannot make a stale package look fresh. More generally: when a click triggers work, watch the
  work's *artifact*, not the click.
- **It waits for the human; it never replaces them.** The script only reads. Setting a review flag
  yourself to unblock a stage defeats the gate that exists to keep unseen cards out of the deck. If a
  stage refuses because a unit is unreviewed, that is the system working.
- **The wait is bounded, and the heartbeat stays out of the conversation.** An unattended session
  ends with a clear timeout rather than a process that quietly lingers. The heartbeat goes to the
  log file, never to the owner (see above). Tell the user it is armed when you hand over the link,
  so they know the next step runs on its own and no follow-up message is needed.

One more thing to do before you hand the link over, which is not the watcher's job:

- **Run `npm run preflight` BEFORE you hand over a review link.** It is the deterministic sweep
  (schema, duplicate card ids, uncued collisions, cross-unit duplicate targets, stuck audio
  markers) and it exists because these kept being caught by a human, or by a build refusing at the
  worst moment, rather than by a check. The duplicate-id case is the sharpest: a card id becomes the
  Anki note guid, so a clash makes the package build refuse outright, and that refusal used to fire
  only at **Mark done** — after both reviews had been signed off. Preflight moves it to before
  anyone has looked at the unit, when it is still a one-line edit.

  **Read the three tiers, don't just read the exit code.** `FAIL` blocks: fix it. `ACK` is a real
  finding whose resolution is a judgement, and it blocks only while instances are _unreviewed_ —
  decide each one, then record the decision with `node scripts/preflight.mjs <collection-dir>
  --only <check-id> --accept --note "<why>"`, which writes that collection's
  `.preflight-accepted.json`. The report prints this command, filled in, under each unreviewed
  finding. `--accept` records whatever the run reported, so name the collection and the check:
  `--all --accept` records every unreviewed ACK finding in every collection under one note,
  including checks you never looked at. `INFO` never blocks. Never accept a finding you have not
  actually looked at: the whole point of the tier is that the number it prints is instances nobody
  has judged yet.

  A check id, scope or flag preflight does not know exits 2 and lists the valid ones. It used to
  run nothing and print `preflight clean`.

- **Do not run a build or a test suite while someone is editing in the dashboard.** The pre-push
  hook snapshots `output/`, `.anki-builder/` and `anki-backups/` around the test run to catch a test
  writing to production state (golden rule 6). A reviewer hand-trimming a clip at the same moment
  writes to exactly those trees, so the guard reports it as a test violation and blocks the push.
  Nothing is wrong and nothing needs restoring: commit the reviewer's edits and push again once they
  pause. Never reach for `--no-verify`, which is what the message is designed to stop.

- **Run `npm run check` before a DELIVER**, not just before a review link. It is
  `ci && validate:decks && preflight` — the full gate over both tracked code and on-disk deck state.
  (It is deliberately not in the `pre-push` hook: that would couple `git push` to deck state that
  is not in git.)

**Each chapter produces TWO units, and they share the third gate.** The extras unit is a standard
part of building a chapter, not an optional extra. Do not skip it, and do not start chapter N+1 with
chapter N holding only a base unit: the backward dedup and the taught index both read what earlier
chapters actually shipped.

Reviews happen in the dashboard, never a terminal table. Start it once and leave it running:

```sh
npm run serve   # then open the printed http://localhost:… URL (Ctrl+C to stop)
```

**RESTART it after any change to the server, the note type, or the card templates.** "Leave it
running" means across a review, not across a week: the process serves the code it started with, and
a long-lived dashboard silently keeps rendering the old review page. A session once reviewed a lesson
through a dashboard six days old, so the Card faces view did not exist on the page, the exclusion
provenance badge was missing, and a badge fixed days earlier still did not render. Nothing warns you,
because a stale page looks exactly like a current one. On-disk state is unaffected, so a restart costs
one command and a reload.

## Step 0: Which pathway?

Ask. Do not infer it from the state of `output/`. Reading the disk tells you what the options are,
never which one the user wants, and every pathway spends model and TTS credits on a deck they study
daily.

| | When | Where it goes |
| --- | --- | --- |
| **1. Extend an EPUB deck** | the next chapter of a book in progress | a new `chapter-N` + `chapter-N-extras` |
| **2. Augment with lesson notes** | notes covering material the deck ALREADY taught | existing units, per-card additions gates |
| **3. Ad hoc from a corpus** | a word list, a bundled template, or scenarios you describe | a course lesson, or a self-contained template unit |

**The tell between 1 and 2 is not the source, it is the destination.** A class handout can be either:
new material the book has not reached is pathway 1 shaped, and material the deck covered in chapter 3
is pathway 2. If the notes span both, split them and run both, rather than routing the whole batch to
whichever fits most of it.

**Pathway 2 is [references/augment-pathway.md](references/augment-pathway.md).** Load it and follow
it; the rest of this file is pathways 1 and 3. It shares this file's audio stage and deliver, and
nothing else: its gates are per card, its destination units are already signed off, and none of the
three phases runs on it.

## Step 1: What do you want to build a deck for?

Use the `AskUserQuestion` tool to ask which source to build from:

1. **A real-life lesson** — a list of English words/phrases you learned in an actual class, to
   organize into a course.
2. **A bundled template** (ready-made vocabulary, e.g. `travel-essentials`, `numbers`). Templates are
   language-agnostic — the target language is a build-time choice, so the *same* template can become
   a deck in any language.
3. **Your own EPUB**: path to an .epub file on your machine.

Then disambiguate with follow-up questions specific to that source. **Every one of these is a real
question to the user, never something you infer from the state of `output/`.** Reading the on-disk
state tells you what the OPTIONS are; it never tells you which one they want. A build costs LLM and
TTS credits and lands in a deck they study daily, so guessing wrong is expensive in both.

**Never offer a RETIRED collection as a build target.** A collection whose manifest (`book.json` /
`course.json`) carries `"retired": true` had its Anki deck deliberately removed: the material was
absorbed elsewhere, or the deck was abandoned. Its cards stay on disk as the record of what it held,
which is exactly why listing the directory makes it look alive. `listBooks` and `listCourses` both
report the flag, so filter on it rather than on whether the folder exists.

Getting this wrong is silent and expensive: the lesson builds, spends model and TTS credits, passes
both review gates, and only then goes nowhere, because `deliver` skips the whole collection and
preflight never scans it. `assemble` now refuses outright (`--force` overrides), but the refusal
comes AFTER the user has picked, so the option should never have been on the list. This is exactly
how the retired Nihongo 101 course got offered as a build target.

- **Which book? (EPUB) — always ask, even when there is exactly one.** List the EPUBs already worked
  on by calling `listBooks(outputRoot)` (`src/cli/outputPaths.js`) and offer each (labelled by
  `title`, **skipping any whose `retired` is true**) as an option, **always alongside "a new EPUB
  (I'll give a path)"**. A single existing book
  is not an answer: the user may well be starting a second one, and that option has to be on the
  table every time. Every `--epub` build keeps a copy of the source file in the book's output folder,
  so an existing book builds with `--book <book-slug>` and no path. If `listBooks` returns nothing,
  just ask for a path. Either way, ask which target language.
- **Which lesson? (EPUB) — always ask, and never assume "the next one".** Having picked an existing
  book, the chapters already on disk make it obvious which lesson comes next, and that inference is
  exactly the one to resist: the user may want to rebuild an earlier lesson, skip ahead, or jump to a
  section out of order. Present the choice; you can flag which lesson is next in sequence as a
  suggestion, but the user picks. Select by the book's OWN table of contents, never a raw spine
  index: an EPUB "chapter number" is just a content file's position, and a lesson can span several
  files. Run
  `anki-builder assemble --output-root output {--epub <path> | --book <slug>} --list-lessons --lang <lang>`
  (or `listLessons(epubPath)` in `src/corpus/epubLessons.js`) and pass the chosen `label` to
  `assemble --lesson`. Prefer the label over the `[number]`: a bare number is the nav ORDINAL, not
  the book's lesson number, and on this book they never agree (`--lesson 20` is entry [20], Quiz 1;
  Lesson 20 is [46]). A number that another entry's label also carries is now refused as ambiguous,
  but the label is what you mean, so type it. Fall back to `--chapter-number <spine index>` only when
  the book has no navigation document.

  **Present EVERY nav entry, with its `type` as an annotation — never as a filter.** `classifyLesson`
  is a label-only heuristic anchored on English words (`Unit …`, `Lesson …`, quiz/review/test,
  cover/contents/preface/appendix), and anything else is `other`. Selection works on any entry
  regardless of type, so the type is a hint for the reader, not a gate. On a book whose chapters are
  titled anything else — a novel, a non-English textbook, "Chapter 5", "第5課" — **every entry
  classifies as `other`**, and filtering to `lesson`-typed entries would show the user an empty list
  for a book that is perfectly buildable. Say what each entry is (number, label, spine range) and let
  them choose.
- **Which template?** List them via `listTemplates()` (`src/corpus/templates.js`) and describe each
  by its *vocabulary* (read from `templates/<name>.json`), never by language. `AskUserQuestion` needs
  a second option, so pair a lone template with "None of these fit"; that choice leads to creating a
  new template (below). Then ask **which target language** to build in, since `assemble --template`
  requires `--lang`. It must be an ISO 639-1 code (`es`, `ja`): `assemble` refuses a language name.
- **Which course? (lesson)** List existing courses (`listCourses(outputRoot)`, or read
  `output/courses/*/course.json`) plus "start a new course"; a new course needs a name and target
  language. **Skip any course whose `retired` is true** (see above).
- **Which lesson number? (lesson)** Suggest the next free one
  (`nextLessonNumber(outputRoot, courseSlug)`) and let them confirm or override. Ask about a custom
  sub-deck label too (defaults to `"Lesson <N>"`); a course that will get extras units needs a real
  `"Lesson N: Title"` label to group under (see Step 3b).
- **The word list itself (lesson).** Ask them to paste or dictate the English terms, one per line,
  and write them to a plain text file (e.g. `<scratchpad>/lesson-words.txt`), since
  `assemble --words` reads a file, not inline text. Capitalize each gloss as you write the file
  (sentence case; see [card-authoring-rules](references/card-authoring-rules.md)).

### A book that has never been built before

**This skill builds speaking-and-listening collections only.** A reading collection
(`output/epubs/<slug>-reading/`) belongs to `build-reading-deck`, and every script here refuses one,
as it refuses a book converted for `everything` or `reading-writing`.

**First check the pipeline can read it at all**, which is free:
`node scripts/remaster-epub.mjs check <book>`. A PDF, or an EPUB whose pages are pictures, comes
back `remaster`: it has to go through the [`convert-book`](../convert-book/SKILL.md) skill before
anything below, and that skill ends by handing the converted book to onboarding.

**Then run the [`onboard-epub`](../onboard-epub/SKILL.md) skill, before its first chapter.** It
surveys the archive, works out where this publisher's markup differs from the last one's, and drafts
the book's `hints` for a human to commit. The whole survey is free and read-only.

Skipping it is not a blocker and that is the problem: every check that depends on a hint will simply
report *unknown* on this book, forever, and nothing will ever say the config was never written.

### Creating a new reusable template

A template is reusable English vocabulary + categories with no language baked in; creating one is
its own small flow (gather terms language-agnostically, author `templates/<name>.json` on a branch,
register and test it, review it with the user) that completes before you return to the deck build.
Follow [references/template-creation.md](references/template-creation.md) for the steps.

## Step 2: Phase 1, the chapter's base vocabulary

One command builds the unit all the way to gate 1. `assemble` writes `corpus.json` and then
automatically chains into the `prepare` stage (translate → cross-lesson notes → number readings)
under a single build claim. There is no stopping point in the middle, by design: every one of those
steps changes which cards exist or what they say, so a lesson that halts partway is a half-built
lesson nobody can sign off on.

**On an EPUB chapter the extraction step IS phase 1, and there is no flag to remember.** Four
agents: three finding vocabulary independently, and a fourth pinned higher and used to check them.
`--extraction v1` selects the older single pass, which is what chapters 0-16 were built with and is
worth reaching for only to compare against.

| Step | Who | What it does |
| --- | --- | --- |
| tables / sections / images | scripts | dump every table, heading and image. No script judges what any of them IS. |
| references | script | follows the chapter's page references ("see the appendix, p. 244") to later pages of the same book and hands their text, tables and images to the agents as taught by this chapter. `candidates/references.json` says what was followed and what could not be found |
| table specialist | agent | which tables are vocabulary, and why the others are not |
| chapter reader | agent | vocabulary anywhere in the chapter, independent of markup |
| image specialist | agent | a verdict per image, **recorded whatever it is**, plus a transcription |
| reconcile | script | UNION the three, then dedup. Never a majority vote. |
| snapshot | script | `as-generated.json`, the pre-review baseline |
| coverage adversary | agent, higher model | enumerates the chapter independently, diffed against the corpus in code |
| semantic deduplicator | agent, higher model | decides which look-alike items are one card and which are two senses |
| backward deduplicator | agent, higher model | flags cards an earlier unit already teaches, extras units included |

**Nothing else in either phase decides whether two items are the same card.** The merge before it
is a script comparing normalised strings, which is strict on purpose: loosening it is how a sense
gets deleted, because `はし` (bridge) and `はし` (chopsticks) share a spelling. The cost of that
strictness, measured on a real run, was 19 duplicate items in an 83-item corpus, all differing only
in whether the gloss used a comma or a semicolon. The deduplicator is what closes that, and it runs
**after** the snapshot so the learning pass can see what it cut.

**The overlap between the three specialists is deliberate.** No EPUB is reliably consistent, so they
disagree, and the disagreement is the signal: union for existence, then dedup, because in a recall
task the minority report is exactly what you want to keep. On the first live run against chapter 2,
the adversary caught four number readings all three specialists had recorded as prose rather than as
entries.

**Everything else about the build is unchanged.** The phase swaps one step. Registering
the book, the cached whole-book conventions, extracting the chapter's bytes, the unit's identity, the
backward dedup against what the book already taught, the forward flags for vocabulary a later chapter
introduces, the pedagogical sort, and the chaining into `prepare` all run exactly as they always have.

**Base units are lexical entries. Sentences belong to phase 2.** That is the split the two phases
exist to enforce, and `prepare` no longer mines drills into a phase-built unit.

**Check the artifact, not the exit code — that applies to SCRIPTS, not just to review clicks.**
`build-audio.mjs` once printed the two commands it should have run and exited 0, having generated
nothing, while its own header warned in capitals that it spends real money. A clean exit from a
script that says it spends money reads as money spent, and the only symptom was that no card had an
`audio` field. Before reporting a stage done, count the thing it was supposed to produce: clips on
disk, cards with the field set, units in the package build's own line.

**The dry flag is `--dry`, and a flag a script does not know stops it.** The scripts that spend,
delete or touch Anki exit non-zero with `unknown flag <flag>. Nothing was done.` and the list of
flags they do know. `--dry-run` used to match nothing, so `build-extras.mjs ... --dry-run` ran the
paid phase. `--help` on any of them prints the usage and does nothing else.

**Do not report a lesson to the user until `assemble` has returned.** Its last line is
`prepare: <runDir> is ready for the corpus review` — that, not `wrote corpus with N item(s)`, is the
point at which you hand over. If it says `is NOT ready` instead, run the command it names: a
failure of prepare's own passes gives `prepare --run`, and a failure an earlier stage left on the
pass ledger (the romanization correction is the usual one) gives `resume --run`. If you only need
the corpus (rare — a debugging run), pass `--no-prepare` and say plainly that the lesson isn't
reviewable yet.

If a build stopped partway (a crash, an interrupted session), run **`anki-builder resume --run
<runDir> --dry`** and then without `--dry`. It reads the pass ledger the build wrote and re-runs
exactly what failed, including the extraction-branch passes (the forward flags, the pedagogical
sort) that a plain `assemble` re-run skips entirely once `corpus.json` exists. Re-running `assemble`
is still fine and still picks up `prepare`'s remaining steps, but it recovers `prepare`'s passes
ONLY, so reach for `resume` first. The dashboard lists an unfinished lesson under **Not finished**,
never under In review.

The one case `resume` cannot help with is phase 1 itself stopping (an agent timed out, a usage
window closed), because the unit has no `corpus.json` yet and `resume` says so. Re-run the same
`assemble` command. It runs the whole phase again, and first prints each leftover file it removed
(`removed as-generated.json, left by the unfinished run`). It never picks a half-run phase up where
it stopped, and it refuses to remove anything from a unit that has a `cards.json` or a reviewed
`corpus.json`.

Read the `[phase:base] note:` lines a phase-1 build prints (and the `·` notes `build-extras`
prints). A note is a step that finished but had something to say: a category it moved to Other, an
id it had to change, gaps the filler neither filled nor declined, look-alike groups a deduplicator
gave no verdict for. The last two name the candidates file that lists them. Look at it before the
review, because nothing else will bring those items up.

The forms, per source. All print `resolved run directory: …`; **capture that path**, it's the
`<runDir>` for every later `translate`/`audio`/`deck` call, and re-running the same form reuses the
same folder:

```sh
# Template — files under output/templates/<templateName>/<lang>/; --lang is required.
anki-builder assemble --output-root output --template <templateName> --lang <lang>

# Real-life lesson — files under output/courses/<course-slug>/lesson-<seq>/.
anki-builder assemble --output-root output --words <wordsFile> \
  --course "Intensive Japanese 1" --lesson-number <N> --lang <lang> \
  [--lesson-label "Lesson <N>: <topic>"]

# EPUB — files under output/epubs/<book-slug>/chapter-<seq>/. Prefer --lesson (from Step 1's
# --list-lessons); --chapter-number is the no-TOC fallback. Phase 1 is the default extraction here.
anki-builder assemble --output-root output --epub <path> --lesson "<label or number>" --lang <lang>
anki-builder assemble --output-root output --book <book-slug> --lesson "<label or number>" --lang <lang>
```

`--extraction` takes `phase` or `v1`, and a typo is an error rather than a silent build on the wrong
path, which would look exactly like a successful one. The default is per source: an `--epub` chapter
gets the phase, and a template or a dictated word list (pathway 3) has no chapter to read, so it gets
the only extraction it can have. Asking for the phase on one of those is an error, not a downgrade.

Notes on the forms:

- `<lang>` is a two-letter ISO 639-1 code (`ja`, `es`). A language name such as `Japanese` is
  refused before anything is written. For a book that already has a collection, `--lang` may be left
  out and the language in its `book.json` is used; a `--lang` that disagrees with `book.json` is
  refused, so one collection cannot be built in two languages by a typo.
- A `--lesson-number` the course has already used is refused, with the next free number in the error
  (two lessons prepared at once would otherwise both build as "Lesson N"). Pass `--force` only to
  deliberately rebuild an existing lesson.
- A dictated lesson's items all have `target: null`; `translate` fills them in fresh, and category
  assignment is a quick automated pass you check at the corpus review.
- An `--epub` build copies the source file into the book folder and writes a `book.json` marker, so
  the book is pickable later without re-locating the file.
- A template has no book-level merge (one unit per language), so its Step 5 `deck --run` output is
  the final artifact; skip Step 6. A one-off ad hoc build can use `--run <anyDir>` instead.

**Build a new book's taught index ONCE, before its first lesson.** The forward-flag pass judges
whether an item is premature by consulting a whole-book index of what each chapter introduces. A
build only ever READS that index; it never builds one. Build it deliberately, before you start on a
book's lessons:

```sh
anki-builder epub taught-index <epubHash>   # --lang <lang> if the book predates the language record
```

The hash is the directory name under `.anki-builder/epubs/` (`anki-builder epub cache <hash>` prints
it, along with whether an index already exists). It costs one model pass over every chapter — a few
minutes on a 57-chapter book — and it is the only time that book pays for it. The command refuses to
re-spend on a book that already has one unless you pass `--force`.

A book with no index is not blocked: the forward pass falls back to having the model read every
chapter after the lesson, which is what it did before the index existed. It just costs more, on
every single lesson. The reason this is a command rather than something the first lesson does for
you: it used to build itself lazily, and on lesson 15 that meant a 57-chapter pass firing unasked in
the middle of one lesson's build. It exhausted the usage window, and the four passes queued behind
it in the same build all failed in turn.

**Build a book's lessons in ascending order, and mark each one reviewed before assembling the next.**
A lesson's build reads what the book has already taught from two places: the backward-dedup library,
written by the dashboard's **Mark reviewed** (not by the build), and each earlier lesson's
`cards.json`, written by its `prepare`. Assembling lesson 8 before lesson 7 is reviewed means
lesson 8's de-dup cannot see lesson 7 at all. Neither is blocked (both commands warn and carry on,
and `prepare` leaves its markers unset so a re-run repairs the result), but treat the order as the
rule: finish and sign off lesson N before you assemble lesson N+1, and never build two lessons of one
book at the same time. "Taught" means taught by book position (`meta.chapterNumber`, the spine
index), not by folder number or build date: a supplement built late is judged where the book puts it.

**Gate 1 must see the FINAL card set.** Everything that changes which cards exist or what they say
(extraction, translation, FIB mining, semantic de-dup, cross-lesson notes) runs inside
`assemble`/`prepare`, before the review opens, never after it. A human signs off once, on the
complete lesson. This is enforced by the CLI, not by discipline: those steps used to be separate
commands, which is exactly why they got skipped. The dashboard enforces it too — a lesson missing a
pass shows no **Mark reviewed** button and sits under **Not finished** with the command that finishes
it (`anki-builder prepare --run <dir>`). Templates are exempt from the drill/notes passes (nothing to
mine, no siblings), and a phase-built chapter from the drill passes (phase 2 owns its sentences).

**FIRST, read the WHOLE chapter, start to end.** This is a required step of every EPUB build, and it
comes before the image sweep because it is what tells you how much there is.

```sh
node scripts/chapter-outline.mjs <runDir>             # the whole chapter, with an end marker
node scripts/chapter-outline.mjs <runDir> --summary   # structure only, no text
```

**The guarantee is the file, and it is already exact.** `extractChapterToFile` wrote precisely one
lesson's content — one spine file, or the concatenated range for a lesson spanning several — so
"where the chapter starts and ends" is settled before you read a word. The script prints all of it
and stamps the bottom:

```
END OF CHAPTER — 7911 chars, 17 heading(s), 46 image(s).
If you did not see this line, you have not read the chapter.
```

That works for any EPUB: a textbook, a novel, a book in any language.

**Do NOT page the raw XHTML with `sed -n 'A,Bp'` windows.** That is exactly how this goes wrong,
because nothing inside a window tells you the file kept going. On Lesson 16 the chapter was 942
lines, the reading stopped at 780, and two whole exercises were never seen — one of them the only
place the chapter used half of its own station-exit vocabulary, so those cards were built and then
appeared in no sentence. The extraction pass had the same partial view, and nothing anywhere said so.

**Two annotations come free, and they are worth different amounts:**

- **Text-vs-image balance** is universal. A chapter with little text and many figures is one whose
  content is IN the pictures — this book's kana tables are 47 characters and a full-page chart — and
  the script says so rather than letting it read as an empty chapter.
- **The book's own numbered runs** (`EXERCISES: 8 block(s) — I … VIII`) are the sharpest signal there
  is *when the book has them*, because a hole in the run names a block nobody read. But this is ONE
  publisher's convention, read off its marker images. On front matter, on a novel, on any book that
  numbers things differently, it is empty — and **empty means "this book doesn't number its blocks",
  never "there is nothing here"**. The script says that too. Never treat the absence of a checklist as
  permission to skim; the completeness guarantee is the file bounds, not the numbering.

When the numbered runs ARE there, account for every one when you hand over the review link — a line
each, saying what it teaches or why it produced no card. Silence about EXERCISES VI is precisely what
a short read produces.

This generalises past any one book. **A section you did not read is indistinguishable from a section
with nothing in it** — the same failure as the image sweep below (a chart nobody opened looks like a
chapter with no chart) and the vocabulary diff further down (a dropped block looks like a chapter
with fewer words). None of the three is satisfied by reading carefully.

**Then sweep the chapter's IMAGES. This is a required step of every EPUB build,
not an optional check.** The extraction pass DOES see images: `extractChapterToFile` writes every
image a chapter references next to the cached chapter file, and the extraction prompt tells the model
to open each one with its Read tool and judge it (`docs/epub-extraction-prompt.md`, "Images"). What
is missing is any check that it did. Nothing records which images were opened, so a chapter whose
grammar table the model skipped is indistinguishable from a chapter that had no table — and every
stage AFTER extraction (drill mining, de-dup, the note pass) really does work on text alone, so
nothing downstream can notice either. Your sweep is the second pair of eyes on the one step that can
silently drop a whole paradigm. It costs about thirty seconds:

```sh
node scripts/chapter-images.mjs <runDir>     # or: <epubHash> <chapterNumber>
```

**Do not unzip the EPUB.** The build already extracted every image the chapter references, into the
book's cache beside the chapter file (`.anki-builder/epubs/<hash>/`, at the path the chapter's own
`<img src>` resolves to — usually `images/`), because that is how the extraction model opens them.
The script lists them with their real paths on disk, and quotes what the book's cached
`conventions.md` says about each: the whole-book conventions pass already went through every chapter
and listed its image-embedded content per chapter, naming files. Start there, and read the chapter's
own `Image-Embedded Content` entries.

**Open EVERY image that is or could be a TABLE, CHART or LIST. There is no triage for those, ever.**
A chart's content is invisible from outside it: you cannot tell a complete conjugation table from a
decorative one by where it sits, what it is called, or how big the file is, so any judgement made
before opening it is a guess. Only an ILLUSTRATION — a picture of a scene or an object — is eligible
for the position triage below, and when you cannot tell which kind it is from the markup, that means
open it. Prose that promises a chart ("the chart on the following page", "repeat the verbs below",
"memorize their forms") is a guarantee that the next image is one.

**And having listed the images you intend to open, open ALL of them before you call the sweep done.**
Naming an image as load-bearing and then not reading it is the same outcome as never noticing it,
with more paperwork. This happened on Lesson 15: four charts were identified, two were read, the sweep
was reported complete, and the two unread ones turned out to hold the lesson's main grammar table —
thirteen verb pairs, of which four verbs (lend, wait, be, take) were on no card at all. The owner
found them by reading the book.

For the rest (the illustrations), judge each by POSITION, not filename and not by what conventions.md
called it: a figure sitting under a heading whose text then runs out, or referenced by prose with no
visible referent, is load-bearing; an illustration whose labels already appear in the text is
decoration. Being unnamed in `conventions.md` is an absence, not
a verdict — that pass read 57 files in one call and can have missed one. `conventions.md` describes
the book's MARKUP and where things are; it never decides what gets extracted, and the extraction
prompt says so in as many words. It is also cached for the life of the book, so `assemble` warns when
the prompt that produced it has been edited since (the sibling `conventions.md.meta.json` records
which version ran). Nothing regenerates it automatically — that is a paid whole-book pass, so deleting
the file is a deliberate choice you make, not something the build does for you.
**A paradigm you find in an image is BASE-lesson work, and gate 1 is your only chance at it.** Audit
it cell by cell against the built cards now, before you hand the link over, and add whatever is
missing: a chapter's own grammar table belongs in the lesson that teaches it, and nothing may be added
after the reviewer signs off. Leaving it for Step 3b is too late: Step 3b is for drilling what the
lesson already teaches, not for the teaching the extraction dropped.

This is not hypothetical. Lesson 15's ます→dictionary-form chart (the whole grammar point of the
chapter) reached gate 1 with seven of its ten cells uncarded, including both irregular verbs, because
the extraction applied its paradigm-table restraint rule to a group the chart itself headed
**Irregular**. The sweep is what caught it; the prompt has since been amended so restraint never
overrides an irregular cell.

**Report what you find WITH the review link**, so the reviewer signs off gate 1 knowing whether the
chapter taught anything the cards cannot have covered. Full procedure for the cell-by-cell method:
[extras-pass](references/extras-pass.md).

**Check the target against its own romaji, because a scanned book's kana can be WRONG.** This book's
OCR turns small kana into large ones — ょ into よ, ゅ into ゆ, っ into つ — and the extraction is right
to copy what it sees rather than silently correct a source it cannot second-guess. The result is
cards whose target is not a word: `いっしよに`, `たべましよう`, `しゆうまつ`, `ちよつと`, `しよくじ`. On
Lesson 16 there were ten of them, including the chapter's entire ましょう paradigm, and the same
chapter spelled `しましょう` correctly two rows away — which is how you can tell OCR damage from an
orthography choice.

**The romaji is the tell, and it is free.** The romanization pass reads the intended word and
normalizes it, so a corrupt target comes out with a CORRECT romanization sitting beside it:
`いっしよに` / `issho ni`, `いきましよう` / `ikimashō`, `しよくじ` / `shokuji`. Target and romaji
disagree, and the romaji is the one to believe. Two other cheap confirmations, both internal to the
chapter, so you never have to trust your own reading of Japanese: the same word usually appears
correctly somewhere else in the chapter (the dialogue wrote `つぎの` while the vocabulary row said
`つき、`), and `scripts/vocab-coverage.mjs` reports a corrupt card as MISSING with the correct form as
its "nearest card target".

**`preflight` checks this for you.** Its `small-kana` check (ACK) flags a card whose kana has a
large や, ゆ or よ directly after an i-column kana that the card's own romaji does not spell out
(`しよくじ` beside `shokuji`). Real words such as `にぎやか`, `おみやげ` and `にちようび` pass, because
their romaji does spell it. It cannot see a wrong kana whose romaji agrees with it (Lesson 16 had
`つき` for `つぎ`, romanized `tsuki`) or a lost small っ, so those still need the reviewer's eye and
the two confirmations above.

Correct the real ones at gate 1, leave them flagged **Uncertain** with a note saying what you
changed, and say so when you hand over the link: you have edited the book's own text, and the
reviewer should confirm it and not take it on trust.

**Also diff the chapter's VOCABULARY entries against the built cards, for the same reason.** The
extraction can skip a whole vocabulary block silently, and nothing downstream notices: a chapter is
simply short a few words, which looks like a chapter that had fewer words. It happens most often to
the LAST block before a section boundary. The check is a script, not a read-through:

```sh
node scripts/vocab-coverage.mjs <chapterFile> <unitDir>
```

`preflight` runs the same diff across every base unit of the book (at INFO, and skipping any unit
whose chapter is not cached), so a whole-book answer comes free with the gate. Run the script when
you want one unit's answer while the chapter is in front of you.

`<chapterFile>` is the cached chapter XHTML the extraction model itself read
(`.anki-builder/epubs/<hash>/cache-v2/chapters/<n>.xhtml`); `<unitDir>` is the folder holding
`cards.json`.
It pulls every headword + gloss out of the chapter's `<table class="voca">` blocks, sub-rows
included, and reports the ones no card's `target` contains.

**A `／` in a headword means TWO words, and each needs its own card.** The book writes
`つま ／ かない` for "(my) wife" and `おっと ／ しゅじん` for "(my) husband" — different words, one
gloss. The script splits them and checks each separately, because reporting the cell whole is a miss
that LOOKS like a false positive: the `nearest card target` comes back as the half that IS carded,
and the row reads exactly like the optional-parts noise below. That is how `かない` and `しゅじん`
stayed unreported, with four sentence cards already using `しゅじん` and nothing teaching it. Counter
sound-variants (`〜ほん ／ ぼん ／ ぽん`) split the same way and should: a beginner cannot derive
`ろっぽん` from `にほん`, so each shape has to appear somewhere.

**A headword can also be hidden by a LONGER word that contains it.** `しゅじん` reads as covered
because `ごしゅじん` is carded, and the two are different words — the honorific prefix changes who is
being talked about. The script cannot tell that from containment, so when a report's only coverage is
another vocabulary entry rather than a sentence, check it by hand.

Expect a couple of false positives and check each by hand rather than adding blindly. The script
already resolves the two conventions that cause most of them (a word printed with optional parts,
`(お)てら`, matches the card `おてら`; an attachment-point `〜` is notation, not card text) and prints
the nearest card target beside each report, which usually explains it. A genuine miss looks
different: no near-match at all, and its block-mates are usually missing too. Add real misses
**before** the reviewer signs off, since gate 1 is the last moment a card can be added without
sending the lesson back through it.

What `prepare` runs, in order (details and prompts per pass are in
[card-authoring-rules](references/card-authoring-rules.md) and the `docs/*-prompt.md` files):

1. **Translate**: translations + pronunciation via `claude -p`, written to `cards.json`. Romanized
   pronunciations (kuroshiro etc.) are corrected by a Sonnet-medium pass
   (`src/translate/romanizationEval.js`), so garbled romaji should be rare. Failed items are recorded
   in `meta.translateErrors` and block the review; a `translate` re-run retries exactly the failed
   subset and merges the successes back in at their corpus positions.
2. **Fill-in-the-blank enrichment** (`src/cards/fillInBlank.js`): mines the source's drills into
   practice sentence cards, marked `"fillInBlank": true`, appended as a contiguous block at the end
   of the lesson. Skipped for templates, and for a phase-built unit (an EPUB chapter's base and
   extras), where phase 2's miners do this job. It still runs on a dictated lesson and on a v1 unit.
3. **Semantic de-dup** (`src/cards/semanticDedup.js`): keeps at most ~2 examples per sentence
   pattern; redundant FIB cards are excluded (not deleted) with a `reviewNote`, restorable at gate 1.
   Skipped wherever step 2 is.
4. **Cross-lesson notes** (`src/cards/crossLessonNotes.js`): one pass per lesson, fed only earlier
   lessons, writing backward cross-references, usage notes, and collision cues.
5. **Number readings** (`src/cards/numberReadings.js`): the only pass that runs on demand rather than
   always. `findUnreadableNumbers` looks for a digit still sitting in a card's `ttsText` or
   `pronunciation`; if it finds any, a model spells them out (the right form depends on the counter
   and is often irregular — 4がつ is しがつ, not よんがつ — so a regex would produce confidently wrong
   audio). It runs LAST, so it also covers the cards the drill pass invented. Every card it touches
   is flagged **Uncertain** with a `reviewNote` naming this pass, and a "fix" that still contains a
   digit is discarded rather than recorded.

That `reviewNote` matters at gate 1, because **Uncertain** is written by four different passes:
extraction (unsure the item belongs at all), backward dedup ("possibly already taught"), the
forward-flag pass ("this chapter uses something a later chapter teaches") and this one. The badge
alone tells you nothing about which; the Review note column is where each pass says why, so read it
before deciding what an Uncertain card needs.

The corpus comes out **pedagogically sorted** (atoms before molecules; `--no-sort` keeps raw order),
with any run of sequential numbers jumbled, and that one order flows through every stage, review, and
the deck. Full ordering rules, and every card-content rule (sentence-case English, no editorial
spaces or terminal `。`, `ttsText` for numerals, provenance flags, scene/hint/note/reviewNote, collisions,
Q&A splits, worked examples for grammar cards): [card-authoring-rules](references/card-authoring-rules.md).

## Step 2b: Ask what the adversary just taught you about the other passes

**Required after every corpus build, before you hand over the review link.** One command:

```sh
node scripts/adversary-learnings.mjs <runDir>
```

**The adversary is a safety net, and a net that keeps catching the same thing is telling you about
the thing above it.** Every chapter it recovers items the specialists missed, and that is the design
working. What the design does not do by itself is notice when the misses have ONE cause, because each
chapter's gap list is read once and thrown away. Without this step a missing rule is paid for again
every chapter, silently, in two extra model calls.

The script counts and clusters; it never decides. Read three things:

- **The decline reasons.** A reason that dominates is usually the adversary's own calibration rather
  than a miss. On Lesson 17, 38 of 59 declines were *already taught in an earlier chapter*, which is
  the adversary working exactly as designed: it reads ONE chapter and has no dedup library, on
  purpose, so it cannot be anchored by what the other passes saw. The gap filler, which can see
  earlier units, drops those. Nothing to fix.
- **Where the recoveries came from.** Scattered across the chapter is ordinary. Concentrated in one
  section is the shape of a rule the upstream passes do not have, and the script flags it when one
  place accounts for half or more.
- **Whether a prompt should have caught them.** This is the judgement, and it is yours. The script
  stops at the cluster on purpose.

**Then surface it to the owner with the review link, and let them decide.** Say what the cluster was,
what rule you think is missing, and what it would cost to leave it. Do not quietly edit a prompt: a
prompt change alters every future chapter of every book, which is a bigger blast radius than the
lesson in front of you, and the owner may know the cluster is just what this chapter looks like. If
the owner does want the edit, check it afterwards with `node scripts/shadow-run.mjs` on a reviewed
unit (`--dry` first: it spends agent calls).

**The worked example, because this convention exists because of it.** On Lesson 17 the adversary
reported 84 gaps and the gap filler carded 25. Nineteen of those 25 were cells of one conjugation
table the chapter tells the learner to memorize, present and past, affirmative and negative. Not
nineteen oversights: one missing rule, recovered nineteen times. The specialists had a rule
protecting *irregular* cells from being sampled away and no rule about regular ones, while the
adversary's own prompt said to enumerate every cell of a paradigm. The fix was one line in
`docs/card-rules-shared.md`. Nobody would have found it by reading 84 gaps once.

**A high gap count is not itself a finding.** 84 gaps against a 74-item corpus sounds alarming and
mostly is not: the adversary is tuned for recall over precision, told in its own prompt to be
exhaustive rather than tidy, so over-reporting is the design. What matters is the shape of what
survived the gap filler, which is what this step reads.

### Known rough edges at this gate

Recorded so the next session does not rediscover them. Real and open, left on purpose because it
does not change what reaches the deck.

- **`drillCoverage` cannot tell homograph te-forms apart.** いって "go" and いって "say" share a
  spelling, so the count for either includes the other. Report such a count as unresolvable rather
  than trusting it.

Four entries that used to sit here are FIXED, kept briefly so nobody re-files them.

The deduplicator "missing" すみません/じゃ variants was never the deduplicator: candidates are grouped
in code by exact target or exact gloss, and a pair that differs by a leading interjection matches
neither, so the judge was never shown it. A third grouping now finds them (`dedupGroups.js`,
`same-after-interjection`) and still leaves the verdict to the judge. Run over Lesson 19's snapshot it
found the three pairs the final review caught plus a fourth nobody did; across the other 18 extras
units it fires twice, both はい-answer pairs where the opening word may genuinely matter.

The gap author was handed the chapter as a file path headed "for context", and skipped it: its
Lesson 19 transcript reads "I did not read the chapter file". It now receives the chapter as inline
text, headed as the source of its sentence frames. This also explains why the Lesson 18 rule telling
it to prefer the chapter's own grammar changed nothing: it had never seen that grammar.

The other two:
book-order sorting on the review page now works (it never had: two field allowlists dropped
`sourceOrder` between the stamp and the page, and the sort's unit test passed because it never
exercised what the page received), and a rejected agent response is now written, since `runRole` tees
every call, failures included, into `<unit>/agent-logs/`.

### Hand over gate 1 with one command

**Run `node scripts/finalize-base.mjs <runDir>` to hand over gate 1** (`--dry` prints the plan and
spends nothing). It runs, in order, the steps above that a script can run: the chapter outline with
its numbered runs, the image list, the vocabulary diff, the adversary learnings, the base run of the
final review (Step 3c, one Opus call), validate and preflight. It prints the review link only when
every step ran and neither preflight nor the final review reported a blocker; otherwise it says which
step stopped it. A vocabulary miss or an adversary cluster does not withhold the link: it is
something to report with it.

It does not replace the parts that need eyes. Read the whole chapter, open every chart the image
list names, audit any paradigm cell by cell, and then hand the link over with a line on each
numbered run and on anything a report flagged.

## Step 3: Gate 1, the base corpus review

Open the lesson's **Review** view on the dashboard (distinct from the read-only **Browse** view):

```
/review/<type>/<collection-slug>/<unit>      one unit      e.g. /review/book/my-book-slug/17
/review/<type>/<collection-slug>             every unit
/chapter/<type>/<collection-slug>/<n>        a chapter's two units on one page (the gate 3 view)
/faces/<type>/<collection-slug>/<unit>       the card-face preview, read-only
```

`<n>` in the chapter view is the unit FOLDER number, the `N` in `chapter-N`, the same one the unit
view and every script use (`/chapter/book/my-book-slug/17` is `chapter-17` and `chapter-17-extras`).
It is never the book's internal file number (`meta.chapterNumber`, 47 for Busy People's Lesson 21).
It is not the book's lesson number either: folders are numbered from 0 in the order they were built,
and the two agree in Busy People Book 1 only because `chapter-0` holds its front matter. Until
2026-10-11 the page filtered on that file number while its Mark done posted the folder number, so the
page loaded only at the file number and Mark done then reported "no units found for this chapter".

**`<type>` is the ADAPTER name — `book`, `course` or `template` — not the folder under `output/`.**
The directories are `output/epubs/…`, `output/courses/…`, `output/templates/…`, and guessing `epubs`
from the path gives a rendered 404 that looks exactly like a dead server. **`<unit>` is the bare
number** (`17`), or `17-extras`, never `chapter-17`. When in doubt, take a link off the dashboard
home page rather than building one. The unit renders the combined **Corpus review**: columns #, **English**,
**Category**, **Target**, **Pronunciation** (romaji), **Hint**, **Note**, **Review note**,
**AI-suggested**, **Uncertain**, **Exclude**. Target/Pronunciation are inline-editable (click a cell,
edit, click away to save); each row has an **Exclude** checkbox and the lesson a **Mark reviewed**
button. This is the point to catch a bad translation before it becomes a pain to organise — fix or
exclude it here (or tell me the rows and I'll edit `cards.json`). Excluding a card writes a
reversible `excluded` flag: the `audio` stage skips excluded cards (no TTS spent) and the deck build
drops them.

**Filter the table rather than scrolling it.** A chip bar above the review shows only the flags this
page actually has, with a count on each: **Not excluded**, **Excluded**, **Cut by a script**,
**Uncertain**, **AI-suggested**, **Has a review note**, and at the audio gate **Marker audible** and
**No audio**.

**Flag chips widen; "Not excluded" narrows.** Two flags on means both sets: "Uncertain" plus
"AI-suggested" shows either. "Not excluded" is a scope instead, so it intersects: "Not excluded" plus
"Uncertain" is the *shipping* cards that are uncertain, which is usually the review you actually want,
since an excluded card is not going into the deck. Unioning it would pull every excluded uncertain card
straight back in. It is drawn with a dashed border to mark the difference, and switching it on switches
off Excluded and Cut by a script, which it contradicts, rather than leaving an empty table.

"Not excluded" only appears when something IS excluded. On a unit with no exclusions it would match
every row and narrow nothing.

Two of those are worth reaching for deliberately:

- **Cut by a script** is the one the provenance badge exists for. A human exclusion is a decision
  already made; a sweep's is one to re-check, and this is how you see only the second kind.
- **No audio** means a SHIPPING card with no clip. Excluded cards never get one (the audio stage
  skips them so no TTS is spent on a card that may be cut), so they are deliberately not counted;
  otherwise the chip would just restate "Excluded".

A chip renders only when at least one row matches it, so a clean unit shows no bar rather than a row
of zeroes. Filtering is a view: a filtered row keeps its inline editors and its Exclude box, and the
`#` column is never renumbered, because that number is what ties a row back to the full table.

**Open the Card faces view too** (the "Card faces →" link in the review lede, or `/faces/...` with
the same path). It renders every card through the deck's real templates and real CSS — both
directions, front and back, click a header to flip. Read the two FRONTS side by side before you
accept a `scene` or a `hint`: `scene` shows on BOTH fronts, so it must not leak the answer in either
direction, while `hint` shows only on the Production front. It is read-only and touches nothing.

What to check, beyond reading the columns: the card-content rules in
[card-authoring-rules](references/card-authoring-rules.md). The ones most often violated: a scene or hint on
any English-gloss or target collision, answer cards answerable alone, notes/hints that restate the
card (delete these), missing `ttsText` on numerals, a verb form the chapter teaches only in an image
or names only in its grammar prose and that never became a card, and study order (a sentence landing
before its vocabulary).

**Judge every "already taught" flag before you hand over the link.** Backward dedup never excludes
anything. The exact-match flagger in `assemble` and the phase's judge both only set **Uncertain**
with a review note naming the earlier card, and left alone those cards ship as duplicate card ids and
uncued collisions, which preflight FAILs. Decide each one:

- **Same word, same sense**: exclude it with `excludedBy: "backward-dedup"` and an
  `excludedReason` of `Already taught: <unit>/<id> (same target and sense)`. If its note says
  something the earlier card does not, move the note onto a card that survives.
- **A sense this chapter adds** (Lesson 20's を for the place you leave, after Lesson 8's object
  marker): keep it, give it its own id if it shares the earlier card's (an id is an Anki note guid),
  and put a scene on both sides of the collision. The earlier side is a field edit on a done unit, so
  follow the field-only rules in Step 4b.

On Lesson 20 that was 35 flags: 30 excluded and 5 kept as new senses. Doing it by hand is the design,
because a word re-taught in a new role is a legitimate card and only someone reading both can tell.
Expect far fewer now: since 2026-12-21 the chapter reader and the gap filler are shown the words the
learner already knows and leave them out, so most of what is still flagged is a new sense, or a word
the chapter prints again in its own vocabulary table.

In a book that follows another, the earlier card may be in the other book, and the flag names it.
Exclude a repeat the same way. For a new sense, put the scene on this book's card only: the earlier
book is a separate deck and is not edited for this one.

Run `npm run preflight` before you hand over the link. Its INFO checks name what the columns cannot:
`answerable-alone` (a reply-shaped English with no scene), `production-length` (a Production face
of 60 characters or more), `near-siblings` (one sentence frame drilled three times with a swapped name),
`romaji-style`, `inline-romaji` and `place-name-card` (a word card like えびすえき, a name plus a
place noun, which should be excluded in favour of the common noun). Each names a shape and leaves the verdict to you; re-run with
`--verbose` to see the actual cards.

**Read every note the `note-claims` check lists, and decide whether it is TRUE.** This is a required
step of Gate 1, not an optional one. Every other note check in this project is structural — does the
note exist, does it restate the gloss, does it carry a romanization, does it point backwards — and
none of them asks whether what the note says is correct. A shipped card currently teaches a false
morphological analysis (なんじ and なんにん presented as instances of なんの) that got through
extraction, the cross-lesson note pass, the corpus review and Mark done, because nothing in that
chain was ever looking.

```sh
node scripts/preflight.mjs --all --only note-claims --verbose
```

It lists every note asserting a decomposition, derivation, distinction or identity — "X + Y", "the
て-form of X", "distinct from X", "the same word as X" — and, for each target-script form the claim
names, whether this collection teaches a card for it. **Start with the ones that name a form the deck
has no card for**: those are either a legitimate etymology aside or an invented root, and the two look
identical in a JSON row. The check produces the list and stops there on purpose; whether お + かし =
おかし is a fact about Japanese, and no amount of code decides it. Fix or delete a note you cannot
confirm — an unverifiable note is worth less than none, because the learner has no way to know.

**Excluding a schematic target? Check what goes with it, and what is left teaching that headword.**
`placeholder-target` is right that a `〜` form is notation rather than an utterance, but the check
reports the card and stops; deciding what replaces it is yours, and there are two ways to get it
wrong. On Lesson 19 both happened in one sweep:

- **The note leaves with the card.** `〜め` was excluded because `ふたつめ` was carded and "demonstrates
  the ordinal suffix", but `ふたつめ` shipped as a bare gloss, "Second", with no note, so the suffix
  the chapter explicitly teaches was taught nowhere. A learner who meets only `ふたつめ` cannot form
  `みっつめ`. Move the excluded card's explanation onto the instance you named as its survivor.
- **Sometimes there is no survivor.** `〜について` was excluded the same way, and nothing else carded
  it at all. Strip the tilde and keep the card instead: this deck already ships bare particles
  (`を`, `で`, `まで`, `までに`) on exactly that reasoning, because the tilde marks where a noun
  attaches and is not part of the word.

The rule underneath both: before excluding, ask which card is left teaching that headword, and say
so in the `excludedReason`. If the answer is "none", it is not a redundant card.

**Run the final review's base run now, before the base corpus is signed off** (Step 3c, which sits
after Step 3b in this file but has its first run here). It runs in base mode only while no extras
unit exists, and once the reviewer signs off nothing it finds can be added.

When it looks right, click **Mark reviewed**. That sets `cards.meta.reviewed: true` and, for an
EPUB source, saves the reviewed (excluded-filtered) corpus to the dedup library for later chapters'
backward-dedup. Then move straight into **Step 3b** in the same turn: marking reviewed IS the
go-ahead, and phase 2 is gated on it, refusing to run against a base unit a human has not signed off.

**Also run the learning pass on the unit now** (Step 4b). It reads what the reviewer just changed
back against the roles that produced the cards, and it is the only feedback those roles get. It costs
nothing and reads only.

**Nothing may be added to the lesson after this gate.** If you later realize a card is missing, don't
quietly append it — say so, add it, and send the reviewer back through the corpus review, so no card
ever reaches the deck without a human having seen it in these columns.

A mis-clicked sign-off is reversible: the corpus step has an **Unreview** button that withdraws the
review (and removes the lesson's dedup-library entry). It refuses while the lesson is `done`, since
done means "in the shipping deck" — clear that first with `node scripts/undone-unit.mjs <runDir>`,
then Unreview.

## Step 3b: Phase 2, the chapter's extras unit, then Gate 2

**Run this for every chapter, immediately after gate 1.** Not after the audio, and never in parallel
with phase 1: extras sentences are authored against vocabulary a human has already approved, so a
base card cut at gate 1 can never orphan a sentence built on it.

```sh
node scripts/build-extras.mjs <baseUnitDir> <extrasUnitDir> --dry   # always --dry first
node scripts/build-extras.mjs <baseUnitDir> <extrasUnitDir>
```

It chains into `prepare` on success, exactly as `assemble` does, so the unit arrives reviewable
rather than as a corpus somebody still has to finish. `--no-prepare` stops at `corpus.json` for a
debugging run and says plainly that the unit is not reviewable yet.

If the phase stops partway (an agent timed out, a usage window closed), the extras unit has no
`corpus.json`, and `prepare` and `resume` both refuse it. That is deliberate. The corpus is written
once, after both deduplicators have run, so there is never an undeduped one to prepare by mistake.
**To recover, run the same `build-extras` command again.** It prints each leftover file it removes
(`removed as-generated.json, left by the unfinished run`) and runs every step from the start.

It refuses an extras unit that is already built, before it spends anything, and `--dry` shows the
refusal too. A unit with a `cards.json` or a reviewed `corpus.json` is never run over. A unit whose
phase finished but was not prepared is not re-run either: the message gives the `prepare --run`
command to finish it.

Its last line is `Next: the extras corpus review for <dir>` only when `prepare` left the unit
reviewable. If a pass did not complete it says `is NOT ready for its corpus review`, lists what is
missing and exits 2. Run the command `prepare` printed just above it.

It refuses a base unit that is not `reviewed`, and says why. `--dry` prints the ordered steps with
each agent's pin and spends nothing.

The unit's identity (chapter number, label, `baseChapterLabel`) is derived from the base unit rather
than typed. The `" (Extras)"` suffix is what nests the drills under their lesson, so it is not
decoration.

| Step | Who | Bound |
| --- | --- | --- |
| blocks | script | the chapter's numbered blocks, dumped |
| figures | script | the base unit's picture transcriptions (`image-verdicts.json`), handed to the three miners so a picture-cued drill is answerable. `figures: skipped` in the notes means the base unit had none and the miners read the pictures blind: check the picture-cued drills by hand at gate 2 |
| exercise miner | agent | **unbounded**: complete sentences from drills and worked examples. It only runs on the numbered blocks the book's `numberedBlockMarkers` describe. `exercise-miner: skipped` in the notes means there were none; if the note opens with `NOTE:` the chapter prints exercise headings the book config does not describe and their drills were not mined. Stop, have the owner add a marker to the book's `book.json` (the note names the two forms), and rebuild the extras unit |
| fill-in-the-blank miner | agent | resolved drill sentences, no blank left; at most three per frame |
| example-sentence miner | agent | **unbounded**: Key Sentences, model sentences, dialogue lines |
| gaps | script | `taughtNeverUsed` over the base unit's cards (a miner's sentence is a use, never a gap), the paradigm grid, particle example counts |
| gap author | agent | driven by that gap list |
| **inventive author** | agent | sentences NOT in the book, capped at **+20% of what the miners produced** |
| semantic deduplicator | agent, higher model | runs last, on the finished set: which of these are the same sentence |
| backward deduplicator | agent, higher model | flags sentences earlier units already teach |

**The miners are unbounded and the inventive author is not.** If the book contains it, it belongs in
the extras unit; an inventive role with no ceiling is how a unit fills with padding. It runs **last**
so it can see what already exists and not re-invent it, and its one hard constraint is the rule most
likely to be broken and most damaging when it is: **only vocabulary and grammar from this chapter or
an earlier one**, which after gate 1 means the APPROVED vocabulary specifically.

Then **Gate 2**: the extras unit's own corpus review, read exactly like gate 1. What to judge the
output against, plus the duplicate and collision audits and the ordering rules, is
[references/extras-pass.md](references/extras-pass.md). Load it before you review; phase 2 automates
the mining, not the judgement.

Two rules worth restating here because they shaped the design:

- **A deck that holds cards must never have children** (Anki can't study a card-holding parent
  alone), which is why extras are a sibling under an empty grouping deck, never nested under the
  lesson.
- **Audit any paradigm cell by cell**, against the whole deck rather than a glance. When a chapter
  teaches a paradigm, a single missing cell is invisible in a card list.

**Run `node scripts/finalize-extras.mjs <extrasUnitDir>` before you hand over gate 2.** It is the
tail of this pass as one command, in the order the steps depend on: `prepare`, then the duplicate
check, the collision audit, a re-order with a fresh seed, validate, preflight. It applies nothing but
the ordering and gives no audit `--apply`, so exit 2 means a report is waiting for your judgement
rather than that something is broken.

Once the reviewer marks the extras unit reviewed, run the learning pass on it too, then the chapter
run of the final review (Step 3c), then go to Step 4. Build both of chapter N's units before starting
chapter N+1.

## Step 3c: The final review, run once at each corpus gate

**It runs twice per chapter. The base run belongs to Step 3: on the base unit, before the base
corpus is signed off, which is also before the extras unit exists. The chapter run belongs here: on
both units, after the extras corpus is signed off (gate 2) and before any audio is bought.** It is
the one step that reads the CHAPTER against the built cards, which is the question none of the other
loops asks.

```sh
node scripts/final-review.mjs <collectionDir> <chapterNumber> --dry   # always first
node scripts/final-review.mjs <collectionDir> <chapterNumber>
```

`--dry` assembles everything, prints what it would send and what the deterministic side already
knows, and calls no model. Each real run spends **one Opus call**.

**The mode is detected, not typed.** With no extras unit on disk it runs in `base` mode; once the
extras unit exists it runs in `chapter` mode. The two ask DIFFERENT questions, because the same six
are not worth asking twice:

| | `base`, at gate 1 | `chapter`, after gate 2 |
| --- | --- | --- |
| What it sees | the base unit only | both units |
| Its sharpest question | **does this card everything the chapter teaches**, including anything printed only in a table or a picture | is the dominant drill frame actually this chapter's grammar point |
| Also asks | collisions needing a cue, premature or untaught cards | what is under-drilled, untaught vocabulary in a sentence |
| Both ask | are the notes TRUE, and what do the transcripts explain | |

**Gate 1 is the run that can still change anything.** Nothing may be added to a lesson after its
reviewer signs off, so a word the chapter teaches and nobody carded is only fixable HERE. The
chapter-mode run happens when both units are frozen, which is why its questions are about shape
rather than coverage: by then a missing card costs a trip back through the gate. Running only the
late one (which is what this did until 2026-09-20) meant the base unit was reviewed after it was
frozen AND after the extras had been authored on top of it, two gates too late to act.

**What it ties together, and why that is the point.** Three things in this repo compute something
true and then leave it in a report: `preflight`'s INFO findings, the drill-shape measurements, and
the agent transcripts. This script is the loop that closes: it runs the deterministic checks,
gathers the transcripts, and hands both to a role pinned above everything that produced the chapter,
along with the chapter itself.

**The division of labour is a measured result, not a preference.** Code computes the facts, because
arithmetic over cards is exact and free. The agent supplies the one thing code cannot, which is what the
chapter actually teaches, and the comparison is mechanical again. The reverse was tried first: a
deterministic "one frame dominates this unit" threshold was calibrated against every unit already
shipped, and it fires on the units that are RIGHT (the invitation lesson is 48% the invitation
frame, because a chapter with one grammar point should drill it). The full calibration is in the
header of `src/cards/drillShape.js`.

**It reads the per-role yield too, which is the cheapest signal in the pipeline.** The learning pass
already computes how many cards each role produced and how many survived, and until now nothing
consumed it automatically. On Lesson 18 the gap author kept 16 of 50 while every other role in the
same run kept nearly everything (13/13, 7/7, 10/11). That is the same defect the frame analysis found by
hand, visible for free and from a different direction. A low keep rate is not automatically a fault,
since a role can be doing its job and being legitimately deduplicated, but it is the one number that
points at a CAUSE rather than a symptom.

**It cannot pass by saying nothing.** The standing risk with any reviewing agent is that a miss and a
clean run look identical. So the prompt asks six fixed questions (what the chapter teaches, whether
the dominant frame is one of those things, what is under-drilled, whether any sentence uses untaught
vocabulary, whether the notes are TRUE, and what the transcripts explain), and the guard rejects a
response that left any of them unanswered. An empty findings list is a fine result; an unanswered
question is a failed run.

Exit code is 1 when it reports a **blocker**, which is the tier meaning a learner would be taught
something false or could not study a shipping card. The verdict is recomputed from the findings
rather than trusted from the response, so a model that reports a blocker and then says "ready"
is overridden.

**A chapter built before 2026-09-20 has no agent transcripts**, and the script says so rather than
reporting a clean run over missing evidence.

## Step 4: Phase 3, the chapter's audio, then Gate 3

**Both of a chapter's units get their audio in one run and one review.** That is the gate v2 removed
a visit for: v1 generated a base unit's clips months before its extras sibling's, so one chapter cost
two audio reviews.

```sh
node scripts/build-audio.mjs <collectionDir> <chapterNumber> --dry   # ALWAYS first
node scripts/build-audio.mjs <collectionDir> <chapterNumber>
```

**`<chapterNumber>` here is the unit FOLDER number, not the spine number and not the book's lesson
number.** `chapter-16` is 16, even though its `meta.chapterNumber` is spine file 38 and that is the
number `assemble --lesson` resolved. Pass
the spine number and it now tells you which unit you meant and what to type instead, rather than
reporting `no units found for this chapter` and leaving you to work out that a chapter has two
numbers.

**A pathway 3 lesson with no extras unit is voiced with `anki-builder audio --run <runDir>`
instead.** `build-audio.mjs` refuses any unit that has no `-extras` sibling, because for a book
chapter a missing extras unit means phase 2 never ran. A hand-picked phrase list (the Japan Trip
Phrases course, 2026-10-23) has no drills to mine and no extras unit by design, so that refusal is
correct for books and a dead end here. Run the stage directly, count the cards that now carry an
`audio` field, then review and **Mark done** on the unit's own review page, which is the right page
for a single-unit lesson.

**Exclude what the fill-in-the-blank pass adds to a hand-picked list.** `prepare` runs that pass on
a dictated lesson too, and with no drills to read it invents practice sentences. On a list the owner
chose phrase by phrase, those are additions nobody asked for: exclude each with a `reviewNote`
saying so, and leave them restorable at gate 1.

**Always `--dry` first, because this is the step that spends real money.** It runs the readiness
check and the refetch audit and fetches nothing:

```
chapter 16: chapter-16, chapter-16-extras
95 clip(s) match the current derivation, 20 hand-curated, 0 would be refetched.
```

**Read the refetch line before you spend.** A non-zero "would be refetched" on a chapter that already
has audio means a `ttsText` derivation changed, and the 1,264 hand-curated takes in this collection
exist only in run directories and cannot be regenerated at any price. The gate itself is
chapter-level: it refuses unless BOTH corpus reviews are signed off, because generating between them
splits one review into two and re-introduces the visit this design removed.

The stage underneath is unchanged from v1. It
fetches one default clip per card (ElevenLabs `eleven_v3`), trims trailing silence and cleans noise
(needs optional system `ffmpeg`), caches fetches in `.anki-builder/audio/`, copies clips into the run
directory, and writes the references into `cards.json`. `--voice` can be omitted for a language with
a configured default voice (`DEFAULT_VOICES` in `src/audio/voiceLibrary.js`); add new long-term
voices there. Skipping audio entirely is fine; cards just won't have recordings.

For Japanese, the TTS text gets a throwaway end marker (`。ででで`) appended so ElevenLabs clips the
marker instead of the phrase; the trim strips it, and a card where it couldn't is flagged
`audioMarkerStuck` (badged **Marker audible** in the review). The displayed card never carries a
`。`. Details: [audio-pipeline](references/audio-pipeline.md).

**Re-running `audio` is safe.** The stage skips any card whose shipping clip it doesn't own: picked
variants, Replace uploads, and manual trims are never overwritten, so a full re-run (after adding
cards, editing a `ttsText`, or dropping the cache) only regenerates default clips.

**Drop the whole audio cache (`rm -rf .anki-builder/audio`) whenever the audio-generation algorithm
changes.** The cache key doesn't encode processing, so old clips are served stale forever otherwise.
The full rule and the incident behind it: [audio-pipeline](references/audio-pipeline.md).

**Gate 3: one audio review for the chapter.** Open `/chapter/<type>/<id>/<n>`, which renders both
units' clips together. Each unit's own Review view still works and is where the per-card controls
live. Once a lesson is at the audio stage its Review view
renders an inline player per card plus **Replace** / **Generate** / **Generate (kanji)** / **Edit**
(manual trim) controls and an **Exclude** checkbox. Under each In use player is a small waveform of
the original take with the cut shaded: a quiet gap before the cut line is a clean clip, and speech
running right up to the line (or a blob just left of it) is the usual sign of an audible end marker or
a clipped word, so scan the strips first and listen to those. Clicking a strip opens the editor. Play
each card's clip; for any that sound wrong,
**Generate** fresh takes (comma/bracket variants, 1 to 4 per card), audition them in the modal,
**Re-roll** an individual take (one credit each), and **Use this** to pick. **Replace** uploads a
hand-made clip. **Exclude** drops a card without returning to the corpus review. How each control
works: [audio-pipeline](references/audio-pipeline.md). Rebuilds are fully automatic, with no manual
rebuild button; **Mark done** folds the lesson into the group package and rebuilds then.

**Mark done, the Gate 3 sign-off. Click it on the CHAPTER page (`/chapter/…/<n>`), not on one
unit's own review page.** The chapter page signs off both units in one request; a unit page signs off
only the unit you are looking at, which is correct for a single-lesson deck and wrong for a chapter.
Getting this wrong is silent and expensive: the merge selects on `done`, so a chapter whose extras
unit never got one ships without it. That happened on Lesson 17 -- 111 reviewed, voiced cards left
out of the package, and the only visible symptom was the unit count in the `deck --book-dir` line.
**Read that line.** It says how many units went in, and you know how many the chapter has.

It sets `cards.meta.done` on BOTH units and rebuilds the collection package, so a
chapter is signed off once rather than twice. This is the gate the book/course merge checks:
`deck --book-dir` and the dashboard package only `done` units.

**`await-review.mjs` numbers gates per UNIT; the chapter arc numbers them per CHAPTER.** There are
two flags on a unit, `reviewed` and `done`, and three gates in a chapter, because its two units share
one audio review. So a chapter's gates 1 and 2 are both `--gate 1`, on the base and extras unit
directories, and its gate 3 is `--gate 2` on either. `--gate 3` is accepted as a name for that last
one, since every v2 doc calls it gate 3; it runs the same check.

## Step 4b: The learning pass

```sh
node scripts/learning-pass.mjs <unitDir>
```

Run it after each corpus review. It diffs the unit's `as-generated.json` against the approved
`cards.json` and attributes every difference to the role that produced the item, which is the only
feedback those roles get: moving extraction to agents removed the eval fixtures' replay seam, and
what replaces it is the reviewer, who already excludes and edits.

It reads only, and it is careful about three things you should be too when acting on it:

- **Only a human exclusion is feedback.** A script exclusion (semantic dedup, a duplicate check) is
  the pipeline working, and counting it against the role that produced the card would punish that
  role for being deduplicated. The report keeps the two apart and never adds them together.
- **A changed field is reported as changed, never as a rejection.** A card records no author for a
  field, so a reviewer's edit and a later pass's edit are indistinguishable.
- **An item no role claimed is unattributed**, which is a real category, not a rounding error.

A v1 unit has no snapshot and it says so rather than reporting a clean run over nothing. What the
report is FOR is prompt and roster changes: a role cut repeatedly for the same reason is a prompt
that needs a line, not a role that needs replacing.

**A done lesson stays fully editable — there is no Reopen and no un-done button.** Done gates what
ships, not what you can touch: the lesson opens in the same editable review it always had, and fixing
a field on it needs no ceremony at all. What no button offers is the reverse of Mark done. To pull a
unit back out of the shipping deck, run `node scripts/undone-unit.mjs <runDir>` (backs up
`cards.json`, clears `meta.done`, rebuilds the collection without it). That is the whole recovery
path for a mis-clicked Mark done, and it stops at the package: cards already delivered to Anki stay
in the live collection, so the script asks for `--force-delivered` on a delivered collection (a
bare `--force` is refused).

**The exception: a FIELD-ONLY fix across many done units, edited on disk.** A deck-wide correction
(adding disambiguation cues to a dozen colliding cards, excluding a duplicate that breaks the build)
can touch ten units at once, and clicking through each one in the dashboard is a lot of ceremony for
a change that alters no card's existence. For that case, edit `cards.json` and `corpus.json` directly
and rebuild once at the end. The boundary that makes it safe:

- **Field edits and exclusions only.** Changing `hint`, `scene`, `note`, `english` or `target`, or
  setting `excluded`, is fine. **Adding a card is not**, ever: a new card has to be seen at the
  corpus review, so a shipped unit that needs one goes back through gate 1 — `undone-unit.mjs`, then
  **Unreview**, then the normal arc.
- **Back the file up first** (`<file>.pre-<reason>-<YYYYMMDDHHmm>.bak`, the convention the migrations
  use — the stamp is what stops a second run of a tool overwriting the first run's restore point;
  `scripts/prune-baks.mjs` ages them out) and keep
  `cards.json` and `corpus.json` in step, since the review reads one and the build the other.
- **Rebuild by hand afterwards**: `deck --book-dir <bookDir>`. Nothing triggers it for you, because
  no unit changed state, so the merged `.apkg` silently keeps the old content until you do.
- **Re-run the audits** (collision, duplicate) before rebuilding; a cue you just wrote may be the
  thing the audit was waiting for, and an exclusion can change what collides.
- **Expect orphans on the next delivery.** A card excluded after it has already reached Anki leaves
  a note behind. `deliver-to-anki` reports it and never deletes it, so removing it is a manual step.

## Step 4c: Review the session, not just the chapter

**Do this before you report the chapter finished.** Step 4b's learning pass reads what the REVIEWER
changed, and Step 2b reads what the ADVERSARY found. Neither looks at what went wrong in the work
itself, and on the chapter these conventions came from that was the larger list: a documented URL
that 404'd, a script that exited 0 having generated nothing, a rule present in three prompts and
absent from the shared ones, a guard that discarded a miner's whole output over a section name.

One question: **did anything cost time that a document, a prompt, a check or a comment could have
prevented?** Then fix each where it is enforced, per CLAUDE.md golden rule 5 -- a prompt for an agent
rule, this file for an operator rule, a check for anything mechanical, a comment at the code site for
a constraint the code must respect.

**Surface the list to the owner rather than acting on all of it silently.** A prompt change alters
every future chapter of every book, which is a wider blast radius than the lesson in front of you.

## Step 5: Deck build

```sh
anki-builder deck --run <runDir> [--name "My Deck"]
```

Reads `cards.json`, assembles a two-template Anki deck (Recognition + Production), includes audio if
present, and writes the package into the run directory. **A package is named after what it contains,
not the legacy `deck.apkg`** (`src/deck/deckFileName.js`): a template language dir builds `<template>-<lang>.apkg`,
a one-off run dir `<folder>.apkg`. For a template/manual source this is the final artifact. Chapter
and lesson units do not build one at all — they ship inside their collection's package (Step 6).

## Step 6: Build the book/course-level package (EPUB books and courses only)

```sh
anki-builder deck --book-dir output/epubs/<book-slug>      # an EPUB book
anki-builder deck --book-dir output/courses/<course-slug>  # a lesson-sourced course
```

Scans every `chapter-*/cards.json` or `lesson-*/cards.json` under the folder, including the
`-extras` drill units, and writes one `<that-folder>/<that-folder-slug>.apkg` (e.g.
`output/epubs/japanese-for-busy-people-book-1-kana/japanese-for-busy-people-book-1-kana.apkg`) with
each unit as its own real Anki sub-deck under one parent named for the book/course. The name is
derived from the folder path, so the writer and any reader compute it the same way and can never
disagree. Deck paths come from `unitDeckSegments`
(`src/deck/deckPath.js`): a `"Lesson N: Title"` label nests as `Parent::Lesson N::Title` with its
extras beside it, and a title-less `"Casual Style N"` section nests as
`Parent::Casual Style N::Casual Style N` with its extras beside it. **Only `done` units are included.** Always rebuilds from scratch; run it again any
time a unit changes. Skip for template/manual decks.

## Step 7: Import & deliver

First import of a deck: File → Import in Anki, select the collection's `.apkg` (or the template's own
one), check the sub-deck hierarchy and audio playback. Two things to know before that first import:

- **Turn on sibling burying** on the deck's options preset once it is in (Options → Burying → bury
  new siblings + bury review siblings). Each note makes two cards and, unburied, they come up in the
  same session, so the second is answered from memory rather than recalled. The package ships its
  own preset (`anki-builder`) with this already on, but a deck you already have keeps the preset it
  already has, and AnkiConnect never writes deck options.
- **Never import a bare-guid deck into a collection that already holds another one.** Anki matches
  note guids collection-wide. New collections get a namespace from their folder slug; the two
  collections delivered before that existed ship bare card ids. `npm run preflight` prints which.

**Every later change to a deck the user already studies goes through the deliver tool, never a
re-import.** `node scripts/deliver-to-anki.mjs --dry` to preview, then without `--dry` to deliver: it
backs up every managed deck (with scheduling), syncs the note type, updates note fields in place by
GUID (scheduling preserved), adds new cards, reports orphans, syncs AnkiWeb, and exits non-zero if
any cards were skipped as ambiguous. Backups are pruned (newest 10 plus one per older week) and
restorable with `scripts/restore-anki-backup.mjs`, which checks the backup files, backs up the live
decks into a `-pre-restore` snapshot, and only then deletes and imports. The dashboard's Deliver button also commits and pushes the
files the dashboard wrote, and refuses while the checkout holds any other uncommitted tracked change,
so never leave a session edit uncommitted in the checkout the dashboard runs from, and do not edit
there while a delivery is running: the delivery still lands in Anki, but its commit is held back
until your file is committed or discarded. The button's preview also shows one advisory preflight
line (clean, or how many blocking findings and where). It never stops the delivery, so a finding
there is yours to read with `npm run preflight` and fix. The user studies daily: protect scheduling, and
re-read on-disk deck files before every edit. Full detail, including the restore procedure and the
managed-collection rules: [deliver](references/deliver.md).

**Read the dry run's summary line, not the per-card lines.** It prints one line per collection,
`7 updated, 140 added, 2651 unchanged`, and those three sum to the package's note count, which is a
check worth doing. The per-card listing only shows ADDS, so counting its lines reports zero updates
even when field edits are about to be pushed. On Lesson 19 that nearly hid seven collision cues
written onto earlier chapters' cards. An update is in place by GUID and keeps scheduling.

A deliver can stop on one of four guards, and none of them is a reason to reach for a flag without
reading: the parent deck was renamed (the lookup found no notes where the marker says a delivery
happened); more than 10% of the previously-delivered cards no longer resolve; more than 200 notes
would be ADDED at once (`--allow-bulk-add` after reading the dry run); or the pre-delivery backup did
not actually export. Each says which one it is.

Before any of that, and before the sync or the backup, it refuses what the deck files alone show to
be wrong: a duplicate card id, a card with no audio, or a card it would add or update whose `audio`
names a clip that is not on disk. The dry run and the dashboard's preview refuse the same way, and
the message lists each card with its deck and filename.

If something looks wrong earlier in the pipeline, edit `corpus.json`/`cards.json` and re-run from
that stage. Stages are resumable, and a stage whose output exists reuses it.

## Command Reference

All commands use `--run <dir>` to specify the run directory; only `assemble` can resolve one from
`--output-root`.

### Assemble corpus

The main per-source forms are in Step 2. Additional forms:

```sh
anki-builder assemble --output-root output --epub <path> --list-lessons --lang es  # list the book's own lessons
anki-builder assemble --run <dir> --epub <path> --chapter-number <N> --lang es  # low-level: the Nth spine file (no TOC)
anki-builder assemble --run <dir> --template travel-essentials --lang es        # ad hoc, unorganized
```

Flags: `--no-prepare` (stop after the corpus), `--no-sort` (skip the pedagogical sort), `--force`
(rebuild over an existing lesson number).

### Prepare (everything between assemble and the first review)

```sh
anki-builder prepare --run <dir>
```

Translate → FIB enrichment → semantic de-dup → cross-lesson notes → number readings, under one
build claim. The two drill steps are skipped on a template and on a phase-built unit. `assemble`
runs this for you; invoke it directly only to finish an interrupted build or after
`assemble --no-prepare`. Idempotent; a lesson already marked reviewed is left alone. On failure it
keeps its claim, so a crash shows as *interrupted* rather than finished.

### Translate (one step of `prepare`)

```sh
anki-builder translate --run <dir> [--simple-script]
```

`--simple-script` constrains the generated `target` to the language's beginner script
(`src/translate/targetScript.js`; Japanese → kana only, no kanji). A re-run retries only the items
recorded in `meta.translateErrors`.

### Generate audio

```sh
anki-builder audio --run <dir> [--voice <voiceId>]
```

### Build deck / book deck

```sh
anki-builder deck --run <dir> --name "Travel Spanish"
anki-builder deck --book-dir output/epubs/<book-slug>       # merge a book (done units only)
anki-builder deck --book-dir output/courses/<course-slug>   # merge a course
```

### Preflight a collection before handing over a review link

```sh
npm run preflight                                    # every collection under output/
node scripts/preflight.mjs <collection-dir>          # just one (book, course, or templates/<n>/<lang>)
node scripts/preflight.mjs --all --verbose           # print the checks that passed too
node scripts/preflight.mjs <collection-dir> --only <check-id> --accept --note "…"
                                                     # record the ACK findings you have judged:
                                                     # that check, in that collection, no others
npm run check                                        # ci + validate:decks + preflight, before a deliver
```

Runs every deterministic check in one command. It opens with a **coverage header** naming what it
looked at (collections by kind, units by shape, anything it could not place, and any collection
skipped as **retired**), so "clean" can never mean "I did not look", and it reports in three tiers:

- **FAIL** blocks. Schema, duplicate card ids (a clash makes the package build refuse, and it used
  to surface only at Mark done), uncued collisions, editorial spacing in a hand-authored unit, a
  schematic `〜` in a shipped target, an `-extras` unit that would overwrite its base chapter's
  dedup-library entry, a reviewed chapter missing from that library, a foreign `.apkg` in a
  collection folder, a package not built from a done unit's current `cards.json` (compared by
  content through the package's `.inputs.json` record, or by file time for a package older than it),
  a reviewed or done unit whose `cards.json` or `corpus.json` git does not track
  (`reviewed-untracked`: commit the file it names, since git is the only backup it has), and a unit
  whose `epubHash` or `courseSlug` names a different source than its own collection's `book.json` or
  `course.json` (`unit-marker`: it would dedup against, and save its corpus into, the wrong book).
- **ACK** blocks only while instances are unreviewed. A kana that has probably lost a small ょ, ゅ or
  ゃ in a scan (`small-kana`: correct the target, or accept it if the large kana is right).
  Marker-audible clips: a clip shipping with the
  TTS end marker still on the end of it. Fix it (re-trim it in the audio review, or run
  `node scripts/audit-marker-stuck.mjs --apply` if the flag is describing a take the card no longer
  ships) or judge the instance and `--accept` it with a note. An acceptance stays in
  `.preflight-accepted.json` after its finding is gone, and a card that raises the same check again
  arrives already accepted if its message reads the same. If the card was rewritten and the message
  differs, the finding is unreviewed again and the report prints what you accepted before under it:
  judge the new content and accept it again. The report counts those leftovers in a note at the end of each
  collection's section, and `--verbose` lists them. The note never blocks.
- **INFO** never blocks: cross-unit duplicate targets, exclusion provenance, the audio text-hash
  counts (how many clips still match their card's text), and the template path's
  readiness/enrichment exemptions.

A **retired** collection is not swept: its Anki deck is gone on purpose and its cards are frozen, so
every finding against it is noise nobody will act on. It is named in the coverage header rather than
dropped in silence, and pointing preflight at it directly (`node scripts/preflight.mjs <its-dir>`)
still checks it. The filter keeps dead decks out of a whole-root sweep, not out of reach.

Every check reads ONE collection. **Collections are isolated:** two decks built from two different
sources are separate products, and preflight never compares them, cues one against the other, or
reports them in reference to each other. Cross-referencing WITHIN a collection (a book's lessons and
its extras) is unchanged and is the whole point of the duplicate and collision checks. The one
exception is a declared series, below.

### A book that follows another book

When a book is the next volume of one that already has a deck, say so before its first chapter is
built. Add this to `output/epubs/<slug>/book.json` of the LATER book, naming the earlier book's
folder:

```json
"series": { "follows": "japanese-for-busy-people-book-1-kana" }
```

Everything the earlier book's deck teaches then counts as already learned. `assemble` prints a
`series:` line and `build-extras --dry` prints one too, so check for it: without the declaration
nearly every sentence in the new book looks as if it uses untaught words, and the authors drop them.
Repeats of an earlier book's cards arrive at the review flagged, with the book and lesson named, and
are never removed for you. The two decks stay separate in every other way. Preflight's `series` check
fails if the named book is missing, teaches another language, or is a reading deck.

Run it at the end of a build, before you post the link, and run `npm run check` before a deliver.

### Verify an `.apkg` actually imports (new source types, and any package-format change)

```sh
node scripts/verify-apkg-import.mjs --smoke                     # check the setup works
node scripts/verify-apkg-import.mjs output/epubs/<slug>/<slug>.apkg --expect-notes 1234
```

Imports the package into a **throwaway** Anki collection using the pinned `anki` Python package in a
virtualenv it bootstraps itself. No running Anki, nothing on port 8765. It reports the note/deck/
note-type counts that actually landed, plus what a re-import does (guid match vs duplicate) and what
happens to the deck-options preset with id 1. Three shipped `.apkg` format bugs passed every
synthetic check in this repo because nothing ever ran a real import; this is that.

Not part of `npm run ci` or `npm run check` — it needs a Python toolchain and a one-time wheel
download. Run it for the first-ever build of a new source type, and after any change to how packages
are written.

### Finalize an extras unit

```sh
node scripts/finalize-extras.mjs <extras-run-dir> [--seed <text>] [--dry]
```

The tail of the extras pass as one command, in the order the steps depend on: `prepare` (which grows
a hand-authored unit, so it goes first; on a phase-built unit it adds no cards) → duplicate check →
collision audit → re-order with a fresh seed → validate → preflight. Every report is printed for you to read; nothing but the ordering is applied,
and no audit is given `--apply`. Exit 2 means a report is waiting for your judgment, not that
something is broken. ⚠️ `prepare` spends model credits. Full reasoning:
[extras-pass](references/extras-pass.md).

### Hand over a base unit's gate 1

```sh
node scripts/finalize-base.mjs <base-run-dir> [--dry]
```

Chapter outline → image list → vocabulary diff → adversary learnings → base final review → validate
→ preflight, then the review link, printed only if every step ran and preflight and the final review
both passed. Refuses a unit that is not ready for review, already reviewed, or an extras unit.
⚠️ The final review spends one Opus call. Step 2 and "Hand over gate 1 with one command" say what
it does not do for you.

### Check no card teaches an invented name

```sh
bash scripts/verify-no-proper-name-cards.sh
```

A textbook invents hotels, schools and shops to populate its drills, and a learner who memorizes
"Minato Tennis Club" has learned nothing about the language. The rule is in
`docs/card-rules-shared.md` so every card-writing pass has it; this script is the second pair of eyes,
and it works by reading the names THIS publisher labels "(fictitious … name)" in its own text.

**An empty result means this book does not label them, never that the deck is clean.** Five such
cards reached gate 1 on Lesson 17 and were caught by the owner reading the review table, which is the
failure this exists to make less likely rather than impossible.

### The final review of a built chapter

```sh
node scripts/final-review.mjs <collectionDir> <chapterNumber> [--dry]
```

⚠️ Spends one Opus call. Runs the deterministic checks, gathers the agent transcripts, and hands
both plus the chapter itself to a role pinned above every role that produced it. Six fixed
questions, all of which must be answered. Exit 1 on a blocker. Step 3c is where it belongs in the
flow: once at each corpus gate, and before any audio is bought.

### Read what the adversary taught you about the other passes

```sh
node scripts/adversary-learnings.mjs <unitDir>
```

Counts the coverage adversary's gaps, groups the gap filler's declines by reason, and clusters the
recoveries by where in the chapter they came from. Flags it when one section accounts for half or
more, because that shape is usually a rule the upstream passes are missing rather than bad luck.
Read-only, exits 0 always: it reports, it never gates. Step 2b is where it belongs in the flow.

### Recover a pass that failed — `anki-builder resume`

```sh
anki-builder resume --run <runDir> --dry     # what it would re-run, and why. Costs nothing.
anki-builder resume --run <runDir>           # do it
```

**This is the first thing to reach for when a build was interrupted.** Every model pass records its
outcome on the unit (`meta.passes`), and `resume` reads that ledger back and re-runs exactly what
failed, in pipeline order. You do not diagnose anything: the unit already knows.

Always run `--dry` first. It prints the same plan the real run executes, so there is no way for the
two to disagree, and each pass in that plan is paid.

What it does, per pass:

- **Re-runs** `forwardFlags`, `pedagogicalSort`, `romanization` itself. All three only annotate or
  reorder, so re-running one against a unit that already has cards cannot change what a card means.
- **Delegates** `translate`, `fillInBlank`, `semanticDedup`, `crossLessonNotes` and `numberReadings`
  to `prepare`, which already recovers them through the markers it writes. Romanization deliberately
  runs LAST, after `prepare` has had its chance to mine a drill block, so those cards get corrected
  too.
- **Refuses, and names the fix** for `extraction` (the item set itself — rebuild from scratch,
  passing `--run <thisDir>` so you don't leak a run directory), `bookConventions` and `taughtIndex`
  (book-level artifacts, each with its own command). When the taught index is missing AND the forward
  pass needs re-running, it tells you to build the index first — that ordering is what makes the
  forward pass cheap.

It **stops at the first pass that fails again** rather than marching the rest of the plan into the
same wall: a usage window that just refused one pass will refuse the next four too. The ledger
records the retry, so running `resume` again picks up from there.

It refuses a unit that is already **reviewed** or **done** — every pass it runs would change what
was signed off. Unreview first if you really mean to.

### Wait for a review gate

```sh
node scripts/await-review.mjs <runDir> --gate 1 [--timeout 30m] [--interval 15s]
node scripts/await-review.mjs <runDir> --gate 2
```

Polls the flag the reviewer's click writes and exits when it lands: `meta.reviewed` at gate 1,
`meta.done` plus a genuinely rebuilt collection package at gate 2. Read-only. Exit 0 signed off,
1 timed out, 2 the unit could not be read, 3 done but the package did not rebuild. The reasoning
behind each of those is in [The shape of the workflow](#the-shape-of-the-workflow) above.

For a one-shot answer instead of a wait — "is this unit really shipped?" — `node
scripts/check-done.mjs <runDir>` runs the same gate-2 check once and exits 0 / 1 (not done yet) /
3 (done, but the package is missing or not built from the current `cards.json`; see exit 3 above for
the two causes).

### Un-ship a unit (undo a Mark done)

```sh
node scripts/undone-unit.mjs <runDir> [--force-delivered] [--no-rebuild]
```

Backs up `cards.json`, clears `meta.done`, and rebuilds the collection package without the unit.
There is no dashboard button for this — done lessons stay fully editable, so nothing needed one —
and this is the reviewed replacement for editing the JSON by hand. `--force-delivered` is required
when the collection has been delivered to Anki, because **it never touches Anki**: notes already
delivered stay in the live collection with their scheduling, and only the package changes.

That flag name is the same across every tool that writes into a unit. `--force` means "yes, change a
unit a human signed off"; `--force-delivered` means "yes, and those cards are already in the live
collection". They are separate consents because they have different consequences, and one flag
covering both is how "re-order this finished unit" turned into "edit the deck I studied this
morning". The states themselves (`authored`, `reviewed`, `done`, `packaged`, `delivered`) are
computed in one place, `src/audit/state.js`.

### Validate every deck's JSON against the schemas

```sh
npm run validate:decks              # or: node scripts/validate-decks.mjs [output-root]
```

Checks every `corpus.json`/`cards.json` under `output/` against `src/model/index.js` and exits
non-zero on the first invalid file, listing them all. Worth running after any hand-edit and before
handing over a review link — a hand-authored unit (an extras unit above all) skips the stages that
would normally shape its fields, and the dashboard only reports the breakage one field at a time when
the reviewer clicks a gate. Deliberately NOT part of `npm run ci`: the deck JSON is tracked, but the
audio, images and chapter cache are gitignored, so a fresh clone has too little deck data for the
check to mean anything there.

### Restyle a deck's font

```sh
anki-builder restyle-font --apkg <path.apkg> --lang ja [--out <path.apkg>] [--fresh-notetype]
```

Embeds the language's configured font (`src/deck/fontLibrary.js`; Japanese → Klee One, a textbook
face) into an existing `.apkg`, scoped by `unicode-range` so only target-script text uses it. Works
on third-party decks too. Idempotent. Add `--fresh-notetype` when importing into a collection that
already has this deck's note type, since Anki keeps the existing note type's styling on a same-id
re-import and the font would silently not apply.

### Review a run (corpus, then audio)

Review happens in the dashboard's **Review** view (`/review/...`), not a CLI command; see Steps 3
and 4. A lesson whose build stopped early badges **incomplete** under **Not finished** and renders
read-only with the command that completes it. The read-only **Browse** view (`/deck/...`) is for
looking at a finished deck.

### Browse a built deck (`.apkg`) as an artifact

```sh
anki-builder view-deck --apkg <path/to/<slug>.apkg> [--out <file.html>]
```

Writes a read-only deck-browser HTML page (cards grouped by sub-deck, audio embedded inline,
collapsible per-lesson sections) to publish as a Claude Artifact. Reads the legacy
`collection.anki2`/`.anki21` format this project builds (not modern zstd `.anki21b`). Large decks
split into numbered parts to fit the Artifact size cap.

### The dashboard (`serve`)

```sh
npm run serve                                  # convenience wrapper (also: -- --port 5000)
anki-builder serve [--output-root output] [--port 4321] [--read-only] [--voice <id>]
```

A local web app (Node builtins only, binds localhost only) listing every built deck under `output/`
grouped into Books, Courses, and Templates, with per-lesson card tables and inline audio served over
HTTP (no size cap, unlike `view-deck`). Editable by default (Replace/Generate/Exclude, the review
gates, Deliver to Anki); `--read-only` disables all of that. Edits write straight to `cards.json` +
`audio/`; there is one `.apkg` per group, named after the group's folder, and **Mark done** rebuilds
it (shared `src/deck/rebuild.js`, same assembly as the CLI). A spot-check is: fix a done lesson's
audio → Mark done → import the on-disk `.apkg`.

The dashboard ingests each deck layout through a format adapter in `src/server/adapters/`
(`book.js`, `course.js`, `template.js`, registered in `index.js`, each implementing
`listDecks`/`loadDeck`/`resolveMedia`). If a new on-disk deck format is ever introduced, adding and
registering an adapter for it is part of shipping that format.

## State & artifacts

Each unit's run directory holds `corpus.json` (assembled), `cards.json` (translated and enriched) and
`audio/` (if the audio stage ran). **A chapter or lesson unit holds no package of its own** — there is
exactly one `.apkg` per collection, written at the collection root and named after that folder. Only
a template (or a one-off `--run` build) has a package beside its cards, because there is no merge
step above it.

Review happens live in the dashboard, which reads these files directly. **Older unit dirs may still
contain `review-corpus.html` / `review-translate.html` / `review-audio.html`** from the CLI-rendered
reviews this project used to write. Nothing generates or updates them any more: they are frozen
snapshots of a state long since edited, so never read one as current state, and never hand one to a
reviewer. `cards.json` and the dashboard are the state.

Under `--output-root`, each source type nests under its own reserved segment of `output/`:

```
output/epubs/<book-slug>/
  book.epub                 # copy of the source EPUB, kept so `--book <slug>` works later
  book.json                 # { title, slug, epubHash, targetLanguage } — powers listBooks
  chapter-0/                # corpus.json, cards.json, audio/ — no package
  chapter-0-extras/         # the chapter's drill unit (Step 3b)
  chapter-1/
  chapter-1-extras/
  <book-slug>.apkg          # the merged book package (Step 6) — the only .apkg here
  anki-delivered.json       # written by deliver-to-anki once this deck is in the live collection

output/courses/<course-slug>/
  course.json               # { name, targetLanguage }
  lesson-0/                 # same contents as a chapter dir
  lesson-0-extras/
  <course-slug>.apkg        # the merged course package (Step 6)

output/templates/<template-name>/<language>/
  corpus.json, cards.json, audio/, <template>-<language>.apkg   # one unit per language, no merge
```

Audio is cached in `.anki-builder/audio/<voiceId>/<model>/`; see
[audio-pipeline](references/audio-pipeline.md) for the layout and the cache-drop rule.

## Troubleshooting

- **"corpus.json already exists — reusing"**: not an error — assemble found an existing corpus and
  carried on into `prepare`; that's how a re-run resumes an interrupted lesson. To genuinely start
  fresh, delete `<runDir>/corpus.json` and `<runDir>/cards.json` first — and then **re-run assemble
  with `--run <that same runDir>`, not the `--book`/`--lesson` form.** A `--book`/`--lesson` build
  resolves its run directory by ALLOCATING the next free sequence number, and the number it already
  gave this lesson is only reclaimed by the claim file a FAILED build leaves behind. A build that
  succeeded and was then emptied by hand has no claim, so the rebuild takes a fresh number and the
  lesson lands one directory along, leaving an empty husk behind: this happened on Lesson 15, which
  rebuilt into `chapter-16` while `chapter-15` kept nothing but backup files. Nothing downstream
  breaks (the deck path comes from `meta.chapterLabel`, and `meta.chapterNumber` is the spine index,
  so directory numbers never matched lesson numbers anyway) but the tree becomes a puzzle. Pass
  `--run` and it rebuilds in place.
- **A lesson sits under "Not finished"**: its build stopped early. Re-run the same `assemble`
  command, or `anki-builder prepare --run <dir>` directly; nothing already done is redone. If the
  readiness message names failed translations (`translateErrors`), a re-run retries just those items.
- **"ELEVENLABS_API_KEY not set"**: ensure `.env` is copied from `.env.example` and contains your
  key, or export it.
- **Translation/audio failed**: the error names the stage. Fix the input and re-run that stage.
- **Anki import failed**: check the `.apkg` exists and the run directory path is correct.

## Learn more

- [README.md](../../../README.md) — project overview
- [docs/PIPELINE.md](../../../docs/PIPELINE.md) — pipeline implementation internals
- `.env.example` — environment variable reference
- ElevenLabs docs: https://elevenlabs.io/docs
- Anki docs: https://docs.ankiweb.net/
