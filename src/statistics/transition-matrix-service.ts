import type { EventRecord, EventRules } from '../core/domain';

export type TimeScope = 'all' | 'day' | 'week' | 'month';

export interface TransitionMetric {
  number: number;
  count: number;
  rate: number; // count / totalMatches
}

export interface LookupResult {
  matchesCount: number;
  totalSubsequentDraws: number;
  topFollowers: TransitionMetric[];
  recentMatches: Array<{
    basisDrawId: string;
    basisDate: string;
    basisGreens: number[];
    basisOrange: number;
    nextDrawId: string;
    nextDate: string;
    nextGreens: number[];
    nextOrange: number;
  }>;
}

export interface MatrixPredictionItem {
  number: number;
  score: number;
  singleScore: number;
  pairScore: number;
  specialScore: number;
  reasons: string[];
}

export interface MatrixForecastTicket {
  ticketIndex: number;
  greens: number[];
  orange: number;
  compositeScore: number;
  label: string;
  reasons: string[];
}

export interface MatrixForecast {
  basisRecord: EventRecord;
  targetScope: {
    type: TimeScope;
    value?: number;
    label: string;
  };
  candidatePool: number[];
  rankedNumbers: MatrixPredictionItem[];
  tickets: MatrixForecastTicket[];
  reasoning: string[];
}

export interface TopLeadPair {
  leadType: 'single' | 'pair' | 'greenSpecial';
  leadLabel: string;
  targetNumber: number;
  matches: number;
  count: number;
  rate: number;
}

const compareTimestamp = (a: EventRecord, b: EventRecord) =>
  a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;

export class TransitionMatrixService {
  constructor(private readonly rules: EventRules) {}

  /**
   * Filter sequential draw pairs (prev, next) according to time scope.
   */
  private getTransitionPairs(
    records: readonly EventRecord[],
    scope: { type: TimeScope; value?: number } = { type: 'all' },
    alreadySorted = false,
  ): Array<{ prev: EventRecord; next: EventRecord }> {
    if (records.length < 2) return [];

    // Sort chronologically ascending (timestamp ensures 13:00 comes before 21:00)
    const sorted = alreadySorted ? records : [...records].sort(compareTimestamp);

    const pairs: Array<{ prev: EventRecord; next: EventRecord }> = [];

    for (let i = 0; i < sorted.length - 1; i += 1) {
      const prev = sorted[i];
      const next = sorted[i + 1];

      if (scope.type === 'day' && scope.value !== undefined) {
        const nextDay = parseInt(next.date.slice(8, 10), 10);
        if (nextDay !== scope.value) continue;
      } else if (scope.type === 'week' && scope.value !== undefined) {
        const nextDay = parseInt(next.date.slice(8, 10), 10);
        const nextWeek = Math.min(5, Math.ceil(nextDay / 7));
        if (nextWeek !== scope.value) continue;
      } else if (scope.type === 'month' && scope.value !== undefined) {
        const nextMonth = parseInt(next.date.slice(5, 7), 10);
        if (nextMonth !== scope.value) continue;
      }

      pairs.push({ prev, next });
    }

    return pairs;
  }

