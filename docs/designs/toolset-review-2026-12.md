# Toolset review, December 2026

## Context

The owner asked for a critical look at the deck-building toolset: is it as strong as it can be, does
it catch problems before they happen, and is the pipeline sound? "It is already adequate" was an
acceptable answer.

The review ran in three rounds on 2026-12-20, all read-only:

1. Seven reviewers, each with one angle: failure history in git, the gate and check layer, the
   model-pass orchestration, delivery and irreplaceable state, document and prompt drift, the test
   suite, and a paper walkthrough of building the next chapter of Busy People Book 2 from a cold
   start.
2. A refuter, who tried to disprove every finding the coordinator had not already checked in the
   code. Nothing was refuted outright. Five findings were overstated or unreachable, and three
   proposed fixes turned out to have side effects.
3. A proportionality critic, who argued against doing the work item by item. About half the
   proposals were cut or shrunk.

Baselines on the day: `npm run ci` green (2,213 tests pass, 1 skipped), `preflight --all` clean
across every collection, all 84 units done and delivered.

## Verdict

The core is sound and should not be redesigned. Most failure classes that recur in the git history
now have a mechanical guard. The gaps are at the edges:

- A phase that fails late can be mistaken for one that finished.
- Scripts ignore flags they do not know, and a handful are dangerous to run by accident.
- The test isolation guard has a hole that has already leaked a fixture into the real library.
- Parts of the written procedure still describe the pipeline as it was before the v2 rewrite.
- Several things that worked on Book 1 by accident will go quietly wrong on Book 2.

## What is strong and stays as it is

These were examined and should be left alone:

- Deliver's write path: backup before any write, plan then write, the `abid:` tag in the same call
  that adds the note (so a retry is idempotent), the marker written per deck only after its content
  lands, the rename guard, the baseline gate, the add ceiling. It never deletes notes.
- Three of the four contracts are pinned by tests with literal expected values: deck names, the
  card id to note GUID mapping, and audio clip names.
- The run claim that stops a CLI stage overwriting dashboard edits, `mergeIntoCardsFile`,
  `writeUnitJson`, and the dashboard's write queue.
- `resume`, the quota breaker, and the snapshot's refusal to be overwritten.
- The audit's tier model (FAIL, ACK, INFO), and a check that throws being counted as a finding.
- `test/docs/promptTemplates.test.js`, which forces every card-writing prompt to carry the shared
  rules or a written exemption.
- The test suite itself: assertions are on behaviour, fakes are injected consistently, nothing
  depends on local deck data, and there is no history of flaky tests.

## Wave 1: clear defects, no owner decision needed

Each line is one branch. None of these changes what the owner sees on a normal day.

### `fix/script-and-schema-guards`

- The cards schema could never accept an array-valued card field. `dirSuspended`, which the
  authoring reference tells people to use, would have been rejected on first use and every
  dashboard write on that unit would have failed. No live card uses it yet.
- `validateCards({})` passed. The top-level fields every existing file carries become required.
- `prune-baks.mjs <unitDir> --apply` pruned all of `output/`, because the argument filter dropped
  the first directory when `--keep` was absent. The same bug was fixed in `extras-order.mjs` in
  82e77b97 and never reached this copy.
- `preflight --only <typo>` printed "preflight clean" having run nothing. Unknown check ids, scopes
  and flags now exit non-zero. The scoped accept command is documented as the normal one.
- The 14 spent migrations refuse to run without `--i-know-this-is-spent`. Two of them, run with no
  arguments, would have rewritten every unit under `output/` or moved decks in the live collection.
  They stay in `scripts/` per the existing DECISIONS entry.
- The scripts that spend, delete or touch Anki refuse a flag they do not know, so
  `build-extras.mjs --dry-run` can no longer run the paid phase for real.
- The model runner waits briefly before retrying a throttled call.

### `fix/test-isolation-holes`

- A test file run directly (`node test/x.test.js`) was not detected as a test, so it wrote to the
  real dedup library. That is the likely source of `.anki-builder/epubs/h1/`.
- AnkiConnect had no refusal under test, unlike the model runner and ElevenLabs.
- The backup directory default was relative to the working directory, so a delivery test that
  forgot to pass one could have pruned real snapshots.

### `fix/phase-completion`

- Phase 1 wrote its corpus file at the reconcile step and its snapshot before the two dedup passes.
  `assemble` treated "both files exist" as "the phase finished". A dedup failure followed by a
  re-run carried on with a corpus that had no gap-filler cards and no dedup, and nothing failed.
- Phase 2 had the same shape: `corpus.json` was written before the dedups.
- `build-extras.mjs` could be re-run on a delivered extras unit and would replace its reviewed
  `corpus.json` before failing.
- Gap-filler cards skipped the repairs every other card gets (category, unique id).
- The coverage adversary accepted a reply with no items as "no gaps".

### `fix/miner-guards-and-lang`

- The exercise miner makes no call when a chapter has no numbered blocks, and recorded that as
  `ok`. Book 2 prints its exercises as heading text, so the miner would have done nothing on every
  chapter. On Book 1 it produced 18% of the extras. The step is now recorded as skipped with a
  reason, and the run says so when the chapter has headings that look like exercises.
