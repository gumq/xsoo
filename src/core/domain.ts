export interface EventRecord {
  drawId: string;
  date: string;
  timestamp: string;
  mainNumbers: number[];
  specialNumber: number;
  validation: { source: string; validatedAt: string; schemaVersion: string };
}

export interface EventRules { mainCount: number; mainMin: number; mainMax: number; specialMin: number; specialMax: number; }
export interface Metadata { latestDraw: string | null; totalDraws: number; lastSynchronization: string | null; projectVersion: string; statisticsVersion: string; }
export interface NumberMetric { number: number; count: number; gap: number; averageGap: number; }
export interface SpecialMetric { number: number; count: number; drawsSinceLatest: number; maxGapDraws: number; daysSinceLatest: number; averageGapDraws: number; averageIntervalDays: number; overdueDays: number; recurrencePercentile: number; }
export interface SpecialAssociation { number: number; count: number; rate: number; }
export interface SpecialBacktest { evaluated: number; top3Hits: number; top3HitRate: number; baselineTop3Rate: number; }
export interface ComboBacktest { id: string; label: string; evaluated: number; orangeHitRate: number; averageGreenHits: number; anyGreenHitRate: number; jointHitRate: number; fullComboHitRate: number; }
export interface Recommendation { model: string; orange: number; greens: number[]; }
export interface GreenForecast { model: string; greens: number[]; orange: number; }
export interface GreenBacktest { evaluated: number; greenAnyHitRate: number; greenAtLeast3HitRate: number; averageGreenHits: number; orangeHitRate: number; jointHitRate: number; }
export interface GreenModelBacktest extends GreenBacktest { id: string; label: string; baselineGreenAnyHitRate: number; baselineGreenAtLeast3HitRate: number; }
export interface PredictionHistoryItem { model: string; basedOnDrawId: string; targetDrawId: string; targetTimestamp: string; greens: number[]; orange: number; greenHits: number; orangeHit: boolean; }
export interface MonthlyDominantSpecial { month: string; numbers: number[]; count: number; drawCount: number; }
export interface RecentHotPair { first: number; second: number; count: number; }
export interface RecentSpecialLink { green: number; special: number; count: number; }
export interface RecentPatternAnalysis { startDate: string; endDate: string; drawCount: number; hotMainPairs: RecentHotPair[]; hotSpecialLinks: RecentSpecialLink[]; candidates: CoverageTicket[]; }
export interface CoverageTicket { orange: number; greens: number[]; }
export interface CoverageTicketBacktest { greenAnyHitRate: number; averageGreenHits: number; orangeHitRate: number; jointHitRate: number; }
export interface CoverageBacktest { evaluated: number; greenAnyHitRate: number; greenAtLeast3HitRate: number; averageGreenHits: number; orangeAnyHitRate: number; anyTicketJointHitRate: number; ticketStats: CoverageTicketBacktest[]; tickets: CoverageTicket[]; }
export interface CoverageStrategyBacktest extends CoverageBacktest { id: string; label: string; }
export interface TopNumber { number: number; count: number; rate: number; }
export interface PairCount { pair: [number, number]; count: number; }
export interface DayOfMonthAnalysis {
  day: number; totalDraws: number;
  topMainNumbers: TopNumber[]; topSpecialNumbers: TopNumber[];
  oddRatio: number; evenRatio: number;
  consecutivePairRate: number; consecutivePairs: PairCount[];
  tabooMainNumbers: number[]; tabooSpecialNumbers: number[];
  oddGroupRate: number; evenGroupRate: number;
  under30Rate: number;
  specialOddRatio: number;
  specialEvenRatio: number;
  oddEvenDistribution: Record<string, number>;
  dominantOddEvenPattern: string;
}
export interface MonthAnalysis {
  month: number; totalDraws: number;
  dominantMainNumbers: TopNumber[]; dominantSpecialNumbers: TopNumber[];
  oddRatio: number; evenRatio: number;
  consecutivePairRate: number;
  tabooSequences: string[]; tabooNumbers: number[];
  oddGroupRate: number; evenGroupRate: number;
  under30Rate: number;
  specialOddRatio: number;
  specialEvenRatio: number;
  oddEvenDistribution: Record<string, number>;
  dominantOddEvenPattern: string;
}
export interface CalendarTicket {
  ticketIndex: number;
  greens: number[];
  orange: number;
}

