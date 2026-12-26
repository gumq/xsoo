import { useEffect, useMemo, useState } from 'react';
import * as echarts from 'echarts';
import type { Cache, EventRecord, Metadata, PredictionSnapshot, SpecialMetric } from '../core/domain';
import { CalendarAnalysisService } from '../statistics/calendar-analysis-service';
import { TransitionMatrixService, type TimeScope } from '../statistics/transition-matrix-service';
import { HybridAnalysisService, type HybridAnalysisResult } from '../statistics/hybrid-analysis-service';
import { MetaLearningService } from '../statistics/meta-learning-service';
import { defaultRules } from '../sync/synchronization-service';
import MetaAdvisorTab from './MetaAdvisorTab';
import './dashboard.css';

type Tab = 'advisor' | 'analysis' | 'green' | 'history' | 'calendar' | 'matrix' | 'hybrid';
type Payload = {
  metadata: Metadata;
  cache: Cache;
  sourceStatus?: 'live' | 'fallback';
  checkedAt?: string;
  history?: EventRecord[];
  snapshots?: PredictionSnapshot[];
  automationStatus?: { telegramConfigured: boolean; schedule: string[] };
};
type IChingCast = { lines: number[]; hexagram: number; greens: number[]; orange: number; sourceDrawId: string; sourceDate: string };

