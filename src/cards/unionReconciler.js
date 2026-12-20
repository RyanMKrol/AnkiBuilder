// Merging the overlapping phase-1 roles into one candidate corpus.
//
// UNION FOR EXISTENCE, NEVER A VOTE. The table specialist, the chapter reader and the image
// specialist deliberately cover the same chapter by different routes, so an item two of them found
// is ordinary and an item only one found is the entire reason all three exist. Majority voting would
// delete exactly those, and in a recall task the minority report is the thing worth keeping: a
// surplus card costs the reviewer one click, a missing one is invisible and surfaces months later if
// at all.
//
// So nothing here decides an item is wrong. It decides only when two items are THE SAME item, and
// what the merged version should say.
//
// AGREEMENT IS RECORDED, NOT ACTED ON. Each merged item carries the roles that produced it, which is
// what lets the review gate sort a reviewer's attention (unanimous items are near-certain; a
// singleton is where a minute is worth most) and what lets the learning pass attribute a correction
// back to a role. It is evidence for a human, never a threshold in code.

import { normalizeDisplayText } from "../model/scriptSpacing.js";
import { projectCorpusItem } from "../model/index.js";
import { CATEGORIES } from "../model/categories.js";
import { targetKey, englishKey } from "./itemSetDiff.js";
import { splitAlternates } from "./vocabCoverage.js";

/**
 * The key two candidates are considered THE SAME ITEM on: the target and the gloss together.
 *
 * Target alone is not enough, and that is the whole subtlety here. Two roles both finding `はし` may
 * have found one word glossed twice, or two senses that share a spelling: bridge and chopsticks.
 * v1 learned this the expensive way and its duplicate check says so in as many words, that roughly a
 * third of the groups it reports are cards that should stay. Merging on target alone silently
 * deletes one of the two senses, and a deleted sense is invisible.
 *
 * So same target with a different gloss stays two items, and is REPORTED as a sense collision for
 * the reviewer rather than resolved by a rule that cannot know. A candidate carrying only a target,
 * or only a gloss, still matches one that carries both, because a role that found less is agreeing
 * rather than disagreeing.
 */
export function candidateKey(item, languageCode) {
  const target = targetKey(item, languageCode);
  const english = englishKey(item);
  if (!target && !english) return null;
  return `${target}|${english}`;
}

/** The target half alone, for spotting two senses that share a spelling. */
function targetOnly(item, languageCode) {
  return targetKey(item, languageCode) || null;
}

function richer(a, b) {
  const score = (item) =>
    ["english", "note", "hint", "scene", "category", "ttsText"].reduce(
      (n, field) => n + (typeof item?.[field] === "string" && item[field].trim() ? 1 : 0),
      0,
    );
  return score(b) > score(a) ? b : a;
}

/**
 * Splits a candidate whose target holds two readings into one candidate per reading.
 *
 * WHY THIS IS CODE AND NOT A PROMPT. The first live shadow run produced four targets that were raw
 * table cells: `ゼロ／れい`, `よん／し`, `なな／しち`, `きゅう／く`. A target holding two readings is
 * not a word and would ship as an unstudiable card. Worse, the same run showed the alternative
 * failure at the same time: the other roles recorded `れい` as a NOTE on `ゼロ` rather than as an
 * entry, so no card taught it either. Both are the same v1 miss, arriving by two different routes,
 * from roles whose prompts warn about it explicitly.
 *
 * Splitting a cell on a separator is not a judgement, so instructing a model to do it reliably is
 * the wrong tool. It is a set operation, and set operations belong here where they can be asserted
 * for free. Doing it BEFORE the merge is what makes the halves join up: one role's `ゼロ／れい`
 * becomes `ゼロ` and `れい`, and the `ゼロ` then merges with the `ゼロ` another role found alone.
 *
 * Each half carries a note naming its sibling, because two cards reading "Zero" with nothing else to
 * separate them is exactly the collision the deck's own cue rules exist for.
 */