  /**
   * Look up which green numbers follow a given pattern in the previous draw.
   * Pattern can be:
   * - single green number
   * - pair of 2 green numbers
   * - green number + special orange number
   */
  public lookupFollowers(
    records: readonly EventRecord[],
    query: {
      green1?: number;
      green2?: number;
      special?: number;
      scope?: { type: TimeScope; value?: number };
      limit?: number;
    },
  ): LookupResult {
    const { green1, green2, special, scope = { type: 'all' }, limit = 10 } = query;
    const pairs = this.getTransitionPairs(records, scope);

    const followerCounts = new Map<number, number>();
    const matchingPairs: Array<{ prev: EventRecord; next: EventRecord }> = [];

    for (const { prev, next } of pairs) {
      let match = true;

      if (green1 !== undefined && !prev.mainNumbers.includes(green1)) {
        match = false;
      }
      if (match && green2 !== undefined && !prev.mainNumbers.includes(green2)) {
        match = false;
      }
      if (match && special !== undefined && prev.specialNumber !== special) {
        match = false;
      }

      if (match) {
        matchingPairs.push({ prev, next });
        for (const num of next.mainNumbers) {
          followerCounts.set(num, (followerCounts.get(num) ?? 0) + 1);
        }
      }
    }

    const matchesCount = matchingPairs.length;
    const topFollowers: TransitionMetric[] = [...followerCounts.entries()]
      .map(([number, count]) => ({
        number,
        count,
        rate: matchesCount > 0 ? count / matchesCount : 0,
      }))
      .sort((a, b) => b.count - a.count || a.number - b.number)
      .slice(0, limit);

    const recentMatches = matchingPairs
      .slice(-5)
      .reverse()
      .map(({ prev, next }) => ({
        basisDrawId: prev.drawId,
        basisDate: prev.date,
        basisGreens: prev.mainNumbers,
        basisOrange: prev.specialNumber,
        nextDrawId: next.drawId,
        nextDate: next.date,
        nextGreens: next.mainNumbers,
        nextOrange: next.specialNumber,
      }));

    return {
      matchesCount,
      totalSubsequentDraws: pairs.length,
      topFollowers,
      recentMatches,
    };
  }