export interface HourAnalysis {
  hour: 13 | 21;
  totalDraws: number;
  topMainNumbers: TopNumber[];
  tabooMainNumbers: number[];
  topSpecialNumbers: TopNumber[];
  tabooSpecialNumbers: number[];
  oddRatio: number;
  evenRatio: number;
  under30Rate: number;
  specialOddRatio: number;
  specialEvenRatio: number;
  dominantOddEvenPattern: string;
  oddEvenDistribution: Record<string, number>;
}

export interface WeekAnalysis {
  week: 1 | 2 | 3 | 4 | 5;
  weekLabel: string;
  totalDraws: number;
  topMainNumbers: TopNumber[];
  tabooMainNumbers: number[];
  topSpecialNumbers: TopNumber[];
  tabooSpecialNumbers: number[];
  oddRatio: number;
  evenRatio: number;
  under30Rate: number;
  specialOddRatio: number;
  specialEvenRatio: number;
  dominantOddEvenPattern: string;
  oddEvenDistribution: Record<string, number>;
}

export interface CombinedTicket {
  rank: number;
  greens: number[];
  orange: number;
  compositeScore: number;
  label: string;
  sources: string[];
}

export interface CalendarForecast {
  basedOnDay: number;
  basedOnMonth: number;
  basedOnHour?: 13 | 21;
  basedOnWeek?: 1 | 2 | 3 | 4 | 5;
  candidatePool18: number[];
  tickets: CalendarTicket[];
  suggestedGreens: number[];
  suggestedOrange: number;
  reasoning: string[];
  avoidNumbers: number[];
  avoidSequences: string[];
  hourAnalysis?: { h13: HourAnalysis; h21: HourAnalysis };
  weekAnalysis?: WeekAnalysis[];
  top10Tickets?: CombinedTicket[];
  excludedNumbers?: number[];
  nextDrawInfo?: {
    targetHour: 13 | 21;
    targetDrawId: string;
    basisDrawId?: string;
    basisDate?: string;
    basisDrawHour?: number;
    excludedFromBasis?: number[];
  };
  preferWarmTier?: boolean;
}
export interface CalendarAnalysis {
  dayOfMonthAnalysis: DayOfMonthAnalysis[];
  monthAnalysis: MonthAnalysis[];
  calendarForecast: CalendarForecast;
  calendarForecasts?: CalendarForecast[];
}
export type MetaModelId =
  | 'hybrid'
  | 'calendar'
  | 'matrix'
  | 'green-ensemble'
  | 'recent-pattern'
  | 'special-transition'
  | 'short-momentum'
  | 'seven-day-warm-hot';

export interface MetaModelPick {
  id: MetaModelId;
  label: string;
  greens: number[];
  orange: number;
  tickets: CoverageTicket[];
  candidatePool: number[];
}

export interface MetaModelPerformance {
  id: MetaModelId;
  label: string;
  evaluated: number;
  weight: number;
  greenWeight: number;
  orangeWeight: number;
  hourWeight: number;
  averageGreenHits: number;
  greenAnyHitRate: number;
  greenAtLeast3HitRate: number;
  orangeHitRate: number;
  coverageUnionAvgGreens: number;
  coverageOrangeAnyHitRate: number;
  coverageJointHitRate: number;
  weightedReward: number;
  baselineReward: number;
  liftOverBaseline: number;
  greenLiftOverBaseline: number;
  orangeLiftOverBaseline: number;
  hour13Evaluated: number;
  hour13AvgGreens: number;
  hour13OrangeRate: number;
  hour21Evaluated: number;
  hour21AvgGreens: number;
  hour21OrangeRate: number;
  trend: 'hot' | 'steady' | 'cooling';
}

