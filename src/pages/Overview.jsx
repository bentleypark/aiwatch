// Overview — summary stats, service grid, recent incidents, latency rankings, AI panel.
// Design mockup: svc-card with left border, provider, 3-col metrics, variable-height history bars.

import { useState, useEffect, useMemo, useId, useRef, Fragment } from 'react'
import IncidentTimeline from '../components/IncidentTimeline'
import ReportModal from '../components/ReportModal'
import RecentUserReports from '../components/RecentUserReports'
import { useLang } from '../hooks/useLang'
import { usePage } from '../utils/pageContext'
import { usePolling } from '../hooks/usePolling'
import { useSettings } from '../hooks/useSettings'
import { trackEvent } from '../utils/analytics'
import { isUnreliableUptime, noOfficialUptime } from '../utils/serviceReliability'
import { buildRecoveredRows, recoveredDetailText } from '../utils/recoveredGrouping'
import { SCORE_BG_CLASS, SCORE_BADGE_CLASS, SERVICE_CATEGORIES, getGroupedFallbacksExcludingRegionSwitchable, ALL_SERVICES_FEED_URL, outboundReferralUrl, sendReferralBeacon } from '../utils/constants'
import RssCopyIcon from '../components/RssCopyIcon'
import SlackInstallLink from '../components/SlackInstallLink'
import { regionStatusOf } from '../utils/regionStatus'
import { buildCalendarFromIncidents, calendarDaysOf } from '../utils/calendar'
import { groupBadgeText, hidesEntryStatus } from '../utils/groupLabels'
import { compareIncidents, compareGroupedRows, getContextualTime, dominantGroupStatus, sumGroupDuration, formatDurationMs, incidentDurationText, incidentDisplayStatus } from '../utils/incidentSort'
import { groupIncidents } from '../utils/incidentGrouping'
import { incidentNote } from '../utils/incidentNote'
import { formatTime, formatDate } from '../utils/time'
import SkeletonUI from '../components/SkeletonUI'
import StatusPill from '../components/StatusPill'
import { resolveStatusDisplay, sourceFlagsOf, displayStatusOf, isDisplayAffected, isDisplayOperational } from '../utils/statusDisplay'
import EmptyState from '../components/EmptyState'
import { showRecoveredChip, isMonitoringOnly } from '../utils/liveIncident'
import { rankedByLatency } from '../utils/latencyRanking'
import { latencyCardState, overviewLatencyCell, latestProbeData } from '../utils/latencyCard'
import { mergeReferenceRows, openReferenceRows } from '../utils/referenceIncidents'
import { buildAffectedEntries, buildMonitoringEntries, hasPopoverApi, isEntryExpandable, issueSort, otherOpenIncidentsOf } from '../utils/affectedServices'
import { sharedUpstreamGroups } from '../../worker/src/shared-upstream'
import { rowHighlight } from '../utils/rowHighlight'
import { formatMaintenanceRange, maintenancePhaseKey, maintenanceWindowsOf } from '../utils/maintenance'

// ── Status color maps ────────────────────────────────────────

// Border-left now applied via inline style in ServiceCard

// Calendar cell status → bar color (#663 impact-aligned keys, matches CALENDAR_CLASS in ServiceDetails)
const HISTORY_CLASS = {
  operational:  'bg-[var(--green)]',
  minor:        'bg-[var(--yellow)]',
  major:        'bg-[var(--amber)]',
  critical:     'bg-[var(--red)]',
}

const INC_BAR_CLASS = {
  ongoing:        'bg-[var(--red)]',
  investigating:  'bg-[var(--red)]',
  identified:     'bg-[var(--red)]',
  monitoring:     'bg-[var(--amber)]',
  resolved:       'bg-[var(--green)]',
  continuing:     'bg-[var(--red)]',
}

// ── Sub-components ───────────────────────────────────────────

const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-hi)]'

const STAT_TOP_COLOR = {
  'text-[var(--green)]': 'var(--green)',
  'text-[var(--amber)]': 'var(--amber)',
  'text-[var(--red)]':   'var(--red)',
  'text-[var(--blue)]':  'var(--blue)',
}

function StatCard({ value, sub, labelKey, colorClass, index, t }) {
  const topColor = STAT_TOP_COLOR[colorClass] ?? 'var(--border)'
  return (
    <div
      className="relative bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden animate-[fade-in_0.3s_ease_both]"
      style={{ padding: '14px 16px', animationDelay: `${index * 80}ms` }}
    >
      <span className="absolute top-0 left-0 right-0 h-px" style={{ background: topColor }} />
      <div className="mono text-[9px] text-[var(--text2)] uppercase tracking-wider" style={{ letterSpacing: '0.1em', marginBottom: '6px' }}>
        {t(labelKey)}
      </div>
      <div className={`mono text-[26px] font-semibold leading-none ${colorClass}`} style={{ marginBottom: '4px' }}>
        {value}
      </div>
      {sub && <div className="mono text-[10px] text-[var(--text2)]">{sub}</div>}
    </div>
  )
}

// Variable-height history bars matching design mockup (18px container, bars 4-18px)
function HistoryBars({ history, compact }) {
  const h = compact ? 10 : 18
  const bars = compact ? history.slice(-30) : history
  return (
    <div className="flex gap-[2px] items-end" style={{ height: `${h}px` }} aria-hidden="true">
      {bars.map((status, i) => {
        const cls = HISTORY_CLASS[status] ?? HISTORY_CLASS.operational
        const baseH = compact
          ? (status === 'operational' ? 6 + ((i * 7 + 3) % 5) : 3 + ((i * 5) % 4))
          : (status === 'operational' ? 12 + ((i * 7 + 3) % 7) : 4 + ((i * 5) % 6))
        return (
          <div
            key={i}
            className={`flex-1 rounded-sm ${cls}`}
            style={{ height: `${baseH}px`, opacity: status === 'operational' ? 0.6 : 0.8, minHeight: compact ? '3px' : '4px' }}
          />
        )
      })}
    </div>
  )
}

