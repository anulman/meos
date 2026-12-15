// SPDX-License-Identifier: Apache-2.0
import type { MealRow } from '../../lib/meals'

const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 })
const plural = new Intl.PluralRules('en', { maximumSignificantDigits: 4 })
const forms = new Map<string, [string, string]>()
for (const word of 'gram kilogram milligram millilitre milliliter litre liter ounce pound slice piece cup tablespoon teaspoon clove strip sprig rib filet fillet can jar bottle bag packet head stalk stick bulb serving portion handful sheet block carrot container package'.split(' ')) {
  forms.set(word, [word, word + 's'])
}
forms.set('leaf', ['leaf', 'leaves'])
forms.set('bunch', ['bunch', 'bunches'])
forms.set('pinch', ['pinch', 'pinches'])
forms.set('loaf', ['loaf', 'loaves'])
for (const pair of [...forms.values()]) forms.set(pair[1], pair)

export function quantities(uses: MealRow[]) {
  const totals = new Map<string, { low: number; high: number }>()
  const other: string[] = []
  for (const { fields } of uses) {
    const unit = typeof fields.Unit === 'string' ? fields.Unit.trim() : ''
    const key = forms.get(unit.toLowerCase())?.[0] ?? unit
    const factor = fields['Scale Factor']
    const scale = typeof factor === 'number' ? factor : 1
    const min = fields.Quantity
    const max = fields['Max Range']
    if (typeof min !== 'number' || min <= 0 || scale <= 0) {
      if (unit) other.push(unit)
      continue
    }
    const total = totals.get(key) ?? { low: 0, high: 0 }
    total.low += min * scale
    total.high += (typeof max === 'number' && max > min ? max : min) * scale
    totals.set(key, total)
  }
  return [...totals].map(([unit, { low, high }]) => {
    const amount = low === high ? number.format(low) : number.format(low) + '–' + number.format(high)
    const label = forms.get(unit)?.[low === high && plural.select(low) === 'one' ? 0 : 1] ?? unit
    return [amount, label].filter(Boolean).join(' ')
  }).concat(other).join(' + ')
}
