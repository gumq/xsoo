import type {
  EventRecord,
  MetaLearningReport,
  PredictionSnapshot,
  PredictionSnapshotEvaluation,
} from '../core/domain';
import {
  getVnDateParts,
  recordDrawHour,
  snapshotKey,
} from '../core/vn-time';
import { MetaLearningService } from '../statistics/meta-learning-service';
import { Lotto535Source } from '../sync/lotto535-source';
import { defaultRules } from '../sync/synchronization-service';
import { NetlifyBlobSnapshotStore, type SnapshotStoreAdapter } from './snapshot-store';
import {
  DefaultTelegramNotifier,
  formatComparisonTelegramMessage,
  formatPendingDrawTelegramMessage,
  formatPredictionTelegramMessage,
  type TelegramNotifierAdapter,
  type TelegramSendResult,
} from './telegram-notifier';

export const AUTOMATION_SCHEDULE = [
  '08:00 VN → Dự đoán kỳ 13h00',
  '13:10 VN → Đối chiếu kỳ 13h00',
  '17:00 VN → Dự đoán kỳ 21h00',
  '21:11 VN → Đối chiếu kỳ 21h00',
];

export interface LiveSourceAdapter {
  fetchRecent(anchor?: Date, daysBack?: number): Promise<EventRecord[]>;
}

