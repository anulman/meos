// SPDX-License-Identifier: Apache-2.0
import { FloatingControls } from '../FloatingControls'
import { AppSettings } from '../AppTopNav'
import { Fragment, useEffect, useId, useRef, useState, type ReactNode, type MouseEvent, type PointerEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { format, parseISO } from 'date-fns'
import { DayPicker } from 'react-day-picker'
import 'react-day-picker/style.css'
import { getConfig } from '../../lib/config'
import { RepositoryError } from '../../lib/backend-contracts'
import { usePlannerClock } from '../../lib/planner-clock'
import { loadMealsWorkflow, saveMealChange, type MealRow, type MealsWorkflow } from '../../lib/meals'
import type { MealViewName } from '../../routes/_app.meals'
import { quantities } from './quantities'
import { useCurrentCity } from '../../lib/current-city'
import { shopVendors, type ShopCity } from './vendor-cities'
import { useDialogBackdrop } from './dialog-backdrop'
import { mealPhotoDigest, useMealPhotos } from './meal-photos'
import './meals.css'
import './meal-editor.css'

type Workflow = MealsWorkflow
type Command = Parameters<typeof saveMealChange>[0]
type Change = (table: 'menu' | 'inventory', record: MealRow | undefined, fields: MealRow['fields'], onReceipt?: (saved: MealRow) => void) => Promise<MealRow | undefined>
const heldKey = ['mealWorkflowUndo'] as const
const key = ['meals', 'workflow'] as const
const unconfirmedMessage = 'Couldn’t confirm the save. Retry the same changes.'
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : []
const str = (value: unknown): string => typeof value === 'string' ? value : ''
const name = (record: MealRow) => str(record.fields.Name) || 'Unnamed'
const date = (record: MealRow) => str(record.fields.Date)
const stock = (record: MealRow) => record.fields['In Inventory?'] === true
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 })
const niceDate = (value: string) => value ? format(parseISO(value), 'EEE, MMM d, yyyy') : 'No date'
const incomplete = (row: MealRow) => !['eaten', 'dropped', 'cancelled / dropped'].includes(str(row.fields.Status).toLowerCase())
const yieldsLeftovers = (row: MealRow) => row.fields['Yield Leftovers?'] === true
const sourceId = (row?: MealRow) => str(row?.fields['Leftover From'])
const leftoverSources = (data: Workflow) => data.leftoverSources ?? data.menu.filter(yieldsLeftovers)
const isDropped = (row: MealRow) => ['dropped', 'cancelled / dropped'].includes(str(row.fields.Status).toLowerCase())
const LEFTOVERS = 'Leftovers'
const tagOptions = ['Breakfast', 'Brunch', 'Lunch', 'Snack', 'Dinner', 'Out', 'Prep', 'Family-2', 'Friend', 'Family-1', 'Leftovers', 'Dessert', 'Special', 'Light', 'Make-Ahead', 'Starter', 'Main', 'Side']
const tagNames = new Map(tagOptions.map(tag => [tag.toLowerCase(), tag]))
const tags = (record: MealRow) => Array.from(new Map(strings(record.fields.Tags)
  .map(tag => [tag.toLowerCase(), tagNames.get(tag.toLowerCase()) ?? tag])).values())
const sortedRows = (rows: MealRow[]) => [...rows].sort((a, b) => collator.compare(name(a), name(b)))

type PageProps = { view: MealViewName; meal?: string; setMeal: (id?: string) => void }
type HeldMeal = { row: MealRow; previous: string | null }
export function Meals(props: PageProps) {
  return getConfig().demo ? <div className="meals"><h1>Meals</h1><p className="meals-notice">Connect your MeOS space to plan meals.</p></div> : <WorkflowPage {...props} />
}

