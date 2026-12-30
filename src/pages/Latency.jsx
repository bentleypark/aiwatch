// Latency — API response time (probe RTT) per service.
// Summary of 24h medians, a searchable service list, and a 24h trend of the services picked in it.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useLang } from '../hooks/useLang'
import { usePolling } from '../hooks/usePolling'
import { usePage } from '../utils/pageContext'
import { LatencySkeleton } from '../components/SkeletonUI'
import EmptyState from '../components/EmptyState'
import { ensureChart } from '../utils/chartLoader'
import { filterLast24h } from '../utils/time'
import { failureText, latencyTextClass } from '../utils/latencyCard'
import { halfHourSlots, trendDatasets, trendTooltipLabel } from '../utils/latencyTrend'
import { MAX_PICKS, latencyRows, latencySummary, readPicks, savePicks, sortLatencyRows, togglePick } from '../utils/latencyList'

const SERIES_TOKENS = ['--series-1', '--series-2', '--series-3', '--series-4']
const SORTS = ['fast', 'slow', 'name']

const pad = (n) => String(n).padStart(2, '0')
const slotStart = ({ h, half }) => `${pad(h)}:${pad(half)}`
const slotRange = ({ h, half }) => `${slotStart({ h, half })}–${half === 0 ? `${pad(h)}:30` : `${pad((h + 1) % 24)}:00`}`

// ── Trend chart ──────────────────────────────────────────────

function TrendChart({ picked, slots, snapshots, t }) {
  const canvasRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    let chart = null
    ensureChart().then((Chart) => {
      if (cancelled || !canvasRef.current) return
      const styles = getComputedStyle(document.documentElement)
      const token = (name) => styles.getPropertyValue(name).trim()
      const font = { size: 10, family: token('--font-mono') }

      const narrow = canvasRef.current.clientWidth < 420

      chart = new Chart(canvasRef.current, {
        type: 'line',
        data: { labels: slots.map(slotStart), datasets: trendDatasets(picked, slots, snapshots, { series: SERIES_TOKENS.map(token), failed: token('--red'), markRadius: narrow ? 2.5 : 4 }) },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                title: (items) => (items.length > 0 ? slotRange(slots[items[0].dataIndex]) : ''),
                label: ({ dataset, dataIndex, parsed }) => trendTooltipLabel(dataset, dataIndex, parsed.y, t),
              },
            },
          },
          scales: {
            x: {
              ticks: { font, color: token('--text2'), maxRotation: 0, maxTicksLimit: narrow ? 5 : 8 },
              grid: { display: false },
            },
            y: {
              min: 0,
              suggestedMax: 100,
              ticks: { font, color: token('--text2'), maxTicksLimit: 6, callback: (v) => `${v}ms` },
              grid: { color: token('--border') },
            },
            failed: { display: false, min: 0, max: 1 },
          },
        },
      })
    })
    return () => { cancelled = true; chart?.destroy() }
  }, [picked, slots, snapshots, t])

  return <canvas ref={canvasRef} role="img" aria-label={`${t('latency.trend')}: ${picked.map((r) => r.name).join(', ')}`} />
}

