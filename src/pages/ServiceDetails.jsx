// Service Details — per-service monitoring page
// Receives serviceId prop from App.jsx (page.serviceId).
// Shows header, 4 metric cards, incident history, 30-day status calendar.

import { useEffect, useMemo, useRef, useState } from 'react'
import IncidentTimeline from '../components/IncidentTimeline'
import ReportModal from '../components/ReportModal'
import RecentUserReports from '../components/RecentUserReports'
import { useLang } from '../hooks/useLang'
import { usePage } from '../utils/pageContext'
import { usePolling } from '../hooks/usePolling'
import { trackEvent } from '../utils/analytics'
import { formatDate } from '../utils/time'
import { incidentNote } from '../utils/incidentNote'
import { buildCalendarFromIncidents, calendarDaysOf, incidentsOnOperationalDays } from '../utils/calendar'
import { groupIncidents } from '../utils/incidentGrouping'
import { buildBadgeMarkdown } from '../utils/badge'
import { compareGroupedRows, dominantGroupStatus, incidentDurationText, incidentDisplayStatus } from '../utils/incidentSort'
import { isWithinPeriod } from '../utils/archiveMerge'
import { SCORE_TEXT_CLASS, feedUrlOf, NO_SERVICES } from '../utils/constants'
import { computeRecoveryStats, formatRecoveryMinShown } from '../utils/recovery'
import { groupRangeText, groupBadgeText, hidesEntryStatus } from '../utils/groupLabels'
import { isUnreliableUptime, noOfficialUptime, responsivenessNoteKey, showsScoreCard, showsScoreBreakdown } from '../utils/serviceReliability'
import { latencyCardState, latencyCardSub, latestProbeData, showsLatencyTrend } from '../utils/latencyCard'
import { measuredRtt } from '../../worker/src/probe'
import { filterSecurityAlertsForService, securitySourceLabel } from '../utils/securityAlerts'
import { regionStatusOf, SERVICE_REGIONS } from '../utils/regionStatus'
import { ServiceDetailsSkeleton } from '../components/SkeletonUI'
import EmptyState from '../components/EmptyState'
import StatusPill from '../components/StatusPill'
import { sourceFlagsOf, isDisplayAffected } from '../utils/statusDisplay'
import { STATUS_URL, STATUS_SOURCES } from '../utils/statusPageUrls'
import { ensureChart } from '../utils/chartLoader'
import { filterLast24h } from '../utils/time'
import { failedProbes, gapSegment, latencyTrendEmptyKey } from '../utils/latencyTrend'
import { formatMaintenanceRange, maintenancePhaseKey, maintenanceWindowsOf } from '../utils/maintenance'
import { showRecoveredChip } from '../utils/liveIncident'
import SlackInstallLink from '../components/SlackInstallLink'
import { rowHighlight } from '../utils/rowHighlight'

// ── Constants ────────────────────────────────────────────────

// Per-service chart line colors (visualization palette — not design tokens).
// Canvas-based charts cannot use CSS custom properties directly.
const SERVICE_COLOR = {
  claude:      '#79c0ff',
  openai:      '#56d364',
  gemini:      '#f78166',
  mistral:     '#d2a8ff',
  cohere:      '#ffb86c',
  groq:        '#50fa7b',
  together:    '#8be9fd',
  perplexity:  '#ff79c6',
  huggingface: '#f1fa8c',
  replicate:   '#bd93f9',
  fal:         '#ff8cc8',
  elevenlabs:  '#6be5e2',
  xai:         '#e0e0e0',
  deepseek:    '#ff6b6b',
  kimi:        '#8b7cf6',
  twelvelabs:  '#79c0ff',
}


// Services that cannot provide incident data (no API, bot-protected, etc.)
const NO_INCIDENT_SUPPORT = new Set([])

// Calendar cell status → Tailwind color class (#663 impact-aligned keys, frontend-internal)
const CALENDAR_CLASS = {
  operational:  'bg-[var(--green)]',
  minor:        'bg-[var(--yellow)]',
  major:        'bg-[var(--amber)]',
  critical:     'bg-[var(--red)]',
}

// Compute calendar date label for index i (0 = oldest, last = today)
function calendarDate(i, lang, days = 30) {
  const d = new Date(Date.now() - (days - 1 - i) * 86_400_000)
  return new Intl.DateTimeFormat(lang === 'ko' ? 'ko-KR' : 'en-US', {
    month: 'short',
    day: 'numeric',
  }).format(d)
}

// ── Sub-components ───────────────────────────────────────────

const METRIC_TOP_COLOR = {
  'text-[var(--blue)]':  'var(--blue)',
  'text-[var(--green)]': 'var(--green)',
  'text-[var(--amber)]': 'var(--amber)',
  'text-[var(--red)]':   'var(--red)',
  'text-[var(--text1)]': 'var(--border)',
  'text-[var(--text2)]': 'var(--border)',
}

function MetricCard({ label, value, sub, colorClass }) {
  const topColor = METRIC_TOP_COLOR[colorClass] ?? 'var(--border)'
  return (
    <div className="relative bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden" style={{ padding: '14px 16px' }}>
      <span className="absolute top-0 left-0 right-0 h-px" style={{ background: topColor }} />
      <div className="mono text-[9px] text-[var(--text2)] uppercase" style={{ letterSpacing: '0.1em', marginBottom: '6px' }}>{label}</div>
      <div className={`mono text-[26px] font-semibold leading-none ${colorClass}`} style={{ marginBottom: '4px' }}>{value}</div>
      {sub && <div className="mono text-[10px] text-[var(--text2)] break-keep">{sub}</div>}
    </div>
  )
}

// Exported for the render test (#2249).
export function ServiceLatencyTrend({ service, t, hourlyData }) {
  const canvasRef = useRef(null)
  const chartRef = useRef(null)
  const emptyKey = latencyTrendEmptyKey(hourlyData, service.id)
  const hasData = emptyKey === null
  const failedCount = failedProbes(hourlyData, service.id).filter(Boolean).length

  useEffect(() => {
    if (!canvasRef.current || !hasData) return
    let cancelled = false
    ensureChart().then((Chart) => {
      if (cancelled || !canvasRef.current) return
      if (chartRef.current) chartRef.current.destroy()

    const labels = hourlyData.map((s) => {
      const d = new Date(s.t)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    })
    const values = hourlyData.map((s) => {
      return measuredRtt(s.data[service.id])
    })
    const failures = failedProbes(hourlyData, service.id)
    const color = SERVICE_COLOR[service.id] ?? '#8b949e'

    const styles = getComputedStyle(document.documentElement)
    const textMuted = styles.getPropertyValue('--text2').trim() || '#6b7280'
    const borderColor = styles.getPropertyValue('--border').trim() || 'rgba(107,114,128,0.1)'
    const failColor = styles.getPropertyValue('--red').trim()

    chartRef.current = new Chart(canvasRef.current, {
      type: 'line',
      data: {
        labels,
        datasets: [{
          data: values,
          borderColor: color,
          backgroundColor: color + '20',
          borderWidth: 1.5,
          pointRadius: 2,
          pointHoverRadius: 4,
          tension: 0.3,
          fill: true,
          spanGaps: true,
          segment: gapSegment(values),
        }, {
          data: failures.map((f) => (f ? 0 : null)),
          yAxisID: 'failed',
          showLine: false,
          clip: false,
          pointStyle: 'rect',
          pointRadius: 4,
          pointHoverRadius: 6,
          pointHitRadius: 4,
          pointBackgroundColor: failColor,
          pointBorderColor: failColor,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const failure = ctx.dataset.yAxisID === 'failed' && failures[ctx.dataIndex]
                if (failure) return t(failure.key).replace('{code}', failure.code)
                return ctx.parsed.y != null ? `${ctx.parsed.y}ms` : null
              },
            },
          },
        },
        scales: {
          x: {
            ticks: { font: { size: 9, family: 'var(--font-mono)' }, color: textMuted, maxTicksLimit: 12, callback: (_, i) => labels[i] ?? '' },
            grid: { display: false },
          },
          y: {
            ticks: { font: { size: 9, family: 'var(--font-mono)' }, color: textMuted, callback: (v) => `${v}ms` },
            grid: { color: borderColor },
          },
          failed: { display: false, min: 0, max: 1 },
        },
      },
    })

    }) // ensureChart
    return () => { cancelled = true; if (chartRef.current) { chartRef.current.destroy(); chartRef.current = null } }
  }, [hasData, hourlyData, service.id, t])

  return (
    <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
      <div className="border-b border-[var(--border)] flex items-center justify-between" style={{ padding: '12px 16px' }}>
        <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
          <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--blue)' }} />
          {t('latency.trend')}
        </div>
        {hasData && failedCount > 0 && (
          <span className="mono text-[10px] text-[var(--text2)] flex items-center gap-1.5">
            <span className="shrink-0" style={{ width: '7px', height: '7px', background: 'var(--red)' }} />
            {t('latency.trend.failedCount').replace('{n}', failedCount)}
          </span>
        )}
      </div>
      {hasData ? (
        <div style={{ padding: '16px' }}>
          <div style={{ height: '200px' }}>
            <canvas ref={canvasRef} />
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-center" style={{ padding: '40px 16px' }}>
          <p className="text-xs text-[var(--text2)] mono text-center break-keep">{t(emptyKey)}</p>
        </div>
      )}
    </section>
  )
}

