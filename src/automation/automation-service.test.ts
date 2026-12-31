import { describe, expect, it } from 'vitest';
import type { EventRecord, PredictionSnapshot } from '../core/domain';
import { getVnDateParts, resolveNextTargetDraw, snapshotKey } from '../core/vn-time';
import {
  runScheduledCheck,
  runScheduledPrediction,
  type LiveSourceAdapter,
} from './automation-service';
import type { SnapshotStoreAdapter } from './snapshot-store';
import {
  formatComparisonTelegramMessage,
  formatPredictionTelegramMessage,
  type TelegramNotifierAdapter,
} from './telegram-notifier';
import { MetaLearningService } from '../statistics/meta-learning-service';
import { defaultRules } from '../sync/synchronization-service';

class MemoryStore implements SnapshotStoreAdapter {
  public readonly snapshots = new Map<string, PredictionSnapshot>();
  public draws: EventRecord[] = [];

  public async getSnapshot(key: string): Promise<PredictionSnapshot | null> {
    return this.snapshots.get(key) ?? null;
  }

  public async saveSnapshot(snapshot: PredictionSnapshot): Promise<boolean> {
    this.snapshots.set(snapshot.key, snapshot);
    return true;
  }

  public async listRecentSnapshots(limit = 60): Promise<PredictionSnapshot[]> {
    return [...this.snapshots.values()]
      .sort((a, b) => b.key.localeCompare(a.key))
      .slice(0, limit);
  }

  public async loadPersistedDraws(): Promise<EventRecord[]> {
    return [...this.draws];
  }

  public async savePersistedDraws(draws: EventRecord[]): Promise<boolean> {
    this.draws = [...draws];
    return true;
  }
}

class MockNotifier implements TelegramNotifierAdapter {
  public messages: string[] = [];
  public configured = true;

  public isConfigured(): boolean {
    return this.configured;
  }

  public async sendMessage(htmlText: string) {
    this.messages.push(htmlText);
    return { ok: true };
  }
}

const buildHistory = (count: number): EventRecord[] => {
  const list: EventRecord[] = [];
  const start = new Date('2026-01-01T00:00:00.000Z');
  for (let i = 0; i < count; i += 1) {
    const dayOffset = Math.floor(i / 2);
    const hour = i % 2 === 0 ? '13' : '21';
    const dt = new Date(start.getTime() + dayOffset * 86_400_000);
    const date = dt.toISOString().slice(0, 10);
    const base = (i * 2) % 30;
    const unique = [
      ((base + 1) % 35) + 1,
      ((base + 5) % 35) + 1,
      ((base + 11) % 35) + 1,
      ((base + 19) % 35) + 1,
      ((base + 27) % 35) + 1,
    ].sort((a, b) => a - b);
    list.push({
      drawId: `LOTTO535-${String(i + 1).padStart(5, '0')}`,
      date,
      timestamp: `${date}T${hour}:00:00.000Z`,
      mainNumbers: unique,
      specialNumber: (i % 12) + 1,
      validation: { source: 'test', validatedAt: `${date}T${hour}:05:00.000Z`, schemaVersion: '1' },
    });
  }
  return list;
};

describe('vn-time helpers', () => {
  it('converts UTC cron times accurately to Vietnam time (UTC+7)', () => {
    expect(getVnDateParts(new Date('2026-12-26T01:00:00.000Z'))).toMatchObject({
      date: '2026-12-26',
      hour: 8,
      minute: 0,
    });
    expect(getVnDateParts(new Date('2026-12-26T06:10:00.000Z'))).toMatchObject({
      date: '2026-12-26',
      hour: 13,
      minute: 10,
    });
    expect(getVnDateParts(new Date('2026-12-26T10:00:00.000Z'))).toMatchObject({
      date: '2026-12-26',
      hour: 17,
      minute: 0,
    });
    expect(getVnDateParts(new Date('2026-12-26T14:11:00.000Z'))).toMatchObject({
      date: '2026-12-26',
      hour: 21,
      minute: 11,
    });
    // Late UTC night rolls over to next VN date
    expect(getVnDateParts(new Date('2026-12-26T18:30:00.000Z'))).toMatchObject({
      date: '2026-12-27',
      hour: 1,
      minute: 30,
    });
  });

  it('resolves upcoming target draw slot accurately', () => {
    const history = buildHistory(10);
    const morning = resolveNextTargetDraw(history, new Date('2026-12-26T01:00:00.000Z'));
    expect(morning.targetDate).toBe('2026-12-26');
    expect(morning.targetHour).toBe(13);

    const afternoon = resolveNextTargetDraw(history, new Date('2026-12-26T10:00:00.000Z'));
    expect(afternoon.targetDate).toBe('2026-12-26');
    expect(afternoon.targetHour).toBe(21);

    const lateNight = resolveNextTargetDraw(history, new Date('2026-12-26T14:30:00.000Z'));
    expect(lateNight.targetDate).toBe('2026-12-27');
    expect(lateNight.targetHour).toBe(13);
  });
});

