import { readFileSync } from 'node:fs';
import { invoke, upgradeDormantBridge } from './client.mjs';
import { isBridgeProject } from './desktop.mjs';
import { daily, scriptCommand } from './config.mjs';
import { readSwitches } from './features.mjs';
import { antigravityCadence } from './protocol.mjs';
import { notifyBackgroundWait } from './agy-wait-notice.mjs';

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const { conversationId, workspacePaths, fullyIdle, terminationReason } = event;
  const phase = process.argv[2];
  const checkAtStop = phase === 'stop';
  const features = readSwitches();
  const restoreWaits = features.automatic_watch_restore && features.codex_wait;
  const request = (name, args) => invoke(name, args, AbortSignal.timeout(8000));
  const command = scriptCommand(daily ? 'daily.mjs' : 'agy-receipt-wait.mjs');
  const resume = ({ threadId, cursor }) => daily
    ? `在当前聊天用协作桥的后台 codex_wait，参数 ${JSON.stringify({ threadIds: [threadId], after: cursor, conversationId })}。如果 MCP 重载、报 EOF 或工具暂时不可用，用当前聊天的内置 run_command 以 WaitMsBeforeAsync=500 转到后台执行 ${command} wait ${threadId} ${cursor} ${conversationId}。两条入口只开一条。`
    : `用当前聊天的 run_command 从游标 ${cursor} 启动 ${command} ${threadId} ${cursor} ${conversationId}。如果已成功处理更新的回执，可沿用该回执游标。`;
  if (!daily && (workspacePaths?.length !== 1 || !isBridgeProject(workspacePaths[0]))) {
    console.log('{}');
  } else if (checkAtStop) {
    if (!fullyIdle || terminationReason !== 'model_stop') {
      if (daily && features.wait_reply_notification) {
        try { notifyBackgroundWait(event); }
        catch (error) { console.error(`Antigravity wait notification: ${error.code ?? 'NOTICE_FAILED'}`); }
      }
      console.log('{"decision":"stop"}');
    } else if (restoreWaits) {
      const result = await request('agy_watch_guard', { conversationId });
      const missing = result.missing ?? [];
      console.log(JSON.stringify(missing.length ? {
        decision: 'continue',
        reason: `项目检查发现应续接的回执等待没有启动。${missing.map(resume).join('\n')}如用户已要求结束协作，改用 codex_pause_receipt_watch。`
      } : { decision: 'stop' }));
    } else console.log('{"decision":"stop"}');
  } else {
    if (daily) await upgradeDormantBridge().catch(error => console.error(error.message));
    const result = await request('agy_register_session', { conversationId, workspacePaths });
    const lines = [];
    const status = result.ok && (result.created || (!daily && restoreWaits))
      ? await request('agy_watch_status', { conversationId }) : {};
    if (result.ok && result.created) {
      lines.push(
        `当前 ${daily ? '日常协作' : '桥接项目'}的 Antigravity 会话编号为 ${conversationId}。派工与回执等待沿用这个编号。`,
        (status.features?.routine_reports ?? (status.reportingMode === undefined || status.reportingMode === 'normal'))
          ? antigravityCadence : '例行阶段汇报全局关闭，按会话例外和各类回执开关处理。',
        (status.features?.turn_end_reports ?? status.reportingMode !== 'critical_only')
          ? '' : '正常结束回执默认留在收件箱，按会话例外可唤醒。',
        (status.features?.turn_interruption_reports ?? status.reportingMode !== 'critical_only')
          ? '' : '已确认的中断和失败回执暂不自动唤醒。'
      );
    } else if (!result.ok && phase !== 'pre') {
      lines.push('协作桥未能登记桌面会话。可使用后台等待与收件箱。');
    }
    if (!daily && restoreWaits) {
      lines.push(...(status.watches ?? []).filter(watch => !watch.waiting).map(resume));
    }
    if (result.ok && daily && phase === 'pre' && restoreWaits) {
      const { missing = [] } = await request('agy_watch_pre_reminder', { conversationId });
      if (missing.length) {
        const threads = missing.map(({ threadId, cursor }) => `${threadId}（after=${cursor}）`).join('、');
        lines.push(`缺少回执等待的 threadId：${threads}。仍需观察时用 codex_wait 续接，已结束时用 codex_pause_receipt_watch 暂停。`);
      }
    }
    const systemMessage = lines.filter(Boolean).join('\n');
    console.log(JSON.stringify(systemMessage ? { injectSteps: [{ systemMessage: { systemMessage } }] } : {}));
  }
} catch {
  console.log('{}');
}
