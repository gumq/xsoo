import type { Config } from '@netlify/functions';
import historyJson from '../../data/history.json';
import type { EventRecord } from '../../src/core/domain';
import { getVnDateParts, resolveNextTargetDraw } from '../../src/core/vn-time';
import { getEnv } from '../../src/automation/env';
import {
  AUTOMATION_SCHEDULE,
  runScheduledCheck,
  runScheduledPrediction,
} from '../../src/automation/automation-service';
import { NetlifyBlobSnapshotStore } from '../../src/automation/snapshot-store';
import { isTelegramConfigured, sendTelegramMessage } from '../../src/automation/telegram-notifier';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export default async (req: Request) => {
  const store = new NetlifyBlobSnapshotStore();

  if (req.method === 'GET') {
    const snapshots = await store.listRecentSnapshots(60);
    return json({
      telegramConfigured: isTelegramConfigured(),
      secretProtected: Boolean(getEnv('AUTOMATION_SECRET')),
      schedule: AUTOMATION_SCHEDULE,
      snapshots,
    });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const secret = getEnv('AUTOMATION_SECRET');
  if (secret) {
    const provided = req.headers.get('x-automation-secret') ?? '';
    if (provided !== secret) {
      return json({ error: 'Sai mã xác thực AUTOMATION_SECRET.' }, 401);
    }
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: 'predict' | 'check' | 'test-telegram';
    targetHour?: 13 | 21;
    targetDate?: string;
    forceNotify?: boolean;
  };

  const deployedHistory = historyJson as EventRecord[];
  const now = new Date();

  if (body.action === 'test-telegram') {
    const vn = getVnDateParts(now);
    const result = await sendTelegramMessage(
      `✅ <b>Kết nối Telegram Bot thành công!</b>\nHệ thống Lotto 5/35 Meta-Learning sẽ tự động gửi thông báo lúc <b>08h00 · 13h10 · 17h00 · 21h11</b> (giờ Việt Nam).\nThời điểm test: ${vn.date} ${String(vn.hour).padStart(2, '0')}:${String(vn.minute).padStart(2, '0')}`,
    );
    return json({ action: 'test-telegram', telegram: result }, result.ok ? 200 : 400);
  }

  if (body.action === 'predict') {
    const nextSlot = resolveNextTargetDraw(deployedHistory, now);
    const targetHour: 13 | 21 =
      body.targetHour === 13 || body.targetHour === 21 ? body.targetHour : nextSlot.targetHour;
    const result = await runScheduledPrediction({
      deployedHistory,
      targetHour,
      scheduledSlot: 'manual',
      now,
      forceNotify: Boolean(body.forceNotify),
    });
    return json(result);
  }

  if (body.action === 'check') {
    const vn = getVnDateParts(now);
    const inferredHour: 13 | 21 = vn.hour >= 21 || vn.hour < 13 ? 21 : 13;
    const targetHour: 13 | 21 =
      body.targetHour === 13 || body.targetHour === 21 ? body.targetHour : inferredHour;
    const result = await runScheduledCheck({
      deployedHistory,
      targetHour,
      targetDate: body.targetDate,
      now,
      maxAttempts: 1,
      retryDelayMs: 0,
      forceNotify: Boolean(body.forceNotify),
    });
    return json(result);
  }

  return json({ error: 'Invalid action. Use "predict", "check", or "test-telegram".' }, 400);
};

export const config: Config = {
  path: '/api/automation',
  method: ['GET', 'POST'],
};