export interface MetaRankedNumber {
  number: number;
  score: number;
  consensusCount: number;
  supportingModels: string[];
  tags: string[];
}

export interface MetaPlaybookNote {
  id: string;
  category: 'leader' | 'hour' | 'consensus' | 'repeat' | 'structure' | 'discipline';
  title: string;
  detail: string;
  evidence: string;
  tone: 'positive' | 'caution' | 'info';
}

export interface MetaEvaluationRecord {
  drawId: string;
  date: string;
  hour: 13 | 21;
  timestamp: string;
  predictedGreens: number[];
  predictedOrange: number;
  predictedTickets: CoverageTicket[];
  actualGreens: number[];
  actualOrange: number;
  matchedGreens: number[];
  missedGreens: number[];
  greenHits: number;
  orangeHit: boolean;
  coverageGreenHits: number;
  coverageOrangeHit: boolean;
  shortlist12Hits: number;
  top3OrangeHit: boolean;
  bestTicketIndex: number;
  bestTicketGreenHits: number;
  bestModelLabel: string;
  bestModelGreenHits: number;
  bestModelOrangeHit: boolean;
  modelResults: Array<{
    id: MetaModelId;
    label: string;
    greens: number[];
    orange: number;
    greenHits: number;
    orangeHit: boolean;
  }>;
}

export interface MetaCoverageTicket {
  ticketIndex: number;
  label: string;
  greens: number[];
  orange: number;
  supportingModels: string[];
  lowCount: number;
  evenCount: number;
  under30Count: number;
  repeatCount: number;
}

export interface SevenDayFilterSummary {
  startDate: string;
  endDate: string;
  drawCount: number;
  excludedZeroNumbers: number[]; // 0 hits in last 7 days (pruned)
  freshOneNumbers: number[]; // 1 hit in last 7 days (reserve)
  warmNumbers: Array<{ number: number; count: number }>; // Vùng Ấm (2–3 hits)
  hotNumbers: Array<{ number: number; count: number }>; // Nóng Cao (>=4 hits)
  priorityWatchlist: number[]; // union of warmNumbers + hotNumbers (sorted)
  activePoolCount: number; // 35 - excludedZeroNumbers.length
  stats30Day: {
    avgExcludedCount: number;
    avgPrioritySize: number;
    priorityAvgHits: number;
    priorityAtLeast3Rate: number;
    activePoolAtLeast3Rate: number;
  };
}

export interface MetaLearningReport {
  generatedAt: string;
  windowDays: number;
  startDate: string;
  endDate: string;
  evaluatedDraws: number;
  signalQuality: 'strong' | 'moderate' | 'noisy';
  signalSummary: string;
  targetSlot: {
    date: string;
    hour: 13 | 21;
    drawId: string;
    basisDrawId: string | null;
    basisGreens: number[];
    basisOrange: number | null;
  };
  primaryPick: {
    greens: number[];
    orange: number;
    consensusGreenCount: number;
    orangeConsensusCount: number;
  };
  shortlist12Greens: number[];
  top3Oranges: number[];
  coreAnchors: number[];
  sevenDayFilter: SevenDayFilterSummary;
  coverageTickets: MetaCoverageTicket[];
  rankedGreens: MetaRankedNumber[];
  rankedOranges: MetaRankedNumber[];
  modelPerformances: MetaModelPerformance[];
  modelCurrentPicks: MetaModelPick[];
  playbookNotes: MetaPlaybookNote[];
  learnedRules: {
    preferRepeatFromBasis: boolean;
    repeat30DayRate: number;
    convergence3PlusHitRate: number;
    singleModelHitRate: number;
    tabooLeakRate: number;
    balancedStructureRate: number;
  };
  metaSummary: {
    averageGreenHits: number;
    baselineGreenHits: number;
    greenAnyHitRate: number;
    greenAtLeast3HitRate: number;
    orangeHitRate: number;
    baselineOrangeHitRate: number;
    coverageUnionAvgGreens: number;
    coverageOrangeAnyHitRate: number;
    coverageJointHitRate: number;
    pool12AvgHits: number;
    pool12BaselineAvgHits: number;
    pool12AtLeast3Rate: number;
    pool12BaselineAtLeast3Rate: number;
    top3OrangeHitRate: number;
    pool12AndTop3OrangeJointRate: number;
    anyTicketAtLeast3GreenRate: number;
    anyTicket3GreenAndOrangeRate: number;
  };
  recentEvaluations: MetaEvaluationRecord[];
}