function ServiceCard({ service, index, onClick, t, lang, isRecovered, latencyCell }) {
  const incidentCount = (service.incidents ?? []).filter((i) => i.status !== 'resolved').length
  // #591 — blank UPTIME / score for estimate-no-data OR stale-source (showing frozen/assumed figures
  // as current would mislead). #653 — the incident COUNT, however, is the LIVE list and blanks only for
  // a stale/frozen feed, NOT for estimate-no-data: an estimate-only service with a live informational
  // incident has a baseless uptime but a real incident count (matches ServiceDetails `incidentsBlanked`).
  const isUnreliable = isUnreliableUptime(service)
  const incidentsBlanked = !!service.incidentSourceStale
  const calendarDays = calendarDaysOf(service)
  const hasUptime = service.uptime30d != null && !isUnreliable
  const uptimeColor = !hasUptime ? 'text-[var(--text2)]' : service.uptime30d >= 99 ? 'text-[var(--green)]' : service.uptime30d >= 97 ? 'text-[var(--amber)]' : 'text-[var(--red)]'
  const uptimeStr = hasUptime ? `${service.uptime30d.toFixed(2)}%` : t('uptime.unavailable.short')
  const scoreStr = service.aiwatchScore != null ? `${service.aiwatchScore} ${service.scoreGrade}` : null
  // #1004 — one derivation of the source flags, shared by the pill, the stripe, and the banner/stats
  // filters, so those surfaces can never disagree about whether this service is affected.
  const [sourceDead, sourceUnknown] = sourceFlagsOf(service)
  const statusDisplay = resolveStatusDisplay(service.status, service.partialCount, sourceDead, sourceUnknown)
  const nextMaintenance = maintenanceWindowsOf(service)[0]
  const maintenanceChip = nextMaintenance && (
    <span data-testid="maintenance-chip" className="mono text-[9px] rounded border border-[var(--blue)] whitespace-nowrap" style={{ color: 'var(--blue)', padding: '2px 7px' }}
          title={`${nextMaintenance.title} · ${formatMaintenanceRange(nextMaintenance, lang)}`}>
      {t(maintenancePhaseKey(nextMaintenance))}
    </span>
  )

  return (
    <button
      onClick={onClick}
      // #1034 — stable hook for the filter-tab e2e, which counts rendered cards and asserts they
      // match the active tab's own badge count. A structural selector can't do it: ServiceCard
      // itself contains a `grid` (the metrics row), so `div.grid > button` is ambiguous, and the
      // section grid's responsive classes are styling, not contract. Mirrors the existing
      // `data-testid="supply-chain-banner"` precedent below.
      data-testid="service-card"
      className="w-full text-left bg-[var(--bg1)] border border-[var(--border)] rounded-lg
                 hover:border-t-[var(--border-hi)] hover:border-r-[var(--border-hi)] hover:border-b-[var(--border-hi)] transition-colors animate-[fade-in_0.3s_ease_both]"
      style={{
        animationDelay: `${index * 80}ms`,
        // #744 — match the StatusPill badge: partial (operational + partialCount) → yellow, not green.
        // #1004 — drive the border from the SAME resolved display state as the pill, so an
        // unreadable-source card can't pair a neutral "Unknown" pill with an alarming amber border.
        borderLeft: `3px solid ${
          statusDisplay === 'down' ? 'var(--red)'
          : statusDisplay === 'degraded' ? 'var(--amber)'
          : statusDisplay === 'partial' ? 'var(--yellow)'
          : statusDisplay === 'unknown' ? 'var(--border-hi)'
          : 'var(--green)'}`,
      }}
    >
      {/* ── Mobile compact layout ── */}
      <div className="md:hidden" style={{ padding: '10px 12px' }}>
        <div className="flex justify-between items-center" style={{ marginBottom: '4px' }}>
          <span className="text-[13px] font-medium text-[var(--text0)] truncate min-w-0">{service.name}</span>
          <div className="flex items-center gap-1.5">
            {isRecovered && <span className="mono text-[9px] rounded" style={{ color: 'var(--blue)', background: 'var(--blue-dim)', padding: '3px 8px' }}>{t('overview.recovered')}</span>}
            <StatusPill status={service.status} partialCount={service.partialCount} sourceDead={sourceDead} sourceUnknown={sourceUnknown} />
          </div>
        </div>
        <div className="flex items-center justify-between" style={{ marginBottom: '4px' }}>
          <span className="mono text-[10px] text-[var(--text2)]">
            <span className={uptimeColor}>{uptimeStr}</span>
            {!incidentsBlanked && incidentCount > 0 && <>{' · '}<span className="text-[var(--red)]">{incidentCount}{t('overview.card.incidents.compact')}</span></>}
            {!incidentsBlanked && scoreStr && <>{' · '}{scoreStr}</>}
          </span>
          {maintenanceChip}
        </div>
        <HistoryBars history={buildCalendarFromIncidents(service.incidents, service.dailyImpact, calendarDays, service.status, service.dailyImpactComplete)} compact />
      </div>

      {/* ── Desktop full layout ── */}
      <div className="hidden md:block" style={{ padding: '14px' }}>
        <div className="flex justify-between items-start" style={{ marginBottom: '10px' }}>
          <div>
            <div className="text-[13px] font-medium text-[var(--text0)]" style={{ marginBottom: '2px' }}>{service.name}</div>
            <div className="mono text-[10px] text-[var(--text2)]">{service.provider}</div>
          </div>
          <div className="flex items-center gap-1.5">
            {isRecovered && <span className="mono text-[9px] rounded" style={{ color: 'var(--blue)', background: 'var(--blue-dim)', padding: '3px 8px' }}>{t('overview.recovered')}</span>}
            <StatusPill status={service.status} partialCount={service.partialCount} sourceDead={sourceDead} sourceUnknown={sourceUnknown} />
          </div>
        </div>
        {maintenanceChip && <div className="flex justify-end" style={{ marginTop: '-4px', marginBottom: '10px' }}>{maintenanceChip}</div>}

        <div className="grid grid-cols-3" style={{ gap: '6px', marginBottom: '10px', textAlign: 'center' }}>
          <div>
            <div className={`mono text-[13px] font-medium ${latencyCell.colorClass}`}>{latencyCell.text}</div>
            <div className="mono text-[9px] text-[var(--text2)]" style={{ letterSpacing: '0.04em' }}>{latencyCell.label}</div>
          </div>
          <div>
            <div className={`mono text-[13px] font-medium ${uptimeColor}`} title={!hasUptime ? t(noOfficialUptime(service) ? 'uptime.noOfficial.tooltip' : 'uptime.unavailable.tooltip') : undefined}>
              {uptimeStr}
            </div>
            <div className="mono text-[9px] text-[var(--text2)]" style={{ letterSpacing: '0.04em' }}>{t('overview.card.uptime')}</div>
          </div>
          <div>
            <div className={`mono text-[13px] font-medium ${incidentsBlanked ? 'text-[var(--text2)]' : 'text-[var(--text0)]'}`}>{incidentsBlanked ? '—' : incidentCount}</div>
            <div className="mono text-[9px] text-[var(--text2)]" style={{ letterSpacing: '0.04em' }}>{t('overview.card.incidents')}</div>
          </div>
        </div>

        {service.aiwatchScore != null && !incidentsBlanked && (
          <div className="flex items-center gap-2" style={{ marginBottom: '8px' }}>
            <span className="mono text-[9px] text-[var(--text2)]">{t('score.bar.label')}</span>
            <div className="flex-1 bg-[var(--bg3)] rounded-full" style={{ height: '4px' }}>
              <div className={`rounded-full ${SCORE_BG_CLASS[service.scoreGrade] ?? 'bg-[var(--bg3)]'}`}
                   style={{ height: '4px', width: `${service.aiwatchScore}%` }} />
            </div>
            <span className={`mono text-[10px] font-medium rounded ${SCORE_BADGE_CLASS[service.scoreGrade] ?? 'bg-[var(--bg3)] text-[var(--text0)]'}`}
                  style={{ padding: '2px 6px' }}>
              {service.aiwatchScore} {service.scoreGrade}
            </span>
          </div>
        )}

        <HistoryBars history={buildCalendarFromIncidents(service.incidents, service.dailyImpact, calendarDays, service.status, service.dailyImpactComplete)} />
      </div>
    </button>
  )
}

// Score color maps from constants

// Filter: pill-style segment control per design mockup
// #1004 — `operationalCount` is PASSED IN, not derived as `total - issueCount`. Deriving it assumed the
// two buckets partition the roster, which they don't: a `partial` service (#722 — up overall, some
// components affected) and an `unknown` one (source unreadable) are in neither. The derived badge then
// counted them while the list didn't render them.
function FilterTabs({ filter, setFilter, total, operationalCount, issueCount, downCount, t }) {
  const tabs = [
    { key: 'all',         labelKey: 'overview.filter.all',        count: total },
    { key: 'operational', labelKey: 'overview.filter.operational', count: operationalCount },
    { key: 'issues',      labelKey: 'overview.filter.issues',      count: issueCount },
  ]
  return (
    <div className="flex bg-[var(--bg2)] rounded-[6px] border border-[var(--border)]" style={{ padding: '2px', gap: '1px' }}>
      {tabs.map((tab) => (
        <button
          key={tab.key}
          onClick={() => { setFilter(tab.key); trackEvent('change_filter', { filter: tab.key }) }}
          className={`mono text-[10px] rounded transition-all cursor-pointer`}
          style={{
            padding: '4px 10px',
            letterSpacing: '0.04em',
            whiteSpace: 'nowrap',
            background: filter === tab.key ? 'var(--bg-selected)' : 'transparent',
            color: filter === tab.key ? 'var(--text0)' : 'var(--text2)',
          }}
        >
          {t(tab.labelKey)} <span style={{ marginLeft: '2px' }}>{tab.count}</span>
          {tab.key === 'issues' && issueCount > 0 && (
            <span
              className="inline-block rounded-full"
              style={{
                width: '6px', height: '6px', marginLeft: '6px', verticalAlign: 'middle',
                background: downCount > 0 ? 'var(--red)' : 'var(--amber)',
              }}
            />
          )}
        </button>
      ))}
    </div>
  )
}

// Service categories rendered as Overview sections (mirrors the sidebar taxonomy, #646; dev-audience
// ordering, #658). Order matches SERVICE_CATEGORIES key order — keep the two in sync. 'all' is the
// meta-bucket (no section of its own); the seven below partition every service.
const SECTION_KEYS = ['llm', 'agents', 'voice', 'inference', 'observability', 'video', 'image', 'apps']
const CATEGORY_TAB_KEYS = ['all', ...SECTION_KEYS]

