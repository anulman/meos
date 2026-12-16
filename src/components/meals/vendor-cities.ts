// SPDX-License-Identifier: Apache-2.0
export const shopCities = ['Montréal', 'Toronto'] as const
export type ShopCity = (typeof shopCities)[number]

// Supplier values on inventory rows are choice names, not IDs.
const vendorCities = new Map<string, ShopCity>([
  ["Carlos' House of Spice", 'Toronto'], // selqkxhiSblhbmxkz
  ['Fiesta', 'Toronto'],
])

export function shopVendors(suppliers: string[], city: ShopCity) {
  return suppliers.filter(supplier => (vendorCities.get(supplier) ?? shopCities[0]) === city)
}