export interface PredictionSnapshotEvaluation {
  checkedAt: string;
  actualDrawId: string;
  actualTimestamp: string;
  actualGreens: number[];
  actualOrange: number;
  matchedGreens: number[];
  missedGreens: number[];
  greenHits: number;
  orangeHit: boolean;
  coverageTotalGreenHits: number;
  coverageOrangeHit: boolean;
  shortlist12Matched?: number[];
  shortlist12Hits?: number;
  top3OrangeHit?: boolean;
  ticketResults: Array<{
    ticketIndex: number;
    matchedGreens: number[];
    greenHits: number;
    orangeHit: boolean;
  }>;
  modelResults: Array<{
    id: MetaModelId;
    label: string;
    greenHits: number;
    orangeHit: boolean;
    matchedGreens: number[];
  }>;
  summaryNote: string;
  checkNotifiedAt: string | null;
}

export interface PredictionSnapshot {
  key: string;
  targetDate: string;
  targetHour: 13 | 21;
  expectedDrawId: string;
  createdAt: string;
  scheduledSlot: '08:00' | '17:00' | 'manual';
  basisDrawId: string | null;
  basisGreens: number[];
  basisOrange: number | null;
  primaryPick: { greens: number[]; orange: number };
  shortlist12Greens?: number[];
  top3Oranges?: number[];
  excluded7DayNumbers?: number[];
  priority7DayWatchlist?: number[];
  coverageTickets: CoverageTicket[];
  modelPicks: Array<{
    id: MetaModelId;
    label: string;
    greens: number[];
    orange: number;
    weight: number;
  }>;
  playbookHighlights: string[];
  signalQuality: 'strong' | 'moderate' | 'noisy';
  predictNotifiedAt: string | null;
  status: 'pending' | 'evaluated';
  evaluation: PredictionSnapshotEvaluation | null;
}

export interface Statistics { generatedAt: string; drawCount: number; frequency: NumberMetric[]; specialFrequency: SpecialMetric[]; specialByHour: Record<string, SpecialMetric[]>; specialAssociations: Record<string, SpecialAssociation[]>; mainAssociations: Record<string, SpecialAssociation[]>; monthlyDominantSpecials: MonthlyDominantSpecial[]; recentPatternAnalysis: RecentPatternAnalysis; specialTransitions: Record<string, SpecialAssociation[]>; specialTransitionsByHour: Record<string, Record<string, SpecialAssociation[]>>; specialBacktest: SpecialBacktest; comboBacktests: ComboBacktest[]; coverageBacktest: CoverageBacktest; coverageBacktests: CoverageStrategyBacktest[]; greenForecast: GreenForecast; greenForecasts: GreenForecast[]; greenBacktest: GreenBacktest; greenModelBacktests: GreenModelBacktest[]; predictionHistory: PredictionHistoryItem[]; recommendations: Recommendation[]; pairs: Array<{ key: string; count: number }>; distributions: { oddEven: Record<string, number>; highLow: Record<string, number>; sums: number[]; }; rollingMeans: number[]; calendarAnalysis: CalendarAnalysis; metaLearning?: MetaLearningReport; }
export interface Cache { generatedAt: string; statistics: Statistics; }
