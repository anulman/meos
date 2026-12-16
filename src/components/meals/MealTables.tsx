// SPDX-License-Identifier: Apache-2.0
import { AppSettings } from '../AppTopNav'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { flexRender, getCoreRowModel, getFilteredRowModel, getSortedRowModel, useReactTable, type ColumnDef, type SortingState } from '@tanstack/react-table'
import { compareMeals, loadMealCatalog, loadMealRows, mealText, mealValue, recordName, type MealField, type MealRecord, type MealRow, type MealTable } from '../../lib/meals'
import { Link } from '@tanstack/react-router'
import { getConfig } from '../../lib/config'
import './meals.css'
import { useDialogBackdrop } from './dialog-backdrop'

type RecordIndex = ReadonlyMap<string, MealRecord>
const emptyTables: MealTable[] = []
const emptyRows: MealRow[] = []
const rowsOptions = (table: string, view = '') => ({
  queryKey: ['meals', 'rows', table, view],
  queryFn: ({ signal }: { signal: AbortSignal }) => loadMealRows(table, view, signal),
  staleTime: 60_000,
  retry: false,
})
const nameField = (table: MealTable) => table.fields.find(field => field.name === 'Name') ?? table.fields[0]
const mobileFields: Record<string, string[]> = {
  Menu: ['Date', 'Status', 'Component Recipes', 'Servings Required'],
  Recipes: ['Yield (servings)', 'Ingredient Uses', 'Next Cooked'],
  'Ingredient Uses': ['What\'s Needed', 'Quantity', 'Unit', 'Preparation', 'Ingredient', 'Next Used'],
  Inventory: ['Amounts Required', 'In Inventory?', 'Supplier', 'Next Used', 'Used In', 'Recipes'],
}
const descriptions: Record<string, string> = {
  Menu: 'See what’s on the plan and open the recipes for each meal.',
  Recipes: 'Browse recipes, serving yields, ingredients and cooking history.',
  'Ingredient Uses': 'See quantities, preparation notes and where ingredients are used.',
  Inventory: 'See what’s on hand and what to pick up for the plan.',
}

export function MealTables() {
  return <section className="meals" aria-labelledby="meals-title">
    <header className="meal-heading">
      <div><p className="eyebrow">Read only</p><h1 id="meals-title">Meal tables</h1></div>
      <AppSettings />
    </header>
    <div className="meal-controls-inline"><Link to="/meals">Back to Meals</Link><Link to="/settings">Back to Settings</Link></div>
    {getConfig().demo ? <p className="meals-notice">Connect your MeOS space to browse records.</p> : <MealCatalog />}
  </section>
}

function MealCatalog() {
  const catalog = useQuery({ queryKey: ['meals', 'catalog'], queryFn: ({ signal }) => loadMealCatalog(signal), staleTime: 60_000, retry: false })
  const tables = catalog.data ?? emptyTables
  const [selection, setSelection] = useState({ table: '', view: '' })
  const table = tables.find(table => table.id === selection.table) ?? tables.find(table => table.name === 'Menu') ?? tables[0]
  const view = table?.views.find(view => view.id === selection.view)
  const combine = useCallback((sources: UseQueryResult<MealRow[]>[]) => {
    const index = new Map<string, MealRecord>()
    tables.forEach((table, i) => sources[i]?.data?.forEach(row => index.set(row.id, { table, row })))
    return { sources, index }
  }, [tables])
  const { sources, index } = useQueries({ queries: tables.map(table => rowsOptions(table.id)), combine })
  const selected = useQuery({ ...rowsOptions(table?.id ?? '', view?.id), enabled: !!table && !!view })
  const active = view ? selected : sources[tables.findIndex(source => source.id === table?.id)]
  const linkedSource = sources.find(source => source.isError)
  const [detail, setDetail] = useState<MealRecord[]>([])
  const inventory = tables.find(table => table.name === 'Inventory')
  const shopping = inventory?.views.find(view => /^Shopping List by Supplier$/i.test(view.name))
    ?? inventory?.views.find(view => /shopping/i.test(view.name))
  const change = (table: MealTable, view = '') => { setSelection({ table: table.id, view }); setDetail([]) }
  if (catalog.isPending) return <p className="meals-notice" role="status">Loading meal planner…</p>
  if (catalog.isError) return <MealError retry={() => void catalog.refetch()} />
  if (!table) return <p className="meals-notice">No meal tables are available.</p>
  return <>
    <div className="meals-toolbar">
      <div className="meals-tabs" role="group" aria-label="Meal tables">
        {tables.map(item => <button type="button" key={item.id} aria-pressed={item.id === table.id} onClick={() => change(item)}>{item.name}</button>)}
      </div>
      {inventory && shopping && <button type="button" className="meals-shopping" onClick={() => change(inventory, shopping.id)}>Open shopping list</button>}
    </div>
    <div className="meals-section">
      <div><h2>{table.name}</h2>{descriptions[table.name] && <p>{descriptions[table.name]}</p>}</div>
      <label>View <select value={view?.id ?? ''} onChange={event => change(table, event.target.value)}>
        <option value="">All records</option>
        {table.views.map(view => <option key={view.id} value={view.id}>{view.name}</option>)}
      </select></label>
    </div>
    {active?.isPending || !active ? <p className="meals-notice" role="status">Loading all records in this view…</p>
      : active.isError ? <MealError retry={() => void active.refetch()} />
      : sources.some(source => source.isPending) ? <p className="meals-notice" role="status">Resolving linked records…</p>
      : <>
        {linkedSource && <p className="meals-notice" role="status">Some linked records are unavailable. <button className="meals-action" onClick={() => {for (const source of sources) if (source.isError) void source.refetch()}}>Retry links</button></p>}
        <MealRecords key={table.id + ':' + (view?.id ?? '')} table={table} rows={active.data ?? emptyRows} index={index} open={record => setDetail([record])} />
      </>}
    {detail.length > 0 && <MealDetail records={detail} index={index} close={() => setDetail([])}
      back={() => setDetail(records => records.slice(0, -1))} open={record => setDetail(records => [...records, record])} />}
  </>
}

