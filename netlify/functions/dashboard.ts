import historyJson from '../../data/history.json';
import type { EventRecord, Metadata } from '../../src/core/domain';
import {
  AUTOMATION_SCHEDULE,
  gradePendingSnapshots,
  mergeHistoryWithLive,
} from '../../src/automation/automation-service';
import { NetlifyBlobSnapshotStore } from '../../src/automation/snapshot-store';
import { isTelegramConfigured } from '../../src/automation/telegram-notifier';
import { defaultRules } from '../../src/sync/synchronization-service';
import { StatisticsService } from '../../src/statistics/statistics-service';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export default async () => {
  const historical = historyJson as EventRecord[];
  const store = new NetlifyBlobSnapshotStore();
  const checkedAt = new Date().toISOString();

  try {
    const { records, sourceStatus } = await mergeHistoryWithLive(historical, new Date(), { store });
    const { snapshots } = await gradePendingSnapshots(records, store);
    const latestRecord = records.at(-1) ?? null;
    const metadata: Metadata = {
      latestDraw: latestRecord?.drawId ?? null,
      totalDraws: records.length,
      lastSynchronization: checkedAt,
      projectVersion: '0.1.0',
      statisticsVersion: '2.0.0',
    };
    const statistics = new StatisticsService(defaultRules).build(records);

    return json({
      sourceStatus,
      checkedAt,
      warning:
        sourceStatus === 'fallback'
          ? 'Không thể kiểm tra nguồn trực tuyến; đang dùng dữ liệu đã deploy/lưu trữ.'
          : undefined,
      metadata,
      history: records,
      snapshots,
      automationStatus: {
        telegramConfigured: isTelegramConfigured(),
        schedule: AUTOMATION_SCHEDULE,
      },
      cache: {
        generatedAt: checkedAt,
        statistics,
      },
    });
  } catch {
    const fallbackSnapshots = await store.listRecentSnapshots(60);
    return json({
      sourceStatus: 'fallback',
      checkedAt,
      warning: 'Không thể kiểm tra nguồn trực tuyến; đang dùng dữ liệu đã deploy.',
      metadata: {
        latestDraw: historical.at(-1)?.drawId ?? null,
        totalDraws: historical.length,
        lastSynchronization: null,
        projectVersion: '0.1.0',
        statisticsVersion: '2.0.0',
      },
      history: historical,
      snapshots: fallbackSnapshots,
      automationStatus: {
        telegramConfigured: isTelegramConfigured(),
        schedule: AUTOMATION_SCHEDULE,
      },
      cache: {
        generatedAt: checkedAt,
        statistics: new StatisticsService(defaultRules).build(historical),
      },
    });
  }
};