describe('automation-service', () => {
  it('saves prediction snapshot, notifies Telegram once (idempotent), then grades at 13:10', async () => {
    const history = buildHistory(60);
    const store = new MemoryStore();
    const notifier = new MockNotifier();
    const nowPredict = new Date('2026-12-26T01:00:00.000Z'); // 08:00 VN
    const nowCheck = new Date('2026-12-26T06:10:00.000Z'); // 13:10 VN

    const sourceBefore: LiveSourceAdapter = { fetchRecent: async () => [] };
    const predictRes1 = await runScheduledPrediction(
      { deployedHistory: history, targetHour: 13, scheduledSlot: '08:00', now: nowPredict },
      { store, notifier, source: sourceBefore },
    );

    expect(predictRes1.snapshotSaved).toBe(true);
    expect(predictRes1.snapshot.shortlist12Greens).toHaveLength(12);
    expect(predictRes1.snapshot.top3Oranges).toHaveLength(3);
    expect(predictRes1.telegram.ok).toBe(true);
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain('DỰ ĐOÁN LOTTO 5/35 — KỲ 13h00');
    expect(notifier.messages[0]).toContain('Loại 7 ngày');
    expect(notifier.messages[0]).toContain('Tầm ngắm 7 ngày');
    expect(notifier.messages[0]).toContain('DÀN RÚT GỌN 12 XANH');
    expect(notifier.messages[0]).toContain('26/12/2026');

    // Re-running without forceNotify stays idempotent and does not spam Telegram.
    const predictRes2 = await runScheduledPrediction(
      { deployedHistory: history, targetHour: 13, scheduledSlot: '08:00', now: nowPredict },
      { store, notifier, source: sourceBefore },
    );
    expect(predictRes2.reusedExisting).toBe(true);
    expect(notifier.messages).toHaveLength(1);

    // Before result is published -> graceful pending notice
    const checkPending = await runScheduledCheck(
      {
        deployedHistory: history,
        targetHour: 13,
        now: nowCheck,
        maxAttempts: 2,
        retryDelayMs: 0,
      },
      { store, notifier, source: sourceBefore, sleep: async () => {} },
    );
    expect(checkPending.foundActual).toBe(false);
    expect(checkPending.attempts).toBe(2);
    expect(notifier.messages.at(-1)).toContain('CHƯA CÓ KẾT QUẢ KỲ 13h00');

    // Actual draw arrives -> exact comparison & persistence
    const saved = await store.getSnapshot(snapshotKey('2026-12-26', 13));
    expect(saved).not.toBeNull();
    const actualGreens = [
      saved!.primaryPick.greens[0],
      saved!.primaryPick.greens[1],
      3,
      14,
      29,
    ]
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .slice(0, 5);
    while (actualGreens.length < 5) {
      const candidate = actualGreens.length + 30;
      if (!actualGreens.includes(candidate)) actualGreens.push(candidate);
    }
    const actualDraw: EventRecord = {
      drawId: 'LOTTO535-00061',
      date: '2026-12-26',
      timestamp: '2026-12-26T13:00:00.000Z',
      mainNumbers: actualGreens.sort((a, b) => a - b),
      specialNumber: saved!.primaryPick.orange,
      validation: { source: 'live', validatedAt: nowCheck.toISOString(), schemaVersion: '1' },
    };
    const sourceAfter: LiveSourceAdapter = { fetchRecent: async () => [actualDraw] };

    const checkRes = await runScheduledCheck(
      {
        deployedHistory: history,
        targetHour: 13,
        now: nowCheck,
        maxAttempts: 2,
        retryDelayMs: 0,
      },
      { store, notifier, source: sourceAfter, sleep: async () => {} },
    );

    expect(checkRes.foundActual).toBe(true);
    expect(checkRes.reconstructedSnapshot).toBe(false);
    expect(checkRes.snapshot?.status).toBe('evaluated');
    expect(checkRes.snapshot?.evaluation?.greenHits).toBeGreaterThanOrEqual(2);
    expect(checkRes.snapshot?.evaluation?.orangeHit).toBe(true);
    expect(checkRes.snapshot?.evaluation?.shortlist12Hits).toBeDefined();
    expect(checkRes.snapshot?.evaluation?.top3OrangeHit).toBe(true);
    expect(notifier.messages.at(-1)).toContain('ĐỐI CHIẾU KẾT QUẢ LOTTO 5/35 — KỲ 13h00');
    expect(notifier.messages.at(-1)).toContain('Dàn 12 xanh');
    expect(notifier.messages.at(-1)).toContain('ĐÚNG');

    // Second check run stays idempotent
    const countAfter = notifier.messages.length;
    await runScheduledCheck(
      { deployedHistory: history, targetHour: 13, now: nowCheck, maxAttempts: 1, retryDelayMs: 0 },
      { store, notifier, source: sourceAfter, sleep: async () => {} },
    );
    expect(notifier.messages).toHaveLength(countAfter);

    // Formatters sanity check
    const report = new MetaLearningService(defaultRules).analyze(history, {
      targetDate: '2026-12-26',
      targetHour: 13,
    });
    expect(formatPredictionTelegramMessage(saved!, report)).toContain('3 VÉ XOAY TRỤC');
    expect(formatComparisonTelegramMessage(checkRes.snapshot!, report)).toContain('Kết quả từng tab');
  }, 15_000);
});