export interface AutomationDependencies {
  store?: SnapshotStoreAdapter;
  source?: LiveSourceAdapter;
  notifier?: TelegramNotifierAdapter;
  metaService?: MetaLearningService;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const mergeAndSortRecords = (...lists: ReadonlyArray<readonly EventRecord[]>): EventRecord[] => {
  const byId = new Map<string, EventRecord>();
  for (const list of lists) {
    for (const record of list) {
      byId.set(record.drawId, record);
    }
  }
  return [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
};

export function evaluateSnapshotAgainstDraw(
  snapshot: PredictionSnapshot,
  actual: EventRecord,
  checkedAt = new Date().toISOString(),
): PredictionSnapshotEvaluation {
  const actualSet = new Set(actual.mainNumbers);
  const actualGreens = [...actual.mainNumbers].sort((a, b) => a - b);
  const matchedGreens = snapshot.primaryPick.greens.filter((n) => actualSet.has(n));
  const missedGreens = snapshot.primaryPick.greens.filter((n) => !actualSet.has(n));
  const orangeHit = snapshot.primaryPick.orange === actual.specialNumber;

  const unionSet = new Set<number>();
  let coverageOrangeHit = false;
  const ticketResults = snapshot.coverageTickets.map((ticket, idx) => {
    const matched = ticket.greens.filter((n) => actualSet.has(n));
    ticket.greens.forEach((n) => unionSet.add(n));
    const tOrangeHit = ticket.orange === actual.specialNumber;
    if (tOrangeHit) coverageOrangeHit = true;
    return {
      ticketIndex: idx + 1,
      matchedGreens: matched,
      greenHits: matched.length,
      orangeHit: tOrangeHit,
    };
  });
  const coverageTotalGreenHits = [...unionSet].filter((n) => actualSet.has(n)).length;

  const shortlist12Matched = (snapshot.shortlist12Greens ?? []).filter((n) => actualSet.has(n));
  const shortlist12Hits = snapshot.shortlist12Greens ? shortlist12Matched.length : undefined;
  const top3OrangeHit = snapshot.top3Oranges
    ? snapshot.top3Oranges.includes(actual.specialNumber)
    : coverageOrangeHit;

  const modelResults = snapshot.modelPicks.map((pick) => {
    const matched = pick.greens.filter((n) => actualSet.has(n));
    return {
      id: pick.id,
      label: pick.label,
      greenHits: matched.length,
      orangeHit: pick.orange === actual.specialNumber,
      matchedGreens: matched,
    };
  });

  const bestModel = [...modelResults].sort(
    (a, b) => b.greenHits + (b.orangeHit ? 2 : 0) - (a.greenHits + (a.orangeHit ? 2 : 0)),
  )[0];
  const summaryNote = `Bộ chốt chính trúng ${matchedGreens.length}/5 xanh, ĐB ${
    orangeHit ? 'đúng' : 'chưa trúng'
  }. 3 vé phủ bắt được ${coverageTotalGreenHits}/5 xanh.${
    bestModel ? ` Tab tốt nhất kỳ này: ${bestModel.label} (${bestModel.greenHits}/5 xanh${bestModel.orangeHit ? ' + ĐB' : ''}).` : ''
  }`;

  return {
    checkedAt,
    actualDrawId: actual.drawId,
    actualTimestamp: actual.timestamp,
    actualGreens,
    actualOrange: actual.specialNumber,
    matchedGreens,
    missedGreens,
    greenHits: matchedGreens.length,
    orangeHit,
    coverageTotalGreenHits,
    coverageOrangeHit,
    shortlist12Matched,
    shortlist12Hits,
    top3OrangeHit,
    ticketResults,
    modelResults,
    summaryNote,
    checkNotifiedAt: null,
  };
}

function buildSnapshotFromReport(
  report: MetaLearningReport,
  targetDate: string,
  targetHour: 13 | 21,
  scheduledSlot: '08:00' | '17:00' | 'manual',
): PredictionSnapshot {
  const weightMap = new Map(report.modelPerformances.map((item) => [item.id, item.weight]));
  return {
    key: snapshotKey(targetDate, targetHour),
    targetDate,
    targetHour,
    expectedDrawId: report.targetSlot.drawId,
    createdAt: new Date().toISOString(),
    scheduledSlot,
    basisDrawId: report.targetSlot.basisDrawId,
    basisGreens: report.targetSlot.basisGreens,
    basisOrange: report.targetSlot.basisOrange,
    primaryPick: {
      greens: report.primaryPick.greens,
      orange: report.primaryPick.orange,
    },
    shortlist12Greens: report.shortlist12Greens,
    top3Oranges: report.top3Oranges,
    excluded7DayNumbers: report.sevenDayFilter.excludedZeroNumbers,
    priority7DayWatchlist: report.sevenDayFilter.priorityWatchlist,
    coverageTickets: report.coverageTickets.map((ticket) => ({
      greens: ticket.greens,
      orange: ticket.orange,
    })),
    modelPicks: report.modelCurrentPicks.map((pick) => ({
      id: pick.id,
      label: pick.label,
      greens: pick.greens,
      orange: pick.orange,
      weight: weightMap.get(pick.id) ?? 0,
    })),
    playbookHighlights: report.playbookNotes.slice(0, 3).map((note) => note.title),
    signalQuality: report.signalQuality,
    predictNotifiedAt: null,
    status: 'pending',
    evaluation: null,
  };
}

export async function mergeHistoryWithLive(
  deployedHistory: readonly EventRecord[],
  now = new Date(),
  deps: AutomationDependencies = {},
): Promise<{ records: EventRecord[]; sourceStatus: 'live' | 'fallback'; persistedNewCount: number }> {
  const store = deps.store ?? new NetlifyBlobSnapshotStore();
  const source = deps.source ?? new Lotto535Source();

  const persisted = await store.loadPersistedDraws();
  const existingCombined = mergeAndSortRecords(deployedHistory, persisted);
  const latestExisting = existingCombined.at(-1);
  let daysToFetch = 2;
  if (latestExisting) {
    const vnToday = getVnDateParts(now).date;
    const gapDays = Math.round(
      (new Date(`${vnToday}T00:00:00Z`).getTime() -
        new Date(`${latestExisting.date}T00:00:00Z`).getTime()) /
        86_400_000,
    );
    if (gapDays > 2) {
      daysToFetch = Math.min(8, gapDays + 1);
    }
  }

  let live: EventRecord[] = [];
  let sourceStatus: 'live' | 'fallback';
  try {
    live = await source.fetchRecent(now, daysToFetch);
    sourceStatus = 'live';
  } catch {
    sourceStatus = 'fallback';
  }

  const beforeIds = new Set(persisted.map((record) => record.drawId));
  const deployedIds = new Set(deployedHistory.map((record) => record.drawId));
  const records = mergeAndSortRecords(deployedHistory, persisted, live);
  const newForPersistence = records.filter(
    (record) => !beforeIds.has(record.drawId) && !deployedIds.has(record.drawId),
  );
  if (newForPersistence.length > 0) {
    // Store all draws newer than the deployed baseline to keep blob payload small and fast.
    const extras = records.filter((record) => !deployedIds.has(record.drawId));
    await store.savePersistedDraws(extras);
  }
  return { records, sourceStatus, persistedNewCount: newForPersistence.length };
}

export async function gradePendingSnapshots(
  records: readonly EventRecord[],
  store: SnapshotStoreAdapter,
): Promise<{ gradedCount: number; snapshots: PredictionSnapshot[] }> {
  const recent = await store.listRecentSnapshots(60);
  let gradedCount = 0;
  const updatedList: PredictionSnapshot[] = [];

  for (const snapshot of recent) {
    if (snapshot.status === 'pending') {
      const actual = records.find(
        (record) =>
          record.date === snapshot.targetDate && recordDrawHour(record) === snapshot.targetHour,
      );
      if (actual) {
        const graded: PredictionSnapshot = {
          ...snapshot,
          status: 'evaluated',
          evaluation: evaluateSnapshotAgainstDraw(snapshot, actual),
        };
        await store.saveSnapshot(graded);
        updatedList.push(graded);
        gradedCount += 1;
        continue;
      }
    }
    updatedList.push(snapshot);
  }

  return { gradedCount, snapshots: updatedList };
}

export interface PredictionJobResult {
  action: 'predict';
  targetDate: string;
  targetHour: 13 | 21;
  sourceStatus: 'live' | 'fallback';
  snapshot: PredictionSnapshot;
  snapshotSaved: boolean;
  reusedExisting: boolean;
  telegram: TelegramSendResult;
  gradedPendingCount: number;
}

export async function runScheduledPrediction(
  params: {
    deployedHistory: readonly EventRecord[];
    targetHour: 13 | 21;
    scheduledSlot: '08:00' | '17:00' | 'manual';
    now?: Date;
    forceNotify?: boolean;
  },
  deps: AutomationDependencies = {},
): Promise<PredictionJobResult> {
  const store = deps.store ?? new NetlifyBlobSnapshotStore();
  const notifier = deps.notifier ?? new DefaultTelegramNotifier();
  const metaService = deps.metaService ?? new MetaLearningService(defaultRules);
  const now = params.now ?? new Date();
  const vn = getVnDateParts(now);
  const targetDate = vn.date;
  const key = snapshotKey(targetDate, params.targetHour);

  const { records, sourceStatus } = await mergeHistoryWithLive(params.deployedHistory, now, deps);
  const { gradedCount } = await gradePendingSnapshots(records, store);

  const report = metaService.analyze(records, {
    targetDate,
    targetHour: params.targetHour,
    now,
  });

  const existing = await store.getSnapshot(key);
  let snapshot: PredictionSnapshot;
  let reusedExisting = false;
  if (existing && !params.forceNotify) {
    snapshot = existing;
    reusedExisting = true;
  } else {
    snapshot = buildSnapshotFromReport(report, targetDate, params.targetHour, params.scheduledSlot);
  }

  let telegram: TelegramSendResult = { ok: false, skipped: true, error: 'Already notified.' };
  if (!snapshot.predictNotifiedAt || params.forceNotify) {
    if (notifier.isConfigured()) {
      telegram = await notifier.sendMessage(formatPredictionTelegramMessage(snapshot, report));
      if (telegram.ok) {
        snapshot = { ...snapshot, predictNotifiedAt: new Date().toISOString() };
      }
    } else {
      telegram = {
        ok: false,
        skipped: true,
        error: 'Telegram chưa được cấu hình (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).',
      };
    }
  }

  const snapshotSaved = await store.saveSnapshot(snapshot);
  return {
    action: 'predict',
    targetDate,
    targetHour: params.targetHour,
    sourceStatus,
    snapshot,
    snapshotSaved,
    reusedExisting,
    telegram,
    gradedPendingCount: gradedCount,
  };
}

export interface CheckJobResult {
  action: 'check';
  targetDate: string;
  targetHour: 13 | 21;
  foundActual: boolean;
  attempts: number;
  sourceStatus: 'live' | 'fallback';
  snapshot: PredictionSnapshot | null;
  snapshotSaved: boolean;
  reconstructedSnapshot: boolean;
  telegram: TelegramSendResult;
}

export async function runScheduledCheck(
  params: {
    deployedHistory: readonly EventRecord[];
    targetHour: 13 | 21;
    targetDate?: string;
    now?: Date;
    maxAttempts?: number;
    retryDelayMs?: number;
    forceNotify?: boolean;
  },
  deps: AutomationDependencies = {},
): Promise<CheckJobResult> {
  const store = deps.store ?? new NetlifyBlobSnapshotStore();
  const notifier = deps.notifier ?? new DefaultTelegramNotifier();
  const metaService = deps.metaService ?? new MetaLearningService(defaultRules);
  const sleep = deps.sleep ?? defaultSleep;
  const now = params.now ?? new Date();
  const vn = getVnDateParts(now);
  const targetDate = params.targetDate ?? vn.date;
  const key = snapshotKey(targetDate, params.targetHour);
  const maxAttempts = Math.max(1, params.maxAttempts ?? 3);
  const retryDelayMs = params.retryDelayMs ?? 5000;

  let records: EventRecord[] = [];
  let sourceStatus: 'live' | 'fallback' = 'fallback';
  let actual: EventRecord | undefined;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    const merged = await mergeHistoryWithLive(params.deployedHistory, now, deps);
    records = merged.records;
    sourceStatus = merged.sourceStatus;
    actual = records.find(
      (record) => record.date === targetDate && recordDrawHour(record) === params.targetHour,
    );
    if (actual) break;
    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }

  let snapshot = await store.getSnapshot(key);
  let reconstructedSnapshot = false;

  if (!actual) {
    let telegram: TelegramSendResult = { ok: false, skipped: true, error: 'Telegram chưa cấu hình.' };
    if (notifier.isConfigured()) {
      telegram = await notifier.sendMessage(
        formatPendingDrawTelegramMessage(targetDate, params.targetHour, snapshot),
      );
    }
    return {
      action: 'check',
      targetDate,
      targetHour: params.targetHour,
      foundActual: false,
      attempts,
      sourceStatus,
      snapshot,
      snapshotSaved: false,
      reconstructedSnapshot: false,
      telegram,
    };
  }

  if (!snapshot) {
    // Reconstruct causally from strictly prior draws if the morning/afternoon snapshot was missing.
    const prior = records.filter((record) => record.timestamp < actual.timestamp);
    const priorReport = metaService.analyze(prior.length ? prior : records, {
      targetDate,
      targetHour: params.targetHour,
      now,
    });
    snapshot = buildSnapshotFromReport(priorReport, targetDate, params.targetHour, 'manual');
    reconstructedSnapshot = true;
  }

  const alreadyNotified = Boolean(snapshot.evaluation?.checkNotifiedAt);
  const evaluation =
    snapshot.evaluation && !params.forceNotify
      ? snapshot.evaluation
      : evaluateSnapshotAgainstDraw(snapshot, actual);

  snapshot = {
    ...snapshot,
    status: 'evaluated',
    evaluation,
  };

  let telegram: TelegramSendResult = { ok: false, skipped: true, error: 'Already notified.' };
  if (!alreadyNotified || params.forceNotify) {
    if (notifier.isConfigured()) {
      const updatedReport = metaService.analyze(records, { now });
      telegram = await notifier.sendMessage(formatComparisonTelegramMessage(snapshot, updatedReport));
      if (telegram.ok && snapshot.evaluation) {
        snapshot = {
          ...snapshot,
          evaluation: { ...snapshot.evaluation, checkNotifiedAt: new Date().toISOString() },
        };
      }
    } else {
      telegram = {
        ok: false,
        skipped: true,
        error: 'Telegram chưa được cấu hình (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).',
      };
    }
  }

  const snapshotSaved = await store.saveSnapshot(snapshot);
  return {
    action: 'check',
    targetDate,
    targetHour: params.targetHour,
    foundActual: true,
    attempts,
    sourceStatus,
    snapshot,
    snapshotSaved,
    reconstructedSnapshot,
    telegram,
  };
}
