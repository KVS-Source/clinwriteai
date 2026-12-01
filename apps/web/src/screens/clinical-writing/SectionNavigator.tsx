import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Section } from '@platform/types'
import { useDocumentStore } from '../../store'
import { usePlatformStore } from '../../platform/store/platformStore'
import { SectionCompletenessBadge } from '../../components/ai-drafter/SectionCompletenessBadge'
import { sectionCompleteness, combineCompleteness, type SectionCompleteness } from './section-completeness'
import { TbdsPanel } from './TbdsPanel'
import { SearchPanel } from './SearchPanel'
import { scanDocumentForTbds, countAllTbds } from './tbd-scanner'
import { useResizableSidebar } from '../../hooks/useResizableSidebar'

interface AiSectionStatus {
  confidence: number | null
  flags:      string[]
}

interface Props {
  sections: Section[]
  // Passed when the panel should expose the TBDs tab (needs the document id
  // for POST /documents/:id/tbd-replace). Reviewer view omits it so the
  // reviewer never sees the Replace UI.
  documentId?: string
  loggedInUser?: { initials: string; colourKey: 'MW' | 'SC' | 'JO' | 'EV' | 'PN' | 'AH' | 'RT' | 'LP' | 'AI' }
  activeSectionBadge?: string  // e.g. "IN REVIEW" for reviewer view
  progressLabelSuffix?: string // e.g. "reviewed" so footer reads "N of M sections reviewed · X%"
  // Per-section AI confidence + flags, keyed by Section.id. Rendered as
  // a small numeric badge next to the title. Missing entries render
  // nothing (section was never AI-evaluated). See AI-1 / AI-2 arcs.
  aiConfidenceBySectionId?: Map<string, AiSectionStatus>
  // Main headings whose introduction is missing or older than their sub-sections (keyed by Section.id). Each shows a
  // flag; clicking it opens the "Section introductions" panel on that heading.
  headingFlags?: Map<string, 'missing' | 'stale'>
  onHeadingFlag?: (sectionId: string) => void
  // TBDs tab: whether the user may auto-fill / replace now (the document's authors, while it isn't locked),
  // and why not. The API refuses everyone else.
  canEditTbds?: boolean
  tbdLockNote?: string
}

// (Sources moved to the editor toolbar's "Sources" button and its right-hand panel.)
type SectionNavTab = 'sections' | 'tbds' | 'search'

function TabButton({ label, name, tab, onSelect, badge }: {
  label:    string
  name:     SectionNavTab
  tab:      SectionNavTab
  onSelect: (t: SectionNavTab) => void
  badge?:   number
}) {
  const active = tab === name
  return (
    <button
      type="button"
      onClick={() => onSelect(name)}
      data-tab={name}
      data-active={active || undefined}
      className="flex flex-1 items-center justify-center gap-1 border-b-2 px-1 py-2 font-mono text-[9px] font-medium uppercase tracking-wider"
      style={{
        borderColor:     active ? '#2563EB' : 'transparent',
        color:           active ? '#1E293B' : '#64748B',
        backgroundColor: active ? '#F8FAFC' : 'transparent',
      }}
    >
      {label}
      {typeof badge === 'number' && badge > 0 && (
        <span
          className="flex h-4 min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[10px] font-bold"
          style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}
        >
          {badge}
        </span>
      )}
    </button>
  )
}

// Presence avatar colours — matches design-system Pattern 7
const USER_AVATAR: Record<string, { bg: string; fg: string }> = {
  MW: { bg: '#DBEAFE', fg: '#1D4ED8' },
  SC: { bg: '#F0FDF4', fg: '#15803D' },
  JO: { bg: '#F5F3FF', fg: '#7C3AED' },
  EV: { bg: '#FEF3C7', fg: '#D97706' },
  PN: { bg: '#FEE2E2', fg: '#DC2626' },
  AH: { bg: '#E0F2FE', fg: '#0369A1' },
  RT: { bg: '#FCE7F3', fg: '#9D174D' },
  LP: { bg: '#F3F4F6', fg: '#374151' },
}

function LockIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" className="flex-none">
      <rect x="2.2" y="5.2" width="7.6" height="5.4" rx="1"/>
      <path d="M4 5.2V3.8a2 2 0 0 1 4 0v1.4"/>
    </svg>
  )
}

function statusDotColour(status: Section['status']): string {
  switch (status) {
    case 'complete':    return '#16A34A'
    case 'in-progress': return '#2563EB'
    case 'warning':     return '#D97706'
    case 'not-started': return '#CBD5E1'
    default:            return '#CBD5E1'
  }
}

// Team-member lookup for locked-section avatars (matches team.json fixture initials)
const TEAM_INITIALS: Record<string, string> = {
  'user-MW': 'MW', 'user-SC': 'SC', 'user-JO': 'JO', 'user-EV': 'EV',
  'user-PN': 'PN', 'user-AH': 'AH', 'user-RT': 'RT', 'user-LP': 'LP',
}

// Each section's ancestors by its number (1.2.1 → 1.2 → 1), nearest first. A number whose parent isn't in
// the list (or with no number) stays at the top level. "1.0" and "1." count as "1".
function sectionAncestors(sections: Section[]): Map<string, string[]> {
  const norm = (n: string) => n.trim().replace(/(\.0)?\.?$/, '')
  const idByNumber = new Map(sections.map(s => [norm(s.number), s.id]))
  return new Map(sections.map(s => {
    const parts = norm(s.number).split('.')
    const ids: string[] = []
    for (let i = parts.length - 1; i > 0; i--) {
      const id = idByNumber.get(parts.slice(0, i).join('.'))
      if (id && id !== s.id) ids.push(id)
    }
    return [s.id, ids]
  }))
}

