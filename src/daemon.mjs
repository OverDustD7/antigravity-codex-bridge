import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Bridge } from './bridge.mjs';
import { DailyBridge } from './daily-bridge.mjs';
import { daily, featureFile, localKey, pipe, runtime, runtimeProtocol } from './config.mjs';
import { featureDefaults, featureDisabled, readSwitches, toolSwitches, writeSwitches } from './features.mjs';
import { dailyReceiptWakeFor, receiptWakeFilter, Store } from './store.mjs';
import { BridgeError, resumableWaits } from './protocol.mjs';

const key = Buffer.from(`Bearer ${localKey()}`);
let bridge;
let store;
let stopping = false;
let defaults = featureDefaults;
let featureError;
let featureWatcher;
const waiting = new Map();
const stoppingResult = { ok: false, code: 'BRIDGE_STOPPING' };

function send(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function refreshFeatures() {
  try {
    const switches = readSwitches(featureFile, defaults);
    if (JSON.stringify(switches) !== JSON.stringify(store.features)) {
      store.applyFeatureSwitches(switches);
      store.run(`UPDATE push_deliveries SET state='skipped' WHERE state IN ('reserved','retry')
        AND event IN (SELECT seq FROM events e WHERE NOT coalesce((${daily ? dailyReceiptWakeFor('push_deliveries.conversation') : receiptWakeFilter}), 0))`);
      store.emit('event');
      store.emit('daily-dispatch');
      store.emit('desktop-dispatch');
    }
    featureError = undefined;
  } catch (error) {
    featureError = error.message;
  }
}

const server = createServer(async (request, response) => {
  const auth = Buffer.from(request.headers.authorization ?? '');
  if (auth.length !== key.length || !timingSafeEqual(auth, key)) return send(response, 403, { ok: false, code: 'LOCAL_AUTH_REQUIRED' });
  if (request.url === '/health' && request.method === 'GET') return send(response, 200, { ok: true, service: 'agy-codex-bridge', runtimeProtocol, stopping });
  if (request.url !== '/invoke' || request.method !== 'POST') return send(response, 404, { ok: false, code: 'ROUTE_NOT_FOUND' });
  const cancel = new AbortController();
  response.on('close', () => { waiting.delete(response); cancel.abort(); });
  let name;
  try {
    const input = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 256_000) return send(response, 413, { ok: false, code: 'REQUEST_TOO_LARGE' });
      input.push(chunk);
    }
    const inputBody = JSON.parse(Buffer.concat(input).toString('utf8'));
    const { args, resumeWait } = inputBody;
    name = inputBody.name;
    if (stopping) return send(response, 503, stoppingResult);
    refreshFeatures();
    if (name === 'bridge_features') {
      return send(response, 200, { ok: !featureError, features: store.features, ...(featureError && {
        code: 'INVALID_FEATURES', message: featureError
      }) });
    }
    if (daily && name === 'bridge_reporting_mode' && args?.mode) {
      const mode = args.mode;
      if (!['normal', 'direction_only', 'critical_only'].includes(mode)) throw new BridgeError('INVALID_ARGUMENT', 'Unknown reporting mode.');
      if (featureError) throw new BridgeError('INVALID_FEATURES', featureError);
      writeSwitches(featureFile, { ...store.features, routine_reports: mode === 'normal',
        turn_end_reports: mode !== 'critical_only', turn_interruption_reports: mode !== 'critical_only' });
      refreshFeatures();
      if (featureError) throw new BridgeError('INVALID_FEATURES', featureError);
    }
    const feature = ['codex_feedback_context','codex_submit_feedback','desktop_work_report'].includes(name) ? 'codex_feedback' : name;
    if ((toolSwitches.has(name) || feature !== name) && !store.featureEnabled(feature) && !(resumeWait === true && resumableWaits.has(name))) {
      return send(response, 200, featureDisabled(feature));
    }
    const restart = daily && name === 'bridge_restart';
    if (name === 'bridge_shutdown' || restart) {
      if (bridge.desktopHost || bridge.startingDesktopHost) {
        return send(response, 200, { ok: false, code: 'BRIDGE_SHARED_DESKTOP_RUNNING', message: 'Close or stop the dedicated shared desktop host before shutting down the bridge.' });
      }
      if (bridge.executingActions.size || bridge.locks.size ||
        (!restart && store.get("SELECT 1 FROM turns WHERE status = 'inProgress'")) ||
        store.get("SELECT 1 FROM desktop_dispatch WHERE state IN ('claimed','accepted')") ||
        store.get("SELECT 1 FROM push_deliveries WHERE state IN ('reserved','claimed')")) {
        return send(response, 200, { ok: false, code: 'BRIDGE_BUSY', message: 'The bridge has active work.' });
      }
      stopping = true;
      featureWatcher?.close();
      server.close(() => bridge.close());
      for (const [subscriber, controller] of waiting) {
        if (!subscriber.headersSent) send(subscriber, 503, stoppingResult);
        controller.abort();
      }
      return send(response, 200, { ok: true, state: 'stopping' });
    }
    if (resumableWaits.has(name)) waiting.set(response, cancel);
    if (daily && resumeWait === true && name === 'codex_wait' && typeof args?.conversationId === 'string' &&
      typeof args?.threadIds?.[0] === 'string' && store.get('SELECT 1 FROM daily_watches WHERE conversation=? AND thread=? AND enabled=0', args.conversationId, args.threadIds[0])) {
      return send(response, 200, { ok: false, code: 'AGY_WAIT_PAUSED', message: 'This conversation paused its receipt watch.' });
    }
    const result = await bridge.invoke(name, args, cancel.signal);
    waiting.delete(response);
    if (cancel.signal.aborted) return;
    if (daily && name === 'codex_wait' && args.conversationId && result.event?.kind === 'agy_message') {
      response.once('finish', () => bridge.messageReturned(args.conversationId, result.event));
    }
    send(response, 200, { ok: true, ...result, ...(name === 'bridge_status' && { features: store.features, ...(featureError && { featureError }) }) });
  } catch (error) {
    if (!cancel.signal.aborted) {
      send(response, 200, { ok: false, code: error.code ?? 'BRIDGE_ERROR', message: error.message,
        ...(name === 'bridge_status' && error.code !== 'INVALID_ARGUMENT' &&
          { ready: false, features: store?.features, ...(daily && { reportingMode: store?.reportingMode() }) }) });
    }
  }
});