// Category selector on the Overview itself (#646) — mirrors the sidebar's category filter so the
// active category is both visible AND changeable from the main screen, including on mobile where the
// sidebar is hidden behind the hamburger. Drives the same shared `categoryFilter` (usePage).
function CategoryTabs({ categoryFilter, setCategoryFilter, t }) {
  return (
    <div className="flex flex-wrap" style={{ gap: '4px' }} role="tablist" aria-label={t('nav.services')}>
      {CATEGORY_TAB_KEYS.map((key) => {
        const active = categoryFilter === key
        return (
          <button
            key={key}
            role="tab"
            aria-selected={active}
            onClick={() => { setCategoryFilter(key); trackEvent('category_filter', { category: key, location: 'overview' }) }}
            className="mono text-[10px] rounded transition-all cursor-pointer"
            style={{
              padding: '4px 10px',
              letterSpacing: '0.03em',
              whiteSpace: 'nowrap',
              background: active ? 'var(--bg-selected)' : 'var(--bg2)',
              color: active ? 'var(--text0)' : 'var(--text2)',
              border: active ? '1px solid var(--border-hi)' : '1px solid var(--border)',
            }}
          >
            {t(SERVICE_CATEGORIES[key].labelKey)}
          </button>
        )
      })}
    </div>
  )
}

// #2013 — a row header and its detail. With the Popover API the detail floats under the header, so
// the grid row it sits in never grows; without it, or when `inline`, the detail expands in place.
function ExpandableDetail({ expandable, inline = false, renderHeader, children, layoutClass = '', hoverClass = 'hover:bg-[var(--bg2)]', style, staticStyle = style, inlineStyle, inlineClass, testIds = {}, t }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const titleId = useId()
  const headerRef = useRef(null)
  const panelRef = useRef(null)
  const floating = expandable && !inline && hasPopoverApi()
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    const onBeforeToggle = (e) => { if (e.newState === 'open') setExpanded(true) }
    const onToggle = (e) => setExpanded(e.newState === 'open')
    panel.addEventListener('beforetoggle', onBeforeToggle)
    panel.addEventListener('toggle', onToggle)
    return () => {
      panel.removeEventListener('beforetoggle', onBeforeToggle)
      panel.removeEventListener('toggle', onToggle)
    }
  }, [floating])
  const header = renderHeader({ expanded, titleId })
  if (!expandable) {
    return <div data-testid={testIds.header} className={layoutClass || undefined} style={staticStyle}>{header}</div>
  }
  const headerClass = `${layoutClass} cursor-pointer ${hoverClass} rounded transition-colors ${FOCUS_RING}`
  if (floating) {
    const closePanel = () => { panelRef.current?.hidePopover(); headerRef.current?.focus() }
    return (
      <>
        <button
          ref={headerRef}
          type="button"
          data-testid={testIds.header}
          popoverTarget={panelId}
          className={`w-[calc(100%+8px)] text-left ${headerClass}`}
          style={style}
        >
          {header}
        </button>
        <dialog
          ref={panelRef}
          id={panelId}
          popover="auto"
          aria-labelledby={titleId}
          data-testid={testIds.panel}
          className="anchored-detail-panel"
        >
          <div className="sticky top-0 z-10 flex justify-end bg-[var(--bg1)]" style={{ paddingTop: '6px' }}>
            <button
              type="button"
              onClick={closePanel}
              aria-label={t('modal.close')}
              className="text-[var(--text1)] hover:text-[var(--text0)] transition-colors"
              style={{ fontSize: '16px', lineHeight: 1, padding: '2px 6px' }}
            >
              ×
            </button>
          </div>
          {expanded && children}
        </dialog>
      </>
    )
  }
  return (
    <details open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary
        data-testid={testIds.header}
        className={`list-none [&::-webkit-details-marker]:hidden ${headerClass}`}
        style={style}
      >
        {header}
      </summary>
      {expanded && <div className={inlineClass} style={inlineStyle}>{children}</div>}
    </details>
  )
}

// Grouped flap incidents (same title, same day) — compact expandable row (#496)
export function GroupIncidentItem({ group, lang, t }) {
  // Use canonical dominantGroupStatus (handles 'ongoing' alias + uniformStatus fast-path)
  const dominantStatus = dominantGroupStatus(group)
  const barCls = INC_BAR_CLASS[dominantStatus] ?? INC_BAR_CLASS.resolved
  // entries[0] is newest because Overview pre-sorts input by compareIncidents before groupIncidents()
  const representative = group.entries[0]
  const serviceName = representative.serviceName ?? representative.affectedNames?.[0] ?? ''
  const dateStr = group.run
    ? formatDate(group.startDay, lang, { dayOnly: true, day: group.startDay })
    : formatDate(group.rangeEnd, lang).split(' ').slice(0, 2).join(' ')
  // Show the SUM of all grouped flips' downtime (labeled "총"/"total"), not just
  // the newest entry's duration — a "×N" group's impact is every flip combined.
  // Reuses the canonical sumGroupDuration/formatDurationMs shared with Incidents.jsx;
  // null when nothing has resolved yet → falls back to the monitoring/ongoing label.
  const summed = sumGroupDuration(group)
  // #1390 — `null` here falls through to the "ongoing" label below, so a group whose entries are all
  // resolved-with-unrecoverable-start used to read as running. It is stated, not fallen through.
  const totalDuration = summed.resolvedCount === 0
    ? (summed.unknownCount > 0 && !summed.hasOngoing ? t('incidents.duration.unknown') : null)
    : summed.hasOngoing || summed.unknownCount > 0
      ? `${t('overview.incidents.total').replace('{d}', formatDurationMs(summed.totalMs))} + ${t(summed.hasOngoing ? 'incidents.duration.ongoing' : 'incidents.duration.unknown')}`
      : t('overview.incidents.total').replace('{d}', formatDurationMs(summed.totalMs))
  return (
    <div style={{ marginBottom: '8px' }}>
      <ExpandableDetail
        expandable
        layoutClass="flex gap-2.5 items-start"
        style={{ padding: '2px 4px', margin: '-2px -4px' }}
        inlineClass="border-l-2 border-[var(--border)]"
        inlineStyle={{ marginLeft: '6px', paddingLeft: '8px', paddingTop: '4px', background: 'var(--bg0)', borderRadius: '0 4px 4px 0' }}
        testIds={{ header: 'incident-group-header', panel: 'incident-group-panel' }}
        t={t}
        renderHeader={({ expanded, titleId }) => (
          <>
            <span
              className="block mono text-[10px] text-[var(--text2)] whitespace-nowrap shrink-0"
              style={{ width: '52px', paddingTop: '1px' }}
              title={`${dateStr} · ${group.count} occurrences`}
            >
              {dateStr}
            </span>
            <span className={`block w-[2px] rounded self-stretch ${barCls}`} style={{ minHeight: '32px' }} />
            <span className="block flex-1 min-w-0">
              <span className="flex items-center gap-1.5 flex-wrap" style={{ marginBottom: '2px' }}>
                <span id={titleId} className="text-[12px] font-medium text-[var(--text0)] line-clamp-2">
                  {serviceName} — {group.heading}
                </span>
                <span
                  className="shrink-0 mono bg-[var(--bg3)] text-[var(--text2)]"
                  style={{ fontSize: '9px', padding: '1px 5px', borderRadius: '3px', letterSpacing: '0.04em' }}
                >
                  {group.run ? groupBadgeText(group, t) : `×${group.count}`}
                </span>
                <span className="shrink-0 text-[9px] text-[var(--text2)]" aria-hidden="true">
                  {expanded ? '▾' : '▸'}
                </span>
              </span>
              <span className="block mono text-[10px] text-[var(--text2)]">
                {totalDuration
                  ?? (dominantStatus === 'monitoring' ? t('overview.incidents.monitoring') : t('incidents.status.ongoing'))}
              </span>
            </span>
          </>
        )}
      >
        {group.entries.map(inc => (
          <IncidentItem key={inc.id} incident={{ ...inc, serviceName: inc.serviceName ?? serviceName, affectedNames: inc.affectedNames ?? [serviceName] }} hideStatus={hidesEntryStatus(group, inc)} onInset inline lang={lang} t={t} />
        ))}
      </ExpandableDetail>
    </div>
  )
}