// Exported for the render test that pins which rows are expandable (same reason `ComponentBreakdown`
// below is): the #1292 defect was a row that silently did nothing on click.
export function IncidentRow({ incident, isRecentlyRecovered, t, lang, hideStatus = false, onInset = false }) {
  const [expanded, setExpanded] = useState(false)
  const STATUS_CLS = {
    investigating: 'text-[var(--red)]',
    identified:    'text-[var(--red)]',
    ongoing:       'text-[var(--red)]',
    monitoring:    'text-[var(--amber)]',
    resolved:      'text-[var(--text2)]',
    continuing:    'text-[var(--red)]',
  }
  const shownStatus = incidentDisplayStatus(incident)
  const dotCls = hideStatus ? STATUS_CLS.resolved : STATUS_CLS[shownStatus] ?? STATUS_CLS.resolved
  const displayStatus = shownStatus === 'continuing' ? 'continuing'
    : incident.status === 'resolved' ? 'resolved'
    : incident.status === 'monitoring' ? 'monitoring'
    : 'ongoing'
  // #1292 — a status_history-derived incident carries an empty timeline (the provider published no
  // event log), so the `hasTimeline` gate alone would make it inert: on `together` that is 42 of 43
  // rows, a whole page of entries that do not respond to a click and are not marked as unclickable.
  // It expands on `incidents.derived.note` instead, the same explanation the Incidents page renders.
  const isDerived = incident.derived === 'status_history'
  const hasTimeline = (incident.timeline ?? []).length > 0
  const expandable = hasTimeline || isDerived

  return (
    <div>
      <div
        className={`flex items-start gap-[10px] ${expandable ? 'cursor-pointer rounded transition-colors ' + rowHighlight(onInset).hover : ''}`}
        style={{ padding: '2px 4px', margin: '-2px -4px' }}
        onClick={expandable ? () => setExpanded((v) => !v) : undefined}
      >
        <span className={`shrink-0 text-[10px] mono ${dotCls}`} aria-hidden="true">●</span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-xs text-[var(--text1)] truncate">{incident.title}</p>
            {expandable && expanded && (
              <span className="shrink-0 text-[9px] text-[var(--text2)]">▾</span>
            )}
          </div>
          <p className="text-[10px] text-[var(--text2)] mono">
            {formatDate(incident.startedAt, lang, { dayOnly: isDerived, day: incident.derivedDay })}
            {incident.duration ? ` · ${incidentDurationText(incident, t, '')}` : ''}
          </p>
        </div>
        {hideStatus ? null : isRecentlyRecovered ? (
          <span className="shrink-0 mono text-[9px] rounded" style={{ color: 'var(--blue)', background: 'var(--blue-dim)', padding: '1px 5px' }}>
            {t('overview.recovered')}
          </span>
        ) : (
          <span className={`shrink-0 text-[10px] mono ${dotCls}`}>
            {t(`incidents.status.${displayStatus}`)}
          </span>
        )}
      </div>
      {expanded && (
        <div>
          <IncidentTimeline
            title={incident.title}
            subtitle={`${formatDate(incident.startedAt, lang, { dayOnly: isDerived, day: incident.derivedDay })}  ·  ${incidentDurationText(incident, t, t('incidents.duration.ongoing'))}`}
            timeline={incident.timeline}
            note={incidentNote(incident, t)}
            onClose={() => setExpanded(false)}
            hideHeader
            t={t}
            lang={lang}
          />
        </div>
      )}
    </div>
  )
}

export function IncidentGroupRow({ group, t, lang }) {
  const [expanded, setExpanded] = useState(false)
  const dominantStatus = dominantGroupStatus(group)
  const STATUS_CLS = {
    investigating: 'text-[var(--red)]',
    identified:    'text-[var(--red)]',
    ongoing:       'text-[var(--red)]',
    monitoring:    'text-[var(--amber)]',
    resolved:      'text-[var(--text2)]',
  }
  const dotCls = STATUS_CLS[dominantStatus] ?? STATUS_CLS.resolved
  const statusLabel = group.uniformStatus
    ? t('incidents.group.statusUniform').replace('{status}', t(`incidents.status.${dominantStatus === 'investigating' || dominantStatus === 'identified' ? 'ongoing' : dominantStatus}`).toLowerCase())
    : Object.entries(group.statusCounts).map(([s, n]) => `${n} ${t(`incidents.status.${s === 'investigating' || s === 'identified' ? 'ongoing' : s}`).toLowerCase()}`).join(' · ')

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-label={expanded ? t('incidents.group.collapse') : t('incidents.group.expand')}
        className="w-full text-left flex items-start gap-[10px] cursor-pointer hover:bg-[var(--bg2)] rounded transition-colors"
        style={{ padding: '8px 4px', margin: '-2px -4px', minHeight: '44px' }}
      >
        <span className={`shrink-0 text-[10px] mono ${dotCls}`} aria-hidden="true">●</span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-xs text-[var(--text1)] line-clamp-2">{group.heading}</p>
            <span
              className="shrink-0 mono text-[9px] text-[var(--text2)] bg-[var(--bg2)] rounded"
              style={{ padding: '1px 5px' }}
            >
              {groupBadgeText(group, t)}
            </span>
            <span className="shrink-0 text-[9px] text-[var(--text2)]">{expanded ? '▾' : '▸'}</span>
          </div>
          <p className="text-[10px] text-[var(--text2)] mono">
            {groupRangeText(group, lang, t)}{group.run ? '' : ` · ${statusLabel}`}
          </p>
        </div>
      </button>
      {expanded && (
        <div
          className="flex flex-col bg-[var(--bg2)]"
          style={{
            gap: '6px',
            marginLeft: '12px',
            marginTop: '4px',
            paddingLeft: '12px',
            paddingTop: '8px',
            paddingBottom: '8px',
            paddingRight: '8px',
            borderLeft: '2px solid var(--border-hi)',
            borderRadius: '0 4px 4px 0',
          }}
        >
          {group.entries.map((inc) => (
            <IncidentRow key={inc.id} incident={inc} isRecentlyRecovered={false} hideStatus={hidesEntryStatus(group, inc)} onInset t={t} lang={lang} />
          ))}
        </div>
      )}
    </div>
  )
}

// ── Regional Availability ────────────────────────────────
// Renders the per-region status card on service detail pages. Region matching
// + recommendation logic now lives in src/utils/regionStatus.js so the Overview
// ActionBanner and future Worker / Edge surfaces share one source of truth
// (refs #422 Phase 1). This component is presentation-only.

// Label key for each incident type
const INCIDENT_TYPE_LABEL = {
  down: 'svc.region.type.down',
  degraded_perf: 'svc.region.type.degraded',
  inference: 'svc.region.type.inference',
  incident: 'svc.region.incident',
}

const INCIDENT_TYPE_COLOR = {
  down: 'text-[var(--red)]',
  degraded_perf: 'text-[var(--amber)]',
  inference: 'text-[var(--red)]',
  incident: 'text-[var(--red)]',
}

const INCIDENT_DOT_COLOR = {
  down: 'bg-[var(--red)]',
  degraded_perf: 'bg-[var(--amber)]',
  inference: 'bg-[var(--red)]',
  incident: 'bg-[var(--red)]',
}

// #604 — per-component snapshot status colors (operational/degraded/down)
const COMPONENT_DOT_COLOR = {
  operational: 'bg-[var(--green)]',
  degraded: 'bg-[var(--amber)]',
  down: 'bg-[var(--red)]',
}
const COMPONENT_TEXT_COLOR = {
  operational: 'text-[var(--green)]',
  degraded: 'text-[var(--amber)]',
  down: 'text-[var(--red)]',
}

// #606 — worst-of a component set, for a group's header dot.
function worstComponentStatus(members) {
  if (members.some((c) => c.status === 'down')) return 'down'
  if (members.some((c) => c.status === 'degraded')) return 'degraded'
  return 'operational'
}