  /**
   * Forecast next draw numbers based on the transition matrix from the basis record.
   */
  public forecast(
    records: readonly EventRecord[],
    basisRecord?: EventRecord,
    options: {
      scope?: { type: TimeScope; value?: number };
      excludeBasisGreens?: boolean;
      poolSize?: number;
      alreadySorted?: boolean;
    } = {},
  ): MatrixForecast {
    const {
      scope = { type: 'all' },
      excludeBasisGreens = false,
      poolSize = 18,
      alreadySorted = false,
    } = options;

    // Pick latest record if basisRecord is not provided
    const basis =
      basisRecord ??
      (alreadySorted ? records.at(-1) : [...records].sort(compareTimestamp).at(-1));

    if (!basis) {
      throw new Error('Không có bản ghi cơ sở để dự đoán ma trận.');
    }

    const pairs = this.getTransitionPairs(records, scope, alreadySorted);
    const scopeLabel =
      scope.type === 'day' && scope.value
        ? `Ngày ${scope.value}`
        : scope.type === 'week' && scope.value
        ? `Tuần ${scope.value}`
        : scope.type === 'month' && scope.value
        ? `Tháng ${scope.value}`
        : 'Toàn lịch sử';

    const basisGreens = basis.mainNumbers;
    const basisOrange = basis.specialNumber;
    const basisGreenSet = new Set(basisGreens);

    // 1. Single green transitions: g_k -> Y
    const singleTransitions = new Map<number, Map<number, number>>();
    const singleMatches = new Map<number, number>();

    // 2. Green pair transitions: (g_i, g_j) -> Y
    const pairTransitions = new Map<string, Map<number, number>>();
    const pairMatches = new Map<string, number>();

    // 3. Green + Special transitions: (g_k, s) -> Y
    const specialTransitions = new Map<number, Map<number, number>>();
    const specialMatches = new Map<number, number>();

    // Precompute combinations for basis
    const basisPairs: Array<[number, number]> = [];
    for (let i = 0; i < basisGreens.length - 1; i += 1) {
      for (let j = i + 1; j < basisGreens.length; j += 1) {
        basisPairs.push([basisGreens[i], basisGreens[j]]);
      }
    }

    // Traverse all historical transition pairs
    for (const { prev, next } of pairs) {
      const prevGreenSet = new Set(prev.mainNumbers);

      // Single
      for (const bg of basisGreens) {
        if (prevGreenSet.has(bg)) {
          singleMatches.set(bg, (singleMatches.get(bg) ?? 0) + 1);
          let m = singleTransitions.get(bg);
          if (!m) {
            m = new Map();
            singleTransitions.set(bg, m);
          }
          for (const num of next.mainNumbers) {
            m.set(num, (m.get(num) ?? 0) + 1);
          }
        }
      }

      // Pair
      for (const [g1, g2] of basisPairs) {
        if (prevGreenSet.has(g1) && prevGreenSet.has(g2)) {
          const key = `${g1},${g2}`;
          pairMatches.set(key, (pairMatches.get(key) ?? 0) + 1);
          let m = pairTransitions.get(key);
          if (!m) {
            m = new Map();
            pairTransitions.set(key, m);
          }
          for (const num of next.mainNumbers) {
            m.set(num, (m.get(num) ?? 0) + 1);
          }
        }
      }

      // Green + Special
      if (prev.specialNumber > 0 && prev.specialNumber === basisOrange) {
        for (const bg of basisGreens) {
          if (prevGreenSet.has(bg)) {
            specialMatches.set(bg, (specialMatches.get(bg) ?? 0) + 1);
            let m = specialTransitions.get(bg);
            if (!m) {
              m = new Map();
              specialTransitions.set(bg, m);
            }
            for (const num of next.mainNumbers) {
              m.set(num, (m.get(num) ?? 0) + 1);
            }
          }
        }
      }
    }

    // Score all numbers from mainMin to mainMax
    const allNums = Array.from(
      { length: this.rules.mainMax - this.rules.mainMin + 1 },
      (_, i) => i + this.rules.mainMin,
    );

    const scoredItems: MatrixPredictionItem[] = [];

    for (const cand of allNums) {
      if (excludeBasisGreens && basisGreenSet.has(cand)) {
        continue;
      }

      const reasons: string[] = [];
      let singleScore = 0;
      let pairScore = 0;
      let specialScore = 0;

      // Single green scores
      for (const bg of basisGreens) {
        const matches = singleMatches.get(bg) ?? 0;
        if (matches >= 3) {
          const count = singleTransitions.get(bg)?.get(cand) ?? 0;
          const rate = count / matches;
          if (rate >= 0.25) {
            singleScore += rate * 1.5;
            if (rate >= 0.30) {
              reasons.push(
                `Đi sau số xanh ${String(bg).padStart(2, '0')} (${count}/${matches} lần - ${(rate * 100).toFixed(0)}%)`,
              );
            }
          }
        }
      }

      // Pair scores
      for (const [g1, g2] of basisPairs) {
        const key = `${g1},${g2}`;
        const matches = pairMatches.get(key) ?? 0;
        if (matches >= 2) {
          const count = pairTransitions.get(key)?.get(cand) ?? 0;
          const rate = count / matches;
          if (rate >= 0.30) {
            pairScore += rate * 2.5; // Pair match is stronger signal
            reasons.push(
              `Đi sau cặp [${String(g1).padStart(2, '0')}, ${String(g2).padStart(2, '0')}] (${count}/${matches} lần - ${(rate * 100).toFixed(0)}%)`,
            );
          }
        }
      }

      // Green + Special scores
      for (const bg of basisGreens) {
        const matches = specialMatches.get(bg) ?? 0;
        if (matches >= 1) {
          const count = specialTransitions.get(bg)?.get(cand) ?? 0;
          const rate = count / matches;
          if (rate >= 0.35) {
            specialScore += rate * 2.0;
            reasons.push(
              `Đi sau số xanh ${String(bg).padStart(2, '0')} + ĐB ${String(basisOrange).padStart(2, '0')} (${count}/${matches} lần)`,
            );
          }
        }
      }

      const totalScore = parseFloat(
        (0.35 * singleScore + 0.45 * pairScore + 0.20 * specialScore).toFixed(4),
      );

      scoredItems.push({
        number: cand,
        score: totalScore,
        singleScore: parseFloat(singleScore.toFixed(3)),
        pairScore: parseFloat(pairScore.toFixed(3)),
        specialScore: parseFloat(specialScore.toFixed(3)),
        reasons,
      });
    }

    scoredItems.sort((a, b) => b.score - a.score || a.number - b.number);

    const candidatePool = scoredItems
      .slice(0, Math.min(poolSize, scoredItems.length))
      .map((item) => item.number);

    // Build 3 Tickets from the candidate pool
    const tickets = this.assembleTickets(
      candidatePool,
      scoredItems,
      basis,
      pairs,
    );

    const reasoning: string[] = [
      `Cơ sở phân tích: Kỳ ${basis.drawId} (${basis.date.split('-').reverse().join('/')}) gồm 5 số xanh [${basis.mainNumbers.map((n) => String(n).padStart(2, '0')).join(', ')}] và ĐB ${String(basis.specialNumber).padStart(2, '0')}.`,
      `Phạm vi phân tích chuyển tiếp: ${scopeLabel} (tổng cộng ${pairs.length} bước chuyển tiếp liên kỳ lịch sử).`,
    ];

    if (excludeBasisGreens) {
      reasoning.push(
        `Đã bật chế độ lọc bỏ các số xanh của kỳ cơ sở để tập trung vào số mới.`,
      );
    }

    const topCandidateReasons = scoredItems.slice(0, 5);
    for (const item of topCandidateReasons) {
      if (item.reasons.length > 0) {
        reasoning.push(
          `★ Số ${String(item.number).padStart(2, '0')} (điểm ${item.score}): ${item.reasons.slice(0, 2).join('; ')}.`,
        );
      }
    }

    return {
      basisRecord: basis,
      targetScope: {
        type: scope.type,
        value: scope.value,
        label: scopeLabel,
      },
      candidatePool,
      rankedNumbers: scoredItems,
      tickets,
      reasoning,
    };
  }

