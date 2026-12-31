import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EventRecord } from '../core/domain';
import { defaultRules } from '../sync/synchronization-service';
import { MetaLearningService } from './meta-learning-service';

const makeSyntheticRecords = (count: number): EventRecord[] => {
  const records: EventRecord[] = [];
  const start = new Date('2026-01-01T00:00:00.000Z');
  for (let i = 0; i < count; i += 1) {
    const dayOffset = Math.floor(i / 2);
    const hour = i % 2 === 0 ? '13' : '21';
    const dt = new Date(start.getTime() + dayOffset * 86_400_000);
    const date = dt.toISOString().slice(0, 10);
    const base = (i * 3) % 30;
    const nums = [
      ((base + 1) % 35) + 1,
      ((base + 6) % 35) + 1,
      ((base + 13) % 35) + 1,
      ((base + 21) % 35) + 1,
      ((base + 29) % 35) + 1,
    ];
    const unique = [...new Set(nums)];
    while (unique.length < 5) {
      const candidate = ((unique.length * 7 + i) % 35) + 1;
      if (!unique.includes(candidate)) unique.push(candidate);
    }
    unique.sort((a, b) => a - b);
    records.push({
      drawId: `LOTTO535-${String(i + 1).padStart(5, '0')}`,
      date,
      timestamp: `${date}T${hour}:00:00.000Z`,
      mainNumbers: unique,
      specialNumber: (i % 12) + 1,
      validation: { source: 'test', validatedAt: `${date}T${hour}:05:00.000Z`, schemaVersion: '1' },
    });
  }
  return records;
};

describe('MetaLearningService', () => {
  const service = new MetaLearningService(defaultRules);

  it('returns a safe fallback report on tiny datasets', () => {
    const tiny = makeSyntheticRecords(3);
    const report = service.analyze(tiny);
    expect(report.evaluatedDraws).toBe(0);
    expect(report.primaryPick.greens).toHaveLength(5);
    expect(report.coverageTickets).toHaveLength(3);
    expect(report.playbookNotes.length).toBeGreaterThan(0);
  });

  it('runs causal walk-forward across all 8 models and learns normalized weights', () => {
    const records = makeSyntheticRecords(100);
    const report = service.analyze(records, { targetDate: '2026-02-20', targetHour: 13 });

    expect(report.evaluatedDraws).toBeGreaterThan(0);
    expect(report.modelPerformances).toHaveLength(8);
    expect(report.modelCurrentPicks).toHaveLength(8);
    expect(report.modelPerformances.some((m) => m.id === 'seven-day-warm-hot')).toBe(true);

    // 7-day filter buckets must partition all 35 numbers cleanly
    const f7 = report.sevenDayFilter;
    const all7d = [
      ...f7.excludedZeroNumbers,
      ...f7.freshOneNumbers,
      ...f7.warmNumbers.map((x) => x.number),
      ...f7.hotNumbers.map((x) => x.number),
    ];
    expect(all7d).toHaveLength(35);
    expect(new Set(all7d).size).toBe(35);
    if (f7.activePoolCount >= 15) {
      const exclSet = new Set(f7.excludedZeroNumbers);
      report.primaryPick.greens.forEach((n) => expect(exclSet.has(n)).toBe(false));
      report.shortlist12Greens.forEach((n) => expect(exclSet.has(n)).toBe(false));
    }

    const greenWeightSum = report.modelPerformances.reduce((sum, item) => sum + item.greenWeight, 0);
    const orangeWeightSum = report.modelPerformances.reduce(
      (sum, item) => sum + item.orangeWeight,
      0,
    );
    expect(greenWeightSum).toBeCloseTo(1, 2);
    expect(orangeWeightSum).toBeCloseTo(1, 2);
    report.modelPerformances.forEach((item) => {
      expect(item.greenWeight).toBeGreaterThanOrEqual(0.03);
      expect(item.orangeWeight).toBeGreaterThanOrEqual(0.03);
    });

    // Shortlist 12 unique greens + Top 3 unique oranges
    expect(report.shortlist12Greens).toHaveLength(12);
    expect(new Set(report.shortlist12Greens).size).toBe(12);
    report.shortlist12Greens.forEach((num) => {
      expect(num).toBeGreaterThanOrEqual(1);
      expect(num).toBeLessThanOrEqual(35);
    });
    expect(report.top3Oranges).toHaveLength(3);
    expect(new Set(report.top3Oranges).size).toBe(3);

    // 3 Core-Wheel tickets = 5 valid unique greens each + 3 unique oranges covering >= 10 distinct greens
    expect(report.coverageTickets).toHaveLength(3);
    const allGreens = report.coverageTickets.flatMap((t) => t.greens);
    const allOranges = report.coverageTickets.map((t) => t.orange);
    report.coverageTickets.forEach((t) => {
      expect(t.greens).toHaveLength(5);
      expect(new Set(t.greens).size).toBe(5);
    });
    expect(new Set(allGreens).size).toBeGreaterThanOrEqual(10);
    expect(new Set(allOranges).size).toBe(3);

    expect(report.playbookNotes.length).toBeGreaterThanOrEqual(4);
    expect(report.recentEvaluations.length).toBe(report.evaluatedDraws);
    expect(['strong', 'moderate', 'noisy']).toContain(report.signalQuality);
  });

  it('analyzes real history.json quickly with valid number ranges', () => {
    const raw = readFileSync(resolve(process.cwd(), 'data/history.json'), 'utf8');
    const records = JSON.parse(raw) as EventRecord[];
    const started = performance.now();
    const report = service.analyze(records);
    const elapsedMs = performance.now() - started;

    expect(report.evaluatedDraws).toBeGreaterThanOrEqual(50);
    expect(report.primaryPick.greens).toHaveLength(5);
    report.primaryPick.greens.forEach((num) => {
      expect(num).toBeGreaterThanOrEqual(1);
      expect(num).toBeLessThanOrEqual(35);
    });
    expect(report.primaryPick.orange).toBeGreaterThanOrEqual(1);
    expect(report.primaryPick.orange).toBeLessThanOrEqual(12);
    expect(elapsedMs).toBeLessThan(6_000);
  }, 15_000);
});
