import type { MetaLearningReport, PredictionSnapshot } from '../core/domain';
import { formatVnDate } from '../core/vn-time';
import { getEnv } from './env';

export interface TelegramSendResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

export interface TelegramNotifierAdapter {
  isConfigured(): boolean;
  sendMessage(htmlText: string): Promise<TelegramSendResult>;
}

const pad2 = (value: number) => String(value).padStart(2, '0');
const fmtBalls = (nums: readonly number[]) => nums.map(pad2).join(' - ');
const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const signalLabel = (quality: MetaLearningReport['signalQuality']) => {
  if (quality === 'strong') return '🟢 Tín hiệu rõ';
  if (quality === 'moderate') return '🟡 Tín hiệu trung bình';
  return '⚪ Tín hiệu nhiễu (sát ngẫu nhiên)';
};

export function isTelegramConfigured(): boolean {
  return Boolean(getEnv('TELEGRAM_BOT_TOKEN') && getEnv('TELEGRAM_CHAT_ID'));
}

export async function sendTelegramMessage(htmlText: string): Promise<TelegramSendResult> {
  const token = getEnv('TELEGRAM_BOT_TOKEN');
  const chatId = getEnv('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    return {
      ok: false,
      skipped: true,
      error: 'Thiếu biến môi trường TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID.',
    };
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      return { ok: false, error: `Telegram HTTP ${response.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export class DefaultTelegramNotifier implements TelegramNotifierAdapter {
  public isConfigured(): boolean {
    return isTelegramConfigured();
  }

  public sendMessage(htmlText: string): Promise<TelegramSendResult> {
    return sendTelegramMessage(htmlText);
  }
}

export function formatPredictionTelegramMessage(
  snapshot: PredictionSnapshot,
  report: MetaLearningReport,
): string {
  const slotLabel = `${pad2(snapshot.targetHour)}h00`;
  const dateLabel = formatVnDate(snapshot.targetDate);
  const drawLabel = snapshot.expectedDrawId.replace('LOTTO535-', '#');
  const basisLabel = snapshot.basisDrawId ? snapshot.basisDrawId.replace('LOTTO535-', '#') : '—';
  const basisBalls = snapshot.basisGreens.length
    ? `[${fmtBalls(snapshot.basisGreens)}] | ĐB ${pad2(snapshot.basisOrange ?? 0)}`
    : 'Chưa có';

  const ticketsLines = snapshot.coverageTickets
    .map(
      (ticket, index) =>
        `  • Vé ${index + 1}: <b>${fmtBalls(ticket.greens)}</b> | ĐB <b>${pad2(ticket.orange)}</b>`,
    )
    .join('\n');

  const greenLeader = [...report.modelPerformances].sort(
    (a, b) => b.greenWeight - a.greenWeight,
  )[0];
  const orangeLeader = [...report.modelPerformances].sort(
    (a, b) => b.orangeWeight - a.orangeWeight,
  )[0];

  const pool12 = snapshot.shortlist12Greens ?? report.shortlist12Greens ?? [];
  const top3Oranges = snapshot.top3Oranges ?? report.top3Oranges ?? [];
  const coreAnchors = report.coreAnchors ?? [];
  const excluded7d =
    snapshot.excluded7DayNumbers ?? report.sevenDayFilter?.excludedZeroNumbers ?? [];
  const priority7d =
    snapshot.priority7DayWatchlist ?? report.sevenDayFilter?.priorityWatchlist ?? [];

  const noteLines = report.playbookNotes
    .slice(0, 3)
    .map((note) => `  • <i>${escapeHtml(note.title)}</i>`)
    .join('\n');

  return [
    `🎯 <b>DỰ ĐOÁN LOTTO 5/35 — KỲ ${slotLabel}</b>`,
    `📅 Ngày: <b>${dateLabel}</b> · Kỳ dự kiến: <b>${drawLabel}</b>`,
    `🔎 Kỳ cơ sở: ${basisLabel} → ${basisBalls}`,
    `📡 Độ rõ tín hiệu 30 ngày: ${signalLabel(snapshot.signalQuality)}`,
    '',
    `🚫 <b>Loại 7 ngày (0 lần - ${excluded7d.length} số):</b> ${excluded7d.length ? fmtBalls(excluded7d) : 'Không có'}`,
    `🔥 <b>Tầm ngắm 7 ngày (Ấm + Nóng - ${priority7d.length} số):</b> ${fmtBalls(priority7d)}`,
    '',
    `🎯 <b>DÀN RÚT GỌN 12 XANH + TOP 3 ĐB:</b>`,
    `  🟢 12 xanh: <b>${fmtBalls(pool12)}</b>`,
    coreAnchors.length ? `  🔑 Trục lõi: <b>${fmtBalls(coreAnchors)}</b>` : '',
    `  🟠 Top 3 ĐB: <b>${fmtBalls(top3Oranges)}</b>`,
    `  <i>(30 ngày qua: Dàn 12 đạt ≥3 xanh ${(report.metaSummary.pool12AtLeast3Rate * 100).toFixed(1)}% · Top 3 ĐB ${(report.metaSummary.top3OrangeHitRate * 100).toFixed(1)}%)</i>`,
    '',
    `⭐ <b>BỘ CHỐT CHÍNH (Meta-Ensemble):</b>`,
    `  🟢 Xanh: <b>${fmtBalls(snapshot.primaryPick.greens)}</b>`,
    `  🟠 ĐB: <b>${pad2(snapshot.primaryPick.orange)}</b>`,
    '',
    `🎟 <b>3 VÉ XOAY TRỤC (Core-Wheel tối ưu 3 xanh + 1 cam):</b>`,
    ticketsLines,
    '',
    `📊 <b>Chuyên gia dẫn đầu 30 ngày (${report.modelPerformances.length} thuật toán):</b>`,
    greenLeader
      ? `  • Số xanh: ${escapeHtml(greenLeader.label)} — <b>${(greenLeader.greenWeight * 100).toFixed(1)}%</b> (TB ${greenLeader.averageGreenHits.toFixed(2)} xanh)`
      : '',
    orangeLeader
      ? `  • ĐB cam: ${escapeHtml(orangeLeader.label)} — <b>${(orangeLeader.orangeWeight * 100).toFixed(1)}%</b> (${(orangeLeader.orangeHitRate * 100).toFixed(1)}% ĐB)`
      : '',
    '',
    `📝 <b>Lưu ý kỳ này:</b>`,
    noteLines,
    '',
    `<i>⏰ Hệ thống sẽ tự đối chiếu kết quả lúc ${snapshot.targetHour === 13 ? '13h10' : '21h11'}. Dữ liệu thống kê mang tính tham khảo.</i>`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

export function formatComparisonTelegramMessage(
  snapshot: PredictionSnapshot,
  updatedReport?: MetaLearningReport,
): string {
  const ev = snapshot.evaluation;
  if (!ev) {
    return formatPendingDrawTelegramMessage(snapshot.targetDate, snapshot.targetHour, snapshot);
  }

  const slotLabel = `${pad2(snapshot.targetHour)}h00`;
  const dateLabel = formatVnDate(snapshot.targetDate);
  const drawLabel = ev.actualDrawId.replace('LOTTO535-', '#');
  const lockLabel = snapshot.scheduledSlot === '08:00'
    ? '08h00'
    : snapshot.scheduledSlot === '17:00'
      ? '17h00'
      : 'chốt tay';

  const ticketLines = ev.ticketResults
    .map((res) => {
      const ticket = snapshot.coverageTickets[res.ticketIndex - 1];
      const orangeMark = res.orangeHit ? '✅' : '❌';
      const matchedText = res.matchedGreens.length ? fmtBalls(res.matchedGreens) : '—';
      return `  • Vé ${res.ticketIndex}: <b>${res.greenHits}/5</b> xanh (${matchedText}) · ĐB ${pad2(ticket?.orange ?? 0)} ${orangeMark}`;
    })
    .join('\n');

  const sortedModels = [...ev.modelResults].sort(
    (a, b) => b.greenHits + (b.orangeHit ? 2 : 0) - (a.greenHits + (a.orangeHit ? 2 : 0)),
  );
  const modelLines = sortedModels
    .map((m, idx) => {
      const crown = idx === 0 ? '🏆 ' : '  ';
      return `${crown}${escapeHtml(m.label)}: <b>${m.greenHits}/5</b> xanh · ĐB ${m.orangeHit ? '✅' : '❌'}`;
    })
    .join('\n');

  const matchedLabel = ev.matchedGreens.length ? fmtBalls(ev.matchedGreens) : 'Không trúng';
  const missedLabel = ev.missedGreens.length ? fmtBalls(ev.missedGreens) : 'Không sai';

  const pool12Hits = ev.shortlist12Hits ?? ev.coverageTotalGreenHits;
  const pool12MatchedText = ev.shortlist12Matched?.length ? fmtBalls(ev.shortlist12Matched) : '—';
  const pool12Flag = pool12Hits >= 3 ? ' 🔥 ĐẠT MỤC TIÊU ≥3 XANH' : '';
  const top3OrangeHit = ev.top3OrangeHit ?? ev.coverageOrangeHit;

  const learningLine = updatedReport
    ? [
        '',
        `🧠 <b>Cập nhật tự học 30 ngày (${updatedReport.evaluatedDraws} kỳ):</b>`,
        `  • Dàn 12 xanh TB: <b>${updatedReport.metaSummary.pool12AvgHits.toFixed(2)}</b>/5 (≥3 xanh: ${(updatedReport.metaSummary.pool12AtLeast3Rate * 100).toFixed(1)}% vs mốc ${(updatedReport.metaSummary.pool12BaselineAtLeast3Rate * 100).toFixed(1)}%)`,
        `  • Top 3 ĐB: <b>${(updatedReport.metaSummary.top3OrangeHitRate * 100).toFixed(1)}%</b> (mốc 25.0%) · TB vé chính: <b>${updatedReport.metaSummary.averageGreenHits.toFixed(2)}</b> xanh/kỳ`,
      ].join('\n')
    : '';

  return [
    `📊 <b>ĐỐI CHIẾU KẾT QUẢ LOTTO 5/35 — KỲ ${slotLabel}</b>`,
    `📅 Ngày: <b>${dateLabel}</b> · Kỳ thực tế: <b>${drawLabel}</b>`,
    `🏁 <b>Thực tế:</b> <b>${fmtBalls(ev.actualGreens)}</b> | ĐB <b>${pad2(ev.actualOrange)}</b>`,
    '',
    `🎯 <b>Dàn 12 xanh:</b> trúng <b>${pool12Hits}/5</b> (${pool12MatchedText})${pool12Flag}`,
    `🟠 <b>Top 3 ĐB:</b> ${top3OrangeHit ? '<b>✅ ĐÚNG</b>' : '❌ Trượt'}`,
    '',
    `⭐ <b>Bộ chốt chính (${lockLabel}):</b> ${fmtBalls(snapshot.primaryPick.greens)} | ĐB ${pad2(snapshot.primaryPick.orange)}`,
    `  ✅ Trúng: <b>${ev.greenHits}/5</b> xanh (${matchedLabel})`,
    `  ❌ Trượt: ${missedLabel}`,
    `  🟠 ĐB cam: ${ev.orangeHit ? '<b>✅ ĐÚNG</b>' : '❌ Chưa trúng'}`,
    '',
    `🎟 <b>3 vé Xoay Trục (Core-Wheel):</b> tổng phủ <b>${ev.coverageTotalGreenHits}/5</b> xanh · ĐB ${ev.coverageOrangeHit ? '✅ Có vé trúng' : '❌ Trượt'}`,
    ticketLines,
    '',
    `🔎 <b>Kết quả từng tab riêng lẻ kỳ này:</b>`,
    modelLines,
    learningLine,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function formatPendingDrawTelegramMessage(
  targetDate: string,
  targetHour: 13 | 21,
  snapshot: PredictionSnapshot | null,
): string {
  const slotLabel = `${pad2(targetHour)}h00`;
  const dateLabel = formatVnDate(targetDate);
  const pickText = snapshot
    ? `\nBộ đã chốt: <b>${fmtBalls(snapshot.primaryPick.greens)}</b> | ĐB <b>${pad2(snapshot.primaryPick.orange)}</b>`
    : '';
  return [
    `⏳ <b>CHƯA CÓ KẾT QUẢ KỲ ${slotLabel} (${dateLabel})</b>`,
    `Nguồn kết quả trực tuyến chưa cập nhật kỳ quay này sau các lần thử tự động.`,
    `Snapshot vẫn được giữ ở trạng thái chờ và sẽ tự đối chiếu ngay khi có dữ liệu mới (trên web hoặc lần chạy kế tiếp).${pickText}`,
  ].join('\n');
}
