import { useEffect, useMemo, useState } from 'react';
import * as echarts from 'echarts';
import type { MetaLearningReport, PredictionSnapshot } from '../core/domain';
import { formatVnDate, formatVnDateTime } from '../core/vn-time';

const pad2 = (value: number) => String(value).padStart(2, '0');

function MiniChart({ options }: { options: echarts.EChartsOption }) {
  const ref = useMemo(() => ({ current: null as HTMLDivElement | null }), []);
  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current);
    chart.setOption(options);
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [options, ref]);
  return <div className="chart" ref={(node) => { ref.current = node; }} />;
}

export interface MetaAdvisorTabProps {
  report: MetaLearningReport;
  snapshots: PredictionSnapshot[];
  automationStatus?: { telegramConfigured: boolean; schedule: string[] };
  onSnapshotsUpdated?: (snapshots: PredictionSnapshot[]) => void;
}

const signalBadge = (quality: MetaLearningReport['signalQuality']) => {
  if (quality === 'strong') return { text: 'Tín hiệu rõ', cls: 'signal-strong' };
  if (quality === 'moderate') return { text: 'Tín hiệu trung bình', cls: 'signal-moderate' };
  return { text: 'Đang nhiễu · sát ngẫu nhiên', cls: 'signal-noisy' };
};

const trendBadge = (trend: 'hot' | 'steady' | 'cooling') => {
  if (trend === 'hot') return { text: '🔥 Đang nóng', cls: 'trend-hot' };
  if (trend === 'cooling') return { text: '❄️ Giảm nhịp', cls: 'trend-cooling' };
  return { text: '⚖️ Ổn định', cls: 'trend-steady' };
};

