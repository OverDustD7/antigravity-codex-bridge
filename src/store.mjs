import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { threadReportSwitches } from './features.mjs';

const baseReceiptWakeFilter = "kind <> 'transport_error' AND coalesce(json_extract(body, '$.silent'), 0) = 0";
export const dailyReplyTarget = `(SELECT q.conversation FROM daily_queue q JOIN daily_report_requests r ON r.request=q.id
  WHERE q.id=json_extract(e.body,'$.replyToRequestId') AND q.thread=e.thread AND q.turn=e.turn)`;
const isTurnEnd = "kind IN ('turn_completed', 'turn_fallback', 'turn_error')";
const turnEndAllowed = `NOT EXISTS (
  SELECT 1 FROM daily_reporting WHERE turn_ends_disabled=1 OR e.seq <= turn_ends_manual_through
)`;
const isAbnormalEnd = `(${isTurnEnd}) AND (
  json_extract(body, '$.status') IN ('interrupted', 'failed')
  OR (kind='turn_error' AND json_extract(body, '$.status') IS NULL)
)`;
const reportAllowed = name => `feature_enabled('${name}') AND e.seq > coalesce(
  (SELECT manual_through FROM report_switch_history WHERE name='${name}'), 0)`;
const routineAllowed = 'NOT EXISTS (SELECT 1 FROM daily_reporting WHERE direction_only=1 OR e.seq <= manual_through)';
const scopedAllowed = name => `EXISTS (SELECT 1 FROM report_thread_overrides r WHERE r.feature='${name}' AND r.thread=e.thread AND e.seq>r.manual_through)`;
const scopedMilestoneAllowed = `(kind='milestone' AND coalesce(json_extract(body, '$.activeReport'), 0)=1 AND ${scopedAllowed('routine_reports')})`;
const scopedCompletedAllowed = `(json_extract(body, '$.status')='completed' AND ${scopedAllowed('turn_end_reports')})`;
const reportWakeFilter = (requested) => `${baseReceiptWakeFilter} AND (
  CASE
    WHEN ${isAbnormalEnd} AND EXISTS (SELECT 1 FROM report_switch_history WHERE name='turn_interruption_reports')
      THEN ${reportAllowed('turn_interruption_reports')}
    WHEN ${isTurnEnd} THEN ${turnEndAllowed}${requested ? ` OR ${scopedCompletedAllowed}` : ''}
    WHEN coalesce(json_extract(body, '$.activeReport'), 0)=1 AND NOT (${reportAllowed('codex_feedback')}) THEN 0
    ${requested ? `WHEN ${dailyReplyTarget} IS NOT NULL THEN ${reportAllowed('requested_reports')}` : ''}
    WHEN kind='decision' OR (kind='agy_message' AND json_extract(body, '$.attention')='course_correction') THEN ${reportAllowed('decision_reports')}
    WHEN kind='blocker' OR (kind='agy_message' AND json_extract(body, '$.attention')='blocker') THEN ${reportAllowed('blocker_reports')}
    WHEN kind='writing_request' THEN ${reportAllowed('writing_handoffs')}
    WHEN kind='final' THEN ${reportAllowed('final_reports')}
    ELSE ${routineAllowed}${requested ? ` OR ${scopedMilestoneAllowed}` : ''}
  END
)`;
export const receiptWakeFilter = reportWakeFilter(false);
export const dailyReceiptWakeFilter = reportWakeFilter(true);

// A requested reply can fall back to the same turn's final output for its requester.
// The ordinary ending policy still applies to every other listener.
export const dailyReceiptWakeFor = conversation => `(${dailyReceiptWakeFilter} OR (
  ${baseReceiptWakeFilter} AND (${isTurnEnd}) AND json_extract(e.body,'$.status')='completed'
  AND ${reportAllowed('requested_reports')}
  AND EXISTS (
    SELECT 1 FROM daily_queue q JOIN daily_report_requests r ON r.request=q.id
    WHERE q.thread=e.thread AND q.turn=e.turn AND q.conversation=${conversation}
    AND NOT EXISTS (
      SELECT 1 FROM events reply
      WHERE reply.thread=e.thread AND reply.turn=e.turn
        AND json_extract(reply.body,'$.activeReport')=1
        AND json_extract(reply.body,'$.replyToRequestId')=q.id
    )
  )
))`;

