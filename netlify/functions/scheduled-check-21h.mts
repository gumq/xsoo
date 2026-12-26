import type { Config } from '@netlify/functions';
import historyJson from '../../data/history.json';
import type { EventRecord } from '../../src/core/domain';
import { runScheduledCheck } from '../../src/automation/automation-service';

export default async (req: Request) => {
  const payload = await req.json().catch(() => ({}));
  console.log('[scheduled-check-21h] Triggered at', new Date().toISOString(), payload);
  const result = await runScheduledCheck({
    deployedHistory: historyJson as EventRecord[],
    targetHour: 21,
    maxAttempts: 3,
    retryDelayMs: 4000,
  });
  console.log('[scheduled-check-21h] Completed:', {
    targetDate: result.targetDate,
    foundActual: result.foundActual,
    attempts: result.attempts,
    snapshotSaved: result.snapshotSaved,
    telegramOk: result.telegram.ok,
    telegramError: result.telegram.error,
  });
  return Response.json(result);
};

export const config: Config = {
  schedule: '11 14 * * *', // 21:11 VN (UTC+7) -> Check 21:00 draw
};
