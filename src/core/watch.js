import { getConfig } from './config.js';
import { inspectPrint, inspectPlate, diagnose } from './advisor.js';
import { sendTelegram } from './notify.js';
import * as printers from './printers.js';
import { t } from '../i18n/index.js';
import { createLogger } from '../util/logger.js';

/** Inspects camera snapshots with AI while printing; alerts and diagnoses automatically when the printer reports an error. */

const log = createLogger('watch');

const TICK_MS = 30000;
const SNAPSHOT_TIMEOUT_MS = 10000;
const PRINTING_STATES = new Set(['printing']);
// Only worth inspecting after the first layer, before that there is almost nothing on the plate to look at.
const FIRST_LAYER_AT = 2;
const WAITING_STAGES = new Set(['preparing', 'heating']);

const inspections = new Map();
const diagnoses = new Map();
const faultAlerts = new Map();
const plateChecks = new Map();
const lastStates = new Map();
const ACTIVE_STATES = new Set(['printing', 'paused']);
const FAULT_SEVERITIES = ['fatal', 'serious'];
const LIGHT_SETTLE_MS = 1500;
const watched = new Map();
let timer = null;
let listening = false;

function settings() {
  return getConfig().watch ?? {};
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function telegramReady() {
  const config = getConfig().notify?.telegram ?? {};
  return Boolean(config.enabled && config.botToken && config.chatId);
}

async function tell(text, photo) {
  if (!telegramReady()) return;
  try {
    await sendTelegram(text, { photo });
  } catch (error) {
    log.warn(`Failed to send the Telegram alert: ${error.message}`);
  }
}

function entryFor(printerId, job) {
  const key = job ?? null;
  const current = watched.get(printerId);
  if (current && current.key === key) return current;
  // Count time from when watching starts, not from 0, otherwise the first round inspects while the printer is still heating.
  const fresh = { key, lastAt: Date.now(), firstLayerDone: false, alerted: new Set(), busy: false, stopped: false };
  watched.set(printerId, fresh);
  return fresh;
}

async function snapshotOf(printerId) {
  let guard = null;
  try {
    const timeout = new Promise((_, reject) => {
      guard = setTimeout(() => reject(new Error(t('notify.timeout'))), SNAPSHOT_TIMEOUT_MS);
      guard.unref?.();
    });
    return await Promise.race([printers.snapshot(printerId), timeout]);
  } finally {
    clearTimeout(guard);
  }
}

function alertMessage(record, result, { paused, pauseError }) {
  const lines = [`<b>${escapeHtml(t(`watch.title_${result.verdict}`))}</b>`];
  lines.push(escapeHtml(t('watch.line_printer', { printer: record.name })));
  if (result.job) lines.push(escapeHtml(t('watch.line_file', { file: result.job })));
  if (result.layer) lines.push(escapeHtml(t('watch.line_layer', { layer: result.layer })));
  lines.push(escapeHtml(t('watch.line_issue', { issue: t(`watch.issue_${result.issue}`), percent: Math.round(result.confidence * 100) })));
  if (result.summary) lines.push(escapeHtml(result.summary));
  if (result.advice.length > 0) {
    lines.push('', escapeHtml(t('watch.advice')));
    for (const item of result.advice) lines.push(`- ${escapeHtml(item)}`);
  }
  if (paused) lines.push('', escapeHtml(t('watch.paused')));
  else if (pauseError) lines.push('', escapeHtml(t('watch.pause_failed', { error: pauseError })));
  return lines.join('\n');
}

async function react(record, result, photo) {
  const config = settings();
  const entry = watched.get(record.id);
  if (result.confidence < (Number(config.minConfidence) || 0.75)) return;
  if (!['failed', 'suspect'].includes(result.verdict)) return;
  if (entry?.alerted.has(result.verdict)) return;
  entry?.alerted.add(result.verdict);

  let paused = false;
  let pauseError = null;
  // Only pause on a certain failure; pausing on "suspicious" eventually kills a good print.
  if (result.verdict === 'failed' && config.onDetect === 'pause') {
    try {
      await printers.command(record.id, 'pause', {}, { origin: 'watch' });
      paused = true;
      if (entry) entry.stopped = true;
    } catch (error) {
      pauseError = error.message;
      log.warn(`Failed to pause ${record.name}: ${error.message}`);
    }
  }
  log.warn(`${record.name}: ${result.verdict} (${result.issue}, ${Math.round(result.confidence * 100)}%)`);
  await tell(alertMessage(record, result, { paused, pauseError }), photo);
}

async function inspectOne(record, status, entry) {
  entry.busy = true;
  try {
    const photo = await snapshotOf(record.id);
    const result = await inspectPrint({ printerId: record.id, photo });
    inspections.set(record.id, result);
    await react(record, result, photo);
  } catch (error) {
    log.warn(`Failed to inspect ${record.name}: ${error.message}`);
  } finally {
    entry.busy = false;
    entry.lastAt = Date.now();
  }
}

/** While heating, preparing or before any layer is done there is nothing on the plate to inspect. */
function started(status) {
  const job = status.job ?? {};
  if (WAITING_STAGES.has(job.stage)) return false;
  const layer = Number(job.layer);
  // OctoPrint and PrusaLink do not report the layer number, so progress is the only signal that printing really started.
  if (Number.isFinite(layer) && layer > 0) return layer >= FIRST_LAYER_AT;
  return Number(job.progress ?? 0) > 0;
}

function due(entry, status, config) {
  if (entry.busy || entry.stopped || !started(status)) return false;
  if (config.firstLayer !== false && !entry.firstLayerDone && Number(status.job?.layer) >= FIRST_LAYER_AT) {
    entry.firstLayerDone = true;
    return true;
  }
  const every = Math.max(1, Number(config.intervalMin) || 10) * 60000;
  return Date.now() - entry.lastAt >= every;
}

/** One inspection round: called from the timer, and called directly in tests to avoid waiting. */
export async function runWatchOnce() {
  const config = settings();
  if (!config.enabled || !getConfig().ai?.apiKey) return;
  for (const printer of printers.listPrinters()) {
    if (!printer.enabled || !printer.capabilities?.camera) continue;
    const status = printers.statusOf(printer.id);
    if (!status.online || !PRINTING_STATES.has(status.state) || !status.job) {
      watched.delete(printer.id);
      continue;
    }
    const entry = entryFor(printer.id, status.job.file);
    if (!due(entry, status, config)) continue;
    await inspectOne(printers.getRecord(printer.id), status, entry);
  }
}

function diagnosisMessage(record, result) {
  const lines = [`<b>${escapeHtml(t('watch.diagnose_title', { printer: record.name }))}</b>`];
  if (result.summary) lines.push(escapeHtml(result.summary));
  if (result.causes.length > 0) {
    lines.push('', escapeHtml(t('watch.diagnose_causes')));
    for (const item of result.causes) lines.push(`- ${escapeHtml(item)}`);
  }
  if (result.steps.length > 0) {
    lines.push('', escapeHtml(t('watch.diagnose_steps')));
    for (const item of result.steps) lines.push(`- ${escapeHtml(item)}`);
  }
  return lines.join('\n');
}

/** The printer's active error codes, used as a marker so each fault is diagnosed only once. */
function faultKey(status) {
  const codes = (status.extra?.hms ?? [])
    .filter((item) => FAULT_SEVERITIES.includes(item?.severity))
    .map((item) => item?.code)
    .filter(Boolean)
    .sort();
  if (codes.length > 0) return codes.join(',');
  return status.state === 'error' ? `state:${status.message ?? 'error'}` : null;
}

function faultMessage(record, status, { followUp }) {
  const lines = [`<b>${escapeHtml(t('watch.fault_title', { printer: record.name }))}</b>`];
  if (status.job?.file) {
    const layer = Number(status.job.layer) > 0 && status.job.totalLayers ? ` (${status.job.layer}/${status.job.totalLayers})` : '';
    lines.push(escapeHtml(t('watch.fault_job', { file: status.job.file }) + layer));
  }
  const codes = (status.extra?.hms ?? []).filter((item) => FAULT_SEVERITIES.includes(item?.severity));
  for (const item of codes) lines.push(`- <code>${escapeHtml(item.code)}</code>${item.text ? `: ${escapeHtml(item.text)}` : ''}`);
  if (codes.length === 0 && status.message) lines.push(escapeHtml(status.message));
  if (followUp) lines.push('', escapeHtml(t('watch.fault_follow_up')));
  return lines.join('\n');
}

/** The plain alert goes out first so the user knows at once; the AI explanation follows as a second message. */
async function alertFault(printerId, status, { followUp }) {
  const record = printers.getRecord(printerId);
  let photo = null;
  if (getConfig().notify?.telegram?.includeSnapshot !== false && record.capabilities?.camera) {
    photo = await snapshotOf(printerId).catch(() => null);
  }
  log.warn(`${record.name} reported an error: ${faultKey(status)}`);
  await tell(faultMessage(record, status, { followUp }), photo);
}

async function onFault(printerId, status, key) {
  const config = settings();
  const diagnoseToo = Boolean(config.autoDiagnose && getConfig().ai?.apiKey) && diagnoses.get(printerId)?.fault !== key;
  if (diagnoseToo) diagnoses.set(printerId, { printerId, fault: key, pending: true, at: new Date().toISOString() });
  if (config.faultAlert !== false && telegramReady() && faultAlerts.get(printerId) !== key) {
    faultAlerts.set(printerId, key);
    await alertFault(printerId, status, { followUp: diagnoseToo }).catch((error) => log.warn(`Failed to alert about ${printerId}: ${error.message}`));
  }
  if (diagnoseToo) await runDiagnose(printerId, key);
}

async function runDiagnose(printerId, key) {
  const record = printers.getRecord(printerId);
  try {
    const result = await diagnose({ printerId });
    diagnoses.set(printerId, { ...result, fault: key });
    log.warn(`${record.name} reported an error, diagnosed: ${result.summary}`);
    await tell(diagnosisMessage(record, result));
  } catch (error) {
    diagnoses.set(printerId, { printerId, fault: key, error: error.message, at: new Date().toISOString() });
    log.warn(`Failed to diagnose ${record.name}: ${error.message}`);
  }
}

function plateMessage(record, result, { cancelled, cancelError }) {
  const lines = [`<b>${escapeHtml(t('watch.plate_title'))}</b>`];
  lines.push(escapeHtml(t('watch.line_printer', { printer: record.name })));
  if (result.job) lines.push(escapeHtml(t('watch.line_file', { file: result.job })));
  lines.push(escapeHtml(t('watch.plate_confidence', { percent: Math.round(result.confidence * 100) })));
  if (result.summary) lines.push(escapeHtml(result.summary));
  if (cancelled) lines.push('', escapeHtml(t('watch.plate_cancelled')));
  else if (cancelError) lines.push('', escapeHtml(t('watch.plate_cancel_failed', { error: cancelError })));
  return lines.join('\n');
}

/** Still the same print, and still before its first layer: the model takes seconds, the printer does not wait. */
function stillStarting(printerId, file) {
  const status = printers.statusOf(printerId);
  return status.state === 'printing' && status.job?.file === file && !(Number(status.job.layer) >= 1);
}

async function checkPlate(printerId, file, mode) {
  const record = printers.getRecord(printerId);
  try {
    const canLight = printers.listPrinters().find((item) => item.id === printerId)?.capabilities?.light;
    if (canLight && printers.statusOf(printerId).light === false) {
      await printers.command(printerId, 'light', { on: true }, { origin: 'watch' }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, LIGHT_SETTLE_MS));
    }
    const photo = await snapshotOf(printerId);
    const result = await inspectPlate({ printerId, photo });
    plateChecks.set(printerId, result);
    if (result.plate !== 'occupied' || result.confidence < (Number(settings().minConfidence) || 0.75)) return;

    let cancelled = false;
    let cancelError = null;
    if (mode === 'cancel' && stillStarting(printerId, file)) {
      try {
        await printers.command(printerId, 'cancel', {}, { origin: 'watch' });
        cancelled = true;
      } catch (error) {
        cancelError = error.message;
        log.warn(`Failed to cancel ${record.name}: ${error.message}`);
      }
    }
    log.warn(`${record.name}: plate not clear at print start (${Math.round(result.confidence * 100)}%)${cancelled ? ', print cancelled' : ''}`);
    await tell(plateMessage(record, result, { cancelled, cancelError }), photo);
  } catch (error) {
    plateChecks.set(printerId, { printerId, error: error.message, at: new Date().toISOString() });
    log.warn(`Failed to check the plate of ${record.name}: ${error.message}`);
  }
}