export function expandAlternates(items) {
  const out = [];
  for (const item of items ?? []) {
    const readings = typeof item.target === "string" ? splitAlternates(item.target) : [item.target];
    if (readings.length < 2) {
      out.push(item);
      continue;
    }
    readings.forEach((reading, index) => {
      const others = readings.filter((r) => r !== reading);
      out.push({
        ...item,
        id: index === 0 ? item.id : `${item.id ?? "item"}-alt${index + 1}`,
        target: reading,
        note: [item.note, `Also read ${others.join(", ")}.`].filter(Boolean).join(" "),
        alternateOf: readings[0],
      });
    });
  }
  return out;
}

/**
 * Merges candidate lists into one, and returns `{ items, provenance, singletons, agreement }`,
 * plus `droppedFields` and `recategorized`, the two repairs it makes so a stray agent answer cannot
 * fail the corpus write.
 *
 * `items` keeps every distinct candidate. `provenance` maps the merged item's id to the role ids
 * that produced it, which is exactly the shape `writeSnapshot` stores. `singletons` are the ids only
 * one role found: not a problem, but the list a reviewer should read first.
 *
 * When two roles disagree about the same item's fields, the richer record wins and the other's roles
 * are still recorded. That is deliberate: dropping a gloss because two roles worded it differently
 * would lose information to a tie-break, and the reviewer can see both roles were involved.
 */
export function reconcile(candidateLists, { languageCode } = {}) {
  const merged = new Map();
  const unmatchable = [];

  for (const list of candidateLists) {
    // Split before merging, so one role's `ゼロ／れい` joins another role's bare `ゼロ`.
    for (const item of expandAlternates(list)) {
      const key = candidateKey(item, languageCode);
      if (!key) {
        unmatchable.push({ item, roles: new Set([item.producedBy].filter(Boolean)) });
        continue;
      }
      // A role that found only the target, or only the gloss, is agreeing with a role that found
      // both rather than describing something else, so it folds into the fuller entry.
      const existing = merged.get(key) ?? findPartialMatch(merged, item, languageCode);
      if (!existing) {
        merged.set(key, { key, item, roles: new Set([item.producedBy].filter(Boolean)) });
        continue;
      }
      existing.item = richer(existing.item, item);
      if (item.producedBy) existing.roles.add(item.producedBy);
    }
  }

  const entries = [...merged.values(), ...unmatchable];
  const items = [];
  const provenance = {};
  const singletons = [];
  const seenIds = new Set();
  const droppedFields = new Set();
  const recategorized = [];

  for (const { item, roles } of entries) {
    const fixed = normalizeForCorpus(item, seenIds);
    const producers = [...roles].sort();
    for (const field of fixed.dropped) droppedFields.add(field);
    if (fixed.recategorized) recategorized.push(fixed.recategorized);
    items.push(fixed.item);
    provenance[fixed.item.id] = producers;
    if (producers.length <= 1) singletons.push(fixed.item.id);
  }

  return {
    items,
    provenance,
    singletons,
    // Reported, not swallowed: a field here means an agent is volunteering something the corpus has
    // no home for, which is a prompt to fix or a schema to grow rather than noise to hide.
    droppedFields: [...droppedFields].sort(),
    // Items whose category was not on the list and became "Other", with what the agent wrote.
    recategorized,
    senseCollisions: findSenseCollisions(items, languageCode),
    agreement: {
      total: items.length,
      byRoleCount: countBy(Object.values(provenance).map((roles) => roles.length)),
    },
  };
}

/**
 * The repairs every item gets on its way into a corpus, so a stray agent answer cannot fail the
 * corpus write after every paid step has run. Returns `{ item, dropped, recategorized }`.
 *
 * `takenIds` is the set of ids already in the corpus the item is joining. The item's id is made
 * unique against it and added to it, so the caller passes one set for the whole batch.
 *
 * EXPORTED BECAUSE `reconcile` IS NOT THE ONLY WAY IN. Phase 1's gap filler adds its cards after the
 * merge, and it used to push them straight onto the corpus. One off-list category from it survived
 * seven agent calls and died at `validateCorpus` in `assemble`; an id that collided with an existing
 * card was not caught anywhere. A repair that only one of two entrances applies is the same failure
 * as a rule written in one prompt and needed by four, so both entrances call this.
 */