server.on('error', error => {
  if (error.code !== 'EADDRINUSE') console.error(`Bridge startup failed: ${error.message}`);
  process.exitCode = 1;
});
server.listen(pipe, () => {
  try {
    store = new Store(join(runtime, 'bridge.sqlite'));
    bridge = daily ? new DailyBridge(store) : new Bridge(store);
    if (daily) {
      const mode = store.reportingMode();
      defaults = { ...featureDefaults, routine_reports: mode === 'normal',
        turn_end_reports: mode !== 'critical_only', turn_interruption_reports: mode !== 'critical_only' };
    }
    refreshFeatures();
    store.features ??= Object.fromEntries(Object.keys(featureDefaults).map(name => [name, false]));
    featureWatcher = watch(dirname(featureFile), { persistent: false }, (_, file) => {
      if (file === null || file === basename(featureFile)) refreshFeatures();
    });
    featureWatcher.on('error', error => console.error(`Bridge feature file watch: ${error.code ?? 'WATCH_FAILED'}`));
    if (daily) bridge.restorePending();
  } catch (error) {
    console.error(`Bridge startup failed: ${error.message}`);
    server.close();
    process.exitCode = 1;
  }
});
process.on('SIGTERM', () => {
  featureWatcher?.close();
  bridge?.close();
  server.closeAllConnections();
  server.close();
});
process.on('SIGINT', () => {
  featureWatcher?.close();
  bridge?.close();
  server.closeAllConnections();
  server.close();
});
