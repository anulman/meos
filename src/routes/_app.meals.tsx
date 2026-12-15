// SPDX-License-Identifier: Apache-2.0
import { createFileRoute } from '@tanstack/react-router'
import { Meals } from '../components/meals/Meals'

export type MealViewName = 'plan' | 'inventory' | 'shop'
export const Route = createFileRoute('/_app/meals')({
  validateSearch: (search: Record<string, unknown>): { view?: MealViewName; meal?: string } => ({
    view: search.view === 'inventory' || search.view === 'shop' || search.view === 'plan' ? search.view : undefined,
    meal: typeof search.meal === 'string' && search.meal ? search.meal : undefined,
  }),
  head: () => ({ meta: [{ title: 'Meals — MeOS' }] }),
  component: MealsPage,
})
function MealsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return <Meals view={search.view ?? 'plan'} meal={search.meal} setMeal={meal => void navigate({
    search: current => ({ ...current, meal }), replace: meal === undefined, resetScroll: false,
  })} />
}