function WorkflowPage({ view, meal: routeMeal, setMeal }: PageProps) {
  const [linkedMeal, setLinkedMeal] = useState<string>()
  const meal = linkedMeal ?? routeMeal
  const client = useQueryClient()
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => loadMealsWorkflow(signal), retry: false, staleTime: 10_000 })
  const held = useQuery({
    queryKey: heldKey, enabled: false, gcTime: Infinity, initialData: () => new Map<string, HeldMeal>(),
  }).data
  const setHeld = (update: (current: Map<string, HeldMeal>) => Map<string, HeldMeal>) =>
    client.setQueryData<Map<string, HeldMeal>>(heldKey, current => update(current ?? new Map()))
  const [creating, setCreating] = useState(false)
  const [cancel, setCancel] = useState(false)
  const { city } = useCurrentCity(view !== 'plan')
  const [mode, setMode] = useState<'supplier' | 'date'>('supplier')
  const [reverse, setReverse] = useState({ supplier: false, date: false })
  const [ingredient, setIngredient] = useState<string>()
  useEffect(() => { setIngredient(undefined); setLinkedMeal(undefined) }, [view])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const locked = useRef(false)
  const attempt = useRef<{ signature: string; command: Command } | undefined>(undefined)
  const details = useRef<HTMLElement | null>(null)
  const data = query.data
  const active = data?.menu.find(row => row.id === meal && incomplete(row))
  const [opening, setOpening] = useState<{ id?: string; row?: MealRow }>({})
  if (opening.id !== meal || (!opening.row && active)) setOpening({ id: meal, row: active })
  const opened = opening.id === meal ? opening.row ?? active : active
  const retained = meal ? held.get(meal) : undefined
  const sources = data ? leftoverSources(data) : []
  const sourceDetail = sources.find(row => row.id === meal && !isDropped(row))
  const selected = active ?? retained?.row ?? sourceDetail
  const selectedIngredient = data?.inventory.find(row => row.id === ingredient)
  const openLinkedMeal: OpenMealLink = (event, id) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      if (!ingredient && !meal) details.current = event.currentTarget
      setError('')
      setLinkedMeal(id)
    }
  }
  const closeMeal = () => {
    setCreating(false); setCancel(false); setError('')
    if (linkedMeal) setLinkedMeal(undefined)
    else if (routeMeal) setMeal()
  }

  const change: Change = async (table, record, fields, onReceipt) => {
    if (!data || locked.current) return
    if (query.isError) {
      setError('Refresh the meal planner before saving.')
      return
    }
    const signature = JSON.stringify([table, record?.id, record?.revision, fields])
    const base = { table: data.tables[table], fields, idempotencyKey: crypto.randomUUID() }
    const command: Command = attempt.current?.signature === signature ? attempt.current.command
      : record ? { ...base, op: 'update', id: record.id, revision: record.revision }
        : { ...base, op: 'create', id: 'rec' + crypto.randomUUID().replaceAll('-', '') }
    attempt.current = { signature, command }
    setError('')
    locked.current = true
    setBusy(true)
    try {
      await client.cancelQueries({ queryKey: key })
      const saved = await saveMealChange(command)
      attempt.current = undefined
      // Retain a terminal row before removing it from the active workflow.
      // Waiting for the refresh here would briefly unmount the row and its day.
      if (!incomplete(saved)) onReceipt?.(saved)
      client.setQueryData<Workflow>(key, previous => {
        if (!previous) return previous
        const entries = previous[table].filter(row => row.id !== saved.id)
        if (table !== 'menu' || incomplete(saved)) entries.push(saved)
        return { ...previous, [table]: entries }
      })
      if (incomplete(saved)) onReceipt?.(saved)
      // The recipe/ingredient projections belong to the server. The receipt only updates the changed row.
      await client.invalidateQueries({ queryKey: ['meals'] })
      return saved
    } catch (err) {
      if (err instanceof RepositoryError && (err.code === 'conflict' || err.code === 'validation')) {
        attempt.current = undefined
        const refreshed = await query.refetch()
        setError(refreshed.isSuccess
          ? 'Not saved. Latest records loaded; review your changes and try again.'
          : 'Not saved. Refresh before trying again.')
      } else {
        setError(unconfirmedMessage)
      }
      return undefined
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  const finish = async (row: MealRow, status: string) => {
    const saved = await change('menu', row, { Status: status }, saved =>
      setHeld(current => new Map(current).set(row.id, { row: saved, previous: str(row.fields.Status) || null })))
    if (!saved) return
    setAnnouncement(status === 'Eaten' ? 'Marked eaten.' : 'Meal cancelled.')
    closeMeal()
  }
  const undo = async (item: HeldMeal) => {
    const saved = await change('menu', item.row, { Status: item.previous }, () =>
      setHeld(current => { const next = new Map(current); next.delete(item.row.id); return next }))
    if (saved) setAnnouncement('Meal restored.')
  }

  return <section className="meals meals-workflow" aria-labelledby="meals-title">
    <header className="meal-heading">
      <h1 id="meals-title">{{plan:'Plan', inventory:'Inventory', shop:'Shop'}[view]}</h1>
      {view === 'shop' && <nav className="meal-segments" aria-label="Group shopping list by">
        {(['supplier', 'date'] as const).map(field => {
          const active = mode === field
          const label = field === 'supplier' ? 'Vendor' : 'Date'
          return <button key={field} type="button" aria-pressed={active}
            aria-label={active ? label + (reverse[field] ? ', descending' : ', ascending') : label}
            onClick={() => active ? setReverse(old => ({ ...old, [field]: !old[field] })) : setMode(field)}>
            {label}{active && <span aria-hidden="true">{reverse[field] ? ' ▾' : ' ▴'}</span>}
          </button>
        })}
      </nav>}
      <AppSettings />
    </header>
    {view === 'plan' && data && <FloatingControls kind="meal" onAdd={() => {
      if (busy) return
      details.current = document.querySelector<HTMLButtonElement>('.floating-primary')
      setError(''); setMeal(); setCreating(true)
    }} />}
    <span className="sr-only" role="status">{announcement}</span>
    {query.isPending && <p className="meals-notice" role="status">Loading meals…</p>}
    {query.isError && <div className="meals-notice meal-controls-inline" role="alert">Couldn’t refresh meals. <button className="meals-action" onClick={() => void query.refetch()}>Retry</button></div>}
    {error && !creating && !meal && !ingredient && <p role="alert" className="meal-error">{error}</p>}
    {data && view === 'plan' && <PlanList openLinkedMeal={openLinkedMeal} data={data} held={held} busy={busy}
      open={(id, button) => { details.current = button; setError(''); setMeal(id) }}
      complete={row => void finish(row, 'Eaten')} undo={item => void undo(item)} />}
    {data && view !== 'plan' && <IngredientList openLinkedMeal={openLinkedMeal} mode={mode} descending={reverse[mode]} key={view} data={data} shop={view === 'shop'} city={city} busy={busy}
      open={(id, button) => { details.current = button; setError(''); setIngredient(id) }}
      toggle={row => void change('inventory', row, { 'In Inventory?': !stock(row) })} />}
    {data && ((view === 'plan' && creating) || meal) && (
      creating || opened ? <MealEditor openLinkedMeal={openLinkedMeal} key={creating ? 'new' : meal + ':' + opened?.revision} row={creating ? undefined : opened} latest={active} reload={creating ? undefined : () => { setError(''); setCancel(false); setOpening({ id: meal, row: active }) }} recipes={data.recipes} sources={sources} busy={busy} error={error}
        close={closeMeal} returnFocus={details.current} refresh={query.isError ? () => void query.refetch() : undefined}
        save={async fields => { if (await change('menu', creating ? undefined : opened, fields)) { setAnnouncement('Meal saved.'); closeMeal() } }}
        cancel={active && !creating ? () => { setError(''); setCancel(true) } : undefined}
        confirm={cancel && opened ? () => void finish(opened, 'cancelled / dropped') : undefined}
        back={() => setCancel(false)} />
        : <Sheet title={selected ? name(selected) : 'Meal unavailable'} close={closeMeal} returnFocus={details.current} busy={busy}>
          {error && <p role="alert" className="meal-error">{error}</p>}
          {sourceDetail && <>
            <p>{niceDate(date(sourceDetail))} · {str(sourceDetail.fields.Status) || 'Cook'}</p>
            <RecipeLinks rows={strings(sourceDetail.fields['Component Recipes']).flatMap(id => data.recipes.find(recipe => recipe.id === id) ?? [])} />
          </>}
          {retained ? isDropped(retained.row)
            ? <button className="meals-action" disabled={busy} onClick={() => void undo(retained)}>Restore meal</button>
            : <MealCompletion row={retained.row} checked busy={busy} toggle={() => void undo(retained)} />
            : !sourceDetail && <p>This meal is no longer on the plan.</p>}
        </Sheet>
    )}
    {selectedIngredient && data && !meal && <Sheet title={name(selectedIngredient)} returnFocus={details.current} busy={busy} close={() => { setIngredient(undefined); setError('') }}>
      {error && <p role="alert" className="meal-error">{error}</p>}
      {query.isError && <button className="meals-action" onClick={() => void query.refetch()}>Refresh records</button>}
      <IngredientDetail openLinkedMeal={openLinkedMeal} record={selectedIngredient} data={data} busy={busy} city={city}
        toggle={() => void change('inventory', selectedIngredient, { 'In Inventory?': !stock(selectedIngredient) })} />
    </Sheet>}
  </section>
}

function Sheet({ title, close, children, busy, returnFocus }: {
  title: string; close: () => void; children: ReactNode; busy: boolean; returnFocus?: HTMLElement | null
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const backdrop = useDialogBackdrop(() => { if (!busy) close() })
  const id = useId()
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    heading.current?.focus()
    return () => {
      dialog?.close()
      const id = returnFocus?.dataset.mealDetailKey
      const target = returnFocus?.isConnected ? returnFocus : id
        ? document.querySelector<HTMLButtonElement>('button[data-meal-detail-key="' + CSS.escape(id) + '"]') : null
      target?.focus({ preventScroll: true })
    }
  }, [returnFocus])
  return <dialog ref={ref} {...backdrop} className="meals-detail meal-sheet" aria-labelledby={id} onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header className="meal-sheet-header"><h2 tabIndex={-1} id={id} ref={heading}>{title}</h2><button className="meals-action" disabled={busy} onClick={close}>Close</button></header>
    {children}
  </dialog>
}