  /**
   * Assemble 3 tickets from the top candidate pool with balance of parity and size.
   */
  private assembleTickets(
    candidatePool: number[],
    scoredItems: MatrixPredictionItem[],
    basis: EventRecord,
    pairs: Array<{ prev: EventRecord; next: EventRecord }>,
  ): MatrixForecastTicket[] {
    const scoreMap = new Map(scoredItems.map((s) => [s.number, s.score]));
    const neededGreens = this.rules.mainCount;

    // Pick top specials following basis orange
    const orangeFollowerCounts = new Map<number, number>();
    for (const { prev, next } of pairs) {
      if (prev.specialNumber === basis.specialNumber && next.specialNumber > 0) {
        orangeFollowerCounts.set(
          next.specialNumber,
          (orangeFollowerCounts.get(next.specialNumber) ?? 0) + 1,
        );
      }
    }
    const topOranges = [...orangeFollowerCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([s]) => s);
    const fallbackOranges = [basis.specialNumber, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

    const pickOrange = (ticketIndex: number): number => {
      if (this.rules.specialMax <= 1) return 0;
      return topOranges[ticketIndex] ?? fallbackOranges[ticketIndex % fallbackOranges.length];
    };

    const tickets: MatrixForecastTicket[] = [];

    // Seed 1: Pure top transition score
    const ticket1Greens = candidatePool.slice(0, neededGreens).sort((a, b) => a - b);
    const orange1 = pickOrange(0);
    tickets.push({
      ticketIndex: 1,
      greens: ticket1Greens,
      orange: orange1,
      compositeScore: parseFloat(
        (ticket1Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / neededGreens).toFixed(3),
      ),
      label: 'Ưu tiên Điểm Ma trận Đỉnh',
      reasons: ['Tập hợp 5 số có điểm xác suất chuyển tiếp cao nhất từ kỳ trước.'],
    });

    // Seed 2: Interleaved with pair synergy & parity balance (3 Odd / 2 Even or 3 Even / 2 Odd)
    const odds = candidatePool.filter((n) => n % 2 !== 0);
    const evens = candidatePool.filter((n) => n % 2 === 0);
    const ticket2Greens: number[] = [];
    // 3 Odd / 2 Even
    ticket2Greens.push(...odds.slice(0, 3));
    ticket2Greens.push(...evens.slice(0, neededGreens - ticket2Greens.length));
    while (ticket2Greens.length < neededGreens) {
      const remaining = candidatePool.find((n) => !ticket2Greens.includes(n));
      if (remaining !== undefined) ticket2Greens.push(remaining);
      else break;
    }
    ticket2Greens.sort((a, b) => a - b);
    const orange2 = pickOrange(1);
    tickets.push({
      ticketIndex: 2,
      greens: ticket2Greens,
      orange: orange2,
      compositeScore: parseFloat(
        (ticket2Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / neededGreens).toFixed(3),
      ),
      label: 'Cân bằng Chẵn/Lẻ Ma trận',
      reasons: ['Cân đối 3 Lẻ / 2 Chẵn hoặc 2 Lẻ / 3 Chẵn từ dàn số chuyển tiếp.'],
    });

    // Seed 3: Mid-tier warm transition + high size distribution (<30)
    const under30 = candidatePool.filter((n) => n < 30);
    const over30 = candidatePool.filter((n) => n >= 30);
    const ticket3Greens: number[] = [];
    ticket3Greens.push(...under30.slice(1, 1 + neededGreens - 1));
    ticket3Greens.push(...(over30.slice(0, 1).length ? over30.slice(0, 1) : under30.slice(0, 1)));
    while (ticket3Greens.length < neededGreens) {
      const remaining = candidatePool.find((n) => !ticket3Greens.includes(n));
      if (remaining !== undefined) ticket3Greens.push(remaining);
      else break;
    }
    ticket3Greens.sort((a, b) => a - b);
    const orange3 = pickOrange(2);
    tickets.push({
      ticketIndex: 3,
      greens: ticket3Greens,
      orange: orange3,
      compositeScore: parseFloat(
        (ticket3Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / neededGreens).toFixed(3),
      ),
      label: 'Phủ Vùng ấm & Độ lớn <30',
      reasons: ['Phân bổ tối ưu số <30 kết hợp tín hiệu cặp xanh + cam liên kỳ.'],
    });

    return tickets;
  }

  /**
   * Find overall top lead pairs / single numbers with highest transition rates in history.
   */
  public getTopTransitionNetwork(
    records: readonly EventRecord[],
    limit: number = 10,
  ): TopLeadPair[] {
    const pairs = this.getTransitionPairs(records);
    if (pairs.length < 10) return [];

    // Track pair -> next green
    const pairToNext = new Map<string, Map<number, number>>();
    const pairOccurrences = new Map<string, number>();

    for (const { prev, next } of pairs) {
      const greens = prev.mainNumbers;
      for (let i = 0; i < greens.length - 1; i += 1) {
        for (let j = i + 1; j < greens.length; j += 1) {
          const key = `${greens[i]},${greens[j]}`;
          pairOccurrences.set(key, (pairOccurrences.get(key) ?? 0) + 1);
          let m = pairToNext.get(key);
          if (!m) {
            m = new Map();
            pairToNext.set(key, m);
          }
          for (const nextG of next.mainNumbers) {
            m.set(nextG, (m.get(nextG) ?? 0) + 1);
          }
        }
      }
    }

    const network: TopLeadPair[] = [];

    for (const [pairKey, occurrences] of pairOccurrences.entries()) {
      if (occurrences < 4) continue; // Must occur at least 4 times
      const nextMap = pairToNext.get(pairKey);
      if (!nextMap) continue;

      for (const [targetNumber, count] of nextMap.entries()) {
        const rate = count / occurrences;
        if (rate >= 0.4) {
          // At least 40%
          const [g1, g2] = pairKey.split(',').map(Number);
          network.push({
            leadType: 'pair',
            leadLabel: `[${String(g1).padStart(2, '0')}, ${String(g2).padStart(2, '0')}]`,
            targetNumber,
            matches: occurrences,
            count,
            rate: parseFloat(rate.toFixed(3)),
          });
        }
      }
    }

    network.sort((a, b) => b.rate - a.rate || b.count - a.count);
    return network.slice(0, limit);
  }
}