// Incident item with time + bar + content + timeline
export function IncidentItem({ incident, lang, t, hideStatus = false, onInset = false, inline = false }) {
  const barCls = hideStatus ? 'bg-[var(--border-hi)]' : INC_BAR_CLASS[incidentDisplayStatus(incident)] ?? INC_BAR_CLASS.resolved
  const hasTimeline = (incident.timeline ?? []).length > 0
  const expandable = hasTimeline || incident.derived === 'status_history'
  // #406: align the displayed date with the sort axis (`getLatestActivity`).
  // Resolved → resolvedAt; monitoring/ongoing with a fresh timeline → last update;
  // else startedAt. Tooltip exposes the full label so users can still tell whether
  // the date is the start, an update, or the resolution.
  const ctx = getContextualTime(incident, t)
  const name = incident.affectedNames?.length > 1 ? incident.affectedNames.join(', ') : incident.serviceName
  const durationText = incidentDurationText(incident, t, incident.status === 'monitoring' ? t('overview.incidents.monitoring') : t('incidents.status.ongoing'))
  return (
    <div style={{ marginBottom: '8px' }}>
      <ExpandableDetail
        expandable={expandable}
        inline={inline}
        layoutClass="flex gap-2.5 items-start"
        hoverClass={rowHighlight(onInset).hover}
        style={{ padding: '2px 4px', margin: '-2px -4px' }}
        testIds={{ header: 'incident-row-header', panel: 'incident-timeline-panel' }}
        t={t}
        renderHeader={({ expanded, titleId }) => (
          <>
            <span
              className="block mono text-[10px] text-[var(--text2)] whitespace-nowrap shrink-0"
              style={{ width: '52px', paddingTop: '1px' }}
              title={`${ctx.label} ${formatDate(ctx.date, lang, { dayOnly: ctx.dayOnly, day: ctx.day })}`}
            >
              {formatDate(ctx.date, lang, { dayOnly: ctx.dayOnly, day: ctx.day }).split(' ').slice(0, 2).join(' ')}
            </span>
            <span className={`block w-[2px] rounded self-stretch ${barCls}`} style={{ minHeight: '32px' }} />
            <span className="block flex-1 min-w-0">
              <span className="flex items-center gap-1.5">
                <span id={titleId} className="block text-[12px] font-medium text-[var(--text0)] truncate" style={{ marginBottom: '2px' }}>
                  {name} — {incident.title}
                </span>
                {expandable && expanded && (
                  <span className="shrink-0 text-[9px] text-[var(--text2)]">▾</span>
                )}
              </span>
              <span className="block mono text-[10px] text-[var(--text2)]">
                {durationText}
              </span>
            </span>
          </>
        )}
      >
        <IncidentTimeline
          title={`${name} — ${incident.title}`}
          subtitle={`${formatDate(incident.startedAt, lang, { dayOnly: incident.derived === 'status_history', day: incident.derivedDay })}  ·  ${durationText}`}
          timeline={incident.timeline}
          note={incidentNote(incident, t)}
          hideHeader
          t={t}
          lang={lang}
        />
      </ExpandableDetail>
    </div>
  )
}

// #1959 — the services affected right now, across every category: one entry per shared live incident,
// newest start first. The category grid below it is unchanged.
function AffectedEntry({ entry, lang, t, onSelect }) {
  const { incident, members } = entry
  const stateLabel = incident?.status === 'monitoring' ? t('overview.incidents.monitoring') : t('incidents.status.ongoing')
  const expandable = isEntryExpandable(entry)
  return (
    <li
      data-testid="affected-entry"
      className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg"
      style={{ borderLeft: `3px solid ${entry.status === 'down' ? 'var(--red)' : entry.status === 'degraded' ? 'var(--amber)' : 'var(--blue)'}`, padding: '10px 12px' }}
    >
      {incident && (
        <ExpandableDetail
          expandable={expandable}
          layoutClass="block"
          style={{ padding: '2px 4px', margin: '-2px -4px 6px' }}
          staticStyle={{ marginBottom: '6px' }}
          inlineStyle={{ marginBottom: '6px' }}
          testIds={{ header: 'affected-incident-header', panel: 'affected-timeline-panel' }}
          t={t}
          renderHeader={({ expanded, titleId }) => (
            <>
              <span className="flex items-start justify-between gap-2">
                <span id={titleId} className="text-[12px] font-medium text-[var(--text0)]">{incident.title}</span>
                {expandable && <span aria-hidden="true" className="shrink-0 text-[9px] text-[var(--text2)]">{expanded ? '▾' : '▸'}</span>}
              </span>
              <span className="block mono text-[10px] text-[var(--text2)]">
                {t('incidents.time.started')} {formatDate(incident.startedAt, lang, { dayOnly: incident.derived === 'status_history', day: incident.derivedDay })}
                {' · '}{stateLabel}
                {members.length > 1 && <>{' · '}{t('overview.affected.members').replace('{n}', members.length)}</>}
              </span>
            </>
          )}
        >
          <IncidentTimeline
            title={incident.title}
            timeline={incident.timeline}
            hideHeader
            t={t}
            lang={lang}
          />
        </ExpandableDetail>
      )}
      <ul role="list" className="flex flex-col" style={{ gap: '4px' }}>
        {members.map((svc) => {
          const [sourceDead, sourceUnknown] = sourceFlagsOf(svc)
          const others = otherOpenIncidentsOf(svc)
          return (
            <li key={svc.id}>
              <button
                type="button"
                data-testid="affected-member"
                onClick={() => onSelect(svc)}
                className="-mx-2 w-[calc(100%+16px)] text-left flex flex-col rounded hover:bg-[var(--bg2)] transition-colors"
                style={{ padding: '6px 8px', minHeight: '32px', gap: '2px' }}
              >
                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--text0)] truncate min-w-0">
                    {svc.name}
                    <span className="mono text-[10px] text-[var(--text2)]" style={{ marginLeft: '8px' }}>{svc.provider}</span>
                  </span>
                  <StatusPill status={svc.status} partialCount={svc.partialCount} sourceDead={sourceDead} sourceUnknown={sourceUnknown} />
                </span>
                {others.map((i) => (
                  <span key={i.id} data-testid="affected-other-incident" className="mono text-[10px] text-[var(--text2)]">
                    {t('overview.affected.alsoOpen')} · {i.title}
                    {i.status === 'monitoring' && <> · {t('overview.incidents.monitoring')}</>}
                  </span>
                ))}
              </button>
            </li>
          )
        })}
      </ul>
    </li>
  )
}

// #2027 — an open reference incident under "Affected now": the entry header and timeline, no members.
function ReferenceEntry({ row, lang, t }) {
  const expandable = isEntryExpandable({ incident: row })
  const stateLabel = row.status === 'monitoring' ? t('overview.incidents.monitoring') : t('incidents.status.ongoing')
  return (
    <li
      data-testid="affected-reference-entry"
      className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg"
      style={{ borderLeft: '3px solid var(--border-hi)', padding: '10px 12px' }}
    >
      <ExpandableDetail
        expandable={expandable}
        layoutClass="block"
        style={{ padding: '2px 4px', margin: '-2px -4px' }}
        testIds={{ header: 'affected-reference-header', panel: 'affected-reference-panel' }}
        t={t}
        renderHeader={({ expanded, titleId }) => (
          <>
            <span className="flex items-start justify-between gap-2">
              <span id={titleId} className="text-[12px] font-medium text-[var(--text0)]">{row.title}</span>
              {expandable && <span aria-hidden="true" className="shrink-0 text-[9px] text-[var(--text2)]">{expanded ? '▾' : '▸'}</span>}
            </span>
            <span className="block mono text-[10px] text-[var(--text2)]">
              {row.serviceName}
              {' · '}{t('incidents.time.started')} {formatDate(row.startedAt, lang, { dayOnly: row.derived === 'status_history', day: row.derivedDay })}
              {' · '}{stateLabel}
            </span>
          </>
        )}
      >
        <IncidentTimeline title={row.title} timeline={row.timeline} hideHeader t={t} lang={lang} />
      </ExpandableDetail>
    </li>
  )
}