/** A print seen starting, from the agent or from outside (the slicer, the printer's own screen), gets its plate checked once. */
function onPrintStart(printerId, status) {
  const previous = lastStates.get(printerId);
  lastStates.set(printerId, status.state);
  const mode = settings().plateCheck ?? 'off';
  if (mode === 'off' || !getConfig().ai?.apiKey) return;
  // With no earlier state, or coming back from offline, the print may be half done: a plate with a part on it is then correct.
  if (!previous || previous === 'offline' || ACTIVE_STATES.has(previous)) return;
  if (status.state !== 'printing' || !status.job?.file || Number(status.job.layer) >= 1) return;
  const record = printers.listPrinters().find((item) => item.id === printerId);
  if (!record?.enabled || !record.capabilities?.camera) return;
  void checkPlate(printerId, status.job.file, mode);
}

function onStatus({ printerId, status }) {
  onPrintStart(printerId, status);
  const key = faultKey(status);
  if (!key) {
    faultAlerts.delete(printerId);
    if (diagnoses.get(printerId)?.fault) diagnoses.delete(printerId);
    return;
  }
  void onFault(printerId, status, key);
}

export function startWatcher() {
  if (listening) return;
  listening = true;
  printers.printerEvents.on('status', onStatus);
  timer = setInterval(() => {
    void runWatchOnce().catch((error) => log.warn(`Inspection round failed: ${error.message}`));
  }, TICK_MS);
  timer.unref?.();
}

