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

## What landed on 2026-12-20

Eight branches, each reviewed by the coordinator and merged with `npm run ci` green. Preflight on
the real decks was clean before and after every merge.

### Schema and scripts (`fix/script-and-schema-guards`)

- The cards schema could never accept an array-valued card field. `dirSuspended`, which the
  authoring reference tells people to use, would have been rejected on first use and every
  dashboard write on that unit would have failed. No live card used it yet. A test now fills in
  every declared property and checks the result validates.
- `validateCards({})` passed. The four fields every existing file carries are now required.
- `prune-baks.mjs <unitDir> --apply` pruned all of `output/`, because the argument filter dropped
  the first directory when `--keep` was absent. The same bug was fixed in `extras-order.mjs` in
  82e77b97 and never reached this copy.
- `preflight --only <typo>` printed "preflight clean" having run nothing. Unknown check ids, scopes
  and flags now exit 2. The scoped accept command is documented as the normal one. A piped report
  is no longer cut off before the verdict.
- The 14 spent migrations refuse to run without `--i-know-this-is-spent`. Two of them, run with no
  arguments, would have rewritten every unit under `output/` or moved decks in the live collection.
  They stay in `scripts/` per the existing DECISIONS entry.
- Fourteen scripts that spend, delete or touch Anki refuse a flag they do not know, so
  `build-extras.mjs --dry-run` can no longer run the paid phase for real.
- The model runner waits five seconds before its one retry.

### Test isolation (`fix/test-isolation-holes`, `fix/write-guard-parallel-worktrees`)

- A test file run directly (`node test/x.test.js`) was not detected as a test, so it wrote to the
  real dedup library. That is the likely source of `.anki-builder/epubs/h1/`.
- AnkiConnect had no refusal under test, unlike the model runner and ElevenLabs.
- The backup directory and the dashboard's output root defaulted to real state under test.
- The write guard failed with every test passing when another worktree pushed a branch during the
  run, because all worktrees share one git config. It now leaves the branch sections out.

### Phase completion (`fix/phase-completion`)

- Phase 1 wrote its corpus file at the reconcile step and its snapshot before the two dedup passes.
  `assemble` treated "both files exist" as "the phase finished". A dedup failure followed by a
  re-run carried on with a corpus that had no gap-filler cards and no dedup, and nothing failed.
  The final corpus is now written once, last, after verification, and a phase counts as finished
  only when its run report is closed and verifies. An unfinished phase runs again from the start.
- Phase 2 had the same shape and got the same fix.
- `build-extras.mjs` could be re-run on a delivered extras unit and would replace its reviewed
  `corpus.json` before failing. It now refuses before spending anything.
- Gap-filler cards get the repairs every other card gets (category, unique id).
- The coverage adversary no longer accepts a reply with no items as "no gaps". The counts of
  unfilled gaps and unaccounted dedup groups are printed, not just written to a file.

### Miners and `--lang` (`fix/miner-guards-and-lang`)

- The exercise miner makes no call when a chapter has no numbered blocks, and recorded that as
  `ok`. Book 2 prints its exercises as heading text, so the miner would have done nothing on every
  chapter. On Book 1 it produced 18% of the extras. The step is now recorded as skipped, and the
  run report says so loudly when the chapter has headings that look like exercises.
- A book can now mark its exercises by heading text. Book 2 needs one line in the `hints` of its
  `book.json`, which is the owner's to approve:
  `"numberedBlockMarkers": [{ "headingText": "EXERCISE", "label": "EXERCISE" }]`.
  With it, all 63 exercise headings in Book 2's 24 lesson chapters are found.
- The example-sentence and exercise miners match section names by title key. Book 2's titles carry
  curly quotes and furigana-gap spaces, and a mismatch used to discard the whole reply. A heading
  the chapter repeats (Book 2 prints "VOCABULARY" up to nine times) is listed once.
- Forgetting `--lang` set the language to null in the tracked `book.json`, and `--lang Japanese`
  was accepted although every language table is keyed by ISO code. `assemble` now validates first,
  refuses a mismatch with `book.json`, and uses the book's language when the flag is left out.
- Three standing prompts said noun-modifying clauses are "not taught in this book". That was a
  Book 1 fact; Book 2 teaches them. The prompts now tie the rule to what they are shown.

### Deliver and restore (`fix/deliver-and-restore-safety`)

- A delivery attributed every file that changed while it ran to the dashboard, so a file an agent
  edited during those minutes would have been committed and pushed under the dashboard's name. It
  now claims only the marker files it reports writing. A test fails if a delivery ever writes a
  file under the output root that it does not report.
- A card naming a clip that is missing on disk was delivered anyway and only the CLI said so. It
  is now refused before the sync and the backup, on the preview too. The three older disk-only
  refusals moved to the same early point, so a duplicate id in the third collection no longer
  stops a delivery that has already written the first two.
- The deliver dialog shows one advisory preflight line. It never blocks, which is what the
  DECISIONS entry on preflight requires.
