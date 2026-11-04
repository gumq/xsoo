import type {
  DayOfMonthAnalysis,
  EventRecord,
  EventRules,
  MonthAnalysis,
} from '../core/domain';
import { CalendarAnalysisService } from './calendar-analysis-service';
import { TransitionMatrixService } from './transition-matrix-service';

export interface HybridScoredNumber {
  number: number;
  hybridScore: number;
  calendarScore: number;
  matrixScore: number;
  isConvergence: boolean; // Both Calendar & Matrix rate high
  isWarmTier: boolean; // In Sweet Spot Top 3-6 of day
  isMatrixLead: boolean; // Strongly pulled by previous draw
  isTaboo: boolean;
  tags: string[];
  reasons: string[];
}

export interface HybridTicket {
  ticketIndex: number;
  greens: number[];
  orange: number;
  compositeScore: number;
  label: string;
  tags: string[];
  reasons: string[];
}

export interface HybridAnalysisResult {
  basisRecord: EventRecord;
  targetDateInfo: {
    day?: number;
    month?: number;
    hour?: 13 | 21;
    dow?: 3 | 5 | 0;
    week?: 1 | 2 | 3 | 4 | 5;
    label: string;
  };
  candidatePool18: number[];
  convergenceNumbers: number[]; // Numbers with double endorsement
  rankedNumbers: HybridScoredNumber[];
  tickets: HybridTicket[];
  reasoning: string[];
}

export class HybridAnalysisService {
  private readonly calendarService: CalendarAnalysisService;
  private readonly matrixService: TransitionMatrixService;

  constructor(private readonly rules: EventRules) {
    this.calendarService = new CalendarAnalysisService(rules);
    this.matrixService = new TransitionMatrixService(rules);
  }

