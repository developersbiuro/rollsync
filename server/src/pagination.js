'use strict';

/* Phase C (item 10): shared server-side pagination + sorting.
   Backward compatibility is the rule: when the caller sends NO
   pagination/sort parameters, endpoints keep their historic shape
   and order (the full list). Pagination only kicks in when page,
   pageSize, limit or offset is present; sorting only when sort is
   present and names an allow-listed field. Unknown sort fields are
   ignored (never an error, never arbitrary property access). */

const intOr = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/* Parse { page, pageSize, limit, offset, sort, order } from a query
   object. Returns null when no pagination parameter was supplied
   (caller returns the full list, as before). pageSize is capped at
   maxPageSize (default 500) so one request can never pull an
   unbounded page. */
function parsePagination(query = {}, { defaultPageSize = 50, maxPageSize = 500 } = {}) {
  const has = ['page', 'pageSize', 'limit', 'offset'].some((k) => query[k] !== undefined && query[k] !== '');
  if (!has) return null;
  const pageSize = Math.min(maxPageSize, intOr(query.pageSize ?? query.limit, defaultPageSize));
  let page = intOr(query.page, 1);
  let offset;
  if (query.offset !== undefined && query.offset !== '' && query.page === undefined) {
    offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    page = Math.floor(offset / pageSize) + 1;
  } else {
    offset = (page - 1) * pageSize;
  }
  return { page, pageSize, limit: pageSize, offset };
}

/* Slice a full (already filtered + sorted) list into one page and
   build the metadata block every paginated endpoint returns. */
function paginate(list, pg) {
  const total = list.length;
  if (!pg) return { items: list, total, page: 1, pageSize: total, totalPages: 1 };
  const totalPages = Math.max(1, Math.ceil(total / pg.pageSize));
  const page = Math.min(pg.page, totalPages);
  const offset = (page - 1) * pg.pageSize;
  return {
    items: list.slice(offset, offset + pg.pageSize),
    total,
    page,
    pageSize: pg.pageSize,
    totalPages,
  };
}

/* Sort a copy of `list` by an allow-listed field. `fields` maps the
   public sort name to a value extractor (or a plain property name).
   order is 'asc' (default) or 'desc'. Ties keep the incoming order
   (stable sort), so the historic default order survives as the
   tie-breaker. Returns the list untouched when sort is absent or
   not allow-listed. */
function applySort(list, query = {}, fields = {}) {
  const key = String(query.sort || '').trim();
  if (!key || !Object.prototype.hasOwnProperty.call(fields, key)) return list;
  const get = typeof fields[key] === 'function' ? fields[key] : (x) => x[fields[key]];
  const dir = String(query.order || 'asc').toLowerCase() === 'desc' ? -1 : 1;
  return list.slice().sort((a, b) => {
    const va = get(a); const vb = get(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1; // missing values last, either direction
    if (vb == null) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), undefined, { numeric: true }) * dir;
  });
}

module.exports = { parsePagination, paginate, applySort };
