import type { Config } from '@netlify/functions';
import historyJson from '../../data/history.json';
import type { EventRecord } from '../../src/core/domain';
import { runScheduledPrediction } from '../../src/automation/automation-service';

export default async (req: Request) => {
  const payload = await req.json().catch(() => ({}));
  console.log('[scheduled-predict-21h] Triggered at', new Date().toISOString(), payload);
  const result = await runScheduledPrediction({
    deployedHistory: historyJson as EventRecord[],
    targetHour: 21,
    scheduledSlot: '17:00',
  });
  console.log('[scheduled-predict-21h] Completed:', {
    targetDate: result.targetDate,
    sourceStatus: result.sourceStatus,
    snapshotSaved: result.snapshotSaved,
    telegramOk: result.telegram.ok,
    telegramError: result.telegram.error,
  });
  return Response.json(result);
};

export const config: Config = {
  schedule: '0 10 * * *', // 17:00 VN (UTC+7) -> Predict 21:00 draw
};