type OpenMealLink = (event: MouseEvent<HTMLAnchorElement>, id: string) => void

function useMealCards() {
  const start = useRef<{id: number; x: number; y: number; dragged: boolean} | null>(null)
  const track = (event: PointerEvent<HTMLLIElement>) => {
    const gesture = start.current
    if (gesture?.id === event.pointerId && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 10) gesture.dragged = true
  }
  return (id: string, open: (id: string, button: HTMLButtonElement) => void) => ({
    onPointerDown(event: PointerEvent<HTMLLIElement>) {
      start.current = event.isPrimary && event.button === 0 ? {id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false} : null
    },
    onPointerMove: track,
    onPointerUp: track,
    onPointerCancel() { if (start.current) start.current.dragged = true },
    onClickCapture(event: MouseEvent<HTMLLIElement>) {
      if (event.detail && start.current?.dragged) {
        event.preventDefault()
        event.stopPropagation()
      }
      start.current = null
    },
    onClick(event: MouseEvent<HTMLLIElement>) {
      if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)
        || event.target.closest('button, a[href], input, label, select, textarea')
        || window.getSelection()?.type === 'Range') return
      const button = event.currentTarget.querySelector<HTMLButtonElement>('.meal-row-open')
      if (button) open(id, button)
    },
  })
}