// Latency bar with colored fill per speed tier
function LatencyBar({ service, maxLatency }) {
  const widthPct = maxLatency > 0 ? Math.round((service.latency / maxLatency) * 100) : 0
  const fillCls = service.latency < 500 ? 'bg-[var(--green)]' : service.latency < 800 ? 'bg-[var(--amber)]' : 'bg-[var(--red)]'
  const valColor = service.latency < 500 ? '' : service.latency < 800 ? 'text-[var(--amber)]' : 'text-[var(--red)]'
  return (
    <div className="flex items-center" style={{ gap: '10px' }}>
      <span className="mono text-[10px] text-[var(--text1)] shrink-0 whitespace-nowrap truncate" style={{ width: '90px' }}>{service.name}</span>
      <div className="flex-1 bg-[var(--bg3)] rounded-sm overflow-hidden" style={{ height: '4px' }}>
        <div className={`h-full rounded-sm ${fillCls}`} style={{ width: `${widthPct}%` }} />
      </div>
      <span className={`mono text-[10px] shrink-0 text-right ${valColor || 'text-[var(--text1)]'}`} style={{ width: '40px' }}>
        {service.latency != null ? `${service.latency}ms` : '—'}
      </span>
    </div>
  )
}

// Panel wrapper matching design mockup (header + body)
function Panel({ title, dotColor, subtitle, children }) {
  return (
    <div className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg overflow-hidden">
      <div className="flex items-center justify-between border-b border-[var(--border)]" style={{ padding: '12px 14px' }}>
        <div className="mono text-[10px] text-[var(--text1)] uppercase tracking-wider flex items-center gap-1.5">
          <span className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: dotColor }} />
          {title}
        </div>
        {subtitle && <span className="mono text-[9px] text-[var(--text2)]">{subtitle}</span>}
      </div>
      <div style={{ padding: '14px' }}>
        {children}
      </div>
    </div>
  )
}

// ── Action Banner — shows fallback recommendations during outages ──

// #574 — Supply-chain correlation banner. Rendered as a sibling ABOVE ActionBanner; `banner` is null
// unless the worker's region-aware gate fires (worker/src/supply-chain.ts — deliberately NOT restated
// here: the rule has already moved twice and a mirrored copy rots every time it does). AIWatch's
// differentiator vs AIDown's static dependency map = that LIVE gate. `banner.regions` carries only the
// regions an affected service actually named, so joining them into the headline is safe (#1000).
function SupplyChainBanner({ banner, setPage, t }) {
  if (!banner) return null
  const isDown = banner.severity === 'down'
  const borderColor = isDown ? 'var(--red)' : 'var(--amber)'
  const regionStr = banner.regions.map(r => r.region).join(', ')
  const sevLabel = t(isDown ? 'supplychain.region.down' : 'supplychain.region.degraded')
  const summary = banner.regions.find(r => r.summary)?.summary
  const names = (list) => list.map((s, i) => (
    <span key={s.id}>
      {i > 0 && ', '}
      <span className="hover:underline cursor-pointer" onClick={() => setPage({ name: 'service', serviceId: s.id })}>{s.name}</span>
    </span>
  ))
  return (
    <div data-testid="supply-chain-banner" className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg" style={{ borderLeft: `3px solid ${borderColor}`, padding: '14px 16px' }}>
      <div className="mono text-[12px] font-medium" style={{ color: borderColor }}>
        ⚠ {t('supplychain.title')} — {regionStr} ({sevLabel})
      </div>
      {summary && <div className="mono text-[11px] text-[var(--text2)]" style={{ marginTop: '4px' }}>{summary}</div>}
      {banner.affectedNow.length > 0 && (
        <div className="mono text-[11px] text-[var(--text1)]" style={{ marginTop: '8px' }}>
          <span className="text-[var(--text2)]">{t('supplychain.affectingNow')} </span>{names(banner.affectedNow)}
        </div>
      )}
      {banner.mayBeAffected.length > 0 && (
        <div className="mono text-[11px] text-[var(--text2)]" style={{ marginTop: '4px' }}>
          {t('supplychain.mayAffect')} {names(banner.mayBeAffected)}
        </div>
      )}
    </div>
  )
}

