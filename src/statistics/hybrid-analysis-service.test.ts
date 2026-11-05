import { describe, expect, it } from 'vitest';
import type { DayOfMonthAnalysis, EventRecord, EventRules } from '../core/domain';
import { HybridAnalysisService } from './hybrid-analysis-service';

const dummyRules: EventRules = {
  mainCount: 5,
  mainMin: 1,
  mainMax: 35,
  specialMin: 1,
  specialMax: 12,
};

const mockRecords: EventRecord[] = [
  {
    drawId: 'DRAW-001',
    date: '2026-08-01',
    timestamp: '2026-08-01T13:00:00.000Z',
    mainNumbers: [4, 9, 12, 18, 25],
    specialNumber: 5,
    validation: { source: '', validatedAt: '', schemaVersion: '1' },
  },
  {
    drawId: 'DRAW-002',
    date: '2026-08-02',
    timestamp: '2026-08-02T13:00:00.000Z',
    mainNumbers: [1, 7, 22, 28, 30],
    specialNumber: 8,
    validation: { source: '', validatedAt: '', schemaVersion: '1' },
  },
  {
    drawId: 'DRAW-003',
    date: '2026-08-03',
    timestamp: '2026-08-03T13:00:00.000Z',
    mainNumbers: [4, 9, 15, 20, 31],
    specialNumber: 5,
    validation: { source: '', validatedAt: '', schemaVersion: '1' },
  },
  {
    drawId: 'DRAW-004',
    date: '2026-08-04',
    timestamp: '2026-08-04T13:00:00.000Z',
    mainNumbers: [2, 11, 22, 26, 33],
    specialNumber: 10,
    validation: { source: '', validatedAt: '', schemaVersion: '1' },
  },
];

const mockDayAnalysis: DayOfMonthAnalysis[] = [
  {
    day: 5,
    totalDraws: 10,
    topMainNumbers: [
      { number: 22, count: 5, rate: 0.5 },
      { number: 7, count: 4, rate: 0.4 },
      { number: 11, count: 4, rate: 0.4 },
      { number: 26, count: 3, rate: 0.3 },
    ],
    topSpecialNumbers: [{ number: 8, count: 3, rate: 0.3 }],
    oddRatio: 0.5,
    evenRatio: 0.5,
    consecutivePairRate: 0.3,
    consecutivePairs: [],
    tabooMainNumbers: [35],
    tabooSpecialNumbers: [],
    oddGroupRate: 0.5,
    evenGroupRate: 0.5,
    under30Rate: 0.8,
    specialOddRatio: 0.5,
    specialEvenRatio: 0.5,
    dominantOddEvenPattern: '3 lẻ / 2 chẵn',
    oddEvenDistribution: {},
  },
];

describe('HybridAnalysisService', () => {
  const service = new HybridAnalysisService(dummyRules);

  it('generates hybrid forecast combining calendar and matrix signals', () => {
    const result = service.forecastHybrid(mockRecords, mockDayAnalysis, undefined, {
      targetDay: 5,
      targetMonth: 8,
      basisRecord: mockRecords[2], // DRAW-003 [4, 9, 15, 20, 31]
    });

    expect(result.candidatePool18.length).toBeGreaterThan(0);
    expect(result.tickets.length).toBe(3);
    expect(result.tickets[0].greens.length).toBe(5);
    expect(result.reasoning.length).toBeGreaterThan(0);

    // Number 22 should be detected as convergence:
    // It's in day 5 topMainNumbers AND follows [4, 9] in matrix!
    const num22 = result.rankedNumbers.find((n) => n.number === 22);
    expect(num22).toBeDefined();
    expect(num22?.isConvergence).toBe(true);
    expect(num22?.tags).toContain('🔥 Hội tụ kép');

    // Repeat prediction checks
    expect(result.repeatPrediction).toBeDefined();
    expect(result.repeatPrediction.candidates.length).toBe(5);
    expect(result.repeatPrediction.candidates[0].recommendationTag).toContain('Ưu tiên rơi #1');
    expect([1, 2]).toContain(result.repeatPrediction.predictedRepeatCount);

    // Verify tickets have balanced Low/High and Odd/Even, and include repeat seeds
    result.tickets.forEach((t) => {
      expect(t.greens.length).toBe(5);
      const lowCount = t.greens.filter((n) => n <= 17).length;
      const evenCount = t.greens.filter((n) => n % 2 === 0).length;
      // No extreme all-low or all-high
      expect(lowCount).toBeGreaterThanOrEqual(1);
      expect(lowCount).toBeLessThanOrEqual(4);
      // No extreme all-even or all-odd
      expect(evenCount).toBeGreaterThanOrEqual(1);
      expect(evenCount).toBeLessThanOrEqual(4);
    });

    // Taboo number 35 should not be in tickets
    result.tickets.forEach((t) => {
      expect(t.greens).not.toContain(35);
    });
  });
});