export class Store extends EventEmitter {
  constructor(path) {
    super();
    this.setMaxListeners(0);
    this.db = new DatabaseSync(path);
    this.db.function('feature_enabled', name => Number(this.featureEnabled(name)));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT, model TEXT NOT NULL,
        archived INTEGER DEFAULT 0, created_at TEXT NOT NULL, effort TEXT
      );
      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL, state TEXT NOT NULL, result TEXT
      );
      CREATE TABLE IF NOT EXISTS turns (
        thread TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, final_text TEXT,
        PRIMARY KEY (thread, id)
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, turn TEXT, key TEXT NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL,
        UNIQUE (thread, key)
      );
      CREATE INDEX IF NOT EXISTS events_by_thread ON events (thread, seq);
      CREATE TABLE IF NOT EXISTS resolutions (
        event INTEGER PRIMARY KEY, action TEXT NOT NULL, receipt TEXT
      );
      CREATE TABLE IF NOT EXISTS desktop_sessions (id TEXT PRIMARY KEY, registered_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agy_receipt_watches (
        thread TEXT PRIMARY KEY, conversation TEXT NOT NULL, cursor INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, reminded INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS agy_watch_by_conversation ON agy_receipt_watches (conversation, enabled);
      CREATE TABLE IF NOT EXISTS push_targets (thread TEXT PRIMARY KEY, conversation TEXT NOT NULL, cursor INTEGER NOT NULL, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS push_deliveries (event INTEGER PRIMARY KEY, conversation TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS daily_reporting (
        id INTEGER PRIMARY KEY CHECK (id=1), direction_only INTEGER NOT NULL, manual_through INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_switch_history (
        name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, manual_through INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_thread_overrides (
        feature TEXT NOT NULL, thread TEXT NOT NULL, manual_through INTEGER NOT NULL, PRIMARY KEY (feature,thread)
      );
    `);
    this.transaction(() => {
      const columns = this.all('PRAGMA table_info(daily_reporting)').map(column => column.name);
      if (!columns.includes('turn_ends_disabled')) this.db.exec('ALTER TABLE daily_reporting ADD COLUMN turn_ends_disabled INTEGER NOT NULL DEFAULT 0');
      if (!columns.includes('turn_ends_manual_through')) this.db.exec('ALTER TABLE daily_reporting ADD COLUMN turn_ends_manual_through INTEGER NOT NULL DEFAULT 0');
    });
  }

  get(sql, ...values) { return this.db.prepare(sql).get(...values); }
  all(sql, ...values) { return this.db.prepare(sql).all(...values); }
  run(sql, ...values) { return this.db.prepare(sql).run(...values); }

  event(thread, turn, key, kind, body) {
    const at = new Date().toISOString();
    const { lastInsertRowid, changes } = this.run(
      'INSERT OR IGNORE INTO events (thread, turn, key, kind, body, at) VALUES (?, ?, ?, ?, ?, ?)',
      thread, turn, key, kind, JSON.stringify(body), at
    );
    if (!changes) return { eventId: this.get('SELECT seq FROM events WHERE thread = ? AND key = ?', thread, key).seq, duplicate: true };
    if (kind !== 'transport_error' && !body.silent) queueMicrotask(() => this.emit('event', thread));
    return { eventId: Number(lastInsertRowid), duplicate: false };
  }

  eventRecord(row) {
    return { eventId: row.seq, threadId: row.thread, turnId: row.turn, kind: row.kind, at: row.at, ...JSON.parse(row.body) };
  }

  events(threads, after, limit, wakeFilter = '') {
    return this.all(`SELECT e.* FROM events e WHERE seq > ? AND thread IN (${threads.map(() => '?').join(',')})
      ${wakeFilter ? `AND ${wakeFilter}` : ''} ORDER BY seq LIMIT ?`,
      after, ...threads, limit).map(row => this.eventRecord(row));
  }

  featureEnabled(name) { return this.features?.[name] !== false; }

  wait(threads, after, signal, wakeFilter = receiptWakeFilter, feature = 'codex_wait') {
    return this.onUpdate('event', () => {
      if (!this.featureEnabled(feature)) return;
      const event = this.events(threads, after, 1, wakeFilter)[0];
      return event && { event, nextCursor: event.eventId };
    }, signal, thread => !thread || threads.includes(thread));
  }

  reportingMode() {
    const row = this.get('SELECT direction_only, turn_ends_disabled FROM daily_reporting WHERE id=1');
    if (row?.direction_only && row.turn_ends_disabled) return 'critical_only';
    return row?.direction_only ? 'direction_only' : 'normal';
  }

  reportsFor(feature, threadId) {
    const global = feature === 'routine_reports' ? this.reportingMode() === 'normal' : this.featureEnabled(feature);
    return global || !!this.get('SELECT 1 FROM report_thread_overrides WHERE feature=? AND thread=?', feature, threadId);
  }

  setReportingMode(mode) {
    this.setReportingSwitches(mode === 'normal', mode !== 'critical_only');
    return this.reportingMode();
  }

  setReportingSwitches(routineReports, turnEndReports) {
    const routineOff = Number(!routineReports);
    const endsOff = Number(!turnEndReports);
    this.transaction(() => {
      const previous = this.get('SELECT * FROM daily_reporting WHERE id=1');
      const routineChanged = (previous?.direction_only ?? 0) !== routineOff;
      const endsChanged = (previous?.turn_ends_disabled ?? 0) !== endsOff;
      if (!routineChanged && !endsChanged) return;
      const cursor = this.get('SELECT coalesce(max(seq),0) AS seq FROM events').seq;
      this.run(`INSERT INTO daily_reporting (id,direction_only,manual_through,turn_ends_disabled,turn_ends_manual_through)
        VALUES (1,?,?,?,?)
        ON CONFLICT (id) DO UPDATE SET direction_only=excluded.direction_only,manual_through=excluded.manual_through,
          turn_ends_disabled=excluded.turn_ends_disabled,turn_ends_manual_through=excluded.turn_ends_manual_through`,
        routineOff, routineChanged ? cursor : previous?.manual_through ?? 0,
        endsOff, endsChanged ? cursor : previous?.turn_ends_manual_through ?? 0);
    });
  }

  applyFeatureSwitches(switches) {
    const legacy = this.get('SELECT turn_ends_disabled,turn_ends_manual_through FROM daily_reporting WHERE id=1');
    this.setReportingSwitches(switches.routine_reports, switches.turn_end_reports);
    this.transaction(() => {
      const cursor = this.get('SELECT coalesce(max(seq),0) AS seq FROM events').seq;
      for (const [feature, key] of Object.entries(threadReportSwitches)) {
        const threads = switches[key] ?? [];
        this.run('DELETE FROM report_thread_overrides WHERE feature=? AND thread NOT IN (SELECT value FROM json_each(?))', feature, JSON.stringify(threads));
        for (const thread of threads) this.run('INSERT OR IGNORE INTO report_thread_overrides VALUES (?,?,?)', feature, thread, cursor);
      }
      // The old end switch covered both kinds of endings. Carry its cutoff into the separate interruption switch.
      this.run(`INSERT OR IGNORE INTO report_switch_history (name,enabled,manual_through)
        VALUES ('turn_interruption_reports',?,?)`, Number(!legacy?.turn_ends_disabled), legacy?.turn_ends_manual_through ?? 0);
      for (const name of ['turn_interruption_reports', 'decision_reports', 'blocker_reports', 'requested_reports',
        'writing_handoffs', 'final_reports', 'codex_feedback']) {
        const enabled = Number(switches[name] !== false);
        if ((this.get('SELECT enabled FROM report_switch_history WHERE name=?', name)?.enabled ?? 1) === enabled) continue;
        this.run(`INSERT INTO report_switch_history (name,enabled,manual_through) VALUES (?,?,?)
          ON CONFLICT (name) DO UPDATE SET enabled=excluded.enabled,manual_through=excluded.manual_through`, name, enabled, cursor);
      }
    });
    this.features = switches;
  }

  onUpdate(channel, read, signal, matches = () => true) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', abort);
        this.off(channel, check);
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      const check = value => {
        if (!matches(value)) return;
        try {
          const result = read();
          if (result) { cleanup(); resolve(result); }
        } catch (error) { cleanup(); reject(error); }
      };
      this.on(channel, check);
      signal.addEventListener('abort', abort, { once: true });
      check();
    });
  }

  transaction(task) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