function TrendPanel({ picked, slots, snapshots, onToggle, t }) {
  const message = snapshots.length === 0 ? 'uptime.collecting' : picked.length === 0 ? 'latency.trend.pick' : null
  return (
    <div className="latency-trend">
      <div className="bg-[var(--bg1)] border border-b-0 border-[var(--border)] rounded-t-lg">
        <PanelHeader dot="var(--blue)" title={t('latency.trend')} sub={t('latency.trend.avg')} />
        {picked.length > 0 && (
          <div className="flex flex-wrap gap-1.5" style={{ padding: '10px 14px 0' }}>
            {picked.map((row) => {
              const failed = row.failed.reduce((a, b) => a + b, 0)
              return (
                <button
                  key={row.id}
                  type="button"
                  data-testid="latency-pick"
                  onClick={() => onToggle(row.id)}
                  aria-label={t('latency.trend.remove').replace('{s}', row.name)}
                  className="flex items-center gap-1.5 text-xs text-[var(--text0)] border border-[var(--border-hi)] rounded-full cursor-pointer hover:bg-[var(--bg3)]"
                  style={{ padding: '4px 10px' }}
                >
                  <span className="rounded-sm shrink-0" style={{ width: '12px', height: '3px', background: `var(${SERIES_TOKENS[row.color]})` }} />
                  {row.name}
                  {failed > 0 && <span className="text-[var(--red)]">{t('latency.trend.failedCount').replace('{n}', failed)}</span>}
                  <span aria-hidden="true" className="text-[var(--text2)]">×</span>
                </button>
              )
            })}
          </div>
        )}
      </div>
      <div className="latency-plot bg-[var(--bg1)] border border-t-0 border-[var(--border)] rounded-b-lg" style={{ padding: '10px 14px 12px' }}>
        <div className="relative h-[170px] md:h-[280px]">
          {message
            ? <p className="h-full flex items-center justify-center text-xs text-[var(--text2)] text-center break-keep">{t(message)}</p>
            : <TrendChart picked={picked} slots={slots} snapshots={snapshots} t={t} />}
        </div>
        <p className="hidden md:block text-[11px] text-[var(--text2)]" style={{ marginTop: '8px' }}>{t('latency.trend.markNote')}</p>
      </div>
    </div>
  )
}

// ── Service list ─────────────────────────────────────────────

const SPARK_W = 90
const SPARK_H = 20