export function ActionBanner({ services, setPage, t, lang }) {
  // #1004 — filter on the DISPLAY state, not the raw status: an unreadable-source service renders a
  // neutral "Unknown" pill, so it must not also appear here as "Degraded — try X instead" (AIWatch
  // recommending users abandon a service it just admitted it cannot read).
  const affected = services.filter(isDisplayAffected)
  const withActiveIncidents = services.filter(s => s.status === 'operational' && (s.incidents ?? []).some(i => i.status !== 'resolved'))
  const monitoring = withActiveIncidents.filter(isMonitoringOnly)
  const investigating = withActiveIncidents.filter(s => !monitoring.includes(s))
  const monitoringEntries = buildMonitoringEntries(services)
  if (affected.length === 0 && investigating.length === 0 && monitoringEntries.length === 0) return null

  const entries = buildAffectedEntries(services)
  const referenceRows = openReferenceRows(services)
  const selectService = (svc) => { trackEvent('select_service', { service_id: svc.id, location: 'affected_now' }); setPage({ name: 'service', serviceId: svc.id }) }
  const downList = affected.filter(s => displayStatusOf(s) === 'down')
  const degradedList = affected.filter(s => displayStatusOf(s) === 'degraded')

  // Render clickable service names
  const renderNames = (list) => list.map((svc, i) => (
    <span key={svc.id}>
      {i > 0 && ', '}
      <span className="hover:underline cursor-pointer" onClick={() => setPage({ name: 'service', serviceId: svc.id })}>{svc.name}</span>
    </span>
  ))

  // Region-switch recommendations (refs #422 Phase 1). For each affected service
  // whose status page reports per-region incidents AND has at least one healthy
  // region, surface "Pinecone → AWS US West" alongside the cross-service fallback.
  // Region switch is structurally cheaper than service switch (same SDK / IAM /
  // billing) so it deserves first-line visibility — today this guidance is
  // siloed in ServiceDetails and requires a click to discover.
  //
  // Skip when:
  //   • regionStatusOf returns null (no region map / no relevant incidents)
  //   • hasRegionSpecific === false (global-incident fallback path — every
  //     region marked affected; suggesting "switch region" would be misleading)
  //   • allDown — no OK region to recommend
  const regionRecs = []
  for (const svc of affected) {
    const rs = regionStatusOf(svc)
    if (!rs || !rs.hasRegionSpecific || rs.allDown || !rs.recommendedRegion) continue
    regionRecs.push({
      svc,
      recommendedRegion: rs.recommendedRegion,
      docsUrl: rs.docsUrl,
    })
  }

  // Per-category fallback groups (#445), EXCLUDING services that already have a region-switch
  // recommendation (#641 — a region-specific outage is solved by the cheaper same-provider region
  // switch shown above, so a cross-provider fallback alongside it is redundant noise). Per-service:
  // an affected service without a region switch keeps its cross-service fallback. Helper is unit-tested.
  const categoryGroups = getGroupedFallbacksExcludingRegionSwitchable(affected, services)
  const sharedCauses = sharedUpstreamGroups(services)

  return (
    <div
      data-testid={entries.length > 0 ? 'affected-now' : undefined}
      className="bg-[var(--bg1)] border border-[var(--border)] rounded-lg"
      style={{ padding: '10px 14px', lineHeight: 1.5, ...(entries.length === 0 && monitoringEntries.length === 0 && { borderLeft: '3px solid var(--blue)' }) }}
    >
      {entries.length > 0 && (
        <h2 className="mono text-[10px] text-[var(--text2)] uppercase flex items-center gap-2" style={{ letterSpacing: '0.1em', marginBottom: '4px' }}>
          <span className="text-[var(--red)] font-semibold">//</span>
          {t('overview.affected.title')}
          <span className="normal-case" style={{ letterSpacing: 0 }}>· {t('overview.affected.scope')}</span>
        </h2>
      )}
      {(downList.length > 0 || degradedList.length > 0) && (
        <div data-testid="affected-summary" className="text-[13px] font-medium text-[var(--text0)]">
          {downList.length > 0 && <span>🔴 <span className="text-[var(--red)]">{t('overview.affected.down').replace('{n}', downList.length)}</span></span>}
          {downList.length > 0 && degradedList.length > 0 && ' · '}
          {degradedList.length > 0 && <span>⚠️ <span className="text-[var(--amber)]">{t('overview.affected.degraded').replace('{n}', degradedList.length)}</span></span>}
        </div>
      )}
      {investigating.length > 0 && (
        <div className="text-[13px] font-medium text-[var(--text0)]">
          🔍 <span className="text-[var(--blue)]">{t('overview.banner.investigatingCount').replace('{n}', investigating.length)}</span> {renderNames(investigating)}
        </div>
      )}
      {sharedCauses.map((grp) => (
        <div key={grp.thirdParty.key} data-testid="shared-upstream" className="mono text-[11px] text-[var(--text1)]" style={{ marginTop: '4px' }}>
          🔗 {t('overview.banner.sharedUpstream').replace('{name}', grp.thirdParty.name)}{' '}
          {grp.services.map((s, i) => (
            <span key={s.id}>
              {i > 0 && ', '}
              <span className="text-[var(--text0)] hover:underline cursor-pointer" onClick={() => setPage({ name: 'service', serviceId: s.id })}>{s.name}</span>
            </span>
          ))}
          {' · '}
          <a href={grp.thirdParty.statusUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--blue)] hover:underline whitespace-nowrap">
            {t('overview.banner.sharedUpstreamStatus').replace('{name}', grp.thirdParty.name)} ↗
          </a>
        </div>
      ))}
      {(investigating.length > 0 || monitoringEntries.length > 0 || affected.some(s => (s.incidents ?? []).some(i => i.status !== 'resolved'))) && (
        <div className="mono text-[11px]" style={{ marginTop: '4px' }}>
          <button
            onClick={() => setPage({ name: 'incidents' })}
            className="text-[var(--blue)] hover:underline cursor-pointer"
            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit' }}
          >
            👉 {t('overview.banner.viewIncidents')}
          </button>
        </div>
      )}
      {/* Subscribe CTA at the visitor's peak-intent moment (#433) — an incident
          is active, so motivation is highest. Labeled links (not bare corner glyphs,
          which got lost) in the action row: Add to Slack (#1581), then the RSS copy. */}
      <div className="mono text-[11px] flex items-center flex-wrap" style={{ marginTop: '4px', gap: '12px' }}>
        <SlackInstallLink location="action_banner" label={t('slack.install.cta')} />
        <RssCopyIcon url={ALL_SERVICES_FEED_URL} location="action_banner" label={t('rss.copy.subscribe')} />
      </div>
      {/* Region-switch recommendation line (refs #422 Phase 1). Renders before
          cross-service fallback so the cheaper-to-execute action lands first.
          Service name is clickable (drills into ServiceDetails for the full
          region card); the recommended-region label links out to the provider's
          region docs and fires region_switch_intent GA4 with location=action_banner. */}
      {regionRecs.length > 0 && (
        <div className="mono text-[11px] text-[var(--text2)]" style={{ marginTop: '4px' }}>
          <span>{t('overview.banner.regionSwitch')}</span>
          {regionRecs.map((rec, ri) => (
            <span key={rec.svc.id}>
              {ri > 0 && ' · '}
              {' '}
              <span
                className="text-[var(--text0)] hover:underline cursor-pointer"
                onClick={() => setPage({ name: 'service', serviceId: rec.svc.id })}
              >
                {rec.svc.name}
              </span>
              <span className="text-[var(--text2)]"> → </span>
              {rec.docsUrl ? (
                <a
                  href={rec.docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--green)] hover:underline"
                  onClick={() => trackEvent('region_switch_intent', { service_id: rec.svc.id, recommended_region: rec.recommendedRegion.key, location: 'action_banner' })}
                >
                  {rec.recommendedRegion.label}
                </a>
              ) : (
                <span className="text-[var(--green)]">{rec.recommendedRegion.label}</span>
              )}
            </span>
          ))}
        </div>
      )}
      {categoryGroups.length > 0 ? (
        // #842 — inline fallback line (natural with the banner), but each alternative's name is
        // followed by a compact "Open ↗" PILL button placed right after it (no wasted space-between
        // gap, no heavy boxed area). Name → ServiceDetails (internal); pill → provider site (outbound).
        <div className="mono text-[11px] text-[var(--text2)]" style={{ marginTop: '4px' }}>
          <span>{t('overview.banner.fallback')}</span>
          {categoryGroups.map((grp, gi) => (
            <span key={`${grp.category}:${grp.label}`}>
              {gi > 0 && ' · '}
              {' '}<span className="text-[var(--text2)]">{grp.label} → </span>
              {grp.items.map((f, fi) => {
                const outUrl = outboundReferralUrl(f.id)
                return (
                  // #903 — the ', ' separator lives OUTSIDE the nowrap item span so a line
                  // break can occur BETWEEN alternatives (else two glued items overflow the
                  // banner on mobile, clipping the trailing "Open ↗" pill). Intra-item nowrap
                  // still keeps each name+pill together.
                  <Fragment key={f.id}>
                    {fi > 0 && ', '}
                    <span style={{ whiteSpace: 'nowrap' }}>
                      <span
                        className="text-[var(--green)] hover:underline cursor-pointer"
                        onClick={() => { trackEvent('fallback_click', { from_service: 'banner', to_service: f.id, location: 'action_banner' }); setPage({ name: 'service', serviceId: f.id }) }}
                      >
                        {f.name}{f.aiwatchScore != null ? ` (${f.aiwatchScore})` : ''}
                      </span>
                      {outUrl && (
                        <a
                          href={outUrl} target="_blank" rel="nofollow noopener noreferrer"
                          className="text-[9px] rounded-sm border border-[var(--green)] text-[var(--green)] hover:bg-[var(--green)] hover:text-[var(--on-accent)] no-underline"
                          style={{ marginLeft: '4px', padding: '0 4px', verticalAlign: 'middle', lineHeight: '1.4' }}
                          onClick={() => { trackEvent('outbound_fallback_click', { from_service: 'banner', to_service: f.id, location: 'action_banner' }); sendReferralBeacon('', f.id) }}
                          aria-label={`Open ${f.name} (opens provider site)`}
                        >{t('overview.banner.openAlt')}</a>
                      )}
                    </span>
                  </Fragment>
                )
              })}
            </span>
          ))}
          {categoryGroups.some(g => g.items.some(f => outboundReferralUrl(f.id))) && (
            <div className="text-[10px] text-[var(--text2)]" style={{ marginTop: '3px', opacity: 0.8 }}>
              {t('overview.banner.outboundNote')}
            </div>
          )}
        </div>
      ) : null}
      {/* #641 — when there's no fallback recommendation we render nothing here (no
          "No direct fallback available" claim — that's a subjective statement from our
          own incomplete coverage). Region-switch above stays; it's a real alternative. */}
      {entries.length > 0 && (
        <ul role="list" className="grid grid-cols-1 lg:grid-cols-2" style={{ gap: '8px', marginTop: '10px' }}>
          {entries.map((entry) => <AffectedEntry key={entry.key} entry={entry} lang={lang} t={t} onSelect={selectService} />)}
        </ul>
      )}
      {monitoringEntries.length > 0 && (
        <div data-testid="affected-monitoring" style={{ marginTop: '10px' }}>
          <span id="affected-monitoring-label" className="mono text-[10px] text-[var(--text2)] uppercase" style={{ letterSpacing: '0.1em' }}>
            {t('overview.affected.monitoring')}
          </span>
          <ul role="list" aria-labelledby="affected-monitoring-label" className="grid grid-cols-1 lg:grid-cols-2" style={{ gap: '8px', marginTop: '6px' }}>
            {monitoringEntries.map((entry) => <AffectedEntry key={entry.key} entry={entry} lang={lang} t={t} onSelect={selectService} />)}
          </ul>
        </div>
      )}
      {referenceRows.length > 0 && (
        <div data-testid="affected-reference" style={{ marginTop: '10px' }}>
          <span id="affected-reference-label" className="mono text-[10px] text-[var(--text2)] uppercase" style={{ letterSpacing: '0.1em' }}>
            {t('overview.affected.reference')}
          </span>
          <ul role="list" aria-labelledby="affected-reference-label" className="grid grid-cols-1 lg:grid-cols-2" style={{ gap: '8px', marginTop: '6px' }}>
            {referenceRows.map((r) => <ReferenceEntry key={r.id} row={r} lang={lang} t={t} />)}
          </ul>
        </div>
      )}
    </div>
  )
}