export function normalizeForCorpus(item, takenIds) {
  const id = uniqueId(item.id, takenIds);
  takenIds.add(id);
  // `producedBy` was a per-role stamp; the merged item carries the full list in `provenance`
  // instead, so a card found twice does not read as having come from whichever role happened to be
  // merged into. Removed by name rather than left to the projection below, because its removal is
  // the design and reporting it as a surprise on every single run would bury the real ones.
  const rest = { ...item };
  delete rest.producedBy;
  // Then drop the provenance an agent volunteered (`fromTable`, `foundIn`), which belongs in the
  // candidate artifacts and would otherwise fail the corpus schema at the write, after every paid
  // step of the phase had already run.
  // Same reasoning for a category off the list. Every role's prompt carries the list, and on
  // Lesson 20's extras the inventive author wrote "Daily Life" anyway; the phase finished and
  // `prepare` then died on the schema. A category only groups cards for a reviewer, so a wrong
  // one is worth a line in the report, not the whole build.
  let recategorized = null;
  if (rest.category !== undefined && !CATEGORIES.includes(rest.category)) {
    recategorized = { id: item.id, category: rest.category };
    rest.category = "Other";
  }
  const { item: projected, dropped } = projectCorpusItem(rest);
  return { item: { ...projected, id }, dropped, recategorized };
}

/**
 * A candidate carrying only half the key joins the entry that carries both.
 *
 * Without this, the image specialist finding `れい` with no gloss and the table specialist finding
 * `れい` glossed "Zero" would ship as two cards for one word.
 */
function findPartialMatch(merged, item, languageCode) {
  const target = targetKey(item, languageCode);
  const english = englishKey(item);
  if (target && english) return null;
  for (const entry of merged.values()) {
    const [entryTarget, entryEnglish] = entry.key.split("|");
    if (target && entryTarget === target) return entry;
    if (english && entryEnglish === `english:${english.slice("english:".length)}`) {
      if (!target && entryEnglish === english) return entry;
    }
  }
  return null;
}

/**
 * Items sharing a target but glossed differently: kept, and named for the reviewer.
 *
 * Not an error. It is the state where a rule cannot tell one word glossed twice from two senses that
 * share a spelling, so the answer is to keep both and say so. `preflight`'s collisions check will
 * separately insist each one carries a cue before it ships.
 */
export function findSenseCollisions(items, languageCode) {
  const byTarget = new Map();
  for (const item of items) {
    const key = targetOnly(item, languageCode);
    if (!key) continue;
    byTarget.set(key, [...(byTarget.get(key) ?? []), item.id]);
  }
  return [...byTarget.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ target: key.slice("target:".length), ids }));
}

/**
 * Keeps an id unique within the merged set.
 *
 * Roles author their own ids and two of them naming the same word the same way is likely rather than
 * unlucky. A collision matters here because a card id becomes an Anki note GUID: a duplicate makes
 * the package build refuse outright, and it used to do so only at Mark done, after both reviews had
 * been signed off.
 */
function uniqueId(candidate, taken) {
  const base = typeof candidate === "string" && candidate.trim() ? candidate.trim() : "item";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const next = `${base}-${n}`;
    if (!taken.has(next)) return next;
  }
}

function countBy(values) {
  return values.reduce((acc, n) => ({ ...acc, [n]: (acc[n] ?? 0) + 1 }), {});
}

/** Normalizes for display the same way the matcher does, for a caller reporting on a merge. */
export function displayKey(text, languageCode) {
  return normalizeDisplayText(String(text ?? "").trim(), languageCode);
}

/**
 * The reconcile step's `reason` line: what it repaired, or null when it repaired nothing. Shared by
 * both phases so the wording cannot drift between them.
 */
export function reconcileReason({ droppedFields = [], recategorized = [] }) {
  const parts = [];
  if (droppedFields.length)
    parts.push(
      `dropped ${droppedFields.length} volunteered field(s) not in the corpus schema: ${droppedFields.join(", ")}`,
    );
  if (recategorized.length)
    parts.push(
      `moved ${recategorized.length} item(s) with a category not on the list to Other: ` +
        recategorized.map((r) => `${r.id} ("${r.category}")`).join(", "),
    );
  return parts.length ? parts.join("; ") : null;
}
