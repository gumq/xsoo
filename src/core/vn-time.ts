import type { EventRecord } from './domain';

export interface VnDateParts {
  date: string; // YYYY-MM-DD in Asia/Ho_Chi_Minh
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  week: 1 | 2 | 3 | 4 | 5;
}

export interface TargetDrawSlot {
  targetDate: string; // YYYY-MM-DD
  targetHour: 13 | 21;
  targetDay: number;
  targetMonth: number;
  targetWeek: 1 | 2 | 3 | 4 | 5;
  targetDrawId: string;
  basisRecord: EventRecord | null;
}

const VN_TZ = 'Asia/Ho_Chi_Minh';

export function getWeekOfMonth(day: number): 1 | 2 | 3 | 4 | 5 {
  if (day <= 7) return 1;
  if (day <= 14) return 2;
  if (day <= 21) return 3;
  if (day <= 28) return 4;
  return 5;
}

export function getVnDateParts(now = new Date()): VnDateParts {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: VN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '00';
  const year = Number(pick('year'));
  const month = Number(pick('month'));
  const day = Number(pick('day'));
  const rawHour = Number(pick('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(pick('minute'));
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { date, year, month, day, hour, minute, week: getWeekOfMonth(day) };
}

export function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function formatVnDate(isoDate: string): string {
  const [year, month, day] = isoDate.slice(0, 10).split('-');
  if (!year || !month || !day) return isoDate;
  return `${day}/${month}/${year}`;
}

export function formatVnDateTime(isoTimestamp: string): string {
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return isoTimestamp;
  const vn = getVnDateParts(dt);
  return `${formatVnDate(vn.date)} ${String(vn.hour).padStart(2, '0')}:${String(vn.minute).padStart(2, '0')}`;
}

export function recordDrawHour(record: Pick<EventRecord, 'timestamp'>): 13 | 21 {
  const hour = Number(record.timestamp.slice(11, 13));
  return hour >= 17 ? 21 : 13;
}

export function snapshotKey(targetDate: string, targetHour: 13 | 21): string {
  return `${targetDate}-${targetHour}`;
}

function estimateNextDrawId(
  records: readonly EventRecord[],
  targetDate: string,
  targetHour: 13 | 21,
): string {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const latest = sorted.at(-1);
  if (!latest) return 'LOTTO535-00001';
  const match = latest.drawId.match(/(\d+)$/);
  if (!match) return `${latest.drawId}+1`;
  const width = match[1].length;
  const prefix = latest.drawId.slice(0, latest.drawId.length - width);
  const latestNum = Number(match[1]);

  const latestHour = recordDrawHour(latest);
  const dayDiff = Math.round(
    (new Date(`${targetDate}T00:00:00Z`).getTime() - new Date(`${latest.date}T00:00:00Z`).getTime()) /
      86_400_000,
  );
  const slotOffset = dayDiff * 2 + (targetHour === 21 ? 1 : 0) - (latestHour === 21 ? 1 : 0);
  const step = slotOffset > 0 ? slotOffset : 1;
  return `${prefix}${String(latestNum + step).padStart(width, '0')}`;
}

export function buildTargetSlot(
  targetDate: string,
  targetHour: 13 | 21,
  records: readonly EventRecord[],
): TargetDrawSlot {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const targetStamp = `${targetDate}T${String(targetHour).padStart(2, '0')}:00:00.000Z`;
  const prior = sorted.filter((record) => record.timestamp < targetStamp);
  const basisRecord = prior.at(-1) ?? sorted.at(-1) ?? null;
  const [, monthStr, dayStr] = targetDate.split('-');
  const targetMonth = Number(monthStr);
  const targetDay = Number(dayStr);

  return {
    targetDate,
    targetHour,
    targetDay,
    targetMonth,
    targetWeek: getWeekOfMonth(targetDay),
    targetDrawId: estimateNextDrawId(prior.length ? prior : sorted, targetDate, targetHour),
    basisRecord,
  };
}

export function resolveNextTargetDraw(
  records: readonly EventRecord[],
  now = new Date(),
): TargetDrawSlot {
  const vn = getVnDateParts(now);
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const hasDraw = (date: string, hour: 13 | 21) =>
    sorted.some((record) => record.date === date && recordDrawHour(record) === hour);

  // If before 13:05 VN and today's 13h draw isn't recorded yet, target today's 13h.
  if (vn.hour < 13 || (vn.hour === 13 && vn.minute < 5)) {
    if (!hasDraw(vn.date, 13)) return buildTargetSlot(vn.date, 13, sorted);
    return buildTargetSlot(vn.date, 21, sorted);
  }
  // If before 21:05 VN and today's 21h draw isn't recorded yet, target today's 21h.
  if (vn.hour < 21 || (vn.hour === 21 && vn.minute < 5)) {
    if (!hasDraw(vn.date, 21)) return buildTargetSlot(vn.date, 21, sorted);
    return buildTargetSlot(addDaysToIsoDate(vn.date, 1), 13, sorted);
  }
  // After 21:05 VN, target tomorrow's 13h draw.
  return buildTargetSlot(addDaysToIsoDate(vn.date, 1), 13, sorted);
}
