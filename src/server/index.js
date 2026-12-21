import http from "node:http";
import { Buffer } from "buffer";
import { realpathSync } from "fs";
import { dirname, resolve, sep } from "path";
import { createAnkiConnect } from "../anki/ankiConnect.js";
import { underTestRunner } from "../util/testEnv.js";
import { deliverToAnki, deliveryWrittenPaths, resolveDecks } from "../anki/deliver.js";
import { advisoryPreflight, preflightFailure } from "../anki/deliverPreflight.js";
import { queueIntoDecks, queueStatus, withSafetyNet } from "../anki/queueNewCards.js";
import { ADAPTERS } from "./adapters/index.js";
import { unitBuildState } from "./adapters/stage.js";
import { chapterUnits, chapterAudioReadiness } from "../review/chapterGate.js";
import { clearClaim, describeClaim } from "../cli/runClaim.js";
import { collectionNewPerLesson } from "../cli/outputPaths.js";
import {
  getLanguageFont as defaultGetLanguageFont,
  readFontBytes as defaultReadFontBytes,
} from "../deck/fontLibrary.js";
import {
  applyCardAudio,
  selectCardAudio,
  trimCardAudio,
  revertCardAudio,
  recleanCardAudio,
  acceptCardAudioText,
} from "./adapters/applyCardAudio.js";
import {
  setCardExcluded,
  editCard,
  setLessonDone,
  markCardsReviewed,
  approveAddition,
  markAdditionDone,
  unmarkCardsReviewed,
} from "./adapters/applyCards.js";
import {
  saveChapterCorpus as defaultSaveChapterCorpus,
  removeChapterCorpus as defaultRemoveChapterCorpus,
} from "../corpus/epubLibrary.js";
import { generateCardVariants } from "../audio/generateVariants.js";
import { generateCardKanjiVariants } from "../audio/generateKanjiVariants.js";
import { isGeneratedTakeFilename } from "../audio/index.js";
import { usesEndMarker } from "../audio/ttsMarker.js";
import { runKanjiOrthographyClaude as defaultRunClaude } from "../translate/runClaude.js";
import { fetchElevenLabsTts } from "../audio/elevenLabsTts.js";
import { trimToRange as defaultTrimToRange } from "../audio/trimToRange.js";
import { isCleanupName } from "../audio/cleanupFilter.js";
import { getDefaultVoice as defaultGetDefaultVoice } from "../audio/voiceLibrary.js";
import { resolveIso639Code as defaultResolveIso639Code } from "../model/iso639.js";
import { httpError } from "../util/httpError.js";
import { sendHtml, sendJson, notFound, forbidden } from "./respond.js";
import { createPageRenderers } from "./pages.js";
import { createMediaRoutes } from "./mediaRoutes.js";
import { rebuildGroupQuiet } from "./rebuildSignal.js";
import { describeRefusal, deliveryCommitMessage } from "./dashboardGit.js";

// Local deck-dashboard server. Lists every built deck (via the format adapters) and renders per-deck
// collapsible lesson views in the same editorial style as the deck-view artifact — but serving audio
// over HTTP (`/media/...`) instead of base64, so an entire deck browses on one page with no size cap.
// Node builtins only; server-side rendered; dependency-injected for testing.

// True when a request's Host header names this machine (localhost / loopback IP, any port).
// Used to refuse writes from DNS-rebinding pages, whose Host is the attacker's hostname.
function isLocalHostHeader(host) {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.replace(/:\d+$/, "");
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
}

// True when a write may have come from another web page (cross-site request forgery). The Host check
// above does not cover this: a page on any site can POST straight to http://127.0.0.1:<port> (a form,
// or fetch with mode "no-cors" and a text/plain body, which sends no CORS preflight), and that request
// carries OUR Host header. What it cannot fake is Origin, which every browser sends on a cross-origin
// POST, so a write whose Origin is not this server itself is refused. A request with no Origin at all
// (curl, a script, the tests) is not from a browser page and stays allowed. Sec-Fetch-Site backs this
// up for a browser that sends it.
export function isCrossSiteWrite(headers) {
  const site = headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = headers.origin;
  if (!origin) return false;
  if (origin === "null") return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return true;
  }
  return parsed.host !== headers.host || !isLocalHostHeader(parsed.host);
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// Reads a request body into a Buffer, capping memory at `cap`. On overflow it STOPS buffering but
// keeps draining the stream to its end (rather than destroying the socket, which resets the client
// mid-upload), then rejects 413 — so the client reliably receives the error response.
function readBodyCapped(req, cap) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > cap) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () =>
      over ? reject(httpError(413, "upload too large")) : resolvePromise(Buffer.concat(chunks)),
    );
    req.on("error", reject);
  });
}