function MealCompletion({ row, checked, busy, toggle }: {
  row: MealRow; checked: boolean; busy: boolean; toggle: () => void
}) {
  // Keep focus and the hit target in place while writes and refreshes are pending.
  return <button type="button" className="meal-check" role="checkbox"
    aria-label={'Eaten: ' + name(row)} aria-checked={checked} aria-disabled={busy || undefined}
    onClick={() => { if (!busy) toggle() }}><span aria-hidden="true">✓</span></button>
}

function PlanList({ data, held, busy, openLinkedMeal, open, complete, undo }: {
  data: Workflow; openLinkedMeal: OpenMealLink; held: ReadonlyMap<string, HeldMeal>; busy: boolean; open: (id: string, button: HTMLButtonElement) => void
  complete: (row: MealRow) => void; undo: (item: HeldMeal) => void
}) {
  const card = useMealCards()
  const photos = useMealPhotos(data.recipes)
  const [failedPhotos, setFailedPhotos] = useState<ReadonlySet<string>>(new Set())
  const shownPhotos = new Set<string>()
  const recipes = new Map(data.recipes.map(row => [row.id, row]))
  const linkedRecipes = (row: MealRow) => strings(row.fields['Component Recipes']).flatMap(id => recipes.get(id) ?? [])
  const sources = new Map(leftoverSources(data).map(row => [row.id, row]))
  const rows = [...data.menu.filter(incomplete), ...Array.from(held.values(), item => item.row).filter(row => !data.menu.some(item => item.id === row.id))]
  rows.sort((a, b) => (date(a) || '9999').localeCompare(date(b) || '9999') || collator.compare(name(a), name(b)))
  const groups = new Map<string, MealRow[]>()
  for (const row of rows) groups.set(date(row), [...groups.get(date(row)) ?? [], row])
  if (!groups.size) return <p className="meals-notice">Nothing planned.</p>
  return <div className="meal-groups plan-rows">{Array.from(groups, ([date, entries]) => <section key={date} className="meal-group">
    <h2>{niceDate(date)}</h2>
    <ul className="meal-list">{entries.map(row => {
      const item = incomplete(row) ? undefined : held.get(row.id)
      const linked = linkedRecipes(row)
      const from = sourceId(row)
      const source = sources.get(from)
      const rowTags = tags(row)
      const pills = rowTags.filter(tag => !source || tag !== LEFTOVERS)
      const cancelled = !!item && isDropped(row)
      const photoRecipes = source && !isDropped(source) ? [...linkedRecipes(source), ...linked] : linked
      const digest = cancelled ? undefined : mealPhotoDigest(photoRecipes, photos, failedPhotos)
      const isLeftover = !!from || rowTags.includes(LEFTOVERS)
      const showPhoto = !!digest && (!isLeftover || !shownPhotos.has(digest))
      if (showPhoto) shownPhotos.add(digest)
      const eaten = !!item && !cancelled
      const note = item ? eaten ? 'Eaten' : 'Cancelled'
        : row.fields.Status === 'Purchased' ? 'Purchased' : ''
      return <li {...card(row.id, open)} className={'meal-list-row' + (item ? ' meal-finished' : '')} key={row.id}>
        {showPhoto && <img className="meal-plan-photo" key={digest} src={'/assets/meal-' + digest + '.png'}
          alt="" loading="lazy" decoding="async" onError={() => setFailedPhotos(previous => new Set(previous).add(digest))} />}
        {cancelled
          ? <button type="button" className="meals-action meal-restore" disabled={busy} onClick={() => undo(item)} aria-label={'Restore ' + name(row)}>Restore</button>
          : <MealCompletion row={row} checked={eaten} busy={busy} toggle={() => item ? undo(item) : complete(row)} />}
        <div className="meal-list-body">
          <button type="button" className="meal-row-open" data-meal-detail-key={row.id} onClick={event => open(row.id, event.currentTarget)}>
            <span className="meal-plan-title"><span className="meal-row-name">{name(row)}</span>
              {eaten && <small>{note}</small>}
            </span>
            {!eaten && note && <small>{note}</small>}
            {!cancelled && !!pills.length && <span className="meal-pills">{pills.map(tag => <span key={tag}>{tag}</span>)}</span>}
          </button>
          {!cancelled && (source ? <div className="meal-source-links"><Link to="/meals" search={{ view: 'plan', meal: source.id }} resetScroll={false} onClick={event => openLinkedMeal(event, source.id)}
            aria-label={'Leftover from: ' + name(source)}>Cook · {format(parseISO(str(source.fields.Date)), 'MMM d')}</Link></div>
            : <RecipeLinks rows={linked} />)}
        </div>
      </li>
    })}</ul>
  </section>)}</div>
}

