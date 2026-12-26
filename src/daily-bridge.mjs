import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Bridge } from './bridge.mjs';
import { existingSharedConnection } from './client.mjs';
import { NativeRequestNotSentError } from './codex.mjs';
import { scriptCommand } from './config.mjs';
import { DailyWatch } from './daily-watch.mjs';
import { DesktopDelivery } from './desktop.mjs';
import { reportFeature, retainedReport } from './features.mjs';
import { watchNativeFeedback } from './native-feedback.mjs';
import { agyMessagingTools, BridgeError, milestoneCadence, tools, validate } from './protocol.mjs';
import { dailyReceiptWakeFilter, dailyReplyTarget } from './store.mjs';

const specs = new Map([...tools, ...agyMessagingTools].map(tool => [tool.name, tool.inputSchema]));
const terminal = new Set(['completed', 'failed', 'interrupted']);
const nativeTurnTime = turn => Math.max(turn.startedAt ?? -Infinity, turn.completedAt ?? -Infinity);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const desktopThreadUrl = threadId => `codex://threads/${threadId}`;
const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];
const clip = value => typeof value === 'string' ? value.slice(0, 10000) : '';
const actionInput = text => [{ type: 'text', text, text_elements: [] }];
const messageText = item => (item.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
const matchKey = value => String(value ?? '').trim().replaceAll('\\', '/').toLowerCase();
const cwdKey = directory => {
  const path = resolve(directory);
  return process.platform === 'win32' ? path.toLowerCase() : path;
};
const projectKeys = project => [project.name, project.projectId, project.nativeProjectId, ...project.roots].map(matchKey);
const sameProjectRoots = (saved, native) => saved.length === native.length && saved.every((root, index) => {
  const target = native[index];
  if (root === target) return true;
  try { return realpathSync(root) === realpathSync(target); }
  catch { return false; }
});
const byRecent = (a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
const activeFirst = (a, b) => Number(b.status === 'active') - Number(a.status === 'active');
const coordinationIntro = (routine, ends, interruptions) => [
  'Antigravity coordinates the user’s requirements and acceptance. Codex takes the engineering assignment defined in this message.',
  'Keep the current model and follow the project rules. Respect the assignment scope and existing workflows.',
  'Complete this assignment, send a concise result when requested, and end the turn. Continue into later work or keep a native wait only when explicitly authorized as ongoing work.',
  routine
    ? `For explicitly authorized ongoing work: ${milestoneCadence} Combine overlapping milestone and final reports.`
    : 'Routine reports are temporarily off. Keep progress in project notes and report material drift, major decisions, or blockers that need help.',
  ends ? 'The bridge can deliver ordinary completion notices.' : 'Ordinary completed turns stay in the inbox without waking Gemini.',
  interruptions ? 'Confirmed failed and interrupted turns can wake Gemini.' : 'Automatic interruption notices are off. Report any genuine blocker that requires coordination explicitly.',
  'Gemini reviews the evidence against the agreed roadmap and explains the findings to the user. Use replyToRequestId for explicitly requested replies.',
  `To report explicitly from Windows, send the paragraph via stdin to ${scriptCommand('daily.mjs')} feedback --native-output REPORT_ID --text KIND. Return the full AGY_CODEX_FEEDBACK_V1 JSON line verbatim in the exec tool output. emitted_for_native_bridge only confirms emission; an eventId confirms storage.`
].join('\n');

export class DailyBridge extends Bridge {
  constructor(store, { connection = existingSharedConnection, desktopFile = join(homedir(), '.codex/.codex-global-state.json') } = {}) {
    super(store, { projectFile: null });
    this.connectDesktop = connection;
    this.desktopFile = desktopFile;
    this.desktop = new DesktopDelivery(store, true);
    this.agyWatch = new DailyWatch(store);
    this.alwaysReportTurnEnd = true;
    this.refreshing = new Set();
    this.dirty = new Set();
    this.feedbackWatches = new Map();
    this.nativeEnds = new Map();
    this.reconnectDelay = 1000;
    store.db.exec(`CREATE TABLE IF NOT EXISTS daily_queue (
      id TEXT PRIMARY KEY, thread TEXT NOT NULL, conversation TEXT NOT NULL,
      marker TEXT NOT NULL, queue_id TEXT, turn TEXT, created_at TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS daily_queue_by_thread ON daily_queue(thread,turn);
    CREATE TABLE IF NOT EXISTS daily_report_requests (request TEXT PRIMARY KEY);`);
  }

  pendingThreads() {
    const pending = this.store.all(`SELECT thread FROM daily_queue WHERE turn IS NULL
      UNION SELECT thread FROM turns WHERE status IN ('inProgress','uncertain')`);
    return [...new Set([...pending, ...this.agyWatch.followedThreads()].map(row => row.thread))];
  }

  restorePending() {
    for (const thread of this.pendingThreads()) this.schedule(thread);
  }

  retryConnection() {
    if (this.closed || this.retryTimer || !this.pendingThreads().length) return;
    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null;
      if (this.closed) return;
      try {
        await this.connectDaily();
        if (!this.closed) this.restorePending();
      } catch { this.retryConnection(); }
    }, this.reconnectDelay);
    this.retryTimer.unref();
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
  }

  onDisconnect() {
    // Creating or closing this observer does not change the shared Codex turn.
    if (this.reconnectDelay === undefined || this.closed) return;
    super.onDisconnect();
    this.retryConnection();
  }

  close() {
    clearTimeout(this.retryTimer);
    for (const watcher of this.feedbackWatches.values()) watcher.close();
    this.feedbackWatches.clear();
    super.close();
  }

  async connectDaily() {
    if (this.codex.info && this.codex.endpoint) return;
    if (!this.connecting) this.connecting = (async () => {
      const { endpoint, desktopTransport } = await this.connectDesktop();
      if (this.closed) throw new Error('The daily bridge has stopped.');
      const client = this.codexClient(endpoint);
      this.codex = client;
      this.desktopTransport = desktopTransport;
      await client.connect();
      this.reconnectDelay = 1000;
    })().finally(() => { this.connecting = null; });
    await this.connecting;
  }

  async rpc(method, params) {
    try { await this.connectDaily(); }
    catch (error) { throw new NativeRequestNotSentError(error.message, { cause: error }); }
    return this.codex.request(method, params);
  }

  desktopState() {
    try { return JSON.parse(readFileSync(this.desktopFile, 'utf8')); }
    catch { return {}; }
  }

  projects(state = this.desktopState()) {
    const hosts = Object.entries(state['app-server-project-id-by-legacy-project-id-by-host'] ?? {});
    return Object.values(state['local-projects'] ?? {}).filter(p => p?.id && Array.isArray(p.rootPaths)).map(p => {
      const native = new Set(hosts.filter(([host]) => host === 'local' || host.startsWith('local:')).map(([, map]) => map[p.id]).filter(Boolean));
      const nativeProjectId = native.size === 1 ? [...native][0] : null;
      return { workspaceId: p.id, projectId: p.id, name: p.name ?? p.label ?? p.rootPaths[0], cwd: p.rootPaths[0] ?? null,
        roots: p.rootPaths, nativeProjectId, hostId: 'local', sidebarStatus: 'registered' };
    });
  }

  nativeProject(project) {
    const roots = project.roots?.map(root => root.path) ?? [];
    return { workspaceId: project.id, projectId: project.id, nativeProjectId: project.id, name: project.name,
      cwd: roots[0] ?? null, roots, hostId: 'local', sidebarStatus: 'native_catalog' };
  }

  async projectCatalog(saved = this.projects()) {
    const native = new Map();
    let cursor;
    do {
      const result = await this.rpc('project/list', { limit: 100, cursor });
      for (const project of result.data) native.set(project.id, this.nativeProject(project));
      cursor = result.nextCursor;
    } while (cursor);
    const projects = saved.map(entry => {
      const mapped = native.get(entry.nativeProjectId);
      if (!mapped || sameProjectRoots(entry.roots, mapped.roots)) return entry;
      return { ...entry, nativeProjectId: null, mappedNativeProjectId: mapped.nativeProjectId,
        nativeRoots: mapped.roots, sidebarStatus: 'root_mismatch' };
    });
    const registeredIds = new Set(projects.map(entry => entry.nativeProjectId));
    return [...projects, ...[...native.values()].filter(entry => !registeredIds.has(entry.nativeProjectId))];
  }

  resolveProject(selector, projects) {
    const key = matchKey(selector);
    const matches = projects.filter(project => projectKeys(project).includes(key));
    if (matches.length !== 1) {
      throw new BridgeError(matches.length ? 'PROJECT_NAME_AMBIGUOUS' : 'PROJECT_NOT_FOUND',
        matches.length ? 'More than one project matches. Use the exact project ID or directory from codex_list_projects.'
          : 'No sidebar project matches. Use codex_list_projects with searchTerm to find its name, directory or ID.');
    }
    return matches[0];
  }

  summarize(thread, state = this.desktopState(), projects = this.projects(state), projectContext) {
    const membership = state['thread-project-assignments']?.[thread.id];
    const project = thread.projectId ? projects.find(p => p.nativeProjectId === thread.projectId)
      : membership?.projectKind === 'local' ? projects.find(p => p.projectId === membership.projectId) : null;
    const cwdProject = !thread.projectId && !membership && thread.cwd && isAbsolute(thread.cwd) && projectContext?.sidebarStatus === 'native_catalog' &&
      projectContext.roots.some(root => cwdKey(root) === cwdKey(thread.cwd)) ? projectContext : null;
    const sidebar = project?.sidebarStatus === 'registered' && {
      desktopProjectId: project.projectId,
      sidebarStatus: membership?.projectKind === 'local' && membership.projectId === project.projectId
        ? 'registered' : 'desktop_catalog_sync'
    };
    return { threadId: thread.id, threadUrl: desktopThreadUrl(thread.id), title: thread.name ?? null, cwd: thread.cwd, status: thread.status?.type,
      ...(thread.status?.activeFlags?.length && { activeFlags: thread.status.activeFlags }),
      workspaceId: project?.workspaceId ?? cwdProject?.workspaceId ?? thread.projectId ?? null,
      projectId: project?.projectId ?? cwdProject?.projectId ?? null,
      nativeProjectId: thread.projectId ?? project?.nativeProjectId ?? null, ...sidebar,
      archived: /[/\\]archived_sessions[/\\]/.test(thread.path ?? '') };
  }

  async nativeThread(threadId) {
    if (!uuid.test(threadId)) throw new BridgeError('INVALID_THREAD_ID', 'Use the exact local Codex chat ID returned by codex_list_threads.');
    const { thread } = await this.rpc('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId) throw new BridgeError('DESKTOP_TARGET_UNVERIFIED', 'The shared desktop did not confirm this exact chat.');
    return thread;
  }

  track(thread) {
    const workspace = this.store.get('SELECT id FROM workspaces WHERE cwd=?', thread.cwd)?.id ?? `cwd:${thread.cwd}`;
    this.store.run('INSERT OR IGNORE INTO workspaces VALUES (?,?)', workspace, thread.cwd);
    this.store.run(`INSERT INTO threads (id,workspace,title,model,created_at) VALUES (?,?,?,'',?)
      ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace,title=excluded.title`, thread.id, workspace, thread.name ?? null, new Date().toISOString());
    return this.summarize(thread);
  }

  async activeTurnId(threadId) {
    const { data } = await this.rpc('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
    return data[0]?.status === 'inProgress' ? data[0].id : null;
  }

  async attach({ threadId, conversationId }) {
    this.agyWatch.check(conversationId, threadId);
    const after = this.cursor();
    const metadata = await this.nativeThread(threadId);
    const thread = this.track(metadata);
    const activeTurnId = thread.status === 'active' ? await this.activeTurnId(threadId) : null;
    if (activeTurnId) {
      this.agyWatch.route(threadId, activeTurnId, conversationId);
      this.recordTurn(threadId, activeTurnId, 'inProgress');
      this.agyWatch.expect(conversationId, threadId, after);
      this.agyWatch.follow(threadId, conversationId);
      this.schedule(threadId);
    }
    return { thread, activeTurnId, after, observation: activeTurnId ? 'current_turn' : 'no_current_turn' };
  }

  schedule(threadId) {
    if (this.closed) return;
    this.dirty.add(threadId);
    if (this.refreshing.has(threadId)) return;
    this.refreshing.add(threadId);
    queueMicrotask(async () => {
      try { while (!this.closed && this.dirty.delete(threadId)) await this.reconcileDaily(threadId); }
      catch (error) {
        if (!this.closed) console.error(`Daily Codex receipt check: ${error.code ?? error.message}`);
        if (!this.codex.info) this.retryConnection();
      }
      finally { this.refreshing.delete(threadId); }
    });
  }

  onEvent(method, args) {
    const threadId = args?.threadId;
    const turn = args?.turn;
    if (threadId && turn?.id && (method === 'turn/started' || (method === 'turn/completed' && terminal.has(turn.status)))) {
      const followed = this.agyWatch.followers(threadId);
      for (const { conversation } of followed) this.agyWatch.route(threadId, turn.id, conversation);
      if (followed.length) this.recordTurn(threadId, turn.id, 'inProgress');
    }
    if (threadId && ['thread/status/changed', 'thread/queue/changed', 'turn/started', 'turn/completed'].includes(method) &&
      (this.hasPendingWork(threadId) || this.agyWatch.followers(threadId).length)) {
      if (method === 'turn/completed' && args.turn?.id && terminal.has(args.turn.status)) {
        const ends = this.nativeEnds.get(threadId) ?? new Map();
        ends.set(args.turn.id, args.turn);
        this.nativeEnds.set(threadId, ends);
      }
      this.schedule(threadId);
    }
    if (method !== 'turn/completed' && threadId && this.hasRoute(threadId, args.turn?.id ?? args.turnId ?? '')) {
      super.onEvent(method, args);
    }
  }

  hasRoute(threadId, turnId) {
    return this.store.get('SELECT 1 FROM daily_routes WHERE thread=? AND turn=?', threadId, turnId);
  }

  hasPendingWork(threadId) {
    return this.store.get(`SELECT 1 FROM daily_queue WHERE thread=? AND turn IS NULL UNION ALL
      SELECT 1 FROM turns WHERE thread=? AND status IN ('inProgress','uncertain') LIMIT 1`, threadId, threadId);
  }

  captureWatchedFeedback(threadId, turnId, output, direct) {
    if (direct) return this.captureNativeFeedbackText(threadId, turnId, output, true);
    // A wrapper can hide the script invocation. Require its emission confirmation
    // and a requested reply already bound to this native thread and turn.
    const emitted = new Set();
    for (const line of output.split(/\r?\n/)) {
      if (!line.includes('emitted_for_native_bridge')) continue;
      let result;
      try { result = JSON.parse(line); } catch { continue; }
      if (result?.ok === true && result.state === 'emitted_for_native_bridge') emitted.add(result.reportId);
    }
    this.captureNativeFeedbackText(threadId, turnId, output, true, (reportId, feedback) =>
      emitted.has(reportId) && !!feedback.replyToRequestId && this.store.get(
        'SELECT 1 FROM daily_queue q JOIN daily_report_requests r ON r.request=q.id WHERE q.id=? AND q.thread=? AND q.turn=?',
        feedback.replyToRequestId, threadId, turnId
      ));
  }

  async followNativeFeedback(threadId) {
    if (this.feedbackWatches.has(threadId)) return this.feedbackWatches.get(threadId);
    const { path } = await this.nativeThread(threadId);
    if (!path || this.closed) return;
    if (this.feedbackWatches.has(threadId)) return this.feedbackWatches.get(threadId);
    const reportError = error => {
      console.error(`Daily Codex feedback observer: ${error.code ?? error.name}`);
      this.feedbackWatches.get(threadId)?.close();
      this.feedbackWatches.delete(threadId);
    };
    try {
      const watcher = watchNativeFeedback(path, (turnId, output, direct) => {
        if (!this.closed && this.hasRoute(threadId, turnId)) this.captureWatchedFeedback(threadId, turnId, output, direct);
      }, reportError);
      this.feedbackWatches.set(threadId, watcher);
      return watcher;
    } catch (error) { reportError(error); }
  }

  onRequest(method, params) {
    if (method === 'item/tool/call' && params.tool === 'bridge_report' && !params.namespace) return super.onRequest(method, params);
    const { threadId, turnId, itemId } = params ?? {};
    if (threadId && turnId && itemId && method.endsWith('/requestApproval') &&
      this.store.get('SELECT 1 FROM daily_routes WHERE thread=? AND turn=?', threadId, turnId)) {
      this.store.event(threadId, turnId, `approval:${itemId}`, 'blocker', {
        summary: `Codex 原会话收到了审批请求。请在桌面打开 ${desktopThreadUrl(threadId)} 处理。`,
        threadUrl: desktopThreadUrl(threadId), activeReport: false, method
      });
    }
    return undefined;
  }

  async reconcileDaily(threadId) {
    const queued = this.store.all('SELECT * FROM daily_queue WHERE thread=? AND turn IS NULL', threadId);
    const tracked = new Set(this.store.all("SELECT id FROM turns WHERE thread=? AND status IN ('inProgress','uncertain')", threadId)
      .map(row => row.id));
    const followers = this.agyWatch.followers(threadId);
    if (!queued.length && !tracked.size && !followers.length) {
      this.nativeEnds.delete(threadId);
      this.feedbackWatches.get(threadId)?.close();
      this.feedbackWatches.delete(threadId);
      return;
    }
    const { data } = await this.historySince(threadId, followers);
    if (this.closed) return;
    for (const turn of data) {
      const inputs = (turn.items ?? []).filter(item => item.type === 'userMessage');
      for (const request of queued.filter(row => inputs.some(item => item.clientId === row.id ||
        (row.marker && messageText(item).startsWith(`${row.marker}\n`))))) {
        this.store.transaction(() => {
          this.store.run('UPDATE daily_queue SET turn=? WHERE id=? AND turn IS NULL', turn.id, request.id);
          this.agyWatch.route(threadId, turn.id, request.conversation);
          this.recordTurn(threadId, turn.id, 'inProgress');
          if (this.agyWatch.check(request.conversation, threadId)) this.agyWatch.follow(threadId, request.conversation);
        });
        tracked.add(turn.id);
        this.store.emit('daily-dispatch', request.id);
        this.store.emit('event', threadId);
      }
    }
    const latest = data[0];
    let nativeStatus;
    if (latest?.status === 'inProgress' && this.agyWatch.followers(threadId).some(({ conversation }) =>
      !this.store.get('SELECT 1 FROM daily_routes WHERE thread=? AND turn=? AND conversation=?', threadId, latest.id, conversation))) {
      nativeStatus = (await this.nativeThread(threadId)).status.type;
    }
    if (this.closed) return;
    const currentFollowers = this.agyWatch.followers(threadId);
    for (const turn of [...data].reverse()) {
      const isLive = turn === latest && nativeStatus === 'active';
      const isConfirmedEnd = turn.status === 'completed' || turn.status === 'failed' ||
        (turn.status === 'interrupted' && turn.completedAt != null);
      if (!isLive && !isConfirmedEnd) continue;
      for (const { conversation, through } of currentFollowers) {
        if (isLive || nativeTurnTime(turn) >= through) {
          this.agyWatch.route(threadId, turn.id, conversation);
          this.recordTurn(threadId, turn.id, 'inProgress');
          tracked.add(turn.id);
        }
      }
    }
    if (!tracked.size) return;
    const watcher = await this.followNativeFeedback(threadId);
    await watcher?.refresh();
    if (this.closed) return;
    const ended = this.nativeEnds.get(threadId);
    const knownTurns = new Map([...data].reverse().map(turn => [turn.id, turn]));
    for (const [id, observed] of ended ?? []) {
      const recorded = knownTurns.get(id);
      knownTurns.set(id, { ...recorded, ...observed, items: recorded?.items?.length ? recorded.items : observed.items });
    }
    let confirmedInterruptions;
    // Persisted history can show an unfinished live turn as interrupted during startup.
    // Wait for native events while the chat is active, then read history again after it settles.
    if ([...knownTurns.values()].some(turn => tracked.has(turn.id) && turn.status === 'interrupted' && turn.completedAt == null && !ended?.has(turn.id))) {
      nativeStatus ??= (await this.nativeThread(threadId)).status.type;
      if (nativeStatus !== 'active') {
        const latest = await this.history(threadId, { limit: 20 });
        confirmedInterruptions = new Map(latest.data.map(turn => [turn.id, turn]));
      }
    }
    if (this.closed) return;
    for (const recorded of knownTurns.values()) {
      if (!tracked.has(recorded.id) || !this.hasRoute(threadId, recorded.id)) continue;
      const nativeEndObserved = !!ended?.has(recorded.id);
      const turn = recorded.status === 'interrupted' && recorded.completedAt == null && !nativeEndObserved
        ? confirmedInterruptions?.get(recorded.id) : recorded;
      if (!turn) continue;
      if (terminal.has(turn.status)) {
        this.store.run("UPDATE turns SET status='uncertain' WHERE thread=? AND id=? AND status='inProgress'", threadId, turn.id);
        this.complete(threadId, turn, true, nativeEndObserved);
        ended?.delete(turn.id);
      } else if (turn.status === 'inProgress') {
        for (const item of turn.items ?? []) this.captureNativeFeedback(threadId, turn.id, item, true);
      }
    }
    if (latest && Number.isFinite(nativeTurnTime(latest))) {
      for (const { conversation, through } of currentFollowers) this.agyWatch.advance(threadId, conversation, through, nativeTurnTime(latest));
    }
    if (watcher && !this.hasPendingWork(threadId)) {
      watcher.close();
      this.feedbackWatches.delete(threadId);
    }
    if (!this.hasPendingWork(threadId)) this.nativeEnds.delete(threadId);
  }

  async historySince(threadId, followers) {
    const from = Math.min(...followers.map(row => row.through));
    const data = [];
    let cursor;
    do {
      const page = await this.history(threadId, { limit: 20, cursor });
      data.push(...page.data);
      cursor = page.nextCursor;
      if (!followers.length || page.data.some(turn => Number.isFinite(nativeTurnTime(turn)) && nativeTurnTime(turn) < from)) break;
    } while (cursor && !this.closed);
    return { data };
  }

  async inboxThread(threadId, cached) {
    try {
      const native = await this.nativeThread(threadId);
      const { data } = await this.rpc('thread/turns/list', { threadId, limit: 1, itemsView: 'summary', sortDirection: 'desc' });
      const thread = this.summarize(native);
      const latest = data[0];
      return { ...cached, ...thread, workspaceId: thread.workspaceId ?? cached.workspaceId, statusSource: 'native',
        activeTurnId: thread.status === 'active' && latest?.status === 'inProgress' ? latest.id : null,
        lastTurn: latest ? { id: latest.id, status: latest.status } : null };
    } catch {
      return { ...cached, statusSource: 'cached' };
    }
  }

  async recoverTurnReceipt(threadId, turnId) {
    const key = `closed:${turnId}`;
    const existing = this.store.get('SELECT seq FROM events WHERE thread=? AND key=?', threadId, key);
    if (existing) return existing.seq;
    let cursor;
    do {
      const page = await this.history(threadId, { limit: 20, cursor });
      const turn = page.data.find(entry => entry.id === turnId);
      if (turn) {
        if (!terminal.has(turn.status) || (turn.status === 'interrupted' && turn.completedAt == null && !turn.error)) {
          throw new BridgeError('TURN_END_UNCONFIRMED', 'The native history does not confirm this turn ended.');
        }
        this.complete(threadId, turn, true, false, true);
        return this.store.get('SELECT seq FROM events WHERE thread=? AND key=?', threadId, key).seq;
      }
      cursor = page.nextCursor;
    } while (cursor && !this.closed);
    throw new BridgeError('TURN_NOT_FOUND', 'The native history does not contain this exact turn in the selected thread.');
  }

  async sendDailyMessage(args) {
    const { threadId, conversationId, requestId, decisionEventId, expectReport } = args;
    try {
      this.agyWatch.check(conversationId);
    } catch (error) {
      if (error.code !== 'DESKTOP_SESSION_UNREGISTERED') throw error;
      this.store.run("UPDATE actions SET state='unsent' WHERE id=?", requestId);
      const suppliedId = uuid.test(conversationId ?? '') ? `Received conversationId=${conversationId}.` : 'The supplied conversationId is missing or malformed.';
      throw new BridgeError(error.code,
        `No message was dispatched. ${suppliedId} Copy the complete conversationId from the current Antigravity hook or its latest codex_wait result. If only registration was missing, retry with the original request ID and identical arguments. If the conversationId changes, use a new request ID.`);
    }
    const native = await this.nativeThread(threadId);
    const thread = this.track(native);
    if (thread.archived) throw new BridgeError('THREAD_ARCHIVED', 'Restore the selected Codex chat before sending.');
    const delivery = args.delivery ?? (thread.status === 'active' ? 'steer' : 'next_turn');
    let expectedTurnId = args.expectedTurnId;
    if (delivery === 'steer') {
      if (!args.delivery && !expectedTurnId) expectedTurnId = await this.activeTurnId(threadId);
      if (thread.status !== 'active' || !expectedTurnId) {
        throw new BridgeError('TURN_MISMATCH', 'The exact active turn could not be confirmed. Read the original chat before sending again.');
      }
    }
    if (delivery === 'next_turn' && thread.status === 'active') throw new BridgeError('TURN_ACTIVE', 'Omit delivery to send directly or use after_turn to wait for the next turn.');
    if (decisionEventId && !this.store.get("SELECT 1 FROM events WHERE seq=? AND thread=? AND kind='decision'", decisionEventId, threadId)) {
      throw new BridgeError('DECISION_NOT_FOUND', 'Use an unresolved decision from the exact selected chat.');
    }
    if (decisionEventId && this.store.get('SELECT 1 FROM resolutions WHERE event=?', decisionEventId)) throw new BridgeError('DECISION_ALREADY_BOUND', 'This decision already has a reply.');
    if (thread.status === 'notLoaded') await this.rpc('thread/resume', { threadId, excludeTurns: true });
    const after = this.cursor();
    const marker = args.purpose === 'coordination'
      ? `[Antigravity request ${createHash('sha256').update(requestId).digest('hex').slice(0, 20)}]`
      : '';
    const decision = decisionEventId ? `\nCoordinator reply to decision #${decisionEventId}. Apply the existing task authorization.` : '';
    const report = expectReport
      ? `The user explicitly requested a reply for ${JSON.stringify(requestId)}. When ready, send one JSON receipt with kind, summary, and replyToRequestId set to that exact ID via ${scriptCommand('daily.mjs')} feedback --native-output REPORT_ID --stdin. Pass stdout through to the exec tool result, including the full AGY_CODEX_FEEDBACK_V1 JSON line. emitted_for_native_bridge does not confirm delivery. Any remaining authorized work should continue after reporting.`
      : '';
    const input = actionInput([
      marker && [marker, this.store.featureEnabled('coordination_context')
        ? coordinationIntro(this.store.reportsFor('routine_reports', threadId), this.store.reportsFor('turn_end_reports', threadId),
          this.store.featureEnabled('turn_interruption_reports')) : '', decision].filter(Boolean).join('\n'),
      report, args.prompt
    ].filter(Boolean).join('\n\n'));
    this.store.transaction(() => {
      this.store.run('INSERT INTO daily_queue (id,thread,conversation,marker,created_at) VALUES (?,?,?,?,?)', requestId, threadId, conversationId, marker, new Date().toISOString());
      if (expectReport) this.store.run('INSERT INTO daily_report_requests VALUES (?)', requestId);
      if (decisionEventId) this.store.run('INSERT INTO resolutions (event,action) VALUES (?,?)', decisionEventId, requestId);
      this.agyWatch.expect(conversationId, threadId, after);
    });
    try {
      if (delivery !== 'after_turn') {
        const message = { threadId, input, clientUserMessageId: requestId };
        const result = delivery === 'steer'
          ? await this.rpc('turn/steer', { ...message, expectedTurnId })
          : await this.rpc('turn/start', message);
        const turnId = result.turnId ?? result.turn?.id;
        if (!turnId || (delivery === 'steer' && turnId !== expectedTurnId)) throw new Error('Codex did not confirm a matching turn. Check the original request before retrying.');
        this.store.transaction(() => {
          this.store.run('UPDATE daily_queue SET turn=? WHERE id=?', turnId, requestId);
          this.agyWatch.route(threadId, turnId, conversationId);
          this.recordTurn(threadId, turnId, 'inProgress');
          this.agyWatch.follow(threadId, conversationId);
        });
        this.store.emit('daily-dispatch', requestId);
        if (expectReport) this.store.emit('event', threadId);
        this.schedule(threadId);
        return { threadId, turnId, after, accepted: true, state: 'accepted', delivery };
      }
      const { queuedSubmission } = await this.rpc('thread/queue/add', { threadId, input, clientUserMessageId: requestId });
      if (!queuedSubmission?.id) throw new Error('Native queue acceptance is uncertain. Check the existing request before retrying.');
      this.store.run('UPDATE daily_queue SET queue_id=? WHERE id=?', queuedSubmission.id, requestId);
      this.schedule(threadId);
      return { threadId, after, accepted: false, state: 'queued', queueId: queuedSubmission.id, delivery };
    } catch (error) {
      if (error.code === 'CODEX_RPC_ERROR' || error instanceof NativeRequestNotSentError) this.store.transaction(() => {
        this.store.run('DELETE FROM daily_queue WHERE id=?', requestId);
        if (expectReport) this.store.run('DELETE FROM daily_report_requests WHERE request=?', requestId);
        if (decisionEventId) this.store.run('DELETE FROM resolutions WHERE event=? AND action=?', decisionEventId, requestId);
      });
      throw error;
    }
  }

  async listChats(args) {
    const state = this.desktopState();
    const saved = this.projects(state);
    const projects = args.workspaceId ? await this.projectCatalog(saved) : saved;
    const project = args.workspaceId ? this.resolveProject(args.workspaceId, projects) : null;
    if (args.activeOnly) return this.listActiveChats(args, state, projects, project);
    if (project) return this.listProjectChats(args, state, projects, project);
    const limit = args.limit ?? 25;
    const result = await this.rpc('thread/list', { archived: args.archived ?? false, limit, cursor: args.cursor,
      searchTerm: args.searchTerm, sourceKinds });
    return { threads: result.data.map(thread => this.summarize(thread, state, projects)), nextCursor: result.nextCursor ?? null };
  }

  async threadMetadata(ids) {
    const threads = [];
    for (let offset = 0; offset < ids.length; offset += 16) {
      const batch = await Promise.all(ids.slice(offset, offset + 16).map(async id => {
        try { return await this.nativeThread(id); }
        catch (error) {
          if (error.code === 'CODEX_RPC_ERROR' && /not found|no rollout|not persisted/i.test(error.message)) return null;
          throw error;
        }
      }));
      threads.push(...batch.filter(Boolean));
    }
    return threads;
  }

  async listActiveChats(args, state, projects, project) {
    const { data } = await this.rpc('thread/loaded/list', {});
    const matches = (await this.threadMetadata(data)).sort(byRecent)
      .map(thread => this.summarize(thread, state, projects, project)).filter(thread => thread.status === 'active' &&
        thread.archived === (args.archived ?? false) && (!project || thread.workspaceId === project.workspaceId) &&
        matchKey(thread.title).includes(matchKey(args.searchTerm)));
    const offset = Number(args.cursor?.match(/^active:(\d+)$/)?.[1] ?? 0);
    if (args.cursor && !/^active:\d+$/.test(args.cursor)) throw new BridgeError('INVALID_CURSOR', 'Use the cursor returned by the active chat listing.');
    const end = offset + (args.limit ?? 25);
    return { project, threads: matches.slice(offset, end), nextCursor: end < matches.length ? `active:${end}` : null };
  }

  async listProjectChats(args, state, projects, project) {
    const limit = args.limit ?? 25;
    const archived = args.archived ?? false;
    let cursor = args.cursor;
    const threads = [];
    let legacyEnd;
    if (!cursor || cursor.startsWith('legacy:')) {
      const offset = Number(cursor?.slice('legacy:'.length) ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new BridgeError('INVALID_CURSOR', 'Use the cursor returned by the project chat listing.');
      const assigned = Object.entries(state['thread-project-assignments'] ?? {})
        .filter(([, value]) => value.projectKind === 'local' && value.projectId === project.projectId).map(([id]) => id);
      const legacy = (await this.threadMetadata(assigned)).filter(thread => !thread.projectId).sort(byRecent)
        .map(thread => this.summarize(thread, state, projects)).filter(thread => thread.archived === archived && matchKey(thread.title).includes(matchKey(args.searchTerm)))
        .sort(activeFirst);
      legacyEnd = offset + limit;
      threads.push(...legacy.slice(offset, legacyEnd));
      if (legacyEnd < legacy.length) return { project, threads, nextCursor: `legacy:${legacyEnd}` };
      cursor = undefined;
    }
    if (!project.nativeProjectId) return { project, threads, nextCursor: null };
    const params = { archived, searchTerm: args.searchTerm, sourceKinds, useStateDbOnly: true };
    if (!cursor?.startsWith('cwd:')) {
      const result = await this.rpc('thread/list', { ...params, projectId: project.nativeProjectId,
        limit: Math.max(1, limit - threads.length), cursor });
      if (threads.length === limit && result.data.length) return { project, threads, nextCursor: `legacy:${legacyEnd}` };
      threads.push(...result.data.map(thread => this.summarize(thread, state, projects)));
      if (result.nextCursor || project.sidebarStatus !== 'native_catalog' || !project.roots.length) {
        return { project, threads: threads.sort(activeFirst), nextCursor: result.nextCursor ?? null };
      }
      cursor = 'cwd:';
    }
    if (project.sidebarStatus !== 'native_catalog' || !project.roots.length) {
      throw new BridgeError('INVALID_CURSOR', 'Use the cursor returned by this project chat listing.');
    }
    let rootCursor = cursor.slice('cwd:'.length) || undefined;
    do {
      const remaining = limit - threads.length;
      const result = await this.rpc('thread/list', { ...params, cwd: project.roots,
        limit: remaining || limit, cursor: rootCursor });
      const matches = result.data.filter(thread => !thread.projectId && !state['thread-project-assignments']?.[thread.id])
        .map(thread => this.summarize(thread, state, projects, project))
        .filter(thread => thread.workspaceId === project.workspaceId);
      if (!remaining && matches.length) return { project, threads: threads.sort(activeFirst), nextCursor: `cwd:${rootCursor ?? ''}` };
      threads.push(...matches);
      rootCursor = result.nextCursor;
      if (rootCursor && threads.length === limit && remaining) {
        return { project, threads: threads.sort(activeFirst), nextCursor: `cwd:${rootCursor}` };
      }
    } while (rootCursor);
    return { project, threads: threads.sort(activeFirst), nextCursor: null };
  }

  listAgyListeners() {
    return [...this.agyWatch.listeners(), ...this.desktop.listeners()];
  }

  sendAgyMessage({ conversationId, requestId, text, attention }) {
    const listener = this.listAgyListeners().find(entry => entry.conversationId === conversationId);
    if (!listener) throw new BridgeError('AGY_LISTENER_INACTIVE', 'The selected conversation has no active background wait or Sidecar delivery path.');
    const event = this.store.transaction(() => {
      const event = this.store.event(listener.threadId, null, `agy-message:${requestId}`, 'agy_message', {
        summary: text, source: 'codex_bridge_message', activeReport: false, ...(attention && { attention })
      });
      this.store.run('INSERT INTO daily_messages (event,request,conversation,path) VALUES (?,?,?,?)', event.eventId, requestId, conversationId, listener.path);
      return event;
    });
    const state = this.store.reportingMode() === 'direction_only' && !attention ? 'retained_in_inbox' : 'accepted';
    return { conversationId, eventId: event.eventId, path: listener.path, state };
  }

  messageStatus(requestId) {
    const row = this.store.get(`SELECT m.event AS eventId,m.conversation AS conversationId,m.path,m.returned,d.state,
      CASE WHEN ${dailyReceiptWakeFilter} THEN 1 ELSE 0 END AS wakeEligible
      FROM daily_messages m JOIN events e ON e.seq=m.event
      LEFT JOIN push_deliveries d ON d.event=m.event WHERE m.request=?`, requestId);
    if (!row) throw new BridgeError('AGY_MESSAGE_NOT_FOUND', 'Use the original Antigravity message request ID.');
    const { returned, state, wakeEligible, ...message } = row;
    if (returned) return { requestId, ...message, state: 'returned_to_waiter' };
    if (!wakeEligible && (!state || state === 'skipped')) return { requestId, ...message, state: 'retained_in_inbox' };
    return { requestId, ...message, state: state ?? 'accepted' };
  }

  messageReturned(conversationId, event) {
    if (event?.kind === 'agy_message') this.store.run('UPDATE daily_messages SET returned=1 WHERE event=? AND conversation=?', event.eventId, conversationId);
  }

  async invoke(name, args, signal) {
    if (specs.has(name)) validate(specs.get(name), args);
    const { threadId, conversationId } = args;
    switch (name) {
      case 'agy_list_listeners': return { listeners: this.listAgyListeners(), reportingMode: this.store.reportingMode(), features: this.store.features };
      case 'agy_send_message': return this.action(name, args, () => this.sendAgyMessage(args));
      case 'agy_message_status': return this.messageStatus(args.requestId);
      case 'bridge_reporting_mode':
        validate({ type: 'object', properties: { mode: { enum: ['normal', 'direction_only', 'critical_only'] } }, additionalProperties: false }, args);
        return { reportingMode: args.mode ? this.store.setReportingMode(args.mode) : this.store.reportingMode() };
      case 'agy_watch_status':
        return { watches: this.agyWatch.status(conversationId), reportingMode: this.store.reportingMode(), features: this.store.features };
      case 'agy_watch_pre_reminder':
        return { missing: this.agyWatch.guard(conversationId, true) };
      case 'bridge_status':
        await this.connectDaily();
        return { backend: 'existing_shared_codex_desktop', desktopTransport: this.desktopTransport,
          scope: 'all_local_codex_for_antigravity', ready: true, defaultDelivery: 'direct', reportingMode: this.store.reportingMode() };
      case 'codex_list_projects': {
        const term = matchKey(args.searchTerm);
        const projects = (await this.projectCatalog()).filter(project => projectKeys(project).some(value => value.includes(term)));
        return { projects, nextCursor: null };
      }
      case 'codex_list_threads': return this.listChats(args);
      case 'codex_read_thread': {
        const thread = this.summarize(await this.nativeThread(threadId));
        const result = await this.history(threadId, args);
        return { thread, nextCursor: result.nextCursor ?? null, turns: result.data.map(turn => ({ turnId: turn.id, status: turn.status,
          messages: (turn.items ?? []).flatMap(item => item.type === 'userMessage' ? [{ role: 'user', text: clip(messageText(item)) }]
            : item.type === 'agentMessage' ? [{ role: 'assistant', phase: item.phase, text: clip(item.text) }] : []) })) };
      }
      case 'codex_read_items':
        await this.nativeThread(threadId);
        return this.rpc('thread/items/list', { threadId, turnId: args.turnId, cursor: args.cursor, limit: args.limit ?? 10 });
      case 'codex_attach_thread': return this.action(name, args, () => this.attach(args));
      case 'codex_send_message':
        // The queue row is committed before any native send. No row means an old started action is safe to retry.
        return this.action(name, args, () => this.serial(threadId, () => this.sendDailyMessage(args)),
          () => !this.store.get('SELECT 1 FROM daily_queue WHERE id = ?', args.requestId));
      case 'codex_wait_dispatch': {
        const status = () => {
          if (!this.store.featureEnabled('codex_wait_dispatch')) return;
          const row = this.store.get('SELECT * FROM daily_queue WHERE id=?', args.requestId);
          if (!row) throw new BridgeError('DISPATCH_NOT_FOUND', 'Use the original daily request ID.');
          return row.turn && { requestId: row.id, threadId: row.thread, turnId: row.turn, accepted: true, state: 'accepted' };
        };
        const row = this.store.get('SELECT thread FROM daily_queue WHERE id=?', args.requestId);
        if (row) this.schedule(row.thread);
        return this.store.onUpdate('daily-dispatch', status, signal ?? new AbortController().signal, id => !id || id === args.requestId);
      }
      case 'codex_wait':
        if (!conversationId) {
          args.threadIds.forEach(id => this.receiptThread(id));
          return this.store.wait(args.threadIds, args.after ?? 0, signal ?? new AbortController().signal,
            `${dailyReceiptWakeFilter} AND ${dailyReplyTarget} IS NULL`);
        }
        for (const id of args.threadIds) this.schedule(id);
        return super.invoke(name, args, signal);
      case 'codex_recover_thread':
        this.thread(threadId);
        if (args.turnId) return { eventId: await this.recoverTurnReceipt(threadId, args.turnId), threadId, turnId: args.turnId, replayed: false };
        await this.reconcileDaily(threadId);
        return { thread: this.receiptThread(threadId), pendingRequests: this.store.all('SELECT id AS requestId,queue_id AS queueId FROM daily_queue WHERE thread=? AND turn IS NULL', threadId), replayed: false };
      case 'codex_pause_receipt_watch': {
        const result = await super.invoke(name, args, signal);
        this.agyWatch.unfollowIfDisabled(threadId, conversationId);
        return result;
      }
      case 'codex_bind_desktop':
        this.agyWatch.check(conversationId, threadId);
        if (args.enabled && this.agyWatch.active.has(`${conversationId}/${threadId}`)) throw new BridgeError('AGY_WAIT_ALREADY_ACTIVE', 'Close this conversation’s background wait before enabling Sidecar notices.');
        this.thread(threadId);
        return this.action(name, args, () => {
          const result = this.desktop.bind(args);
          if (args.enabled) {
            this.agyWatch.follow(threadId, conversationId);
            this.schedule(threadId);
          } else this.agyWatch.unfollowIfDisabled(threadId, conversationId);
          return result;
        });
      case 'codex_inbox': {
        if (!threadId && !args.eventId) return { threads: this.store.all('SELECT * FROM threads ORDER BY rowid DESC LIMIT 50')
          .map(row => ({ ...this.describe(row), statusSource: 'cached' })) };
        const result = await super.invoke(name, args, signal);
        const thread = args.eventId ? { ...result.thread, statusSource: 'cached' } : await this.inboxThread(threadId, result.thread);
        return { ...result, thread };
      }
      case 'codex_create_thread': return this.action(name, args, () => this.createDaily(args));
      case 'codex_rename_thread': return this.action(name, args, async () => {
        await this.nativeThread(threadId);
        await this.rpc('thread/name/set', { threadId, name: args.title });
        return { thread: this.summarize(await this.nativeThread(threadId)) };
      });
      case 'codex_archive_thread': return this.action(name, args, async () => {
        const thread = await this.nativeThread(threadId);
        if (thread.status.type === 'active') throw new BridgeError('TURN_ACTIVE', 'The selected chat is still active.');
        await this.rpc(args.archived ? 'thread/archive' : 'thread/unarchive', { threadId });
        return { threadId, archived: args.archived };
      });
      case 'codex_set_model': return this.action(name, args, async () => {
        const model = await this.selectModel(args.model, args.effort);
        const thread = await this.nativeThread(threadId);
        if (thread.status.type === 'notLoaded') await this.rpc('thread/resume', { threadId, excludeTurns: true });
        await this.rpc('thread/settings/update', { threadId, model, effort: args.effort ?? null });
        return { threadId, model, effort: args.effort ?? null, effective: 'next_turn' };
      });
      case 'codex_fork_thread': return this.action(name, args, async () => {
        await this.nativeThread(threadId);
        const { thread } = await this.rpc('thread/fork', { threadId, excludeTurns: true, deferGoalContinuation: true });
        await this.rpc('thread/name/set', { threadId: thread.id, name: args.title });
        return { sourceThreadId: threadId, thread: this.summarize(await this.nativeThread(thread.id)) };
      });
      case 'codex_interrupt_turn': return this.action(name, args, async () => {
        await this.nativeThread(threadId);
        await this.rpc('turn/interrupt', { threadId, turnId: args.turnId });
        return { threadId, turnId: args.turnId, accepted: true };
      });
      case 'codex_create_project': return this.action(name, args, async () => {
        if (args.cwd && !isAbsolute(args.cwd)) throw new BridgeError('PROJECT_PATH_INVALID', 'Specify an existing absolute folder path.');
        const cwd = args.cwd ? realpathSync(args.cwd) : this.workspaceCreate(args.name).workspace.cwd;
        if (!statSync(cwd).isDirectory()) throw new BridgeError('PROJECT_PATH_INVALID', 'The Codex project path must be a folder.');
        const existing = (await this.projectCatalog()).find(p => p.roots.length === 1 && sameProjectRoots(p.roots, [cwd]));
        if (existing) return { workspace: existing, created: false, readyToDispatch: !!existing.nativeProjectId };
        const { project } = await this.rpc('project/create', { name: args.name, roots: [{ path: cwd }], idempotencyKey: args.requestId });
        const workspace = this.projects().find(p => p.nativeProjectId === project.id) ?? this.nativeProject(project);
        if (realpathSync(workspace.cwd) !== cwd) throw new BridgeError('DESKTOP_PROJECT_ROOT_MISMATCH', 'The native project resolved to a different folder.');
        return { workspace, created: true, readyToDispatch: true };
      });
      default: return super.invoke(name, args, signal);
    }
  }

  async startDailyThread(args) {
    const saved = this.projects().find(p => p.workspaceId === args.workspaceId || p.nativeProjectId === args.workspaceId);
    if (saved && !saved.nativeProjectId) throw new BridgeError('DESKTOP_PROJECT_REQUIRED', 'The desktop project does not have a known native ID.');
    const { project: native } = await this.rpc('project/read', { projectId: saved?.nativeProjectId ?? args.workspaceId });
    const project = saved ?? this.nativeProject(native);
    const nativeRoots = native.roots.map(root => root.path);
    if (nativeRoots.length !== 1 || project.roots.length !== 1 || !sameProjectRoots(project.roots, nativeRoots)) {
      throw new BridgeError('DESKTOP_PROJECT_ROOT_MISMATCH',
        `Sidebar roots: ${project.roots.join(', ')}. Native roots: ${nativeRoots.join(', ')}. No chat was created. Align the desktop project before retrying with the same request ID and arguments.`);
    }
    const model = await this.selectModel(args.model ?? 'gpt-6.2-sol', args.effort);
    const { thread } = await this.rpc('thread/start', { cwd: project.cwd, projectId: project.nativeProjectId, model });
    return { thread, project, model };
  }

  async createDaily(args) {
    if (args.prompt || args.conversationId) this.agyWatch.check(args.conversationId);
    const { thread, project, model } = await this.startDailyThread(args).catch(error => {
      // Only reset before a native chat could have been created. The rest of the
      // operation must keep the request reserved if a chat already exists.
      if (error instanceof NativeRequestNotSentError || error.code === 'DESKTOP_PROJECT_ROOT_MISMATCH') {
        this.store.run("UPDATE actions SET state = 'unsent' WHERE id = ?", args.requestId);
      }
      throw error;
    });
    if (thread.projectId !== project.nativeProjectId || realpathSync(thread.cwd) !== realpathSync(project.cwd)) {
      throw new BridgeError('DESKTOP_TARGET_UNVERIFIED', 'The created Codex chat did not confirm the requested project and directory.');
    }
    await this.rpc('thread/name/set', { threadId: thread.id, name: args.title });
    if (args.effort) await this.rpc('thread/settings/update', { threadId: thread.id, model, effort: args.effort });
    const created = this.track({ ...thread, name: args.title });
    if (!args.prompt) return { thread: created, threadId: thread.id, state: 'created' };
    return { thread: created, ...await this.sendDailyMessage({ ...args, threadId: thread.id }) };
  }
}