export function SectionNavigator({
  sections,
  documentId,
  loggedInUser,
  activeSectionBadge,
  progressLabelSuffix,
  aiConfidenceBySectionId,
  headingFlags,
  onHeadingFlag,
  canEditTbds = false,
  tbdLockNote,
}: Props) {
  const { t } = useTranslation()
  // The active-section avatar is the signed-in user (initials from their real name), not a fixed persona.
  const currentUser = usePlatformStore(s => s.currentUser)
  const me = loggedInUser ?? {
    initials: currentUser.name.split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?',
    colourKey: 'MW' as const,
  }
  const activeSection    = useDocumentStore(s => s.activeSection)
  const setActiveSection = useDocumentStore(s => s.setActiveSection)
  const nav = useResizableSidebar({ defaultWidth: 220, minWidth: 180, maxWidth: 560 })

  // Tab switcher — "Sections" (default) or "TBDs". The TBD tab is only
  // offered when the panel is mounted with a documentId (author view;
  // reviewer view hides it to keep Replace-all away from reviewers).
  const [tab, setTab] = useState<SectionNavTab>('sections')
  const tbdGroups = useMemo(
    () => (documentId ? scanDocumentForTbds(sections) : []),
    [documentId, sections],
  )
  const tbdCount = useMemo(() => countAllTbds(tbdGroups), [tbdGroups])

  // Filter — writers wanted to jump to a section by name/number instead of
  // scrolling the full ToC. Case-insensitive, matches on both "11.4" and
  // "primary efficacy". Footer progress still reports the FULL counts so
  // a filtered view doesn't look like sections went missing.
  const [query, setQuery] = useState('')
  const visibleSections = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return sections
    return sections.filter(s =>
      s.number.toLowerCase().includes(q) ||
      s.title.toLowerCase().includes(q),
    )
  }, [sections, query])

  // Only main sections show at first; a section with subsections opens and closes on click. Whatever is
  // active is revealed (opened from the TBDs or Search tab, the Final Document's scroll, etc.).
  const ancestors = useMemo(() => sectionAncestors(sections), [sections])
  const parentIds = useMemo(() => new Set([...ancestors.values()].flat()), [ancestors])

  // Draft completeness per section (written vs still TBD), for the badge. Shown in the author and reviewer views.
  // A heading with sub-sections counts its own text and every sub-section under it, so "1 Protocol Summary" is only
  // 100 when nothing under §1 is TBD.
  const showCompleteness = !!documentId || !!aiConfidenceBySectionId
  const completenessBySection = useMemo(() => {
    if (!showCompleteness) return new Map<string, SectionCompleteness>()
    const own = new Map(sections.map(s => [s.id, sectionCompleteness(s.contentHtml)] as const))
    const parts = new Map<string, SectionCompleteness[]>(sections.map(s => [s.id, [own.get(s.id)!]]))
    for (const s of sections) for (const a of ancestors.get(s.id) ?? []) parts.get(a)?.push(own.get(s.id)!)
    return new Map(sections.map(s => [s.id, combineCompleteness(parts.get(s.id)!)] as const))
  }, [sections, ancestors, showCompleteness])
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const activeAncestors = (activeSection ? ancestors.get(activeSection) ?? [] : []).join('|')
  useEffect(() => {
    if (activeAncestors) setExpanded(open => new Set([...open, ...activeAncestors.split('|')]))
  }, [activeSection, activeAncestors])
  const toggle = (id: string) => setExpanded(open => {
    const next = new Set(open)
    if (!next.delete(id)) next.add(id)
    return next
  })
  // A search shows every match, whether or not its parent is open.
  const listedSections = query.trim()
    ? visibleSections
    : visibleSections.filter(s => (ancestors.get(s.id) ?? []).every(id => expanded.has(id)))

  const completeCount = sections.filter(s => s.status === 'complete').length
  const pct = sections.length > 0 ? Math.round((completeCount / sections.length) * 100) : 0

  return (
    <div className="relative flex flex-none flex-col border-r border-slate-200" style={{ width: nav.width, backgroundColor: '#F8FAFC', minHeight: 0 }} data-section-nav>
      {/* Drag the right edge to resize (same handle as the right-hand panels); double-click to reset. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('page.section_navigator.resize_aria')}
        title={t('page.section_navigator.resize_tooltip')}
        onMouseDown={e => { e.preventDefault(); nav.startDrag(e.clientX) }}
        onDoubleClick={nav.reset}
        className="absolute inset-y-0 -right-1 z-10 w-2 cursor-ew-resize transition-colors hover:bg-blue-300/60"
        style={nav.dragging ? { backgroundColor: 'rgba(147,197,253,0.7)' } : undefined}
        data-section-nav-resize
      />

      {/* Tab bar — Sections / TBDs / Search. Author view only;
          reviewer view mounts without documentId and keeps the legacy
          Sections-only header below. */}
      {documentId ? (
        <div className="flex flex-none border-b border-slate-200 bg-white">
          <TabButton label={t('page.section_navigator.header')} name="sections" tab={tab} onSelect={setTab} />
          <TabButton label="TBDs" badge={tbdCount}               name="tbds"     tab={tab} onSelect={setTab} />
          <TabButton label="Search"                              name="search"   tab={tab} onSelect={setTab} />
        </div>
      ) : (
        /* Reviewer / embedded views keep the legacy header. */
        <div className="flex flex-none items-center justify-between px-5 pt-4 pb-2 font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
          <span>{t('page.section_navigator.header')}</span>
          {query && (
            <span className="font-sans text-[10px] font-normal normal-case text-slate-400">
              {t('page.section_navigator.filter_count', { visible: visibleSections.length, total: sections.length })}
            </span>
          )}
        </div>
      )}

      {tab === 'tbds' && documentId ? (
        <TbdsPanel documentId={documentId} sections={sections} canEdit={canEditTbds} lockNote={tbdLockNote} />
      ) : tab === 'search' && documentId ? (
        <SearchPanel documentId={documentId} sections={sections} />
      ) : (
      <>
      {/* Filter-count shown on tabbed header when a query is active. */}
      {documentId && query && (
        <div className="flex flex-none items-center justify-end px-3 pt-2 font-mono text-[10px] font-normal normal-case text-slate-400">
          {t('page.section_navigator.filter_count', { visible: visibleSections.length, total: sections.length })}
        </div>
      )}

      {/* Section search — filters by number ("11.4") or title ("efficacy").
          Esc clears the query so the writer can abort without reaching for
          the mouse. The data-section-search hook lets Playwright target it. */}
      <div className="flex-none px-3 pb-2">
        <div className="relative">
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape') setQuery('') }}
            placeholder={t('page.section_navigator.search_placeholder')}
            data-section-search
            className="h-7 w-full rounded border border-slate-200 bg-white pl-7 pr-7 text-[12px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100"
          />
          <svg
            width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4"
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          >
            <circle cx="6" cy="6" r="4" />
            <line x1="9" y1="9" x2="12" y2="12" strokeLinecap="round" />
          </svg>
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('page.section_navigator.clear_search')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <line x1="3" y1="3" x2="9" y2="9" />
                <line x1="9" y1="3" x2="3" y2="9" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Scroll list */}
      <div className="flex-1 overflow-y-auto">
        {visibleSections.length === 0 && (
          <p className="px-5 py-6 text-center text-[12px] italic text-slate-400">
            {sections.length === 0 ? t('page.section_navigator.no_sections') : t('page.section_navigator.no_matches', { query })}
          </p>
        )}
        {listedSections.map(section => {
          const isActive     = activeSection === section.id
          const hasChildren  = !query.trim() && parentIds.has(section.id)
          const isOpen       = expanded.has(section.id)
          const depth        = query.trim() ? 0 : (ancestors.get(section.id)?.length ?? 0)
          const isLocked     = section.isLocked === true
          const lockOwner    = section.lockedByUserId ? TEAM_INITIALS[section.lockedByUserId] : null
          const presence     = section.presenceUserId ? TEAM_INITIALS[section.presenceUserId] : null
          const dotColour    = statusDotColour(section.status)
          const textColour   = isLocked ? '#94A3B8' : isActive ? '#1E293B' : '#64748B'
          const fontWeight   = isActive ? 700 : (isLocked ? 400 : 400)

          return (
            <div
              key={section.id}
              data-section-id={section.id}
              data-active={isActive || undefined}
              onClick={() => { setActiveSection(section.id); if (hasChildren) toggle(section.id) }}
              aria-expanded={hasChildren ? isOpen : undefined}
              title={isLocked ? t('page.section_navigator.locked_by', { owner: lockOwner ?? t('page.section_navigator.another_user') }) : undefined}
              className="relative flex h-9 min-w-0 cursor-pointer items-center gap-2 px-3 text-[13px] hover:bg-slate-100 transition-colors"
              style={{
                borderLeft:   `3px solid ${isActive ? '#2563EB' : 'transparent'}`,
                backgroundColor: isActive ? '#FFFFFF' : undefined,
                color: textColour,
                fontWeight,
                paddingLeft: 12 + depth * 12,
              }}
            >
              {/* Pulse strip on active section */}
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute top-0 bottom-0 -left-[3px] w-[3px] animate-pulse-blue"
                  style={{ backgroundColor: '#2563EB' }}
                />
              )}

              {/* Open/close arrow; rows without subsections keep its space so titles line up */}
              {hasChildren ? (
                <svg
                  width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
                  className={`flex-none text-slate-400 transition-transform ${isOpen ? 'rotate-90' : ''}`}
                  data-section-chevron
                >
                  <path d="M4.5 2.5 8 6l-3.5 3.5" />
                </svg>
              ) : (
                <span aria-hidden="true" className="w-2.5 flex-none" />
              )}

              <span className="flex-1 truncate">
                {section.number} {section.title}
              </span>

              {/* Lock icon (locked sections only) OR status dot */}
              {isLocked ? (
                <span className="flex flex-none text-slate-400"><LockIcon /></span>
              ) : (
                <span className="h-1.5 w-1.5 flex-none rounded-full" style={{ backgroundColor: dotColour }} />
              )}

              {/* Draft completeness badge: how much of the section is written rather than TBD. The hover adds the
                  AI confidence and flags when the section was AI-checked (full drill-down: AI Drafting Report). */}
              {(() => {
                const c = completenessBySection.get(section.id)
                if (!c) return null
                return <SectionCompletenessBadge completeness={c} ai={aiConfidenceBySectionId?.get(section.id)} withSubSections={parentIds.has(section.id)} />
              })()}

              {/* Heading introduction flag: missing or stale. Opens the Section introductions panel. */}
              {(() => {
                const reason = headingFlags?.get(section.id)
                if (!reason) return null
                const label = t(reason === 'missing' ? 'page.section_navigator.heading_flag_missing' : 'page.section_navigator.heading_flag_stale')
                return (
                  <button
                    type="button"
                    title={label}
                    aria-label={label}
                    data-heading-flag={reason}
                    onClick={(e) => { e.stopPropagation(); onHeadingFlag?.(section.id) }}
                    className="flex h-5 w-5 flex-none items-center justify-center rounded hover:bg-amber-100"
                    style={{ color: reason === 'missing' ? '#D97706' : '#B45309' }}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                      <path d="M3 1.5a.75.75 0 0 1 .75.75V3h8.69a.5.5 0 0 1 .4.8L11.25 6l1.59 2.2a.5.5 0 0 1-.4.8H3.75v5.25a.75.75 0 0 1-1.5 0V2.25A.75.75 0 0 1 3 1.5Z" />
                    </svg>
                  </button>
                )
              })()}

              {/* Reviewer badge (e.g. "IN REVIEW") on active section — reviewer variant */}
              {isActive && activeSectionBadge && (
                <span
                  className="flex-none font-mono text-[9px] font-medium tracking-wider"
                  style={{ color: '#2563EB' }}
                >
                  {activeSectionBadge}
                </span>
              )}

              {/* Presence avatar OR active user avatar OR lock owner */}
              {isActive && (
                <div
                  className="flex h-4 w-4 flex-none items-center justify-center rounded-full font-mono text-[9px] font-bold"
                  style={{ backgroundColor: USER_AVATAR[me.colourKey].bg, color: USER_AVATAR[me.colourKey].fg }}
                >
                  {me.initials}
                </div>
              )}
              {!isActive && lockOwner && USER_AVATAR[lockOwner] && (
                <div
                  className="flex h-4 w-4 flex-none items-center justify-center rounded-full font-mono text-[9px] font-bold"
                  style={{ backgroundColor: USER_AVATAR[lockOwner].bg, color: USER_AVATAR[lockOwner].fg }}
                >
                  {lockOwner}
                </div>
              )}
              {!isActive && !lockOwner && presence && USER_AVATAR[presence] && (
                <div
                  className="flex h-4 w-4 flex-none items-center justify-center rounded-full font-mono text-[9px] font-bold"
                  style={{ backgroundColor: USER_AVATAR[presence].bg, color: USER_AVATAR[presence].fg }}
                >
                  {presence}
                </div>
              )}
            </div>
          )
        })}
      </div>
      </>
      )}

      {/* Footer — progress */}
      <div className="flex flex-none flex-col gap-2 border-t border-slate-200 px-4 py-3.5">
        <p className="text-[11px] text-slate-500" title={progressLabelSuffix === 'reviewed' ? undefined : t('page.section_navigator.progress_complete_tooltip')}>
          {progressLabelSuffix === 'reviewed'
            ? t('page.section_navigator.progress_reviewed', { complete: completeCount, total: sections.length, pct })
            : t('page.section_navigator.progress_complete', { complete: completeCount, total: sections.length, pct })}
        </p>
        <div className="h-1.5 overflow-hidden rounded-[3px] bg-slate-200">
          <div className="h-full" style={{ width: `${pct}%`, backgroundColor: '#2563EB' }} />
        </div>
      </div>
    </div>
  )
}