function MealError({ retry }: { retry: () => void }) {
  return <div className="meals-notice" role="alert"><p>Couldn’t load this part of the meal planner. Check your connection and try again.</p><button className="meals-action" onClick={retry}>Retry</button></div>
}

type OpenRecord = (record: MealRecord) => void
function Value({ row, field, index, open }: { row: MealRow; field: MealField; index: RecordIndex; open: OpenRecord }) {
  const value = mealValue(row, field)
  if (field.type === 'multipleRecordLinks' && Array.isArray(value) && value.length) {
    return <span className="meals-links">{value.map((id, i) => {
      const related = typeof id === 'string' ? index.get(id) : undefined
      return related ? <button type="button" className="meals-link" key={i} onClick={() => open(related)}>{recordName(related)}</button> : <span key={i}>Unavailable record</span>
    })}</span>
  }
  const display = mealText(value, field, index)
  if (field.type === 'url' && typeof value === 'string') {
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' || url.protocol === 'http:') return <a href={url.href} target="_blank" rel="noopener noreferrer">Open source</a>
    } catch { /* Display unrecognized URLs as text. */ }
  }
  return display || <span className="meals-missing">—</span>
}

function MealRecords({ table, rows, index, open }: { table: MealTable; rows: MealRow[]; index: RecordIndex; open: OpenRecord }) {
  const [search, setSearch] = useState('')
  const [sorting, setSorting] = useState<SortingState>([])
  const primary = nameField(table)
  const columns = useMemo<ColumnDef<MealRow>[]>(() => [
    ...table.fields.map((field): ColumnDef<MealRow> => ({
      id: field.id,
      accessorFn: row => mealValue(row, field) ?? undefined,
      header: field.name,
      sortUndefined: 'last',
      sortingFn: (left, right) => compareMeals(left.getValue(field.id), right.getValue(field.id), field, index),
      cell: ({ row }) => field.id === primary?.id
        ? <button className="meals-link meals-name" onClick={() => open({ table, row: row.original })}>{recordName({ table, row: row.original })}</button>
        : <Value row={row.original} field={field} index={index} open={open} />,
    })),
  ], [table, primary, index, open])
  const data = useMemo(() => [...rows], [rows, index])
  const grid = useReactTable({
    data, columns, state: { sorting, globalFilter: search }, onSortingChange: setSorting, enableMultiSort: false, sortDescFirst: false,
    getRowId: row => row.id, getCoreRowModel: getCoreRowModel(), getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getColumnCanGlobalFilter: () => true,
    globalFilterFn: (row, column, query: string) => {
      const field = table.fields.find(field => field.id === column)
      if (!field) return false
      const value = mealValue(row.original, field)
      const candidate = mealText(value, field, index) + ' ' + (typeof value === 'number' || field.type === 'date' || field.type === 'dateTime' ? String(value) : '')
      return candidate.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    },
  })
  const matches = grid.getRowModel().rows
  const usefulFields = (mobileFields[table.name] ?? table.fields.map(field => field.name).slice(1, 5))
    .flatMap(name => table.fields.filter(field => field.name === name && field.id !== primary?.id))
  return <>
    <div className="meals-controls">
      <label>Search records <input type="search" placeholder={`Search ${table.name.toLowerCase()}…`} value={search} onChange={event => setSearch(event.target.value)} /></label>
      <label>Sort by <select value={sorting.length ? sorting[0].id + (sorting[0].desc ? ':desc' : ':asc') : ''} onChange={event => {
        const [id, direction] = event.target.value.split(':')
        setSorting(id ? [{ id, desc: direction === 'desc' }] : [])
      }}>
        <option value="">View order</option>
        {table.fields.flatMap(field => [
          <option key={field.id + ':asc'} value={field.id + ':asc'}>{field.name} (ascending)</option>,
          <option key={field.id + ':desc'} value={field.id + ':desc'}>{field.name} (descending)</option>,
        ])}
      </select></label>
    </div>
    <p className="meals-count" role="status">{matches.length}{search.trim() && ` of ${rows.length}`} {matches.length === 1 ? 'record' : 'records'}</p>
    {!matches.length ? <p className="meals-notice">{search.trim() ? 'No records match your search.' : 'This view has no records.'}</p> : <>
      <div className="meals-grid" role="region" aria-label={table.name + ' records'} tabIndex={0}>
        <table aria-label={table.name + ' records'}>
          <thead>{grid.getHeaderGroups().map(group => <tr key={group.id}>{group.headers.map(header => {
            const direction = header.column.getIsSorted()
            return <th key={header.id} scope="col" aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined}>
              <button onClick={header.column.getToggleSortingHandler()}>{flexRender(header.column.columnDef.header, header.getContext())}<span aria-hidden="true">{direction === 'asc' ? ' ↑' : direction === 'desc' ? ' ↓' : ' ↕'}</span></button>
            </th>
          })}</tr>)}</thead>
          <tbody>{matches.map(result => <tr key={result.id}>{result.getVisibleCells().map(cell =>
            <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
          )}</tr>)}</tbody>
        </table>
      </div>
      <ul className="meals-cards" aria-label={table.name + ' records'}>
        {matches.map(({ original: row }) => <li key={row.id}>
          <button className="meals-link meals-name" onClick={() => open({ table, row })}>{recordName({ table, row })}</button>
          <dl>{usefulFields.filter(field => hasValue(row, field)).map(field => <div key={field.id}>
            <dt>{field.name}</dt><dd><Value row={row} field={field} index={index} open={open} /></dd>
          </div>)}</dl>
        </li>)}
      </ul>
    </>}
  </>
}