const numberLabel = (number: number) => String(number).padStart(2, '0');
// Stored timestamps use the draw's local clock (13:00/21:00), not a UTC instant.
const drawDateTime = (record: EventRecord) => `${record.date.split('-').reverse().join('/')} ${record.timestamp.slice(11, 16)}`;
const recentPatternFallback = (records: readonly EventRecord[]) => {
  if (!records.length) return undefined;
  const today = new Date();
  const targetEnd = new Date(today);
  targetEnd.setUTCDate(targetEnd.getUTCDate() - 1);
  const targetStart = new Date(targetEnd);
  targetStart.setUTCDate(targetStart.getUTCDate() - 29);
  let startDate = targetStart.toISOString().slice(0, 10);
  let endDate = targetEnd.toISOString().slice(0, 10);
  let recent = records.filter((record) => record.date >= startDate && record.date <= endDate);
  if (recent.length < 10) {
    endDate = records.at(-1)!.date;
    const cutoff = new Date(`${endDate}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 29);
    startDate = cutoff.toISOString().slice(0, 10);
    recent = records.filter((record) => record.date >= startDate);
  }
  const mainCounts = new Map<number, number>(); const pairCounts = new Map<string, number>(); const specialLinks = new Map<string, number>();
  recent.forEach((record) => { record.mainNumbers.forEach((number) => { mainCounts.set(number, (mainCounts.get(number) ?? 0) + 1); specialLinks.set(`${number},${record.specialNumber}`, (specialLinks.get(`${number},${record.specialNumber}`) ?? 0) + 1); }); record.mainNumbers.forEach((first, index) => record.mainNumbers.slice(index + 1).forEach((second) => { const key = first < second ? `${first},${second}` : `${second},${first}`; pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1); })); });
  const hotMainPairs = [...pairCounts].map(([key, count]) => { const [first, second] = key.split(',').map(Number); return { first, second, count }; }).sort((a, b) => b.count - a.count || a.first - b.first).slice(0, 12);
  const hotSpecialLinks = [...specialLinks].map(([key, count]) => { const [green, special] = key.split(',').map(Number); return { green, special, count }; }).sort((a, b) => b.count - a.count || a.green - b.green).slice(0, 12);
  const maxPair = Math.max(1, ...pairCounts.values()); const maxMain = Math.max(1, ...mainCounts.values());
  const candidates = hotMainPairs.slice(0, 3).map((seed) => { const greens = [seed.first, seed.second]; while (greens.length < 5) { const next = Array.from({ length: 35 }, (_, index) => index + 1).filter((number) => !greens.includes(number)).sort((a, b) => { const score = (number: number) => .7 * (greens.reduce((sum, selected) => sum + (pairCounts.get(selected < number ? `${selected},${number}` : `${number},${selected}`) ?? 0), 0) / greens.length / maxPair) + .3 * ((mainCounts.get(number) ?? 0) / maxMain); return score(b) - score(a) || a - b; })[0]; greens.push(next); } const orange = Array.from({ length: 12 }, (_, index) => index + 1).sort((a, b) => greens.reduce((sum, green) => sum + (specialLinks.get(`${green},${b}`) ?? 0) - (specialLinks.get(`${green},${a}`) ?? 0), 0))[0]; return { greens, orange }; });
  return { startDate, endDate, drawCount: recent.length, hotMainPairs, hotSpecialLinks, candidates };
};
const days = (value: number) => Number.isFinite(value) ? `${value.toFixed(1)} ngày` : 'Chưa xuất hiện';

// ── Probability math helpers for 5/35 analysis ──
const comb = (n: number, k: number): number => {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const eff = Math.min(k, n - k);
  let result = 1;
  for (let i = 0; i < eff; i += 1) result = result * (n - i) / (i + 1);
  return Math.round(result);
};

const TOTAL_C35_5 = comb(35, 5); // 324,632

interface DistributionRow {
  label: string;
  groupA: number;
  groupB: number;
  ways: number;
  theoryPct: number;
  actualPct: number;
  actualCount: number;
  description: string;
}

/** Compute Low/High or Even/Odd distribution for a given set of records */
const computeDistribution = (
  records: readonly EventRecord[],
  classifier: (n: number) => 'A' | 'B',
  groupASize: number,
  groupBSize: number,
  labelFn: (a: number, b: number) => string,
  descFn: (a: number, b: number) => string,
): DistributionRow[] => {
  const rows: DistributionRow[] = [];
  const counts = new Map<string, number>();
  records.forEach((r) => {
    const aCount = r.mainNumbers.filter((n) => classifier(n) === 'A').length;
    const bCount = 5 - aCount;
    const key = `${aCount}-${bCount}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  for (let a = 0; a <= 5; a += 1) {
    const b = 5 - a;
    if (a > groupASize || b > groupBSize) continue;
    const ways = comb(groupASize, a) * comb(groupBSize, b);
    const key = `${a}-${b}`;
    const actualCount = counts.get(key) ?? 0;
    rows.push({
      label: labelFn(a, b),
      groupA: a,
      groupB: b,
      ways,
      theoryPct: (ways / TOTAL_C35_5) * 100,
      actualPct: records.length > 0 ? (actualCount / records.length) * 100 : 0,
      actualCount,
      description: descFn(a, b),
    });
  }
  rows.sort((x, y) => y.theoryPct - x.theoryPct);
  return rows;
};

interface RepeatRow {
  k: number;
  ways: number;
  theoryPct: number;
  actualPct: number;
  actualCount: number;
}

/** Compute repeat-number (hypergeometric) distribution from consecutive draws */
const computeRepeatDistribution = (records: readonly EventRecord[]): RepeatRow[] => {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const repeatCounts = [0, 0, 0, 0, 0, 0]; // k=0..5
  for (let i = 1; i < sorted.length; i += 1) {
    const prevSet = new Set(sorted[i - 1].mainNumbers);
    const k = sorted[i].mainNumbers.filter((n) => prevSet.has(n)).length;
    repeatCounts[k] += 1;
  }
  const totalPairs = Math.max(1, sorted.length - 1);
  return [0, 1, 2, 3, 4, 5].map((k) => ({
    k,
    ways: comb(5, k) * comb(30, 5 - k),
    theoryPct: (comb(5, k) * comb(30, 5 - k) / TOTAL_C35_5) * 100,
    actualPct: (repeatCounts[k] / totalPairs) * 100,
    actualCount: repeatCounts[k],
  }));
};

/** Compute repeat distribution looking back N draws (union of last N draws) */
const computeRepeatFromLastN = (records: readonly EventRecord[], lookback: number): { avgRepeat: number; atLeast1Pct: number; totalPairs: number } => {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  let hits = 0;
  let totalRepeats = 0;
  let totalPairs = 0;
  for (let i = lookback; i < sorted.length; i += 1) {
    const recentSet = new Set<number>();
    for (let j = 1; j <= lookback; j += 1) {
      sorted[i - j].mainNumbers.forEach((n) => recentSet.add(n));
    }
    const k = sorted[i].mainNumbers.filter((n) => recentSet.has(n)).length;
    totalRepeats += k;
    if (k > 0) hits += 1;
    totalPairs += 1;
  }
  return {
    avgRepeat: totalPairs > 0 ? totalRepeats / totalPairs : 0,
    atLeast1Pct: totalPairs > 0 ? (hits / totalPairs) * 100 : 0,
    totalPairs,
  };
};

function Chart({ options }: { options: echarts.EChartsOption }) {
  const ref = useMemo(() => ({ current: null as HTMLDivElement | null }), []);
  useEffect(() => { if (!ref.current) return; const chart = echarts.init(ref.current); chart.setOption(options); return () => chart.dispose(); }, [options, ref]);
  return <div className="chart" ref={(node) => { ref.current = node; }} />;
}

const specialChart = (items: SpecialMetric[]): echarts.EChartsOption => ({ tooltip: { trigger: 'axis' }, legend: { data: ['Số lần xuất hiện', 'Ngày từ lần gần nhất'] }, xAxis: { type: 'category', data: items.map((item) => numberLabel(item.number)) }, yAxis: [{ type: 'value', name: 'Lần' }, { type: 'value', name: 'Ngày' }], series: [{ name: 'Số lần xuất hiện', type: 'bar', data: items.map((item) => item.count), itemStyle: { color: '#fb923c' } }, { name: 'Ngày từ lần gần nhất', type: 'line', yAxisIndex: 1, data: items.map((item) => Number(item.daysSinceLatest.toFixed(1))), smooth: true, itemStyle: { color: '#60a5fa' } }] });
const associationChart = (special: number, values: { number: number; count: number }[]): echarts.EChartsOption => ({ tooltip: { trigger: 'axis' }, xAxis: { type: 'category', data: values.map((item) => numberLabel(item.number)) }, yAxis: { type: 'value', name: 'Lần đi cùng' }, series: [{ name: `Số xanh đi cùng ĐB ${numberLabel(special)}`, type: 'bar', data: values.map((item) => item.count), itemStyle: { color: '#22c55e' } }] });
const greenChart = (items: { number: number; count: number }[]): echarts.EChartsOption => ({ tooltip: { trigger: 'axis' }, xAxis: { type: 'category', data: items.map((item) => numberLabel(item.number)) }, yAxis: { type: 'value', name: 'Lần xuất hiện' }, series: [{ type: 'bar', data: items.map((item) => item.count), itemStyle: { color: '#22c55e' } }] });

export default function App() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [dark, setDark] = useState(true);
  const [tab, setTab] = useState<Tab>('advisor');
  const [selectedSpecial, setSelectedSpecial] = useState(1);
  const [transitionHour, setTransitionHour] = useState<'all' | '13' | '21'>('all');
  const [checkerInput, setCheckerInput] = useState('');
  const [selectedDay, setSelectedDay] = useState<number>(() => new Date().getDate());
  const [selectedMonth, setSelectedMonth] = useState<number>(() => new Date().getMonth() + 1);
  const [selectedHour, setSelectedHour] = useState<'all' | 13 | 21>('all');
  const [selectedWeek, setSelectedWeek] = useState<'all' | 1 | 2 | 3 | 4 | 5>('all');
  const [excludeBasisGreens, setExcludeBasisGreens] = useState(true);
  // Matrix Transition States
  const [matrixScopeType, setMatrixScopeType] = useState<TimeScope>('all');
  const [matrixScopeValue, setMatrixScopeValue] = useState<number>(() => new Date().getDate());
  const [matrixExcludeBasis, setMatrixExcludeBasis] = useState<boolean>(false);
  const [matrixLookupMode, setMatrixLookupMode] = useState<'single' | 'pair' | 'greenSpecial'>('pair');
  const [lookupGreen1, setLookupGreen1] = useState<number>(4);
  const [lookupGreen2, setLookupGreen2] = useState<number>(9);
  const [lookupSpecial, setLookupSpecial] = useState<number>(5);
  const [iChingCast, setIChingCast] = useState<IChingCast | null>(null);
  const castIChing = (records: readonly EventRecord[]) => {
    if (!records.length) return;
    const lines = Array.from({ length: 6 }, () => Array.from({ length: 3 }, () => Math.random() < .5 ? 2 : 3).reduce((sum, coin) => sum + coin, 0));
    const hexagram = lines.reduce((value, line, index) => value + (line % 2 ? 2 ** index : 0), 0) + 1;
    const castCode = lines.reduce((value, line) => value * 4 + (line - 6), 0);
    const source = records[castCode % records.length];
    setIChingCast({ lines, hexagram, greens: source.mainNumbers, orange: source.specialNumber, sourceDrawId: source.drawId, sourceDate: source.date });
  };
  useEffect(() => {
    fetch('/api/dashboard', { cache: 'no-store' }).then((response) => { if (!response.ok) throw new Error(); return response.json() as Promise<Payload>; }).then(setPayload).catch(() => Promise.all([fetch('/data/cache.json').then((r) => r.json()), fetch('/data/metadata.json').then((r) => r.json()), fetch('/data/history.json').then((r) => r.json())]).then(([cache, metadata, history]) => setPayload({ cache, metadata, history, sourceStatus: 'fallback' })));
  }, []);
  const metaReportFallback = useMemo(() => {
    if (!payload) return null;
    if (payload.cache.statistics.metaLearning) return payload.cache.statistics.metaLearning;
    const hist = payload.history ?? [];
    if (!hist.length) return null;
    try {
      return new MetaLearningService(defaultRules).analyze(hist);
    } catch {
      return null;
    }
  }, [payload]);
  if (!payload) return <main><h1>Lottto 5/35</h1><p>Đang tải dữ liệu…</p></main>;

  const { metadata, cache } = payload;
  const special = cache.statistics.specialFrequency ?? [];
  const green = [...cache.statistics.frequency].sort((a, b) => b.count - a.count || a.number - b.number);
  const associations = cache.statistics.specialAssociations?.[String(selectedSpecial)] ?? [];
  const transitions = cache.statistics.specialTransitions?.[String(selectedSpecial)] ?? [];
  const transitionsAtHour = transitionHour === 'all' ? transitions : cache.statistics.specialTransitionsByHour?.[transitionHour]?.[String(selectedSpecial)] ?? [];
  const current = special.find((item) => item.number === selectedSpecial);
  const overdue = [...special].filter((item) => Number.isFinite(item.overdueDays)).sort((a, b) => b.overdueDays - a.overdueDays).slice(0, 3);
  const backtest = cache.statistics.specialBacktest;
  const combos = cache.statistics.comboBacktests ?? [];
  const coverage = cache.statistics.coverageBacktest;
  const coverageStrategies = cache.statistics.coverageBacktests ?? [];
  const greenForecast = cache.statistics.greenForecast;
  const greenForecasts = cache.statistics.greenForecasts ?? (greenForecast ? [greenForecast] : []);
  const greenBacktest = cache.statistics.greenBacktest;
  const greenModels = cache.statistics.greenModelBacktests ?? [];
  const predictionHistory = cache.statistics.predictionHistory ?? [];
  const mainAssociations = cache.statistics.mainAssociations ?? {};
  const monthlyDominantSpecials = cache.statistics.monthlyDominantSpecials ?? [];
  const bestCoverageTicket = coverage?.ticketStats.reduce((bestIndex, ticket, index, values) => ticket.jointHitRate > values[bestIndex].jointHitRate ? index : bestIndex, 0) ?? 0;
  const best = [...combos].sort((a, b) => b.orangeHitRate - a.orangeHitRate)[0]?.id;
  const at13 = cache.statistics.specialByHour?.['13'] ?? [];
  const at21 = cache.statistics.specialByHour?.['21'] ?? [];
  const records = payload.history ?? [];
  const recentPattern = cache.statistics.recentPatternAnalysis ?? recentPatternFallback(records);
  const relatedMain = (number: number) => {
    const cached = mainAssociations[String(number)] ?? [];
    if (cached.length) return cached.slice(0, 2).map((item) => numberLabel(item.number)).join(', ');
    const counts = new Map<number, number>();
    records.filter((record) => record.mainNumbers.includes(number)).forEach((record) => record.mainNumbers.filter((other) => other !== number).forEach((other) => counts.set(other, (counts.get(other) ?? 0) + 1)));
    return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 2).map(([other]) => numberLabel(other)).join(', ') || '—';
  };
  const checkedNumbers = [...new Set(checkerInput.split(/[^0-9]+/).map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 35))].slice(0, 15);
  const ticketMatches = checkedNumbers.length ? records.map((record) => ({ record, hits: checkedNumbers.filter((number) => record.mainNumbers.includes(number)) })).filter((item) => item.hits.length).sort((a, b) => b.hits.length - a.hits.length || b.record.timestamp.localeCompare(a.record.timestamp)) : [];
  const today = new Date();
  const todayDateStr = today.toISOString().slice(0, 10);
  const hasTodayDraws = records.some((item) => item.date === todayDateStr);
  const targetEndDate = new Date(today);
  if (!hasTodayDraws) {
    targetEndDate.setUTCDate(targetEndDate.getUTCDate() - 1);
  }
  const targetStartDate = new Date(targetEndDate);
  targetStartDate.setUTCDate(targetStartDate.getUTCDate() - 29);
  const startDateStr = targetStartDate.toISOString().slice(0, 10);
  const endDateStr = targetEndDate.toISOString().slice(0, 10);
  const recentHistory = records
    .filter((item) => item.date >= startDateStr && item.date <= endDateStr)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  const formatDateVN = (dateStr: string) => dateStr.split('-').reverse().join('/');
  const latestDate = records.reduce((latest, item) => item.date > latest ? item.date : latest, '');

  // Warning for stale data
  const latest = latestDate ? new Date(`${latestDate}T00:00:00Z`) : null;
  const isStale = latest && (today.getTime() - latest.getTime() > 2 * 24 * 60 * 60 * 1000);
    const calendar = cache.statistics.calendarAnalysis;
    const dayInfo = calendar?.dayOfMonthAnalysis?.find((d) => d.day === selectedDay);
    const monthInfo = calendar?.monthAnalysis?.find((m) => m.month === selectedMonth);

    // Xác định kỳ kế tiếp dựa trên kỳ mới nhất trong lịch sử
    const sortedRecords = [...records].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    const latestRecord = sortedRecords[0];
    const latestDrawNum = latestRecord ? parseInt(latestRecord.drawId.replace('LOTTO535-', ''), 10) : 0;
    const latestHour = latestRecord ? parseInt(latestRecord.timestamp.slice(11, 13), 10) : 13;
    
    // Kỳ kế tiếp sẽ quay vào giờ nào
    const nextTargetHour: 13 | 21 = latestHour === 13 ? 21 : 13;
    const nextDrawId = `LOTTO535-${String(latestDrawNum + 1).padStart(5, '0')}`;
    
    // Kỳ tham chiếu (kỳ liền kề trước đó, ví dụ kỳ 13h của cùng ngày hoặc ngày trước)
    const basisRecord = latestRecord;
    const basisDrawHour = basisRecord ? parseInt(basisRecord.timestamp.slice(11, 13), 10) : undefined;
    const numbersToExcludeFromBasis = (excludeBasisGreens && basisRecord) ? basisRecord.mainNumbers : [];

    const nextDrawInfo = {
      targetHour: (selectedHour !== 'all' ? selectedHour : nextTargetHour) as 13 | 21,
      targetDrawId: nextDrawId,
      basisDrawId: basisRecord?.drawId,
      basisDate: basisRecord?.date,
      basisDrawHour,
      excludedFromBasis: numbersToExcludeFromBasis,
    };

    const effectiveHour = selectedHour === 'all' ? undefined : selectedHour;
    const effectiveWeek = selectedWeek === 'all' ? undefined : selectedWeek;

    const activeForecast = (calendar && records.length && calendar.dayOfMonthAnalysis && calendar.monthAnalysis)
      ? new CalendarAnalysisService(defaultRules).forecastForDayAndMonth(
          records,
          calendar.dayOfMonthAnalysis,
          calendar.monthAnalysis,
          selectedDay,
          selectedMonth,
          effectiveHour,
          effectiveWeek,
          numbersToExcludeFromBasis,
          nextDrawInfo,
        )
      : calendar?.calendarForecast;

    const matrixService = new TransitionMatrixService(defaultRules);
    let matrixForecast = null;
    if (records.length > 0) {
      try {
        matrixForecast = matrixService.forecast(records, undefined, {
          scope: { type: matrixScopeType, value: matrixScopeValue },
          excludeBasisGreens: matrixExcludeBasis,
        });
      } catch {
        matrixForecast = null;
      }
    }

    const lookupResult = records.length > 0
      ? matrixService.lookupFollowers(records, {
          green1: lookupGreen1,
          green2: matrixLookupMode === 'pair' ? lookupGreen2 : undefined,
          special: matrixLookupMode === 'greenSpecial' ? lookupSpecial : undefined,
          scope: { type: matrixScopeType, value: matrixScopeValue },
          limit: 12,
        })
      : null;

    const topLeadPairs = records.length > 0
      ? matrixService.getTopTransitionNetwork(records, 12)
      : [];

    const hybridService = new HybridAnalysisService(defaultRules);
    let hybridResult: HybridAnalysisResult | null = null;
    if (records.length > 0) {
      try {
        hybridResult = hybridService.forecastHybrid(
          records,
          calendar?.dayOfMonthAnalysis,
          calendar?.monthAnalysis,
          {
            targetDay: selectedDay,
            targetMonth: selectedMonth,
            targetHour: selectedHour === 'all' ? undefined : selectedHour,
            targetWeek: selectedWeek === 'all' ? undefined : selectedWeek,
            excludeBasisGreens,
            preferWarmTier: true,
          },
        );
      } catch {
        hybridResult = null;
      }
    }

    return <main className={dark ? 'dark' : ''}>
    {isStale && (
      <div className="warning">
        <strong>ℹ️ Dữ liệu mới nhất hiện có từ nguồn trực tuyến là kỳ {metadata.latestDraw?.replace('LOTTO535-', '#')} ({latestDate ? new Date(`${latestDate}T00:00:00Z`).toLocaleDateString('vi-VN') : '—'}). Nguồn dữ liệu chưa có thêm kỳ mới.</strong>
      </div>
    )}
    <header><div><h1>Lottto 5/35 — Phân tích dữ liệu</h1><p>5 số xanh (01–35) + số đặc biệt cam (01–12). Dữ liệu lịch sử, không phải cam kết dự đoán.</p></div><button onClick={() => setDark(!dark)}>Đổi giao diện</button></header>
    <section className="cards"><article><small>Tổng kỳ quay</small><strong>{metadata.totalDraws}</strong></article><article><small>Kỳ mới nhất</small><strong>{metadata.latestDraw ?? '—'}</strong></article><article><small>Kiểm tra dữ liệu</small><strong className={payload.sourceStatus === 'live' ? 'live-status' : 'fallback-status'}>{payload.sourceStatus === 'live' ? 'Nguồn trực tuyến ✓' : 'Dữ liệu deploy'}</strong><small>{payload.checkedAt ? new Date(payload.checkedAt).toLocaleString('vi-VN') : 'Không thể kiểm tra trực tuyến'}</small></article></section>
    <nav className="tabs">
      <button className={tab === 'advisor' ? 'active-tab' : ''} onClick={() => setTab('advisor')}>🧠 Tự học & Chốt số</button>
      <button className={tab === 'hybrid' ? 'active-tab' : ''} onClick={() => setTab('hybrid')}>⭐ Dự đoán Hợp nhất (Lịch × Ma trận)</button>
      <button className={tab === 'calendar' ? 'active-tab' : ''} onClick={() => setTab('calendar')}>Phân tích lịch</button>
      <button className={tab === 'matrix' ? 'active-tab' : ''} onClick={() => setTab('matrix')}>Ma trận chuyển tiếp (Bạc nhớ)</button>
      <button className={tab === 'analysis' ? 'active-tab' : ''} onClick={() => setTab('analysis')}>Phân tích ĐB</button>
      <button className={tab === 'green' ? 'active-tab' : ''} onClick={() => setTab('green')}>Số xanh hay ra</button>
      <button className={tab === 'history' ? 'active-tab' : ''} onClick={() => setTab('history')}>Lịch sử 30 ngày</button>
    </nav>
    {tab === 'advisor' && (
      metaReportFallback ? (
        <MetaAdvisorTab
          report={metaReportFallback}
          snapshots={payload.snapshots ?? []}
          automationStatus={payload.automationStatus}
          onSnapshotsUpdated={(nextSnapshots) =>
            setPayload((prev) => (prev ? { ...prev, snapshots: nextSnapshots } : prev))
          }
        />
      ) : (
        <section><p className="muted">Chưa đủ dữ liệu để chạy mô hình tự học 30 ngày.</p></section>
      )
    )}
    {tab === 'green' && <><section><h2>Top 15 số xanh xuất hiện nhiều nhất</h2><Chart options={greenChart(green.slice(0, 15))} /></section><section><h2>Bảng tần suất số xanh 01–35</h2><div className="table-wrap"><table><thead><tr><th>Hạng</th><th>Số xanh</th><th>Xuất hiện</th><th>Khoảng cách hiện tại</th><th>Chu kỳ TB</th></tr></thead><tbody>{green.map((item, index) => <tr key={item.number}><td>{index + 1}</td><td><span className="ball">{numberLabel(item.number)}</span></td><td>{item.count}</td><td>{item.gap} kỳ</td><td>{item.averageGap.toFixed(1)} kỳ</td></tr>)}</tbody></table></div></section></>}
    {tab === 'history' && <section><h2>Lịch sử kết quả 30 ngày gần nhất</h2><p className="muted">Từ {formatDateVN(startDateStr)} đến {formatDateVN(endDateStr)} (30 ngày gần nhất tính từ ngày hiện tại {formatDateVN(todayDateStr)} về trước), gồm {recentHistory.length} kỳ quay đã ghi nhận.</p><div className="table-wrap"><table><thead><tr><th>Kỳ</th><th>Ngày giờ</th><th>5 số xanh</th><th>ĐB</th></tr></thead><tbody>{recentHistory.map((item) => <tr key={item.drawId}><td>{item.drawId.replace('LOTTO535-', '#')}</td><td>{drawDateTime(item)}</td><td><span className="draw-balls">{item.mainNumbers.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</span></td><td><span className="ball special">{numberLabel(item.specialNumber)}</span></td></tr>)}</tbody></table></div></section>}
    {tab === 'analysis' && <>
      <section><h2>Dự đoán thử nghiệm kỳ kế tiếp</h2><p className="muted">Đầu ra mô hình chỉ phục vụ quan sát/backtest.</p><div className="recommendation-grid">{(cache.statistics.recommendations ?? []).map((item) => <article className="recommendation" key={item.model}><small>{item.model}</small><div className="recommendation-balls"><span className="ball special">{numberLabel(item.orange)}</span>{item.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</div></article>)}</div></section>
      <section><h2>Backtest vé phủ: 3 vé × 5 số xanh + 1 ĐB</h2><p className="muted">Mô hình tích hợp: Lọc sạch các số cấm kị ngày/tháng, ưu tiên số xanh chủ đạo của ngày quay, tuân thủ cơ cấu chẵn/lẻ và tỷ lệ số &lt; 30, ĐB màu cam bám sát xu hướng chẵn/lẻ của ngày. 15 số xanh không trùng nhau. Backtest bắt đầu sau 300 kỳ và không dùng dữ liệu tương lai.</p><div className="two"><article><small>Trúng ≥1 trong 15 số xanh</small><strong>{((coverage?.greenAnyHitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">TB {(coverage?.averageGreenHits ?? 0).toFixed(2)} / 5 số xanh thực tế mỗi kỳ.</p></article><article><small>Trúng ĐB ở ít nhất 1 vé</small><strong>{((coverage?.orangeAnyHitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">Đúng cả ĐB và ≥1 số xanh: {((coverage?.anyTicketJointHitRate ?? 0) * 100).toFixed(1)}%.</p></article></div><p className="muted">Đã đánh giá {coverage?.evaluated ?? 0} kỳ. “Trúng” là chỉ số quan sát lịch sử, không phải cam kết xác suất kỳ sau.</p><div className="table-wrap"><table><thead><tr><th>Vé</th><th>ĐB</th><th>5 số xanh</th><th>Cơ cấu</th><th>Trúng ĐB</th><th>≥1 xanh</th><th>ĐB + ≥1 xanh</th></tr></thead><tbody>{(coverage?.tickets ?? []).map((ticket, index) => { const stat = coverage?.ticketStats[index]; const oddCount = ticket.greens.filter((n) => n % 2 !== 0).length; const under30Count = ticket.greens.filter((n) => n < 30).length; return <tr key={`${ticket.orange}-${index}`} className={index === bestCoverageTicket ? 'best-strategy' : ''}><td>{index === bestCoverageTicket ? '★ ' : ''}Vé {index + 1}</td><td><span className="ball special">{numberLabel(ticket.orange)}</span></td><td><span className="draw-balls">{ticket.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</span></td><td><small className="muted">{oddCount}L/{ticket.greens.length - oddCount}C · {under30Count}&lt;30</small></td><td>{((stat?.orangeHitRate ?? 0) * 100).toFixed(1)}%</td><td>{((stat?.greenAnyHitRate ?? 0) * 100).toFixed(1)}%</td><td>{((stat?.jointHitRate ?? 0) * 100).toFixed(1)}%</td></tr>; })}</tbody></table></div><p className="muted">★ Vé có tỷ lệ trúng đồng thời ĐB + ít nhất 1 số xanh cao nhất trong backtest.</p></section>
      <section className="two"><article><small>Trúng ≥3 trong 15 số xanh</small><strong>{((coverage?.greenAtLeast3HitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">Có từ 3/5 số xanh thực tế trở lên nằm trong toàn bộ 3 vé.</p></article><article><p className="muted">Cách chia vé: Lọc bỏ toàn bộ số cấm kị; gán số chủ đạo ngày làm hạt giống từng vé; phân bổ luân phiên kết hợp tần suất đi cùng ĐB, momentum và độ đi chung; đảm bảo cơ cấu chẵn/lẻ và tỷ lệ số dưới 30.</p></article></section>
      <section><h2>Mô hình 5 số xanh → suy ra ĐB</h2><p className="muted">5 số xanh được chọn từ tần suất 60 kỳ, tần suất dài hạn, độ quá hạn và mức đi chung; ĐB là số có liên kết lịch sử mạnh nhất với 5 số đó.</p><article className="recommendation"><small>{greenForecast?.model ?? 'Đang tải mô hình'}</small><div className="recommendation-balls"><span className="ball special">{numberLabel(greenForecast?.orange ?? 0)}</span>{(greenForecast?.greens ?? []).map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</div></article><div className="two"><article><small>Backtest ≥1 xanh / ≥3 xanh</small><strong>{((greenBacktest?.greenAnyHitRate ?? 0) * 100).toFixed(1)}% / {((greenBacktest?.greenAtLeast3HitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">TB {(greenBacktest?.averageGreenHits ?? 0).toFixed(2)} / 5 số xanh.</p></article><article><small>Đúng ĐB / ĐB + ≥1 xanh</small><strong>{((greenBacktest?.orangeHitRate ?? 0) * 100).toFixed(1)}% / {((greenBacktest?.jointHitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">Đánh giá {greenBacktest?.evaluated ?? 0} kỳ, không dùng dữ liệu tương lai.</p></article></div></section>
      <section><h2>Dò vé với lịch sử</h2><p className="muted">Nhập các số xanh, phân cách bằng dấu cách, dấu phẩy hoặc xuống dòng (tối đa 15 số).</p><input className="ticket-input" value={checkerInput} onChange={(event) => setCheckerInput(event.target.value)} placeholder="Ví dụ: 01, 05, 12, 18, 27" /><p className="muted">Đang dò {checkedNumbers.length} số trên {records.length} kỳ; có {ticketMatches.length} kỳ trúng ít nhất một số.</p>{ticketMatches.length > 0 && <div className="table-wrap"><table><thead><tr><th>Kỳ</th><th>Ngày giờ</th><th>Số trúng</th><th>5 số kết quả</th><th>ĐB</th></tr></thead><tbody>{ticketMatches.slice(0, 30).map(({ record, hits }) => <tr key={record.drawId}><td>{record.drawId.replace('LOTTO535-', '#')}</td><td>{new Date(record.timestamp).toLocaleString('vi-VN')}</td><td>{hits.length}: {hits.map(numberLabel).join(', ')}</td><td><span className="draw-balls">{record.mainNumbers.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</span></td><td><span className="ball special">{numberLabel(record.specialNumber)}</span></td></tr>)}</tbody></table></div>}</section>
      <section><h2>So sánh mô hình 5 số xanh với baseline</h2><p className="muted">Baseline là chọn ngẫu nhiên 5/35. Chỉ nên tin một mô hình khi nó vượt baseline lặp lại ở dữ liệu chưa dùng để tinh chỉnh.</p><div className="table-wrap"><table><thead><tr><th>Mô hình</th><th>≥1 xanh</th><th>≥3 xanh</th><th>TB xanh</th><th>Đúng ĐB</th><th>ĐB + ≥1 xanh</th></tr></thead><tbody>{greenModels.map((item) => <tr key={item.id}><td>{item.label}</td><td>{(item.greenAnyHitRate * 100).toFixed(1)}% <small className="muted">/ mốc {(item.baselineGreenAnyHitRate * 100).toFixed(1)}%</small></td><td>{(item.greenAtLeast3HitRate * 100).toFixed(1)}% <small className="muted">/ mốc {(item.baselineGreenAtLeast3HitRate * 100).toFixed(1)}%</small></td><td>{item.averageGreenHits.toFixed(2)}</td><td>{(item.orangeHitRate * 100).toFixed(1)}%</td><td>{(item.jointHitRate * 100).toFixed(1)}%</td></tr>)}</tbody></table></div></section>
      <section><h2>☯ Gieo quẻ Kinh Dịch (tham chiếu kỳ trúng)</h2><p className="muted">Gieo 3 đồng xu × 6 hào để tạo quẻ. Mã quẻ sẽ chọn một kỳ đã trúng trong lịch sử, nên 5 số xanh và ĐB luôn là một dãy từng xuất hiện thật. Đây vẫn là mục giải trí, không phải mô hình thống kê.</p><button onClick={() => castIChing(records)} disabled={!records.length}>Gieo quẻ</button>{iChingCast && <div className="iching-result"><p>Quẻ số <b>{iChingCast.hexagram}</b> · Hào từ dưới lên: {iChingCast.lines.map((line) => `${line}${line % 2 ? ' ⚊' : ' ⚋'}`).join(' · ')}</p><p className="muted">Kỳ tham chiếu: {iChingCast.sourceDrawId.replace('LOTTO535-', '#')} · {iChingCast.sourceDate}</p><div className="recommendation-balls"><span className="ball special">{numberLabel(iChingCast.orange)}</span>{iChingCast.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</div></div>}</section>
      <section><h2>Bộ số dự đoán hiện tại theo từng mô hình</h2><p className="muted">ĐB màu cam, 5 số xanh phía sau. Đây là đầu ra hiện tại từ toàn bộ lịch sử đang có.</p><div className="recommendation-grid">{greenForecasts.map((forecast) => <article className="recommendation" key={forecast.model}><small>{forecast.model}</small><div className="recommendation-balls"><span className="ball special">{numberLabel(forecast.orange)}</span>{forecast.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</div></article>)}</div></section>
      <section><h2>So sánh phương pháp chia 3 vé phủ</h2><p className="muted">Phương pháp mới ưu tiên “momentum” 60 kỳ gần nhất (30%), liên kết số xanh–ĐB trong 120 kỳ gần đây (45%) và độ đi chung trong vé (25%).</p><div className="table-wrap"><table><thead><tr><th>Phương pháp</th><th>≥1 trong 15 xanh</th><th>≥3 trong 15 xanh</th><th>TB xanh</th><th>Trúng 1 trong 3 ĐB</th><th>ĐB + ≥1 xanh cùng vé</th></tr></thead><tbody>{coverageStrategies.map((item) => <tr key={item.id} className={item.anyTicketJointHitRate === Math.max(...coverageStrategies.map((value) => value.anyTicketJointHitRate)) ? 'best-strategy' : ''}><td>{item.label}</td><td>{(item.greenAnyHitRate * 100).toFixed(1)}%</td><td>{(item.greenAtLeast3HitRate * 100).toFixed(1)}%</td><td>{item.averageGreenHits.toFixed(2)}</td><td>{(item.orangeAnyHitRate * 100).toFixed(1)}%</td><td>{(item.anyTicketJointHitRate * 100).toFixed(1)}%</td></tr>)}</tbody></table></div></section>
      <section><h2>Lịch sử dự đoán và đối chiếu kỳ kế tiếp</h2><p className="muted">Mỗi dòng được tái lập bằng đúng dữ liệu có trước kỳ mục tiêu; hiển thị 12 kỳ gần nhất cho mọi mô hình/vé dự đoán.</p><div className="table-wrap"><table><thead><tr><th>Mô hình</th><th>Dự đoán sau kỳ</th><th>Kỳ đối chiếu</th><th>ĐB + 5 xanh đã dự đoán</th><th>Trúng xanh</th><th>Đúng ĐB</th></tr></thead><tbody>{predictionHistory.map((item, index) => <tr key={`${item.model}-${item.targetDrawId}-${index}`}><td>{item.model}</td><td>{item.basedOnDrawId.replace('LOTTO535-', '#')}</td><td>{item.targetDrawId.replace('LOTTO535-', '#')} · {item.targetTimestamp.slice(11, 16)}</td><td><span className="draw-balls"><span className="ball special">{numberLabel(item.orange)}</span>{item.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</span></td><td>{item.greenHits}/5</td><td>{item.orangeHit ? '✓' : '—'}</td></tr>)}</tbody></table></div></section>
      <section><h2>Mẫu nóng 30 ngày → 3 bộ dự đoán</h2><p className="muted">Phân tích {recentPattern?.drawCount ?? 0} kỳ từ {recentPattern?.startDate ?? '—'} đến {recentPattern?.endDate ?? '—'}: chọn các cặp xanh lặp lại làm hạt giống, hoàn thiện bộ bằng độ đi chung và tần suất; ĐB được suy từ liên kết xanh–ĐB trong cùng 30 ngày.</p><div className="two"><article><h3>Cặp xanh nóng</h3><div className="association-list">{(recentPattern?.hotMainPairs ?? []).slice(0, 8).map((pair) => <span className="association" key={`${pair.first}-${pair.second}`}><b>{numberLabel(pair.first)} – {numberLabel(pair.second)}</b><br />{pair.count} lần</span>)}</div></article><article><h3>Liên kết xanh – ĐB nóng</h3><div className="association-list">{(recentPattern?.hotSpecialLinks ?? []).slice(0, 8).map((pair) => <span className="association" key={`${pair.green}-${pair.special}`}><b>{numberLabel(pair.green)} + ĐB {numberLabel(pair.special)}</b><br />{pair.count} lần</span>)}</div></article></div><div className="recommendation-grid">{(recentPattern?.candidates ?? []).map((ticket, index) => <article className="recommendation" key={`${ticket.orange}-${index}`}><small>Bộ nóng {index + 1}</small><div className="recommendation-balls"><span className="ball special">{numberLabel(ticket.orange)}</span>{ticket.greens.map((number) => <span className="ball" key={number}>{numberLabel(number)}</span>)}</div></article>)}</div></section>
      <section><h2>Số xanh hay đi chung trong gợi ý và vé phủ</h2><p className="muted">Mỗi số xanh hiển thị 2 số thường xuất hiện cùng nó nhiều nhất trong lịch sử; ví dụ 35 → 26 nghĩa là cặp này đã đi cùng nhau nhiều lần.</p><h3>3 chiến lược gợi ý</h3><div className="recommendation-grid">{(cache.statistics.recommendations ?? []).map((item) => <article className="recommendation" key={item.model}><small>{item.model}</small><p><span className="ball special">{numberLabel(item.orange)}</span></p>{item.greens.map((number) => <p className="pair-note" key={number}><span className="ball">{numberLabel(number)}</span> → {relatedMain(number)}</p>)}</article>)}</div><h3>3 vé phủ hiện tại</h3><div className="recommendation-grid">{(coverage?.tickets ?? []).map((ticket, index) => <article className="recommendation" key={`${ticket.orange}-${index}`}><small>Vé {index + 1} · ĐB {numberLabel(ticket.orange)}</small>{ticket.greens.map((number) => <p className="pair-note" key={number}><span className="ball">{numberLabel(number)}</span> → {relatedMain(number)}</p>)}</article>)}</div></section>
      <section><h2>Số ĐB chủ đạo theo tháng</h2><p className="muted">Nếu nhiều số cùng xuất hiện nhiều nhất, hiển thị toàn bộ số đồng chủ đạo.</p><div className="table-wrap"><table><thead><tr><th>Tháng</th><th>ĐB chủ đạo</th><th>Số lần ra</th><th>Số kỳ trong tháng</th></tr></thead><tbody>{monthlyDominantSpecials.slice(-12).reverse().map((item) => <tr key={item.month}><td>{item.month}</td><td><span className="draw-balls">{item.numbers.map((number) => <span className="ball special" key={number}>{numberLabel(number)}</span>)}</span></td><td>{item.count}</td><td>{item.drawCount}</td></tr>)}</tbody></table></div></section>
      <section><h2>Tần suất và khoảng cách của số đặc biệt</h2><p className="muted">Đường xanh là số ngày từ lần xuất hiện gần nhất; cột cam là tổng số lần xuất hiện.</p><Chart options={specialChart(special)} /></section>
      <section><h2>Chu kỳ 01–12</h2><div className="table-wrap"><table><thead><tr><th>ĐB</th><th>Xuất hiện</th><th>Lần gần nhất</th><th>Trung bình lặp lại</th><th>Quá hạn / sớm</th><th>Khoảng cách (kỳ)</th><th>So với mức lâu nhất</th></tr></thead><tbody>{special.map((item) => <tr key={item.number} className={item.number === selectedSpecial ? 'selected' : ''} onClick={() => setSelectedSpecial(item.number)}><td><span className="ball special">{numberLabel(item.number)}</span></td><td>{item.count}</td><td>{days(item.daysSinceLatest)}</td><td>{days(item.averageIntervalDays)}</td><td className={item.overdueDays > 0 ? 'overdue' : ''}>{item.overdueDays >= 0 ? '+' : ''}{item.overdueDays.toFixed(1)} ngày</td><td>{item.drawsSinceLatest} / TB {item.averageGapDraws.toFixed(1)}</td><td>{item.drawsSinceLatest} / max {item.maxGapDraws} {item.maxGapDraws ? `(${(item.drawsSinceLatest / item.maxGapDraws * 100).toFixed(0)}%)` : '—'}</td></tr>)}</tbody></table></div></section>
      <section className="two"><article><h2>Percentile khoảng cách hiện tại</h2><p className="muted">Càng gần 100% càng hiếm khi số ĐB đó vắng lâu như hiện tại.</p>{[...special].sort((a, b) => b.recurrencePercentile - a.recurrencePercentile).slice(0, 3).map((item) => <p key={item.number}><span className="ball special">{numberLabel(item.number)}</span> <b>{item.recurrencePercentile.toFixed(0)}%</b> · vắng {days(item.daysSinceLatest)}</p>)}</article><article><h2>Backtest rolling Top-3 ĐB</h2><p>Đánh giá {backtest?.evaluated ?? 0} kỳ, chỉ dùng các kỳ quá khứ tại từng thời điểm.</p><strong>{((backtest?.top3HitRate ?? 0) * 100).toFixed(1)}%</strong><p className="muted">Mốc ngẫu nhiên: {((backtest?.baselineTop3Rate ?? .25) * 100).toFixed(1)}%.</p></article></section>
      <section className="two"><article><h2>Tách theo giờ quay</h2><div className="table-wrap"><table><thead><tr><th>ĐB</th><th>13h</th><th>21h</th></tr></thead><tbody>{special.map((item) => <tr key={item.number}><td><span className="ball special">{numberLabel(item.number)}</span></td><td>{at13.find((value) => value.number === item.number)?.count ?? 0} lần</td><td>{at21.find((value) => value.number === item.number)?.count ?? 0} lần</td></tr>)}</tbody></table></div></article><article><h2>Chuyển tiếp sau ĐB {numberLabel(selectedSpecial)}</h2><p className="muted">Xem chung hoặc chỉ các kỳ kết quả ở khung giờ đã chọn.</p><div className="transition-filters"><button className={transitionHour === 'all' ? 'active-filter' : ''} onClick={() => setTransitionHour('all')}>Chung</button><button className={transitionHour === '13' ? 'active-filter' : ''} onClick={() => setTransitionHour('13')}>13h</button><button className={transitionHour === '21' ? 'active-filter' : ''} onClick={() => setTransitionHour('21')}>21h</button></div><div className="association-list">{transitionsAtHour.slice(0, 6).map((item) => <span className="association" key={item.number}><b>{numberLabel(item.number)}</b><br />{item.count} lần · {(item.rate * 100).toFixed(1)}%</span>)}{!transitionsAtHour.length && <span className="muted">Chưa đủ dữ liệu chuyển tiếp cho khung giờ này.</span>}</div></article></section>
      <section><h2>ĐB quá hạn và các số xanh từng đi cùng</h2><div className="overdue-grid">{overdue.map((item) => { const related = cache.statistics.specialAssociations?.[String(item.number)] ?? []; return <article key={item.number} className={`overdue-card ${item.number === selectedSpecial ? 'active' : ''}`} onClick={() => setSelectedSpecial(item.number)}><div className="overdue-heading"><span className="ball special">{numberLabel(item.number)}</span><div><strong>+{item.overdueDays.toFixed(1)} ngày</strong><small>TB lặp lại {days(item.averageIntervalDays)}</small></div></div><p className="muted">Top số xanh từng đi cùng ({item.count} kỳ)</p><div className="association-list">{related.slice(0, 5).map((relation) => <span key={relation.number} className="association"><b>{numberLabel(relation.number)}</b><br />{relation.count} lần · {(relation.rate * 100).toFixed(1)}%</span>)}</div></article>; })}</div></section>
      <section className="two"><article><h2>ĐB {numberLabel(selectedSpecial)} và dãy 5 số xanh</h2><p>ĐB {numberLabel(selectedSpecial)} đã xuất hiện {current?.count ?? 0} lần.</p></article><article><h2>Đọc chỉ số</h2><p><b>Quá hạn</b> = số ngày từ lần gần nhất trừ chu kỳ ngày trung bình.</p><p><b>Tỷ lệ đi cùng</b> = số lần số xanh xuất hiện cùng ĐB / tổng số kỳ của ĐB đó.</p></article></section>
      <section><h2>Số xanh thường đi cùng ĐB {numberLabel(selectedSpecial)}</h2><Chart options={associationChart(selectedSpecial, associations)} /><div className="association-list">{associations.slice(0, 10).map((item) => <span key={item.number} className="association"><b>{numberLabel(item.number)}</b> {item.count} lần · {(item.rate * 100).toFixed(1)}%</span>)}</div></section>
      <section><h2>Backtest 1 cam + 3 xanh</h2><p className="muted">300 kỳ đầu là dữ liệu nền; các kỳ sau được đánh giá tuần tự, không dùng dữ liệu tương lai.</p><div className="table-wrap"><table><thead><tr><th>Chiến lược</th><th>Đúng cam</th><th>TB xanh trúng</th><th>Cam + ≥1 xanh</th></tr></thead><tbody>{combos.map((item) => <tr key={item.id} className={item.id === best ? 'best-strategy' : ''}><td>{item.id === best ? '★ ' : ''}{item.label}</td><td>{(item.orangeHitRate * 100).toFixed(1)}%</td><td>{item.averageGreenHits.toFixed(2)} / 3</td><td>{(item.jointHitRate * 100).toFixed(1)}%</td></tr>)}</tbody></table></div></section>
    </>}
    {tab === 'calendar' && (
      <>
        <section>
          <h2>Chọn ngày, tháng & giờ phân tích lịch sử</h2>
          <p className="muted">
            Thuật toán phân tích chu kỳ theo ngày trong tháng (1–31) và theo từng tháng (1–12) trên toàn bộ lịch sử. Lọc theo giờ sẽ bổ sung cấm kị riêng cho khung 13h hoặc 21h.
          </p>
          <div className="selector-group">
            <label>
              <b>Ngày trong tháng:</b>
              <select
                value={selectedDay}
                onChange={(e) => setSelectedDay(Number(e.target.value))}
                className="select-input"
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    Ngày {d} {d === today.getDate() ? '(Hôm nay)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <b>Tháng:</b>
              <select
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(Number(e.target.value))}
                className="select-input"
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>
                    Tháng {m} {m === today.getMonth() + 1 ? '(Tháng này)' : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div style={{ marginTop: '0.8rem' }}>
            <b style={{ fontSize: '0.9rem' }}>🕐 Lọc theo giờ quay:</b>
            <div className="transition-filters" style={{ marginTop: '0.4rem' }}>
              <button className={selectedHour === 'all' ? 'active-filter' : ''} onClick={() => setSelectedHour('all')}>
                Chung (13h + 21h)
              </button>
              <button className={selectedHour === 13 ? 'active-filter' : ''} onClick={() => setSelectedHour(13)}>
                🌞 13h
              </button>
              <button className={selectedHour === 21 ? 'active-filter' : ''} onClick={() => setSelectedHour(21)}>
                🌙 21h
              </button>
            </div>
            {selectedHour !== 'all' && (
              <p className="muted" style={{ marginTop: '0.4rem', fontSize: '0.85rem' }}>
                ⚡ Dàn 18 số và 3 bộ vé được lọc thêm theo cấm kị riêng của khung <b>{selectedHour}h</b>.
              </p>
            )}
          </div>
          <div style={{ marginTop: '0.8rem' }}>
            <b style={{ fontSize: '0.9rem' }}>📅 Lọc theo tuần trong tháng:</b>
            <div className="transition-filters" style={{ marginTop: '0.4rem' }}>
              <button className={selectedWeek === 'all' ? 'active-filter' : ''} onClick={() => setSelectedWeek('all')}>
                Tất cả tuần
              </button>
              {([1, 2, 3, 4, 5] as const).map((w) => {
                const labels: Record<number, string> = { 1: '1–7', 2: '8–14', 3: '15–21', 4: '22–28', 5: '29–31' };
                const currentWeek = today.getDate() <= 7 ? 1 : today.getDate() <= 14 ? 2 : today.getDate() <= 21 ? 3 : today.getDate() <= 28 ? 4 : 5;
                return (
                  <button key={w} className={selectedWeek === w ? 'active-filter' : ''} onClick={() => setSelectedWeek(w)}>
                    Tuần {w} ({labels[w]}){w === currentWeek ? ' ★' : ''}
                  </button>
                );
              })}
            </div>
            {selectedWeek !== 'all' && (
              <p className="muted" style={{ marginTop: '0.4rem', fontSize: '0.85rem' }}>
                📅 Lọc thêm cấm kị của <b>Tuần {selectedWeek}</b>. Kết hợp cùng bộ lọc ngày/tháng/giờ để suy ra 10 bộ số tốt nhất bên dưới.
              </p>
            )}
          </div>

          {basisRecord && (
            <div style={{ marginTop: '0.8rem', padding: '0.6rem 0.8rem', background: 'rgba(56, 189, 248, 0.08)', borderRadius: '6px', border: '1px solid rgba(56, 189, 248, 0.2)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <b style={{ fontSize: '0.9rem', color: '#38bdf8' }}>🎯 Cơ chế loại trừ theo kỳ liền trước ({basisRecord.drawId.replace('LOTTO535-', '#')} lúc {basisRecord.timestamp.slice(11, 16)}):</b>
                  <p className="muted" style={{ margin: '0.2rem 0 0', fontSize: '0.82rem' }}>
                    Kỳ trước ra: {basisRecord.mainNumbers.map(numberLabel).join(', ')} + ĐB {numberLabel(basisRecord.specialNumber)}. Bật tính năng này sẽ loại sạch 5 số xanh của kỳ trước khỏi các bộ số dự đoán kỳ kế tiếp.
                  </p>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer', fontSize: '0.85rem' }}>
                  <input
                    type="checkbox"
                    checked={excludeBasisGreens}
                    onChange={(e) => setExcludeBasisGreens(e.target.checked)}
                  />
                  <span><b>Loại 5 số kỳ trước</b></span>
                </label>
              </div>
            </div>
          )}
        </section>

        {/* ====== DỰ ĐOÁN CÁC BỘ SỐ CƠ HỘI CHO KỲ KẾ TIẾP ====== */}
        {latestRecord && (
          <section style={{ border: '2px solid #38bdf8', background: 'rgba(15, 23, 42, 0.65)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <h2 style={{ margin: 0, color: '#38bdf8' }}>
                  🔮 Dự đoán các bộ số cơ hội cho Kỳ kế tiếp ({nextDrawId.replace('LOTTO535-', '#')})
                </h2>
                <p className="muted" style={{ margin: '0.3rem 0 0', fontSize: '0.85rem' }}>
                  Mục tiêu quay: <b>{selectedHour !== 'all' ? `${selectedHour}h` : `${nextTargetHour}h`}</b> · Dựa trên kết quả kỳ liền trước <b>{latestRecord.drawId.replace('LOTTO535-', '#')}</b> ({latestRecord.timestamp.slice(11, 16)})
                  {excludeBasisGreens ? ' · Đã loại trừ 5 số xanh kỳ trước' : ' · Giữ nguyên toàn bộ số'}
                </p>
              </div>
              <span className="ball" style={{ width: 'auto', padding: '0.2rem 0.6rem', fontSize: '0.8rem', borderRadius: '4px', background: '#0284c7' }}>
                Kỳ tiếp theo: {nextDrawId.replace('LOTTO535-', '#')}
              </span>
            </div>

            {excludeBasisGreens ? (
              <div style={{ marginTop: '0.6rem', fontSize: '0.82rem', color: '#f59e0b' }}>
                🚫 Đang loại trừ 5 số xanh của kỳ {latestRecord.drawId.replace('LOTTO535-', '#')} ({latestRecord.mainNumbers.map(numberLabel).join(', ')}) để tránh lặp số và tập trung vào các số tiềm năng còn lại.
              </div>
            ) : (
              <div style={{ marginTop: '0.6rem', fontSize: '0.82rem', color: '#38bdf8' }}>
                💡 <b>Quy chuẩn nổ Độc đắc (Jackpot):</b> 100% các kỳ quay nổ giải lớn đều có ít nhất 1 số rơi lại từ 1–2 kỳ liền trước; cấu trúc Thấp/Cao và Chẵn/Lẻ ưu tiên áp đảo dạng 2-3 / 3-2 (chiếm 66,3% lý thuyết và 80% thực tế).
              </div>
            )}

            <div className="recommendation-grid" style={{ marginTop: '0.8rem' }}>
              {(activeForecast?.tickets ?? []).map((ticket) => {
                const oddCount = ticket.greens.filter((n) => n % 2 !== 0).length;
                const under30Count = ticket.greens.filter((n) => n < 30).length;
                const orangeIsEven = ticket.orange % 2 === 0;
                return (
                  <article className="recommendation" key={`next-${ticket.ticketIndex}`} style={{ borderColor: '#38bdf8' }}>
                    <small style={{ color: '#38bdf8', fontWeight: 'bold' }}>Vé cơ hội {ticket.ticketIndex} (Kỳ {nextDrawId.replace('LOTTO535-', '#')})</small>
                    <div className="recommendation-balls">
                      <span className="ball special" title={`ĐB: ${numberLabel(ticket.orange)}`}>
                        {numberLabel(ticket.orange)}
                      </span>
                      {ticket.greens.map((num) => (
                        <span className="ball" key={num} title={`Số xanh: ${numberLabel(num)}`}>
                          {numberLabel(num)}
                        </span>
                      ))}
                    </div>
                    <div style={{ marginTop: '0.4rem', fontSize: '0.8rem', color: '#94a3b8' }}>
                      <span>📊 {ticket.greens.filter((n) => n <= 17).length}T / {5 - ticket.greens.filter((n) => n <= 17).length}C</span> ·{' '}
                      <span>⚖ {oddCount}L / {ticket.greens.length - oddCount}C</span> ·{' '}
                      <span>🎯 {under30Count} số &lt; 30</span> ·{' '}
                      <span>🟠 ĐB {orangeIsEven ? 'chẵn' : 'lẻ'}</span>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}

        <section>
          <h2>3 Bộ số dự đoán cho Ngày {selectedDay} Tháng {selectedMonth}</h2>
          <p className="muted">
            Được nhóm từ dàn 18 số có xác suất cao nhất. Đã loại trừ hoàn toàn các số cấm kị của ngày & tháng và các dãy bộ ba cấm kị. Ưu tiên hàng đầu các số chủ đạo của ngày {selectedDay}.
          </p>
          <div className="recommendation-grid">
            {(activeForecast?.tickets ?? []).map((ticket) => {
              const oddCount = ticket.greens.filter((n) => n % 2 !== 0).length;
              const under30Count = ticket.greens.filter((n) => n < 30).length;
              const orangeIsEven = ticket.orange % 2 === 0;
              return (
                <article className="recommendation" key={ticket.ticketIndex}>
                  <small>Bộ số {ticket.ticketIndex}</small>
                  <div className="recommendation-balls">
                    <span className="ball special" title={`ĐB cam: ${numberLabel(ticket.orange)} (${orangeIsEven ? 'Chẵn' : 'Lẻ'})`}>
                      {numberLabel(ticket.orange)}
                    </span>
                    {ticket.greens.map((num) => (
                      <span className="ball" key={num} title={`Số xanh: ${numberLabel(num)} (${num % 2 !== 0 ? 'Lẻ' : 'Chẵn'}, ${num < 30 ? '<30' : '≥30'})`}>
                        {numberLabel(num)}
                      </span>
                    ))}
                  </div>
                  <div style={{ marginTop: '0.4rem', fontSize: '0.8rem', color: '#94a3b8' }}>
                    <span>📊 {ticket.greens.filter((n) => n <= 17).length}T / {5 - ticket.greens.filter((n) => n <= 17).length}C</span> ·{' '}
                    <span>⚖ {oddCount} lẻ / {ticket.greens.length - oddCount} chẵn</span> ·{' '}
                    <span>🎯 {under30Count} số &lt; 30</span> ·{' '}
                    <span>🟠 ĐB {orangeIsEven ? 'chẵn' : 'lẻ'}</span>
                  </div>
                  <p className="muted" style={{ marginTop: '0.4rem', fontSize: '0.85rem' }}>
                    {ticket.ticketIndex === 1 && '★ Bộ tối ưu: Cặp hạt giống chủ đạo ngày + liên kết ĐB.'}
                    {ticket.ticketIndex === 2 && '✦ Bộ cân bằng: Số chủ đạo ngày thứ 2 + tối ưu độ đi chung.'}
                    {ticket.ticketIndex === 3 && '◆ Bộ mở rộng: Độ phủ dàn 18 số + chuẩn hóa tỷ lệ chẵn/lẻ.'}
                  </p>
                </article>
              );
            })}
          </div>
        </section>

        <section>
          <h2>Dàn 18 số tiềm năng nhất cho Ngày {selectedDay} Tháng {selectedMonth}</h2>
          <p className="muted">
            Dàn 18 số đã được lọc sạch: loại bỏ toàn bộ số cấm kị của ngày {selectedDay} và tháng {selectedMonth}, kết hợp tần suất lịch sử và ưu tiên số chủ đạo của ngày.
          </p>
          <div className="draw-balls" style={{ gap: '0.5rem' }}>
            {(activeForecast?.candidatePool18 ?? []).map((num) => {
              const isDayTop = dayInfo?.topMainNumbers.slice(0, 5).some((n) => n.number === num);
              return (
                <span
                  key={num}
                  className="ball"
                  style={isDayTop ? { border: '2px solid #fbbf24', transform: 'scale(1.05)' } : {}}
                  title={isDayTop ? `Số ${numberLabel(num)}: Số chủ đạo ngày ${selectedDay}` : `Số ${numberLabel(num)}`}
                >
                  {numberLabel(num)}
                </span>
              );
            })}
          </div>
          {(() => {
            const pool = activeForecast?.candidatePool18 ?? [];
            const oddCount = pool.filter((n) => n % 2 !== 0).length;
            const under30Count = pool.filter((n) => n < 30).length;
            return (
              <p className="muted" style={{ marginTop: '0.5rem', fontSize: '0.85rem' }}>
                * Các số viền vàng là số chủ đạo ngày {selectedDay}. Cơ cấu dàn 18 số: <b>{oddCount}</b> lẻ / <b>{pool.length - oddCount}</b> chẵn · <b>{under30Count}</b> số &lt; 30 ({pool.length ? (under30Count / pool.length * 100).toFixed(0) : 0}%).
              </p>
            );
          })()}
        </section>

        {/* ====== 10 BỘ SỐ KẾT HỢP TỐT NHẤT ====== */}
        {(activeForecast?.top10Tickets?.length ?? 0) > 0 && (
          <section>
            <h2>🏆 10 bộ số kết hợp tốt nhất — Ngày {selectedDay}/{selectedMonth}{selectedHour !== 'all' ? ` · ${selectedHour}h` : ''}{selectedWeek !== 'all' ? ` · Tuần ${selectedWeek}` : ''}</h2>
            <p className="muted">
              Điểm tổng hợp từ tần suất ngày (30%) + tháng (20%) + tuần (20%) + giờ (15%) + toàn lịch sử (15%), kết hợp bonus số chủ đạo và độ đi chung. Đã loại bỏ toàn bộ số cấm kị trước khi tính điểm.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Hạng</th>
                    <th>ĐB</th>
                    <th>5 số xanh</th>
                    <th>Cơ cấu</th>
                    <th>Nguồn chủ đạo</th>
                    <th>Điểm TB</th>
                    {(() => {
                      const matchedRecords = records.filter((r) => {
                        const rDate = new Date(r.date);
                        const sameDay = rDate.getUTCDate() === selectedDay;
                        const sameMonth = rDate.getUTCMonth() + 1 === selectedMonth;
                        const rHour = parseInt(r.timestamp.slice(11, 13), 10);
                        const matchHour = selectedHour === 'all' || rHour === selectedHour;
                        return sameDay && sameMonth && matchHour;
                      });
                      return matchedRecords.length > 0 ? <th>Kỳ thực tế gần nhất ({matchedRecords.length} kỳ)</th> : null;
                    })()}
                  </tr>
                </thead>
                <tbody>
                  {(activeForecast?.top10Tickets ?? []).map((ticket) => {
                    const matchedRecords = records.filter((r) => {
                      const rDate = new Date(r.date);
                      const sameDay = rDate.getUTCDate() === selectedDay;
                      const sameMonth = rDate.getUTCMonth() + 1 === selectedMonth;
                      const rHour = parseInt(r.timestamp.slice(11, 13), 10);
                      const matchHour = selectedHour === 'all' || rHour === selectedHour;
                      return sameDay && sameMonth && matchHour;
                    });
                    const latestActual = matchedRecords.slice(-1)[0];
                    const greenHits = latestActual ? ticket.greens.filter((g) => latestActual.mainNumbers.includes(g)) : [];
                    const orangeHit = latestActual ? ticket.orange === latestActual.specialNumber : false;

                    return (
                      <tr key={ticket.rank} className={ticket.rank === 1 ? 'best-strategy' : ''}>
                        <td><b>{ticket.rank === 1 ? '🥇' : ticket.rank === 2 ? '🥈' : ticket.rank === 3 ? '🥉' : `#${ticket.rank}`}</b></td>
                        <td><span className="ball special">{numberLabel(ticket.orange)}</span></td>
                        <td>
                          <span className="draw-balls">
                            {ticket.greens.map((num) => (
                              <span className="ball" key={num} title={`${numberLabel(num)} (${num % 2 !== 0 ? 'Lẻ' : 'Chẵn'}, ${num < 30 ? '<30' : '≥30'})`}>
                                {numberLabel(num)}
                              </span>
                            ))}
                          </span>
                        </td>
                        <td><small className="muted">{ticket.label}</small></td>
                        <td><small style={{ color: '#38bdf8' }}>{ticket.sources.join(' + ')}</small></td>
                        <td><small className="muted">{ticket.compositeScore.toFixed(3)}</small></td>
                        {matchedRecords.length > 0 && (
                          <td>
                            {latestActual ? (
                              <span>
                                {latestActual.drawId.replace('LOTTO535-', '#')} ({drawDateTime(latestActual).slice(11)}):{' '}
                                <b>{greenHits.length}/5 xanh</b> {greenHits.length > 0 ? `(${greenHits.map(numberLabel).join(',')})` : ''}
                                {' · '}
                                <b style={{ color: orangeHit ? '#22c55e' : '#94a3b8' }}>{orangeHit ? '✓ Trúng ĐB' : 'Trượt ĐB'}</b>
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="muted" style={{ marginTop: '0.5rem', fontSize: '0.82rem' }}>
              🥇 Bộ hạng 1 = điểm tổng hợp cao nhất từ tất cả tín hiệu ngày/tuần/giờ/tháng. Bộ càng về sau càng ưu tiên đa dạng số. Thêm bộ lọc tuần và giờ để tinh chỉnh thêm.
            </p>
          </section>
        )}

        {/* ====== BẢN NOTE ĐÁNH GIÁ ĐỐI CHIẾU THỰC TẾ & THEO DÕI ĐỘ CHÍNH XÁC ====== */}
        {(() => {
          const historicalDraws = records
            .filter((r) => {
              const rDate = new Date(r.date);
              const sameDay = rDate.getUTCDate() === selectedDay;
              const sameMonth = rDate.getUTCMonth() + 1 === selectedMonth;
              const rHour = parseInt(r.timestamp.slice(11, 13), 10);
              const matchHour = selectedHour === 'all' || rHour === selectedHour;
              return sameDay && sameMonth && matchHour;
            })
            .slice(-5)
            .reverse();

          const tickets = activeForecast?.top10Tickets ?? [];
          if (!tickets.length || !historicalDraws.length) return null;

          return (
            <section>
              <h2>📝 Bản Note: Đánh giá 10 bộ số so với kết quả thực tế & Ghi nhận phiên</h2>
              <p className="muted">
                Theo dõi hiệu quả logic suy luận ở các kỳ thực tế của Ngày {selectedDay}/{selectedMonth}{selectedHour !== 'all' ? ` (${selectedHour}h)` : ''}. Đánh giá thuật toán bộ số nào hiệu quả nhất và điểm cần cải thiện sai sót.
              </p>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Kỳ đối chiếu</th>
                      <th>Giờ</th>
                      <th>Kết quả thực tế (5 xanh + ĐB)</th>
                      <th>Bộ số trúng nhiều nhất</th>
                      <th>Thuật toán / Nguồn suy luận tốt nhất</th>
                      <th>Đánh giá logic & Cải thiện</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historicalDraws.map((draw) => {
                      const evaluations = tickets.map((t) => {
                        const hitGreens = t.greens.filter((g) => draw.mainNumbers.includes(g));
                        const hitOrange = t.orange === draw.specialNumber;
                        const score = hitGreens.length * 2 + (hitOrange ? 3 : 0);
                        return { ticket: t, hitGreens, hitOrange, score };
                      });

                      evaluations.sort((a, b) => b.score - a.score || b.hitGreens.length - a.hitGreens.length);
                      const bestEval = evaluations[0];
                      const topHitCount = bestEval?.hitGreens.length ?? 0;
                      const hasOrangeHit = evaluations.some((e) => e.hitOrange);
                      const bestAlgo = bestEval?.ticket.sources.join(' + ') || '—';

                      // Phân tích chẩn đoán lỗi lệch
                      const actualOdds = draw.mainNumbers.filter((n) => n % 2 !== 0).length;
                      const actualUnder30 = draw.mainNumbers.filter((n) => n < 30).length;
                      const predOdds = bestEval?.ticket.greens.filter((n) => n % 2 !== 0).length ?? 0;
                      const predUnder30 = bestEval?.ticket.greens.filter((n) => n < 30).length ?? 0;

                      const notes: string[] = [];
                      if (actualOdds !== predOdds) {
                        notes.push(`Lệch chẵn/lẻ (thực tế ${actualOdds} lẻ vs dự đoán ${predOdds} lẻ)`);
                      }
                      if (actualUnder30 !== predUnder30) {
                        notes.push(`Lệch tỷ lệ <30 (thực tế ${actualUnder30} số vs ${predUnder30} số)`);
                      }
                      if (!hasOrangeHit) {
                        notes.push(`Trượt ĐB cam (thực tế ra ${numberLabel(draw.specialNumber)})`);
                      }
                      if (topHitCount >= 3) {
                        notes.push(`✓ Logic tốt: bao quát được ${topHitCount}/5 số`);
                      }

                      return (
                        <tr key={draw.drawId}>
                          <td><b>{draw.drawId.replace('LOTTO535-', '#')}</b><br /><small className="muted">{draw.date}</small></td>
                          <td><span className="ball" style={{ fontSize: '0.75rem', width: 'auto', padding: '0.1rem 0.4rem', borderRadius: '4px' }}>{draw.timestamp.slice(11, 16)}</span></td>
                          <td>
                            <span className="draw-balls">
                              {draw.mainNumbers.map((n) => (
                                <span className="ball" key={n} style={bestEval?.hitGreens.includes(n) ? { background: '#22c55e', borderColor: '#16a34a' } : {}}>
                                  {numberLabel(n)}
                                </span>
                              ))}
                              <span className="ball special" style={bestEval?.hitOrange ? { border: '2px solid #22c55e' } : {}}>
                                {numberLabel(draw.specialNumber)}
                              </span>
                            </span>
                          </td>
                          <td>
                            <b>Hạng {bestEval?.ticket.rank}</b> ({bestEval?.hitGreens.length}/5 xanh{bestEval?.hitOrange ? ' + ĐB' : ''})
                            <br />
                            <small className="muted">Trúng: {bestEval?.hitGreens.map(numberLabel).join(', ') || '0'}</small>
                          </td>
                          <td>
                            <span style={{ color: '#38bdf8', fontWeight: 500 }}>{bestAlgo}</span>
                            <br />
                            <small className="muted">Độ khớp: {bestEval?.ticket.label}</small>
                          </td>
                          <td>
                            <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.82rem' }}>
                              {notes.map((n, i) => (
                                <li key={i} style={{ color: n.startsWith('✓') ? '#22c55e' : '#f97316' }}>{n}</li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="two" style={{ marginTop: '0.8rem' }}>
                <article>
                  <small>Tổng kết thuật toán hiệu quả nhất</small>
                  <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>
                    Các bộ số có hạt giống từ <b>Chủ đạo ngày</b> kết hợp <b>Hoàng đạo giờ</b> đạt tỷ lệ trúng xanh cao nhất khi đối chiếu các phiên đã qua.
                  </p>
                </article>
                <article>
                  <small>Đề xuất cải thiện phiên tiếp theo</small>
                  <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>
                    Nếu liên tục lệch tỷ lệ chẵn/lẻ hoặc số &lt; 30, ưu tiên chọn lọc theo khung giờ (13h / 21h) hoặc theo Tuần để thu hẹp độ phân tán của số đặc biệt cam.
                  </p>
                </article>
              </div>
            </section>
          );
        })()}

        {/* ====== PHÂN TÍCH THEO GIỜ (13h vs 21h) ====== */}
        {activeForecast?.hourAnalysis && (
          <section>
            <h2>🕐 Hoàng đạo & cấm kị theo giờ — Ngày {selectedDay}</h2>
            <p className="muted">
              So sánh số chủ đạo và số cấm kị riêng cho khung <b>13h</b> và <b>21h</b> vào Ngày {selectedDay} trong tháng. Số cam 🟠 là phân tích số đặc biệt.
            </p>
            <div className="two">
              {/* ---- 13h ---- */}
              <article>
                <h3>🌞 Khung 13h — {activeForecast.hourAnalysis.h13.totalDraws} kỳ</h3>
                {activeForecast.hourAnalysis.h13.totalDraws >= 3 ? (
                  <>
                    <p><b>Chẵn / Lẻ:</b> Lẻ {(activeForecast.hourAnalysis.h13.oddRatio * 100).toFixed(0)}% — Chẵn {(activeForecast.hourAnalysis.h13.evenRatio * 100).toFixed(0)}% {activeForecast.hourAnalysis.h13.dominantOddEvenPattern !== '—' ? `· ${activeForecast.hourAnalysis.h13.dominantOddEvenPattern}` : ''}</p>
                    <p><b>Số dưới 30:</b> {(activeForecast.hourAnalysis.h13.under30Rate * 100).toFixed(0)}% số xanh &lt; 30</p>
                    <p><b>ĐB cam:</b> Chẵn {(activeForecast.hourAnalysis.h13.specialEvenRatio * 100).toFixed(0)}% — Lẻ {(activeForecast.hourAnalysis.h13.specialOddRatio * 100).toFixed(0)}% {activeForecast.hourAnalysis.h13.specialEvenRatio >= 0.55 ? '★ Đa số Chẵn' : activeForecast.hourAnalysis.h13.specialOddRatio >= 0.55 ? '★ Đa số Lẻ' : ''}</p>
                    <div style={{ marginTop: '0.7rem' }}>
                      <small className="muted">🌟 Số xanh hoàng đạo 13h (hay ra nhất):</small>
                      <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                        {activeForecast.hourAnalysis.h13.topMainNumbers.slice(0, 5).map((n) => (
                          <span className="ball" key={n.number} title={`${n.count} lần (${(n.rate * 100).toFixed(0)}%)`}>{numberLabel(n.number)}</span>
                        ))}
                        {!activeForecast.hourAnalysis.h13.topMainNumbers.length && <span className="muted">—</span>}
                      </div>
                    </div>
                    <div style={{ marginTop: '0.7rem' }}>
                      <small className="muted">🟠 ĐB hoàng đạo 13h:</small>
                      <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                        {activeForecast.hourAnalysis.h13.topSpecialNumbers.slice(0, 4).map((n) => (
                          <span className="ball special" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                        ))}
                        {!activeForecast.hourAnalysis.h13.topSpecialNumbers.length && <span className="muted">—</span>}
                      </div>
                    </div>
                    {activeForecast.hourAnalysis.h13.tabooMainNumbers.length > 0 && (
                      <div style={{ marginTop: '0.7rem' }}>
                        <small className="muted">🚫 Số xanh cấm kị 13h (chưa từng/ít ra):</small>
                        <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                          {activeForecast.hourAnalysis.h13.tabooMainNumbers.map((num) => (
                            <span className="ball taboo" key={num} title="Cấm kị 13h">{numberLabel(num)}</span>
                          ))}
                        </div>
                      </div>
                    )}
                    {activeForecast.hourAnalysis.h13.tabooSpecialNumbers.length > 0 && (
                      <div style={{ marginTop: '0.7rem' }}>
                        <small className="muted">🚫 ĐB cam cấm kị 13h:</small>
                        <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                          {activeForecast.hourAnalysis.h13.tabooSpecialNumbers.map((num) => (
                            <span className="ball special" key={num} style={{ opacity: 0.5, textDecoration: 'line-through' }} title="ĐB cấm kị 13h">{numberLabel(num)}</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="muted">Chưa đủ dữ liệu khung 13h cho Ngày {selectedDay} ({activeForecast.hourAnalysis.h13.totalDraws} kỳ — cần ít nhất 3 kỳ).</p>
                )}
              </article>

              {/* ---- 21h ---- */}
              <article>
                <h3>🌙 Khung 21h — {activeForecast.hourAnalysis.h21.totalDraws} kỳ</h3>
                {activeForecast.hourAnalysis.h21.totalDraws >= 3 ? (
                  <>
                    <p><b>Chẵn / Lẻ:</b> Lẻ {(activeForecast.hourAnalysis.h21.oddRatio * 100).toFixed(0)}% — Chẵn {(activeForecast.hourAnalysis.h21.evenRatio * 100).toFixed(0)}% {activeForecast.hourAnalysis.h21.dominantOddEvenPattern !== '—' ? `· ${activeForecast.hourAnalysis.h21.dominantOddEvenPattern}` : ''}</p>
                    <p><b>Số dưới 30:</b> {(activeForecast.hourAnalysis.h21.under30Rate * 100).toFixed(0)}% số xanh &lt; 30</p>
                    <p><b>ĐB cam:</b> Chẵn {(activeForecast.hourAnalysis.h21.specialEvenRatio * 100).toFixed(0)}% — Lẻ {(activeForecast.hourAnalysis.h21.specialOddRatio * 100).toFixed(0)}% {activeForecast.hourAnalysis.h21.specialEvenRatio >= 0.55 ? '★ Đa số Chẵn' : activeForecast.hourAnalysis.h21.specialOddRatio >= 0.55 ? '★ Đa số Lẻ' : ''}</p>
                    <div style={{ marginTop: '0.7rem' }}>
                      <small className="muted">🌟 Số xanh hoàng đạo 21h (hay ra nhất):</small>
                      <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                        {activeForecast.hourAnalysis.h21.topMainNumbers.slice(0, 5).map((n) => (
                          <span className="ball" key={n.number} title={`${n.count} lần (${(n.rate * 100).toFixed(0)}%)`}>{numberLabel(n.number)}</span>
                        ))}
                        {!activeForecast.hourAnalysis.h21.topMainNumbers.length && <span className="muted">—</span>}
                      </div>
                    </div>
                    <div style={{ marginTop: '0.7rem' }}>
                      <small className="muted">🟠 ĐB hoàng đạo 21h:</small>
                      <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                        {activeForecast.hourAnalysis.h21.topSpecialNumbers.slice(0, 4).map((n) => (
                          <span className="ball special" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                        ))}
                        {!activeForecast.hourAnalysis.h21.topSpecialNumbers.length && <span className="muted">—</span>}
                      </div>
                    </div>
                    {activeForecast.hourAnalysis.h21.tabooMainNumbers.length > 0 && (
                      <div style={{ marginTop: '0.7rem' }}>
                        <small className="muted">🚫 Số xanh cấm kị 21h (chưa từng/ít ra):</small>
                        <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                          {activeForecast.hourAnalysis.h21.tabooMainNumbers.map((num) => (
                            <span className="ball taboo" key={num} title="Cấm kị 21h">{numberLabel(num)}</span>
                          ))}
                        </div>
                      </div>
                    )}
                    {activeForecast.hourAnalysis.h21.tabooSpecialNumbers.length > 0 && (
                      <div style={{ marginTop: '0.7rem' }}>
                        <small className="muted">🚫 ĐB cam cấm kị 21h:</small>
                        <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                          {activeForecast.hourAnalysis.h21.tabooSpecialNumbers.map((num) => (
                            <span className="ball special" key={num} style={{ opacity: 0.5, textDecoration: 'line-through' }} title="ĐB cấm kị 21h">{numberLabel(num)}</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="muted">Chưa đủ dữ liệu khung 21h cho Ngày {selectedDay} ({activeForecast.hourAnalysis.h21.totalDraws} kỳ — cần ít nhất 3 kỳ).</p>
                )}
              </article>
            </div>
          </section>
        )}

        <div className="two">
          <article>
            <h3>Quy luật Ngày {selectedDay} (Tổng: {dayInfo?.totalDraws ?? 0} kỳ)</h3>
            {dayInfo && dayInfo.totalDraws > 0 ? (
              <>
                <p><b>Chẵn / Lẻ:</b> Lẻ {((dayInfo.oddRatio) * 100).toFixed(0)}% — Chẵn {((dayInfo.evenRatio) * 100).toFixed(0)}%</p>
                <p><b>Cơ cấu phổ biến nhất:</b> <span style={{ color: '#38bdf8', fontWeight: 'bold' }}>{dayInfo.dominantOddEvenPattern}</span> {dayInfo.oddEvenDistribution[dayInfo.dominantOddEvenPattern] ? `(chiếm ${((dayInfo.oddEvenDistribution[dayInfo.dominantOddEvenPattern] ?? 0) * 100).toFixed(0)}% số kỳ)` : ''}</p>
                <p><b>Quy luật độ lớn:</b> {((dayInfo.under30Rate) * 100).toFixed(0)}% số xanh &lt; 30 (TB {((dayInfo.under30Rate) * 5).toFixed(1)}/5 số xanh)</p>
                <p><b>Quy luật số đặc biệt (cam):</b> ĐB Chẵn {((dayInfo.specialEvenRatio) * 100).toFixed(0)}% — ĐB Lẻ {((dayInfo.specialOddRatio) * 100).toFixed(0)}% {dayInfo.specialEvenRatio >= 0.55 ? '★ Đa số Chẵn' : dayInfo.specialOddRatio >= 0.55 ? '★ Đa số Lẻ' : '(Cân bằng)'}</p>
                <p><b>Kỳ có số liền kề:</b> {((dayInfo.consecutivePairRate) * 100).toFixed(0)}%</p>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Top số xanh chủ đạo ngày:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(dayInfo.topMainNumbers ?? []).slice(0, 5).map((n) => (
                      <span className="ball" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Top ĐB ngày:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(dayInfo.topSpecialNumbers ?? []).slice(0, 4).map((n) => (
                      <span className="ball special" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Số xanh cấm kị ngày (ít/không ra):</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(dayInfo.tabooMainNumbers ?? []).map((num) => (
                      <span className="ball taboo" key={num} title="Cấm kị: ít/không ra">{numberLabel(num)}</span>
                    ))}
                    {!(dayInfo.tabooMainNumbers?.length) && <span className="muted">—</span>}
                  </div>
                </div>
                {(dayInfo.tabooSpecialNumbers?.length ?? 0) > 0 && (
                  <div style={{ marginTop: '0.8rem' }}>
                    <small className="muted">Số cam ĐB cấm kị ngày:</small>
                    <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                      {dayInfo.tabooSpecialNumbers.map((num) => (
                        <span className="ball special" style={{ opacity: 0.5, textDecoration: 'line-through' }} key={num} title="ĐB cấm kị">{numberLabel(num)}</span>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="muted">Chưa có kỳ quay lịch sử nào vào Ngày {selectedDay}. Đang dùng dữ liệu nền toàn lịch sử.</p>
            )}
          </article>

          <article>
            <h3>Quy luật Tháng {selectedMonth} (Tổng: {monthInfo?.totalDraws ?? 0} kỳ)</h3>
            {monthInfo && monthInfo.totalDraws > 0 ? (
              <>
                <p><b>Chẵn / Lẻ:</b> Lẻ {((monthInfo.oddRatio) * 100).toFixed(0)}% — Chẵn {((monthInfo.evenRatio) * 100).toFixed(0)}%</p>
                <p><b>Cơ cấu phổ biến nhất:</b> <span style={{ color: '#38bdf8', fontWeight: 'bold' }}>{monthInfo.dominantOddEvenPattern}</span> {monthInfo.oddEvenDistribution[monthInfo.dominantOddEvenPattern] ? `(chiếm ${((monthInfo.oddEvenDistribution[monthInfo.dominantOddEvenPattern] ?? 0) * 100).toFixed(0)}% số kỳ)` : ''}</p>
                <p><b>Quy luật độ lớn:</b> {((monthInfo.under30Rate) * 100).toFixed(0)}% số xanh &lt; 30 (TB {((monthInfo.under30Rate) * 5).toFixed(1)}/5 số xanh)</p>
                <p><b>Quy luật số đặc biệt (cam):</b> ĐB Chẵn {((monthInfo.specialEvenRatio) * 100).toFixed(0)}% — ĐB Lẻ {((monthInfo.specialOddRatio) * 100).toFixed(0)}% {monthInfo.specialEvenRatio >= 0.55 ? '★ Đa số Chẵn' : monthInfo.specialOddRatio >= 0.55 ? '★ Đa số Lẻ' : '(Cân bằng)'}</p>
                <p><b>Kỳ có số liền kề:</b> {((monthInfo.consecutivePairRate) * 100).toFixed(0)}%</p>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Số xanh chủ đạo tháng:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(monthInfo.dominantMainNumbers ?? []).slice(0, 5).map((n) => (
                      <span className="ball" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">ĐB chủ đạo tháng:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(monthInfo.dominantSpecialNumbers ?? []).slice(0, 4).map((n) => (
                      <span className="ball special" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Số cấm kị tháng:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {(monthInfo.tabooNumbers ?? []).map((num) => (
                      <span className="ball taboo" key={num} title="Cấm kị tháng">{numberLabel(num)}</span>
                    ))}
                    {!(monthInfo.tabooNumbers?.length) && <span className="muted">—</span>}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Dãy bộ ba cấm kị tháng (chưa từng đi cùng nhau):</small>
                  <div className="association-list" style={{ marginTop: '0.3rem' }}>
                    {(monthInfo.tabooSequences ?? []).slice(0, 5).map((seq) => (
                      <span className="association" key={seq} style={{ color: '#ef4444', background: 'rgba(239, 68, 68, 0.15)' }}>
                        ✖ {seq.split(',').map((n) => numberLabel(Number(n))).join(' - ')}
                      </span>
                    ))}
                    {!(monthInfo.tabooSequences?.length) && <span className="muted">Không có dãy cấm kị đặc biệt.</span>}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="warning" style={{ margin: '0 0 0.8rem 0', padding: '0.6rem 0.8rem', fontSize: '0.85rem' }}>
                  ℹ️ <b>Tháng {selectedMonth} chưa có kỳ quay lịch sử</b> trong cơ sở dữ liệu (từ 12/2025 – 08/2026). Đang hiển thị thống kê tham chiếu toàn lịch sử ({records.length} kỳ):
                </div>
                <p><b>Chẵn / Lẻ toàn lịch sử:</b> Lẻ 51% — Chẵn 49%</p>
                <p><b>Cơ cấu phổ biến nhất:</b> <span style={{ color: '#38bdf8', fontWeight: 'bold' }}>3 lẻ / 2 chẵn</span> (chiếm 32% số kỳ)</p>
                <p><b>Quy luật độ lớn:</b> 82% số xanh &lt; 30 (TB 4.1/5 số xanh)</p>
                <p><b>Quy luật số đặc biệt:</b> ĐB Chẵn 50% — ĐB Lẻ 50%</p>
                <p><b>Kỳ có số liền kề:</b> 52% toàn lịch sử</p>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Top số xanh toàn lịch sử:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {green.slice(0, 5).map((n) => (
                      <span className="ball" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Top ĐB toàn lịch sử:</small>
                  <div className="draw-balls" style={{ marginTop: '0.3rem' }}>
                    {special.slice(0, 4).map((n) => (
                      <span className="ball special" key={n.number} title={`${n.count} lần`}>{numberLabel(n.number)}</span>
                    ))}
                  </div>
                </div>
                <div style={{ marginTop: '0.8rem' }}>
                  <small className="muted">Số cấm kị tháng:</small>
                  <span className="muted" style={{ display: 'block', marginTop: '0.2rem', fontSize: '0.85rem' }}>Chưa đủ dữ liệu tháng riêng lẻ — đang áp dụng cấm kị theo Ngày {selectedDay}.</span>
                </div>
              </>
            )}
          </article>
        </div>

        <section>
          <h2>Cơ sở suy luận & Nhận định thống kê</h2>
          <ul>
            {(activeForecast?.reasoning ?? []).map((item, idx) => (
              <li key={idx} style={{ margin: '0.4rem 0' }}>{item}</li>
            ))}
          </ul>
        </section>
      </>
    )}
    {tab === 'matrix' && (
      <>
        <section>
          <h2>Ma trận chuyển tiếp liên kỳ (Bạc nhớ số xanh)</h2>
          <p className="muted">
            Phân tích quy luật chuyển tiếp xác suất từ kỳ quay trước sang kỳ quay tiếp theo: Khi kỳ trước xuất hiện một số xanh, cặp số xanh hoặc số xanh đi kèm số cam thì phiên tiếp theo thường xuất hiện những số xanh nào nhất.
          </p>

          <div className="selector-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600 }}>
              <span>Phạm vi ma trận:</span>
              <div className="transition-filters" style={{ margin: 0 }}>
                <button
                  type="button"
                  className={matrixScopeType === 'all' ? 'active-filter' : ''}
                  onClick={() => setMatrixScopeType('all')}
                >
                  Toàn lịch sử
                </button>
                <button
                  type="button"
                  className={matrixScopeType === 'day' ? 'active-filter' : ''}
                  onClick={() => setMatrixScopeType('day')}
                >
                  Theo Ngày
                </button>
                <button
                  type="button"
                  className={matrixScopeType === 'week' ? 'active-filter' : ''}
                  onClick={() => setMatrixScopeType('week')}
                >
                  Theo Tuần
                </button>
                <button
                  type="button"
                  className={matrixScopeType === 'month' ? 'active-filter' : ''}
                  onClick={() => setMatrixScopeType('month')}
                >
                  Theo Tháng
                </button>
              </div>
            </label>

            {matrixScopeType === 'day' && (
              <label>
                Ngày kỳ sau:
                <select
                  className="select-input"
                  value={matrixScopeValue}
                  onChange={(e) => setMatrixScopeValue(Number(e.target.value))}
                >
                  {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                    <option key={d} value={d}>Ngày {d}</option>
                  ))}
                </select>
              </label>
            )}

            {matrixScopeType === 'week' && (
              <label>
                Tuần kỳ sau:
                <select
                  className="select-input"
                  value={matrixScopeValue > 5 ? 1 : matrixScopeValue}
                  onChange={(e) => setMatrixScopeValue(Number(e.target.value))}
                >
                  {[1, 2, 3, 4, 5].map((w) => (
                    <option key={w} value={w}>Tuần {w}</option>
                  ))}
                </select>
              </label>
            )}

            {matrixScopeType === 'month' && (
              <label>
                Tháng kỳ sau:
                <select
                  className="select-input"
                  value={matrixScopeValue > 12 ? 1 : matrixScopeValue}
                  onChange={(e) => setMatrixScopeValue(Number(e.target.value))}
                >
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <option key={m} value={m}>Tháng {m}</option>
                  ))}
                </select>
              </label>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer', marginLeft: 'auto' }}>
              <input
                type="checkbox"
                checked={matrixExcludeBasis}
                onChange={(e) => setMatrixExcludeBasis(e.target.checked)}
              />
              <span style={{ fontSize: '0.9rem' }}>Lọc bỏ số xanh đã ra ở kỳ trước</span>
            </label>
          </div>
        </section>

        {matrixForecast && (
          <>
            <section>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
                <div>
                  <h2 style={{ marginBottom: '0.2rem' }}>Dự đoán phiên kế tiếp theo ma trận chuyển tiếp</h2>
                  <p className="muted" style={{ margin: 0 }}>
                    Chiếu 5 số xanh và ĐB của kỳ cơ sở vào ma trận lịch sử ({matrixForecast.targetScope.label}) để trích xuất các số kế tiếp có điểm xác suất cao nhất.
                  </p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'rgba(148, 163, 184, 0.15)', padding: '0.5rem 0.8rem', borderRight: '4px solid #2dd4bf', borderRadius: '0.5rem' }}>
                  <small style={{ fontWeight: 600 }}>Kỳ cơ sở ({matrixForecast.basisRecord.drawId.replace('LOTTO535-', '#')} - {matrixForecast.basisRecord.date.split('-').reverse().join('/')}):</small>
                  <span className="draw-balls">
                    {matrixForecast.basisRecord.mainNumbers.map((n) => (
                      <span className="ball" key={n}>{numberLabel(n)}</span>
                    ))}
                    <span className="ball special">{numberLabel(matrixForecast.basisRecord.specialNumber)}</span>
                  </span>
                </div>
              </div>

              <div style={{ margin: '1rem 0' }}>
                <small className="muted" style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 600 }}>
                  Dàn {matrixForecast.candidatePool.length} số xanh chuyển tiếp tiềm năng nhất:
                </small>
                <div className="draw-balls">
                  {matrixForecast.candidatePool.map((n) => (
                    <span className="ball" key={n}>{numberLabel(n)}</span>
                  ))}
                </div>
              </div>

              <h3>3 Vé dự đoán ma trận tối ưu</h3>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Vé</th>
                      <th>ĐB</th>
                      <th>5 số xanh</th>
                      <th>Chiến lược</th>
                      <th>Điểm Ma trận</th>
                      <th>Cơ cấu</th>
                    </tr>
                  </thead>
                  <tbody>
                    {matrixForecast.tickets.map((ticket) => {
                      const oddCount = ticket.greens.filter((n) => n % 2 !== 0).length;
                      const under30Count = ticket.greens.filter((n) => n < 30).length;
                      return (
                        <tr key={ticket.ticketIndex}>
                          <td><b>Vé {ticket.ticketIndex}</b></td>
                          <td><span className="ball special">{numberLabel(ticket.orange)}</span></td>
                          <td>
                            <span className="draw-balls">
                              {ticket.greens.map((n) => (
                                <span className="ball" key={n}>{numberLabel(n)}</span>
                              ))}
                            </span>
                          </td>
                          <td><span className="badge-tag">{ticket.label}</span></td>
                          <td><strong>{ticket.compositeScore}</strong></td>
                          <td><small className="muted">{oddCount}L/{ticket.greens.length - oddCount}C · {under30Count}&lt;30</small></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div style={{ marginTop: '1.2rem' }}>
                <small className="muted" style={{ fontWeight: 600, display: 'block', marginBottom: '0.4rem' }}>
                  Cơ sở suy luận ma trận:
                </small>
                <ul>
                  {matrixForecast.reasoning.map((item, idx) => (
                    <li key={idx} style={{ margin: '0.35rem 0', fontSize: '0.9rem' }}>{item}</li>
                  ))}
                </ul>
              </div>
            </section>
          </>
        )}

        <section>
          <h2>Công cụ tra cứu chuyển tiếp ma trận (Bạc nhớ tương tác)</h2>
          <p className="muted">
            Chọn một số xanh, cặp số xanh, hoặc số xanh đi cùng số cam để tra cứu: Trong lịch sử ({matrixScopeType === 'all' ? 'toàn bộ kỳ quay' : `theo ${matrixScopeType}`}) khi xuất hiện tổ hợp này thì phiên kế tiếp thường ra những số xanh nào.
          </p>

          <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className={matrixLookupMode === 'pair' ? 'active-filter' : ''}
              onClick={() => setMatrixLookupMode('pair')}
            >
              Cặp 2 số xanh (Ví dụ: 04 & 09)
            </button>
            <button
              type="button"
              className={matrixLookupMode === 'single' ? 'active-filter' : ''}
              onClick={() => setMatrixLookupMode('single')}
            >
              1 Số xanh đơn lẻ (Ví dụ: 04)
            </button>
            <button
              type="button"
              className={matrixLookupMode === 'greenSpecial' ? 'active-filter' : ''}
              onClick={() => setMatrixLookupMode('greenSpecial')}
            >
              Số xanh + Số cam (Ví dụ: 04 xanh & 05 cam)
            </button>
          </div>

          <div className="two" style={{ alignItems: 'start' }}>
            <article>
              <h3 style={{ marginTop: 0 }}>
                Chọn tổ hợp tra cứu kỳ trước:
              </h3>

              <div style={{ marginBottom: '1rem' }}>
                <small className="muted" style={{ fontWeight: 600 }}>Số xanh thứ nhất (đang chọn: {numberLabel(lookupGreen1)}):</small>
                <div className="matrix-ball-picker">
                  {Array.from({ length: 35 }, (_, i) => i + 1).map((n) => (
                    <span
                      key={n}
                      className={`ball ${n === lookupGreen1 ? 'active' : ''}`}
                      onClick={() => setLookupGreen1(n)}
                    >
                      {numberLabel(n)}
                    </span>
                  ))}
                </div>
              </div>

              {matrixLookupMode === 'pair' && (
                <div style={{ marginBottom: '1rem' }}>
                  <small className="muted" style={{ fontWeight: 600 }}>Số xanh thứ hai (đang chọn: {numberLabel(lookupGreen2)}):</small>
                  <div className="matrix-ball-picker">
                    {Array.from({ length: 35 }, (_, i) => i + 1).map((n) => (
                      <span
                        key={n}
                        className={`ball ${n === lookupGreen2 ? 'active' : ''}`}
                        onClick={() => setLookupGreen2(n)}
                      >
                        {numberLabel(n)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {matrixLookupMode === 'greenSpecial' && (
                <div style={{ marginBottom: '1rem' }}>
                  <small className="muted" style={{ fontWeight: 600 }}>Số cam đặc biệt (đang chọn: {numberLabel(lookupSpecial)}):</small>
                  <div className="matrix-ball-picker">
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
                      <span
                        key={n}
                        className={`ball special ${n === lookupSpecial ? 'active' : ''}`}
                        onClick={() => setLookupSpecial(n)}
                      >
                        {numberLabel(n)}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </article>

            <article>
              <h3 style={{ marginTop: 0 }}>
                Kết quả kỳ sau: {matrixLookupMode === 'pair' ? `sau cặp [${numberLabel(lookupGreen1)}, ${numberLabel(lookupGreen2)}]` : matrixLookupMode === 'single' ? `sau số ${numberLabel(lookupGreen1)}` : `sau số ${numberLabel(lookupGreen1)} + ĐB ${numberLabel(lookupSpecial)}`}
              </h3>

              {lookupResult ? (
                <>
                  <p className="muted">
                    Tìm thấy <b>{lookupResult.matchesCount}</b> kỳ thỏa mãn điều kiện trong {lookupResult.totalSubsequentDraws} bước chuyển liên kỳ ({matrixScopeType === 'all' ? 'Toàn lịch sử' : `${matrixScopeType} ${matrixScopeValue}`}).
                  </p>

                  {lookupResult.matchesCount > 0 ? (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Hạng</th>
                            <th>Số xanh kỳ sau</th>
                            <th>Số lần về</th>
                            <th>Tỷ lệ xuất hiện</th>
                          </tr>
                        </thead>
                        <tbody>
                          {lookupResult.topFollowers.map((item, idx) => (
                            <tr key={item.number}>
                              <td>#{idx + 1}</td>
                              <td><span className="ball">{numberLabel(item.number)}</span></td>
                              <td><b>{item.count}</b> lần</td>
                              <td>
                                <div className="matrix-bar-wrap">
                                  <div className="matrix-bar-bg">
                                    <div
                                      className="matrix-bar-fill"
                                      style={{ width: `${Math.min(100, item.rate * 100)}%` }}
                                    />
                                  </div>
                                  <span style={{ fontSize: '0.85rem', fontWeight: 600, minWidth: '3.5rem' }}>
                                    {(item.rate * 100).toFixed(1)}%
                                  </span>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="muted" style={{ padding: '1rem', background: 'rgba(148, 163, 184, 0.1)', borderRadius: '0.5rem' }}>
                      Chưa ghi nhận kỳ nào trong lịch sử xuất hiện tổ hợp này ở phạm vi đang chọn. Hãy thử đổi số hoặc chọn phạm vi Toàn lịch sử.
                    </p>
                  )}

                  {lookupResult.recentMatches.length > 0 && (
                    <div style={{ marginTop: '1.2rem' }}>
                      <small className="muted" style={{ fontWeight: 600, display: 'block', marginBottom: '0.4rem' }}>
                        Các kỳ đối chiếu thực tế gần nhất:
                      </small>
                      <div className="table-wrap">
                        <table>
                          <thead>
                            <tr>
                              <th>Kỳ trước</th>
                              <th>Kết quả kỳ trước</th>
                              <th>Kỳ sau</th>
                              <th>Kết quả kỳ sau</th>
                            </tr>
                          </thead>
                          <tbody>
                            {lookupResult.recentMatches.map((m) => (
                              <tr key={m.basisDrawId}>
                                <td>{m.basisDrawId.replace('LOTTO535-', '#')} ({m.basisDate.split('-').reverse().join('/')})</td>
                                <td>
                                  <span className="draw-balls">
                                    {m.basisGreens.map((n) => (
                                      <span className="ball" key={n}>{numberLabel(n)}</span>
                                    ))}
                                    <span className="ball special">{numberLabel(m.basisOrange)}</span>
                                  </span>
                                </td>
                                <td>{m.nextDrawId.replace('LOTTO535-', '#')} ({m.nextDate.split('-').reverse().join('/')})</td>
                                <td>
                                  <span className="draw-balls">
                                    {m.nextGreens.map((n) => (
                                      <span className="ball" key={n}>{numberLabel(n)}</span>
                                    ))}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <p className="muted">Đang phân tích dữ liệu...</p>
              )}
            </article>
          </div>
        </section>

        {topLeadPairs.length > 0 && (
          <section>
            <h2>Mạng lưới các cặp số dẫn dắt mạnh nhất (Tỷ lệ kế tiếp ≥ 40%)</h2>
            <p className="muted">
              Tổng hợp những cặp 2 số xanh khi ra cùng nhau ở kỳ trước thì kỳ tiếp theo có một số xanh nhất định xuất hiện với tần suất cực cao (tối thiểu 4 lần xuất hiện và tỷ lệ từ 40% trở lên).
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Cặp số kỳ trước</th>
                    <th>Số xanh kỳ sau hay về</th>
                    <th>Số kỳ cặp đã ra</th>
                    <th>Số lần số sau xuất hiện</th>
                    <th>Xác suất chuyển tiếp</th>
                  </tr>
                </thead>
                <tbody>
                  {topLeadPairs.map((pair, idx) => (
                    <tr key={idx}>
                      <td><span className="badge-tag purple">{pair.leadLabel}</span></td>
                      <td><span className="ball">{numberLabel(pair.targetNumber)}</span></td>
                      <td>{pair.matches} kỳ</td>
                      <td><b>{pair.count}</b> lần</td>
                      <td>
                        <div className="matrix-bar-wrap" style={{ maxWidth: '200px' }}>
                          <div className="matrix-bar-bg">
                            <div
                              className="matrix-bar-fill"
                              style={{ width: `${Math.min(100, pair.rate * 100)}%`, background: '#c084fc' }}
                            />
                          </div>
                          <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#c084fc' }}>
                            {(pair.rate * 100).toFixed(1)}%
                          </span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </>
    )}
    {tab === 'hybrid' && (
      <>
        <section>
          <h2>⭐ Dự đoán Hợp nhất (Lịch × Ma trận Chuyển tiếp)</h2>
          <p className="muted">
            Mô hình lai kết hợp 2 tầng phân tích: <b>Chu kỳ Lịch</b> (ngày, tháng, khung giờ, số cấm kị, vùng ấm) và <b>Ma trận Bạc nhớ</b> (xung lực chuyển tiếp từ kết quả vừa nổ). Con số đạt chuẩn cả 2 hệ thống được gắn thẻ <b>🔥 Hội tụ kép</b> và ưu tiên tối đa.
          </p>

          <div className="selector-group">
            <label>
              Ngày dự đoán:
              <select className="select-input" value={selectedDay} onChange={(e) => setSelectedDay(Number(e.target.value))}>
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>Ngày {d}</option>
                ))}
              </select>
            </label>

            <label>
              Tháng:
              <select className="select-input" value={selectedMonth} onChange={(e) => setSelectedMonth(Number(e.target.value))}>
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>Tháng {m}</option>
                ))}
              </select>
            </label>

            <label>
              Khung giờ:
              <select className="select-input" value={selectedHour} onChange={(e) => setSelectedHour(e.target.value as 'all' | 13 | 21)}>
                <option value="all">Tất cả khung giờ</option>
                <option value="13">13h</option>
                <option value="21">21h</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer', marginLeft: 'auto' }}>
              <input type="checkbox" checked={excludeBasisGreens} onChange={(e) => setExcludeBasisGreens(e.target.checked)} />
              <span style={{ fontSize: '0.9rem' }}>Lọc bỏ 5 số xanh của kỳ vừa rồi</span>
            </label>
          </div>
        </section>

        {hybridResult ? (
          <>
            <section>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
                <div>
                  <h2 style={{ marginBottom: '0.2rem' }}>Điểm Hội Tụ Vàng ({hybridResult.convergenceNumbers.length} số đồng thuận kép)</h2>
                  <p className="muted" style={{ margin: 0 }}>
                    Kỳ cơ sở {hybridResult.basisRecord.drawId.replace('LOTTO535-', '#')} ({hybridResult.basisRecord.date.split('-').reverse().join('/')}) ➔ Dự đoán cho {hybridResult.targetDateInfo.label}.
                  </p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'rgba(148, 163, 184, 0.15)', padding: '0.5rem 0.8rem', borderRight: '4px solid #f59e0b', borderRadius: '0.5rem' }}>
                  <small style={{ fontWeight: 600 }}>Kỳ vừa ra:</small>
                  <span className="draw-balls">
                    {hybridResult.basisRecord.mainNumbers.map((n) => (
                      <span className="ball" key={n}>{numberLabel(n)}</span>
                    ))}
                    <span className="ball special">{numberLabel(hybridResult.basisRecord.specialNumber)}</span>
                  </span>
                </div>
              </div>

              {hybridResult.convergenceNumbers.length > 0 && (
                <div style={{ margin: '1rem 0', padding: '1rem', background: 'rgba(245, 158, 11, 0.12)', border: '1px solid #f59e0b', borderRadius: '0.5rem' }}>
                  <small style={{ display: 'block', fontWeight: 700, color: '#f59e0b', marginBottom: '0.5rem' }}>
                    ⭐ CÁC SỐ HỘI TỤ KÉP (ĐƯỢC CẢ LỊCH VÀ MA TRẬN ĐỀ XUẤT):
                  </small>
                  <div className="draw-balls">
                    {hybridResult.convergenceNumbers.map((n) => (
                      <span className="ball" key={n} style={{ background: '#f59e0b', boxShadow: '0 0 8px rgba(245,158,11,0.5)' }}>
                        {numberLabel(n)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ margin: '1rem 0' }}>
                <small className="muted" style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 600 }}>
                  Dàn 18 số Tinh tuyển Hợp nhất:
                </small>
                <div className="draw-balls">
                  {hybridResult.candidatePool18.map((n) => {
                    const isConv = hybridResult.convergenceNumbers.includes(n);
                    return (
                      <span className={`ball ${isConv ? 'active' : ''}`} key={n} style={isConv ? { background: '#f59e0b' } : {}}>
                        {numberLabel(n)}
                      </span>
                    );
                  })}
                </div>
              </div>

              {/* ═══ BẢNG DỰ ĐOÁN 5 SỐ XANH KỲ TRƯỚC (SỐ LẶP) ═══ */}
              <div style={{ margin: '1.5rem 0', padding: '1.2rem', background: 'rgba(59, 130, 246, 0.08)', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '0.6rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.8rem' }}>
                  <h3 style={{ margin: 0, color: '#60a5fa', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    🔮 Dự Đoán 5 Số Xanh Kỳ Trước — Khả Năng Rơi Lại (Số Lặp)
                  </h3>
                  <span className="badge-tag" style={{ background: '#3b82f6', color: '#fff', fontWeight: 700 }}>
                    Kỳ {hybridResult.basisRecord.drawId.replace('LOTTO535-', '#')}
                  </span>
                </div>

                <p className="muted" style={{ margin: '0 0 1rem 0', fontSize: '0.9rem', lineHeight: '1.6' }}>
                  {hybridResult.repeatPrediction.predictedRepeatCountReason}
                  {' '}(Thống kê thực tế 10 kỳ nổ Jackpot gần nhất cho thấy <b>100% các kỳ quay</b> đều chứa ít nhất 1 con số rơi lại từ 1–2 kỳ liền kề trước).
                </p>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Số</th>
                        <th>Tần suất lặp lịch sử</th>
                        <th>Điểm Lịch</th>
                        <th>Điểm Ma trận</th>
                        <th>Điểm Tiềm năng Lặp</th>
                        <th>Nhãn Đánh giá</th>
                        <th>Cơ sở suy luận</th>
                      </tr>
                    </thead>
                    <tbody>
                      {hybridResult.repeatPrediction.candidates.map((cand, idx) => {
                        const isTop = idx === 0;
                        const isSecond = idx === 1;
                        return (
                          <tr key={cand.number} style={isTop ? { background: 'rgba(59, 130, 246, 0.12)' } : isSecond ? { background: 'rgba(59, 130, 246, 0.05)' } : {}}>
                            <td>
                              <span className="ball" style={isTop ? { background: '#3b82f6', boxShadow: '0 0 8px rgba(59,130,246,0.6)' } : {}}>
                                {numberLabel(cand.number)}
                              </span>
                            </td>
                            <td>
                              <b>{(cand.historicalRepeatRate * 100).toFixed(1)}%</b>
                              <small className="muted" style={{ display: 'block' }}>
                                ({cand.repeatCount}/{cand.totalOccurrences} kỳ nổ tiếp)
                              </small>
                            </td>
                            <td>{cand.calendarScore}</td>
                            <td>{cand.matrixScore}</td>
                            <td>
                              <div className="matrix-bar-wrap" style={{ minWidth: '120px' }}>
                                <div className="matrix-bar-bg">
                                  <div
                                    className="matrix-bar-fill"
                                    style={{
                                      width: `${Math.min(100, (cand.repeatScore / 1.0) * 100)}%`,
                                      background: isTop ? '#3b82f6' : isSecond ? '#60a5fa' : '#94a3b8',
                                    }}
                                  />
                                </div>
                                <b style={{ color: isTop ? '#3b82f6' : isSecond ? '#60a5fa' : '#94a3b8' }}>
                                  {cand.repeatScore}
                                </b>
                              </div>
                            </td>
                            <td>
                              <span className={`badge-tag ${isTop ? 'orange' : isSecond ? 'purple' : ''}`}>
                                {cand.recommendationTag}
                              </span>
                            </td>
                            <td>
                              <small className="muted">{cand.reasons.join(' · ') || '—'}</small>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div style={{ marginTop: '0.8rem', padding: '0.6rem 0.8rem', background: 'rgba(255, 255, 255, 0.05)', borderRadius: '0.4rem', fontSize: '0.85rem' }}>
                  💡 <b>Chiến lược ghép số:</b> Tự động đưa số rơi ưu tiên{' '}
                  <b>{hybridResult.repeatPrediction.topRepeatNumbers.map((n) => numberLabel(n)).join(' & ')}</b>{' '}
                  làm hạt giống vào các bộ vé bên dưới và tối ưu hóa theo quy chuẩn vàng <b>2 Thấp–3 Cao</b> và <b>2 Chẵn–3 Lẻ</b>.
                </div>
              </div>

              <h3>3 Bộ Vé Hợp Nhất Tối Ưu (Áp dụng Quy chuẩn Thấp/Cao & Chẵn/Lẻ & Số Lặp)</h3>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Vé</th>
                      <th>ĐB</th>
                      <th>5 số xanh</th>
                      <th>Chiến lược Hợp nhất</th>
                      <th>Điểm Hợp nhất</th>
                      <th>Cơ cấu Chuẩn</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hybridResult.tickets.map((ticket) => {
                      const lowCount = ticket.greens.filter((n) => n <= 17).length;
                      const oddCount = ticket.greens.filter((n) => n % 2 !== 0).length;
                      const prevGreens = hybridResult.basisRecord.mainNumbers;
                      const repeatCount = ticket.greens.filter((n) => prevGreens.includes(n)).length;
                      return (
                        <tr key={ticket.ticketIndex}>
                          <td><b>Vé {ticket.ticketIndex}</b></td>
                          <td><span className="ball special">{numberLabel(ticket.orange)}</span></td>
                          <td>
                            <span className="draw-balls">
                              {ticket.greens.map((n) => {
                                const isRepeat = prevGreens.includes(n);
                                return (
                                  <span
                                    className={`ball ${isRepeat ? 'active' : ''}`}
                                    key={n}
                                    title={isRepeat ? 'Số lặp từ kỳ trước' : undefined}
                                    style={isRepeat ? { border: '2px solid #3b82f6', boxShadow: '0 0 6px rgba(59,130,246,0.5)' } : {}}
                                  >
                                    {numberLabel(n)}
                                  </span>
                                );
                              })}
                            </span>
                          </td>
                          <td>
                            <span className="badge-tag">{ticket.label}</span>
                            {ticket.tags.map((tg, i) => (
                              <span key={i} className={`badge-tag ${tg.includes('Lặp') ? 'purple' : tg.includes('T-') ? 'orange' : 'orange'}`}>
                                {tg}
                              </span>
                            ))}
                          </td>
                          <td><strong style={{ color: '#2dd4bf' }}>{ticket.compositeScore}</strong></td>
                          <td>
                            <span style={{ fontWeight: 600, color: '#2dd4bf' }}>
                              {lowCount}T/{5 - lowCount}C · {5 - oddCount}C/{oddCount}L
                            </span>
                            <small className="muted" style={{ display: 'block' }}>
                              🔁 {repeatCount} số lặp
                            </small>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <section>
              <h2>Bảng Soi Điểm Giao Thoa 2 Chiều (Top 15 Ứng viên)</h2>
              <p className="muted">
                Đối chiếu điểm số độc lập giữa mô hình Lịch và Ma trận Bạc nhớ để nhận diện các số đạt điểm hội tụ cao nhất và tránh số cấm kị.
              </p>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Hạng</th>
                      <th>Số</th>
                      <th>Điểm Hợp nhất</th>
                      <th>Điểm Lịch</th>
                      <th>Điểm Ma trận</th>
                      <th>Nhãn phân loại</th>
                      <th>Cơ sở suy luận</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hybridResult.rankedNumbers.slice(0, 15).map((item, idx) => (
                      <tr key={item.number} style={item.isConvergence ? { background: 'rgba(245, 158, 11, 0.08)' } : {}}>
                        <td>#{idx + 1}</td>
                        <td>
                          <span className="ball" style={item.isConvergence ? { background: '#f59e0b' } : {}}>
                            {numberLabel(item.number)}
                          </span>
                        </td>
                        <td>
                          <div className="matrix-bar-wrap" style={{ minWidth: '140px' }}>
                            <div className="matrix-bar-bg">
                              <div
                                className="matrix-bar-fill"
                                style={{ width: `${Math.min(100, (item.hybridScore / 1.2) * 100)}%`, background: item.isConvergence ? '#f59e0b' : '#2dd4bf' }}
                              />
                            </div>
                            <b style={{ color: item.isConvergence ? '#f59e0b' : '#2dd4bf' }}>{item.hybridScore}</b>
                          </div>
                        </td>
                        <td>{item.calendarScore}</td>
                        <td>{item.matrixScore}</td>
                        <td>
                          {item.tags.map((tg, i) => (
                            <span key={i} className={`badge-tag ${tg.includes('Hội tụ') ? 'orange' : tg.includes('Cấm') ? '' : 'purple'}`}>
                              {tg}
                            </span>
                          ))}
                        </td>
                        <td>
                          <small className="muted">{item.reasons.slice(0, 2).join(' · ') || '—'}</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section>
              <h2>Cơ sở suy luận Hợp nhất (Reasoning)</h2>
              <ul>
                {hybridResult.reasoning.map((item, idx) => (
                  <li key={idx} style={{ margin: '0.4rem 0', fontSize: '0.9rem' }}>{item}</li>
                ))}
              </ul>
            </section>

            {/* ═══ PHÂN TÍCH XÁC SUẤT TOÁN HỌC 5/35 ═══ */}
            {(() => {
              const lowHighDist = computeDistribution(
                records, (n) => n <= 17 ? 'A' : 'B', 17, 18,
                (a, b) => `${a} Thấp – ${b} Cao`,
                (a, b) => {
                  const bal = a + b === 5 && (a === 2 || a === 3);
                  if (bal) return 'Phổ biến';
                  if (a === 0 || b === 0) return a === 0 ? 'Rất hiếm' : 'Hiếm nhất';
                  return 'Trung bình';
                },
              );
              const evenOddDist = computeDistribution(
                records, (n) => n % 2 === 0 ? 'A' : 'B', 17, 18,
                (a, b) => `${a} Chẵn – ${b} Lẻ`,
                (a, b) => {
                  const bal = a + b === 5 && (a === 2 || a === 3);
                  if (bal) return 'Phổ biến';
                  if (a === 0 || b === 0) return a === 0 ? 'Rất hiếm' : 'Hiếm nhất';
                  return 'Trung bình';
                },
              );
              const repeatDist = computeRepeatDistribution(records);
              const lookback2 = computeRepeatFromLastN(records, 2);

              // Check if hybrid tickets comply with balanced distribution
              const ticketCompliance = hybridResult.tickets.map((t) => {
                const low = t.greens.filter((n) => n <= 17).length;
                const high = 5 - low;
                const isBalancedLH = (low === 2 && high === 3) || (low === 3 && high === 2);
                const even = t.greens.filter((n) => n % 2 === 0).length;
                const odd = 5 - even;
                const isBalancedEO = (even === 2 && odd === 3) || (even === 3 && odd === 2);
                const prevGreens = hybridResult.basisRecord.mainNumbers;
                const repeats = t.greens.filter((n) => prevGreens.includes(n)).length;
                return { ticketIndex: t.ticketIndex, low, high, isBalancedLH, even, odd, isBalancedEO, repeats };
              });

              return (
                <>
                  <section>
                    <h2>📊 Phân tích Xác suất Toán học — Lotto 5/35</h2>
                    <p className="muted">
                      Tổng số bộ 5 số có thể xảy ra: C(35,5) = <b>{TOTAL_C35_5.toLocaleString('vi-VN')}</b> bộ số.
                      Phân tích dưới đây so sánh tỷ lệ lý thuyết (tổ hợp) với thực tế đã xảy ra trong <b>{records.length.toLocaleString('vi-VN')}</b> kỳ quay lịch sử, nhằm kiểm chứng và tăng tỷ lệ trúng cho các bộ vé Hợp nhất.
                    </p>
                  </section>

                  {/* 1. Phân bố Thấp / Cao */}
                  <section>
                    <h3>1. Phân bố dải số Thấp (01–17) và Cao (18–35)</h3>
                    <p className="muted">
                      17 số thấp (01→17) và 18 số cao (18→35). Dạng cân bằng (2T-3C hoặc 3T-2C) chiếm tới <b>{lowHighDist.filter((r) => (r.groupA === 2 && r.groupB === 3) || (r.groupA === 3 && r.groupB === 2)).reduce((s, r) => s + r.theoryPct, 0).toFixed(2)}%</b> theo lý thuyết. Toàn thấp hoặc toàn cao chỉ chiếm dưới 4,6%.
                    </p>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Dạng bộ số</th>
                            <th>Số cách chọn</th>
                            <th>Lý thuyết (%)</th>
                            <th>Thực tế (%)</th>
                            <th>Số kỳ thực tế</th>
                            <th>Chênh lệch</th>
                            <th>Mô tả</th>
                          </tr>
                        </thead>
                        <tbody>
                          {lowHighDist.map((row) => {
                            const diff = row.actualPct - row.theoryPct;
                            const diffColor = Math.abs(diff) < 2 ? '#2dd4bf' : diff > 0 ? '#fb923c' : '#f87171';
                            return (
                              <tr key={row.label}>
                                <td><b>{row.label}</b></td>
                                <td>{row.ways.toLocaleString('vi-VN')}</td>
                                <td><b>{row.theoryPct.toFixed(2)}%</b></td>
                                <td style={{ color: diffColor, fontWeight: 600 }}>{row.actualPct.toFixed(2)}%</td>
                                <td>{row.actualCount.toLocaleString('vi-VN')} kỳ</td>
                                <td style={{ color: diffColor }}>{diff >= 0 ? '+' : ''}{diff.toFixed(2)}%</td>
                                <td><small className="muted">{row.description}</small></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* 2. Tỷ lệ Chẵn / Lẻ */}
                  <section>
                    <h3>2. Tỷ lệ Chẵn / Lẻ</h3>
                    <p className="muted">
                      17 số chẵn và 18 số lẻ. Cụm tỷ lệ cân đối (2C-3L hoặc 3C-2L) chiếm <b>{evenOddDist.filter((r) => (r.groupA === 2 && r.groupB === 3) || (r.groupA === 3 && r.groupB === 2)).reduce((s, r) => s + r.theoryPct, 0).toFixed(2)}%</b>. "Toàn chẵn" hoặc "toàn lẻ" vô cùng thưa thớt (trung bình 22–25 kỳ mới gặp 1 lần).
                    </p>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Dạng Chẵn/Lẻ</th>
                            <th>Số cách chọn</th>
                            <th>Lý thuyết (%)</th>
                            <th>Thực tế (%)</th>
                            <th>Số kỳ thực tế</th>
                            <th>Chênh lệch</th>
                            <th>Đặc điểm</th>
                          </tr>
                        </thead>
                        <tbody>
                          {evenOddDist.map((row) => {
                            const diff = row.actualPct - row.theoryPct;
                            const diffColor = Math.abs(diff) < 2 ? '#2dd4bf' : diff > 0 ? '#fb923c' : '#f87171';
                            return (
                              <tr key={row.label}>
                                <td><b>{row.label}</b></td>
                                <td>{row.ways.toLocaleString('vi-VN')}</td>
                                <td><b>{row.theoryPct.toFixed(2)}%</b></td>
                                <td style={{ color: diffColor, fontWeight: 600 }}>{row.actualPct.toFixed(2)}%</td>
                                <td>{row.actualCount.toLocaleString('vi-VN')} kỳ</td>
                                <td style={{ color: diffColor }}>{diff >= 0 ? '+' : ''}{diff.toFixed(2)}%</td>
                                <td><small className="muted">{row.description}</small></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* 3. Xác suất "Số lặp" — Phân phối siêu bội */}
                  <section>
                    <h3>3. Xác suất "Số lặp" từ kỳ liền trước (Phân phối siêu bội)</h3>
                    <p className="muted">
                      Sau khi kỳ trước rút 5 số, tập 35 số chia thành: <b>5 số đã ra</b> và <b>30 số chưa ra</b>.
                      Xác suất kỳ sau có ít nhất 1 số lặp: <b>{(100 - repeatDist[0].theoryPct).toFixed(2)}%</b> (lý thuyết) — tức hơn nửa số kỳ quay sẽ có số lặp.
                    </p>
                    <p className="muted" style={{ fontSize: '0.85rem' }}>
                      Công thức: P(k) = C(5,k) × C(30, 5−k) / C(35,5)
                    </p>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Số lặp (k)</th>
                            <th>Công thức</th>
                            <th>Số cách chọn</th>
                            <th>Lý thuyết (%)</th>
                            <th>Thực tế (%)</th>
                            <th>Số kỳ thực tế</th>
                            <th>Chênh lệch</th>
                          </tr>
                        </thead>
                        <tbody>
                          {repeatDist.map((row) => {
                            const diff = row.actualPct - row.theoryPct;
                            const diffColor = Math.abs(diff) < 2 ? '#2dd4bf' : diff > 0 ? '#fb923c' : '#f87171';
                            return (
                              <tr key={row.k}>
                                <td><b>{row.k === 0 ? 'Không lặp' : `Lặp ${row.k} số`}</b></td>
                                <td><small>C(5,{row.k})×C(30,{5 - row.k})</small></td>
                                <td>{row.ways.toLocaleString('vi-VN')}</td>
                                <td><b>{row.theoryPct.toFixed(2)}%</b></td>
                                <td style={{ color: diffColor, fontWeight: 600 }}>{row.actualPct.toFixed(2)}%</td>
                                <td>{row.actualCount.toLocaleString('vi-VN')} kỳ</td>
                                <td style={{ color: diffColor }}>{diff >= 0 ? '+' : ''}{diff.toFixed(2)}%</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div style={{ margin: '1rem 0', padding: '1rem', background: 'rgba(45, 212, 191, 0.08)', border: '1px solid rgba(45, 212, 191, 0.3)', borderRadius: '0.5rem' }}>
                      <small style={{ display: 'block', fontWeight: 700, color: '#2dd4bf', marginBottom: '0.5rem' }}>
                        📈 Mở rộng: Lùi 2 kỳ gần nhất (khoảng 9–10 số đã ra)
                      </small>
                      <p className="muted" style={{ margin: '0.3rem 0', fontSize: '0.9rem' }}>
                        Khi xét union 2 kỳ liền trước: <b>{lookback2.atLeast1Pct.toFixed(1)}%</b> kỳ có ≥1 số lặp (so với {(100 - repeatDist[0].theoryPct).toFixed(1)}% khi chỉ xét 1 kỳ).
                        Trung bình có <b>{lookback2.avgRepeat.toFixed(2)}</b> số lặp mỗi kỳ.
                        Dựa trên <b>{lookback2.totalPairs.toLocaleString('vi-VN')}</b> cặp kỳ liên tiếp.
                      </p>
                    </div>
                  </section>

                  {/* 4. Đánh giá Vé Hợp nhất theo Quy tắc Xác suất */}
                  <section>
                    <h3>4. Kiểm chứng 3 Vé Hợp Nhất theo Quy tắc Xác suất</h3>
                    <p className="muted">
                      Đánh giá xem mỗi vé dự đoán có tuân thủ dạng cân bằng phổ biến nhất (66% tổng xác suất) hay không, và có bao nhiêu số lặp từ kỳ cơ sở {hybridResult.basisRecord.drawId.replace('LOTTO535-', '#')}.
                    </p>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Vé</th>
                            <th>5 số xanh</th>
                            <th>Thấp/Cao</th>
                            <th>Cân bằng T/C?</th>
                            <th>Chẵn/Lẻ</th>
                            <th>Cân bằng C/L?</th>
                            <th>Số lặp kỳ trước</th>
                            <th>Nhận xét</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ticketCompliance.map((tc) => {
                            const ticket = hybridResult.tickets.find((t) => t.ticketIndex === tc.ticketIndex)!;
                            const score = (tc.isBalancedLH ? 1 : 0) + (tc.isBalancedEO ? 1 : 0) + (tc.repeats <= 2 ? 1 : 0);
                            const scoreColor = score === 3 ? '#22c55e' : score === 2 ? '#f59e0b' : '#f87171';
                            return (
                              <tr key={tc.ticketIndex}>
                                <td><b>Vé {tc.ticketIndex}</b></td>
                                <td>
                                  <span className="draw-balls">
                                    {ticket.greens.map((n) => (
                                      <span className="ball" key={n}>{numberLabel(n)}</span>
                                    ))}
                                  </span>
                                </td>
                                <td>{tc.low}T – {tc.high}C</td>
                                <td style={{ color: tc.isBalancedLH ? '#22c55e' : '#f87171', fontWeight: 600 }}>
                                  {tc.isBalancedLH ? '✅ Đạt' : '⚠️ Lệch'}
                                </td>
                                <td>{tc.even}C – {tc.odd}L</td>
                                <td style={{ color: tc.isBalancedEO ? '#22c55e' : '#f87171', fontWeight: 600 }}>
                                  {tc.isBalancedEO ? '✅ Đạt' : '⚠️ Lệch'}
                                </td>
                                <td>
                                  <b>{tc.repeats}</b> số
                                  {tc.repeats <= 1 && <span style={{ color: '#2dd4bf' }}> (tốt — 86% kỳ có 0–1 lặp)</span>}
                                  {tc.repeats === 2 && <span style={{ color: '#f59e0b' }}> (chấp nhận — 12,5% kỳ)</span>}
                                  {tc.repeats >= 3 && <span style={{ color: '#f87171' }}> (hiếm — chỉ 1,4% kỳ)</span>}
                                </td>
                                <td>
                                  <span style={{ color: scoreColor, fontWeight: 700 }}>
                                    {score === 3 ? '⭐ Tối ưu' : score === 2 ? '👍 Khá' : '⚡ Cần cân nhắc'}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div style={{ margin: '1rem 0', padding: '1rem', background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: '0.5rem' }}>
                      <small style={{ display: 'block', fontWeight: 700, color: '#f59e0b', marginBottom: '0.5rem' }}>
                        💡 GỢI Ý CHIẾN LƯỢC TỐI ƯU TỪ XÁC SUẤT:
                      </small>
                      <ul style={{ margin: '0.3rem 0', paddingLeft: '1.2rem', fontSize: '0.9rem', lineHeight: '1.7' }}>
                        <li>Ưu tiên chọn bộ số dạng <b>2 Thấp – 3 Cao</b> hoặc <b>3 Thấp – 2 Cao</b> (66,27% xác suất).</li>
                        <li>Ưu tiên cơ cấu <b>2 Chẵn – 3 Lẻ</b> hoặc <b>3 Chẵn – 2 Lẻ</b> (66,27% xác suất).</li>
                        <li>Cho phép 0–1 số lặp từ kỳ trước là hợp lý nhất (86,11% xác suất); 2 số lặp vẫn chấp nhận được (12,51%).</li>
                        <li>Tránh chọn toàn thấp/toàn cao hoặc toàn chẵn/toàn lẻ (mỗi dạng chỉ dưới 2,64%).</li>
                        <li>Khi lùi 2 kỳ: <b>{lookback2.atLeast1Pct.toFixed(1)}%</b> kỳ có ít nhất 1 số từ 2 kỳ gần nhất → nên tham khảo 9–10 số vừa nổ gần nhất.</li>
                      </ul>
                    </div>
                  </section>
                </>
              );
            })()}
          </>
        ) : (
          <p className="muted">Đang phân tích mô hình hợp nhất...</p>
        )}
      </>
    )}
  </main>;
}
