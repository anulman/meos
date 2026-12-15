// SPDX-License-Identifier: Apache-2.0
import { mealsTransport } from './backend/session'

export type MealField = { id: string; name: string; type: string }
export type MealView = { id: string; name: string }
export type MealTable = { id: string; name: string; views: MealView[]; fields: MealField[] }
export type MealRow = { id: string; revision: number; fields: Record<string, unknown> }
export type MealRecord = { table: MealTable; row: MealRow }

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const named = (value: unknown): value is MealView =>
  object(value) && typeof value.id === 'string' && typeof value.name === 'string'
const field = (value: unknown): value is MealField =>
  named(value) && 'type' in value && typeof value.type === 'string'
const table = (value: unknown): value is MealTable =>
  named(value) && 'views' in value && Array.isArray(value.views) && value.views.every(named)
  && 'fields' in value && Array.isArray(value.fields) && value.fields.every(field)
const row = (value: unknown): value is MealRow =>
  object(value) && typeof value.id === 'string' && Number.isSafeInteger(value.revision) && object(value.fields)

export function loadMealCatalog(signal: AbortSignal) {
  return mealsTransport.request('/catalog', value => {
    if (!object(value) || !Array.isArray(value.tables) || !value.tables.every(table)) throw Error('Invalid meal catalog')
    return value.tables
  }, { signal })
}

export async function loadMealRows(tableId: string, viewId: string, signal: AbortSignal) {
  const rows: MealRow[] = []
  const seen = new Set<string>()
  let total: number | undefined
  do {
    const query = new URLSearchParams({ table: tableId, offset: String(rows.length), limit: '100' })
    if (viewId) query.set('view', viewId)
    const page = await mealsTransport.request('/rows?' + query, value => {
      if (!object(value) || !Array.isArray(value.rows) || !value.rows.every(row) ||
          typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 0) {
        throw Error('Invalid meal rows')
      }
      return { rows: value.rows, total: value.total }
    }, { signal })
    if ((total !== undefined && total !== page.total) || rows.length + page.rows.length > page.total ||
        (!page.rows.length && rows.length < page.total)) throw Error('The meal view changed while loading. Try again.')
    total = page.total
    for (const record of page.rows) {
      if (seen.has(record.id)) throw Error('The meal view changed while loading. Try again.')
      seen.add(record.id)
      rows.push(record)
    }
  } while (rows.length < total)
  return rows
}

export const recordName = ({ row, table }: MealRecord) =>
  String(row.fields.Name ?? row.fields[table.fields[0]?.name] ?? 'Untitled record')
export const mealValue = (row: MealRow, field: MealField) => Object.hasOwn(row.fields, field.name) ? row.fields[field.name] : undefined
const isoDate = /^\d{4}-\d{2}-\d{2}$/
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/
const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 15 })
const compareText = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function mealText(value: unknown, field: MealField, index: ReadonlyMap<string, MealRecord>): string {
  if (value == null || value === '') return ''
  if (Array.isArray(value)) return value.map(item => mealText(item, field, index)).filter(Boolean).join(', ')
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number') return number.format(value)
  if (typeof value !== 'string') return JSON.stringify(value)
  const record = index.get(value)
  if (record && (field.type === 'multipleRecordLinks' || field.type === 'multipleLookupValues' || field.type === 'rollup')) return recordName(record)
  if (field.type === 'multipleRecordLinks') return 'Unavailable record'
  if (isoDate.test(value) && Number.isFinite(Date.parse(value))) return dateOnly.format(new Date(value))
  if (isoTime.test(value) && Number.isFinite(Date.parse(value))) return dateTime.format(new Date(value))
  return value
}

export function compareMeals(left: unknown, right: unknown, field: MealField, index: ReadonlyMap<string, MealRecord>) {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'boolean' && typeof right === 'boolean') return Number(left) - Number(right)
  if (typeof left === 'string' && typeof right === 'string' &&
      [left, right].every(value => isoDate.test(value) || isoTime.test(value))) {
    const difference = Date.parse(left) - Date.parse(right)
    if (Number.isFinite(difference)) return difference
  }
  return compareText.compare(mealText(left, field, index), mealText(right, field, index))
}

const workflowKeys = ['menu', 'recipes', 'uses', 'inventory'] as const
export type MealsWorkflow = Record<(typeof workflowKeys)[number], MealRow[]> & {
  tables: Record<(typeof workflowKeys)[number], string>
  leftoverSources?: MealRow[]
}
export function loadMealsWorkflow(signal: AbortSignal) {
  return mealsTransport.request('/workflow', value => {
    if (!object(value) || !object(value.tables)) throw Error('Invalid meals workflow')
    const tables = value.tables
    const leftoverSources = value.leftoverSources
    if (leftoverSources !== undefined && (!Array.isArray(leftoverSources) || !leftoverSources.every(row))) throw Error('Invalid leftover sources')
    function records(key: typeof workflowKeys[number]) {
      const entries = value && object(value) ? value[key] : undefined
      if (!Array.isArray(entries) || !entries.every(row)) throw Error('Invalid workflow rows')
      return entries
    }
    function tableId(key: typeof workflowKeys[number]) {
      const id = tables[key]
      if (typeof id !== 'string' || !id) throw Error('Invalid workflow table ID')
      return id
    }
    return {
      menu: records('menu'), recipes: records('recipes'), uses: records('uses'), inventory: records('inventory'), leftoverSources,
      tables: { menu: tableId('menu'), recipes: tableId('recipes'), uses: tableId('uses'), inventory: tableId('inventory') },
    }
  }, { signal })
}

type MealChange = { table: string; fields: MealRow['fields']; idempotencyKey: string } &
  ({ op: 'create'; id: string } | { op: 'update'; id: string; revision: number })
export function saveMealChange(body: MealChange) {
  return mealsTransport.request('/mutate', value => {
    if (!row(value)) throw Error('Invalid mutation receipt')
    return value
  }, { method: 'POST', body })
}
