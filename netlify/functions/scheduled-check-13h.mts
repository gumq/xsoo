import type { Config } from '@netlify/functions';
import historyJson from '../../data/history.json';
import type { EventRecord } from '../../src/core/domain';
import { runScheduledCheck } from '../../src/automation/automation-service';

export default async (req: Request) => {
  const payload = await req.json().catch(() => ({}));
  console.log('[scheduled-check-13h] Triggered at', new Date().toISOString(), payload);
  const result = await runScheduledCheck({
    deployedHistory: historyJson as EventRecord[],
    targetHour: 13,
    maxAttempts: 3,
    retryDelayMs: 4000,
  });
  console.log('[scheduled-check-13h] Completed:', {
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
  schedule: '10 6 * * *', // 13:10 VN (UTC+7) -> Check 13:00 draw
};
