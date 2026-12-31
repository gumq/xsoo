import type {
  CoverageTicket,
  EventRecord,
  EventRules,
  MetaCoverageTicket,
  MetaEvaluationRecord,
  MetaLearningReport,
  MetaModelId,
  MetaModelPerformance,
  MetaModelPick,
  MetaPlaybookNote,
  MetaRankedNumber,
  SevenDayFilterSummary,
} from '../core/domain';
import {
  addDaysToIsoDate,
  buildTargetSlot,
  getWeekOfMonth,
  recordDrawHour,
} from '../core/vn-time';
import { CalendarAnalysisService } from './calendar-analysis-service';
import { HybridAnalysisService } from './hybrid-analysis-service';
import { TransitionMatrixService } from './transition-matrix-service';

const average = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

const compareTimestamp = (a: { timestamp: string }, b: { timestamp: string }) =>
  a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;

const choose = (total: number, selected: number): number => {
  if (selected < 0 || selected > total) return 0;
  let result = 1;
  for (let index = 1; index <= selected; index += 1) {
    result *= (total - selected + index) / index;
  }
  return result;
};

const pad2 = (value: number) => String(value).padStart(2, '0');
const pairKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);

const MODEL_META: ReadonlyArray<{ id: MetaModelId; label: string }> = [
  { id: 'hybrid', label: 'Hợp nhất Lịch × Ma trận' },
  { id: 'calendar', label: 'Phân tích Lịch' },
  { id: 'matrix', label: 'Ma trận Bạc nhớ' },
  { id: 'green-ensemble', label: 'Số xanh Ensemble' },
  { id: 'recent-pattern', label: 'Mẫu nóng 30 ngày' },
  { id: 'special-transition', label: 'ĐB Chuyển tiếp & Quá hạn' },
  { id: 'short-momentum', label: 'Nhịp nóng 14 kỳ' },
  { id: 'seven-day-warm-hot', label: 'Lọc 7 ngày (Ấm + Nóng)' },
];

const MODEL_LABELS: Record<MetaModelId, string> = Object.fromEntries(
  MODEL_META.map((item) => [item.id, item.label]),
) as Record<MetaModelId, string>;

const DECAY_PER_DRAW = Math.exp(-1 / 12);
const HEDGE_ETA = 5.0;
const WEIGHT_FLOOR = 0.05;
const WINDOW_DAYS = 30;
const MAX_EVALUATED_DRAWS = 60;

interface RewardTracker {
  decayedGreenRewardSum: number;
  decayedOrangeRewardSum: number;
  decayedRewardSum: number;
  decayedCount: number;
  totalEvaluated: number;
  totalGreenHits: number;
  greenAnyHits: number;
  greenAtLeast3Hits: number;
  orangeHits: number;
  coverageUnionGreensSum: number;
  coverageOrangeAnyHits: number;
  coverageJointHits: number;
  rewardSum: number;
  recentRewards: number[];
  h13Count: number;
  h13GreenRewardSum: number;
  h13OrangeRewardSum: number;
  h13GreenSum: number;
  h13OrangeHits: number;
  h21Count: number;
  h21GreenRewardSum: number;
  h21OrangeRewardSum: number;
  h21GreenSum: number;
  h21OrangeHits: number;
}

const createTracker = (): RewardTracker => ({
  decayedGreenRewardSum: 0,
  decayedOrangeRewardSum: 0,
  decayedRewardSum: 0,
  decayedCount: 0,
  totalEvaluated: 0,
  totalGreenHits: 0,
  greenAnyHits: 0,
  greenAtLeast3Hits: 0,
  orangeHits: 0,
  coverageUnionGreensSum: 0,
  coverageOrangeAnyHits: 0,
  coverageJointHits: 0,
  rewardSum: 0,
  recentRewards: [],
  h13Count: 0,
  h13GreenRewardSum: 0,
  h13OrangeRewardSum: 0,
  h13GreenSum: 0,
  h13OrangeHits: 0,
  h21Count: 0,
  h21GreenRewardSum: 0,
  h21OrangeRewardSum: 0,
  h21GreenSum: 0,
  h21OrangeHits: 0,
});

export interface MetaAnalyzeOptions {
  targetDate?: string;
  targetHour?: 13 | 21;
  now?: Date;
}

export class MetaLearningService {
  private readonly calendarService: CalendarAnalysisService;
  private readonly matrixService: TransitionMatrixService;
  private readonly hybridService: HybridAnalysisService;

  private readonly baselineGreenHits: number;
  private readonly baselineOrangeHit: number;
  private readonly baselineTop3OrangeHit: number;
  private readonly baselinePool12AvgHits: number;
  private readonly baselinePool12AtLeast3Rate: number;
  private readonly baselineGreenReward: number;
  private readonly baselineOrangeReward: number;
  private readonly baselineReward: number;

  public constructor(private readonly rules: EventRules) {
    this.calendarService = new CalendarAnalysisService(rules);
    this.matrixService = new TransitionMatrixService(rules);
    this.hybridService = new HybridAnalysisService(rules);

    const n = rules.mainMax - rules.mainMin + 1;
    const k = rules.mainCount;
    const s = Math.max(1, rules.specialMax - rules.specialMin + 1);
    const totalCombos = choose(n, k);

    const pHitExact = (m: number, h: number) =>
      (choose(m, h) * choose(n - m, k - h)) / totalCombos;
    const p2GreenSingle = pHitExact(k, 2);
    const p3PlusGreenSingle =
      pHitExact(k, 3) + pHitExact(k, 4) + pHitExact(k, 5);

    this.baselineGreenHits = (k * k) / n;
    this.baselineOrangeHit = 1 / s;
    this.baselineTop3OrangeHit = Math.min(1, 3 / s);
    this.baselinePool12AvgHits = (Math.min(n, 12) * k) / n;
    this.baselinePool12AtLeast3Rate =
      pHitExact(12, 3) + pHitExact(12, 4) + pHitExact(12, 5);

    this.baselineGreenReward =
      this.baselineGreenHits / k +
      0.25 * (p2GreenSingle + p3PlusGreenSingle) +
      0.75 * p3PlusGreenSingle +
      0.3 * (this.baselinePool12AvgHits / k);
    this.baselineOrangeReward =
      0.65 * this.baselineOrangeHit + 0.35 * this.baselineTop3OrangeHit;
    this.baselineReward =
      0.55 * this.baselineGreenReward + 0.45 * this.baselineOrangeReward;
  }

  private computeReward(
    primaryGreens: readonly number[],
    primaryOrange: number,
    tickets: readonly CoverageTicket[],
    pool12: readonly number[],
    actual: EventRecord,
  ): {
    reward: number;
    greenReward: number;
    orangeReward: number;
    greenHits: number;
    orangeHit: boolean;
    pool12Hits: number;
    anyTop3OrangeHit: boolean;
    unionGreenHits: number;
    anyOrangeHit: boolean;
    anyJointHit: boolean;
  } {
    const actualSet = new Set(actual.mainNumbers);
    const greenHits = primaryGreens.filter((num) => actualSet.has(num)).length;
    const orangeHit = primaryOrange === actual.specialNumber;
    const pool12Hits = pool12.slice(0, 12).filter((num) => actualSet.has(num)).length;

    const unionSet = new Set<number>();
    let anyOrangeHit = false;
    let anyJointHit = false;
    for (const ticket of tickets) {
      let ticketHits = 0;
      for (const num of ticket.greens) {
        unionSet.add(num);
        if (actualSet.has(num)) ticketHits += 1;
      }
      const tOrange = ticket.orange === actual.specialNumber;
      if (tOrange) anyOrangeHit = true;
      if (tOrange && ticketHits > 0) anyJointHit = true;
    }
    const unionGreenHits = [...unionSet].filter((num) => actualSet.has(num)).length;

    const greenReward =
      greenHits / this.rules.mainCount +
      (greenHits >= 2 ? 0.25 : 0) +
      (greenHits >= 3 ? 0.75 : 0) +
      0.3 * (pool12Hits / this.rules.mainCount);

    const anyTop3OrangeHit = anyOrangeHit || orangeHit;
    const orangeReward = 0.65 * (orangeHit ? 1 : 0) + 0.35 * (anyTop3OrangeHit ? 1 : 0);
    const reward = 0.55 * greenReward + 0.45 * orangeReward;

    return {
      reward,
      greenReward,
      orangeReward,
      greenHits,
      orangeHit,
      pool12Hits,
      anyTop3OrangeHit,
      unionGreenHits,
      anyOrangeHit,
      anyJointHit,
    };
  }

  private updateTracker(
    tracker: RewardTracker,
    hour: 13 | 21,
    stats: {
      reward: number;
      greenReward: number;
      orangeReward: number;
      greenHits: number;
      orangeHit: boolean;
      unionGreenHits: number;
      anyOrangeHit: boolean;
      anyJointHit: boolean;
    },
  ): void {
    tracker.decayedGreenRewardSum =
      tracker.decayedGreenRewardSum * DECAY_PER_DRAW + stats.greenReward;
    tracker.decayedOrangeRewardSum =
      tracker.decayedOrangeRewardSum * DECAY_PER_DRAW + stats.orangeReward;
    tracker.decayedRewardSum = tracker.decayedRewardSum * DECAY_PER_DRAW + stats.reward;
    tracker.decayedCount = tracker.decayedCount * DECAY_PER_DRAW + 1;
    tracker.totalEvaluated += 1;
    tracker.totalGreenHits += stats.greenHits;
    tracker.greenAnyHits += stats.greenHits > 0 ? 1 : 0;
    tracker.greenAtLeast3Hits += stats.greenHits >= 3 ? 1 : 0;
    tracker.orangeHits += stats.orangeHit ? 1 : 0;
    tracker.coverageUnionGreensSum += stats.unionGreenHits;
    tracker.coverageOrangeAnyHits += stats.anyOrangeHit ? 1 : 0;
    tracker.coverageJointHits += stats.anyJointHit ? 1 : 0;
    tracker.rewardSum += stats.reward;
    tracker.recentRewards.push(stats.reward);
    if (tracker.recentRewards.length > 10) tracker.recentRewards.shift();

    if (hour === 13) {
      tracker.h13Count += 1;
      tracker.h13GreenRewardSum += stats.greenReward;
      tracker.h13OrangeRewardSum += stats.orangeReward;
      tracker.h13GreenSum += stats.greenHits;
      tracker.h13OrangeHits += stats.orangeHit ? 1 : 0;
    } else {
      tracker.h21Count += 1;
      tracker.h21GreenRewardSum += stats.greenReward;
      tracker.h21OrangeRewardSum += stats.orangeReward;
      tracker.h21GreenSum += stats.greenHits;
      tracker.h21OrangeHits += stats.orangeHit ? 1 : 0;
    }
  }

  private normalizeWeightsWithFloor(
    rawScores: Record<MetaModelId, number>,
    baseline: number,
    seenDraws: number,
  ): Record<MetaModelId, number> {
    const ids = MODEL_META.map((m) => m.id);
    const uniform = 1 / ids.length;
    if (seenDraws === 0) {
      return Object.fromEntries(ids.map((id) => [id, uniform])) as Record<MetaModelId, number>;
    }

    const maxLift = Math.max(...ids.map((id) => rawScores[id] - baseline));
    const expValues = ids.map((id) =>
      Math.exp(HEDGE_ETA * Math.max(-1.5, Math.min(1.5, rawScores[id] - baseline))),
    );
    const expSum = expValues.reduce((sum, value) => sum + value, 0) || 1;
    let weights = expValues.map((value) => value / expSum);

    weights = weights.map((value) => Math.max(WEIGHT_FLOOR, value));
    const floorSum = weights.reduce((sum, value) => sum + value, 0) || 1;
    weights = weights.map((value) => value / floorSum);

    let confidence = Math.min(1, seenDraws / 30);
    if (maxLift <= 0.005) {
      confidence *= 0.5;
    }
    const shrunk = weights.map((value) => value * confidence + uniform * (1 - confidence));
    const total = shrunk.reduce((sum, value) => sum + value, 0) || 1;

    return Object.fromEntries(
      ids.map((id, index) => [id, shrunk[index] / total]),
    ) as Record<MetaModelId, number>;
  }

