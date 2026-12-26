import type { Config } from '@netlify/functions';
import historyJson from '../../data/history.json';
import type { EventRecord } from '../../src/core/domain';
import { runScheduledPrediction } from '../../src/automation/automation-service';

export default async (req: Request) => {
  const payload = await req.json().catch(() => ({}));
  console.log('[scheduled-predict-13h] Triggered at', new Date().toISOString(), payload);
  const result = await runScheduledPrediction({
    deployedHistory: historyJson as EventRecord[],
    targetHour: 13,
    scheduledSlot: '08:00',
  });
  console.log('[scheduled-predict-13h] Completed:', {
    targetDate: result.targetDate,
    sourceStatus: result.sourceStatus,
    snapshotSaved: result.snapshotSaved,
    telegramOk: result.telegram.ok,
    telegramError: result.telegram.error,
  });
  return Response.json(result);
};

export const config: Config = {
  schedule: '0 1 * * *', // 08:00 VN (UTC+7) -> Predict 13:00 draw
};
