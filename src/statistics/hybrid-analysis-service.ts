import type {
  CalendarForecast,
  DayOfMonthAnalysis,
  EventRecord,
  EventRules,
  MonthAnalysis,
} from '../core/domain';
import { CalendarAnalysisService } from './calendar-analysis-service';
import { TransitionMatrixService, type MatrixForecast } from './transition-matrix-service';

const compareTimestamp = (a: EventRecord, b: EventRecord) =>
  a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;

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

export interface RepeatCandidate {
  number: number;
  repeatCount: number;
  totalOccurrences: number;
  historicalRepeatRate: number; // Tỷ lệ lặp lại liên tiếp trong lịch sử
  calendarScore: number;
  matrixScore: number;
  repeatScore: number; // Điểm tổng hợp khả năng lặp
  isRecommended: boolean;
  recommendationTag: string;
  reasons: string[];
}

export interface RepeatPrediction {
  predictedRepeatCount: 1 | 2;
  predictedRepeatCountReason: string;
  candidates: RepeatCandidate[]; // 5 số xanh của kỳ trước được chấm điểm
  topRepeatNumbers: number[]; // 1 hoặc 2 số được khuyên chọn lặp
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
  repeatPrediction: RepeatPrediction; // Bảng phân tích & dự đoán số lặp từ kỳ trước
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
      alreadySorted?: boolean;
      precomputedCalendarForecast?: CalendarForecast;
      precomputedAllMatrixForecast?: MatrixForecast;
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
      alreadySorted = false,
      precomputedCalendarForecast,
      precomputedAllMatrixForecast,
    } = params;

    if (!records.length) {
      throw new Error('Dữ liệu kỳ quay rỗng.');
    }

    // 1. Identify basis record (latest draw; sort by timestamp so 13:00 < 21:00)
    const basis =
      basisRecord ??
      (alreadySorted ? records.at(-1)! : [...records].sort(compareTimestamp).at(-1)!);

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

    // 2. Run Calendar Analysis (reuse precomputed if provided)
    const calendarForecast =
      precomputedCalendarForecast ??
      this.calendarService.forecastForDayAndMonth(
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
      alreadySorted,
    });

    // If day-specific matrix has zero or negligible pairs, fallback to full history matrix
    const hasEnoughMatrixData = matrixForecast.rankedNumbers.some((r) => r.score > 0);
    if (!hasEnoughMatrixData && targetDay) {
      matrixForecast =
        precomputedAllMatrixForecast ??
        this.matrixService.forecast(records, basis, {
          scope: { type: 'all' },
          excludeBasisGreens,
          poolSize: 25,
          alreadySorted,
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
    const dayData = dayAnalysis.find((d) => d.day === targetDay);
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

    // 7. Analyze Repeat Candidates from previous draw (basis record)
    const repeatPrediction = this.analyzeRepeatCandidates(
      records,
      basis,
      calendarScores,
      matrixScores,
      avoidNumbersSet,
      dayWarm3_6Set,
    );

    // 8. Assemble 3 Hybrid Tickets with Strict Probability Balance (Low/High & Odd/Even) and Repeat Numbers
    const tickets = this.assembleHybridTickets(
      validCandidates,
      repeatPrediction,
      calendarForecast.suggestedOrange,
      matrixForecast.tickets?.[0]?.orange ?? 1,
    );

    // 9. Build detailed reasoning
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

    // Reasoning about repeat numbers
    reasoning.push(
      `🔁 Dự đoán số lặp từ kỳ trước: ${repeatPrediction.predictedRepeatCountReason}`,
    );
    const topRepeat = repeatPrediction.candidates[0];
    if (topRepeat) {
      reasoning.push(
        `★ Số lặp tiềm năng nhất: Số ${String(topRepeat.number).padStart(2, '0')} (Điểm lặp ${topRepeat.repeatScore}, tỷ lệ nổ 2 kỳ liên tiếp ${(topRepeat.historicalRepeatRate * 100).toFixed(1)}%).`,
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
      repeatPrediction,
      rankedNumbers: scoredList,
      tickets,
      reasoning,
    };
  }

  /**
   * Analyze the 5 green numbers of the previous draw to predict which one(s) are most likely to repeat.
   */
  private analyzeRepeatCandidates(
    records: readonly EventRecord[],
    basis: EventRecord,
    calendarScores: Map<number, number>,
    matrixScores: Map<number, number>,
    avoidNumbersSet: Set<number>,
    dayWarm3_6Set: Set<number>,
  ): RepeatPrediction {
    const sorted = [...records].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
    const basisNumbers = [...basis.mainNumbers].sort((a, b) => a - b);
    const candidates: RepeatCandidate[] = [];

    basisNumbers.forEach((num) => {
      let repeatCount = 0;
      let totalOccurrences = 0;

      for (let i = 0; i < sorted.length - 1; i += 1) {
        if (sorted[i].mainNumbers.includes(num)) {
          totalOccurrences += 1;
          if (sorted[i + 1].mainNumbers.includes(num)) {
            repeatCount += 1;
          }
        }
      }

      const historicalRepeatRate = totalOccurrences > 0 ? repeatCount / totalOccurrences : 0;
      const calScore = calendarScores.get(num) ?? 0.1;
      const matScore = matrixScores.get(num) ?? 0.05;
      const isTaboo = avoidNumbersSet.has(num);
      const isWarm = dayWarm3_6Set.has(num);

      // Điểm tiềm năng lặp: kết hợp tần suất lặp lịch sử (0.40), điểm Lịch (0.30), điểm Ma trận (0.30)
      const repeatScore = parseFloat(
        Math.max(
          0,
          0.40 * Math.min(1.0, historicalRepeatRate * 3.5) +
            0.30 * calScore +
            0.30 * matScore +
            (isWarm ? 0.15 : 0) -
            (isTaboo ? 1.0 : 0),
        ).toFixed(3),
      );

      const reasons: string[] = [];
      if (historicalRepeatRate > 0.18) {
        reasons.push(`Tỷ lệ lặp liên tiếp cao (${(historicalRepeatRate * 100).toFixed(1)}%, ${repeatCount}/${totalOccurrences} kỳ).`);
      } else {
        reasons.push(`Tỷ lệ lặp lịch sử: ${(historicalRepeatRate * 100).toFixed(1)}% (${repeatCount}/${totalOccurrences} kỳ).`);
      }
      if (calScore >= 0.5) reasons.push('Chu kỳ lịch ngày/tháng ủng hộ.');
      if (matScore >= 0.3) reasons.push('Xung lực ma trận bạc nhớ cao.');
      if (isWarm) reasons.push('Thuộc vùng ấm ngọt của ngày.');
      if (isTaboo) reasons.push('Cảnh báo: Thuộc danh sách cấm kị theo lịch.');

      candidates.push({
        number: num,
        repeatCount,
        totalOccurrences,
        historicalRepeatRate: parseFloat(historicalRepeatRate.toFixed(3)),
        calendarScore: parseFloat(calScore.toFixed(3)),
        matrixScore: parseFloat(matScore.toFixed(3)),
        repeatScore,
        isRecommended: false,
        recommendationTag: '',
        reasons,
      });
    });

    candidates.sort((a, b) => b.repeatScore - a.repeatScore || a.number - b.number);

    // Gán nhãn cho các ứng viên
    candidates.forEach((cand, idx) => {
      if (idx === 0) {
        cand.isRecommended = true;
        cand.recommendationTag = '⭐ Ưu tiên rơi #1 (Khuyên chọn)';
      } else if (idx === 1) {
        cand.isRecommended = cand.repeatScore >= 0.35;
        cand.recommendationTag = '⚡ Ưu tiên rơi #2 (Dự phòng lặp 2 số)';
      } else if (idx === 2) {
        cand.recommendationTag = 'Khả năng rơi vừa';
      } else {
        cand.recommendationTag = 'Ít có khả năng rơi lại';
      }
    });

    // Dự đoán số lượng lặp:
    // Theo phân phối siêu bội, 1 số lặp = 42.2%, 2 số lặp = 12.5%, >=1 số lặp = 56.1%
    const top1 = candidates[0];
    const top2 = candidates[1];
    const shouldPredict2 = (top1?.repeatScore ?? 0) >= 0.55 && (top2?.repeatScore ?? 0) >= 0.45;
    const predictedRepeatCount: 1 | 2 = shouldPredict2 ? 2 : 1;
    const topRepeatNumbers = shouldPredict2 && top2
      ? [top1.number, top2.number]
      : [top1.number];

    const predictedRepeatCountReason = shouldPredict2
      ? `Kỳ này có 2 số (${String(top1.number).padStart(2, '0')}, ${String(top2.number).padStart(2, '0')}) đều có điểm tiềm năng lặp cao, dự đoán kỳ này có xung lực rơi 1–2 số.`
      : `Theo xác suất thực tế (42,2% kỳ rơi đúng 1 số), ưu tiên chọn số ${String(top1.number).padStart(2, '0')} làm hạt giống số lặp.`;

    return {
      predictedRepeatCount,
      predictedRepeatCountReason,
      candidates,
      topRepeatNumbers,
    };
  }

  /**
   * Helper to pick balanced 5-number combination (2-3 Low, 2-3 Even) given seeds and pool.
   */
  private pickBalancedTicket(
    seeds: number[],
    pool: number[],
    scoreMap: Map<number, number>,
  ): number[] {
    const count = this.rules.mainCount;
    const seedSet = new Set(seeds);
    const available = pool.filter((n) => !seedSet.has(n));
    available.sort((a, b) => (scoreMap.get(b) ?? 0) - (scoreMap.get(a) ?? 0));

    const needed = count - seeds.length;
    if (needed <= 0) return seeds.slice(0, count).sort((a, b) => a - b);

    const candidateCombos: number[][] = [];
    const generateCombos = (startIdx: number, current: number[]) => {
      if (current.length === needed) {
        candidateCombos.push([...current]);
        return;
      }
      for (let i = startIdx; i < available.length; i += 1) {
        current.push(available[i]);
        generateCombos(i + 1, current);
        current.pop();
        if (candidateCombos.length > 400) return;
      }
    };

    generateCombos(0, []);

    let bestTicket: number[] | null = null;
    let bestScore = -Infinity;

    for (const combo of candidateCombos) {
      const full = [...seeds, ...combo];
      const lowCount = full.filter((n) => n <= 17).length;
      const evenCount = full.filter((n) => n % 2 === 0).length;

      const isBalancedLH = lowCount === 2 || lowCount === 3;
      const isBalancedEO = evenCount === 2 || evenCount === 3;

      let penalty = 0;
      if (!isBalancedLH) penalty += 2.0;
      if (!isBalancedEO) penalty += 2.0;
      if (lowCount === 0 || lowCount === 5) penalty += 15.0; // Tuyệt đối tránh toàn Thấp/toàn Cao
      if (evenCount === 0 || evenCount === 5) penalty += 15.0; // Tuyệt đối tránh toàn Chẵn/toàn Lẻ

      const totalScore = full.reduce((s, n) => s + (scoreMap.get(n) ?? 0), 0) - penalty;
      if (totalScore > bestScore) {
        bestScore = totalScore;
        bestTicket = full;
      }
    }

    if (!bestTicket) {
      bestTicket = [...seeds, ...available.slice(0, needed)];
    }

    return bestTicket.sort((a, b) => a - b);
  }

  /**
   * Assemble 3 hybrid tickets with strict probability balance (Low/High & Odd/Even) and Repeat Numbers.
   */
  private assembleHybridTickets(
    rankedCandidates: HybridScoredNumber[],
    repeatPrediction: RepeatPrediction,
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

    const topRepeat1 = repeatPrediction.candidates[0]?.number;
    const topRepeat2 = repeatPrediction.candidates[1]?.number;
    const topRepeat3 = repeatPrediction.candidates[2]?.number;

    // Vé 1: Đỉnh Hội Tụ + 1 Số Lặp Vàng (Top 1 lặp)
    // Cân bằng Thấp/Cao (2-3) và Chẵn/Lẻ (2-3)
    const seed1 = topRepeat1 !== undefined ? [topRepeat1] : [];
    const ticket1Greens = this.pickBalancedTicket(seed1, pool, scoreMap);

    const t1Low = ticket1Greens.filter((n) => n <= 17).length;
    const t1Even = ticket1Greens.filter((n) => n % 2 === 0).length;
    tickets.push({
      ticketIndex: 1,
      greens: ticket1Greens,
      orange: orange1,
      compositeScore: parseFloat(
        (ticket1Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Đỉnh Hội Tụ × 1 Số Lặp',
      tags: [
        '🔥 Hội tụ kép',
        ...(topRepeat1 !== undefined ? [`🔁 Lặp số ${String(topRepeat1).padStart(2, '0')}`] : []),
        `⚖️ ${t1Low}T-${5 - t1Low}C`,
        `⚖️ ${t1Even}C-${5 - t1Even}L`,
      ],
      reasons: [
        `Gắn số lặp tiềm năng nhất (${String(topRepeat1).padStart(2, '0')}) kết hợp top điểm hội tụ theo cấu trúc vàng ${t1Low} Thấp – ${5 - t1Low} Cao và ${t1Even} Chẵn – ${5 - t1Even} Lẻ.`,
      ],
    });

    // Vé 2: Bạc Nhớ Động × Vùng Ấm × Số Lặp Dự Phòng
    // Gắn Top 2 repeat (hoặc cả 2 nếu predicted 2)
    const seed2 =
      repeatPrediction.predictedRepeatCount === 2 && topRepeat1 && topRepeat2
        ? [topRepeat1, topRepeat2]
        : topRepeat2 !== undefined
          ? [topRepeat2]
          : [];
    const ticket2Greens = this.pickBalancedTicket(seed2, pool, scoreMap);
    const t2Low = ticket2Greens.filter((n) => n <= 17).length;
    const t2Even = ticket2Greens.filter((n) => n % 2 === 0).length;
    tickets.push({
      ticketIndex: 2,
      greens: ticket2Greens,
      orange: orange2,
      compositeScore: parseFloat(
        (ticket2Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Bạc Nhớ Động × Vùng Ấm',
      tags: [
        '⚡ Cặp mồi kỳ trước',
        ...(seed2.map((s) => `🔁 Lặp số ${String(s).padStart(2, '0')}`)),
        `⚖️ ${t2Low}T-${5 - t2Low}C`,
        `⚖️ ${t2Even}C-${5 - t2Even}L`,
      ],
      reasons: [
        `Tận dụng số lặp dự phòng và tín hiệu mồi ma trận, đạt chuẩn tỷ lệ cân bằng ${t2Low} Thấp – ${5 - t2Low} Cao và ${t2Even} Chẵn – ${5 - t2Even} Lẻ.`,
      ],
    });

    // Vé 3: Cân Bằng Chu Kỳ & Mở Rộng Độ Phủ
    // Dùng số lặp 3 hoặc số chưa dùng ở vé 1 & 2 để tối ưu hóa diện phủ
    const usedIn1And2 = new Set([...ticket1Greens, ...ticket2Greens]);
    const unusedPool = pool.filter((n) => !usedIn1And2.has(n));
    const seed3 = topRepeat3 && !usedIn1And2.has(topRepeat3) ? [topRepeat3] : [];
    const candidatePool3 = unusedPool.length >= 5 ? unusedPool : pool;
    const ticket3Greens = this.pickBalancedTicket(seed3, candidatePool3, scoreMap);
    const t3Low = ticket3Greens.filter((n) => n <= 17).length;
    const t3Even = ticket3Greens.filter((n) => n % 2 === 0).length;
    tickets.push({
      ticketIndex: 3,
      greens: ticket3Greens,
      orange: orange3,
      compositeScore: parseFloat(
        (ticket3Greens.reduce((acc, n) => acc + (scoreMap.get(n) ?? 0), 0) / count).toFixed(3),
      ),
      label: 'Cân Bằng Chu Kỳ & Độ Phủ',
      tags: [
        '🎯 Phủ dàn độc lập',
        `⚖️ ${t3Low}T-${5 - t3Low}C`,
        `⚖️ ${t3Even}C-${5 - t3Even}L`,
      ],
      reasons: [
        `Mở rộng diện phủ sang các số tiềm năng độc lập, triệt tiêu dạng cực đoan, giữ vững cơ cấu ${t3Low} Thấp – ${5 - t3Low} Cao.`,
      ],
    });

    return tickets;
  }
}