function ComponentRow({ c, t }) {
  const label = t(`status.${c.status}`)
  // #606 — operational is conveyed by the green dot alone; a visible "Operational" label on
  // every row (18+ for per-model services) is noise. Show the text only for degraded/down,
  // where it should stand out; keep the status on `title` for hover + a11y.
  return (
    <div className="flex items-center gap-2" title={`${c.name} — ${label}`}>
      <span className={`rounded-full shrink-0 ${COMPONENT_DOT_COLOR[c.status] ?? COMPONENT_DOT_COLOR.operational}`} style={{ width: '6px', height: '6px' }} />
      <span className="mono text-xs text-[var(--text1)]">{c.name}</span>
      {c.status !== 'operational'
        ? <span className={`mono text-[10px] ${COMPONENT_TEXT_COLOR[c.status]}`}>{label}</span>
        : <span className="sr-only">{label}</span>}
    </div>
  )
}

// #606 — collapsible group (e.g. "Models · 18 components ▸"). The header row IS the toggle
// (chevron in-header, mirroring IncidentGroupRow), so there is no separate bottom button.
// Expanded members render in the same 4-col grid as the surface rows.
function ComponentGroup({ name, members, t }) {
  const [open, setOpen] = useState(false)
  const worst = worstComponentStatus(members)
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 hover:bg-[var(--bg2)] rounded transition-colors"
        style={{ padding: '6px 8px', margin: '0 -8px', minHeight: '32px' }}
      >
        <span className={`rounded-full shrink-0 ${COMPONENT_DOT_COLOR[worst]}`} style={{ width: '6px', height: '6px' }} />
        <span className="mono text-xs text-[var(--text1)]">{name}</span>
        <span className="mono text-[10px] text-[var(--text2)]">{t('svc.components.groupCount').replace('{n}', String(members.length))}</span>
        {worst !== 'operational' && (
          <span className={`mono text-[10px] ${COMPONENT_TEXT_COLOR[worst]}`}>{t(`status.${worst}`)}</span>
        )}
        <span aria-hidden="true" className="text-[9px] text-[var(--text2)]">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div
          className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4"
          style={{ columnGap: '20px', rowGap: '8px', marginTop: '8px', marginLeft: '12px', paddingLeft: '12px', borderLeft: '2px solid var(--border-hi)' }}
        >
          {members.map((c) => <ComponentRow key={c.id} c={c} t={t} />)}
        </div>
      )}
    </div>
  )
}

// #604/#606 — per-component breakdown. Reads service.components (curated subset or the
// dynamic displayAllComponents set). Ungrouped "surface" components render as individual
// rows in a 4-col grid; grouped components (group:'Models') collapse under a group header
// (matching the official status page's Endpoints/Models split).
export function ComponentBreakdown({ service, t }) {
  const components = service.components ?? []
  if (components.length === 0) return null
  const surfaces = components.filter((c) => !c.group)
  const groupNames = [...new Set(components.filter((c) => c.group).map((c) => c.group))]
  const anyIssue = components.some((c) => c.status !== 'operational')
  const surfaceGrid = (rows, key) => (
    <div key={key} className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4" style={{ columnGap: '20px', rowGap: '8px' }}>
      {rows.map((c) => <ComponentRow key={c.id} c={c} t={t} />)}
    </div>
  )
  const groupBlock = (g) => <ComponentGroup key={g} name={g} members={components.filter((c) => c.group === g)} t={t} />
  // ordered = the breakdown sections. Default: one surfaces grid first, then all groups.
  // componentGroupsInline: walk the component array, emitting each group block + each
  // consecutive run of surface rows where it first appears — so the curated array order IS the layout.
  let ordered
  if (service.componentGroupsInline) {
    ordered = []
    const emitted = new Set()
    let run = []
    for (const c of components) {
      if (c.group) {
        if (run.length) { ordered.push(surfaceGrid(run, `s${ordered.length}`)); run = [] }
        if (!emitted.has(c.group)) { emitted.add(c.group); ordered.push(groupBlock(c.group)) }
      } else {
        run.push(c)
      }
    }
    if (run.length) ordered.push(surfaceGrid(run, `s${ordered.length}`))
  } else {
    ordered = [surfaces.length > 0 && surfaceGrid(surfaces, '__surfaces'), ...groupNames.map(groupBlock)]
  }
  return (
    <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
      <div className="border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
        <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
          <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: anyIssue ? 'var(--amber)' : 'var(--green)' }} />
          {t('svc.components.title')}
          <span className="text-[var(--text2)] font-normal normal-case tracking-normal">— {t('svc.components.sub')}</span>
        </div>
      </div>
      <div className="flex flex-col" style={{ padding: '16px', gap: '10px' }}>
        {ordered}
      </div>
    </section>
  )
}

function RegionalAvailability({ service, t }) {
  // #932 — only the derived-state computation can throw synchronously (malformed region data);
  // guard THAT, not the JSX. react-hooks/error-boundaries flags JSX-in-try/catch because a
  // try/catch can't catch a child component's render error anyway — the right guard scope is the
  // data prep, and a genuine render fault should surface (to an error boundary), not be swallowed.
  let state
  try {
    state = regionStatusOf(service)
  } catch (err) {
    console.error('[RegionalAvailability] regionStatusOf failed:', err)
    return null
  }
  if (!state) return null

  const { regions, okRegions, allDown, recommendedRegion, docsUrl, ongoingCount } = state
  // recommendText interpolates the FIRST OK region's label — the recommendation
  // policy itself (array-order, same-cloud-first by SERVICE_REGIONS layout)
  // lives in regionStatus.js.
  const recommendText = (t('svc.region.recommend') || '').replace('{region}', recommendedRegion?.label ?? '')

  return (
    <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
        <div className="border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
          <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
            <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: ongoingCount > 0 ? 'var(--amber)' : 'var(--green)' }} />
            {t('svc.region.title')}
          </div>
        </div>
        <div style={{ padding: '16px' }}>
          <div className="flex flex-col" style={{ gap: '8px' }}>
            {regions.map((region) => {
              const isIncident = region.status === 'incident'
              const type = region.type || 'incident'
              const dotCls = isIncident ? (INCIDENT_DOT_COLOR[type] ?? 'bg-[var(--red)]') : 'bg-[var(--green)]'
              const textCls = isIncident ? (INCIDENT_TYPE_COLOR[type] ?? 'text-[var(--red)]') : 'text-[var(--green)]'
              const labelKey = isIncident ? (INCIDENT_TYPE_LABEL[type] ?? 'svc.region.incident') : 'svc.region.noIncidents'
              return (
                <div key={region.key} className="flex items-center gap-2">
                  <span className={`rounded-full shrink-0 ${dotCls}`} style={{ width: '6px', height: '6px' }} />
                  <span className="mono text-xs text-[var(--text1)]">{region.label}</span>
                  <span className={`mono text-[10px] ${textCls}`}>{t(labelKey)}</span>
                </div>
              )
            })}
          </div>
          {/* `recommendedRegion` is null for a region-AWARE but non-switchable service (#973,
              REGION_SWITCHABLE) — the per-region status list above still renders, but there is no
              region to recommend. Without this guard the callout would render with an empty region
              name (recommendText interpolates `?? ''`). It cannot crash on the anchor's
              `recommendedRegion.key`: that anchor needs `docsUrl`, and every REGION_DOCS_URL
              service is switchable (pinned by both mirrors' tests). */}
          {recommendedRegion && !allDown && okRegions.length > 0 && ongoingCount > 0 && (
            <div className="mono text-[10px] text-[var(--blue)] flex items-start justify-between gap-2" style={{ marginTop: '20px', padding: '12px 14px', background: 'var(--bg2)', borderRadius: '4px' }}>
              <span>{recommendText}</span>
              {docsUrl && (
                <a
                  href={docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-bold underline hover:text-[var(--text1)] shrink-0"
                  onClick={() => trackEvent('region_switch_intent', { service_id: service.id, recommended_region: recommendedRegion.key, location: 'service_details' })}
                >
                  {t('svc.region.action.guide')} →
                </a>
              )}
            </div>
          )}
          {allDown && (
            <div className="mono text-[10px] text-[var(--red)]" style={{ marginTop: '20px', padding: '12px 14px', background: 'var(--bg2)', borderRadius: '4px' }}>
              {t('svc.region.allDown')}
            </div>
          )}
        </div>
      </section>
  )
}


const CALENDAR_OPACITY = { operational: 0.7, major: 0.8, critical: 0.9 } // minor → default 1 (was degraded_perf)
const CALENDAR_TITLES_SHOWN = 3

