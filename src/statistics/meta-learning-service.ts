import type {
  CoverageTicket,
  DayOfMonthAnalysis,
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
  MonthAnalysis,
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
];

const MODEL_LABELS: Record<MetaModelId, string> = Object.fromEntries(
  MODEL_META.map((item) => [item.id, item.label]),
) as Record<MetaModelId, string>;

const DECAY_PER_DRAW = Math.exp(-1 / 14);
const HEDGE_ETA = 5.0;
const WEIGHT_FLOOR = 0.06;
const WINDOW_DAYS = 30;
const MAX_EVALUATED_DRAWS = 60;

interface RewardTracker {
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
  h13GreenSum: number;
  h13OrangeHits: number;
  h21Count: number;
  h21GreenSum: number;
  h21OrangeHits: number;
}

const createTracker = (): RewardTracker => ({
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
  h13GreenSum: 0,
  h13OrangeHits: 0,
  h21Count: 0,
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
  private readonly baselineCoverageUnionGreens: number;
  private readonly baselineCoverageOrangeAny: number;
  private readonly baselineCoverageJoint: number;
  private readonly baselineReward: number;

  public constructor(private readonly rules: EventRules) {
    this.calendarService = new CalendarAnalysisService(rules);
    this.matrixService = new TransitionMatrixService(rules);
    this.hybridService = new HybridAnalysisService(rules);

    const n = rules.mainMax - rules.mainMin + 1;
    const k = rules.mainCount;
    const s = Math.max(1, rules.specialMax - rules.specialMin + 1);
    const pAnyGreenSingle = 1 - choose(n - k, k) / choose(n, k);

    this.baselineGreenHits = (k * k) / n;
    this.baselineOrangeHit = 1 / s;
    this.baselineCoverageUnionGreens = (Math.min(n, k * 3) * k) / n;
    this.baselineCoverageOrangeAny = Math.min(1, 3 / s);
    this.baselineCoverageJoint = 1 - (1 - this.baselineOrangeHit * pAnyGreenSingle) ** 3;
    this.baselineReward =
      0.45 * (this.baselineGreenHits / k) +
      0.3 * this.baselineOrangeHit +
      0.25 *
        (0.5 * (this.baselineCoverageUnionGreens / k) +
          0.3 * this.baselineCoverageOrangeAny +
          0.2 * this.baselineCoverageJoint);
  }

  private computeReward(
    primaryGreens: readonly number[],
    primaryOrange: number,
    tickets: readonly CoverageTicket[],
    actual: EventRecord,
  ): {
    reward: number;
    greenHits: number;
    orangeHit: boolean;
    unionGreenHits: number;
    anyOrangeHit: boolean;
    anyJointHit: boolean;
  } {
    const actualSet = new Set(actual.mainNumbers);
    const greenHits = primaryGreens.filter((num) => actualSet.has(num)).length;
    const orangeHit = primaryOrange === actual.specialNumber;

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

    const greenComponent = Math.min(
      1.25,
      greenHits / this.rules.mainCount + (greenHits >= 3 ? 0.25 : 0),
    );
    const orangeComponent = orangeHit ? 1 : 0;
    const coverageComponent =
      0.5 * (unionGreenHits / this.rules.mainCount) +
      0.3 * (anyOrangeHit ? 1 : 0) +
      0.2 * (anyJointHit ? 1 : 0);

    const reward = 0.45 * greenComponent + 0.3 * orangeComponent + 0.25 * coverageComponent;
    return { reward, greenHits, orangeHit, unionGreenHits, anyOrangeHit, anyJointHit };
  }

  private updateTracker(
    tracker: RewardTracker,
    hour: 13 | 21,
    stats: {
      reward: number;
      greenHits: number;
      orangeHit: boolean;
      unionGreenHits: number;
      anyOrangeHit: boolean;
      anyJointHit: boolean;
    },
  ): void {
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
      tracker.h13GreenSum += stats.greenHits;
      tracker.h13OrangeHits += stats.orangeHit ? 1 : 0;
    } else {
      tracker.h21Count += 1;
      tracker.h21GreenSum += stats.greenHits;
      tracker.h21OrangeHits += stats.orangeHit ? 1 : 0;
    }
  }

  private normalizeWeightsWithFloor(
    rawScores: Record<MetaModelId, number>,
    seenDraws: number,
  ): Record<MetaModelId, number> {
    const ids = MODEL_META.map((m) => m.id);
    const uniform = 1 / ids.length;
    if (seenDraws === 0) {
      return Object.fromEntries(ids.map((id) => [id, uniform])) as Record<MetaModelId, number>;
    }

    const maxLift = Math.max(...ids.map((id) => rawScores[id] - this.baselineReward));
    const expValues = ids.map((id) =>
      Math.exp(HEDGE_ETA * Math.max(-1.5, Math.min(1.5, rawScores[id] - this.baselineReward))),
    );
    const expSum = expValues.reduce((sum, value) => sum + value, 0) || 1;
    let weights = expValues.map((value) => value / expSum);

    // Apply floor and re-normalize so no model is ever completely silenced.
    weights = weights.map((value) => Math.max(WEIGHT_FLOOR, value));
    const floorSum = weights.reduce((sum, value) => sum + value, 0) || 1;
    weights = weights.map((value) => value / floorSum);

    // Confidence shrinkage toward uniform to avoid chasing short-term luck.
    let confidence = Math.min(1, seenDraws / 35);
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
    overall: Record<MetaModelId, number>;
    hourSpecific: Record<MetaModelId, number>;
    blended: Record<MetaModelId, number>;
  } {
    const ids = MODEL_META.map((m) => m.id);
    const maxSeen = Math.max(...ids.map((id) => trackers[id].totalEvaluated));
    const overallRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        return [id, t.decayedCount > 0 ? t.decayedRewardSum / t.decayedCount : this.baselineReward];
      }),
    ) as Record<MetaModelId, number>;
    const overall = this.normalizeWeightsWithFloor(overallRaw, maxSeen);

    const hourSeen = Math.max(
      ...ids.map((id) => (targetHour === 13 ? trackers[id].h13Count : trackers[id].h21Count)),
    );
    const hourRaw = Object.fromEntries(
      ids.map((id) => {
        const t = trackers[id];
        const count = targetHour === 13 ? t.h13Count : t.h21Count;
        const greenSum = targetHour === 13 ? t.h13GreenSum : t.h21GreenSum;
        const orangeSum = targetHour === 13 ? t.h13OrangeHits : t.h21OrangeHits;
        if (count === 0) return [id, this.baselineReward];
        const approxReward =
          0.55 * (greenSum / count / this.rules.mainCount) + 0.45 * (orangeSum / count);
        return [id, approxReward];
      }),
    ) as Record<MetaModelId, number>;
    const hourSpecific = this.normalizeWeightsWithFloor(hourRaw, hourSeen);

    const blended = Object.fromEntries(
      ids.map((id) => [
        id,
        hourSeen >= 8 ? 0.7 * overall[id] + 0.3 * hourSpecific[id] : overall[id],
      ]),
    ) as Record<MetaModelId, number>;
    const total = ids.reduce((sum, id) => sum + blended[id], 0) || 1;
    ids.forEach((id) => {
      blended[id] /= total;
    });

    return { overall, hourSpecific, blended };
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
      if (usedOranges.has(orange) || orange < this.rules.specialMin || orange > this.rules.specialMax) {
        orange = oranges.find((cand) => !usedOranges.has(cand)) ?? oranges[0];
      }
      usedOranges.add(orange);
      normalized.push({ greens, orange });
    }
    return normalized;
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
      const overdue = Math.min(1, (train.length - 1 - (lastSeen.get(num) ?? -1)) / (avgGap || train.length));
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
              0.7 * average(greens.map((sel) => (pairCounts.get(pairKey(sel, num)) ?? 0) / maxPair)) +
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
    const fallbackPool = [
      ...poolSet,
      ...allNums.filter((n) => !poolSet.has(n)),
    ];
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
    dayAnalysis: DayOfMonthAnalysis[];
    monthAnalysis: MonthAnalysis[];
    tabooNumbers: Set<number>;
  } {
    const [, monthStr, dayStr] = targetDate.split('-');
    const targetMonth = Number(monthStr);
    const targetDay = Number(dayStr);
    const targetWeek = getWeekOfMonth(targetDay);
    const basis = train.at(-1);

    // Fast single-slot day/month analysis (avoids building all 31 days + 12 months + throwaway forecast)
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

    return {
      picks: [
        hybridPick,
        calendarPick,
        matrixPick,
        greenEnsemblePick,
        recentPatternPick,
        specialTransitionPick,
      ],
      dayAnalysis,
      monthAnalysis,
      tabooNumbers: new Set(calForecast.avoidNumbers),
    };
  }

  private pickBalancedFromRanked(
    rankedNums: readonly number[],
    scoreMap: Map<number, number>,
    excluded: Set<number>,
    basisSet: Set<number>,
    preferRepeat: boolean,
  ): number[] {
    const needed = this.rules.mainCount;
    const available = rankedNums.filter((n) => !excluded.has(n));
    const topSlice = available.slice(0, Math.min(12, available.length));

    let bestCombo: number[] = available.slice(0, needed);
    let bestObjective = -Infinity;

    const current: number[] = [];
    let checks = 0;
    const dfs = (start: number) => {
      if (checks > 650) return;
      if (current.length === needed) {
        checks += 1;
        let baseScore = 0;
        let lowCount = 0;
        let evenCount = 0;
        let under30Count = 0;
        let repeatCount = 0;
        for (const n of current) {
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
              ? 0.02
              : repeatCount >= 3
                ? -0.15
                : -0.02
          : repeatCount === 0
            ? 0.08
            : -0.05 * repeatCount;
        const objective = baseScore + balancedLH + balancedEO + u30Bonus + repeatBonus;
        if (objective > bestObjective) {
          bestObjective = objective;
          bestCombo = [...current];
        }
        return;
      }
      for (let i = start; i <= topSlice.length - (needed - current.length); i += 1) {
        current.push(topSlice[i]);
        dfs(i + 1);
        current.pop();
      }
    };
    dfs(0);

    return bestCombo.sort((a, b) => a - b);
  }

  private combineEnsemble(
    picks: readonly MetaModelPick[],
    weights: Record<MetaModelId, number>,
    basisRecord: EventRecord | null,
    options: {
      preferRepeatFromBasis: boolean;
      bonusConvergence3Plus: boolean;
    },
  ): {
    primaryGreens: number[];
    primaryOrange: number;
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
      const w = weights[pick.id] ?? 1 / picks.length;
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
          greenScore.set(n, (greenScore.get(n) ?? 0) + w * contribution);
        }
      }

      pick.tickets.forEach((ticket, idx) => {
        const mult = idx === 0 ? 1.0 : idx === 1 ? 0.5 : 0.3;
        orangeScore.set(ticket.orange, (orangeScore.get(ticket.orange) ?? 0) + w * mult);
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

    const adjustedGreenScore = new Map<number, number>();
    for (const n of allNums) {
      let score = greenScore.get(n) ?? 0;
      const supportCount = greenSupport.get(n)?.size ?? 0;
      if (options.bonusConvergence3Plus && supportCount >= 3) {
        score += 0.08;
      }
      if (!options.preferRepeatFromBasis && basisSet.has(n)) {
        score -= 0.06;
      }
      adjustedGreenScore.set(n, score);
    }

    const sortedGreenNums = [...allNums].sort(
      (a, b) => (adjustedGreenScore.get(b) ?? 0) - (adjustedGreenScore.get(a) ?? 0) || a - b,
    );
    const sortedOrangeNums = [...allSpecials].sort(
      (a, b) => (orangeScore.get(b) ?? 0) - (orangeScore.get(a) ?? 0) || a - b,
    );

    const greenConsensusMap = new Map<number, string[]>();
    for (const n of allNums) {
      greenConsensusMap.set(n, [...(greenSupport.get(n) ?? [])]);
    }
    const orangeConsensusMap = new Map<number, string[]>();
    for (const s of allSpecials) {
      orangeConsensusMap.set(s, [...(orangeSupport.get(s) ?? [])]);
    }

    const rankedGreens: MetaRankedNumber[] = sortedGreenNums.slice(0, 12).map((num) => {
      const supportingModels = greenConsensusMap.get(num) ?? [];
      const tags: string[] = [];
      if (supportingModels.length >= 4) tags.push('Hội tụ mạnh ≥4 tab');
      else if (supportingModels.length >= 3) tags.push('Đồng thuận ≥3 tab');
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
      if (supportingModels.length >= 3) tags.push('Đồng thuận ĐB ≥3 tab');
      if (basisRecord?.specialNumber === num) tags.push('ĐB kỳ trước');
      return {
        number: num,
        score: Number((orangeScore.get(num) ?? 0).toFixed(3)),
        consensusCount: supportingModels.length,
        supportingModels,
        tags,
      };
    });

    const excluded = new Set<number>();
    const ticketLabels = [
      'Vé 1 · Hội tụ & Trọng số đỉnh',
      'Vé 2 · Phủ Cân bằng & ĐB #2',
      'Vé 3 · Phủ Vùng ấm & ĐB #3',
    ];
    const tickets: MetaCoverageTicket[] = [];
    for (let idx = 0; idx < 3; idx += 1) {
      const greens = this.pickBalancedFromRanked(
        sortedGreenNums,
        adjustedGreenScore,
        excluded,
        basisSet,
        idx === 0 ? options.preferRepeatFromBasis : false,
      );
      greens.forEach((g) => excluded.add(g));
      const orange = sortedOrangeNums[idx] ?? sortedOrangeNums[0];
      const supportSet = new Set<string>();
      greens.forEach((g) => (greenConsensusMap.get(g) ?? []).forEach((label) => supportSet.add(label)));
      tickets.push({
        ticketIndex: idx + 1,
        label: ticketLabels[idx],
        greens,
        orange,
        supportingModels: [...supportSet],
        lowCount: greens.filter((n) => n <= 17).length,
        evenCount: greens.filter((n) => n % 2 === 0).length,
        under30Count: greens.filter((n) => n < 30).length,
        repeatCount: greens.filter((n) => basisSet.has(n)).length,
      });
    }

    return {
      primaryGreens: tickets[0].greens,
      primaryOrange: tickets[0].orange,
      tickets,
      rankedGreens,
      rankedOranges,
      greenConsensusMap,
      orangeConsensusMap,
    };
  }

  private buildFallbackReport(records: readonly EventRecord[], options: MetaAnalyzeOptions): MetaLearningReport {
    const slot =
      options.targetDate && options.targetHour
        ? buildTargetSlot(options.targetDate, options.targetHour, records)
        : records.length
          ? buildTargetSlot(
              addDaysToIsoDate(records.at(-1)!.date, 1),
              13,
              records,
            )
          : buildTargetSlot(new Date().toISOString().slice(0, 10), 13, []);

    const uniform = 1 / MODEL_META.length;
    const defaultGreens = Array.from({ length: this.rules.mainCount }, (_, i) => i + this.rules.mainMin);
    const defaultTickets: MetaCoverageTicket[] = [0, 1, 2].map((idx) => {
      const greens = Array.from(
        { length: this.rules.mainCount },
        (_, j) => Math.min(this.rules.mainMax, idx * this.rules.mainCount + j + this.rules.mainMin),
      );
      return {
        ticketIndex: idx + 1,
        label: `Vé ${idx + 1}`,
        greens,
        orange: Math.min(this.rules.specialMax, idx + 1),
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
      coverageTickets: defaultTickets,
      rankedGreens: [],
      rankedOranges: [],
      modelPerformances: MODEL_META.map((meta) => ({
        id: meta.id,
        label: meta.label,
        evaluated: 0,
        weight: uniform,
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
        balancedStructureRate: 0.66,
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
      },
      recentEvaluations: [],
    };
  }

  public analyze(records: readonly EventRecord[], options: MetaAnalyzeOptions = {}): MetaLearningReport {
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
      // Fall back to the latest up to 30 draws if the dataset has sparse dates.
      candidateIndices.length = 0;
      const start = Math.max(minTrain, sorted.length - 30);
      for (let i = start; i < sorted.length; i += 1) candidateIndices.push(i);
    }
    const evalIndices = candidateIndices.slice(-MAX_EVALUATED_DRAWS);

    const trackers = Object.fromEntries(
      MODEL_META.map((meta) => [meta.id, createTracker()]),
    ) as Record<MetaModelId, RewardTracker>;
    const metaTracker = createTracker();

    const evaluations: MetaEvaluationRecord[] = [];
    let repeatDrawsCount = 0;
    let conv3Hits = 0;
    let conv3Total = 0;
    let singleHits = 0;
    let singleTotal = 0;
    let tabooLeaks = 0;
    let tabooTotal = 0;
    let balancedDraws = 0;

    for (const index of evalIndices) {
      const train = sorted.slice(0, index);
      const actual = sorted[index];
      const basis = train.at(-1) ?? null;
      const targetHour = recordDrawHour(actual);

      const { blended: causalWeights } = this.computeWeightsForTrackers(trackers, targetHour);
      const { picks, tabooNumbers } = this.runAllModels(train, actual.date, targetHour);

      // Build causal Meta-Ensemble pick using weights learned ONLY from prior draws.
      const priorRepeatRate =
        evaluations.length >= 6 ? repeatDrawsCount / evaluations.length : 0.56;
      const priorConvRate = conv3Total >= 15 ? conv3Hits / conv3Total : 0.143;
      const priorSingleRate = singleTotal >= 15 ? singleHits / singleTotal : 0.143;

      const ensemble = this.combineEnsemble(picks, causalWeights, basis, {
        preferRepeatFromBasis: priorRepeatRate >= 0.48,
        bonusConvergence3Plus: priorConvRate > priorSingleRate + 0.005,
      });

      const actualSet = new Set(actual.mainNumbers);
      const matchedGreens = ensemble.primaryGreens.filter((n) => actualSet.has(n));
      const missedGreens = ensemble.primaryGreens.filter((n) => !actualSet.has(n));
      const metaStats = this.computeReward(
        ensemble.primaryGreens,
        ensemble.primaryOrange,
        ensemble.tickets.map((t) => ({ greens: t.greens, orange: t.orange })),
        actual,
      );
      this.updateTracker(metaTracker, targetHour, metaStats);

      // Track playbook empirical signals on this draw.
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

      // Evaluate each individual model and update its Hedge tracker.
      const modelResults: MetaEvaluationRecord['modelResults'] = [];
      let bestModelLabel = '';
      let bestModelGreenHits = -1;
      let bestModelOrangeHit = false;
      let bestModelScore = -1;

      for (const pick of picks) {
        const stats = this.computeReward(pick.greens, pick.orange, pick.tickets, actual);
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
      for (const ticket of ensemble.tickets) {
        const hits = ticket.greens.filter((n) => actualSet.has(n)).length;
        if (hits > bestTicketGreenHits) {
          bestTicketGreenHits = hits;
          bestTicketIndex = ticket.ticketIndex;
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
        bestTicketIndex,
        bestTicketGreenHits,
        bestModelLabel,
        bestModelGreenHits,
        bestModelOrangeHit,
        modelResults,
      });
    }

    // Target upcoming slot for final forecast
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

    const currentRun = this.runAllModels(sorted, targetSlot.targetDate, targetSlot.targetHour);
    const finalEnsemble = this.combineEnsemble(
      currentRun.picks,
      finalWeightSet.blended,
      targetSlot.basisRecord,
      {
        preferRepeatFromBasis: repeat30DayRate >= 0.48,
        bonusConvergence3Plus: convergence3PlusHitRate > singleModelHitRate + 0.005,
      },
    );

    const modelPerformances: MetaModelPerformance[] = MODEL_META.map((meta) => {
      const t = trackers[meta.id];
      const evalCount = Math.max(1, t.totalEvaluated);
      const weightedReward = t.decayedCount ? t.decayedRewardSum / t.decayedCount : this.baselineReward;
      const overallAvgReward = t.rewardSum / evalCount;
      const recentAvgReward = t.recentRewards.length ? average(t.recentRewards) : overallAvgReward;
      const trend: MetaModelPerformance['trend'] =
        recentAvgReward > overallAvgReward + 0.035 && recentAvgReward > this.baselineReward
          ? 'hot'
          : recentAvgReward < overallAvgReward - 0.035
            ? 'cooling'
            : 'steady';

      return {
        id: meta.id,
        label: meta.label,
        evaluated: t.totalEvaluated,
        weight: Number(finalWeightSet.blended[meta.id].toFixed(4)),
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
      Math.max(bestLift, metaLift) >= 0.045
        ? 'strong'
        : Math.max(bestLift, metaLift) >= 0.012
          ? 'moderate'
          : 'noisy';

    const signalSummary =
      signalQuality === 'strong'
        ? `30 ngày qua có ít nhất 1 thuật toán vượt rõ mốc ngẫu nhiên (+${(Math.max(bestLift, metaLift) * 100).toFixed(1)} điểm thưởng). Hệ thống tự tăng trọng số cho nhóm đang vào nhịp.`
        : signalQuality === 'moderate'
          ? 'Tín hiệu 30 ngày qua nhỉnh nhẹ hơn mốc ngẫu nhiên. Nên ưu tiên bám bộ 3 vé phủ cân bằng và theo dõi hội tụ.'
          : '30 ngày qua các mô hình đang dao động sát mốc ngẫu nhiên (tín hiệu nhiễu). Hệ thống tự kéo trọng số về gần cân bằng để tránh học vẹt theo chuỗi may rủi ngắn hạn.';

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
        coverageUnionAvgGreens: Number((metaTracker.coverageUnionGreensSum / metaEvalCount).toFixed(3)),
        coverageOrangeAnyHitRate: Number((metaTracker.coverageOrangeAnyHits / metaEvalCount).toFixed(4)),
        coverageJointHitRate: Number((metaTracker.coverageJointHits / metaEvalCount).toFixed(4)),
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
  }): MetaPlaybookNote[] {
    const notes: MetaPlaybookNote[] = [];
    const leader = params.modelPerformances[0];
    const trailer = params.modelPerformances.at(-1);

    if (leader) {
      notes.push({
        id: 'leader',
        category: 'leader',
        title: `Thuật toán dẫn đầu 30 ngày: ${leader.label}`,
        detail: `Đang được cấp trọng số cao nhất (${(leader.weight * 100).toFixed(1)}%). ${
          trailer && trailer.id !== leader.id
            ? `Hạ tỷ trọng cho "${trailer.label}" (${(trailer.weight * 100).toFixed(1)}%) vì đang chậm nhịp.`
            : ''
        }`,
        evidence: `TB ${leader.averageGreenHits.toFixed(2)} xanh/kỳ (mốc ${this.baselineGreenHits.toFixed(2)}) · ĐB ${(leader.orangeHitRate * 100).toFixed(1)}% (mốc ${(this.baselineOrangeHit * 100).toFixed(1)}%).`,
        tone: leader.liftOverBaseline > 0.01 ? 'positive' : 'info',
      });
    }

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
      const hCount = params.targetHour === 13 ? hourLeader.hour13Evaluated : hourLeader.hour21Evaluated;
      const hGreen = params.targetHour === 13 ? hourLeader.hour13AvgGreens : hourLeader.hour21AvgGreens;
      const hOrange = params.targetHour === 13 ? hourLeader.hour13OrangeRate : hourLeader.hour21OrangeRate;
      notes.push({
        id: 'hour-split',
        category: 'hour',
        title: `Riêng khung ${pad2(params.targetHour)}h00: ưu tiên ${hourLeader.label}`,
        detail: `Trọng số kỳ sắp tới đã pha 30% phong độ riêng của khung ${pad2(params.targetHour)}h00.`,
        evidence: `${hCount} kỳ ${pad2(params.targetHour)}h gần nhất: TB ${hGreen.toFixed(2)} xanh/kỳ · ĐB ${(hOrange * 100).toFixed(1)}%.`,
        tone: 'info',
      });
    }

    const convBetter = params.convergence3PlusHitRate > params.singleModelHitRate;
    notes.push({
      id: 'consensus',
      category: 'consensus',
      title: convBetter
        ? 'Số được ≥3 tab đồng thuận có tỷ lệ về tốt hơn'
        : 'Đồng thuận ≥3 tab chưa tách biệt rõ trong 30 ngày qua',
      detail: convBetter
        ? 'Hệ thống tự cộng điểm thưởng nhỏ cho các số được ít nhất 3 thuật toán cùng chọn.'
        : 'Nên trải đều qua cả 3 vé phủ thay vì dồn toàn bộ niềm tin vào 1 số duy nhất.',
      evidence: `≥3 tab đồng thuận: ${(params.convergence3PlusHitRate * 100).toFixed(1)}% vs 1 tab đơn lẻ: ${(params.singleModelHitRate * 100).toFixed(1)}% (ngẫu nhiên 14.3%).`,
      tone: convBetter ? 'positive' : 'caution',
    });

    const preferRepeat = params.repeat30DayRate >= 0.48;
    notes.push({
      id: 'repeat-rule',
      category: 'repeat',
      title: preferRepeat
        ? 'Nên giữ 1 số lặp từ kỳ liền trước'
        : 'Xu hướng 30 ngày ít rơi số lặp kỳ trước',
      detail: preferRepeat
        ? 'Bộ chốt chính ưu tiên giữ 1 số có điểm cao từ kỳ liền kề trước đó thay vì loại sạch 5 số cũ.'
        : 'Hệ thống tự giảm nhẹ điểm của 5 số kỳ trước để ưu tiên các số mới.',
      evidence: `Có ≥1 số lặp từ kỳ trước ở ${(params.repeat30DayRate * 100).toFixed(1)}% số kỳ (${params.evaluatedDraws} kỳ gần nhất).`,
      tone: preferRepeat ? 'positive' : 'info',
    });

    notes.push({
      id: 'structure-taboo',
      category: 'structure',
      title: 'Kiểm chứng cơ cấu cân bằng & bộ lọc cấm kị',
      detail:
        params.tabooLeakRate > 0.16
          ? 'Cảnh báo: số bị đánh dấu "cấm kị" vẫn xuất hiện thường xuyên, không nên loại cứng tuyệt đối.'
          : 'Bộ lọc cấm kị giữ được độ sạch chấp nhận được; vẫn ưu tiên cơ cấu 2–3 Thấp/Cao & 2–3 Chẵn/Lẻ.',
      evidence: `Cơ cấu cân bằng kép chiếm ${(params.balancedStructureRate * 100).toFixed(1)}% kỳ · Tỷ lệ số cấm kị lọt lưới: ${(params.tabooLeakRate * 100).toFixed(1)}%.`,
      tone: params.tabooLeakRate > 0.16 ? 'caution' : 'info',
    });

    notes.push({
      id: 'discipline',
      category: 'discipline',
      title: 'Lưu ý xác suất & kỷ luật quan sát',
      detail:
        params.signalQuality === 'noisy'
          ? 'Các mô hình đang sát mức ngẫu nhiên (0.71 xanh/kỳ, 8.3% ĐB). Không coi điểm số là cam kết trúng chắc.'
          : 'Xổ số là các kỳ quay độc lập; hãy dùng đối chiếu snapshot 13h10 / 21h11 để theo dõi dài hạn thay vì 1–2 kỳ lẻ.',
      evidence: `Cửa sổ học: ${params.evaluatedDraws} kỳ gần nhất (tự suy giảm trọng số chu kỳ 14 kỳ).`,
      tone: 'caution',
    });

    return notes;
  }
}