// ── Main Component ───────────────────────────────────────────

export default function Overview() {
  const { t, lang } = useLang()
  const { setPage, categoryFilter, setCategoryFilter } = usePage()
  const { services: allServices, loading, error, lastUpdated, refresh, recentlyRecovered, aiAnalysis, probeServiceIds, probe24h, reportFeed, supplyChainBanner } = usePolling()
  const { settings } = useSettings()
  const services = allServices.filter((s) => settings.enabledServices.includes(s.id))
  const [filter, setFilter] = useState('all')
  const [reportOpen, setReportOpen] = useState(false)
  // #1045 — the Recently Resolved banner's rows, collapsed to one per incident. Not memoized: it keys
  // off `services`, which is rebuilt every render anyway, so a memo would never hit.
  const recoveredRows = buildRecoveredRows(recentlyRecovered, services, aiAnalysis)

  // #575 — flatten the gated crowd-report map into a single newest-first list for the panel.
  const reportItems = useMemo(() => {
    const nameOf = new Map(allServices.map((s) => [s.id, s.name]))
    return Object.entries(reportFeed ?? {})
      .flatMap(([id, entries]) => (entries ?? []).map((e) => ({ serviceName: nameOf.get(id) ?? id, cat: e.cat, desc: e.desc, ts: e.ts })))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 20)
  }, [reportFeed, allServices])

  // Reset status filter when category changes
  const [prevCategoryFilter, setPrevCategoryFilter] = useState(categoryFilter)
  if (categoryFilter !== prevCategoryFilter) {
    setPrevCategoryFilter(categoryFilter)
    setFilter('all')
  }

  // Apply sidebar category filter
  const categoryIds = SERVICE_CATEGORIES[categoryFilter]?.ids
  const catServices = categoryIds ? services.filter((s) => categoryIds.includes(s.id)) : services

  if (loading && services.length === 0) return <SkeletonUI />
  if (!loading && services.length === 0 && error) return <EmptyState type="offline" onAction={refresh} />

  if (error) {
    return (
      <div>
        <EmptyState type="error" onAction={() => window.location.reload()} />
        {lastUpdated && (
          <p className="text-center text-xs text-[var(--text2)]">
            {t('overview.last.updated')}: {formatTime(lastUpdated, lang)}
          </p>
        )}
      </div>
    )
  }

  // Stats are based on category-filtered services
  // #1004 — display state, so an unreadable source counts as neither operational nor degraded. A
  // `partial` service, though, IS up overall (#722/#744 — that's why its is-down SEO answer stays "No"),
  // so it belongs in the operational bucket. isDisplayOperational is the single predicate behind the
  // stat card, the tab badge AND the tab's list — they drifted apart when only some of them moved.
  const operationalCount = catServices.filter(isDisplayOperational).length
  const degradedCount    = catServices.filter((s) => displayStatusOf(s) === 'degraded').length
  const downCount        = catServices.filter((s) => displayStatusOf(s) === 'down').length
  const issueCount       = degradedCount + downCount
  const uptimeServices = catServices.filter((s) => s.uptime30d != null && !isUnreliableUptime(s))
  const avgUptime = uptimeServices.length
    ? (uptimeServices.reduce((sum, s) => sum + s.uptime30d, 0) / uptimeServices.length).toFixed(1)
    : '—'

  // #1004 — the tab COUNTS (above) resolve the display state, so the LISTS must too. Keying the counts
  // on the display state while the filter still keyed on the raw status made the Issues badge read 0
  // while the tab rendered 1 card. An unreadable-source service ('unknown') belongs to neither tab — it
  // is neither confirmed-healthy nor confirmed-affected — matching the stat cards.
  const applyStatusFilter = (list) =>
    filter === 'operational' ? list.filter(isDisplayOperational)
    : filter === 'issues'    ? [...list.filter(isDisplayAffected)].sort(issueSort)
    : list

  // Build per-category sections mirroring the sidebar taxonomy (#646), replacing the old
  // Services-blob + Coding-Agents-only split. In 'all' mode render all six sections in SECTION_KEYS
  // (dev-audience) order (#658); when a specific category is active, catServices is already scoped to
  // it → render just that one section.
  const sectionKeys = categoryFilter === 'all' ? SECTION_KEYS : SECTION_KEYS.filter((k) => k === categoryFilter)
  const matched = new Set()
  const sections = sectionKeys.map((key) => {
    const ids = SERVICE_CATEGORIES[key].ids
    const members = catServices.filter((s) => ids.includes(s.id))
    members.forEach((s) => matched.add(s.id))
    return { key, labelKey: SERVICE_CATEGORIES[key].labelKey, services: applyStatusFilter(members) }
  })
  // Defensive catch-all (only reachable in 'all' mode — in single-category mode catServices is itself
  // scoped to that category's ids): a known/enabled service that no category claims (e.g. a new service
  // added to ALL_SERVICE_IDS but not yet to SERVICE_CATEGORIES) would otherwise silently vanish —
  // surface it under "Services". The partition invariant is pinned by constants.test.js.
  const leftover = catServices.filter((s) => !matched.has(s.id))
  if (leftover.length) sections.push({ key: 'other', labelKey: 'nav.services', services: applyStatusFilter(leftover) })
  // #553: the empty state spans ALL rendered sections. issueCount and totalShown are both derived from
  // the category-scoped catServices, so they stay consistent — an issue in any rendered section keeps
  // "No Issues" from showing.
  const totalShown = sections.reduce((n, sec) => n + sec.services.length, 0)

  const sevenDaysAgo = Date.now() - 7 * 86_400_000
  // Dedup by incident ID (Anthropic bulk-links one incident to claude.ai + Claude API + Claude Code)
  // while collecting every affected service name. Mirrors the Incidents.jsx aggregation pattern.
  // Recent Incidents intentionally spans ALL enabled services (`services`), NOT the category-filtered
  // `catServices` — a category filter scopes the stats/sections, but the incidents panel is a
  // cross-category "what's happening right now" view, so picking a category must not hide live incidents
  // from other categories. (Still honors the user's enabled-services subset via `services`.)
  // #798 — Latency Rankings (below) is ALSO cross-category for the same reason: it ranks fastest/slowest
  // across everything, so it uses `services`, not `catServices` — only stats + the service grid scope.
  const incMap = new Map()
  for (const s of services) {
    for (const inc of s.incidents ?? []) {
      const existing = incMap.get(inc.id)
      if (existing) {
        if (!existing.affectedNames.includes(s.name)) existing.affectedNames.push(s.name)
      } else {
        incMap.set(inc.id, { ...inc, serviceName: s.name, affectedNames: [s.name] })
      }
    }
  }
  mergeReferenceRows(incMap, services)
  // Apply flap grouping (#496): BetterStack services emit many same-title incidents per day
  // with unique IDs (Fireworks, Together, Mistral). groupIncidents() collapses ≥2 same-title
  // incidents on the same local day into one group row, preventing them from filling the panel.
  const recentIncidents = groupIncidents(
    [...incMap.values()]
      .filter((inc) => inc.status !== 'resolved' || new Date(inc.startedAt).getTime() >= sevenDaysAgo)
      .sort(compareIncidents)
  ).sort(compareGroupedRows).slice(0, 5)

  const sortedByLatency = rankedByLatency(services, probeServiceIds) // #798 — all services, not catServices (cross-category like Recent Incidents)
  const maxLatency = sortedByLatency.length ? sortedByLatency[sortedByLatency.length - 1].latency : 1
  const latestProbe = latestProbeData(probe24h)

  return (
    <div className="flex flex-col" style={{ gap: '20px' }}>

      {/* ── #575 — crowd report entry: a floating action button (no layout row; reachable while
            scrolling). Input is never gated; the modal picks the service. The gated "Recent user
            reports" panel is at the bottom. ── */}
      <button
        type="button"
        onClick={() => setReportOpen(true)}
        aria-label={t('report.button')}
        className="fixed flex items-center gap-1.5 mono text-[11px] text-[var(--text0)] rounded-full shadow-lg hover:brightness-110 z-40"
        style={{ bottom: '20px', right: '20px', padding: '10px 16px', background: 'var(--bg3)', border: '1px solid var(--border-hi)' }}
      >
        <span aria-hidden="true">⚠</span> {t('report.button')}
      </button>
      <ReportModal isOpen={reportOpen} onClose={() => setReportOpen(false)} services={services} />

      {/* ── Action Banner (outage fallback) ── */}
      <ActionBanner services={services} setPage={setPage} t={t} lang={lang} />

      {/* ── Recently Resolved Banner ── */}
      {recoveredRows.length > 0 && (
        <div className="rounded-lg border" style={{ borderColor: 'var(--blue)', background: 'var(--blue-dim)', padding: '12px 16px' }}>
          {/* Header row: label + See-Analysis link */}
          <div className="flex items-center gap-2 flex-wrap text-[12px]">
            <span style={{ color: 'var(--blue)' }}>✓</span>
            <span className="text-[var(--text0)] font-medium">
              {t('overview.recentlyResolved')}
            </span>
            {/* #1045 — gate on the rows actually shown. Keying this by service (as the rows once were)
                offered the Analyze link for services the user has disabled, i.e. for no visible row. */}
            {recoveredRows.some(row => row.hasAnalysis) && (
              <span
                className="mono text-[10px] cursor-pointer hover:underline"
                style={{ color: 'var(--blue)' }}
                onClick={() => window.dispatchEvent(new CustomEvent('open-analysis'))}
              >
                🤖 {t('overview.seeAnalysis')}
              </span>
            )}
          </div>
          {/* One row per recovered INCIDENT (#1045) — sibling services of one provider incident share
              an incidentId and would otherwise print identical duplicate rows (#827 F4's
              one-row-per-service). Every row carries a detail, so an unanalyzed service no longer
              renders as a bare name beside a detailed one. */}
          <div className="flex flex-col" style={{ gap: '3px', marginTop: '6px' }}>
            {recoveredRows.map(row => (
              <div key={row.incidentId} className="text-[12px]">
                {row.services.map((svc, i) => (
                  <Fragment key={svc.id}>
                    {/* ", " matches how every other surface labels one incident's affected siblings
                        (Incidents.jsx / the Overview incident panel `affectedNames.join(', ')`).
                        Rendered as separate spans, not a join, so each name stays clickable. */}
                    {i > 0 && <span className="text-[var(--text2)]">, </span>}
                    <span
                      className="cursor-pointer hover:underline font-medium"
                      style={{ color: 'var(--blue)' }}
                      onClick={() => setPage({ name: 'service', serviceId: svc.id })}
                    >{svc.name}</span>
                  </Fragment>
                ))}
                <span className="mono text-[10px] text-[var(--text2)]"> — {recoveredDetailText(row, lang)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Security findings surface removed from Overview (#950) — the ServiceDetails
          per-service security card remains the contextual surface. Re-surfacing (Overview
          vs a dedicated screen) is deferred pending the #949 NVD first-party data. */}

      {/* #574 — supply-chain banner: directly ABOVE the "Operational · N services running" summary cards. */}
      <SupplyChainBanner banner={supplyChainBanner} setPage={setPage} t={t} />

      {/* ── Summary Stats ── */}
      <div className="grid grid-cols-2 md:grid-cols-4" style={{ gap: '10px' }}>
        <StatCard index={0} value={operationalCount} sub={t('overview.stats.operational.sub')} labelKey="overview.stats.operational" colorClass="text-[var(--green)]" t={t} />
        <StatCard index={1} value={degradedCount}    sub={t('overview.stats.degraded.sub')}    labelKey="overview.stats.degraded"    colorClass="text-[var(--amber)]" t={t} />
        <StatCard index={2} value={downCount}         sub={t('overview.stats.down.sub')}        labelKey="overview.stats.down"         colorClass="text-[var(--red)]"   t={t} />
        <StatCard index={3} value={avgUptime === '—' ? '—' : `${avgUptime}%`}  sub={t('overview.stats.uptime.sub')}  labelKey="overview.stats.uptime"       colorClass="text-[var(--blue)]"  t={t} />
      </div>

      {/* ── Services controls (#646) ──
          No standalone "// Services" group title: the category tab row already labels this area, and a
          group title stacked above the per-category section headers (// AI Apps, // LLM APIs, …) was
          redundant. Layout: category row above status row on mobile (items-start so the status filter
          shrinks to its content width instead of stretching full-width); centered single row on desktop. */}
      <div className="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
        <CategoryTabs categoryFilter={categoryFilter} setCategoryFilter={setCategoryFilter} t={t} />
        <FilterTabs filter={filter} setFilter={setFilter} total={catServices.length} operationalCount={operationalCount} issueCount={issueCount} downCount={downCount} t={t} />
      </div>

      {/* ── Per-category service sections (#646) ──
          Each category (AI Apps / LLM APIs / Voice & Inference / Coding Agents) is a peer section
          with its own header — no Coding-Agents-only special case. Empty sections are not rendered;
          the shared "No Issues" empty state shows only when NO section has a match (#553). */}
      {filter === 'issues' && totalShown === 0 ? (
        <EmptyState type="good" />
      ) : (
        sections.filter((sec) => sec.services.length > 0).map((sec) => (
          <section key={sec.key} className="flex flex-col" style={{ gap: '8px' }}>
            <h2 className="mono text-[10px] text-[var(--text2)] uppercase flex items-center gap-2" style={{ letterSpacing: '0.1em' }}>
              <span className="text-[var(--green)] font-semibold">//</span>
              {t(sec.labelKey)}
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3" style={{ gap: '8px' }}>
              {sec.services.map((svc, i) => (
                <ServiceCard
                  key={svc.id}
                  service={svc}
                  index={i}
                  t={t}
                  lang={lang}
                  latencyCell={overviewLatencyCell(latencyCardState(svc, probeServiceIds, latestProbe, allServices), t)}
                  // #1104 — the marker is per-INCIDENT; this chip is a claim about the SERVICE.
                  // Ungated, it sat on the card of a service still carrying a live incident. Same
                  // predicate as the ServiceDetails header chip (utils/liveIncident), so the two
                  // pages cannot answer differently.
                  isRecovered={showRecoveredChip(recentlyRecovered, svc)}
                  onClick={() => { trackEvent('select_service', { service_id: svc.id }); setPage({ name: 'service', serviceId: svc.id }) }}
                />
              ))}
            </div>
          </section>
        ))
      )}

      {/* ── Recent Incidents (official) vs Recent user reports (crowd) — side by side so the two can
            be compared. The crowd panel is gated (#575): rendered only when the worker surfaced
            corroborated reports; when absent, Recent Incidents takes the full width. ── */}
      <div className={reportItems.length > 0 ? 'grid grid-cols-1 lg:grid-cols-2' : ''} style={{ gap: '10px' }}>
        <Panel title={t('overview.incidents.title')} dotColor="var(--red)" subtitle={t('overview.panel.incidents.sub')}>
          {recentIncidents.length === 0 ? (
            <EmptyState type="good" />
          ) : (
            <div>
              {recentIncidents.map((row) =>
                row.kind === 'single'
                  ? <IncidentItem key={row.incident.id} incident={row.incident} lang={lang} t={t} />
                  : <GroupIncidentItem key={`group:${row.dayKey}:${row.normalizedTitle}`} group={row} lang={lang} t={t} />
              )}
            </div>
          )}
        </Panel>

        {reportItems.length > 0 && (
          <Panel title={t('report.feed.title')} dotColor="var(--purple)" subtitle={t('report.feed.sub')}>
            <RecentUserReports items={reportItems} />
          </Panel>
        )}
      </div>

      {/* ── Latency Rankings — full width, at the very bottom ── */}
      <Panel title={t('overview.latency.title')} dotColor="var(--teal)" subtitle={t('overview.panel.latency.sub')}>
        <div className="flex flex-col" style={{ gap: '8px' }}>
          {sortedByLatency.map((svc) => (
            <LatencyBar key={svc.id} service={svc} maxLatency={maxLatency} />
          ))}
        </div>
      </Panel>

    </div>
  )
}
