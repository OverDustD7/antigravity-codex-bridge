import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runtime } from './config.mjs';

const transcriptLimit = 1024 * 1024;
const bridgeWait = /^mcp_(?:codex-daily|codex-bridge|codex-conversation-bridge)_coordinator_codex_wait(?:_dispatch)?$/;
const waitCommand = /^\s*(?:&\s+)?node(?:\.exe)?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+(.*)$/i;

function isBridgeWait(call) {
  if (bridgeWait.test(call.name)) return true;
  if (call.name !== 'run_command' || typeof call.args?.CommandLine !== 'string') return false;
  const command = call.args.CommandLine.match(waitCommand);
  if (!command) return false;
  const script = basename(command[1] ?? command[2] ?? command[3]).toLowerCase();
  return script === 'agy-receipt-wait.mjs' || (script === 'daily.mjs' && /^wait\s/.test(command[4]));
}

function readTranscriptTail(path) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return '';
    const size = Math.min(stat.size, transcriptLimit);
    const buffer = Buffer.alloc(size);
    const offset = stat.size - size;
    const read = readSync(fd, buffer, 0, size, offset);
    const text = buffer.toString('utf8', 0, read);
    return offset ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function latestBackgroundReply(tail) {
  const steps = new Map();
  for (const line of tail.split('\n')) {
    try {
      const step = JSON.parse(line);
      if (Number.isSafeInteger(step?.step_index)) steps.set(step.step_index, step);
    } catch { /* The host may still be writing the last line. */ }
  }
  const recent = [...steps.values()].sort((a, b) => b.step_index - a.step_index);
  const lastInput = recent.findIndex(step => step.type === 'USER_INPUT');
  const replies = (lastInput < 0 ? recent : recent.slice(0, lastInput))
    .filter(step => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' && step.status === 'DONE');
  for (const step of replies) {
    const wait = step.tool_calls?.findLastIndex((call, index) => {
      const result = steps.get(step.step_index + index + 1);
      return result?.type === 'GENERIC' && result.status === 'RUNNING' && isBridgeWait(call);
    }) ?? -1;
    const started = Date.parse(step.created_at);
    if (wait >= 0 && Number.isFinite(started)) {
      const visible = replies.find(reply => typeof reply.content === 'string' && reply.content.trim());
      const preview = visible?.content.replace(/\s+/g, ' ').replace(/[\x00-\x1f]/g, '').trim() ?? '';
      const chars = Array.from(preview);
      const body = chars.length > 180 ? chars.slice(0, 179).join('') + '…' : preview;
      return { started, step: step.step_index + wait + 1, body: body || '已在后台等待 Codex 回执，本轮没有可预览的回复。' };
    }
  }
}

const showToast = String.raw`
$ErrorActionPreference = "Stop"
$utf8 = [Text.Encoding]::UTF8
$reader = New-Object IO.StreamReader ([Console]::OpenStandardInput()), $utf8
$data = $reader.ReadToEnd() | ConvertFrom-Json
$null = [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]
$null = [Windows.UI.Notifications.ToastNotification,Windows.UI.Notifications,ContentType=WindowsRuntime]
$xml = [Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]::new()
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text/><text/></binding></visual></toast>")
$text = $xml.GetElementsByTagName("text")
$null = $text.Item(0).AppendChild($xml.CreateTextNode($data.title))
$null = $text.Item(1).AppendChild($xml.CreateTextNode($data.body))
$notice = [Windows.UI.Notifications.ToastNotification]::new($xml)
$notice.Tag = $data.tag
$notice.Group = "CodexBridgeWait"
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("electron.app.Antigravity")
if ($notifier.Setting -ne "Enabled") { exit 2 }
$notifier.Show($notice)
`;

function windowsToast(notice) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(showToast, 'utf16le').toString('base64')], {
    input: JSON.stringify(notice), encoding: 'utf8', windowsHide: true, timeout: 4500
  });
  return result.status === 0;
}

export function notifyBackgroundWait({ conversationId, transcriptPath, fullyIdle, terminationReason },
  { stateDirectory = runtime, send = windowsToast } = {}) {
  if (process.platform !== 'win32' || fullyIdle !== false || terminationReason !== 'model_stop' ||
    typeof conversationId !== 'string' || typeof transcriptPath !== 'string') return false;
  const path = transcriptPath.replace(/^~[/\\]/, homedir() + sep);
  if (!isAbsolute(path) || basename(path) !== 'transcript.jsonl' ||
    !resolve(path).split(sep).includes(conversationId)) return false;
  const reply = latestBackgroundReply(readTranscriptTail(path));
  if (!reply) return false;

  mkdirSync(stateDirectory, { recursive: true });
  const db = new DatabaseSync(join(stateDirectory, 'agy-wait-notices.sqlite'), { timeout: 500 });
  try {
    db.exec('CREATE TABLE IF NOT EXISTS notices (conversation TEXT PRIMARY KEY, started INTEGER NOT NULL, step INTEGER NOT NULL)');
    const claimed = db.prepare(`INSERT INTO notices VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET
      started=excluded.started,step=excluded.step WHERE excluded.started > notices.started OR
      (excluded.started=notices.started AND excluded.step > notices.step)`)
      .run(conversationId, reply.started, reply.step).changes;
    if (!claimed) return false;
    const tag = createHash('sha256').update(JSON.stringify([conversationId, reply.started, reply.step])).digest('hex').slice(0, 16);
    if (send({ title: 'Antigravity · 后台等待 Codex', body: reply.body, tag })) return true;
    db.prepare('DELETE FROM notices WHERE conversation=? AND started=? AND step=?').run(conversationId, reply.started, reply.step);
    return false;
  } finally {
    db.close();
  }
}
