import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { featureFile } from './config.mjs';
import { agyMessagingTools, BridgeError, tools } from './protocol.mjs';

export const toolSwitches = new Set([...tools, ...agyMessagingTools].map(tool => tool.name).filter(name => name !== 'bridge_status'));
export const threadReportSwitches = Object.freeze({ routine_reports: 'routine_report_threads', turn_end_reports: 'turn_end_report_threads' });
const threadSwitchKeys = Object.values(threadReportSwitches);
export const featureDefaults = Object.freeze({ ...Object.fromEntries([
  ...toolSwitches,
  'routine_reports', 'turn_end_reports', 'turn_interruption_reports', 'decision_reports', 'blocker_reports', 'requested_reports',
  'writing_handoffs', 'final_reports', 'codex_feedback', 'desktop_sidecar',
  'wait_reply_notification', 'automatic_watch_restore', 'coordination_context'
].map(name => [name, true])),
  ...Object.fromEntries(threadSwitchKeys.map(key => [key, Object.freeze([])])) });

export function scopedReportEnabled(features, feature, threadId) {
  return features[threadReportSwitches[feature]]?.includes(threadId) ?? false;
}

export function featureDisabled(feature) {
  return { ok: false, code: 'FEATURE_DISABLED', feature, executed: false,
    message: `The owner turned off "${feature}" in the local bridge switches. No operation was performed. Continue your authorized work. Ask the owner to re-enable this switch only if the operation is necessary.` };
}

export function reportFeature(kind, attention, requested) {
  if (requested) return 'requested_reports';
  if (kind === 'decision' || (kind === 'agy_message' && attention === 'course_correction')) return 'decision_reports';
  if (kind === 'blocker' || (kind === 'agy_message' && attention === 'blocker')) return 'blocker_reports';
  if (kind === 'writing_request') return 'writing_handoffs';
  if (kind === 'final') return 'final_reports';
  return 'routine_reports';
}

export const retainedReport = feature => ({ feature, state: 'retained_in_inbox',
  message: `The owner turned off "${feature}". The bridge keeps this report in the inbox without waking Gemini. Continue your authorized work.` });

export function validateSwitches(switches) {
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) {
    throw new BridgeError('INVALID_FEATURES', 'Feature switches must be a JSON object of booleans.');
  }
  for (const [key, value] of Object.entries(switches)) {
    if (threadSwitchKeys.includes(key)) {
      const exactThreadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
      if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && exactThreadId.test(id)) ||
          new Set(value).size !== value.length) throw new BridgeError('INVALID_FEATURES', `${key} must contain distinct exact local Codex chat IDs.`);
      continue;
    }
    if (!Object.hasOwn(featureDefaults, key) || typeof value !== 'boolean') {
      throw new BridgeError('INVALID_FEATURES', `Unknown switch or non-boolean value: ${key}`);
    }
  }
}

export function readSwitches(file = featureFile, defaults = featureDefaults) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { ...defaults };
    throw error;
  }
  const switches = JSON.parse(raw.replace(/^\uFEFF/, ''));
  validateSwitches(switches);
  const interruptions = switches.turn_interruption_reports ?? switches.turn_end_reports ?? featureDefaults.turn_interruption_reports;
  return { ...featureDefaults, ...switches, turn_interruption_reports: interruptions };
}

export function writeSwitches(file, switches) {
  validateSwitches(switches);
  const temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temp, JSON.stringify(switches, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