export function stopWatcher() {
  listening = false;
  printers.printerEvents.off('status', onStatus);
  clearInterval(timer);
  timer = null;
  watched.clear();
  inspections.clear();
  diagnoses.clear();
  faultAlerts.clear();
  plateChecks.clear();
  lastStates.clear();
}

export function lastInspection(printerId) {
  return inspections.get(printerId) ?? null;
}

export function lastPlateCheck(printerId) {
  return plateChecks.get(printerId) ?? null;
}

export function lastDiagnosis(printerId) {
  return diagnoses.get(printerId) ?? null;
}

/** Inspects on demand, independent of the schedule and never pausing the printer. */
export async function inspectNow(printerId, { note, locale } = {}) {
  const photo = await snapshotOf(printerId);
  const result = await inspectPrint({ printerId, photo, note, locale });
  inspections.set(printerId, result);
  return result;
}

export function watchStatus() {
  const config = settings();
  return {
    enabled: Boolean(config.enabled),
    running: listening,
    ready: Boolean(getConfig().ai?.apiKey),
    intervalMin: Number(config.intervalMin) || 10,
    onDetect: config.onDetect ?? 'notify',
    autoDiagnose: Boolean(config.autoDiagnose),
    faultAlert: config.faultAlert !== false,
    plateCheck: config.plateCheck ?? 'off',
  };
}