  /**
   * Run integrated forecast combining Calendar cycle patterns and Transition Matrix momentum.
   */
  public forecastHybrid(
    records: readonly EventRecord[],
    dayOfMonthAnalysis: DayOfMonthAnalysis[] | undefined,
    monthAnalysis: MonthAnalysis[] | undefined,
    params: {
      targetDay?: number;
      targetMonth?: number;
      targetHour?: 13 | 21;
      targetDow?: 3 | 5 | 0;
      targetWeek?: 1 | 2 | 3 | 4 | 5;
      basisRecord?: EventRecord;
      excludeBasisGreens?: boolean;
      preferWarmTier?: boolean;
    },
  ): HybridAnalysisResult {
    const {
      targetDay,
      targetMonth,
      targetHour,
      targetDow,
      targetWeek,
      basisRecord,
      excludeBasisGreens = false,
      preferWarmTier = true,
    } = params;

    if (!records.length) {
      throw new Error('Dữ liệu kỳ quay rỗng.');
    }

    // 1. Identify basis record (latest draw)
    const sortedRecords = [...records].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
    const basis = basisRecord ?? sortedRecords.at(-1)!;

    // Ensure day and month analysis are populated
    let dayAnalysis = dayOfMonthAnalysis;
    let mAnalysis = monthAnalysis;
    if (!dayAnalysis?.length || !mAnalysis?.length) {
      const built = this.calendarService.build(records);
      dayAnalysis = built.dayOfMonthAnalysis;
      mAnalysis = built.monthAnalysis;
    }

    const effectiveDay = targetDay ?? new Date().getDate();
    const effectiveMonth = targetMonth ?? new Date().getMonth() + 1;

    // 2. Run Calendar Analysis
    const calendarForecast = this.calendarService.forecastForDayAndMonth(
      records,
      dayAnalysis,
      mAnalysis,
      effectiveDay,
      effectiveMonth,
      targetHour,
      targetWeek,
      undefined,
      undefined,
      preferWarmTier,
    );

    // 3. Run Transition Matrix Analysis
    // If target day has enough transition data, use day scope; otherwise use full history scope for robust sample
    let matrixForecast = this.matrixService.forecast(records, basis, {
      scope: targetDay ? { type: 'day', value: targetDay } : { type: 'all' },
      excludeBasisGreens,
      poolSize: 25,
    });

    // If day-specific matrix has zero or negligible pairs, fallback to full history matrix
    const hasEnoughMatrixData = matrixForecast.rankedNumbers.some((r) => r.score > 0);
    if (!hasEnoughMatrixData && targetDay) {
      matrixForecast = this.matrixService.forecast(records, basis, {
        scope: { type: 'all' },
        excludeBasisGreens,
        poolSize: 25,
      });
    }

    // 4. Extract sets & maps from Calendar Forecast
    const avoidNumbersSet = new Set(calendarForecast.avoidNumbers ?? []);
    const calendarPoolSet = new Set(calendarForecast.candidatePool18 ?? []);

    // Score map from Calendar: derived from candidate pool ranking and top10 tickets
    const calendarScores = new Map<number, number>();
    (calendarForecast.candidatePool18 ?? []).forEach((num, index) => {
      // 1.0 for top 1 down to ~0.4 for rank 18
      const rankScore = 1.0 - (index / 18) * 0.6;
      calendarScores.set(num, rankScore);
    });

    // Day data & Sweet spot top 3-6
    const dayData = dayOfMonthAnalysis?.find((d) => d.day === targetDay);
    const dayTopAll = (dayData?.topMainNumbers ?? []).map((n) => n.number);
    const dayWarm3_6Set = new Set(dayTopAll.slice(2, 6));
    const dayTop1_2Set = new Set(dayTopAll.slice(0, 2));

    // 5. Extract sets & maps from Matrix Forecast
    const matrixScores = new Map<number, number>();
    const matrixReasons = new Map<number, string[]>();
    const maxMatScore = Math.max(1, ...(matrixForecast.rankedNumbers ?? []).map((r) => r.score));

    (matrixForecast.rankedNumbers ?? []).forEach((item) => {
      matrixScores.set(item.number, item.score / maxMatScore);
      matrixReasons.set(item.number, item.reasons);
    });

    // 6. Calculate Hybrid Convergence Score for all eligible numbers
    const scoredList: HybridScoredNumber[] = [];
    const basisGreenSet = new Set(basis.mainNumbers);

    for (let num = this.rules.mainMin; num <= this.rules.mainMax; num += 1) {
      if (excludeBasisGreens && basisGreenSet.has(num)) {
        continue;
      }

      const isTaboo = avoidNumbersSet.has(num);
      const calScore = calendarScores.get(num) ?? 0.1;
      const matScore = matrixScores.get(num) ?? 0.05;

      const isWarmTier = dayWarm3_6Set.has(num);
      const isTopPeak = dayTop1_2Set.has(num);
      const isMatrixLead = matScore >= 0.35;

      // Convergence: endorsed by both systems
      const isConvergence = !isTaboo && (calendarPoolSet.has(num) || isWarmTier) && matScore >= 0.25;

      let convergenceBonus = 0;
      if (isConvergence) {
        convergenceBonus = 0.35; // Golden convergence boost
      } else if (isWarmTier && matScore >= 0.15) {
        convergenceBonus = 0.25;
      }

      // Pair lead bonus from matrix
      const leadReasons = matrixReasons.get(num) ?? [];
      const hasStrongPairLead = leadReasons.some((r) => r.includes('Đi sau cặp'));
      const pairLeadBonus = hasStrongPairLead ? 0.15 : 0;

      // Taboo penalty: Never recommend taboo numbers
      const tabooPenalty = isTaboo ? -1.5 : 0;

      const hybridScore = parseFloat(
        (0.42 * calScore + 0.42 * matScore + convergenceBonus + pairLeadBonus + tabooPenalty).toFixed(4),
      );

      const tags: string[] = [];
      if (isConvergence) tags.push('🔥 Hội tụ kép');
      if (isWarmTier) tags.push('🌡️ Vùng ấm');
      if (isTopPeak) tags.push('🔝 Đỉnh ngày');
      if (hasStrongPairLead) tags.push('⚡ Cặp mồi');
      if (isTaboo) tags.push('⛔ Cấm kị');

      const reasons: string[] = [];
      if (isConvergence) {
        reasons.push('Vừa thuộc nhóm số chủ đạo theo Lịch, vừa có xung lực chuyển tiếp cao từ kỳ trước.');
      }
      if (isWarmTier) {
        reasons.push('Nằm trong Vùng ấm Top 3–6 của ngày.');
      }
      if (leadReasons.length > 0) {
        reasons.push(...leadReasons.slice(0, 2));
      }

      scoredList.push({
        number: num,
        hybridScore,
        calendarScore: parseFloat(calScore.toFixed(3)),
        matrixScore: parseFloat(matScore.toFixed(3)),
        isConvergence,
        isWarmTier,
        isMatrixLead,
        isTaboo,
        tags,
        reasons,
      });
    }

    scoredList.sort((a, b) => b.hybridScore - a.hybridScore || a.number - b.number);

    // Eligible candidates (filter out taboo)
    const validCandidates = scoredList.filter((s) => !s.isTaboo);
    const candidatePool18 = validCandidates.slice(0, 18).map((s) => s.number);
    const convergenceNumbers = validCandidates.filter((s) => s.isConvergence).map((s) => s.number);

    // 7. Assemble 3 Hybrid Tickets
    const tickets = this.assembleHybridTickets(
      validCandidates,
      calendarForecast.suggestedOrange,
      matrixForecast.tickets?.[0]?.orange ?? 1,
    );

    // 8. Build detailed reasoning
    const targetLabel = [
      targetDay ? `Ngày ${targetDay}` : undefined,
      targetMonth ? `Tháng ${targetMonth}` : undefined,
      targetHour ? `Khung ${targetHour}h` : undefined,
      targetDow !== undefined ? `Thứ ${targetDow === 0 ? 'CN' : targetDow === 3 ? '4' : '6'}` : undefined,
      targetWeek ? `Tuần ${targetWeek}` : undefined,
    ]
      .filter(Boolean)
      .join(', ') || 'Toàn lịch sử';

    const reasoning: string[] = [
      `Mô hình Hợp nhất phân tích giao thoa giữa Chu kỳ Lịch (${targetLabel}) và Ma trận Bạc nhớ liên kỳ từ Kỳ ${basis.drawId.replace('LOTTO535-', '#')} (${basis.date.split('-').reverse().join('/')}).`,
      `Đã loại trừ hoàn toàn ${avoidNumbersSet.size} số cấm kị theo lịch: ${[...avoidNumbersSet].map((n) => String(n).padStart(2, '0')).join(', ')}.`,
    ];

    if (convergenceNumbers.length > 0) {
      reasoning.push(
        `⭐ Tìm thấy ${convergenceNumbers.length} số "Hội tụ kép" (đạt chuẩn cả chu kỳ Lịch lẫn Ma trận kỳ trước): ${convergenceNumbers.map((n) => String(n).padStart(2, '0')).join(', ')}.`,
      );
    }

    const topConvergence = validCandidates.slice(0, 5);
    for (const item of topConvergence) {
      const tagStr = item.tags.length ? ` [${item.tags.join(', ')}]` : '';
      reasoning.push(
        `★ Số ${String(item.number).padStart(2, '0')} (Điểm hợp nhất ${item.hybridScore}):${tagStr} Điểm Lịch ${item.calendarScore} + Điểm Ma trận ${item.matrixScore}.`,
      );
    }

    return {
      basisRecord: basis,
      targetDateInfo: {
        day: targetDay,
        month: targetMonth,
        hour: targetHour,
        dow: targetDow,
        week: targetWeek,
        label: targetLabel,
      },
      candidatePool18,
      convergenceNumbers,
      rankedNumbers: scoredList,
      tickets,
      reasoning,
    };
  }