function NoDowntimeCorner({ size }) {
  return (
    <span aria-hidden="true" className="absolute pointer-events-none"
          style={{ width: size, height: size, top: 0, right: 0, background: 'var(--text0)', clipPath: 'polygon(0 0, 100% 0, 100% 100%)', borderTopRightRadius: '2px' }} />
  )
}

function CalendarCell({ status, date, t, incidentTitles = [] }) {
  const [hovered, setHovered] = useState(false)
  // #662/#663 — show the translated label ("Minor"/"Major"/"Critical"/…), not the raw internal cell
  // key (minor/major/critical). cal.status.* is the calendar's own namespace, decoupled from the
  // 3-state badge `status.*`. Matches the legend (all four keys have ko/en labels).
  const label = t ? t(`cal.status.${status}`) : status
  const bgCls = CALENDAR_CLASS[status] ?? 'bg-[var(--bg3)]'
  const opacity = CALENDAR_OPACITY[status] ?? 1
  const noDowntime = incidentTitles.length > 0 && t ? t('cal.noDowntime') : null

  // Dismiss tooltip on scroll to prevent stale fixed positioning
  useEffect(() => {
    if (!hovered) return
    const dismiss = () => setHovered(false)
    window.addEventListener('scroll', dismiss, { passive: true, capture: true })
    return () => window.removeEventListener('scroll', dismiss, { capture: true })
  }, [hovered])

  return (
    <div className="relative">
      <div
        className={`${bgCls} relative cursor-pointer transition-opacity`}
        style={{ width: '18px', height: '18px', borderRadius: '2px', opacity: hovered ? opacity * 0.8 : opacity }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        aria-label={noDowntime ? `${date}: ${label} · ${noDowntime}` : `${date}: ${label}`}
      >
        {incidentTitles.length > 0 && <NoDowntimeCorner size="7px" />}
      </div>
      {hovered && (
        <div className="fixed z-50 bg-[var(--bg4)] border border-[var(--border)] rounded
                        text-[10px] mono text-[var(--text1)] whitespace-nowrap pointer-events-none"
             style={{ transform: 'translate(-50%, -100%)', marginTop: '-6px' }}
             ref={(el) => {
               if (el) {
                 const parent = el.previousElementSibling
                 if (parent) {
                   const r = parent.getBoundingClientRect()
                   el.style.left = `${r.left + r.width / 2}px`
                   el.style.top = `${r.top}px`
                 }
               }
             }}>
          {date} — {label}{noDowntime && ` · ${noDowntime}`}
          {incidentTitles.slice(0, CALENDAR_TITLES_SHOWN).map((title, i) => (
            <div key={i} className="truncate text-[var(--text2)]" style={{ maxWidth: '280px' }}>{title}</div>
          ))}
          {incidentTitles.length > CALENDAR_TITLES_SHOWN && (
            <div className="text-[var(--text2)]">{t('cal.noDowntime.more').replace('{n}', String(incidentTitles.length - CALENDAR_TITLES_SHOWN))}</div>
          )}
        </div>
      )}
    </div>
  )
}

function BadgeCode({ serviceId, serviceName, t }) {
  const [copied, setCopied] = useState(false)
  // #805 — link the badge to the crawlable is-down page (not the SPA hash route) so embeds pass
  // backlink authority to the page that ranks for "is {service} down". Logic in src/utils/badge.js.
  const code = buildBadgeMarkdown(serviceId, serviceName)

  const handleCopy = () => {
    const done = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
    // Mirror RssLink: surface a prompt() fallback instead of a silent .catch()
    // when the clipboard write rejects (insecure context) or is unavailable.
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(() => window.prompt(t('svc.badge.prompt'), code))
    } else {
      window.prompt(t('svc.badge.prompt'), code)
    }
  }

  return (
    <div className="flex items-center gap-2">
      <input
        type="text"
        readOnly
        value={code}
        className="mono flex-1"
        style={{
          fontSize: '10px', padding: '6px 8px',
          background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '4px',
          color: 'var(--text1)', outline: 'none',
        }}
        onClick={(e) => e.target.select()}
      />
      <button
        onClick={handleCopy}
        className="mono shrink-0"
        style={{
          fontSize: '10px', padding: '5px 10px', borderRadius: '4px', border: 'none',
          background: copied ? 'var(--green)' : 'var(--bg3)',
          color: copied ? 'var(--on-accent)' : 'var(--text1)',
          cursor: 'pointer',
        }}
      >
        {copied ? t('svc.badge.copied') : t('svc.badge.copy')}
      </button>
    </div>
  )
}