- `restore-anki-backup.mjs` deleted the live deck after checking only that the backup file existed.
  It now reads every package and requires notes in it, refuses a probe profile, and takes a fresh
  backup of the live decks before the first delete. If an import fails it names the deck that is
  gone and the file that holds it.

### Audit (`feat/audit-additions`)

- One table test in which every corpus field declares whether it is carried onto the card. Six
  past incidents were each fixed with a test for one field.
- `reviewed-untracked` (FAIL): a reviewed or done unit whose JSON git does not track.
- `small-kana` (ACK): a kana that lost a small ょ, ゅ or ゃ in a scan, found by comparing the kana
  with its own romaji. It flags the eight Lesson 16 cards and nothing in the 5,819 live cards. It
  replaces the hand regex sweep in SKILL.md. It cannot see a wrong kana whose romaji agrees.
- A unit that declares another collection's source is a FAIL, not a note.
- Each collection's report notes how many accepted findings no longer match anything (17 of 138).

### Documents (`docs/toolset-review-drift`)

- About twenty dead or stale references, including CLAUDE.md's workflow steps that still said to
  update the deleted limitations log, and `ci.yml` comments that described the retired loop.
- `card-authoring-rules.md` called itself the full statement of the rules and the shared rules file
  a subset. The shared file holds rules the reference lacks (proper names, exact English), and
  sessions writing cards by hand were only sent to the reference. Both pointers now name both.
- v1 extras procedure is no longer written in the present tense in SKILL.md and `extras-pass.md`.
- The review-watcher block in SKILL.md gives one command per review point. It was written for
  v1's two-gate unit, and following it would have waited on the wrong gate.
- `shadow-run.mjs` is named as the check to run after editing a role prompt.
- The docs integrity test covers three more skill folders, `npm run` names and markdown links.

## Left open

Found during the work and not fixed. None is urgent; the first four matter for Book 2.

- **The example-sentence miner's prompt is built around Book 1's section names** (Key Sentences,
  Target Dialogue, Speaking Practice). Corrected 2026-12-21: Book 2 does print Target Dialogue and
  Speaking Practice, but as styled text the code does not see as headings, and it has no Key
  Sentences section. Measured in `book-series-and-book-profile-2026-12.md`, which proposes the fix.
- **`--lang` was free text on three scripts.** Fixed 2026-12-21: the build scripts read the language
  from the collection, and a flag that disagrees is refused.
- **A gate 1 hand-over script** to match `finalize-extras.mjs`. Fixed 2026-12-21:
  `scripts/finalize-base.mjs`.
- **The onboarding survey** only counted image names. Fixed 2026-12-21: it counts printed titles
  too, so it can suggest a heading-text marker.
- **An acceptance can hide a new finding.** Fixed 2026-12-21: an acceptance stores the finding's
  message, and a changed message is unreviewed again. That re-opened the seven live cases.
- **Three fields are dropped between corpus and cards without a decision**: `fillInBlank` (144
  items, so the drill badge never shows), `repeatOf` (a reviewer's "this repeat is deliberate" is
  lost if the card is rebuilt from the corpus) and `alternateOf` (nothing reads it).
- **Stale writes.** The reading book pass's character steps run outside the run claim, and
  `clean-audio.mjs` and `generate-kanji-tts.mjs` write back a whole file they read before a long
  wait. An approval made in the dashboard during the run would be reverted.
- **A changed clip under an unchanged filename is not re-uploaded** by Deliver, because the note's
  field did not change.
- **A script spawned by a directly-run test file** is still not detected as a test.
- **Smaller doc points.** SKILL.md Step 7 says the first import is File, Import, while `deliver.md`
  and the reading skill send a first delivery through the tool. SKILL.md does not say when a
  chapter's JSON is committed (the practice since Lesson 24 is a `data/<slug>` branch with a commit
  per stage). `docs/PIPELINE.md` says the coverage adversary is pinned to Opus and the role
  registry has it on Sonnet. Two output strings are slightly off (`cardQuality.js` says "over 60"
  for a test that is 60 or more; `finalizeExtras.js` says `prepare` mines drills, which is false
  for a phase-built unit).

## Considered and not built

- **Per-step reuse in the base and extras phases.** One late failure since the rewrite, in 744
  commits, fixed at its cause. A re-run costs minutes and loses nothing reviewed. The completion
  fix above removes the dangerous half of the problem.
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

All five were answered on 2026-12-21, with the handover's nine decisions
(`handover-2026-12-21.md`): 1, make a book series, and Book 2 follows Book 1; 2, stop making pattern
cards (both prompts fixed); 3, Book 2 uses kanji as the book prints it (the rule is in
`docs/card-rules-shared.md`); 4, Book 2 starts at `chapter-1` (`firstChapterFolder`); 5, move the
four folders to the Trash.

None of these blocked the work above. The first four should be settled before Book 2's first
chapter, and the heading marker for Book 2's exercises (above) is a sixth, smaller one.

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