function hasValue(row: MealRow, field: MealField) {
  const value = mealValue(row, field)
  return value != null && value !== '' && (!Array.isArray(value) || value.length > 0)
}

function MealDetail({ records, index, close, back, open }: { records: MealRecord[]; index: RecordIndex; close: () => void; back: () => void; open: OpenRecord }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backdrop = useDialogBackdrop(() => dialog.current?.close())
  const title = useRef<HTMLHeadingElement>(null)
  const { table, row } = records[records.length - 1]
  const recordKey = table.id + ':' + row.id
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => { title.current?.focus(); if (dialog.current) dialog.current.scrollTop = 0 }, [recordKey])
  const primary = nameField(table)
  const ingredientsField = table.name === 'Recipes' && table.fields.find(field => field.name === 'Ingredient Uses')
  const ids = ingredientsField ? mealValue(row, ingredientsField) : undefined
  const ingredients = Array.isArray(ids) ? ids : []
  return <dialog ref={dialog} {...backdrop} className="meals-detail" aria-labelledby="meal-detail-title" onClose={close}>
    <div className="meals-detail-top">
      {records.length > 1 && <button className="meals-action" onClick={back}>← Back</button>}
      <button className="meals-action meals-close" onClick={() => dialog.current?.close()}>Close</button>
    </div>
    <p className="eyebrow">{table.name}</p>
    <h2 id="meal-detail-title" tabIndex={-1} ref={title}>{recordName({ table, row })}</h2>
    {ingredients.length > 0 && <section aria-labelledby="meal-ingredients-title" className="meals-ingredients">
      <h3 id="meal-ingredients-title">Ingredients</h3>
      <ul>{ingredients.map((id, i) => {
        const use = typeof id === 'string' ? index.get(id) : undefined
        if (!use) return <li key={i}>Unavailable ingredient</li>
        const fields = use.row.fields
        const amount = ['Quantity', 'Max Range'].flatMap(name => typeof fields[name] === 'number' ? [new Intl.NumberFormat().format(fields[name])] : []).join('–')
        const linked = Array.isArray(fields.Ingredient) ? fields.Ingredient.flatMap((key: unknown) => {
          const record = typeof key === 'string' ? index.get(key) : undefined
          return record ? [recordName(record)] : []
        }) : []
        return <li key={i}><button className="meals-link" onClick={() => open(use)}>{linked.join(', ') || recordName(use)}</button>
          <span>{[amount, fields.Unit].filter(value => typeof value === 'string' && value).join(' ')}</span>
          {[fields.Preparation, fields.Notes].some(Boolean) && <small>{[fields.Preparation, fields.Notes].filter(value => typeof value === 'string' && value).join(' · ')}</small>}
        </li>
      })}</ul>
    </section>}
    <dl>{table.fields.filter(field => field.id !== primary?.id && (!ingredientsField || field.id !== ingredientsField.id) && hasValue(row, field)).map(field =>
      <div key={field.id}><dt>{field.name}</dt><dd><Value row={row} field={field} index={index} open={open} /></dd></div>
    )}</dl>
  </dialog>
}