function Sparkline({ points, color }) {
  const values = points.filter((v) => v != null)
  if (values.length === 0) {
    return (
      <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" width="100%" height={SPARK_H} aria-hidden="true">
        <path d={`M0 ${SPARK_H / 2}H${SPARK_W}`} stroke="var(--text2)" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
      </svg>
    )
  }
  const lo = Math.min(...values)
  const span = Math.max(Math.max(...values) - lo, 1)
  const last = Math.max(points.length - 1, 1)
  const d = points.map((v, i) => (v == null ? '' : `${i > 0 && points[i - 1] != null ? 'L' : 'M'}${((i / last) * SPARK_W).toFixed(1)} ${(SPARK_H - 2 - ((v - lo) / span) * (SPARK_H - 4)).toFixed(1)}`)).join('')
  return (
    <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" width="100%" height={SPARK_H} aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

const ROW_GRID = 'grid items-center gap-1.5 md:gap-2.5 grid-cols-[14px_minmax(0,1fr)_58px_70px] min-[375px]:grid-cols-[14px_minmax(0,1fr)_48px_58px_70px] md:grid-cols-[14px_minmax(0,1fr)_84px_64px_78px]'

function ServiceRow({ row, color, onToggle, onOpen, t }) {
  const picked = color != null
  const stroke = picked ? `var(${SERIES_TOKENS[color]})` : 'var(--text2)'
  return (
    <div data-testid="latency-row" className={`flex border-t border-[var(--border)] ${picked ? 'bg-[var(--bg3)]' : 'hover:bg-[var(--bg2)]'}`}>
      <button type="button" aria-pressed={picked} onClick={() => onToggle(row.id)}
              className={`${ROW_GRID} flex-1 min-w-0 min-h-[44px] md:min-h-[38px] text-left cursor-pointer`} style={{ padding: '6px 0 6px 14px' }}>
        <span className="rounded-[3px] flex items-center justify-center" style={{ width: '14px', height: '14px', border: `1.5px solid ${stroke}`, background: picked ? stroke : 'transparent' }}>
          {picked && <svg width="9" height="9" viewBox="0 0 9 9" fill="none" aria-hidden="true"><path d="M1.5 4.7 3.6 6.8 7.5 2.5" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>}
        </span>
        <span data-testid="latency-name" className="text-[13px] leading-tight text-[var(--text0)]">{row.name}</span>
        <span className="hidden min-[375px]:block"><Sparkline points={row.points} color={stroke} /></span>
        <span className={`mono text-xs text-right whitespace-nowrap ${row.median != null ? latencyTextClass(row.median) : 'text-[var(--text2)]'}`}>
          <span className="sr-only">{t('latency.list.median')} </span>{row.median != null ? `${row.median} ms` : '—'}
        </span>
        <span className={`text-[11px] text-right whitespace-nowrap ${row.failure ? 'text-[var(--red)] font-medium' : 'mono text-[var(--text2)]'}`}>
          <span className="sr-only">{t('latency.list.current')} </span>{row.failure ? failureText(row.failure, t) : row.current != null ? `${row.current} ms` : '—'}
        </span>
      </button>
      <button type="button" onClick={() => onOpen(row.id)} aria-label={t('latency.list.details').replace('{s}', row.name)}
              className="shrink-0 w-[32px] flex items-center justify-center text-[var(--text2)] hover:text-[var(--text0)] cursor-pointer">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
    </div>
  )
}

function uncoverTabbed({ key, ctrlKey, target }) {
  if (key !== 'Tab' || ctrlKey) return
  const plot = document.querySelector('.latency-plot').getBoundingClientRect()
  const box = target.getBoundingClientRect()
  if (box.left < plot.right && box.right > plot.left && box.top < plot.bottom) window.scrollBy(0, box.top - plot.bottom)
}

function ServiceList({ rows, picks, onToggle, t }) {
  const { setPage } = usePage()
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState('fast')
  const needle = query.trim().toLowerCase()
  const shown = sortLatencyRows(rows, sort).filter((r) => r.name.toLowerCase().includes(needle))
  const field = 'bg-[var(--bg2)] border border-[var(--border-hi)] rounded-md text-base md:text-[13px] text-[var(--text0)]'
  return (
    <section onKeyUp={uncoverTabbed} className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
      <PanelHeader dot="var(--teal)" title={t('latency.list.title')} sub={t('latency.list.max').replace('{n}', MAX_PICKS)} />
      <div className="flex gap-2" style={{ padding: '10px 14px' }}>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
               placeholder={t('latency.list.search')} aria-label={t('latency.list.search')}
               className={`${field} flex-1 min-w-0`} style={{ padding: '6px 10px' }} />
        <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label={t('latency.sort.label')}
                className={field} style={{ padding: '6px 8px' }}>
          {SORTS.map((s) => <option key={s} value={s}>{t(`latency.sort.${s}`)}</option>)}
        </select>
      </div>
      <div aria-hidden="true" className={`${ROW_GRID} mono text-[10px] text-[var(--text2)]`} style={{ padding: '2px 32px 6px 14px' }}>
        <span />
        <span>{t('latency.list.service')}</span>
        <span className="hidden min-[375px]:block">{t('latency.list.trend')}</span>
        <span className="text-right">{t('latency.list.median')}</span>
        <span className="text-right">{t('latency.list.current')}</span>
      </div>
      {shown.map((row) => (
        <ServiceRow key={row.id} row={row} color={picks.find((p) => p.id === row.id)?.color} onToggle={onToggle}
                    onOpen={(id) => setPage({ name: 'service', serviceId: id })} t={t} />
      ))}
      {shown.length === 0 && <p className="text-xs text-[var(--text2)] text-center" style={{ padding: '20px 14px' }}>{t('latency.list.noMatch')}</p>}
      <p className="text-[11px] text-[var(--text2)] border-t border-[var(--border)] break-keep" style={{ padding: '10px 14px' }}>{t('latency.excludeNote')}</p>
    </section>
  )
}

// ── Shared pieces ────────────────────────────────────────────

function PanelHeader({ dot, title, sub }) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border)]" style={{ padding: '12px 14px' }}>
      <h3 className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
        <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: dot }} />
        {title}
      </h3>
      <span className="mono text-[10px] text-[var(--text2)]">{sub}</span>
    </div>
  )
}