function recipeLinks(rows: MealRow[], showNames = false) {
  return rows.map(row => {
    try {
      const url = new URL(str(row.fields.Source))
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
        const hostnameLabel = url.hostname.replace(/^www\./, '')
        return <a key={row.id} href={url.href} target="_blank" rel="noopener noreferrer" title={name(row)}
          aria-label={hostnameLabel + ' — ' + name(row)}>{showNames ? name(row) : hostnameLabel} ↗</a>
      }
    } catch { /* A recipe may have no external source. */ }
    return showNames ? <span key={row.id}>{name(row)}</span> : null
  })
}

function RecipeLinks({ rows }: { rows: MealRow[] }) {
  const links = recipeLinks(rows)
  return links.some(Boolean) ? <div className="meal-source-links">{links}</div> : null
}

function LeftoverLink({ source, openLinkedMeal }: { source: MealRow; openLinkedMeal: OpenMealLink }) {
  return <div className="meal-source-links"><Link to="/meals" search={{ view: 'plan', meal: source.id }} onClick={event => openLinkedMeal(event, source.id)}>Leftover from: {name(source)} ({niceDate(date(source))})</Link></div>
}

type Draft = { name: string; date: string; servings: string; recipes: string[]; tags: string[]; yieldLeftovers: boolean; source: string; notes: string }
const initialDraft = (row: MealRow | undefined, today: string): Draft => ({
  name: row && !sourceId(row) ? str(row.fields.Name) : '', date: row ? date(row) : today,
  servings: row ? row.fields['Servings Required'] == null ? '' : String(row.fields['Servings Required']) : '1',
  recipes: strings(row?.fields['Component Recipes']), tags: row ? tags(row) : [],
  yieldLeftovers: row ? yieldsLeftovers(row) : false, source: sourceId(row), notes: str(row?.fields.Notes),
})
function MealEditor({ openLinkedMeal, row, latest, reload, recipes, sources, busy, error, close, save, cancel, confirm, back, refresh, returnFocus }: {
  openLinkedMeal: OpenMealLink; row?: MealRow; latest?: MealRow; reload?: () => void; recipes: MealRow[]; sources: MealRow[]; busy: boolean; error: string; close: () => void; save: (fields: MealRow['fields']) => Promise<void>
  cancel?: () => void; confirm?: () => void; back: () => void; refresh?: () => void; returnFocus?: HTMLElement | null
}) {
  const { today } = usePlannerClock()
  const notesId = useId()
  const [base] = useState(() => initialDraft(row, today))
  const [draft, setDraft] = useState(base)
  const changed = !!row && row.revision !== latest?.revision
  const [dateOpen, setDateOpen] = useState(false)
  const [picker, setPicker] = useState(false)
  const [filter, setFilter] = useState('')
  const set = <Key extends keyof Draft>(key: Key, value: Draft[Key]) => setDraft(old => ({ ...old, [key]: value }))
  const toggleTag = (tag: string) => setDraft(old => {
    const removing = old.tags.includes(tag)
    return {
      ...old, tags: removing ? old.tags.filter(item => item !== tag) : [...old.tags, tag],
      source: removing && tag === LEFTOVERS ? '' : old.source,
    }
  })
  const picked = draft.recipes.map(id => ({ id, recipe: recipes.find(row => row.id === id) }))
  const eligibleSources = draft.date ? sources.filter(source =>
    source.id !== row?.id && yieldsLeftovers(source) && !isDropped(source) && date(source) && date(source) <= draft.date
  ).sort((a, b) => date(b).localeCompare(date(a)) || collator.compare(name(a), name(b))) : []
  const source = eligibleSources.find(source => source.id === draft.source)
  const reusingLeftovers = draft.tags.includes(LEFTOVERS)
  // Preserve legacy leftovers lacking a source on unrelated edits.
  const hadLeftovers = base.tags.includes(LEFTOVERS)
  const needsSource = reusingLeftovers && !source &&
    (!row || !hadLeftovers || draft.date !== base.date || draft.source !== base.source)
  const available = picker ? sortedRows(recipes.filter(row => name(row).toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))) : []
  return <Sheet title={confirm ? 'Cancel this meal?' : row ? 'Edit meal' : 'New meal'} close={close} busy={busy} returnFocus={returnFocus}>
    {error && <p role="alert" className="meal-error">{error}</p>}
    {changed && <p role="alert" className="meal-error">{latest
      ? 'This meal changed elsewhere. Your draft is still here. Copy any changes you want to keep before loading the latest version.'
      : 'This meal is no longer on the plan. Copy any changes you want to keep before closing.'}</p>}
    {changed && latest && <button type="button" className="meals-action" disabled={busy} onClick={reload}>Discard draft and load latest</button>}
    {refresh && <button type="button" className="meals-action" onClick={refresh}>Refresh records</button>}
    {confirm ? <>
      <p>Cancel <strong>{name(row!)}</strong>? You can undo it until you reload.</p>
      <div className="meal-sheet-actions"><button className="meals-action" disabled={busy} onClick={back}>Keep meal</button>
        <button className="meals-action meal-danger" disabled={busy || changed} onClick={confirm}>{busy ? 'Cancelling…' : 'Cancel meal'}</button></div>
    </> : <form className="meal-editor" onSubmit={event => {
      event.preventDefault()
      if (busy || changed || needsSource || (!reusingLeftovers && !draft.name.trim())) return
      const fields: MealRow['fields'] = {}
      if (!reusingLeftovers && (!row || draft.name !== base.name || hadLeftovers)) fields.Name = draft.name.trim()
      if (!row || draft.date !== base.date) fields.Date = draft.date || null
      if (!row || draft.servings !== base.servings) fields['Servings Required'] = draft.servings === '' ? null : Number(draft.servings)
      if (!row || draft.recipes !== base.recipes) fields['Component Recipes'] = draft.recipes
      if (!row || draft.tags !== base.tags) fields.Tags = draft.tags
      if (draft.yieldLeftovers !== base.yieldLeftovers) fields['Yield Leftovers?'] = draft.yieldLeftovers
      if (draft.source !== base.source) fields['Leftover From'] = draft.source || null
      if (draft.notes !== base.notes) fields.Notes = draft.notes || null
      if (Object.keys(fields).length) void save(fields)
      else close()
    }}>
      <fieldset disabled={busy || (!row && error === unconfirmedMessage)} className="meal-fields">
        <label>Name <input readOnly={reusingLeftovers} value={reusingLeftovers ? (source ? 'LEFTOVER: ' + name(source).replace(/^LEFTOVER: /, '') : 'Choose a cook') : draft.name} required onChange={event => set('name', event.target.value)} /></label>
        <div className="meal-editor-pair">
          <div><span className="meal-field-label">Date</span><button className="meals-action" type="button" aria-label={'Date: ' + niceDate(draft.date)} aria-expanded={dateOpen} onClick={() => setDateOpen(!dateOpen)}>{niceDate(draft.date)}</button></div>
          <label>Servings for shopping <input type="number" min="0" step="any" inputMode="decimal" value={draft.servings} onChange={event => set('servings', event.target.value)} /></label>
        </div>
        {dateOpen && <div className="meal-datepicker">
          <DayPicker mode="single" selected={draft.date ? parseISO(draft.date) : undefined} defaultMonth={parseISO(draft.date || today)}
            today={parseISO(today)} onSelect={value => { set('date', value ? format(value, 'yyyy-MM-dd') : ''); setDateOpen(false) }} />
          <button className="meals-action" type="button" onClick={() => { set('date', ''); setDateOpen(false) }}>Clear date</button>
        </div>}
        <div className="meal-field-block">
          <span className="meal-field-label">Recipe</span>
          {!!picked.length && <div className="meal-pills">{picked.map(({ id, recipe }) => {
            const label = recipe ? name(recipe) : 'Unavailable recipe'
            return <button className="meal-pill" type="button" key={id} aria-label={'Remove ' + label} onClick={() => set('recipes', draft.recipes.filter(item => item !== id))}>{label} ×</button>
          })}</div>}
          {draft.recipes.length > 1 && <p className="muted">This meal already has multiple recipes. Remove them before choosing a different recipe.</p>}
          <RecipeLinks rows={picked.flatMap(({ recipe }) => recipe ?? [])} />
          {draft.recipes.length === 0 && <button className="meals-action" type="button" aria-expanded={picker} onClick={() => setPicker(!picker)}>{picker ? 'Done choosing' : 'Choose recipe'}</button>}
          {picker && draft.recipes.length === 0 && <div className="meal-picker">
            <label>Find recipes <input type="search" value={filter} onChange={event => setFilter(event.target.value)} /></label>
            {!available.length && <p className="muted">No recipes match.</p>}
            <ul aria-label="Recipe matches">{available.map(row => <li key={row.id}><button type="button" className="meals-action" onClick={() => { set('recipes', [row.id]); setPicker(false); setFilter('') }}>{name(row)}</button></li>)}</ul>
          </div>}
        </div>
        <div className="meal-field-block">
          <span className="meal-field-label">Tags</span>
          <div className="meal-pills" role="group" aria-label="Meal tags">{Array.from(new Set([...tagOptions, ...draft.tags])).map(tag =>
            <button className="meal-pill" type="button" key={tag} aria-pressed={draft.tags.includes(tag)} onClick={() => toggleTag(tag)}>{tag}</button>)}</div>
        </div>
        <label className="meal-yield"><input type="checkbox" checked={draft.yieldLeftovers} onChange={event => set('yieldLeftovers', event.target.checked)} /> Yield leftovers?</label>
        {reusingLeftovers && <div className="meal-field-block">
          <label className="meal-leftover-picker">Leftover from
            <select value={source?.id ?? ''} onChange={event => set('source', event.target.value)}>
              <option value="">Choose an earlier or same-day cook</option>
              {eligibleSources.map(source => <option key={source.id} value={source.id}>{name(source)} · {niceDate(date(source))}</option>)}
            </select>
          </label>
          {source ? <LeftoverLink openLinkedMeal={openLinkedMeal} source={source} />
            : <p className="muted">{!draft.date ? 'Set a meal date to choose a leftover source.'
              : !eligibleSources.length ? 'No eligible cooks. Enable Yield leftovers? on an earlier or same-day meal.'
              : draft.source ? 'The saved source is not eligible for this meal date.' : 'Select the cook that made these leftovers.'}</p>}
        </div>}
        <div className="meal-notes"><label htmlFor={notesId}>Notes</label><textarea id={notesId} rows={3} value={draft.notes} onChange={event => set('notes', event.target.value)} /></div>
      </fieldset>
      <div className="meal-sheet-actions">
        {cancel && <button type="button" className="meal-trash" aria-label="Cancel this meal" disabled={busy} onClick={cancel}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 7h16m-14 0 1 13h10l1-13M9 7V4h6v3m-5 4v6m4-6v6"/></svg></button>}
        <button className="primary" type="submit" disabled={busy || changed || needsSource}>{busy ? 'Saving…' : 'Save meal'}</button>
      </div>
    </form>}
  </Sheet>
}