// Golden rule 6, in the code. The dashboard writes to the root it serves (Mark reviewed, card edits,
// audio), and the default root is the real output/. So under a test context a server built with no
// outputRoot is refused, the same way a delivery with no backupRoot is (src/anki/deliver.js).
function defaultOutputRoot() {
  if (underTestRunner()) {
    throw new Error(
      "createDeckServer was given no outputRoot under the test runner, and the default is the " +
        "real output/ folder, which the dashboard writes to. Pass outputRoot (a tmpdir).",
    );
  }
  return "output";
}

export function createDeckServer({
  outputRoot = defaultOutputRoot(),
  adapters = ADAPTERS,
  editable = true,
  getLanguageFont = defaultGetLanguageFont,
  readFontBytes = defaultReadFontBytes,
  getDefaultVoice = defaultGetDefaultVoice,
  resolveIso639Code = defaultResolveIso639Code,
  fetchTts = fetchElevenLabsTts,
  voice = null,
  getApiKey = () => process.env.ELEVENLABS_API_KEY,
  saveChapterCorpus = defaultSaveChapterCorpus,
  removeChapterCorpus = defaultRemoveChapterCorpus,
  runClaude = defaultRunClaude,
  // The automatic trailing-silence trim, applied to every clip this server stores (uploads and
  // generated variants alike). Injected like every other collaborator because the real one SHELLS OUT
  // to ffmpeg — a test that used it would be slow and would pass or fail on whether the machine
  // happens to have ffmpeg installed. Undefined means "use the real trimmer".
  trim = undefined,
  // The reviewer's explicit [start, end] cut. Also ffmpeg, so also injectable — and unlike `trim` it
  // deliberately THROWS on failure, because a hand-placed edit that silently did nothing would tell
  // the reviewer their cut landed when the card still holds the untrimmed clip.
  trimToRange = defaultTrimToRange,
  // The dashboard's git (./dashboardGit.js), or null. When set, every write is attributed to the
  // dashboard, and Deliver commits and pushes what it shipped, refusing if anything else is dirty.
  // Null (the default, and every test that does not pass one) delivers without committing.
  git = null,
  // The deliverer and its AnkiConnect client, injectable so a test can drive the Deliver route
  // without an Anki.
  deliver = deliverToAnki,
  createClient = createAnkiConnect,
  // The advisory preflight shown with a delivery (src/anki/deliverPreflight.js). It only ever
  // describes: whatever it returns or throws, the delivery goes ahead.
  preflight = advisoryPreflight,
  // Where the "+N new" button's backups and log go (src/anki/queueNewCards.js). A test passes a
  // tmpdir: the real one holds the owner's snapshots. With neither this nor the variable set it
  // stays undefined, so withSafetyNet applies its own default, which is anki-backups/ in a real
  // run and a refusal under a test context.
  backupRoot = process.env.ANKI_BUILDER_BACKUP_ROOT
    ? resolve(process.env.ANKI_BUILDER_BACKUP_ROOT)
    : undefined,
} = {}) {
  const adapterFor = (type) => adapters.find((a) => a.type === type) || null;
  let delivering = false;
  // One "+N new" at a time, and never during a delivery: both write to the live collection and both
  // sync, and two syncs racing is how a change gets lost.
  let queueing = false;
  // Dashboard writes, one at a time (see the POST handler). A failed write must not stall the ones
  // queued behind it, so the chain carries on past a rejection.
  let writeTail = Promise.resolve();
  const writeQueue = (fn) => {
    const run = writeTail.then(fn);
    writeTail = run.catch(() => {});
    return run;
  };

  // Resolve a path (deck file / run dir) and return its realpath only if it stays inside outputRoot
  // (blocks traversal and symlink escapes); null otherwise or if it doesn't exist.
  function realWithinRoot(candidate) {
    try {
      const rootReal = realpathSync(resolve(outputRoot));
      const real = realpathSync(candidate);
      return real === rootReal || real.startsWith(rootReal + sep) ? real : null;
    } catch {
      return null;
    }
  }

  // The /media URLs for a write's resulting takes. Replace and Generate install a NEW recording, so a
  // row has to be told about BOTH clips — the editor reads the original straight off the row, and
  // without this it would go on offering the previous take to cut from.
  const takeUrls = (type, id, unit, takes) => ({
    mediaUrl: takes.audio ? mediaUrl(type, id, unit, takes.audio) : null,
    originalUrl: takes.audioOriginal ? mediaUrl(type, id, unit, takes.audioOriginal) : null,
  });

  const mediaUrl = (type, id, unit, file) =>
    `/media/${encodeURIComponent(type)}/${encodeURIComponent(id)}/${encodeURIComponent(String(unit))}/${encodeURIComponent(file)}`;

  // The page renderers and media routes moved to pages.js / mediaRoutes.js; each
  // factory receives the same injected values the functions used to close over.
  const {
    renderDashboard,
    renderReviewPage,
    renderDeckPage,
    renderFacesPage,
    renderAdditionsPage,
  } = createPageRenderers({
    outputRoot,
    adapters,
    adapterFor,
    editable,
    resolveIso639Code,
    mediaUrl,
  });
  const { serveFont, serveMedia } = createMediaRoutes({
    outputRoot,
    adapterFor,
    getLanguageFont,
    readFontBytes,
  });

  // The run dir owning a card's edits, realpath-verified inside outputRoot. null => 404.
  /**
   * The COLLECTION directory, guarded the same way a unit dir is.
   *
   * Derived from the adapter's own `unitDir` rather than rebuilt from the output root, so the three
   * collection shapes stay the adapters' business and this does not become a fourth place that knows
   * where books live.
   */
  function safeCollectionDir(type, id) {
    const adapter = adapterFor(type);
    const probe = adapter && adapter.unitDir ? adapter.unitDir(outputRoot, id, 0) : null;
    return probe ? realWithinRoot(dirname(probe)) : null;
  }

  function safeUnitDir(type, id, unit) {
    const adapter = adapterFor(type);
    const dir = adapter && adapter.unitDir ? adapter.unitDir(outputRoot, id, unit) : null;
    return dir ? realWithinRoot(dir) : null;
  }

  /**
   * Refuses a write to a lesson a CLI stage is currently building. The rendered page already
   * hides the controls, but a browser tab left open from before the build started will still
   * POST — and this is the half that actually prevents the lost update.
   */
  function assertNotBuilding(runDir) {
    const { building, claim } = unitBuildState(runDir);
    if (building) {
      throw httpError(
        409,
        `lesson is being built (${describeClaim(claim)}) — try again when it finishes`,
      );
    }
  }

  async function handleUpload(req, res, type, id, unit, cardId, ext) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const bytes = await readBodyCapped(req, MAX_UPLOAD_BYTES);
    const takes = await applyCardAudio(runDir, cardId, bytes, ext, { trim });
    sendJson(res, { ...takes, ...takeUrls(type, id, unit, takes) });
  }

  async function handleGenerate(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const adapter = adapterFor(type);
    const languageCode = resolveIso639Code(adapter.deckLanguage?.(outputRoot, id));
    const voiceId = voice || getDefaultVoice(languageCode);
    if (!voiceId)
      throw httpError(400, "no default voice for this language — start the server with --voice");
    const apiKey = getApiKey();
    if (!apiKey)
      throw httpError(
        503,
        "ELEVENLABS_API_KEY is not set — start the server with the key available",
      );
    // Optional body: {"labels": ["kanji+comma"]} re-rolls just those takes (one credit each)
    // instead of the whole set. An empty body keeps the original generate-everything behavior.
    let labels = null;
    const body = await readBodyCapped(req, 64 * 1024);
    if (body.length > 0) {
      try {
        ({ labels = null } = JSON.parse(body.toString("utf-8")));
      } catch {
        throw httpError(400, "invalid JSON body");
      }
    }
    const variants = await generateCardVariants(runDir, cardId, {
      voiceId,
      apiKey,
      languageCode,
      fetchTts,
      trim,
      labels,
    });
    sendJson(res, {
      variants: variants.map((v) => ({
        label: v.label,
        audio: v.audio,
        original: v.original,
        marked: v.marked,
        mediaUrl: mediaUrl(type, id, unit, v.audio),
      })),
    });
  }

  async function handleGenerateKanji(res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const adapter = adapterFor(type);
    const languageCode = resolveIso639Code(adapter.deckLanguage?.(outputRoot, id));
    const voiceId = voice || getDefaultVoice(languageCode);
    if (!voiceId)
      throw httpError(400, "no default voice for this language — start the server with --voice");
    const apiKey = getApiKey();
    if (!apiKey)
      throw httpError(
        503,
        "ELEVENLABS_API_KEY is not set — start the server with the key available",
      );
    const variants = await generateCardKanjiVariants(runDir, cardId, {
      voiceId,
      apiKey,
      languageCode,
      fetchTts,
      runClaude,
      trim,
    });
    sendJson(res, {
      variants: variants.map((v) => ({
        label: v.label,
        audio: v.audio,
        original: v.original,
        marked: v.marked,
        kanji: v.kanji,
        mediaUrl: mediaUrl(type, id, unit, v.audio),
      })),
    });
  }

  function handleCardsReviewed(res, type, id, unit) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    sendJson(res, markCardsReviewed(runDir, { saveChapterCorpus }));
  }

  // Sign off one retrofitted card. Same four-line prologue as every other write handler, so it
  // inherits the --read-only refusal, the localhost-only check, the build claim guard and the
  // httpError funnel without restating any of them.
  function handleApproveAddition(res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    sendJson(res, approveAddition(runDir, cardId));
  }

  function handleAdditionDone(res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    sendJson(res, markAdditionDone(runDir, cardId));
  }

  function handleCardsUnreviewed(res, type, id, unit) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    sendJson(res, unmarkCardsReviewed(runDir, { removeChapterCorpus }));
  }

  /**
   * Signs off a whole chapter's audio: its base unit and its `-extras` sibling together.
   *
   * It refuses BEFORE writing anything if the chapter is not ready, and it reuses
   * `chapterAudioReadiness` rather than re-deriving the rule, so the dashboard and the CLI cannot
   * disagree about when a chapter may proceed. `meta.done` is still set per unit, because that is
   * what the package build and the deliverer select on; only the sign-off is shared.
   */
  async function handleChapterDone(res, type, id, chapterNumber) {
    const collectionDir = safeCollectionDir(type, id);
    if (!collectionDir) return notFound(res);

    const units = chapterUnits(collectionDir, chapterNumber);
    const readiness = chapterAudioReadiness(units);
    if (!readiness.ok) {
      return sendJson(res, { ok: false, error: readiness.reason }, 409);
    }
    for (const unit of units) assertNotBuilding(unit.dir);

    const results = units.map((unit) => ({ unit: unit.name, ...setLessonDone(unit.dir, true) }));
    const { rebuildError } = await rebuildGroup(type, id);
    sendJson(res, { ok: true, units: results, rebuildError });
  }

  async function handleLessonDone(res, type, id, unit) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const result = setLessonDone(runDir, true);
    // The done-set just changed — refresh the group package so it always matches. A REAL rebuild
    // failure rides back on the response: reporting success while the shipping .apkg stayed stale
    // is exactly the divergence the auto-rebuild exists to prevent.
    const { rebuildError } = await rebuildGroup(type, id);
    sendJson(res, { ...result, rebuildError });
  }

  async function handleReviewExclude(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const body = await readBodyCapped(req, 64 * 1024);
    let excluded;
    try {
      excluded = !!JSON.parse(body.toString("utf-8")).excluded;
    } catch {
      throw httpError(400, "invalid JSON body");
    }
    sendJson(res, setCardExcluded(runDir, cardId, excluded));
  }

  async function handleReviewEdit(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const body = await readBodyCapped(req, 64 * 1024);
    let fields;
    try {
      fields = JSON.parse(body.toString("utf-8"));
    } catch {
      throw httpError(400, "invalid JSON body");
    }
    sendJson(res, editCard(runDir, cardId, fields));
  }

  async function handleSelect(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const body = await readBodyCapped(req, 64 * 1024);
    let filename, original;
    try {
      ({ audio: filename, original = null } = JSON.parse(body.toString("utf-8")));
    } catch {
      throw httpError(400, "invalid JSON body");
    }
    // `audioMarked` drives later marker strips (a re-clean, a re-trim), so it's derived from the
    // take's PROVENANCE — a generated filename in a marker-using language — never trusted from the
    // client, where a stale or hand-crafted value would poison every later re-derive.
    const adapter = adapterFor(type);
    const languageCode = resolveIso639Code(adapter?.deckLanguage?.(outputRoot, id));
    const marked = usesEndMarker(languageCode) && isGeneratedTakeFilename(original ?? filename);
    const takes = selectCardAudio(runDir, cardId, filename, original, { marked });
    sendJson(res, { ...takes, ...takeUrls(type, id, unit, takes) });
  }

  async function handleTrim(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const body = await readBodyCapped(req, 64 * 1024);
    let start, end;
    try {
      ({ start, end } = JSON.parse(body.toString("utf-8")));
    } catch {
      throw httpError(400, "invalid JSON body");
    }
    const { audio } = trimCardAudio(runDir, cardId, Number(start), Number(end), { trimToRange });
    sendJson(res, { audio, mediaUrl: mediaUrl(type, id, unit, audio) });
  }

  // "Keep this clip for the current text." The one exit from a stale-text badge that does not
  // destroy a reviewer's hand trim or hand pick — see src/audio/textHash.js. It changes no audio.
  function handleAcceptText(res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    sendJson(res, acceptCardAudioText(runDir, cardId));
  }

  function handleTrimRevert(res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const { audio } = revertCardAudio(runDir, cardId);
    sendJson(res, { audio, mediaUrl: audio ? mediaUrl(type, id, unit, audio) : null });
  }

  // Re-derive a card's takes under a different noise-cleanup chain. Always from the untouched
  // original, so switching chains never stacks one filter on another.
  async function handleClean(req, res, type, id, unit, cardId) {
    const runDir = safeUnitDir(type, id, unit);
    if (!runDir) return notFound(res);
    assertNotBuilding(runDir);
    const body = await readBodyCapped(req, 64 * 1024);
    let filter;
    try {
      ({ filter } = JSON.parse(body.toString("utf-8")));
    } catch {
      throw httpError(400, "invalid JSON body");
    }
    // Chains are selected BY NAME and looked up in a fixed table — a request can never supply a raw
    // ffmpeg filter string, which would otherwise reach a command line.
    if (!isCleanupName(filter) && String(filter).toLowerCase() !== "off") {
      throw httpError(400, `unknown cleanup filter: ${JSON.stringify(filter)}`);
    }
    const { audio, audioTrim } = await recleanCardAudio(runDir, cardId, filter, {
      trim,
      trimToRange,
    });
    sendJson(res, { audio, audioTrim, filter, mediaUrl: mediaUrl(type, id, unit, audio) });
  }

  // Rebuild the single group package (the book/course merge of done lessons, or a template's own deck)
  // — the only .apkg per group. Never writes a per-lesson file. Shared by the manual "Rebuild deck"
  // button and by the Mark-done rebuild below.
  async function handleRebuild(res, type, id) {
    const adapter = adapterFor(type);
    if (!adapter || !adapter.rebuild) return notFound(res);
    if (!adapter.listDecks(outputRoot).some((d) => d.id === id)) return notFound(res);
    let result;
    try {
      result = await adapter.rebuild(outputRoot, id);
    } catch (e) {
      // No finished (done) lessons yet, or the book dir has no unit folders at all.
      throw httpError(409, e.message);
    }
    sendJson(res, { noteCount: result.noteCount, apkgPath: adapter.deckFile(outputRoot, id) });
  }

  // Deliver every managed deck's on-disk state to the live Anki collection via AnkiConnect. `?dry=1`
  // previews the plan (read-only, no backup, no writes); otherwise it backs up, syncs the note type,
  // and pushes note fields in place (scheduling preserved). Returns the structured report as JSON.
  //
  // With `git` set, both the preview and the real run first check the checkout (./dashboardGit.js):
  // anything dirty the dashboard did not write refuses the delivery before Anki is touched. After a
  // real delivery the files the dashboard wrote are committed and pushed, and `report.git` says how
  // that went. A delivery that succeeded is never reported as failed because the push did not. A
  // tracked file something else changed while the delivery ran is not committed: Anki has the
  // delivery, `report.git` names the file, and the next click refuses until it is dealt with.
  //
  // `report.preflight` is the audit's blocking findings over this output root, as one line for
  // the preview and the result. It is advisory: it runs once per request, after the deliverer has
  // answered, and nothing it finds or fails at can refuse or undo a delivery.
  async function handleDeliver(req, res) {
    const dry = new URL(req.url, "http://localhost").searchParams.get("dry") === "1";
    if (git) {
      const gate = await git.assess();
      if (!gate.ok) throw httpError(409, describeRefusal(gate));
    }
    let report;
    const before = git && !dry ? await git.snapshot() : null;
    // The deliverer writes too (the delivered markers), and those writes are the dashboard's. Only
    // those: a delivery runs for minutes, so "whatever changed while it ran" would also sweep up an
    // agent session's edit to a tracked file in this checkout and commit it as delivered. Anything
    // the delivery does not report having written stays foreign, and the commit step refuses on it.
    let written = [];
    try {
      report = await deliver(outputRoot, "all", { client: createClient(), dry });
      written = deliveryWrittenPaths(report);
    } catch (e) {
      // A delivery that failed partway still wrote the markers of the decks it finished.
      written = e.writtenPaths ?? [];
      throw httpError(502, e.message);
    } finally {
      if (before) {
        await git.recordPaths(
          before,
          written.map((p) => resolve(p)),
        );
      }
    }
    report.preflight = advisory();
    if (git) report.git = dry ? await git.assess() : await commitDelivery();
    sendJson(res, report);
  }

  // Never throws: by the time this runs on a real delivery, Anki already has it.
  function advisory() {
    try {
      return preflight(outputRoot);
    } catch (e) {
      return preflightFailure(e);
    }
  }

  // The "+N new" button: a finished unit's Anki deck, named by the same resolver Deliver uses, so the
  // button can only reach a deck Deliver created. Only units in that deck's delivered set appear.
  function queueTargets(type, id) {
    const adapter = adapterFor(type);
    if (!adapter) throw httpError(404, `no deck type "${type}"`);
    const [deck] = resolveDecks(outputRoot, [{ type, id }], adapters);
    if (!deck || deck.skipped || !deck.units) {
      throw httpError(
        404,
        `${type}:${id} has no deliverable deck (${deck?.skipped ?? "not found"})`,
      );
    }
    if (!deck.marker)
      throw httpError(409, `"${deck.ankiParent}" has not been delivered to Anki yet`);
    const byLabel = new Map(deck.units.map((u) => [u.label, u.ankiDeck]));
    const units = (adapter.loadDeck(outputRoot, id, { includeCards: false })?.units || [])
      .filter((u) => byLabel.has(u.label))
      .map((u) => ({ seq: String(u.seq), ankiDeck: byLabel.get(u.label) }));
    // How many a click tops each lesson up to: the collection's own setting, else the default.
    const perDeck = collectionNewPerLesson(
      dirname(adapter.deckFile(outputRoot, id)),
      QUEUE_PER_DECK,
    );
    return { parent: deck.ankiParent, units, perDeck };
  }

  // Where each finished unit stands in Anki today. Read-only; the page fills its buttons from this.
  async function handleQueueStatus(res, type, id) {
    const { units, perDeck } = queueTargets(type, id);
    let status;
    try {
      status = await queueStatus({ client: createClient(), decks: units.map((u) => u.ankiDeck) });
    } catch (e) {
      throw httpError(502, e.message);
    }
    sendJson(res, {
      perDeck,
      units: units.map((u, i) => ({ seq: u.seq, ...status[i] })),
    });
  }

  // Sync, back up, queue up to the collection's per-lesson number of new cards in one unit's deck,
  // sync again.
  async function handleQueueNew(res, type, id, seq) {
    const { parent, units, perDeck } = queueTargets(type, id);
    const unit = units.find((u) => u.seq === String(seq));
    if (!unit) throw httpError(404, `unit ${seq} is not a finished, delivered lesson`);
    const client = createClient();
    let run;
    try {
      run = await withSafetyNet({
        client,
        parent,
        action: "queue",
        backupRoot,
        change: () => queueIntoDecks({ client, decks: [unit.ankiDeck], perDeck }),
      });
    } catch (e) {
      throw httpError(502, e.message);
    }
    sendJson(res, {
      perDeck,
      ...run.result[0],
      backupDir: run.backupDir,
      syncedAfter: run.syncedAfter,
      syncError: run.syncError,
    });
  }

  async function commitDelivery() {
    const gate = await git.assess();
    if (!gate.ok) {
      // Something else changed the tree while Anki was being written. Anki has the delivery; git
      // does not, and a person has to decide what the other change was.
      return { committed: false, error: describeRefusal(gate).replace(/^Not delivered, and /, "") };
    }
    if (!gate.commitPaths.length) return { committed: false, nothingToCommit: true };
    try {
      return await git.commitAndPush(gate.commitPaths, deliveryCommitMessage(gate.commitPaths));
    } catch (e) {
      return { committed: false, error: e.message };
    }
  }

  // Mark done refreshes the group package; a REAL rebuild failure rides back on the response so the
  // reviewer sees it. The benign/real split and the message itself live in ./rebuildSignal.js,
  // behind a test, because that string is the only in-band signal both human gates depend on.
  const rebuildGroup = (type, id) => rebuildGroupQuiet(outputRoot, adapterFor(type), id);

  // POST route dispatch under /api/deck/:type/:id/… . Returns true if it handled the request.
  async function routePost(req, res, seg) {
    if (seg[0] !== "api") return false;
    if (seg[1] === "anki" && seg[2] === "deliver" && seg.length === 3) {
      await handleDeliver(req, res);
      return true;
    }
    if (seg[1] !== "deck") return false;
    const [type, id] = [seg[2], seg[3]];
    if (seg[4] === "rebuild" && seg.length === 5) {
      await handleRebuild(res, type, id);
      return true;
    }
    if (seg[4] === "unit" && seg[6] === "review" && seg[7] === "unreviewed" && seg.length === 8) {
      handleCardsUnreviewed(res, type, id, seg[5]);
      return true;
    }
    if (seg[4] === "unit" && seg[6] === "review" && seg[7] === "reviewed" && seg.length === 8) {
      return (handleCardsReviewed(res, type, id, seg[5]), true);
    }
    if (seg[4] === "chapter" && seg[6] === "done" && seg.length === 7) {
      return handleChapterDone(res, seg[2], seg[3], Number(seg[5]));
    }
    if (seg[4] === "unit" && seg[6] === "done" && seg.length === 7) {
      await handleLessonDone(res, type, id, seg[5]);
      return true;
    }
    if (seg[4] === "unit" && seg[6] === "claim" && seg[7] === "clear" && seg.length === 8) {
      const runDir = safeUnitDir(type, id, seg[5]);
      if (!runDir) return notFound(res);
      const { building, claim } = unitBuildState(runDir);
      // Never clear a LIVE claim — that would hand a second writer the lesson mid-build.
      if (building) throw httpError(409, `still building (${describeClaim(claim)})`);
      clearClaim(runDir);
      sendJson(res, { cleared: true });
      return true;
    }
    if (seg[4] === "unit" && seg[6] === "card") {
      const [unit, cardId] = [seg[5], seg[7]];
      const query = new URL(req.url, "http://localhost").searchParams;
      if (seg[8] === "audio" && seg.length === 9) {
        await handleUpload(req, res, type, id, unit, cardId, query.get("ext"));
        return true;
      }
      if (seg[8] === "generate" && seg.length === 9) {
        await handleGenerate(req, res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "generate-kanji" && seg.length === 9) {
        await handleGenerateKanji(res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "audio" && seg[9] === "select" && seg.length === 10) {
        await handleSelect(req, res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "audio" && seg[9] === "accept-text" && seg.length === 10) {
        return (handleAcceptText(res, type, id, unit, cardId), true);
      }
      if (seg[8] === "audio" && seg[9] === "clean" && seg.length === 10) {
        await handleClean(req, res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "audio" && seg[9] === "trim" && seg.length === 10) {
        await handleTrim(req, res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "audio" && seg[9] === "trim" && seg[10] === "revert" && seg.length === 11) {
        return (handleTrimRevert(res, type, id, unit, cardId), true);
      }
      if (seg[8] === "review" && seg[9] === "exclude" && seg.length === 10) {
        await handleReviewExclude(req, res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "addition" && seg[9] === "done" && seg.length === 10) {
        handleAdditionDone(res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "addition" && seg[9] === "approve" && seg.length === 10) {
        handleApproveAddition(res, type, id, unit, cardId);
        return true;
      }
      if (seg[8] === "review" && seg[9] === "edit" && seg.length === 10) {
        await handleReviewEdit(req, res, type, id, unit, cardId);
        return true;
      }
    }
    return false;
  }

  return async function handler(req, res) {
    let pathname, seg;
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
      seg = pathname
        .split("/")
        .filter(Boolean)
        .map((s) => decodeURIComponent(s));
    } catch {
      return notFound(res);
    }

    try {
      if (req.method === "GET") {
        if (pathname === "/") return sendHtml(res, renderDashboard());
        if (seg[0] === "assets" && seg[1] === "font.woff2" && seg.length === 2)
          return serveFont(res);
        if (seg[0] === "deck" && (seg.length === 3 || seg.length === 4)) {
          const html = renderDeckPage(seg[1], seg[2], seg[3] ?? null);
          return html ? sendHtml(res, html) : notFound(res);
        }
        if (seg[0] === "review" && (seg.length === 3 || seg.length === 4)) {
          const html = renderReviewPage(seg[1], seg[2], seg[3] ?? null);
          return html ? sendHtml(res, html) : notFound(res);
        }
        // The CHAPTER review: a lesson and its `-extras` sibling on one page. v2 gives a chapter's
        // two units ONE audio review rather than one each, which is what takes a chapter from
        // v1's four gates to three. Same renderer as the unit view, scoped differently.
        if (seg[0] === "chapter" && seg.length === 4) {
          const html = renderReviewPage(seg[1], seg[2], null, { chapterNumber: Number(seg[3]) });
          return html ? sendHtml(res, html) : notFound(res);
        }
        // Read-only card-face preview. GET only, no POST counterpart, and untouched by `editable`:
        // it renders the note type, it never writes it.
        if (seg[0] === "faces" && (seg.length === 3 || seg.length === 4)) {
          const html = renderFacesPage(seg[1], seg[2], seg[3] ?? null);
          return html ? sendHtml(res, html) : notFound(res);
        }
        // The ADDITIONS review: cards a retrofit added, across every unit they landed in. Optional
        // 4th segment narrows to one batch.
        if (seg[0] === "additions" && (seg.length === 3 || seg.length === 4)) {
          const html = renderAdditionsPage(seg[1], seg[2], seg[3] ?? null);
          return html ? sendHtml(res, html) : notFound(res);
        }
        if (seg[0] === "media" && seg.length === 5)
          return serveMedia(req, res, seg[1], seg[2], seg[3], seg[4]);
        // Asks the live Anki, so only on a server that can also act on the answer.
        if (editable && isQueueStatusRoute(seg))
          return await handleQueueStatus(res, seg[2], seg[3]);
        return notFound(res);
      }
      if (req.method === "POST") {
        if (!editable)
          return forbidden(res, "editing is disabled (server started with --read-only)");
        // The server only binds loopback, but a malicious page could still reach it via DNS
        // rebinding (a hostname that resolves to 127.0.0.1). Such a request carries the
        // attacker's hostname in the Host header, so refusing non-local Hosts on every
        // state-changing route closes that hole.
        if (!isLocalHostHeader(req.headers.host))
          return forbidden(res, "writes are only accepted from localhost");
        if (isCrossSiteWrite(req.headers))
          return forbidden(res, "writes are only accepted from the dashboard's own pages");
        const isDeliver = seg[0] === "api" && seg[1] === "anki" && seg[2] === "deliver";
        // One delivery at a time, and no edits while one is committing: an edit landing between
        // the check and the commit would be committed unchecked, and one landing during the push
        // trips the pre-push hook's guard on output/.
        if (delivering) {
          throw httpError(409, "a delivery is running (committing and pushing); try again shortly");
        }
        // A delivery or a second queue waits; an edit to a card file does not, it never touches Anki.
        if (queueing && (isDeliver || isQueueNewRoute(seg))) {
          throw httpError(409, "new cards are being queued in Anki; try again shortly");
        }
        // Not through the write journal below: it writes nothing tracked, only Anki and the
        // gitignored backup folder.
        if (isQueueNewRoute(seg)) {
          queueing = true;
          try {
            return await handleQueueNew(res, seg[2], seg[3], seg[5]);
          } finally {
            queueing = false;
          }
        }
        if (isDeliver) {
          delivering = true;
          try {
            if (await routePost(req, res, seg)) return;
          } finally {
            delivering = false;
          }
          return notFound(res);
        }
        if (!git) {
          if (await routePost(req, res, seg)) return;
          return notFound(res);
        }
        // Writes run one at a time, snapshot to record. A second edit to the same file that starts
        // before the first is recorded finds the file at a hash the journal does not know yet, so
        // it is marked mixed and Deliver refuses the owner's own work. Holding the reply until the
        // record (2026-10-19, two quick trims on one Genki card) only covered a page that waits for
        // each answer; two Mark ready clicks on different cards in one file still overlapped, and
        // blocked five Busy People files on 2026-11-03. The reply is still held, so the page never
        // sees an answer for a write the journal has not caught up with.
        const routed = await writeQueue(async () => {
          const before = await git.snapshot();
          const release = holdReply(res);
          try {
            return await routePost(req, res, seg);
          } finally {
            await git.record(before);
            release();
          }
        });
        if (routed) return;
        return notFound(res);
      }
      res.writeHead(405, { Allow: "GET, POST" });
      return res.end();
    } catch (err) {
      if (res.headersSent) return res.end();
      sendJson(res, { error: err.message || "server error" }, err.status || 500);
    }
  };
}

// How many new cards the dashboard's button tops a unit up to each day, unless the collection's
// manifest sets its own `newCardsPerLesson` (collectionNewPerLesson in src/cli/outputPaths.js).
const QUEUE_PER_DECK = 5;
const isQueueStatusRoute = (seg) =>
  seg[0] === "api" && seg[1] === "deck" && seg[4] === "queue-new" && seg.length === 5;
const isQueueNewRoute = (seg) =>
  seg[0] === "api" &&
  seg[1] === "deck" &&
  seg[4] === "unit" &&
  seg[6] === "queue-new" &&
  seg.length === 7;

/**
 * Defers `res.end` until the returned release is called, so a handler can finish its reply while the
 * caller still has work to do before the client may see it. Headers written before then are held
 * too: Node sends nothing to the socket until the first body write or `end`. Release restores the
 * real `end` and replays a deferred call; with none deferred it only restores.
 */
function holdReply(res) {
  const end = res.end.bind(res);
  let deferred = null;
  res.end = (...args) => {
    deferred = args;
    return res;
  };
  return () => {
    res.end = end;
    if (deferred) end(...deferred);
  };
}

/**
 * Binds the deck server and resolves once it's listening.
 * @returns {Promise<{ server: import('node:http').Server, url: string }>}
 */
export function startDeckServer({ port = 4321, host = "127.0.0.1", ...opts } = {}) {
  const server = http.createServer(createDeckServer(opts));
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    // Loopback only: the dashboard edits run files and can push into a live Anki collection
    // over AnkiConnect, so it must never be reachable from the LAN.
    server.listen(port, host, () => {
      const address = server.address();
      resolvePromise({ server, url: `http://localhost:${address.port}` });
    });
  });
}