function SummaryCard({ label, value, sub, color }) {
  return (
    <div className="relative min-w-0 bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden p-2.5 md:px-4 md:py-3.5">
      <span className="absolute top-0 left-0 right-0 h-px" style={{ background: color }} />
      <div className="mono text-[9px] text-[var(--text2)] uppercase" style={{ letterSpacing: '0.1em', marginBottom: '6px' }}>{label}</div>
      <div className="mono text-[18px] md:text-[26px] font-semibold leading-none" style={{ color, marginBottom: '4px' }}>
        {value ?? '—'}{value != null && <span className="text-[11px] md:text-[14px]">ms</span>}
      </div>
      <div className="mono text-[10px] text-[var(--text2)] truncate">{sub}</div>
    </div>
  )
}

// ── Main Component ───────────────────────────────────────────

const NO_SERVICES = []

export default function Latency() {
  const { t } = useLang()
  const { services: rawServices, loading, error, probe24h, probeServiceIds, refresh } = usePolling()
  const services = rawServices ?? NO_SERVICES
  const [storedPicks, setStoredPicks] = useState(readPicks)

  const snapshots = useMemo(() => filterLast24h(probe24h), [probe24h])
  const slots = useMemo(() => halfHourSlots(snapshots), [snapshots])
  const rows = useMemo(() => latencyRows(services, probeServiceIds, snapshots, slots), [services, probeServiceIds, snapshots, slots])
  const picks = useMemo(() => storedPicks.filter((p) => rows.some((r) => r.id === p.id)), [storedPicks, rows])
  const picked = useMemo(() => picks.map((p) => ({ ...rows.find((r) => r.id === p.id), color: p.color })), [picks, rows])

  if (loading && services.length === 0) return <LatencySkeleton />
  if (!loading && services.length === 0 && error) return <EmptyState type="offline" onAction={refresh} />
  if (error)   return <EmptyState type="error" onAction={() => window.location.reload()} />

  const toggle = (id) => {
    const next = togglePick(picks, id)
    setStoredPicks(next)
    savePicks(next)
  }
  const summary = latencySummary(rows)

  return (
    <div className="flex flex-col" style={{ gap: '16px' }}>

      {/* ── Section Header ── */}
      <div className="flex items-center justify-between">
        <h2 className="mono text-[10px] text-[var(--text2)] uppercase flex items-center gap-2" style={{ letterSpacing: '0.1em' }}>
          <span className="text-[var(--green)] font-semibold">//</span>
          {t('nav.latency')}
        </h2>
        <span className="mono text-[10px] text-[var(--text2)]">{t('latency.sub')}</span>
      </div>
      <p className="text-xs text-[var(--text1)] break-keep" style={{ marginTop: '-8px' }}>{t('latency.disclaimer')}</p>

      {/* ── Summary Cards ── */}
      <div className="grid grid-cols-3" style={{ gap: '10px' }}>
        <SummaryCard label={t('latency.fastest')} value={summary?.fastest.median} sub={summary?.fastest.name ?? ''} color="var(--green)" />
        <SummaryCard label={t('latency.average')} value={summary?.average} sub={t('latency.avg.services').replace('{n}', summary?.count ?? 0)} color="var(--blue)" />
        <SummaryCard label={t('latency.slowest')} value={summary?.slowest.median} sub={summary?.slowest.name ?? ''} color="var(--red)" />
      </div>

      {/* ── Trend + list — side by side from `xl`, trend above the list below it ── */}
      <div className="xl:grid xl:grid-cols-2 xl:gap-3.5 xl:items-start">
        <div className="contents xl:block xl:order-2 xl:self-stretch xl:min-w-0">
          <TrendPanel picked={picked} slots={slots} snapshots={snapshots} onToggle={toggle} t={t} />
        </div>
        <div className="mt-3.5 xl:mt-0 xl:order-1 min-w-0">
          <ServiceList rows={rows} picks={picks} onToggle={toggle} t={t} />
        </div>
      </div>
    </div>
  )
}