type IngredientItem = { row: MealRow; uses: MealRow[]; when?: string }
function ingredients(data: Workflow) {
  const uses = new Map<string, MealRow[]>()
  for (const use of data.uses) for (const id of strings(use.fields.Ingredient)) {
    uses.set(id, [...uses.get(id) ?? [], use])
  }
  return data.inventory.flatMap((row): IngredientItem[] => {
    const active = uses.get(row.id)
    if (!active?.length) return []
    const dates = active.map(use => str(use.fields['Next Used'])).filter(Boolean).sort()
    return [{ row, uses: active, when: dates[0] }]
  })
}
function cookIndex(data: Workflow) {
  const meals = new Map([...leftoverSources(data), ...data.menu].map(row => [row.id, row]))
  const byRecipe = new Map<string, Set<MealRow>>()
  for (const meal of data.menu) {
    let cook = meal
    const visited = new Set<string>()
    while (sourceId(cook) && !visited.has(cook.id)) {
      visited.add(cook.id)
      const parent = meals.get(sourceId(cook))
      if (!parent) break
      cook = parent
    }
    for (const id of strings(meal.fields['Component Recipes'])) {
      if (!byRecipe.has(id)) byRecipe.set(id, new Set())
      byRecipe.get(id)?.add(cook)
    }
  }
  return byRecipe
}