// Header RSS affordance (#432) — copies the per-service incident feed URL to the
// clipboard. Copy-to-clipboard rather than a plain link: opening a feed URL
// directly makes the browser download raw XML. prompt() fallback covers insecure
// contexts. (A matching subscribe affordance for the /is-*-down pages is tracked
// separately in #430.)
function RssLink({ feedUrl, serviceId, t }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = () => {
    const done = () => {
      setCopied(true)
      trackEvent('copy_rss', { location: 'service_details', service_id: serviceId })
      setTimeout(() => setCopied(false), 2000)
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(feedUrl).then(done).catch(() => window.prompt(t('svc.rss.prompt'), feedUrl))
    } else {
      window.prompt(t('svc.rss.prompt'), feedUrl)
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={t('svc.rss.title')}
      className={`mono text-[10px] flex items-center gap-1 transition-colors ${copied ? 'text-[var(--green)]' : 'text-[var(--text2)] hover:text-[var(--text0)]'}`}
      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"
           style={{ fill: copied ? 'var(--green)' : 'var(--rss)' }}>
        <circle cx="6.18" cy="17.82" r="2.18" />
        <path d="M4 4.44v2.83c7.03 0 12.73 5.7 12.73 12.73h2.83C19.56 11.4 12.6 4.44 4 4.44zm0 5.66v2.83c3.9 0 7.07 3.17 7.07 7.07h2.83c0-5.47-4.43-9.9-9.9-9.9z" />
      </svg>
      {copied ? t('svc.rss.copied') : t('svc.rss')}
    </button>
  )
}

// ── Main Component ───────────────────────────────────────────

// Incident History rows shown before the "show more" toggle (#incident-history-collapse).
// Mirrors the is-down Edge page (api/_is-down/html-template.ts) so both surfaces match.
const INCIDENT_HISTORY_PREVIEW = 5
// Security Alerts shown before the "show more" toggle (#785) — same convention as incidents.
const SECURITY_PREVIEW = 5

function ScheduledMaintenance({ service, t, lang }) {
  const windows = maintenanceWindowsOf(service)
  if (windows.length === 0) return null
  return (
    <section data-testid="scheduled-maintenance" className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
      <div className="border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
        <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center flex-wrap gap-1.5">
          <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--blue)' }} />
          {t('svc.maintenance.title')}
          <span className="text-[var(--text2)] font-normal normal-case tracking-normal">— {t('svc.maintenance.sub')}</span>
        </div>
      </div>
      <div className="flex flex-col" style={{ padding: '12px 16px', gap: '10px' }}>
        {windows.map((w) => (
          <div key={w.id} className="border-l-2 border-[var(--blue)]" style={{ paddingLeft: '10px' }}>
            <div className="flex items-center flex-wrap gap-1.5">
              <span className="mono text-[9px] rounded border border-[var(--blue)]" style={{ color: 'var(--blue)', padding: '1px 6px' }}>
                {t(maintenancePhaseKey(w))}
              </span>
              <span className="text-[13px] font-medium text-[var(--text0)]">{w.title}</span>
            </div>
            <div className="mono text-[11px] text-[var(--text1)]" style={{ marginTop: '2px' }}>{formatMaintenanceRange(w, lang)}</div>
            {w.description && (
              <div className="text-[12px] text-[var(--text1)]" style={{ marginTop: '4px' }}>{w.description}</div>
            )}
            {w.componentNames?.length > 0 && (
              <div className="text-[11px] text-[var(--text2)]" style={{ marginTop: '2px' }}>{t('svc.maintenance.affected').replace('{names}', w.componentNames.join(', '))}</div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

export default function ServiceDetails({ serviceId }) {
  const { t, lang } = useLang()
  const { setPage } = usePage()
  const { services: rawServices, loading, error, probe24h, probeServiceIds, refresh, recentlyRecovered, securityAlerts, reportFeed } = usePolling()
  const services = rawServices ?? NO_SERVICES
  const [reportOpen, setReportOpen] = useState(false)

  // useMemo must be called before any early returns (Rules of Hooks)
  // #557 — median (typical recovery, robust to many short component blips) + worst, replacing the
  // old plain mean that let one long outage be diluted away by micro-incidents (computeRecoveryStats).
  const recovery = useMemo(() => {
    const svc = services.find((s) => s.id === serviceId)
    return computeRecoveryStats(svc?.incidents, Date.now(), 7)
  }, [services, serviceId])

  // Incident History preview/expand (#incident-history-collapse): show the first
  // INCIDENT_HISTORY_PREVIEW grouped rows, reveal the rest behind a toggle.
  const [historyExpanded, setHistoryExpanded] = useState(false)

  // Security Alerts preview/expand (#785): same first-SECURITY_PREVIEW + toggle pattern as the
  // incident history, so a service with many findings doesn't dump them all. Reset on service change.
  const [securityExpanded, setSecurityExpanded] = useState(false)

  if (loading && services.length === 0) return <ServiceDetailsSkeleton />
  if (!loading && services.length === 0 && error) return <EmptyState type="offline" onAction={refresh} />
  if (error)   return <EmptyState type="error" onAction={() => window.location.reload()} />

  const service = services.find((s) => s.id === serviceId)
  if (!service) {
    return (
      <div>
        <EmptyState type="error" onAction={() => setPage({ name: 'overview' })} />
      </div>
    )
  }

  const statusUrl = STATUS_URL[service.id]
  // #717 — one anchor per STATUS_SOURCES entry; everyone else renders the single STATUS_URL with
  // the generic label.
  const statusSources = STATUS_SOURCES[service.id] ?? (statusUrl ? [{ url: statusUrl, labelKey: 'svc.status.link' }] : [])
  // Per-service incident RSS feed (#432) — null for estimate-only services
  // (bedrock / azureopenai) that have no /is-*-down page or feed.
  const feedUrl = feedUrlOf(service.id)

  // #883 — latency card is one of three states (direct probe / inherited-from-parent / not measured).
  // See src/utils/latencyCard.js for the rationale. Inherited services (Claude Code/Codex) show their
  // parent API's current RTT, labeled, instead of a contradictory "Not provided".
  const latestProbe = latestProbeData(probe24h)
  const latencyCard = latencyCardState(service, probeServiceIds, latestProbe, services)
  const cutoff7d = Date.now() - 7 * 86_400_000
  const recentIncidents = (service.incidents ?? []).filter((inc) => isWithinPeriod(inc, cutoff7d))
  // #581 — an unresolved incident has no recovery time yet (computeRecoveryStats counts only
  // resolved ones), so the Recovery card's value is '—'. Distinguish that from "no incidents":
  // when an incident is ongoing, the sub must say so, not falsely claim "No incidents in 7 days"
  // (which contradicts the Incident History showing the active incident right below).
  const hasOngoingIncident = (service.incidents ?? []).some((inc) => inc.status !== 'resolved')
  // groupIncidents re-sorts purely by date; compareGroupedRows lifts ongoing/
  // monitoring rows back above newer resolved ones. See incidentSort.js.
  const groupedIncidents = groupIncidents(recentIncidents).slice().sort(compareGroupedRows)
  const incidentCount = recentIncidents.length
  const noRecoveryKey = hasOngoingIncident ? 'svc.mttr.ongoing'
    : incidentCount === 0 ? 'svc.mttr.none'
    : recentIncidents.every((inc) => inc.derived === 'status_history') ? 'svc.mttr.dailyOnly'
    : 'incidents.duration.unknown'
  // Show the first INCIDENT_HISTORY_PREVIEW rows by default; the rest reveal on toggle.
  const visibleIncidents = historyExpanded ? groupedIncidents : groupedIncidents.slice(0, INCIDENT_HISTORY_PREVIEW)
  const hiddenIncidentCount = groupedIncidents.length - visibleIncidents.length
  // #591 — estimate-no-data OR stale-source (frozen feed, e.g. DeepSeek → Flashduty): blank the
  // uptime / incidents / MTTR / score cards + the status calendar (showing a frozen 30-day window as
  // current would mislead). Latency stays — it's probe-measured + current.
  const isUnreliableData = isUnreliableUptime(service)
  // #1004 — the same source-flag derivation the Overview cards + banner use, so this page can't
  // disagree with them about whether the status source is readable.
  const [sourceDead, sourceUnknown] = sourceFlagsOf(service)
  // #713 — distinguish "no official uptime source" (honest: "No official uptime published")
  // from the frozen-stale case ("Not provided"). No invented uptime % for these services.
  const noOfficialUptimeFlag = noOfficialUptime(service)
  // #653 — incident displays (count card, MTTR, Incident History) reflect the LIVE incident list and
  // should blank ONLY for a stale/frozen feed — NOT for a missing official uptime. A no-official-uptime
  // service (bedrock/azureopenai) with a live informational incident has no UPTIME % (gated by
  // isUnreliableData) but its incidents are real and must still show (mirrors the status calendar at
  // :961, which already gates on incidentSourceStale only). isUnreliableData stays on the UPTIME display
  // only; the Score card gates on its own validity (#713 — the worker already nulls the score for a
  // no-uptime+no-probe service, while a probed no-uptime service keeps a real, rankable score).
  const incidentsBlanked = !!service.incidentSourceStale
  const calendarDays = calendarDaysOf(service)

  const calendarData = buildCalendarFromIncidents(service.incidents, service.dailyImpact, calendarDays, service.status, service.dailyImpactComplete)
  const calendarIncidentTitles = incidentsOnOperationalDays(service, calendarData)

  return (
    <div className="flex flex-col" style={{ gap: '20px' }}>

      {/* ── Section Title + Back Button ── */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="mono text-[10px] text-[var(--text2)] uppercase flex items-center gap-2 min-w-0" style={{ letterSpacing: '0.1em' }}>
          <span className="text-[var(--green)] font-semibold">//</span>
          {t('nav.services')} / {service.name}
        </h2>
        <button
          onClick={() => setPage({ name: 'overview' })}
          className="btn-topbar whitespace-nowrap shrink-0"
          style={{ fontSize: '11px', padding: '4px 10px' }}
        >
          ← {t('nav.overview')}
        </button>
      </div>

      {/* ── Header Card ── */}
      <div className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg flex flex-col md:flex-row md:justify-between md:items-start"
           style={{ padding: '18px 20px', gap: '10px' }}>
        <div className="min-w-0">
          <h1 className="text-xl font-medium text-[var(--text0)]" style={{ marginBottom: '3px' }}>{service.name}</h1>
          <div className="mono text-[11px] text-[var(--text2)]" style={{ marginBottom: '10px' }}>{service.provider}</div>
          <div className="flex flex-wrap items-center" style={{ gap: '6px 14px' }}>
            {statusSources.map(({ url, labelKey }) => (
              <a
                key={url}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="mono text-[10px] text-[var(--blue)] hover:underline flex items-center gap-1 whitespace-nowrap"
              >
                ↗ {t(labelKey)}
              </a>
            ))}
            {feedUrl && <SlackInstallLink location="service_details" serviceIds={[service.id]} size={11} muted label={<span className="mono text-[10px]">{t('slack.install.short')}</span>} />}
            {feedUrl && <RssLink feedUrl={feedUrl} serviceId={service.id} t={t} />}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {/* #1104 — a recovery marker alone is not enough. It is per-INCIDENT, but this chip is a claim
              about the SERVICE, and "one incident recovered while another is still open" is ordinary now
              that the worker keeps an incident past our own component's recovery. Ungated, this chip sat
              directly above an Investigating row in the incident list below. Same predicate as the
              AI-analysis pill (utils/liveIncident), so the two surfaces cannot disagree. */}
          {showRecoveredChip(recentlyRecovered, service) && <span className="mono text-[9px] rounded" style={{ color: 'var(--blue)', background: 'var(--blue-dim)', padding: '3px 8px' }}>{t('overview.recovered')}</span>}
          {/* #575 — report entry (always available; input never gated). Opens the modal preset to this service. */}
          <button
            type="button"
            onClick={() => setReportOpen(true)}
            className="mono text-[9px] uppercase rounded border border-[var(--border)] text-[var(--text2)] hover:text-[var(--text0)] whitespace-nowrap"
            style={{ padding: '3px 8px', letterSpacing: '0.04em' }}
          >
            ⚠ {t('report.button')}
          </button>
          <StatusPill status={service.status} partialCount={service.partialCount} sourceDead={sourceDead} sourceUnknown={sourceUnknown} />
        </div>
      </div>
      <ReportModal isOpen={reportOpen} onClose={() => setReportOpen(false)} services={services} presetServiceId={service.id} />

      {/* #689 — status source inactive (status page 4xx/deactivated): explains the blanked uptime/
          incidents. Two cases: probeConfirmed (a probed service still reachable via direct probe →
          operational badge, probe-backed) vs no probe (→ neutral "Unknown" badge). */}
      {service.sourceDead && (
        <div className="rounded-lg border" style={{ borderColor: 'var(--amber)', background: 'var(--bg2)', padding: '12px 16px' }}>
          <div className="text-[13px] font-medium" style={{ color: 'var(--amber)' }}>⚠ {t('svc.sourceDead.title')}</div>
          <div className="mono text-[11px] text-[var(--text1)]" style={{ marginTop: '5px', lineHeight: 1.5 }}>{t(service.probeConfirmed ? 'svc.sourceDead.bodyProbe' : 'svc.sourceDead.body')}</div>
        </div>
      )}

      {/* #1004 — AIWatch could not READ the status source (throw / 5xx, #714 — a moved page, a timeout,
          an upstream error). Say plainly that this is OUR read failing, not the provider's service.
          `sourceDead` (a 4xx) wins if somehow both are set.
          #1233 — the status alone is enough for the current shape: an `unknown` badge with no
          explanation beside it is the worst version of this card, so the note must not depend on the
          flag still travelling with the status. The `sourceUnknown` + `degraded` arm is the transitional
          read of a payload cached before that change.
          #1268 — the third arm is the case where the badge is GREEN and therefore looks like it needs no
          note at all: the fetch leg said `unknown` and cross-validation overruled it. That green may be
          real, but it is OURS, and without a note the card claims a confirmation nobody made — the exact
          state Character.AI sat in once its deleted Statuspage stopped answering 4xx.
          It keys on `incidentSourceStale`, NOT on `probeConfirmed`, because there are THREE overrides and
          only one of them is probe-backed. Phase 2 (platform quorum) and Phase 3 (metastatuspage) also
          force `operational` and set no provenance at all — and since the flag is set upstream in
          `fetchService`, those services arrive here with uptime, incidents, calendar and ranking all
          blanked (`isUnreliableUptime`, `incidentsBlanked`) behind a green pill with nothing explaining
          why. Phase 2 fires at platform scale, so that is a whole-roster event. Keying on the flag makes
          the note follow the blanking, which is the thing a reader actually needs explained; it also
          matches is-down, which already renders on the flag alone.
          The flag outlives the presentation: two states carry it while the pill is red or amber — a
          probe-CORROBORATED outage, where Phase 1 promotes the verdict to `degraded` + `probeContradicted`
          (the state `sourceFlagsOf` deliberately strips `sourceUnknown` from so no surface says
          "unreadable", #1004 re-cut in #1233), and the aging Flashduty band, where the relayed feed's
          live badge can be `down`.
          `isDisplayAffected` therefore picks the SENTENCE; it does not gate the block. Using it to
          suppress was the previous cut, and it traded a false claim for no claim at all: those cards
          blank uptime, Incidents, MTTR, the Score section and the calendar, and the reader was left with
          an amber pill and four em-dashes. The real fault was never the condition — it was that two of
          the three sentences close with "it does NOT mean the service is impaired", which the flag does
          not license beside a non-green pill. `bodyAffected` claims only the omission. Saying less beats
          saying nothing, and it puts this arm on the same condition as is-down, which is what round 4
          asked for.
          One genuine strike-1 case survives and is meant to: the `fetchAllServices` stand-in literal is
          flagged unconditionally, so a batch-loop throw flags a healthy source on its first cycle — for
          the whole remaining roster. Everything on the card really is blanked there, so the note is the
          honest thing to show. Body variant picked the same way the sourceDead block above picks its
          own. */}
      {!service.sourceDead && (service.status === 'unknown' || service.incidentSourceStale || (sourceUnknown && service.status === 'degraded')) && (
        <div className="rounded-lg border" style={{ borderColor: 'var(--border-hi)', background: 'var(--bg2)', padding: '12px 16px' }}>
          <div className="text-[13px] font-medium text-[var(--text0)]">{t('svc.sourceUnknown.title')}</div>
          <div className="mono text-[11px] text-[var(--text1)]" style={{ marginTop: '5px', lineHeight: 1.5 }}>{t(isDisplayAffected(service) ? 'svc.sourceUnknown.bodyAffected' : service.probeConfirmed ? 'svc.sourceUnknown.bodyProbe' : 'svc.sourceUnknown.body')}</div>
        </div>
      )}

      {/* ── Metric Cards ── */}
      <div className="grid grid-cols-2 md:grid-cols-4" style={{ gap: '10px' }}>
        <MetricCard
          label={latencyCard.kind === 'inherited' ? t('svc.latency.inherited').replace('{p}', latencyCard.parentName) : t('svc.latency')}
          value={latencyCard.rtt != null ? `${latencyCard.rtt} ms` : '—'}
          sub={latencyCardSub(latencyCard, t)}
          colorClass={latencyCard.kind === 'probe' ? 'text-[var(--blue)]' : latencyCard.kind === 'inherited' ? 'text-[var(--teal)]' : 'text-[var(--text2)]'}
        />
        <MetricCard
          label={isUnreliableData
            ? t('svc.uptime30d')
            : t({ official: 'uptime.label.official', platform_avg: 'uptime.label.platform_avg' }[service.uptimeSource] ?? 'svc.uptime30d')}
          value={isUnreliableData
            ? '—'
            : service.uptime30d != null ? `${service.uptime30d.toFixed(2)}%` : '—'}
          sub={isUnreliableData
            ? t(noOfficialUptimeFlag ? 'uptime.noOfficial' : 'uptime.unavailable')
            // #1006 — when the provider's records don't reach back 30 days (a status-page migration
            // creates a NEW component and resets its clock), say which window the figure covers instead
            // of passing a 4-day number off as a 30-day one.
            // #1006 — a short window (a status-page migration resets the provider's component clock) is
            // stated instead of passing a few days off as 30.
            : service.uptimeWindowDays != null
              ? t('uptime.sub.official.partial').replace('{d}', String(service.uptimeWindowDays))
              // #1006 — whenever our computed figure differs from the number the provider/platform
              // publishes, show theirs beside ours (with its period). Applies to BOTH computed sources —
              // 'official' (provider records) and 'platform_avg' (Better Stack monitors) — since both now
              // carry `uptimeReported`. #41 built AIWatch to reproduce the provider's number; we no longer
              // use it as the metric, but we don't hide it.
              : service.uptimeReported != null
                ? (service.uptimeReportedDays != null
                    ? t('uptime.compare.reported.days').replace('{v}', service.uptimeReported.toFixed(2)).replace('{d}', String(service.uptimeReportedDays))
                    : t('uptime.compare.reported').replace('{v}', service.uptimeReported.toFixed(2)))
                : t({ official: 'uptime.sub.official', platform_avg: 'uptime.sub.platform_avg' }[service.uptimeSource] ?? 'uptime.unavailable')}
          colorClass="text-[var(--green)]"
        />
        <MetricCard
          label={t('svc.incidents')}
          value={incidentsBlanked ? '—' : incidentCount}
          sub={incidentsBlanked ? t('uptime.unavailable') : t('svc.incidents.sub')}
          colorClass={incidentsBlanked ? 'text-[var(--text2)]' : incidentCount > 0 ? 'text-[var(--amber)]' : 'text-[var(--text1)]'}
        />
        <MetricCard
          label={t('svc.mttr')}
          value={incidentsBlanked ? '—' : (recovery ? formatRecoveryMinShown(recovery.medianMin) : '—')}
          // #557 — headline is the median (typical) recovery; when a longer outage exists in the
          // window, surface it as "worst Xh Ym" so a 29h outage is never hidden by short blips.
          sub={incidentsBlanked ? t('uptime.unavailable')
            : !recovery ? t(noRecoveryKey)
            : recovery.maxMin > recovery.medianMin ? t('svc.recovery.worst').replace('{d}', formatRecoveryMinShown(recovery.maxMin))
            : t('svc.incidents.sub')}
          colorClass={incidentsBlanked ? 'text-[var(--text2)]' : recovery ? 'text-[var(--amber)]' : 'text-[var(--text2)]'}
        />
      </div>

      {/* ── AIWatch Score Breakdown ── */}
      {showsScoreCard(service) && !incidentsBlanked && (
        <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
          <div className={`flex items-center justify-between gap-3${showsScoreBreakdown(service) ? ' border-b border-[var(--border)]' : ''}`} style={{ padding: '12px 16px' }}>
            <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center flex-wrap gap-1.5 min-w-0">
              <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--teal)' }} />
              {t('score.label')}
              {showsScoreBreakdown(service) && (
                <span className="text-[var(--text2)] font-normal">— 30{t('settings.period.suffix')}</span>
              )}
              {/* #802 — a recently-added service (<30d coverage) is held out of the Reliability Ranking until a
                  full window accrues; note that explicitly. */}
              {service.coverageDays != null && service.coverageDays < 30 && (
                <span className="text-[var(--amber)] font-normal normal-case tracking-normal">· {t('score.coverage.insufficient')}</span>
              )}
            </div>
            {showsScoreBreakdown(service) && (
              <span className={`mono text-[18px] font-semibold shrink-0 ${SCORE_TEXT_CLASS[service.scoreGrade] ?? 'text-[var(--text2)]'}`}>
                {service.aiwatchScore}
              </span>
            )}
          </div>
          <div style={{ padding: showsScoreBreakdown(service) ? '16px' : '0 16px 12px' }}>
            {showsScoreBreakdown(service) && (
              <>
                <div className="flex flex-col gap-3">
                  {service.scoreBreakdown?.uptime != null ? (
                    <div className="flex items-center gap-3">
                      <span className="w-16 shrink-0 mono text-[10px] text-[var(--text2)]">{t('score.uptime')}</span>
                      <div className="flex-1 bg-[var(--bg3)] rounded-full" style={{ height: '6px' }}>
                        <div className="bg-[var(--teal)] rounded-full" style={{ height: '6px', width: `${(service.scoreBreakdown.uptime / 40) * 100}%` }} />
                      </div>
                      <span className="w-10 shrink-0 text-right mono text-[10px] text-[var(--text1)]">{service.scoreBreakdown.uptime}/40</span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-3">
                      <span className="w-16 shrink-0 mono text-[10px] text-[var(--text2)]">{t('score.uptime')}</span>
                      <span className="mono text-[10px] text-[var(--text2)]">{t('uptime.unavailable')}</span>
                    </div>
                  )}
                  {[
                    { label: t('score.incidents'), value: service.scoreBreakdown?.incidents, max: 25 },
                    { label: t('score.recovery'), value: service.scoreBreakdown?.recovery, max: 15 },
                  ].map(({ label, value, max }) => (
                    <div key={label} className="flex items-center gap-3">
                      <span className="w-16 shrink-0 mono text-[10px] text-[var(--text2)]">{label}</span>
                      <div className="flex-1 bg-[var(--bg3)] rounded-full" style={{ height: '6px' }}>
                        <div className="bg-[var(--teal)] rounded-full" style={{ height: '6px', width: `${((value ?? 0) / max) * 100}%` }} />
                      </div>
                      <span className="w-10 shrink-0 text-right mono text-[10px] text-[var(--text1)]">{value != null ? value : '—'}/{max}</span>
                    </div>
                  ))}
                  {service.scoreBreakdown?.responsivenessStatus === 'available' && service.scoreBreakdown?.responsiveness != null && (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center gap-3">
                        <span className="w-16 shrink-0 mono text-[10px] text-[var(--text2)]">{t('score.responsiveness')}</span>
                        <div className="flex-1 bg-[var(--bg3)] rounded-full" style={{ height: '6px' }}>
                          <div className="bg-[var(--purple)] rounded-full" style={{ height: '6px', width: `${(service.scoreBreakdown.responsiveness / 20) * 100}%` }} />
                        </div>
                        <span className="w-10 shrink-0 text-right mono text-[10px] text-[var(--text1)]">{service.scoreBreakdown.responsiveness}/20</span>
                      </div>
                      {/* #1002 — speed vs stability are two distinct axes (fast-but-jittery vs slow-but-steady)
                          that `responsiveness` sums and hides; show the split, parent bar stays authoritative. */}
                      {[
                        { label: t('score.responsiveness.speed'), value: service.scoreBreakdown?.speed },
                        { label: t('score.responsiveness.stability'), value: service.scoreBreakdown?.stability },
                      ].map(({ label, value }) => value != null && (
                        // Same label/bar/value column widths as the parent row above, so the bar TRACK
                        // stays aligned with every other row's — only the label text carries the "child
                        // of Resp." signal (└ prefix), never a row-level offset that breaks the grid.
                        <div key={label} className="flex items-center gap-3">
                          <span className="w-16 shrink-0 mono text-[9px] text-[var(--text2)]">└ {label}</span>
                          <div className="flex-1 bg-[var(--bg3)] rounded-full" style={{ height: '4px' }}>
                            <div className="bg-[var(--purple)] rounded-full" style={{ height: '4px', width: `${(value / 10) * 100}%`, opacity: 0.7 }} />
                          </div>
                          <span className="w-10 shrink-0 text-right mono text-[9px] text-[var(--text2)]">{value}/10</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {/* 'insufficient' has actionable info (`responsivenessNoteKey`); 'unavailable' is a transient
                      KV race window of seconds — surfacing it as user-visible text would be alarmist with no recourse,
                      so we collapse it to the 'unsupported' (hidden row) branch. */}
                  {service.scoreBreakdown?.responsivenessStatus === 'insufficient' && (
                    <div className="flex items-center gap-3">
                      <span className="w-16 shrink-0 mono text-[10px] text-[var(--text2)]">{t('score.responsiveness')}</span>
                      <span className="mono text-[10px] text-[var(--text2)] break-keep">{t(responsivenessNoteKey(service))}</span>
                    </div>
                  )}
                </div>
                {service.scoreConfidence !== 'high' && (
                  <div className="mono text-[9px] text-[var(--text2)]" style={{ marginTop: '10px' }}>
                    * {t('score.no_uptime')}
                  </div>
                )}
              </>
            )}
            {/* #681 — contextual link to the public methodology page (#673). Same-tab internal nav
                with a "→" affordance — NOT the ↗+new-tab used for the EXTERNAL Official Status link
                above (methodology is our own page, so a new tab would be the wrong convention). */}
            <div style={{ marginTop: showsScoreBreakdown(service) ? '12px' : 0 }}>
              <a
                href="/methodology#score"
                onClick={() => trackEvent('click_methodology', { location: 'service_details', source: 'score_breakdown' })}
                className="mono text-[10px] text-[var(--blue)] hover:underline cursor-pointer"
              >
                {t('ranking.aboutScore')} →
              </a>
            </div>
          </div>
        </section>
      )}

      {/* ── 24h Latency Trend — shows chart when hourly KV data exists ── */}
      {showsLatencyTrend(service, probeServiceIds) && <ServiceLatencyTrend service={service} t={t} hourlyData={filterLast24h(probe24h)} />}

      {/* ── Regional Availability (only for services with defined regions) ── */}
      {SERVICE_REGIONS[service.id] && <RegionalAvailability service={service} t={t} />}

      {/* ── Per-component breakdown (#604) — grouped with the Region card (same
          per-dimension status pattern) in the drill-down zone, right before the
          incident history block ── */}
      <ComponentBreakdown service={service} t={t} />

      <ScheduledMaintenance service={service} t={t} lang={lang} />

      {/* ── Bottom: Incident History + Calendar (2-col on desktop) ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2" style={{ gap: '10px' }}>

        {/* Incident History */}
        <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
            <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
              <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--red)' }} />
              {t('svc.incidents.history')}
            </div>
            <span className="mono text-[10px] text-[var(--text2)]">{t('incidents.period.7d')}</span>
          </div>
          <div style={{ padding: '16px' }}>
            {incidentsBlanked || NO_INCIDENT_SUPPORT.has(service.id) ? (
              <div className="flex items-center gap-2">
                <span className="text-[var(--text2)] text-sm" aria-hidden="true">—</span>
                <span className="text-xs text-[var(--text2)]">{t('uptime.unavailable')}</span>
              </div>
            ) : incidentCount === 0 ? (
              <div className="flex items-center gap-2">
                <span className="text-[var(--green)] text-sm" aria-hidden="true">✓</span>
                <span className="text-xs text-[var(--text2)]">{t('svc.no.incidents')}</span>
              </div>
            ) : (
              <div className="flex flex-col" style={{ gap: '8px' }}>
                {visibleIncidents.map((row) => row.kind === 'group' ? (
                  <IncidentGroupRow key={`group:${row.dayKey}:${row.normalizedTitle}`} group={row} t={t} lang={lang} />
                ) : (
                  <IncidentRow key={row.incident.id} incident={row.incident} isRecentlyRecovered={!!(recentlyRecovered[service.id] ?? []).includes(row.incident.id)} t={t} lang={lang} />
                ))}
                {(hiddenIncidentCount > 0 || historyExpanded) && groupedIncidents.length > INCIDENT_HISTORY_PREVIEW && (
                  <button
                    type="button"
                    onClick={() => setHistoryExpanded((v) => !v)}
                    aria-expanded={historyExpanded}
                    className="mono text-[10px] text-[var(--text2)] hover:text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5 self-start"
                    style={{ padding: '6px 2px' }}
                  >
                    <span aria-hidden="true">{historyExpanded ? '▴' : '▾'}</span>
                    {historyExpanded
                      ? t('svc.incidents.showLess')
                      : t('svc.incidents.showMore').replace('{n}', String(hiddenIncidentCount))}
                  </button>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Status Calendar — hidden when calendarDays is 0 (no reliable data) or the source is STALE
            (#591 — a frozen incident feed paints a 30-day all-green calendar, contradicting the
            blanked cards above). Estimate-only services keep the calendar (existing behaviour — their
            window isn't frozen, just lacks a published uptime %). */}
        {calendarDays > 0 && !service.incidentSourceStale && <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
            <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
              <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--green)' }} />
              {t('svc.cal.legend')}
            </div>
            <div className="flex gap-3">
              {['operational', 'minor', 'major', 'critical'].map((s) => (
                <div key={s} className="flex items-center gap-1">
                  <span className={`rounded-sm ${CALENDAR_CLASS[s]}`} style={{ width: '8px', height: '8px' }} />
                  <span className="text-[9px] mono text-[var(--text2)]">{t(`cal.status.${s}`)}</span>
                </div>
              ))}
            </div>
          </div>
          <div style={{ padding: '16px' }}>
            <div className="flex flex-wrap" style={{ gap: '2px' }}>
              {calendarData.map((status, i) => (
                <CalendarCell key={i} status={status} date={calendarDate(i, lang, calendarDays)} t={t} incidentTitles={calendarIncidentTitles[i]} />
              ))}
            </div>
            <div className="flex justify-between mono text-[9px] text-[var(--text2)]" style={{ marginTop: '6px' }}>
              <span>{calendarDays}{t('settings.period.suffix')} {t('svc.cal.ago.suffix')}</span>
              <span>{t('svc.cal.today')}</span>
            </div>
            {calendarIncidentTitles.some((titles) => titles.length > 0) && (
              <div className="flex items-center gap-1" style={{ marginTop: '8px' }}>
                <span className={`relative rounded-sm shrink-0 ${CALENDAR_CLASS.operational}`} style={{ width: '8px', height: '8px', opacity: CALENDAR_OPACITY.operational }}>
                  <NoDowntimeCorner size="4px" />
                </span>
                <span className="text-[9px] mono text-[var(--text2)]">{t('cal.noDowntime.legend')}</span>
              </div>
            )}
          </div>
        </section>}

      {/* ── #575 — gated "Recent user reports" for this service. reportFeed only carries this
            service when the worker confirmed an independent signal corroborates (so it never
            contradicts an operational badge). Absent otherwise → section not rendered. ── */}
      {(reportFeed?.[service.id]?.length ?? 0) > 0 && (
        <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
            <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
              <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--purple)' }} />
              {t('report.feed.title')}
            </div>
            <span className="mono text-[10px] text-[var(--text2)]">{t('report.feed.sub')}</span>
          </div>
          <div style={{ padding: '16px' }}>
            <RecentUserReports items={(reportFeed[service.id] ?? []).map((e) => ({ cat: e.cat, desc: e.desc, ts: e.ts }))} />
          </div>
        </section>
      )}

      {/* ── Security Alerts (service-specific) ── */}
      {(() => {
        if (!securityAlerts?.length) return null
        // #785/#821 — OSV and NVD (#949) match by mapped service id; HN matches by service name
        // (exact) or, when only the provider is named, the provider's single primary service (no
        // sibling fan-out). Logic + OSV_SERVICE_MAP/NVD_SERVICE_MAP in src/utils/securityAlerts.js.
        const filtered = filterSecurityAlertsForService(securityAlerts, service, services)
        if (filtered.length === 0) return null
        // #785 — first SECURITY_PREVIEW, rest behind a toggle (same as incident history).
        const visibleAlerts = securityExpanded ? filtered : filtered.slice(0, SECURITY_PREVIEW)
        const hiddenAlertCount = filtered.length - visibleAlerts.length
        return (
          <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
            <div className="border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
              <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
                <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--purple)' }} />
                {t('svc.security')}
              </div>
            </div>
            <div style={{ padding: '16px' }} className="flex flex-col gap-2">
              {/* #326: EPSS-based prefix. Operators triage "🔥 actively exploited"
                 before anything else; ≥EPSS_ELEVATED is "elevated, prioritize this week".
                 Below EPSS_ELEVATED we skip the prefix to avoid crowding low-signal advisories.
                 Thresholds must stay in sync with EPSS_ACTIVE / EPSS_ELEVATED in
                 worker/src/security-monitor.ts. */}
              {visibleAlerts.map((a, i) => {
                const safeUrl = a.url?.startsWith('https://') ? a.url : '#'
                const srcLabel = securitySourceLabel(a.source)
                const epss = a.epssPercentile
                let epssPrefix = null
                if (typeof epss === 'number') {
                  if (epss >= 0.8) epssPrefix = { tag: '🔥', color: 'var(--red)' }
                  else if (epss >= 0.5) epssPrefix = { tag: '⚠️', color: 'var(--amber)' }
                }
                return (
                  <a key={i} href={safeUrl} target="_blank" rel="noopener noreferrer"
                    className="flex items-start gap-2 text-[12px] text-[var(--text1)] hover:text-[var(--purple)]"
                  >
                    <span className="shrink-0">{a.severity === 'critical' ? '🔴' : a.severity === 'high' ? '🟠' : '🟡'}</span>
                    {epssPrefix && (
                      <span className="shrink-0 mono text-[10px]" style={{ color: epssPrefix.color }}
                        title={`EPSS ${Math.round(epss * 100)}th percentile — ${epss >= 0.8 ? 'actively exploited' : 'elevated exploit risk'}`}
                      >{epssPrefix.tag}</span>
                    )}
                    {/* #949 — label every finding by WHAT it's about (제품/SDK/뉴스). A CVE in the
                       product itself is the headline signal OSV/HN can't surface, so it takes the
                       accent colour while SDK/news stay muted. Mapping: utils/securityAlerts.js */}
                    {srcLabel && (
                      <span className="shrink-0 mono uppercase" title={t(`svc.security.src.${srcLabel}.title`)}
                        style={{
                          fontSize: '9px', letterSpacing: '0.05em', borderRadius: '3px',
                          padding: '1px 5px', lineHeight: 1.5,
                          color: srcLabel === 'product' ? 'var(--purple)' : 'var(--text2)',
                          border: `1px solid ${srcLabel === 'product' ? 'var(--purple)' : 'var(--border)'}`,
                        }}
                      >{t(`svc.security.src.${srcLabel}`)}</span>
                    )}
                    <span className="truncate">{a.title}</span>
                  </a>
                )
              })}
              {(hiddenAlertCount > 0 || securityExpanded) && filtered.length > SECURITY_PREVIEW && (
                <button
                  type="button"
                  onClick={() => setSecurityExpanded((v) => !v)}
                  aria-expanded={securityExpanded}
                  className="mono text-[10px] text-[var(--text2)] hover:text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5 self-start"
                  style={{ padding: '6px 2px' }}
                >
                  <span aria-hidden="true">{securityExpanded ? '▴' : '▾'}</span>
                  {securityExpanded
                    ? t('svc.incidents.showLess')
                    : t('svc.incidents.showMore').replace('{n}', String(hiddenAlertCount))}
                </button>
              )}
            </div>
          </section>
        )
      })()}

      {/* ── Badge Embed ── */}
      <section className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
        <div className="border-b border-[var(--border)]" style={{ padding: '12px 16px' }}>
          <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
            <span className="rounded-full shrink-0" style={{ width: '5px', height: '5px', background: 'var(--teal)' }} />
            {t('svc.badge')}
          </div>
        </div>
        <div style={{ padding: '16px' }}>
          <div className="flex items-center gap-3" style={{ marginBottom: '12px' }}>
            <img src={`${(import.meta.env.VITE_API_URL || 'http://localhost:8788').replace('/api/status', '')}/badge/${service.id}`} alt={`${service.name} status`} height="20" />
            {service.uptime30d != null && !isUnreliableData && <img src={`${(import.meta.env.VITE_API_URL || 'http://localhost:8788').replace('/api/status', '')}/badge/${service.id}?uptime=true`} alt={`${service.name} uptime`} height="20" />}
          </div>
          <BadgeCode serviceId={service.id} serviceName={service.name} t={t} />
        </div>
      </section>

      </div>

    </div>
  )
}