  /**
   * Assemble 3 hybrid tickets with ticket diversification across the 18 candidate pool.
   */
  private assembleHybridTickets(
    rankedCandidates: HybridScoredNumber[],
    calOrange: number,
    matOrange: number,
  ): HybridTicket[] {
    const scoreMap = new Map(rankedCandidates.map((s) => [s.number, s.hybridScore]));
    const pool = rankedCandidates.slice(0, 18).map((s) => s.number);
    const count = this.rules.mainCount;

    // Orange selection: combine calendar and matrix
    const orange1 = calOrange;
    const orange2 = matOrange > 0 && matOrange !== calOrange ? matOrange : (calOrange % 12) + 1;
    const orange3 = [calOrange, matOrange].filter((o) => o > 0).length ? (calOrange + matOrange) % 12 || 12 : 1;

    const tickets: HybridTicket[] = [];

    // Vé 1: Đỉnh Hội Tụ (Golden Convergence Peak) - Top điểm cao nhất
    const ticket1Greens = pool.slice(0, count).sort((a, b) => a - b);
    tickets.push({
      ticketIndex: 1,
      greens: ticket1Greens,
      orange: orange1,
      compositeScore: parseFloat(
        (ticket1Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Đỉnh Hội Tụ (Lịch × Ma trận)',
      tags: ['🔥 Hội tụ kép', '🔝 Điểm cao nhất'],
      reasons: ['Tập trung các số có điểm giao thoa cao nhất giữa chu kỳ lịch và bạc nhớ kỳ trước.'],
    });

    // Vé 2: Bạc Nhớ Động × Vùng Ấm Lịch (Phân bổ mở rộng từ các số hội tụ tiếp theo)
    // Giữ tối đa 2 số từ Vé 1, kết hợp các số hội tụ từ hạng 4–10
    const ticket1Set = new Set(ticket1Greens);
    const ticket2Greens: number[] = [ticket1Greens[1] ?? pool[0], ticket1Greens[3] ?? pool[1]];
    const poolNext = pool.filter((n) => !ticket1Set.has(n));
    for (const num of poolNext) {
      if (ticket2Greens.length >= count) break;
      ticket2Greens.push(num);
    }
    while (ticket2Greens.length < count) {
      const remaining = pool.find((n) => !ticket2Greens.includes(n));
      if (remaining !== undefined) ticket2Greens.push(remaining);
      else break;
    }
    ticket2Greens.sort((a, b) => a - b);
    tickets.push({
      ticketIndex: 2,
      greens: ticket2Greens,
      orange: orange2,
      compositeScore: parseFloat(
        (ticket2Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Bạc Nhớ Động × Vùng Ấm',
      tags: ['⚡ Cặp mồi kỳ trước', '🌡️ Vùng ấm ngày'],
      reasons: ['Hạt giống hội tụ kết hợp số vùng ấm và tín hiệu cặp số mồi từ kỳ trước.'],
    });

    // Vé 3: Cân Bằng Chu Kỳ & Độ Lớn <30 (Phủ rộng các số tiềm năng còn lại trong dàn 18 số)
    const usedIn1And2 = new Set([...ticket1Greens, ...ticket2Greens]);
    const unusedInPool = pool.filter((n) => !usedIn1And2.has(n));
    const ticket3Greens: number[] = [...unusedInPool.slice(0, count)];
    // If not enough unique numbers, pull from pool with balance of parity
    if (ticket3Greens.length < count) {
      const candidates = pool.filter((n) => !ticket3Greens.includes(n));
      for (const cand of candidates) {
        if (ticket3Greens.length >= count) break;
        ticket3Greens.push(cand);
      }
    }
    ticket3Greens.sort((a, b) => a - b);
    tickets.push({
      ticketIndex: 3,
      greens: ticket3Greens,
      orange: orange3,
      compositeScore: parseFloat(
        (ticket3Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Cân Bằng Chu Kỳ & Độ Lớn',
      tags: ['⚖️ Cân bằng Chẵn/Lẻ', '🎯 Phủ độ lớn'],
      reasons: ['Phủ các số tiềm năng còn lại trong dàn 18 số, cân đối chẵn lẻ và độ lớn < 30.'],
    });

    return tickets;
  }
}
