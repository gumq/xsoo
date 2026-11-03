import { describe, expect, it } from 'vitest';
import type { EventRecord, EventRules } from '../core/domain';
import { TransitionMatrixService } from './transition-matrix-service';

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

describe('TransitionMatrixService', () => {
  const service = new TransitionMatrixService(dummyRules);

  it('correctly looks up followers for a pair [4, 9]', () => {
    const result = service.lookupFollowers(mockRecords, { green1: 4, green2: 9 });
    expect(result.matchesCount).toBe(2);
    // Number 22 appeared in both subsequent draws (DRAW-002 and DRAW-004)
    const follower22 = result.topFollowers.find((f) => f.number === 22);
    expect(follower22).toBeDefined();
    expect(follower22?.count).toBe(2);
    expect(follower22?.rate).toBe(1.0);
  });

  it('correctly looks up followers for green 4 + special 5', () => {
    const result = service.lookupFollowers(mockRecords, { green1: 4, special: 5 });
    expect(result.matchesCount).toBe(2);
    const follower22 = result.topFollowers.find((f) => f.number === 22);
    expect(follower22?.count).toBe(2);
  });

  it('generates a forecast from a basis record', () => {
    const forecast = service.forecast(mockRecords, mockRecords[2]); // basis is DRAW-003 [4, 9, 15, 20, 31]
    expect(forecast.candidatePool.length).toBeGreaterThan(0);
    expect(forecast.tickets.length).toBe(3);
    expect(forecast.tickets[0].greens.length).toBe(5);
    expect(forecast.reasoning.length).toBeGreaterThan(0);
    // 22 should have high score because [4, 9] was in DRAW-003
    const rank22 = forecast.rankedNumbers.find((n) => n.number === 22);
    expect(rank22).toBeDefined();
    expect(rank22?.score).toBeGreaterThan(0);
  });
});