  private computeWeightsForTrackers(
    trackers: Record<MetaModelId, RewardTracker>,
    targetHour: 13 | 21,
  ): {
    greenWeights: Record<MetaModelId, number>;
    orangeWeights: Record<MetaModelId, number>;
    overall: Record<MetaModelId, number>;
    hourSpecific: Record<MetaModelId, number>;
  } {
    const ids = MODEL_META.map((m) => m.id);
    const maxSeen = Math.max(...ids.map((id) => trackers[id].totalEvaluated));
    const hourSeen = Math.max(
      ...ids.map((id) => (targetHour === 13 ? trackers[id].h13Count : trackers[id].h21Count)),
    );

    const greenRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        return [
          id,
          t.decayedCount > 0 ? t.decayedGreenRewardSum / t.decayedCount : this.baselineGreenReward,
        ];
      }),
    ) as Record<MetaModelId, number>;
    const orangeRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        return [
          id,
          t.decayedCount > 0
            ? t.decayedOrangeRewardSum / t.decayedCount
            : this.baselineOrangeReward,
        ];
      }),
    ) as Record<MetaModelId, number>;

    const greenOverall = this.normalizeWeightsWithFloor(
      greenRaw,
      this.baselineGreenReward,
      maxSeen,
    );
    const orangeOverall = this.normalizeWeightsWithFloor(
      orangeRaw,
      this.baselineOrangeReward,
      maxSeen,
    );

    const greenHourRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        const count = targetHour === 13 ? t.h13Count : t.h21Count;
        const sum = targetHour === 13 ? t.h13GreenRewardSum : t.h21GreenRewardSum;
        return [id, count > 0 ? sum / count : this.baselineGreenReward];
      }),
    ) as Record<MetaModelId, number>;
    const orangeHourRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        const count = targetHour === 13 ? t.h13Count : t.h21Count;
        const sum = targetHour === 13 ? t.h13OrangeRewardSum : t.h21OrangeRewardSum;
        return [id, count > 0 ? sum / count : this.baselineOrangeReward];
      }),
    ) as Record<MetaModelId, number>;

    const greenHour = this.normalizeWeightsWithFloor(
      greenHourRaw,
      this.baselineGreenReward,
      hourSeen,
    );
    const orangeHour = this.normalizeWeightsWithFloor(
      orangeHourRaw,
      this.baselineOrangeReward,
      hourSeen,
    );

    const blendMap = (
      a: Record<MetaModelId, number>,
      b: Record<MetaModelId, number>,
      bWeight: number,
    ): Record<MetaModelId, number> => {
      const out = Object.fromEntries(
        ids.map((id) => [id, a[id] * (1 - bWeight) + b[id] * bWeight]),
      ) as Record<MetaModelId, number>;
      const total = ids.reduce((sum, id) => sum + out[id], 0) || 1;
      ids.forEach((id) => {
        out[id] /= total;
      });
      return out;
    };

    const greenWeights = hourSeen >= 8 ? blendMap(greenOverall, greenHour, 0.3) : greenOverall;
    const orangeWeights = hourSeen >= 8 ? blendMap(orangeOverall, orangeHour, 0.3) : orangeOverall;
    const overall = blendMap(greenWeights, orangeWeights, 0.45);
    const hourSpecific = blendMap(greenHour, orangeHour, 0.45);

    return { greenWeights, orangeWeights, overall, hourSpecific };
  }

  private ensureThreeUniqueTickets(
    tickets: CoverageTicket[],
    fallbackPool: readonly number[],
    fallbackOranges: readonly number[],
  ): CoverageTicket[] {
    const usedGreens = new Set<number>();
    const usedOranges = new Set<number>();
    const pool = [
      ...new Set([
        ...fallbackPool,
        ...Array.from(
          { length: this.rules.mainMax - this.rules.mainMin + 1 },
          (_, i) => i + this.rules.mainMin,
        ),
      ]),
    ];
    const oranges = [
      ...new Set([
        ...fallbackOranges,
        ...Array.from(
          { length: this.rules.specialMax - this.rules.specialMin + 1 },
          (_, i) => i + this.rules.specialMin,
        ),
      ]),
    ];

    const normalized: CoverageTicket[] = [];
    for (let index = 0; index < 3; index += 1) {
      const source = tickets[index];
      const greens: number[] = [];
      for (const num of source?.greens ?? []) {
        if (!usedGreens.has(num) && num >= this.rules.mainMin && num <= this.rules.mainMax) {
          greens.push(num);
          usedGreens.add(num);
        }
        if (greens.length >= this.rules.mainCount) break;
      }
      for (const num of pool) {
        if (greens.length >= this.rules.mainCount) break;
        if (!usedGreens.has(num)) {
          greens.push(num);
          usedGreens.add(num);
        }
      }
      greens.sort((a, b) => a - b);

      let orange = source?.orange ?? oranges[0];
      if (
        usedOranges.has(orange) ||
        orange < this.rules.specialMin ||
        orange > this.rules.specialMax
      ) {
        orange = oranges.find((cand) => !usedOranges.has(cand)) ?? oranges[0];
      }
      usedOranges.add(orange);
      normalized.push({ greens, orange });
    }
    return normalized;
  }

  /** 7th expert: captures fast 14-draw hot streaks, 3-draw echoes, and short-cycle links. */
  private runShortMomentumModel(train: readonly EventRecord[]): MetaModelPick {
    const window = train.slice(-14);
    const echo3 = train.slice(-3);
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );

    const decayGreen = new Map<number, number>();
    const echoCounts = new Map<number, number>();
    const pairCounts = new Map<string, number>();
    const decayOrange = new Map<number, number>();
    const linkCounts = new Map<string, number>();

    window.forEach((record, idx) => {
      const age = window.length - 1 - idx;
      const w = Math.exp(-age / 5);
      decayOrange.set(record.specialNumber, (decayOrange.get(record.specialNumber) ?? 0) + w);
      for (const num of record.mainNumbers) {
        decayGreen.set(num, (decayGreen.get(num) ?? 0) + w);
        const lKey = `${num},${record.specialNumber}`;
        linkCounts.set(lKey, (linkCounts.get(lKey) ?? 0) + w);
      }
      for (let i = 0; i < record.mainNumbers.length; i += 1) {
        for (let j = i + 1; j < record.mainNumbers.length; j += 1) {
          const pk = pairKey(record.mainNumbers[i], record.mainNumbers[j]);
          pairCounts.set(pk, (pairCounts.get(pk) ?? 0) + w);
        }
      }
    });

    echo3.forEach((record, idx) => {
      const boost = idx === echo3.length - 1 ? 1.0 : idx === echo3.length - 2 ? 0.75 : 0.5;
      for (const num of record.mainNumbers) {
        echoCounts.set(num, (echoCounts.get(num) ?? 0) + boost);
      }
    });

    const maxDecay = Math.max(0.01, ...decayGreen.values());
    const maxEcho = Math.max(0.01, ...echoCounts.values());
    const maxPair = Math.max(0.01, ...pairCounts.values());
    const lastGreens = train.at(-1)?.mainNumbers ?? [];

    const scoreMap = new Map<number, number>();
    for (const num of allNums) {
      const dScore = (decayGreen.get(num) ?? 0) / maxDecay;
      const eScore = (echoCounts.get(num) ?? 0) / maxEcho;
      const synScore = lastGreens.length
        ? average(lastGreens.map((lg) => (pairCounts.get(pairKey(lg, num)) ?? 0) / maxPair))
        : 0;
      scoreMap.set(num, 0.55 * dScore + 0.3 * eScore + 0.15 * synScore);
    }

    const rankedNums = [...allNums].sort(
      (a, b) => (scoreMap.get(b) ?? 0) - (scoreMap.get(a) ?? 0) || a - b,
    );
    const primaryGreens = rankedNums.slice(0, this.rules.mainCount).sort((a, b) => a - b);

    const maxOrange = Math.max(0.01, ...decayOrange.values());
    const rankedOranges = [...allSpecials].sort((a, b) => {
      const score = (special: number) => {
        const rec = (decayOrange.get(special) ?? 0) / maxOrange;
        const link = average(
          primaryGreens.map((g) => (linkCounts.get(`${g},${special}`) ?? 0) / maxDecay),
        );
        return 0.6 * rec + 0.4 * link;
      };
      return score(b) - score(a) || a - b;
    });

    const tickets = this.ensureThreeUniqueTickets(
      [
        { greens: primaryGreens, orange: rankedOranges[0] },
        { greens: rankedNums.slice(5, 10), orange: rankedOranges[1] },
        { greens: rankedNums.slice(10, 15), orange: rankedOranges[2] },
      ],
      rankedNums,
      rankedOranges,
    );

    return {
      id: 'short-momentum',
      label: MODEL_LABELS['short-momentum'],
      greens: primaryGreens,
      orange: rankedOranges[0],
      tickets,
      candidatePool: rankedNums.slice(0, 18),
    };
  }

  private runGreenEnsembleModel(train: readonly EventRecord[]): MetaModelPick {
    const counts = new Map<number, number>();
    const recentCounts = new Map<number, number>();
    const decayCounts = new Map<number, number>();
    const lastSeen = new Map<number, number>();
    const gaps = new Map<number, number[]>();
    const pairCounts = new Map<string, number>();
    let totalWeight = 0;

    train.forEach((record, index) => {
      const weight = Math.exp(-(train.length - 1 - index) / 30);
      totalWeight += weight;
      const inRecent = index >= train.length - 60;
      for (const num of record.mainNumbers) {
        counts.set(num, (counts.get(num) ?? 0) + 1);
        decayCounts.set(num, (decayCounts.get(num) ?? 0) + weight);
        if (inRecent) recentCounts.set(num, (recentCounts.get(num) ?? 0) + 1);
        const prev = lastSeen.get(num);
        if (prev !== undefined) {
          const list = gaps.get(num) ?? [];
          list.push(index - prev);
          gaps.set(num, list);
        }
        lastSeen.set(num, index);
      }
      for (let i = 0; i < record.mainNumbers.length; i += 1) {
        for (let j = i + 1; j < record.mainNumbers.length; j += 1) {
          const key = pairKey(record.mainNumbers[i], record.mainNumbers[j]);
          pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
        }
      }
    });

    const maxCount = Math.max(1, ...counts.values());
    const maxRecent = Math.max(1, ...recentCounts.values());
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const maxBayesian = Math.max(
      ...allNums.map((num) => (1 + (decayCounts.get(num) ?? 0)) / (7 + totalWeight)),
    );
    const anchors = train.at(-1)?.mainNumbers ?? [];

    const scoreMap = new Map<number, number>();
    for (const num of allNums) {
      const bayesian = (1 + (decayCounts.get(num) ?? 0)) / (7 + totalWeight) / maxBayesian;
      const avgGap = average(gaps.get(num) ?? []);
      const overdue = Math.min(
        1,
        (train.length - 1 - (lastSeen.get(num) ?? -1)) / (avgGap || train.length),
      );
      const withAnchors = anchors.length
        ? average(anchors.map((a) => (pairCounts.get(pairKey(a, num)) ?? 0) / train.length))
        : 0;
      const score =
        0.38 * bayesian +
        0.22 * ((recentCounts.get(num) ?? 0) / maxRecent) +
        0.15 * ((counts.get(num) ?? 0) / maxCount) +
        0.15 * overdue +
        0.1 * withAnchors;
      scoreMap.set(num, score);
    }

    const rankedNums = [...allNums].sort(
      (a, b) => (scoreMap.get(b) ?? 0) - (scoreMap.get(a) ?? 0) || a - b,
    );
    const primaryGreens = rankedNums.slice(0, this.rules.mainCount).sort((a, b) => a - b);

    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );
    const specialTotals = new Map<number, number>();
    const specialGreenHits = new Map<number, Map<number, number>>();
    for (const record of train) {
      specialTotals.set(record.specialNumber, (specialTotals.get(record.specialNumber) ?? 0) + 1);
      let gMap = specialGreenHits.get(record.specialNumber);
      if (!gMap) {
        gMap = new Map();
        specialGreenHits.set(record.specialNumber, gMap);
      }
      for (const g of record.mainNumbers) {
        gMap.set(g, (gMap.get(g) ?? 0) + 1);
      }
    }

    const rankedOranges = [...allSpecials].sort((a, b) => {
      const score = (special: number) => {
        const total = specialTotals.get(special) ?? 0;
        if (!total) return 0;
        const gMap = specialGreenHits.get(special);
        return average(primaryGreens.map((g) => (gMap?.get(g) ?? 0) / total));
      };
      return score(b) - score(a) || a - b;
    });

    const tickets = this.ensureThreeUniqueTickets(
      [
        { greens: primaryGreens, orange: rankedOranges[0] },
        { greens: rankedNums.slice(5, 10), orange: rankedOranges[1] },
        { greens: rankedNums.slice(10, 15), orange: rankedOranges[2] },
      ],
      rankedNums,
      rankedOranges,
    );

    return {
      id: 'green-ensemble',
      label: MODEL_LABELS['green-ensemble'],
      greens: primaryGreens,
      orange: rankedOranges[0],
      tickets,
      candidatePool: rankedNums.slice(0, 18),
    };
  }

  /** Strictly anchored to train's latest date (never uses wall-clock Date.now()). */
  private runRecentPatternModel(train: readonly EventRecord[]): MetaModelPick {
    const endDate = train.at(-1)!.date;
    const startDate = addDaysToIsoDate(endDate, -29);
    const recent = train.filter((record) => record.date >= startDate && record.date <= endDate);
    const sample = recent.length >= 8 ? recent : train.slice(-Math.min(40, train.length));

    const mainCounts = new Map<number, number>();
    const pairCounts = new Map<string, number>();
    const specialLinks = new Map<string, number>();
    const specialCounts = new Map<number, number>();

    for (const record of sample) {
      specialCounts.set(record.specialNumber, (specialCounts.get(record.specialNumber) ?? 0) + 1);
      for (const num of record.mainNumbers) {
        mainCounts.set(num, (mainCounts.get(num) ?? 0) + 1);
        const sKey = `${num},${record.specialNumber}`;
        specialLinks.set(sKey, (specialLinks.get(sKey) ?? 0) + 1);
      }
      for (let i = 0; i < record.mainNumbers.length; i += 1) {
        for (let j = i + 1; j < record.mainNumbers.length; j += 1) {
          const pKey = pairKey(record.mainNumbers[i], record.mainNumbers[j]);
          pairCounts.set(pKey, (pairCounts.get(pKey) ?? 0) + 1);
        }
      }
    }

    const hotPairs = [...pairCounts.entries()]
      .map(([key, count]) => {
        const [first, second] = key.split(',').map(Number);
        return { first, second, count };
      })
      .sort((a, b) => b.count - a.count || a.first - b.first || a.second - b.second);

    const maxPair = Math.max(1, ...pairCounts.values());
    const maxMain = Math.max(1, ...mainCounts.values());
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );

    const rankedNums = [...allNums].sort(
      (a, b) => (mainCounts.get(b) ?? 0) - (mainCounts.get(a) ?? 0) || a - b,
    );
    const fallbackOranges = [...allSpecials].sort(
      (a, b) => (specialCounts.get(b) ?? 0) - (specialCounts.get(a) ?? 0) || a - b,
    );

    const seedPairs = hotPairs.slice(0, 3);
    const rawTickets: CoverageTicket[] = seedPairs.map((seed) => {
      const greens = [seed.first, seed.second];
      while (greens.length < this.rules.mainCount) {
        const next = allNums
          .filter((num) => !greens.includes(num))
          .sort((a, b) => {
            const score = (num: number) =>
              0.7 *
                average(greens.map((sel) => (pairCounts.get(pairKey(sel, num)) ?? 0) / maxPair)) +
              0.3 * ((mainCounts.get(num) ?? 0) / maxMain);
            return score(b) - score(a) || a - b;
          })[0];
        if (next === undefined) break;
        greens.push(next);
      }
      greens.sort((a, b) => a - b);
      const orange = [...allSpecials].sort((a, b) => {
        const linkSum = (special: number) =>
          greens.reduce((sum, g) => sum + (specialLinks.get(`${g},${special}`) ?? 0), 0);
        return linkSum(b) - linkSum(a) || a - b;
      })[0];
      return { greens, orange };
    });

    const tickets = this.ensureThreeUniqueTickets(rawTickets, rankedNums, fallbackOranges);
    return {
      id: 'recent-pattern',
      label: MODEL_LABELS['recent-pattern'],
      greens: tickets[0].greens,
      orange: tickets[0].orange,
      tickets,
      candidatePool: rankedNums.slice(0, 18),
    };
  }

  private runSpecialTransitionModel(train: readonly EventRecord[]): MetaModelPick {
    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );
    const lastSpecial = train.at(-1)!.specialNumber;
    const transitions = new Map<number, number>();
    const recent30 = train.slice(-30);
    const recentCounts = new Map<number, number>();
    const lastIndex = new Map<number, number>();
    const gaps = new Map<number, number[]>();

    train.forEach((record, index) => {
      if (index > 0 && train[index - 1].specialNumber === lastSpecial) {
        transitions.set(record.specialNumber, (transitions.get(record.specialNumber) ?? 0) + 1);
      }
      const prev = lastIndex.get(record.specialNumber);
      if (prev !== undefined) {
        const list = gaps.get(record.specialNumber) ?? [];
        list.push(index - prev);
        gaps.set(record.specialNumber, list);
      }
      lastIndex.set(record.specialNumber, index);
    });
    recent30.forEach((record) =>
      recentCounts.set(record.specialNumber, (recentCounts.get(record.specialNumber) ?? 0) + 1),
    );

    const maxTrans = Math.max(1, ...transitions.values());
    const maxRecent = Math.max(1, ...recentCounts.values());

    const rankedOranges = [...allSpecials].sort((a, b) => {
      const score = (special: number) => {
        const trans = (transitions.get(special) ?? 0) / maxTrans;
        const rec = (recentCounts.get(special) ?? 0) / maxRecent;
        const avgGap = average(gaps.get(special) ?? []) || 12;
        const drawsSince = train.length - 1 - (lastIndex.get(special) ?? -1);
        const overdueNorm = Math.min(1.5, Math.max(0, (drawsSince - avgGap) / avgGap));
        return 0.5 * trans + 0.3 * rec + 0.2 * overdueNorm;
      };
      return score(b) - score(a) || a - b;
    });

    const specialGreenCounts = new Map<number, Map<number, number>>();
    for (const record of train) {
      let gMap = specialGreenCounts.get(record.specialNumber);
      if (!gMap) {
        gMap = new Map();
        specialGreenCounts.set(record.specialNumber, gMap);
      }
      for (const g of record.mainNumbers) gMap.set(g, (gMap.get(g) ?? 0) + 1);
    }

    const topOranges = rankedOranges.slice(0, 3);
    const poolSet = new Set<number>();
    const rawTickets: CoverageTicket[] = topOranges.map((orange) => {
      const gMap = specialGreenCounts.get(orange) ?? new Map<number, number>();
      const greens = [...gMap.entries()]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, this.rules.mainCount)
        .map(([num]) => num)
        .sort((a, b) => a - b);
      greens.forEach((g) => poolSet.add(g));
      return { greens, orange };
    });

    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const fallbackPool = [...poolSet, ...allNums.filter((n) => !poolSet.has(n))];
    const tickets = this.ensureThreeUniqueTickets(rawTickets, fallbackPool, rankedOranges);

    return {
      id: 'special-transition',
      label: MODEL_LABELS['special-transition'],
      greens: tickets[0].greens,
      orange: tickets[0].orange,
      tickets,
      candidatePool: fallbackPool.slice(0, 18),
    };
  }

  private runAllModels(
    train: readonly EventRecord[],
    targetDate: string,
    targetHour: 13 | 21,
  ): {
    picks: MetaModelPick[];
    tabooNumbers: Set<number>;
  } {
    const [, monthStr, dayStr] = targetDate.split('-');
    const targetMonth = Number(monthStr);
    const targetDay = Number(dayStr);
    const targetWeek = getWeekOfMonth(targetDay);
    const basis = train.at(-1);

    const { dayData, monthData } = this.calendarService.analyzeDayAndMonth(
      train,
      targetDay,
      targetMonth,
    );
    const dayAnalysis = [dayData];
    const monthAnalysis = [monthData];

    const calForecast = this.calendarService.forecastForDayAndMonth(
      train,
      dayAnalysis,
      monthAnalysis,
      targetDay,
      targetMonth,
      targetHour,
      targetWeek,
      [],
      undefined,
      true,
      true,
    );
    const calTickets = this.ensureThreeUniqueTickets(
      calForecast.tickets.slice(0, 3).map((t) => ({ greens: t.greens, orange: t.orange })),
      calForecast.candidatePool18,
      [calForecast.suggestedOrange],
    );
    const calendarPick: MetaModelPick = {
      id: 'calendar',
      label: MODEL_LABELS.calendar,
      greens: [...calForecast.suggestedGreens].sort((a, b) => a - b),
      orange: calForecast.suggestedOrange,
      tickets: calTickets,
      candidatePool: calForecast.candidatePool18,
    };

    const matrixForecast = this.matrixService.forecast(train, basis, {
      scope: { type: 'all' },
      excludeBasisGreens: false,
      alreadySorted: true,
    });
    const matrixTickets = this.ensureThreeUniqueTickets(
      matrixForecast.tickets.map((t) => ({ greens: t.greens, orange: t.orange })),
      matrixForecast.candidatePool,
      matrixForecast.tickets.map((t) => t.orange),
    );
    const matrixPick: MetaModelPick = {
      id: 'matrix',
      label: MODEL_LABELS.matrix,
      greens: matrixTickets[0].greens,
      orange: matrixTickets[0].orange,
      tickets: matrixTickets,
      candidatePool: matrixForecast.candidatePool,
    };

    const hybridForecast = this.hybridService.forecastHybrid(train, dayAnalysis, monthAnalysis, {
      targetDay,
      targetMonth,
      targetHour,
      targetWeek,
      basisRecord: basis,
      excludeBasisGreens: false,
      preferWarmTier: true,
      alreadySorted: true,
      precomputedCalendarForecast: calForecast,
      precomputedAllMatrixForecast: matrixForecast,
    });
    const hybridTickets = this.ensureThreeUniqueTickets(
      hybridForecast.tickets.map((t) => ({ greens: t.greens, orange: t.orange })),
      hybridForecast.candidatePool18,
      hybridForecast.tickets.map((t) => t.orange),
    );
    const hybridPick: MetaModelPick = {
      id: 'hybrid',
      label: MODEL_LABELS.hybrid,
      greens: hybridTickets[0].greens,
      orange: hybridTickets[0].orange,
      tickets: hybridTickets,
      candidatePool: hybridForecast.candidatePool18,
    };

    const greenEnsemblePick = this.runGreenEnsembleModel(train);
    const recentPatternPick = this.runRecentPatternModel(train);
    const specialTransitionPick = this.runSpecialTransitionModel(train);
    const shortMomentumPick = this.runShortMomentumModel(train);
    const sevenDayPick = this.runSevenDayWarmHotModel(train);

    return {
      picks: [
        hybridPick,
        calendarPick,
        matrixPick,
        greenEnsemblePick,
        recentPatternPick,
        specialTransitionPick,
        shortMomentumPick,
        sevenDayPick,
      ],
      tabooNumbers: new Set(calForecast.avoidNumbers),
    };
  }

  private computeSevenDayBuckets(train: readonly EventRecord[]): {
    startDate: string;
    endDate: string;
    drawCount: number;
    excludedZeroNumbers: number[];
    freshOneNumbers: number[];
    warmNumbers: Array<{ number: number; count: number }>;
    hotNumbers: Array<{ number: number; count: number }>;
    priorityWatchlist: number[];
    activePoolCount: number;
    counts: Map<number, number>;
    pairCounts: Map<string, number>;
    specialLinks: Map<string, number>;
    specialCounts: Map<number, number>;
    lastSeenOffset: Map<number, number>;
  } {
    const endDate = train.at(-1)?.date ?? new Date().toISOString().slice(0, 10);
    const startDate = addDaysToIsoDate(endDate, -6);
    const inRange = train.filter((r) => r.date >= startDate && r.date <= endDate);
    const win = inRange.length >= 6 ? inRange : train.slice(-Math.min(12, train.length));
    const effectiveStart = win[0]?.date ?? startDate;
    const effectiveEnd = win.at(-1)?.date ?? endDate;

    const counts = new Map<number, number>();
    const pairCounts = new Map<string, number>();
    const specialLinks = new Map<string, number>();
    const specialCounts = new Map<number, number>();
    const lastSeenOffset = new Map<number, number>();

    for (let n = this.rules.mainMin; n <= this.rules.mainMax; n += 1) {
      counts.set(n, 0);
    }

    for (let idx = 0; idx < win.length; idx += 1) {
      const record = win[idx];
      const offsetFromLatest = win.length - 1 - idx; // 0 = latest draw
      specialCounts.set(record.specialNumber, (specialCounts.get(record.specialNumber) ?? 0) + 1);
      for (const num of record.mainNumbers) {
        counts.set(num, (counts.get(num) ?? 0) + 1);
        lastSeenOffset.set(num, offsetFromLatest);
        const lKey = `${num},${record.specialNumber}`;
        specialLinks.set(lKey, (specialLinks.get(lKey) ?? 0) + 1);
      }
      for (let i = 0; i < record.mainNumbers.length; i += 1) {
        for (let j = i + 1; j < record.mainNumbers.length; j += 1) {
          const pk = pairKey(record.mainNumbers[i], record.mainNumbers[j]);
          pairCounts.set(pk, (pairCounts.get(pk) ?? 0) + 1);
        }
      }
    }

    const hotThreshold = Math.max(4, Math.ceil(win.length * 0.29));
    const excludedZeroNumbers: number[] = [];
    const freshOneNumbers: number[] = [];
    const warmNumbers: Array<{ number: number; count: number }> = [];
    const hotNumbers: Array<{ number: number; count: number }> = [];

    for (let n = this.rules.mainMin; n <= this.rules.mainMax; n += 1) {
      const c = counts.get(n) ?? 0;
      if (c === 0) excludedZeroNumbers.push(n);
      else if (c === 1) freshOneNumbers.push(n);
      else if (c < hotThreshold) warmNumbers.push({ number: n, count: c });
      else hotNumbers.push({ number: n, count: c });
    }

    const priorityWatchlist = [
      ...warmNumbers.map((x) => x.number),
      ...hotNumbers.map((x) => x.number),
    ].sort((a, b) => a - b);

    const totalMain = this.rules.mainMax - this.rules.mainMin + 1;
    return {
      startDate: effectiveStart,
      endDate: effectiveEnd,
      drawCount: win.length,
      excludedZeroNumbers,
      freshOneNumbers,
      warmNumbers,
      hotNumbers,
      priorityWatchlist,
      activePoolCount: totalMain - excludedZeroNumbers.length,
      counts,
      pairCounts,
      specialLinks,
      specialCounts,
      lastSeenOffset,
    };
  }

  /** 8th expert: 7-day filter pruning 0-hit cold numbers and prioritizing Vùng Ấm + Nóng Cao. */
  private runSevenDayWarmHotModel(train: readonly EventRecord[]): MetaModelPick {
    const sevenDay = this.computeSevenDayBuckets(train);
    const warmSet = new Set(sevenDay.warmNumbers.map((x) => x.number));
    const hotSet = new Set(sevenDay.hotNumbers.map((x) => x.number));
    const freshSet = new Set(sevenDay.freshOneNumbers);
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );
    const maxPair = Math.max(1, ...sevenDay.pairCounts.values());
    const lastGreens = train.at(-1)?.mainNumbers ?? [];

    const scoreMap = new Map<number, number>();
    for (const num of allNums) {
      let base = 0.01; // 0 hits in last 7 days
      if (warmSet.has(num)) base = 1.0;
      else if (hotSet.has(num)) base = 0.95;
      else if (freshSet.has(num)) base = 0.35;

      const offset = sevenDay.lastSeenOffset.get(num);
      const recencyBonus =
        offset !== undefined ? Math.max(0, 0.25 * (1 - offset / Math.max(1, sevenDay.drawCount))) : 0;
      const synBonus = lastGreens.length
        ? 0.25 *
          average(lastGreens.map((lg) => (sevenDay.pairCounts.get(pairKey(lg, num)) ?? 0) / maxPair))
        : 0;
      scoreMap.set(num, base + recencyBonus + synBonus);
    }

    const rankedNums = [...allNums].sort(
      (a, b) => (scoreMap.get(b) ?? 0) - (scoreMap.get(a) ?? 0) || a - b,
    );
    const primaryGreens = rankedNums.slice(0, this.rules.mainCount).sort((a, b) => a - b);

    const maxSpecial = Math.max(1, ...sevenDay.specialCounts.values());
    const rankedOranges = [...allSpecials].sort((a, b) => {
      const score = (special: number) => {
        const freq = (sevenDay.specialCounts.get(special) ?? 0) / maxSpecial;
        const link = average(
          primaryGreens.map((g) => (sevenDay.specialLinks.get(`${g},${special}`) ?? 0) / maxPair),
        );
        return 0.6 * freq + 0.4 * link;
      };
      return score(b) - score(a) || a - b;
    });

    const tickets = this.ensureThreeUniqueTickets(
      [
        { greens: primaryGreens, orange: rankedOranges[0] },
        { greens: rankedNums.slice(5, 10), orange: rankedOranges[1] },
        { greens: rankedNums.slice(10, 15), orange: rankedOranges[2] },
      ],
      rankedNums,
      rankedOranges,
    );

    return {
      id: 'seven-day-warm-hot',
      label: MODEL_LABELS['seven-day-warm-hot'],
      greens: primaryGreens,
      orange: rankedOranges[0],
      tickets,
      candidatePool: rankedNums.slice(0, 18),
    };
  }

  private pickBalancedWithSeeds(
    seeds: readonly number[],
    candidates: readonly number[],
    scoreMap: Map<number, number>,
    basisSet: Set<number>,
    preferRepeat: boolean,
  ): number[] {
    const needed = this.rules.mainCount;
    const seedSet = new Set(seeds);
    const pool = [...new Set(candidates)].filter((n) => !seedSet.has(n));
    const remaining = needed - seedSet.size;
    if (remaining <= 0) return [...seedSet].slice(0, needed).sort((a, b) => a - b);

    const topSlice = pool.slice(0, Math.min(12, pool.length));
    let bestCombo: number[] = [...seedSet, ...topSlice.slice(0, remaining)];
    let bestObjective = -Infinity;

    const picked: number[] = [];
    let checks = 0;
    const dfs = (start: number) => {
      if (checks > 650) return;
      if (picked.length === remaining) {
        checks += 1;
        const full = [...seedSet, ...picked];
        let baseScore = 0;
        let lowCount = 0;
        let evenCount = 0;
        let under30Count = 0;
        let repeatCount = 0;
        for (const n of full) {
          baseScore += scoreMap.get(n) ?? 0;
          if (n <= 17) lowCount += 1;
          if (n % 2 === 0) evenCount += 1;
          if (n < 30) under30Count += 1;
          if (basisSet.has(n)) repeatCount += 1;
        }
        const balancedLH = lowCount === 2 || lowCount === 3 ? 0.12 : -0.08;
        const balancedEO = evenCount === 2 || evenCount === 3 ? 0.12 : -0.08;
        const u30Bonus = under30Count >= 4 ? 0.06 : -0.04;
        const repeatBonus = preferRepeat
          ? repeatCount === 1
            ? 0.09
            : repeatCount === 2
              ? 0.03
              : repeatCount >= 3
                ? -0.15
                : -0.02
          : repeatCount === 0
            ? 0.08
            : -0.04 * repeatCount;
        const objective = baseScore + balancedLH + balancedEO + u30Bonus + repeatBonus;
        if (objective > bestObjective) {
          bestObjective = objective;
          bestCombo = full;
        }
        return;
      }
      for (let i = start; i <= topSlice.length - (remaining - picked.length); i += 1) {
        picked.push(topSlice[i]);
        dfs(i + 1);
        picked.pop();
      }
    };
    dfs(0);
    return bestCombo.sort((a, b) => a - b);
  }

  private combineEnsemble(
    picks: readonly MetaModelPick[],
    greenWeights: Record<MetaModelId, number>,
    orangeWeights: Record<MetaModelId, number>,
    basisRecord: EventRecord | null,
    greenMissStreak: Map<number, number>,
    orangeMissStreak: Map<number, number>,
    sevenDay: ReturnType<MetaLearningService['computeSevenDayBuckets']>,
    options: {
      preferRepeatFromBasis: boolean;
      bonusConvergence3Plus: boolean;
    },
  ): {
    primaryGreens: number[];
    primaryOrange: number;
    shortlist12Greens: number[];
    top3Oranges: number[];
    coreAnchors: number[];
    tickets: MetaCoverageTicket[];
    rankedGreens: MetaRankedNumber[];
    rankedOranges: MetaRankedNumber[];
    greenConsensusMap: Map<number, string[]>;
    orangeConsensusMap: Map<number, string[]>;
  } {
    const greenScore = new Map<number, number>();
    const greenSupport = new Map<number, Set<string>>();
    const orangeScore = new Map<number, number>();
    const orangeSupport = new Map<number, Set<string>>();

    const addSupport = (map: Map<number, Set<string>>, num: number, label: string) => {
      let set = map.get(num);
      if (!set) {
        set = new Set();
        map.set(num, set);
      }
      set.add(label);
    };

    for (const pick of picks) {
      const gw = greenWeights[pick.id] ?? 1 / picks.length;
      const ow = orangeWeights[pick.id] ?? 1 / picks.length;
      const primarySet = new Set(pick.greens);
      const coverageSet = new Set(pick.tickets.flatMap((t) => t.greens));
      const poolSet = new Set(pick.candidatePool);

      for (let n = this.rules.mainMin; n <= this.rules.mainMax; n += 1) {
        let contribution = 0;
        if (primarySet.has(n)) {
          contribution += 1.0;
          addSupport(greenSupport, n, pick.label);
        } else if (coverageSet.has(n)) {
          contribution += 0.45;
          addSupport(greenSupport, n, pick.label);
        } else if (poolSet.has(n)) {
          contribution += 0.2;
        }
        if (contribution > 0) {
          greenScore.set(n, (greenScore.get(n) ?? 0) + gw * contribution);
        }
      }

      pick.tickets.forEach((ticket, idx) => {
        const mult = idx === 0 ? 1.0 : idx === 1 ? 0.55 : 0.35;
        orangeScore.set(ticket.orange, (orangeScore.get(ticket.orange) ?? 0) + ow * mult);
        addSupport(orangeSupport, ticket.orange, pick.label);
      });
    }

    const basisSet = new Set(basisRecord?.mainNumbers ?? []);
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, offset) => offset + this.rules.mainMin,
    );
    const allSpecials = Array.from(
      { length: this.rules.specialMax - this.rules.specialMin + 1 },
      (_, offset) => offset + this.rules.specialMin,
    );

    const excludedZeroSet = new Set(sevenDay.excludedZeroNumbers);
    const warmSet = new Set(sevenDay.warmNumbers.map((x) => x.number));
    const hotSet = new Set(sevenDay.hotNumbers.map((x) => x.number));
    const enforce7DayPrune = sevenDay.activePoolCount >= 15;

    const adjustedGreenScore = new Map<number, number>();
    for (const n of allNums) {
      let score = greenScore.get(n) ?? 0;
      const supportCount = greenSupport.get(n)?.size ?? 0;
      if (options.bonusConvergence3Plus && supportCount >= 3) {
        score += 0.08;
      }
      if (!options.preferRepeatFromBasis && basisSet.has(n)) {
        score -= 0.05;
      }
      // 7-day Warm + Hot filter: prune 0-hit absent numbers and prioritize Vùng Ấm + Nóng Cao.
      if (enforce7DayPrune && excludedZeroSet.has(n)) {
        score -= 10;
      } else if (warmSet.has(n)) {
        score += 0.14;
      } else if (hotSet.has(n)) {
        score += 0.12;
      }
      // Anti-staleness penalty: prevents stale numbers from locking in indefinitely.
      const gMiss = greenMissStreak.get(n) ?? 0;
      if (gMiss >= 2) {
        score -= Math.min(0.24, 0.08 * (gMiss - 1));
      }
      adjustedGreenScore.set(n, score);
    }

    const adjustedOrangeScore = new Map<number, number>();
    for (const s of allSpecials) {
      let score = orangeScore.get(s) ?? 0;
      const oMiss = orangeMissStreak.get(s) ?? 0;
      if (oMiss >= 2) {
        score -= Math.min(0.2, 0.1 * (oMiss - 1));
      }
      adjustedOrangeScore.set(s, score);
    }

    const eligibleGreenNums = enforce7DayPrune
      ? allNums.filter((n) => !excludedZeroSet.has(n))
      : allNums;
    const sortedGreenNums = [...eligibleGreenNums].sort(
      (a, b) => (adjustedGreenScore.get(b) ?? 0) - (adjustedGreenScore.get(a) ?? 0) || a - b,
    );
    const sortedOrangeNums = [...allSpecials].sort(
      (a, b) => (adjustedOrangeScore.get(b) ?? 0) - (adjustedOrangeScore.get(a) ?? 0) || a - b,
    );

    const shortlist12Greens = sortedGreenNums.slice(0, 12);
    const top3Oranges = sortedOrangeNums.slice(0, 3);

    const greenConsensusMap = new Map<number, string[]>();
    for (const n of allNums) {
      greenConsensusMap.set(n, [...(greenSupport.get(n) ?? [])]);
    }
    const orangeConsensusMap = new Map<number, string[]>();
    for (const s of allSpecials) {
      orangeConsensusMap.set(s, [...(orangeSupport.get(s) ?? [])]);
    }

    // Core anchors: top #1 overall + top short-momentum / repeat number inside shortlist-12.
    const shortPick = picks.find((p) => p.id === 'short-momentum');
    const shortHotSet = new Set(shortPick?.greens ?? []);
    const anchor1 = shortlist12Greens[0];
    const anchor2 =
      shortlist12Greens.find(
        (n) => n !== anchor1 && (shortHotSet.has(n) || basisSet.has(n)),
      ) ?? shortlist12Greens[1];
    const coreAnchors = [anchor1, anchor2].filter((n): n is number => n !== undefined);

    const shortMomentumAnchor =
      shortlist12Greens.find((n) => shortHotSet.has(n) && n !== anchor1) ??
      shortPick?.greens[0] ??
      shortlist12Greens[2];

    // Core-Wheel 3 Tickets: concentrates core anchors while covering 11–13 distinct top greens.
    const ticket1Greens = this.pickBalancedWithSeeds(
      [],
      sortedGreenNums.slice(0, 10),
      adjustedGreenScore,
      basisSet,
      options.preferRepeatFromBasis,
    );
    const t1Set = new Set(ticket1Greens);

    const ticket2Candidates = [
      ...shortlist12Greens.filter((n) => !t1Set.has(n)),
      ...sortedGreenNums.slice(12, 16),
    ];
    const ticket2Greens = this.pickBalancedWithSeeds(
      coreAnchors,
      ticket2Candidates,
      adjustedGreenScore,
      basisSet,
      options.preferRepeatFromBasis,
    );
    const t12Set = new Set([...ticket1Greens, ...ticket2Greens]);

    const uncoveredInPool12 = shortlist12Greens.filter((n) => !t12Set.has(n));
    const uncoveredNext = sortedGreenNums.slice(12, 17).filter((n) => !t12Set.has(n));
    const ticket3Seeds = [
      ...uncoveredInPool12.slice(0, 3),
      ...(shortMomentumAnchor !== undefined && !t12Set.has(shortMomentumAnchor)
        ? [shortMomentumAnchor]
        : []),
    ];
    const uniqueT3Seeds = [...new Set(ticket3Seeds)].slice(0, 3);
    const ticket3Candidates = [
      ...uncoveredInPool12,
      ...uncoveredNext,
      ...shortlist12Greens.filter((n) => !coreAnchors.includes(n)),
    ];
    const ticket3Greens = this.pickBalancedWithSeeds(
      uniqueT3Seeds,
      ticket3Candidates,
      adjustedGreenScore,
      basisSet,
      true,
    );

    const rawWheel = [
      { label: 'Vé 1 · Chốt Chính Cân bằng', greens: ticket1Greens, orange: top3Oranges[0] },
      { label: 'Vé 2 · Trục Lõi + Cánh #2', greens: ticket2Greens, orange: top3Oranges[1] },
      { label: 'Vé 3 · Xoay Nhịp Nóng + ĐB #3', greens: ticket3Greens, orange: top3Oranges[2] },
    ];

    const tickets: MetaCoverageTicket[] = rawWheel.map((item, idx) => {
      const supportSet = new Set<string>();
      item.greens.forEach((g) =>
        (greenConsensusMap.get(g) ?? []).forEach((label) => supportSet.add(label)),
      );
      return {
        ticketIndex: idx + 1,
        label: item.label,
        greens: item.greens,
        orange: item.orange,
        supportingModels: [...supportSet],
        lowCount: item.greens.filter((n) => n <= 17).length,
        evenCount: item.greens.filter((n) => n % 2 === 0).length,
        under30Count: item.greens.filter((n) => n < 30).length,
        repeatCount: item.greens.filter((n) => basisSet.has(n)).length,
      };
    });

    const rankedGreens: MetaRankedNumber[] = shortlist12Greens.map((num) => {
      const supportingModels = greenConsensusMap.get(num) ?? [];
      const tags: string[] = [];
      if (warmSet.has(num)) tags.push('Ấm 7 ngày');
      else if (hotSet.has(num)) tags.push('Nóng 7 ngày');
      if (coreAnchors.includes(num)) tags.push('Trục lõi');
      if (supportingModels.length >= 4) tags.push('Hội tụ mạnh ≥4 tab');
      else if (supportingModels.length >= 3) tags.push('Đồng thuận ≥3 tab');
      if (shortHotSet.has(num)) tags.push('Nhịp nóng 14 kỳ');
      if (basisSet.has(num)) tags.push('Số lặp kỳ trước');
      return {
        number: num,
        score: Number((adjustedGreenScore.get(num) ?? 0).toFixed(3)),
        consensusCount: supportingModels.length,
        supportingModels,
        tags,
      };
    });

    const rankedOranges: MetaRankedNumber[] = sortedOrangeNums.slice(0, 6).map((num) => {
      const supportingModels = orangeConsensusMap.get(num) ?? [];
      const tags: string[] = [];
      if (top3Oranges.includes(num)) tags.push('Top 3 ĐB');
      if (supportingModels.length >= 3) tags.push('Đồng thuận ĐB ≥3 tab');
      if (basisRecord?.specialNumber === num) tags.push('ĐB kỳ trước');
      return {
        number: num,
        score: Number((adjustedOrangeScore.get(num) ?? 0).toFixed(3)),
        consensusCount: supportingModels.length,
        supportingModels,
        tags,
      };
    });

    return {
      primaryGreens: ticket1Greens,
      primaryOrange: top3Oranges[0],
      shortlist12Greens,
      top3Oranges,
      coreAnchors,
      tickets,
      rankedGreens,
      rankedOranges,
      greenConsensusMap,
      orangeConsensusMap,
    };
  }

  private buildFallbackReport(
    records: readonly EventRecord[],
    options: MetaAnalyzeOptions,
  ): MetaLearningReport {
    const slot =
      options.targetDate && options.targetHour
        ? buildTargetSlot(options.targetDate, options.targetHour, records)
        : records.length
          ? buildTargetSlot(addDaysToIsoDate(records.at(-1)!.date, 1), 13, records)
          : buildTargetSlot(new Date().toISOString().slice(0, 10), 13, []);

    const uniform = 1 / MODEL_META.length;
    const defaultGreens = Array.from(
      { length: this.rules.mainCount },
      (_, i) => i + this.rules.mainMin,
    );
    const shortlist12Greens = Array.from({ length: 12 }, (_, i) => i + this.rules.mainMin);
    const top3Oranges = [1, 2, 3].map((v) => Math.min(this.rules.specialMax, v));
    const defaultTickets: MetaCoverageTicket[] = [0, 1, 2].map((idx) => {
      const greens = Array.from({ length: this.rules.mainCount }, (_, j) =>
        Math.min(this.rules.mainMax, idx * 3 + j + this.rules.mainMin),
      );
      return {
        ticketIndex: idx + 1,
        label: `Vé ${idx + 1}`,
        greens,
        orange: top3Oranges[idx],
        supportingModels: [],
        lowCount: greens.filter((n) => n <= 17).length,
        evenCount: greens.filter((n) => n % 2 === 0).length,
        under30Count: greens.filter((n) => n < 30).length,
        repeatCount: 0,
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      windowDays: WINDOW_DAYS,
      startDate: records[0]?.date ?? slot.targetDate,
      endDate: records.at(-1)?.date ?? slot.targetDate,
      evaluatedDraws: 0,
      signalQuality: 'noisy',
      signalSummary: 'Chưa đủ dữ liệu lịch sử để chạy kiểm chứng walk-forward 30 ngày.',
      targetSlot: {
        date: slot.targetDate,
        hour: slot.targetHour,
        drawId: slot.targetDrawId,
        basisDrawId: slot.basisRecord?.drawId ?? null,
        basisGreens: slot.basisRecord?.mainNumbers ?? [],
        basisOrange: slot.basisRecord?.specialNumber ?? null,
      },
      primaryPick: {
        greens: defaultGreens,
        orange: 1,
        consensusGreenCount: 0,
        orangeConsensusCount: 0,
      },
      shortlist12Greens,
      top3Oranges,
      coreAnchors: defaultGreens.slice(0, 2),
      sevenDayFilter: {
        startDate: slot.targetDate,
        endDate: slot.targetDate,
        drawCount: 0,
        excludedZeroNumbers: [],
        freshOneNumbers: [],
        warmNumbers: [],
        hotNumbers: [],
        priorityWatchlist: defaultGreens,
        activePoolCount: this.rules.mainMax - this.rules.mainMin + 1,
        stats30Day: {
          avgExcludedCount: 0,
          avgPrioritySize: 0,
          priorityAvgHits: 0,
          priorityAtLeast3Rate: 0,
          activePoolAtLeast3Rate: 0,
        },
      },
      coverageTickets: defaultTickets,
      rankedGreens: [],
      rankedOranges: [],
      modelPerformances: MODEL_META.map((meta) => ({
        id: meta.id,
        label: meta.label,
        evaluated: 0,
        weight: uniform,
        greenWeight: uniform,
        orangeWeight: uniform,
        hourWeight: uniform,
        averageGreenHits: 0,
        greenAnyHitRate: 0,
        greenAtLeast3HitRate: 0,
        orangeHitRate: 0,
        coverageUnionAvgGreens: 0,
        coverageOrangeAnyHitRate: 0,
        coverageJointHitRate: 0,
        weightedReward: this.baselineReward,
        baselineReward: this.baselineReward,
        liftOverBaseline: 0,
        greenLiftOverBaseline: 0,
        orangeLiftOverBaseline: 0,
        hour13Evaluated: 0,
        hour13AvgGreens: 0,
        hour13OrangeRate: 0,
        hour21Evaluated: 0,
        hour21AvgGreens: 0,
        hour21OrangeRate: 0,
        trend: 'steady',
      })),
      modelCurrentPicks: [],
      playbookNotes: [
        {
          id: 'need-more-data',
          category: 'discipline',
          title: 'Cần thêm dữ liệu để tự học',
          detail: 'Hệ thống cần tối thiểu ~20 kỳ quay để bắt đầu chạy walk-forward và điều chỉnh trọng số.',
          evidence: `Hiện có ${records.length} kỳ.`,
          tone: 'info',
        },
      ],
      learnedRules: {
        preferRepeatFromBasis: true,
        repeat30DayRate: 0.56,
        convergence3PlusHitRate: 0,
        singleModelHitRate: 0,
        tabooLeakRate: 0,
        balancedStructureRate: 0.44,
      },
      metaSummary: {
        averageGreenHits: 0,
        baselineGreenHits: this.baselineGreenHits,
        greenAnyHitRate: 0,
        greenAtLeast3HitRate: 0,
        orangeHitRate: 0,
        baselineOrangeHitRate: this.baselineOrangeHit,
        coverageUnionAvgGreens: 0,
        coverageOrangeAnyHitRate: 0,
        coverageJointHitRate: 0,
        pool12AvgHits: 0,
        pool12BaselineAvgHits: this.baselinePool12AvgHits,
        pool12AtLeast3Rate: 0,
        pool12BaselineAtLeast3Rate: this.baselinePool12AtLeast3Rate,
        top3OrangeHitRate: 0,
        pool12AndTop3OrangeJointRate: 0,
        anyTicketAtLeast3GreenRate: 0,
        anyTicket3GreenAndOrangeRate: 0,
      },
      recentEvaluations: [],
    };
  }

  public analyze(
    records: readonly EventRecord[],
    options: MetaAnalyzeOptions = {},
  ): MetaLearningReport {
    const sorted = [...records].sort(compareTimestamp);
    const minTrain = Math.min(60, Math.max(15, Math.floor(sorted.length * 0.4)));
    if (sorted.length <= minTrain + 2) {
      return this.buildFallbackReport(sorted, options);
    }

    const latestDate = sorted.at(-1)!.date;
    const cutoffDate = addDaysToIsoDate(latestDate, -(WINDOW_DAYS - 1));
    const candidateIndices: number[] = [];
    for (let i = minTrain; i < sorted.length; i += 1) {
      if (sorted[i].date >= cutoffDate) candidateIndices.push(i);
    }
    if (candidateIndices.length < 10) {
      candidateIndices.length = 0;
      const start = Math.max(minTrain, sorted.length - 30);
      for (let i = start; i < sorted.length; i += 1) candidateIndices.push(i);
    }
    const evalIndices = candidateIndices.slice(-MAX_EVALUATED_DRAWS);

    const trackers = Object.fromEntries(
      MODEL_META.map((meta) => [meta.id, createTracker()]),
    ) as Record<MetaModelId, RewardTracker>;
    const metaTracker = createTracker();
    const greenMissStreak = new Map<number, number>();
    const orangeMissStreak = new Map<number, number>();

    const evaluations: MetaEvaluationRecord[] = [];
    let repeatDrawsCount = 0;
    let conv3Hits = 0;
    let conv3Total = 0;
    let singleHits = 0;
    let singleTotal = 0;
    let tabooLeaks = 0;
    let tabooTotal = 0;
    let balancedDraws = 0;
    let pool12HitSum = 0;
    let pool12AtLeast3Count = 0;
    let top3OrangeHitCount = 0;
    let pool12AndTop3OrangeCount = 0;
    let anyTicketAtLeast3GreenCount = 0;
    let anyTicket3GreenAndOrangeCount = 0;
    let sevenDayExcludedSum = 0;
    let sevenDayPrioritySizeSum = 0;
    let sevenDayPriorityHitsSum = 0;
    let sevenDayPriorityAtLeast3Count = 0;
    let sevenDayActiveAtLeast3Count = 0;

    for (const index of evalIndices) {
      const train = sorted.slice(0, index);
      const actual = sorted[index];
      const basis = train.at(-1) ?? null;
      const targetHour = recordDrawHour(actual);

      const { greenWeights, orangeWeights } = this.computeWeightsForTrackers(trackers, targetHour);
      const sevenDay = this.computeSevenDayBuckets(train);
      const { picks, tabooNumbers } = this.runAllModels(train, actual.date, targetHour);

      const priorRepeatRate =
        evaluations.length >= 6 ? repeatDrawsCount / evaluations.length : 0.56;
      const priorConvRate = conv3Total >= 15 ? conv3Hits / conv3Total : 0.143;
      const priorSingleRate = singleTotal >= 15 ? singleHits / singleTotal : 0.143;

      const ensemble = this.combineEnsemble(
        picks,
        greenWeights,
        orangeWeights,
        basis,
        greenMissStreak,
        orangeMissStreak,
        sevenDay,
        {
          preferRepeatFromBasis: priorRepeatRate >= 0.48,
          bonusConvergence3Plus: priorConvRate > priorSingleRate + 0.005,
        },
      );

      // Track 7-day filter stats strictly causally
      const actualSetFor7d = new Set(actual.mainNumbers);
      const prioritySet7d = new Set(sevenDay.priorityWatchlist);
      const excludedSet7d = new Set(sevenDay.excludedZeroNumbers);
      const priorityHits7d = [...actualSetFor7d].filter((n) => prioritySet7d.has(n)).length;
      const activeHits7d = [...actualSetFor7d].filter((n) => !excludedSet7d.has(n)).length;
      sevenDayExcludedSum += sevenDay.excludedZeroNumbers.length;
      sevenDayPrioritySizeSum += sevenDay.priorityWatchlist.length;
      sevenDayPriorityHitsSum += priorityHits7d;
      if (priorityHits7d >= 3) sevenDayPriorityAtLeast3Count += 1;
      if (activeHits7d >= 3) sevenDayActiveAtLeast3Count += 1;

      const actualSet = new Set(actual.mainNumbers);
      const matchedGreens = ensemble.primaryGreens.filter((n) => actualSet.has(n));
      const missedGreens = ensemble.primaryGreens.filter((n) => !actualSet.has(n));
      const metaStats = this.computeReward(
        ensemble.primaryGreens,
        ensemble.primaryOrange,
        ensemble.tickets.map((t) => ({ greens: t.greens, orange: t.orange })),
        ensemble.shortlist12Greens,
        actual,
      );
      this.updateTracker(metaTracker, targetHour, metaStats);

      // Update causal anti-staleness streaks after observing actual outcome.
      const pickedGreenSet = new Set(ensemble.primaryGreens);
      for (let n = this.rules.mainMin; n <= this.rules.mainMax; n += 1) {
        if (actualSet.has(n)) {
          greenMissStreak.set(n, 0);
        } else if (pickedGreenSet.has(n)) {
          greenMissStreak.set(n, (greenMissStreak.get(n) ?? 0) + 1);
        } else {
          greenMissStreak.set(n, 0);
        }
      }
      for (let s = this.rules.specialMin; s <= this.rules.specialMax; s += 1) {
        if (s === actual.specialNumber) {
          orangeMissStreak.set(s, 0);
        } else if (s === ensemble.primaryOrange) {
          orangeMissStreak.set(s, (orangeMissStreak.get(s) ?? 0) + 1);
        } else {
          orangeMissStreak.set(s, 0);
        }
      }

      // Track target "3 xanh + 1 cam" metrics
      pool12HitSum += metaStats.pool12Hits;
      if (metaStats.pool12Hits >= 3) pool12AtLeast3Count += 1;
      if (metaStats.anyTop3OrangeHit) top3OrangeHitCount += 1;
      if (metaStats.pool12Hits >= 3 && metaStats.anyTop3OrangeHit) pool12AndTop3OrangeCount += 1;

      const ticketHitsList = ensemble.tickets.map((t) => ({
        hits: t.greens.filter((n) => actualSet.has(n)).length,
        orangeHit: t.orange === actual.specialNumber,
        index: t.ticketIndex,
      }));
      if (ticketHitsList.some((item) => item.hits >= 3)) anyTicketAtLeast3GreenCount += 1;
      if (ticketHitsList.some((item) => item.hits >= 3 && item.orangeHit)) {
        anyTicket3GreenAndOrangeCount += 1;
      }

      // Track playbook empirical signals
      if (basis && actual.mainNumbers.some((n) => basis.mainNumbers.includes(n))) {
        repeatDrawsCount += 1;
      }
      for (let n = this.rules.mainMin; n <= this.rules.mainMax; n += 1) {
        const count = ensemble.greenConsensusMap.get(n)?.length ?? 0;
        const hit = actualSet.has(n) ? 1 : 0;
        if (count >= 3) {
          conv3Total += 1;
          conv3Hits += hit;
        } else if (count === 1) {
          singleTotal += 1;
          singleHits += hit;
        }
      }
      if (tabooNumbers.size > 0) {
        tabooTotal += tabooNumbers.size;
        for (const t of tabooNumbers) {
          if (actualSet.has(t)) tabooLeaks += 1;
        }
      }
      const lowCount = actual.mainNumbers.filter((n) => n <= 17).length;
      const evenCount = actual.mainNumbers.filter((n) => n % 2 === 0).length;
      if ((lowCount === 2 || lowCount === 3) && (evenCount === 2 || evenCount === 3)) {
        balancedDraws += 1;
      }

      const modelResults: MetaEvaluationRecord['modelResults'] = [];
      let bestModelLabel = '';
      let bestModelGreenHits = -1;
      let bestModelOrangeHit = false;
      let bestModelScore = -1;

      for (const pick of picks) {
        const stats = this.computeReward(
          pick.greens,
          pick.orange,
          pick.tickets,
          pick.candidatePool.slice(0, 12),
          actual,
        );
        this.updateTracker(trackers[pick.id], targetHour, stats);
        modelResults.push({
          id: pick.id,
          label: pick.label,
          greens: pick.greens,
          orange: pick.orange,
          greenHits: stats.greenHits,
          orangeHit: stats.orangeHit,
        });
        const rankScore = stats.greenHits + (stats.orangeHit ? 2 : 0);
        if (rankScore > bestModelScore) {
          bestModelScore = rankScore;
          bestModelLabel = pick.label;
          bestModelGreenHits = stats.greenHits;
          bestModelOrangeHit = stats.orangeHit;
        }
      }

      let bestTicketIndex = 1;
      let bestTicketGreenHits = -1;
      for (const th of ticketHitsList) {
        if (th.hits > bestTicketGreenHits) {
          bestTicketGreenHits = th.hits;
          bestTicketIndex = th.index;
        }
      }

      evaluations.push({
        drawId: actual.drawId,
        date: actual.date,
        hour: targetHour,
        timestamp: actual.timestamp,
        predictedGreens: ensemble.primaryGreens,
        predictedOrange: ensemble.primaryOrange,
        predictedTickets: ensemble.tickets.map((t) => ({ greens: t.greens, orange: t.orange })),
        actualGreens: [...actual.mainNumbers].sort((a, b) => a - b),
        actualOrange: actual.specialNumber,
        matchedGreens,
        missedGreens,
        greenHits: metaStats.greenHits,
        orangeHit: metaStats.orangeHit,
        coverageGreenHits: metaStats.unionGreenHits,
        coverageOrangeHit: metaStats.anyOrangeHit,
        shortlist12Hits: metaStats.pool12Hits,
        top3OrangeHit: metaStats.anyTop3OrangeHit,
        bestTicketIndex,
        bestTicketGreenHits,
        bestModelLabel,
        bestModelGreenHits,
        bestModelOrangeHit,
        modelResults,
      });
    }

    const targetSlot =
      options.targetDate && options.targetHour
        ? buildTargetSlot(options.targetDate, options.targetHour, sorted)
        : (() => {
            const latest = sorted.at(-1)!;
            const latestHour = recordDrawHour(latest);
            return latestHour === 13
              ? buildTargetSlot(latest.date, 21, sorted)
              : buildTargetSlot(addDaysToIsoDate(latest.date, 1), 13, sorted);
          })();

    const finalWeightSet = this.computeWeightsForTrackers(trackers, targetSlot.targetHour);
    const repeat30DayRate = evaluations.length ? repeatDrawsCount / evaluations.length : 0.56;
    const convergence3PlusHitRate = conv3Total ? conv3Hits / conv3Total : 0.143;
    const singleModelHitRate = singleTotal ? singleHits / singleTotal : 0.143;
    const tabooLeakRate = tabooTotal ? tabooLeaks / tabooTotal : 0;
    const balancedStructureRate = evaluations.length ? balancedDraws / evaluations.length : 0.44;

    const currentSevenDay = this.computeSevenDayBuckets(sorted);
    const currentRun = this.runAllModels(sorted, targetSlot.targetDate, targetSlot.targetHour);
    const finalEnsemble = this.combineEnsemble(
      currentRun.picks,
      finalWeightSet.greenWeights,
      finalWeightSet.orangeWeights,
      targetSlot.basisRecord,
      greenMissStreak,
      orangeMissStreak,
      currentSevenDay,
      {
        preferRepeatFromBasis: repeat30DayRate >= 0.48,
        bonusConvergence3Plus: convergence3PlusHitRate > singleModelHitRate + 0.005,
      },
    );

    const modelPerformances: MetaModelPerformance[] = MODEL_META.map((meta) => {
      const t = trackers[meta.id];
      const evalCount = Math.max(1, t.totalEvaluated);
      const weightedReward = t.decayedCount
        ? t.decayedRewardSum / t.decayedCount
        : this.baselineReward;
      const weightedGreenReward = t.decayedCount
        ? t.decayedGreenRewardSum / t.decayedCount
        : this.baselineGreenReward;
      const weightedOrangeReward = t.decayedCount
        ? t.decayedOrangeRewardSum / t.decayedCount
        : this.baselineOrangeReward;
      const overallAvgReward = t.rewardSum / evalCount;
      const recentAvgReward = t.recentRewards.length ? average(t.recentRewards) : overallAvgReward;
      const trend: MetaModelPerformance['trend'] =
        recentAvgReward > overallAvgReward + 0.04 && recentAvgReward > this.baselineReward
          ? 'hot'
          : recentAvgReward < overallAvgReward - 0.04
            ? 'cooling'
            : 'steady';

      return {
        id: meta.id,
        label: meta.label,
        evaluated: t.totalEvaluated,
        weight: Number(finalWeightSet.overall[meta.id].toFixed(4)),
        greenWeight: Number(finalWeightSet.greenWeights[meta.id].toFixed(4)),
        orangeWeight: Number(finalWeightSet.orangeWeights[meta.id].toFixed(4)),
        hourWeight: Number(finalWeightSet.hourSpecific[meta.id].toFixed(4)),
        averageGreenHits: Number((t.totalGreenHits / evalCount).toFixed(3)),
        greenAnyHitRate: Number((t.greenAnyHits / evalCount).toFixed(4)),
        greenAtLeast3HitRate: Number((t.greenAtLeast3Hits / evalCount).toFixed(4)),
        orangeHitRate: Number((t.orangeHits / evalCount).toFixed(4)),
        coverageUnionAvgGreens: Number((t.coverageUnionGreensSum / evalCount).toFixed(3)),
        coverageOrangeAnyHitRate: Number((t.coverageOrangeAnyHits / evalCount).toFixed(4)),
        coverageJointHitRate: Number((t.coverageJointHits / evalCount).toFixed(4)),
        weightedReward: Number(weightedReward.toFixed(4)),
        baselineReward: Number(this.baselineReward.toFixed(4)),
        liftOverBaseline: Number((weightedReward - this.baselineReward).toFixed(4)),
        greenLiftOverBaseline: Number((weightedGreenReward - this.baselineGreenReward).toFixed(4)),
        orangeLiftOverBaseline: Number(
          (weightedOrangeReward - this.baselineOrangeReward).toFixed(4),
        ),
        hour13Evaluated: t.h13Count,
        hour13AvgGreens: t.h13Count ? Number((t.h13GreenSum / t.h13Count).toFixed(3)) : 0,
        hour13OrangeRate: t.h13Count ? Number((t.h13OrangeHits / t.h13Count).toFixed(4)) : 0,
        hour21Evaluated: t.h21Count,
        hour21AvgGreens: t.h21Count ? Number((t.h21GreenSum / t.h21Count).toFixed(3)) : 0,
        hour21OrangeRate: t.h21Count ? Number((t.h21OrangeHits / t.h21Count).toFixed(4)) : 0,
        trend,
      };
    }).sort((a, b) => b.weight - a.weight || b.averageGreenHits - a.averageGreenHits);

    const bestLift = modelPerformances[0]?.liftOverBaseline ?? 0;
    const metaEvalCount = Math.max(1, metaTracker.totalEvaluated);
    const metaLift =
      (metaTracker.decayedCount ? metaTracker.decayedRewardSum / metaTracker.decayedCount : 0) -
      this.baselineReward;

    const signalQuality: MetaLearningReport['signalQuality'] =
      Math.max(bestLift, metaLift) >= 0.055
        ? 'strong'
        : Math.max(bestLift, metaLift) >= 0.015
          ? 'moderate'
          : 'noisy';

    const signalSummary =
      signalQuality === 'strong'
        ? `30 ngày qua có ít nhất 1 thuật toán vượt rõ mốc ngẫu nhiên (+${(Math.max(bestLift, metaLift) * 100).toFixed(1)} điểm thưởng). Trọng số Xanh và ĐB đã được tách riêng để ưu tiên đúng chuyên gia.`
        : signalQuality === 'moderate'
          ? 'Tín hiệu 30 ngày qua nhỉnh nhẹ hơn mốc ngẫu nhiên. Nên bám Dàn rút gọn 12 xanh + Top 3 ĐB kết hợp 3 vé Xoay Trục.'
          : '30 ngày qua các mô hình dao động sát mốc ngẫu nhiên. Hệ thống tự kéo trọng số về gần cân bằng và bật chống lì số để tránh kẹt bộ cũ.';

    const pool12AvgHits = pool12HitSum / metaEvalCount;
    const pool12AtLeast3Rate = pool12AtLeast3Count / metaEvalCount;
    const top3OrangeHitRate = top3OrangeHitCount / metaEvalCount;
    const pool12AndTop3OrangeJointRate = pool12AndTop3OrangeCount / metaEvalCount;

    const sevenDayFilter: SevenDayFilterSummary = {
      startDate: currentSevenDay.startDate,
      endDate: currentSevenDay.endDate,
      drawCount: currentSevenDay.drawCount,
      excludedZeroNumbers: currentSevenDay.excludedZeroNumbers,
      freshOneNumbers: currentSevenDay.freshOneNumbers,
      warmNumbers: currentSevenDay.warmNumbers,
      hotNumbers: currentSevenDay.hotNumbers,
      priorityWatchlist: currentSevenDay.priorityWatchlist,
      activePoolCount: currentSevenDay.activePoolCount,
      stats30Day: {
        avgExcludedCount: Number((sevenDayExcludedSum / metaEvalCount).toFixed(1)),
        avgPrioritySize: Number((sevenDayPrioritySizeSum / metaEvalCount).toFixed(1)),
        priorityAvgHits: Number((sevenDayPriorityHitsSum / metaEvalCount).toFixed(2)),
        priorityAtLeast3Rate: Number((sevenDayPriorityAtLeast3Count / metaEvalCount).toFixed(4)),
        activePoolAtLeast3Rate: Number((sevenDayActiveAtLeast3Count / metaEvalCount).toFixed(4)),
      },
    };

    const playbookNotes = this.buildPlaybookNotes({
      modelPerformances,
      targetHour: targetSlot.targetHour,
      repeat30DayRate,
      convergence3PlusHitRate,
      singleModelHitRate,
      tabooLeakRate,
      balancedStructureRate,
      signalQuality,
      evaluatedDraws: evaluations.length,
      pool12AtLeast3Rate,
      top3OrangeHitRate,
      pool12AndTop3OrangeJointRate,
      sevenDayFilter,
    });

    const primaryGreenConsensus = finalEnsemble.primaryGreens.filter(
      (n) => (finalEnsemble.greenConsensusMap.get(n)?.length ?? 0) >= 3,
    ).length;
    const primaryOrangeConsensus =
      finalEnsemble.orangeConsensusMap.get(finalEnsemble.primaryOrange)?.length ?? 0;

    return {
      generatedAt: new Date().toISOString(),
      windowDays: WINDOW_DAYS,
      startDate: evaluations[0]?.date ?? cutoffDate,
      endDate: evaluations.at(-1)?.date ?? latestDate,
      evaluatedDraws: evaluations.length,
      signalQuality,
      signalSummary,
      targetSlot: {
        date: targetSlot.targetDate,
        hour: targetSlot.targetHour,
        drawId: targetSlot.targetDrawId,
        basisDrawId: targetSlot.basisRecord?.drawId ?? null,
        basisGreens: targetSlot.basisRecord?.mainNumbers ?? [],
        basisOrange: targetSlot.basisRecord?.specialNumber ?? null,
      },
      primaryPick: {
        greens: finalEnsemble.primaryGreens,
        orange: finalEnsemble.primaryOrange,
        consensusGreenCount: primaryGreenConsensus,
        orangeConsensusCount: primaryOrangeConsensus,
      },
      shortlist12Greens: finalEnsemble.shortlist12Greens,
      top3Oranges: finalEnsemble.top3Oranges,
      coreAnchors: finalEnsemble.coreAnchors,
      sevenDayFilter,
      coverageTickets: finalEnsemble.tickets,
      rankedGreens: finalEnsemble.rankedGreens,
      rankedOranges: finalEnsemble.rankedOranges,
      modelPerformances,
      modelCurrentPicks: currentRun.picks,
      playbookNotes,
      learnedRules: {
        preferRepeatFromBasis: repeat30DayRate >= 0.48,
        repeat30DayRate: Number(repeat30DayRate.toFixed(4)),
        convergence3PlusHitRate: Number(convergence3PlusHitRate.toFixed(4)),
        singleModelHitRate: Number(singleModelHitRate.toFixed(4)),
        tabooLeakRate: Number(tabooLeakRate.toFixed(4)),
        balancedStructureRate: Number(balancedStructureRate.toFixed(4)),
      },
      metaSummary: {
        averageGreenHits: Number((metaTracker.totalGreenHits / metaEvalCount).toFixed(3)),
        baselineGreenHits: Number(this.baselineGreenHits.toFixed(3)),
        greenAnyHitRate: Number((metaTracker.greenAnyHits / metaEvalCount).toFixed(4)),
        greenAtLeast3HitRate: Number((metaTracker.greenAtLeast3Hits / metaEvalCount).toFixed(4)),
        orangeHitRate: Number((metaTracker.orangeHits / metaEvalCount).toFixed(4)),
        baselineOrangeHitRate: Number(this.baselineOrangeHit.toFixed(4)),
        coverageUnionAvgGreens: Number(
          (metaTracker.coverageUnionGreensSum / metaEvalCount).toFixed(3),
        ),
        coverageOrangeAnyHitRate: Number(
          (metaTracker.coverageOrangeAnyHits / metaEvalCount).toFixed(4),
        ),
        coverageJointHitRate: Number((metaTracker.coverageJointHits / metaEvalCount).toFixed(4)),
        pool12AvgHits: Number(pool12AvgHits.toFixed(3)),
        pool12BaselineAvgHits: Number(this.baselinePool12AvgHits.toFixed(3)),
        pool12AtLeast3Rate: Number(pool12AtLeast3Rate.toFixed(4)),
        pool12BaselineAtLeast3Rate: Number(this.baselinePool12AtLeast3Rate.toFixed(4)),
        top3OrangeHitRate: Number(top3OrangeHitRate.toFixed(4)),
        pool12AndTop3OrangeJointRate: Number(pool12AndTop3OrangeJointRate.toFixed(4)),
        anyTicketAtLeast3GreenRate: Number(
          (anyTicketAtLeast3GreenCount / metaEvalCount).toFixed(4),
        ),
        anyTicket3GreenAndOrangeRate: Number(
          (anyTicket3GreenAndOrangeCount / metaEvalCount).toFixed(4),
        ),
      },
      recentEvaluations: [...evaluations].sort((a, b) => compareTimestamp(b, a)),
    };
  }

  private buildPlaybookNotes(params: {
    modelPerformances: MetaModelPerformance[];
    targetHour: 13 | 21;
    repeat30DayRate: number;
    convergence3PlusHitRate: number;
    singleModelHitRate: number;
    tabooLeakRate: number;
    balancedStructureRate: number;
    signalQuality: MetaLearningReport['signalQuality'];
    evaluatedDraws: number;
    pool12AtLeast3Rate: number;
    top3OrangeHitRate: number;
    pool12AndTop3OrangeJointRate: number;
    sevenDayFilter: SevenDayFilterSummary;
  }): MetaPlaybookNote[] {
    const notes: MetaPlaybookNote[] = [];

    notes.push({
      id: 'seven-day-filter',
      category: 'structure',
      title: `Bộ lọc 7 ngày: loại ${params.sevenDayFilter.excludedZeroNumbers.length} số vắng · tầm ngắm ${params.sevenDayFilter.priorityWatchlist.length} số Ấm + Nóng`,
      detail: `Toàn bộ thuật toán được gom vào ${params.sevenDayFilter.activePoolCount} số còn lại sau khi loại nhóm 0 lần/7 ngày; cộng ưu tiên cho Vùng Ấm (${params.sevenDayFilter.warmNumbers.length}) và Nóng Cao (${params.sevenDayFilter.hotNumbers.length}).`,
      evidence: `30 ngày qua: loại TB ${params.sevenDayFilter.stats30Day.avgExcludedCount.toFixed(1)} số · Tầm ngắm Ấm+Nóng (${params.sevenDayFilter.stats30Day.avgPrioritySize.toFixed(1)} số) bắt TB ${params.sevenDayFilter.stats30Day.priorityAvgHits.toFixed(2)}/5 (≥3 xanh ${(params.sevenDayFilter.stats30Day.priorityAtLeast3Rate * 100).toFixed(1)}%) · Tập giữ lại ≥3 xanh ${(params.sevenDayFilter.stats30Day.activePoolAtLeast3Rate * 100).toFixed(1)}%.`,
      tone: 'positive',
    });
    const greenLeader = [...params.modelPerformances].sort(
      (a, b) => b.greenWeight - a.greenWeight,
    )[0];
    const orangeLeader = [...params.modelPerformances].sort(
      (a, b) => b.orangeWeight - a.orangeWeight,
    )[0];

    if (greenLeader && orangeLeader) {
      notes.push({
        id: 'split-leaders',
        category: 'leader',
        title: `Tách chuyên gia: Xanh → ${greenLeader.label} · ĐB → ${orangeLeader.label}`,
        detail: `Hệ thống cấp trọng số riêng: Xanh (${(greenLeader.greenWeight * 100).toFixed(1)}%) và ĐB cam (${(orangeLeader.orangeWeight * 100).toFixed(1)}%) để tránh mô hình mạnh một bên kéo tụt bên kia.`,
        evidence: `Xanh: TB ${greenLeader.averageGreenHits.toFixed(2)} (mốc ${this.baselineGreenHits.toFixed(2)}) · ĐB: ${(orangeLeader.orangeHitRate * 100).toFixed(1)}% (mốc ${(this.baselineOrangeHit * 100).toFixed(1)}%).`,
        tone:
          greenLeader.greenLiftOverBaseline > 0.01 || orangeLeader.orangeLiftOverBaseline > 0.01
            ? 'positive'
            : 'info',
      });
    }

    notes.push({
      id: 'pool12-goal',
      category: 'consensus',
      title: 'Mục tiêu 3 xanh + 1 cam: theo dõi Dàn rút gọn 12 xanh + Top 3 ĐB',
      detail:
        'Thay vì rải đều 15 số rời rạc, 3 vé Xoay Trục (Core-Wheel) tập trung trục lõi vào Dàn 12 xanh để khi dàn bắt trúng ≥3 số thì có vé gom được 3 xanh + ĐB.',
      evidence: `30 ngày qua: Dàn 12 đạt ≥3 xanh ${(params.pool12AtLeast3Rate * 100).toFixed(1)}% (mốc ${(this.baselinePool12AtLeast3Rate * 100).toFixed(1)}%) · Top 3 ĐB ${(params.top3OrangeHitRate * 100).toFixed(1)}% (mốc 25.0%) · Đồng thời ${(params.pool12AndTop3OrangeJointRate * 100).toFixed(1)}%.`,
      tone:
        params.pool12AtLeast3Rate > this.baselinePool12AtLeast3Rate ||
        params.top3OrangeHitRate > this.baselineTop3OrangeHit
          ? 'positive'
          : 'info',
    });

    const hourLeader = [...params.modelPerformances].sort((a, b) => {
      const aScore =
        params.targetHour === 13
          ? a.hour13AvgGreens + a.hour13OrangeRate * 2
          : a.hour21AvgGreens + a.hour21OrangeRate * 2;
      const bScore =
        params.targetHour === 13
          ? b.hour13AvgGreens + b.hour13OrangeRate * 2
          : b.hour21AvgGreens + b.hour21OrangeRate * 2;
      return bScore - aScore;
    })[0];

    if (hourLeader) {
      const hCount =
        params.targetHour === 13 ? hourLeader.hour13Evaluated : hourLeader.hour21Evaluated;
      const hGreen =
        params.targetHour === 13 ? hourLeader.hour13AvgGreens : hourLeader.hour21AvgGreens;
      const hOrange =
        params.targetHour === 13 ? hourLeader.hour13OrangeRate : hourLeader.hour21OrangeRate;
      notes.push({
        id: 'hour-split',
        category: 'hour',
        title: `Riêng khung ${pad2(params.targetHour)}h00: ưu tiên ${hourLeader.label}`,
        detail: `Trọng số Xanh và ĐB đã pha 30% phong độ riêng của khung ${pad2(params.targetHour)}h00.`,
        evidence: `${hCount} kỳ ${pad2(params.targetHour)}h gần nhất: TB ${hGreen.toFixed(2)} xanh/kỳ · ĐB ${(hOrange * 100).toFixed(1)}%.`,
        tone: 'info',
      });
    }

    const preferRepeat = params.repeat30DayRate >= 0.48;
    notes.push({
      id: 'repeat-rule',
      category: 'repeat',
      title: preferRepeat
        ? 'Nên giữ 1 số lặp từ kỳ liền trước + bật chống lì số'
        : 'Xu hướng 30 ngày ít rơi lặp + bật chống lì số',
      detail: preferRepeat
        ? 'Tự động giữ nhịp với kỳ trước đồng thời hạ điểm số đã trượt ≥2 kỳ liên tiếp trong bộ chốt chính.'
        : 'Tự động giảm điểm số lặp và hạ điểm số đã trượt ≥2 kỳ liên tiếp để làm mới dàn số.',
      evidence: `Có ≥1 số lặp từ kỳ trước ở ${(params.repeat30DayRate * 100).toFixed(1)}% số kỳ (${params.evaluatedDraws} kỳ gần nhất).`,
      tone: preferRepeat ? 'positive' : 'info',
    });

    notes.push({
      id: 'structure-taboo',
      category: 'structure',
      title: 'Kiểm chứng cơ cấu cân bằng & bộ lọc cấm kị',
      detail:
        params.tabooLeakRate > 0.16
          ? 'Cảnh báo: số cấm kị vẫn nổ khá thường xuyên — không nên loại cứng tuyệt đối.'
          : 'Ưu tiên cơ cấu 2–3 Thấp/Cao & 2–3 Chẵn/Lẻ.',
      evidence: `Cơ cấu cân bằng kép ${(params.balancedStructureRate * 100).toFixed(1)}% kỳ · Cấm kị lọt lưới ${(params.tabooLeakRate * 100).toFixed(1)}%.`,
      tone: params.tabooLeakRate > 0.16 ? 'caution' : 'info',
    });

    notes.push({
      id: 'discipline',
      category: 'discipline',
      title: 'Thực tế xác suất mục tiêu 3 xanh + 1 cam',
      detail:
        'Trên 1 vé lẻ 5/35 + 1/12, xác suất ngẫu nhiên trúng đúng 3 xanh + 1 cam là ~0.115% (1/870 vé). Hệ thống giúp tối đa hóa khả năng bắt gọn vào Dàn 12 xanh + Top 3 ĐB chứ không cam kết chắc thắng.',
      evidence: `Cửa sổ học: ${params.evaluatedDraws} kỳ liên tục gần nhất (suy giảm 12 kỳ, ${params.modelPerformances.length} chuyên gia).`,
      tone: 'caution',
    });

    return notes;
  }
}
