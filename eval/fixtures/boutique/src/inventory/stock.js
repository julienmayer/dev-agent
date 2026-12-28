export function availableUnits(stock, sku) {
  return stock[sku] ?? 0;
}

/** Réserve des unités et rend le nouveau stock. */
export function reserveItems(stock, sku, quantity) {
  const available = availableUnits(stock, sku);
  if (quantity > available) throw new RangeError(`stock insuffisant pour ${sku}`);
  return { ...stock, [sku]: available - quantity };
}
