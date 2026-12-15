// SPDX-License-Identifier: Apache-2.0
import { createFileRoute } from '@tanstack/react-router'
import { MealTables } from '../components/meals/MealTables'

export const Route = createFileRoute('/_app/meals_/sql')({
  head: () => ({ meta: [{ title: 'Meal tables — MeOS' }] }),
  component: MealTables,
})