export default function MetaAdvisorTab({
  report,
  snapshots,
  automationStatus,
  onSnapshotsUpdated,
}: MetaAdvisorTabProps) {
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const badge = signalBadge(report.signalQuality);

  const greenSupportMap = useMemo(() => {
    const map = new Map<number, string[]>();
    report.rankedGreens.forEach((item) => map.set(item.number, item.supportingModels));
    return map;
  }, [report.rankedGreens]);

  const perfChartOptions: echarts.EChartsOption = useMemo(() => {
    const models = report.modelPerformances;
    return {
      tooltip: { trigger: 'axis' },
      legend: { data: ['Trọng số tự học (%)', 'TB số xanh trúng / kỳ'] },
      grid: { left: 48, right: 48, bottom: 72, top: 40 },
      xAxis: {
        type: 'category',
        data: models.map((m) => m.label),
        axisLabel: { rotate: 18, interval: 0, fontSize: 11 },
      },
      yAxis: [
        { type: 'value', name: 'Trọng số %' },
        { type: 'value', name: 'Xanh / kỳ' },
      ],
      series: [
        {
          name: 'Trọng số tự học (%)',
          type: 'bar',
          data: models.map((m) => Number((m.weight * 100).toFixed(1))),
          itemStyle: { color: '#2dd4bf' },
        },
        {
          name: 'TB số xanh trúng / kỳ',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          data: models.map((m) => Number(m.averageGreenHits.toFixed(2))),
          itemStyle: { color: '#fb923c' },
          lineStyle: { width: 3 },
        },
      ],
    };
  }, [report.modelPerformances]);

  const runAutomationAction = async (
    action: 'predict' | 'check' | 'test-telegram',
    label: string,
  ) => {
    setActionBusy(action);
    setActionMessage(null);
    try {
      const response = await fetch('/api/automation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          targetHour: action === 'predict' ? report.targetSlot.hour : undefined,
          forceNotify: action === 'predict' || action === 'check',
        }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
        foundActual?: boolean;
        telegram?: { ok: boolean; skipped?: boolean; error?: string };
      };
      if (!response.ok) {
        setActionMessage({
          ok: false,
          text: `${label} thất bại: ${data.error ?? `HTTP ${response.status}`}`,
        });
      } else {
        const tgNote = data.telegram?.ok
          ? 'Đã gửi Telegram ✓'
          : data.telegram?.error
            ? `Telegram: ${data.telegram.error}`
            : 'Chưa gửi Telegram';
        const extra =
          action === 'check'
            ? data.foundActual
              ? ' Đã đối chiếu với kết quả thực tế.'
              : ' Chưa có kết quả thực tế trên nguồn trực tuyến.'
            : '';
        setActionMessage({ ok: true, text: `${label} xong.${extra} (${tgNote})` });
      }
      // Refresh snapshot ledger
      const listRes = await fetch('/api/automation', { cache: 'no-store' });
      if (listRes.ok) {
        const listData = (await listRes.json()) as { snapshots?: PredictionSnapshot[] };
        if (listData.snapshots && onSnapshotsUpdated) {
          onSnapshotsUpdated(listData.snapshots);
        }
      }
    } catch (error) {
      setActionMessage({
        ok: false,
        text: `Không gọi được API /api/automation (cần deploy Netlify hoặc netlify dev): ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    } finally {
      setActionBusy(null);
    }
  };

  const scheduleList = automationStatus?.schedule ?? [
    '08:00 VN → Dự đoán kỳ 13h00',
    '13:10 VN → Đối chiếu kỳ 13h00',
    '17:00 VN → Dự đoán kỳ 21h00',
    '21:11 VN → Đối chiếu kỳ 21h00',
  ];

  return (
    <>
      {/* 1. Trung tâm Chốt số Kỳ sắp tới */}
      <section className="advisor-hero">
        <div className="advisor-hero-top">
          <div>
            <h2>
              🧠 Trung tâm Tự học & Chốt số — Kỳ {pad2(report.targetSlot.hour)}h00 (
              {formatVnDate(report.targetSlot.date)})
            </h2>
            <p className="muted">
              Dự kiến kỳ <b>{report.targetSlot.drawId.replace('LOTTO535-', '#')}</b> · Kỳ cơ sở:{' '}
              <b>{report.targetSlot.basisDrawId?.replace('LOTTO535-', '#') ?? '—'}</b> (
              {report.targetSlot.basisGreens.map(pad2).join(', ')}
              {report.targetSlot.basisOrange ? ` | ĐB ${pad2(report.targetSlot.basisOrange)}` : ''})
              · Cửa sổ tự học: {report.evaluatedDraws} kỳ ({formatVnDate(report.startDate)} →{' '}
              {formatVnDate(report.endDate)})
            </p>
          </div>
          <span className={`signal-pill ${badge.cls}`}>{badge.text}</span>
        </div>

        <p className="muted" style={{ marginTop: 0 }}>
          {report.signalSummary}
        </p>

        <div className="advisor-primary-box">
          <div>
            <small className="badge-tag">⭐ BỘ CHỐT CHÍNH (META-ENSEMBLE)</small>
            <div className="recommendation-balls" style={{ marginTop: '0.6rem' }}>
              {report.primaryPick.greens.map((num) => {
                const count = greenSupportMap.get(num)?.length ?? 0;
                return (
                  <div className="ball-with-meta" key={num}>
                    <span className="ball">{pad2(num)}</span>
                    <small>{count}/{report.modelPerformances.length} tab</small>
                  </div>
                );
              })}
              <div className="ball-with-meta">
                <span className="ball special">{pad2(report.primaryPick.orange)}</span>
                <small>ĐB · {report.primaryPick.orangeConsensusCount}/{report.modelPerformances.length}</small>
              </div>
            </div>
          </div>
          <div className="advisor-summary-stats">
            <div>
              <small>TB xanh 30 ngày</small>
              <strong>{report.metaSummary.averageGreenHits.toFixed(2)} / 5</strong>
              <small className="muted">mốc {report.metaSummary.baselineGreenHits.toFixed(2)}</small>
            </div>
            <div>
              <small>Dàn 12 đạt ≥3 xanh</small>
              <strong>{(report.metaSummary.pool12AtLeast3Rate * 100).toFixed(1)}%</strong>
              <small className="muted">
                mốc {(report.metaSummary.pool12BaselineAtLeast3Rate * 100).toFixed(1)}%
              </small>
            </div>
            <div>
              <small>Top 3 ĐB trúng</small>
              <strong>{(report.metaSummary.top3OrangeHitRate * 100).toFixed(1)}%</strong>
              <small className="muted">mốc 25.0%</small>
            </div>
          </div>
        </div>

        <article className="recommendation" style={{ marginTop: '1rem' }}>
          <small>
            <b>🎯 Dàn Rút Gọn 12 Xanh + Top 3 ĐB (Tối ưu mục tiêu 3 xanh + 1 cam)</b> · Xác suất
            ngẫu nhiên 1 vé lẻ trúng đúng 3 xanh + 1 cam ≈ 0.115% (1/870)
          </small>
          <div className="recommendation-balls" style={{ marginTop: '0.6rem', alignItems: 'center' }}>
            {report.shortlist12Greens.map((num) => {
              const isCore = report.coreAnchors.includes(num);
              return (
                <div className="ball-with-meta" key={`p12-${num}`}>
                  <span className={`ball ${isCore ? 'ball-matched' : ''}`}>{pad2(num)}</span>
                  <small>{isCore ? 'Trục lõi' : 'Top 12'}</small>
                </div>
              );
            })}
            <span className="muted" style={{ margin: '0 0.35rem' }}>|</span>
            {report.top3Oranges.map((num) => (
              <div className="ball-with-meta" key={`o3-${num}`}>
                <span className="ball special">{pad2(num)}</span>
                <small>Top 3 ĐB</small>
              </div>
            ))}
          </div>
          <p className="muted" style={{ fontSize: '0.84rem', marginBottom: 0 }}>
            30 ngày qua: TB dàn 12 xanh bắt được{' '}
            <b>{report.metaSummary.pool12AvgHits.toFixed(2)}/5</b> (mốc{' '}
            {report.metaSummary.pool12BaselineAvgHits.toFixed(2)}) · Đồng thời ≥3 xanh (dàn 12) +
            Top 3 ĐB: <b>{(report.metaSummary.pool12AndTop3OrangeJointRate * 100).toFixed(1)}%</b>{' '}
            (mốc 5.6%).
          </p>
        </article>

        <div className="recommendation-grid" style={{ marginTop: '1rem' }}>
          {report.coverageTickets.map((ticket) => (
            <article className="recommendation" key={ticket.ticketIndex}>
              <small>
                <b>{ticket.label}</b>
              </small>
              <div className="recommendation-balls">
                <span className="ball special">{pad2(ticket.orange)}</span>
                {ticket.greens.map((num) => (
                  <span className="ball" key={num}>
                    {pad2(num)}
                  </span>
                ))}
              </div>
              <p className="muted" style={{ fontSize: '0.82rem', marginBottom: 0 }}>
                Cơ cấu: {ticket.lowCount}T/{5 - ticket.lowCount}C · {ticket.evenCount}Ch/
                {5 - ticket.evenCount}L · {ticket.under30Count}&lt;30 · Lặp: {ticket.repeatCount}
              </p>
            </article>
          ))}
        </div>
      </section>

      {/* 1b. Bộ lọc 7 ngày gần nhất (Loại 0 lần · Ưu tiên Vùng Ấm + Nóng Cao) */}
      <section>
        <h2>
          🔎 Bộ lọc 7 ngày gần nhất (Loại 0 lần · Ưu tiên Vùng Ấm + Nóng Cao)
        </h2>
        <p className="muted">
          Từ <b>{formatVnDate(report.sevenDayFilter.startDate)}</b> đến{' '}
          <b>{formatVnDate(report.sevenDayFilter.endDate)}</b> ({report.sevenDayFilter.drawCount}{' '}
          kỳ): loại hẳn <b>{report.sevenDayFilter.excludedZeroNumbers.length} số</b> vắng mặt, giữ{' '}
          <b>{report.sevenDayFilter.activePoolCount} số</b> đưa vào {report.modelPerformances.length}{' '}
          thuật toán (cộng điểm ưu tiên cho{' '}
          <b>{report.sevenDayFilter.priorityWatchlist.length} số Ấm + Nóng</b>).
        </p>
        <div className="learned-pills">
          <span className="learned-pill">
            Loại TB (30 ngày):{' '}
            <b>{report.sevenDayFilter.stats30Day.avgExcludedCount.toFixed(1)} số</b>
          </span>
          <span className="learned-pill">
            Tầm ngắm Ấm + Nóng ({report.sevenDayFilter.stats30Day.avgPrioritySize.toFixed(1)} số)
            bắt TB: <b>{report.sevenDayFilter.stats30Day.priorityAvgHits.toFixed(2)}/5</b>
          </span>
          <span className="learned-pill">
            Tầm ngắm đạt ≥3 xanh:{' '}
            <b>{(report.sevenDayFilter.stats30Day.priorityAtLeast3Rate * 100).toFixed(1)}%</b>
          </span>
          <span className="learned-pill">
            Tập giữ lại đạt ≥3 xanh:{' '}
            <b>{(report.sevenDayFilter.stats30Day.activePoolAtLeast3Rate * 100).toFixed(1)}%</b>
          </span>
        </div>
        <div className="playbook-grid">
          <article className="playbook-card tone-caution">
            <strong>
              🚫 Đã loại — 0 lần trong 7 ngày ({report.sevenDayFilter.excludedZeroNumbers.length}{' '}
              số)
            </strong>
            <div className="recommendation-balls" style={{ marginTop: '0.5rem' }}>
              {report.sevenDayFilter.excludedZeroNumbers.length ? (
                report.sevenDayFilter.excludedZeroNumbers.map((num) => (
                  <span className="ball taboo" key={`ex7-${num}`}>
                    {pad2(num)}
                  </span>
                ))
              ) : (
                <span className="muted">Không có số nào vắng 0 lần.</span>
              )}
            </div>
          </article>
          <article className="playbook-card tone-positive">
            <strong>
              🌡️ Vùng Ấm — Ưu tiên #1 ({report.sevenDayFilter.warmNumbers.length} số)
            </strong>
            <div className="recommendation-balls" style={{ marginTop: '0.5rem' }}>
              {report.sevenDayFilter.warmNumbers.map((item) => (
                <div className="ball-with-meta" key={`warm7-${item.number}`}>
                  <span className="ball">{pad2(item.number)}</span>
                  <small>{item.count} lần</small>
                </div>
              ))}
            </div>
          </article>
          <article className="playbook-card tone-info">
            <strong>
              🔥 Nóng Cao — Ưu tiên #2 ({report.sevenDayFilter.hotNumbers.length} số)
            </strong>
            <div className="recommendation-balls" style={{ marginTop: '0.5rem' }}>
              {report.sevenDayFilter.hotNumbers.length ? (
                report.sevenDayFilter.hotNumbers.map((item) => (
                  <div className="ball-with-meta" key={`hot7-${item.number}`}>
                    <span className="ball special">{pad2(item.number)}</span>
                    <small>{item.count} lần</small>
                  </div>
                ))
              ) : (
                <span className="muted">Chưa có số vượt ngưỡng nóng cao.</span>
              )}
            </div>
          </article>
          <article className="playbook-card">
            <strong>
              Dự bị — 1 lần trong 7 ngày ({report.sevenDayFilter.freshOneNumbers.length} số)
            </strong>
            <div className="recommendation-balls" style={{ marginTop: '0.5rem' }}>
              {report.sevenDayFilter.freshOneNumbers.map((num) => (
                <span className="ball" style={{ opacity: 0.68 }} key={`fr7-${num}`}>
                  {pad2(num)}
                </span>
              ))}
            </div>
          </article>
        </div>
      </section>

      {/* 2. Sổ tay Lưu ý tự động */}
      <section>
        <h2>📝 Sổ tay Lưu ý tự động (Rút ra từ 30 ngày & Ngữ cảnh)</h2>
        <p className="muted">
          Hệ thống tự kiểm chứng lại quy tắc lặp số, độ đồng thuận giữa 6 tab, cơ cấu cân bằng và bộ
          lọc cấm kị sau mỗi kỳ quay để ghi nhớ khi nào nên tin tín hiệu nào.
        </p>
        <div className="learned-pills">
          <span className="learned-pill">
            Lặp từ kỳ trước: <b>{(report.learnedRules.repeat30DayRate * 100).toFixed(1)}%</b> kỳ →{' '}
            {report.learnedRules.preferRepeatFromBasis ? 'Giữ 1 số lặp' : 'Ưu tiên số mới'}
          </span>
          <span className="learned-pill">
            ≥3 tab đồng thuận:{' '}
            <b>{(report.learnedRules.convergence3PlusHitRate * 100).toFixed(1)}%</b> vs 1 tab:{' '}
            <b>{(report.learnedRules.singleModelHitRate * 100).toFixed(1)}%</b>
          </span>
          <span className="learned-pill">
            Cơ cấu cân bằng kép:{' '}
            <b>{(report.learnedRules.balancedStructureRate * 100).toFixed(1)}%</b> kỳ
          </span>
          <span className="learned-pill">
            Cấm kị lọt lưới: <b>{(report.learnedRules.tabooLeakRate * 100).toFixed(1)}%</b>
          </span>
        </div>
        <div className="playbook-grid">
          {report.playbookNotes.map((note) => (
            <article className={`playbook-card tone-${note.tone}`} key={note.id}>
              <strong>{note.title}</strong>
              <p>{note.detail}</p>
              <small className="muted">Bằng chứng: {note.evidence}</small>
            </article>
          ))}
        </div>
      </section>

      {/* 3. Phong độ & Trọng số Tự học của 7 Tab */}
      <section>
        <h2>
          📊 Phong độ & Trọng số Tách riêng (Xanh vs ĐB) của {report.modelPerformances.length}{' '}
          Thuật toán (30 ngày)
        </h2>
        <p className="muted">
          Chạy walk-forward nhân quả (chỉ dùng dữ liệu trước mỗi kỳ quay). Trọng số{' '}
          <b>Số Xanh</b> và <b>ĐB Cam</b> được học độc lập (suy giảm chu kỳ 12 kỳ) kèm cơ chế chống
          lì số đã trượt ≥2 kỳ liên tiếp.
        </p>
        <MiniChart options={perfChartOptions} />
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Thuật toán / Tab</th>
                <th>Trọng số Xanh</th>
                <th>Trọng số ĐB</th>
                <th>TB xanh / kỳ</th>
                <th>≥1 / ≥3 xanh</th>
                <th>Đúng ĐB</th>
                <th>3 vé (Xanh / ĐB / Kép)</th>
                <th>13h vs 21h</th>
                <th>Xu hướng</th>
              </tr>
            </thead>
            <tbody>
              {report.modelPerformances.map((model, index) => {
                const tBadge = trendBadge(model.trend);
                return (
                  <tr key={model.id} className={index === 0 ? 'best-strategy' : ''}>
                    <td>
                      {index === 0 ? '🏆 ' : ''}
                      <b>{model.label}</b>
                    </td>
                    <td>
                      <b>{(model.greenWeight * 100).toFixed(1)}%</b>
                    </td>
                    <td>
                      <b>{(model.orangeWeight * 100).toFixed(1)}%</b>
                    </td>
                    <td>
                      {model.averageGreenHits.toFixed(2)}{' '}
                      <small className="muted">
                        ({model.greenLiftOverBaseline >= 0 ? '+' : ''}
                        {(model.greenLiftOverBaseline * 100).toFixed(1)}đ)
                      </small>
                    </td>
                    <td>
                      {(model.greenAnyHitRate * 100).toFixed(1)}% /{' '}
                      {(model.greenAtLeast3HitRate * 100).toFixed(1)}%
                    </td>
                    <td>{(model.orangeHitRate * 100).toFixed(1)}%</td>
                    <td>
                      {model.coverageUnionAvgGreens.toFixed(2)} /{' '}
                      {(model.coverageOrangeAnyHitRate * 100).toFixed(0)}% /{' '}
                      {(model.coverageJointHitRate * 100).toFixed(1)}%
                    </td>
                    <td>
                      <small>
                        13h: {model.hour13AvgGreens.toFixed(2)} ({model.hour13Evaluated}) · 21h:{' '}
                        {model.hour21AvgGreens.toFixed(2)} ({model.hour21Evaluated})
                      </small>
                    </td>
                    <td>
                      <span className={`trend-pill ${tBadge.cls}`}>{tBadge.text}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <h3 style={{ marginTop: '1.25rem' }}>
          So sánh bộ số hiện tại của cả {report.modelCurrentPicks.length} thuật toán ở 1 chỗ
        </h3>
        <div className="recommendation-grid">
          {report.modelCurrentPicks.map((pick) => {
            const perf = report.modelPerformances.find((m) => m.id === pick.id);
            return (
              <article className="recommendation" key={pick.id}>
                <small>
                  <b>{pick.label}</b> · {((perf?.weight ?? 0) * 100).toFixed(1)}%
                </small>
                <div className="recommendation-balls">
                  <span className="ball special">{pad2(pick.orange)}</span>
                  {pick.greens.map((num) => (
                    <span className="ball" key={num}>
                      {pad2(num)}
                    </span>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* 4. Xếp hạng Hội tụ Số xanh & ĐB */}
      <section className="two">
        <article>
          <h2>🔥 Top 12 Số xanh Hội tụ cao nhất</h2>
          <p className="muted">Tổng hợp có trọng số từ cả 6 tab cho kỳ sắp tới.</p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Số</th>
                  <th>Điểm</th>
                  <th>Đồng thuận</th>
                  <th>Nhãn</th>
                </tr>
              </thead>
              <tbody>
                {report.rankedGreens.map((item) => (
                  <tr key={item.number}>
                    <td>
                      <span className="ball">{pad2(item.number)}</span>
                    </td>
                    <td>
                      <div className="matrix-bar-wrap">
                        <span>{item.score.toFixed(2)}</span>
                        <div className="matrix-bar-bg">
                          <div
                            className="matrix-bar-fill"
                            style={{
                              width: `${Math.min(
                                100,
                                (item.score / Math.max(0.01, report.rankedGreens[0]?.score ?? 1)) *
                                  100,
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                    </td>
                    <td>
                      <b>
                        {item.consensusCount}/{report.modelPerformances.length} tab
                      </b>
                    </td>
                    <td>
                      <small className="muted">
                        {item.supportingModels.join(', ') || '—'}
                      </small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>
        <article>
          <h2>🟠 Top 6 Số ĐB Hội tụ cao nhất</h2>
          <p className="muted">Xếp hạng số cam 01–12 theo trọng số thích nghi.</p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ĐB</th>
                  <th>Điểm</th>
                  <th>Đồng thuận</th>
                  <th>Các tab chọn</th>
                </tr>
              </thead>
              <tbody>
                {report.rankedOranges.map((item) => (
                  <tr key={item.number}>
                    <td>
                      <span className="ball special">{pad2(item.number)}</span>
                    </td>
                    <td>{item.score.toFixed(2)}</td>
                    <td>
                      <b>
                        {item.consensusCount}/{report.modelPerformances.length} tab
                      </b>
                    </td>
                    <td>
                      <small className="muted">
                        {item.supportingModels.join(', ') || '—'}
                      </small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>
      </section>

      {/* 5. Tự động hóa Hằng ngày & Nhật ký Snapshot */}
      <section>
        <div className="advisor-hero-top">
          <div>
            <h2>⏰ Tự động hóa Hằng ngày & Telegram Bot (08h00 · 13h10 · 17h00 · 21h11)</h2>
            <p className="muted">
              Mỗi bản dự đoán trước giờ quay được khóa thành Snapshot bất biến trong Netlify Blobs
              để đối chiếu chính xác sau khi có kết quả thực tế.
            </p>
          </div>
          <span
            className={`signal-pill ${
              automationStatus?.telegramConfigured ? 'signal-strong' : 'signal-noisy'
            }`}
          >
            {automationStatus?.telegramConfigured
              ? 'Telegram Bot: Đã cấu hình ✓'
              : 'Telegram Bot: Chưa cấu hình'}
          </span>
        </div>

        <div className="schedule-grid">
          {scheduleList.map((label) => (
            <div className="schedule-card" key={label}>
              {label}
            </div>
          ))}
        </div>

        <div className="transition-filters" style={{ marginTop: '1rem', flexWrap: 'wrap' }}>
          <button
            disabled={actionBusy !== null}
            onClick={() => runAutomationAction('predict', 'Chốt & báo dự đoán kỳ tới')}
          >
            {actionBusy === 'predict' ? 'Đang chạy…' : '🎯 Chốt & Báo thử kỳ tới'}
          </button>
          <button
            disabled={actionBusy !== null}
            onClick={() => runAutomationAction('check', 'Đối chiếu kết quả mới nhất')}
          >
            {actionBusy === 'check' ? 'Đang chạy…' : '📊 Đối chiếu kỳ mới nhất'}
          </button>
          <button
            disabled={actionBusy !== null}
            onClick={() => runAutomationAction('test-telegram', 'Gửi tin test Telegram')}
          >
            {actionBusy === 'test-telegram' ? 'Đang gửi…' : '📨 Gửi test Telegram'}
          </button>
        </div>
        {actionMessage && (
          <p className={actionMessage.ok ? 'live-status' : 'overdue'} style={{ fontSize: '0.9rem' }}>
            {actionMessage.text}
          </p>
        )}

        <h3 style={{ marginTop: '1.25rem' }}>
          Nhật ký Snapshot đã khóa ({snapshots.length})
        </h3>
        {snapshots.length === 0 ? (
          <p className="muted">
            Chưa có snapshot nào trong Netlify Blobs. Khi deploy lên Netlify, hệ thống sẽ tự khóa
            lúc 08h00 và 17h00 hằng ngày (hoặc bấm nút “Chốt &amp; Báo thử kỳ tới” ở trên).
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Kỳ mục tiêu</th>
                  <th>Chốt lúc</th>
                  <th>Dự đoán (ĐB + 5 xanh)</th>
                  <th>Thực tế</th>
                  <th>Trúng xanh</th>
                  <th>ĐB</th>
                  <th>Dàn 12 xanh / Top 3 ĐB</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {snapshots.map((snap) => {
                  const ev = snap.evaluation;
                  const actualSet = new Set(ev?.actualGreens ?? []);
                  return (
                    <tr key={snap.key}>
                      <td>
                        <b>
                          {formatVnDate(snap.targetDate)} · {pad2(snap.targetHour)}h
                        </b>
                        <br />
                        <small className="muted">
                          {snap.expectedDrawId.replace('LOTTO535-', '#')}
                        </small>
                      </td>
                      <td>
                        <small>
                          {snap.scheduledSlot}
                          <br />
                          {formatVnDateTime(snap.createdAt)}
                        </small>
                      </td>
                      <td>
                        <span className="draw-balls">
                          <span className="ball special">{pad2(snap.primaryPick.orange)}</span>
                          {snap.primaryPick.greens.map((num) => (
                            <span
                              className={`ball ${ev && actualSet.has(num) ? 'ball-matched' : ''}`}
                              key={num}
                            >
                              {pad2(num)}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td>
                        {ev ? (
                          <span className="draw-balls">
                            <span className="ball special">{pad2(ev.actualOrange)}</span>
                            {ev.actualGreens.map((num) => (
                              <span className="ball" key={num}>
                                {pad2(num)}
                              </span>
                            ))}
                          </span>
                        ) : (
                          <span className="muted">Chờ kết quả</span>
                        )}
                      </td>
                      <td>{ev ? <b>{ev.greenHits}/5</b> : '—'}</td>
                      <td>{ev ? (ev.orangeHit ? '✅' : '—') : '—'}</td>
                      <td>
                        {ev ? (
                          <small>
                            {ev.shortlist12Hits ?? ev.coverageTotalGreenHits}/5 xanh · Top3 ĐB{' '}
                            {(ev.top3OrangeHit ?? ev.coverageOrangeHit) ? '✅' : '—'}
                          </small>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <small>
                          {snap.status === 'evaluated' ? '✓ Đã đối chiếu' : '⏳ Chờ quay'}
                          <br />
                          TG: {snap.predictNotifiedAt ? '✓' : '—'} /{' '}
                          {ev?.checkNotifiedAt ? '✓' : '—'}
                        </small>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 6. Lịch sử đối chiếu Walk-Forward 30 ngày */}
      <section>
        <h2>📅 Lịch sử tự kiểm chứng Walk-Forward 30 ngày gần nhất</h2>
        <p className="muted">
          Tái lập từng kỳ bằng đúng dữ liệu có trước kỳ đó (không nhìn trộm tương lai). Bóng viền
          vàng là số dự đoán đã trúng thực tế.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Kỳ</th>
                <th>Ngày giờ</th>
                <th>Meta-Ensemble dự đoán</th>
                <th>Thực tế</th>
                <th>Xanh trúng</th>
                <th>ĐB</th>
                <th>Dàn 12 / Top 3 ĐB</th>
                <th>Tab tốt nhất kỳ đó</th>
              </tr>
            </thead>
            <tbody>
              {report.recentEvaluations.map((ev) => {
                const matchedSet = new Set(ev.matchedGreens);
                return (
                  <tr key={ev.drawId}>
                    <td>{ev.drawId.replace('LOTTO535-', '#')}</td>
                    <td>
                      {formatVnDate(ev.date)} {pad2(ev.hour)}h
                    </td>
                    <td>
                      <span className="draw-balls">
                        <span
                          className={`ball special ${ev.orangeHit ? 'ball-matched' : ''}`}
                        >
                          {pad2(ev.predictedOrange)}
                        </span>
                        {ev.predictedGreens.map((num) => (
                          <span
                            className={`ball ${matchedSet.has(num) ? 'ball-matched' : ''}`}
                            key={num}
                          >
                            {pad2(num)}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td>
                      <span className="draw-balls">
                        <span className="ball special">{pad2(ev.actualOrange)}</span>
                        {ev.actualGreens.map((num) => (
                          <span className="ball" key={num}>
                            {pad2(num)}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td>
                      <b className={ev.greenHits >= 2 ? 'live-status' : ''}>
                        {ev.greenHits}/5
                      </b>
                    </td>
                    <td>{ev.orangeHit ? '✅' : '—'}</td>
                    <td>
                      <small>
                        {ev.shortlist12Hits}/5{ev.shortlist12Hits >= 3 ? ' 🔥' : ''} · Top3 ĐB{' '}
                        {ev.top3OrangeHit ? '✅' : '—'}
                      </small>
                    </td>
                    <td>
                      <small>
                        {ev.bestModelLabel} ({ev.bestModelGreenHits}/5
                        {ev.bestModelOrangeHit ? ' + ĐB' : ''})
                      </small>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
