/** Découpe une liste en pages numérotées à partir de 1. */
export function paginate(items, page, size) {
  const pageCount = Math.ceil(items.length / size);
  if (page < 1 || page > pageCount) return { items: [], page, pageCount };
  const start = (page - 1) * size;
  return { items: items.slice(start, start + size), page, pageCount };
}
