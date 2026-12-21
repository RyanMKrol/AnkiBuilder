// A series: books a learner studies one after the other, declared on the later book.
//
// Collections are isolated (CLAUDE.md, golden rule 7), and this is the one declared exception,
// asked for by the owner on 2026-12-21. Without it a second volume is built as if its learner were a
// beginner: measured on Busy People Book 2 Lesson 1, 54 of the 55 sentences the book prints use a
// word "never taught", and 46 of those are taught by Book 1. The authoring passes would drop them.
//
// It is declared by hand in the LATER book's collection manifest, output/epubs/<slug>/book.json:
//
//   "series": { "follows": "japanese-for-busy-people-book-1-kana" }
//
// and it says one thing: whoever studies this deck has finished that one. So what crosses over is
// what the learner already KNOWS, in one direction only: the words the passes may use, the prior art
// a new card is compared with, and the forms a new verb is owed. Nothing else does. The two keep
// their own folders, decks, guids, delivery, dedup library, duplicate and collision checks, and an
// earlier volume never reads a later one.
//
// `follows` chains: a third volume follows the second, which follows the first.

import { existsSync, readFileSync } from "fs";
import { basename, dirname, join } from "path";
import { collectionDeckKind, DEFAULT_DECK_KIND } from "../model/deckKind.js";

function readManifest(collectionDir) {
  const path = join(collectionDir, "book.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8"));
}

/** How an earlier volume is named to a person or a model. */
const volumeTitle = (marker, slug) => marker?.title?.trim() || slug;

/**
 * The volumes a collection's learner has already finished, oldest first:
 * `[{ dir, slug, title, epubHash }]`. Empty for a book that declares no series, which is every book
 * until someone says otherwise.
 *
 * A declaration that cannot be followed THROWS. Ignoring it would build the book as a beginner's
 * deck, which is the failure a series exists to prevent, and nothing in the output would show it.
 */
export function earlierVolumes(collectionDir) {
  const volumes = [];
  const seen = new Set([basename(collectionDir)]);
  let dir = collectionDir;
  let marker = readManifest(dir);
  while (marker?.series !== undefined) {
    const here = basename(dir);
    const follows = marker.series?.follows;
    const refuse = (why) => {
      throw new Error(`${here}/book.json declares a series that cannot be used: ${why}`);
    };
    if (typeof follows !== "string" || !follows.trim() || follows !== basename(follows)) {
      refuse(`"series.follows" must be the folder name of the book before it`);
    }
    if (seen.has(follows)) refuse(`it follows "${follows}", which leads back to itself`);
    seen.add(follows);
    const earlierDir = join(dirname(dir), follows);
    const earlier = readManifest(earlierDir);
    if (!earlier) refuse(`there is no book "${follows}" beside it`);
    if (earlier.targetLanguage !== marker.targetLanguage) {
      refuse(
        `"${follows}" teaches ${JSON.stringify(earlier.targetLanguage)} and this book teaches ` +
          `${JSON.stringify(marker.targetLanguage)}`,
      );
    }
    for (const each of [dir, earlierDir]) {
      const kind = collectionDeckKind(each);
      if (kind !== DEFAULT_DECK_KIND) {
        refuse(
          `only ${DEFAULT_DECK_KIND} decks can be in a series, and ${basename(each)} is ${kind}`,
        );
      }
    }
    volumes.unshift({
      dir: earlierDir,
      slug: follows,
      title: volumeTitle(earlier, follows),
      epubHash: earlier.epubHash ?? null,
    });
    dir = earlierDir;
    marker = earlier;
  }
  return volumes;
}
