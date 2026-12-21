// The target language of the collection a script is working on.
//
// The build scripts each read `--lang` for themselves, as free text. `--lang japanese` or a typo
// like `--lang js` ran the paid phase with every language rule switched off, because those tables
// are keyed by ISO 639-1 code; and `build-audio` and `shadow-run` fell back to a hardcoded "ja",
// which is right only for as long as every book is Japanese. The collection already declares its
// language, so that is what is used. The flag is optional, and exists for a unit directory that is
// not inside a declared collection (a scratch run).

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { resolveIso639Code } from "../model/iso639.js";

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    // A manifest that will not parse is the schema check's problem. Here it only means there is no
    // declaration to read, and the caller is then asked for the flag.
    return null;
  }
}

/**
 * The language a collection declares, or null: its `book.json`, else its `course.json`, else the
 * `meta` of the unit being worked on (`unitMeta`), which is all a template collection has.
 */
export function declaredLanguage(collectionDir, unitMeta = null) {
  const candidates = [
    readJson(join(collectionDir, "book.json"))?.targetLanguage,
    readJson(join(collectionDir, "course.json"))?.targetLanguage,
    unitMeta?.targetLanguage,
  ];
  for (const value of candidates) {
    const code = resolveIso639Code(value);
    if (code) return code;
  }
  return null;
}

/**
 * Settles `--lang` against the collection, the way `assemble` settles it for a book.
 *
 *  - not given: the declared language, or an error when nothing declares one;
 *  - given: must be a two-letter code, and must agree with the declaration when there is one.
 *
 * Throws with a message fit to print. The caller decides the exit code.
 */
export function settleScriptLanguage(given, { collectionDir, unitMeta = null } = {}) {
  const declared = declaredLanguage(collectionDir, unitMeta);
  if (given === undefined || given === null) {
    if (declared) return declared;
    throw new Error(
      `no language is declared for ${collectionDir}, so --lang <code> is needed (a two-letter ` +
        `ISO 639-1 code, such as "ja").`,
    );
  }
  const code = resolveIso639Code(given);
  if (!code) {
    throw new Error(
      `--lang must be a two-letter ISO 639-1 language code, such as "ja" (got ` +
        `${JSON.stringify(given)}). Leave it out to use the one the collection declares` +
        `${declared ? ` ("${declared}")` : ""}.`,
    );
  }
  if (declared && code !== declared) {
    throw new Error(
      `--lang ${code} does not match ${collectionDir}, which declares "${declared}". A collection ` +
        `has one target language. Leave --lang out to use it.`,
    );
  }
  return code;
}