- The example-sentence miner matched section titles by exact string. Book 2's titles carry curly
  quotes and furigana-gap spaces, which is the mismatch `sectionTitleKey` exists for.
- Forgetting `--lang` set the language to null in the tracked `book.json`, and `--lang Japanese`
  was accepted although every language table is keyed by ISO code.
- Three standing prompts said noun-modifying clauses are "not taught in this book". That was a
  Book 1 fact; Book 2 teaches them.

### `docs/toolset-review-drift`

- About twenty dead or stale references, including CLAUDE.md's workflow steps that still say to
  update the deleted limitations log, and `ci.yml` comments that describe the retired loop.
- `card-authoring-rules.md` called itself the full statement of the rules and the shared rules file
  a subset. The shared file holds rules the reference lacks (proper names, exact English), and
  sessions writing cards by hand were only sent to the reference.
- v1 procedure still written in the present tense inside SKILL.md and `extras-pass.md`.
- The review-watcher block in SKILL.md, written for v1's two-gate unit.

## Wave 2: before Book 2's first chapter

Scoped down by the critic. Not started on 2026-12-20.

- **Deliver and the dashboard.** Journal only the marker files a delivery wrote, so a file an agent
  edits during a delivery is never pushed under the dashboard's name. Refuse a named clip that is
  missing on disk at plan time, before the backup. Show an advisory preflight line in the deliver
  preview (advisory only: DECISIONS rules out a refusal). Validate the backup file and take a fresh
  backup before `restore-anki-backup.mjs` deletes anything.
- **Audit.** A table test in which every corpus field declares whether it is carried to cards (six
  past incidents, each fixed with its own test). A small-kana OCR check at INFO, with the Lesson 16
  cards as its fixture (it catches 8 of the 10). A check for a `cards.json` or `corpus.json` that
  exists but is untracked. Collapse INFO findings on done units to a count. Report acceptances that
  no longer match a finding.
- **Gate 1 hand-over.** A `finalize-base.mjs` to match `finalize-extras.mjs`, replacing the nine
  separate prose steps in SKILL.md. It reports, it decides nothing.
- **Exercise blocks from heading text**, so the exercise miner can run on Book 2. Needs one field
  in Book 2's `book.json`, which is the owner's to approve.
- **Stale writes.** Put the reading book pass's character steps inside the run claim, and route
  `clean-audio.mjs` and `generate-kanji-tts.mjs` through `mergeIntoCardsFile`.

## Considered and not built

- **Per-step reuse in the base and extras phases.** One late failure since the rewrite, in 744
  commits, fixed at its cause. A re-run costs minutes and loses nothing reviewed. The completion
  fix in wave 1 removes the dangerous half of the problem.
- **A chapter status command.** A 63rd script composing five existing functions, with no recorded
  time lost to the lack of it.
- **A shared strict argument parser across every script.** The unknown-flag refusal on the dozen
  dangerous scripts gets the benefit without touching the other thirty.
- **Making preflight block Deliver.** DECISIONS already rules that preflight is advisory there. The
  dashboard delivers every collection at once, so one unaccepted finding anywhere would block
  delivering a hand trim.
- **Promoting the audio text-hash check to FAIL**, and **running `validate:decks` in the pre-push
  hook.** Both contradict DECISIONS entries.
- **A regression suite for prompt edits.** `shadow-run.mjs` already is one, paid and manual. It
  gets a line in the docs where prompts are edited.
- **Refactoring the reading book pass's delete decision.** Genki reading is fully delivered. Do it
  before the next reading collection.

## Owner decisions

These block nothing in wave 1. The first three should be settled before Book 2's phase 2.

1. **Second volume.** Book 2 assumes Book 1's vocabulary. The phase 2 prompts will be told Lesson 1
   is the book's first lesson with no earlier vocabulary, under a rule to skip any sentence that
   needs an untaught word. Collections are isolated, so Book 2 cannot read Book 1's cards. Either
   its practice sentences may treat Book 1's vocabulary as known (which needs a ruling on how,
   without comparing content), or Book 2 stands alone and its early extras are thinner.
2. **Pattern cards with a tilde.** Two v2 prompts tell agents to keep the `〜` in a target, and
   preflight fails exactly that. All six such cards in chapters 18 to 20 were removed by hand.
   Should the builder stop making them?
3. **Kanji with readings printed above.** Book 2 prints them from Lesson 2 in sentences (its
   vocabulary tables stay kana). The rule for them exists only in the v1 prompt. Kanji as printed,
   or kana only as in Book 1?
4. **Folder numbers.** Book 2's Lesson 1 will land in `chapter-0`, because numbering starts at 0
   and Book 1's `chapter-0` was a preface. Deck names come from the label, so nothing breaks, but
   every script that takes a folder number will mean lesson minus one. Start Book 2 at `chapter-1`?
   This is free now and a migration once a unit exists.
5. **Four leftover folders.** `.anki-builder/epubs/h1/` (the test leak), a stale pilot corpus under
   `.anki-builder/epubs/48bd7abdb6647da2/reading/`, and two September snapshots under the Genki
   reading collection. None is tracked or ignored. Delete them, or commit the snapshots as an
   archive?