function CookLinks({ uses, index, recipes, openLinkedMeal, summary } : {
  uses: MealRow[]; index: ReturnType<typeof cookIndex>; recipes: Map<string, MealRow>; openLinkedMeal: OpenMealLink; summary?: string
}) {
  const ids = [...new Set(uses.flatMap(use => strings(use.fields.Recipes)))]
  const cooks = new Set(ids.flatMap(id => [...index.get(id) ?? []]))
  const fallback = ids.filter(id => !index.has(id)).flatMap(id => recipes.get(id) ?? [])
  const links = [
    ...[...cooks].map(cook =>
      <Link key={cook.id} to="/meals" search={{ view: 'shop', meal: cook.id }} resetScroll={false} onClick={event => openLinkedMeal(event, cook.id)}>{name(cook)}</Link>),
    ...recipeLinks(fallback, true),
  ]
  if (summary !== undefined) return <div className="shop-row-summary">
    <span>{summary}</span>{links.filter(link => link !== null).map((link, i) => <Fragment key={link.key}>{i === 0 ? ' - ' : '; '}{link}</Fragment>)}
  </div>
  return links.length ? <div className="shop-recipes">{links}</div> : null
}
function IngredientList({ data, shop, city, busy, openLinkedMeal, open, toggle, mode, descending }: {
  mode: 'supplier' | 'date'; descending: boolean; openLinkedMeal: OpenMealLink
  data: Workflow; shop: boolean; city: ShopCity; busy: boolean; open: (id: string, button: HTMLButtonElement) => void; toggle: (row: MealRow) => void
}) {
  const card = useMealCards()
  const index = cookIndex(data)
  const recipes = new Map(data.recipes.map(row => [row.id, row]))
  const primaryVendor = (row: MealRow) => shopVendors(strings(row.fields.Supplier), city)[0]
  const groups = new Map<string, IngredientItem[]>()
  for (const item of ingredients(data)) {
    const group = !shop ? (stock(item.row) ? 'In stock' : 'Needed') : (mode === 'supplier' ? primaryVendor(item.row) : item.when) ?? ''
    groups.set(group, [...groups.get(group) ?? [], item])
  }
  const completedVendors = new Set<string>()
  if (shop && mode === 'supplier') {
    for (const [vendor, items] of groups) {
      if (items.every(({ row }) => stock(row))) completedVendors.add(vendor)
    }
  }
  const sorted = Array.from(groups).sort(([a], [b]) => {
    if (!shop) return Number(a === 'In stock') - Number(b === 'In stock')
    const completionOrder = Number(completedVendors.has(a)) - Number(completedVendors.has(b))
    return completionOrder || (!a || !b ? Number(!a) - Number(!b) : collator.compare(a, b) * (descending ? -1 : 1))
  })
  return <>
    {!sorted.length ? <p className="meals-notice">No ingredients needed for the plan.</p> : <div className="meal-groups">
      {sorted.map(([group, items]) => <section className="meal-group" key={group}>
        <h2>{shop && mode === 'date' ? niceDate(group) : group || 'No supplier'}</h2>
        <ul className="meal-list">{items.sort((a, b) => Number(stock(a.row)) - Number(stock(b.row)) || collator.compare(name(a.row), name(b.row))).map(({ row, uses, when }) => {
          const usageDate = when ? format(parseISO(when), 'EEE, MMM d') : 'No date'
          const summary = mode === 'date' ? usageDate + ' · ' + (primaryVendor(row) || 'No vendor') : usageDate
          const amounts = quantities(uses)
          return <li {...card(row.id, open)} key={row.id} className={'meal-list-row' + (stock(row) ? ' meal-stocked' : '')}>
            <StockCheck row={row} busy={busy} toggle={() => toggle(row)} />
            <div className={shop ? "meal-list-body shop-row-body" : "meal-list-body"}>
              <button type="button" className="meal-row-open" data-meal-detail-key={row.id} onClick={event => open(row.id, event.currentTarget)}>
                <span className="meal-row-name">{name(row)}</span>
                {amounts && <small className={shop ? 'shop-row-amount' : undefined}>{amounts}</small>}
              </button>
              {shop && <CookLinks openLinkedMeal={openLinkedMeal} uses={uses} index={index} recipes={recipes} summary={summary} />}
            </div>
          </li>
        })}</ul>
      </section>)}
    </div>}
  </>
}
function StockCheck({ row, busy, toggle }: { row: MealRow; busy: boolean; toggle: () => void }) {
  return <label className="meal-stock-check"><input type="checkbox" aria-label={name(row) + ' in stock'} disabled={busy} checked={stock(row)} onChange={toggle} /></label>
}
function IngredientDetail({ record, data, city, busy, openLinkedMeal, toggle }: { openLinkedMeal: OpenMealLink; record: MealRow; data: Workflow; city: ShopCity; busy: boolean; toggle: () => void }) {
  const item = ingredients(data).find(item => item.row.id === record.id)
  const suppliers = shopVendors(strings(record.fields.Supplier), city)
  const index = cookIndex(data)
  const recipes = new Map(data.recipes.map(row => [row.id, row]))
  return <div className="meal-ingredient-detail">
    <div className="meal-detail-stock"><StockCheck row={record} busy={busy} toggle={toggle} /><span aria-hidden="true">In stock</span></div>
    {(!!suppliers.length || item?.when) && <dl>
      {!!suppliers.length && <div><dt>Supplier</dt><dd>{suppliers.join(', ')}</dd></div>}
      {item?.when && <div><dt>Next needed</dt><dd>{niceDate(item.when)}</dd></div>}
    </dl>}
    {!!item?.uses.length && <section>
      <h3>{quantities(item.uses) || 'Needed for'}</h3>
      <CookLinks openLinkedMeal={openLinkedMeal} uses={item.uses} index={index} recipes={recipes} />
      <ul className="meal-list">{item.uses.map(use => {
        const prep = [str(use.fields.Preparation), str(use.fields.Notes)].filter(Boolean).join(' · ')
        return prep && <li key={use.id}>{item.uses.length > 1 && <strong>{quantities([use])} </strong>}<small>{prep}</small></li>
      })}</ul>
    </section>}
  </div>
}
