import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

/* Phase C (items 11-12): shared UX primitives, styled with Tailwind
   utilities on the settled palette (tailwind.css theme tokens).
   - useFocusTrap: modal focus trapping (Tab cycles inside, Escape
     closes, focus returns to the opener).
   - Modal: the shared dialog shell built on the trap.
   - ToastProvider / useToast / toast(): stacking toasts (max 4,
     newest on top, auto-dismiss, aria-live). Legacy code can fire
     one with window.dispatchEvent(new CustomEvent('rollsync-toast',
     { detail: { message, type } })) without importing React bits.
   - PaginationControls: Prev/Next + page-size + sort controls used
     by the server-paginated lists (students, records, audit,
     lectures). */

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useFocusTrap(ref, active, onClose) {
  useEffect(() => {
    if (!active) return undefined;
    const node = ref.current;
    if (!node) return undefined;
    const opener = document.activeElement;
    const focusables = () => [...node.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    const first = focusables()[0];
    if (first) first.focus();
    else { node.setAttribute('tabindex', '-1'); node.focus(); }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (onClose) onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) { e.preventDefault(); return; }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (e.shiftKey && document.activeElement === firstEl) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
      else if (!node.contains(document.activeElement)) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (opener && typeof opener.focus === 'function') opener.focus();
    };
  }, [ref, active, onClose]);
}

export function Modal({ title, onClose, children, wide = false }) {
  const ref = useRef(null);
  const close = useCallback(() => { if (onClose) onClose(); }, [onClose]);
  useFocusTrap(ref, true, close);
  return (
    <div className="help-overlay" role="dialog" aria-modal="true" aria-label={title} onClick={close}>
      <div ref={ref} className={`help-modal ${wide ? 'max-w-[860px]' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="help-head">
          <h3 className="m-0">{title}</h3>
          <button type="button" className="btn small ghost" onClick={close} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ---------------- Toasts (stacking) ---------------- */

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

const TOAST_STYLES = {
  success: 'border-brand-600 text-ink',
  error: 'border-bad text-ink',
  info: 'border-info text-ink',
};

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const push = useCallback((message, type = 'info') => {
    if (!message) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((list) => [{ id, message: String(message), type }, ...list].slice(0, 4));
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), type === 'error' ? 8000 : 5000);
  }, []);
  useEffect(() => {
    const onToast = (e) => {
      const d = (e && e.detail) || {};
      push(d.message, d.type || 'info');
    };
    window.addEventListener('rollsync-toast', onToast);
    return () => window.removeEventListener('rollsync-toast', onToast);
  }, [push]);
  const dismiss = (id) => setToasts((list) => list.filter((t) => t.id !== id));
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="fixed bottom-4 right-4 z-[1200] flex w-[min(92vw,360px)] flex-col gap-2 no-print" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} role={t.type === 'error' ? 'alert' : 'status'}
            className={`flex items-start justify-between gap-3 rounded-xl border-l-4 bg-white px-4 py-3 text-sm shadow-lg ${TOAST_STYLES[t.type] || TOAST_STYLES.info}`}>
            <span>{t.message}</span>
            <button type="button" aria-label="Dismiss" onClick={() => dismiss(t.id)}
              className="shrink-0 text-ink-soft hover:text-ink">✕</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function toast(message, type = 'info') {
  window.dispatchEvent(new CustomEvent('rollsync-toast', { detail: { message, type } }));
}

/* ---------------- Pagination + sorting controls ---------------- */

export function PaginationControls({ page, totalPages, total, pageSize, onPage, onPageSize, sort, order, sortOptions, onSort, label = 'items' }) {
  if (!total && total !== 0) return null;
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 no-print">
      <span className="text-sm text-ink-soft">
        Showing {from}–{to} of {total} {label}
      </span>
      <span className="flex items-center gap-1">
        <button type="button" className="btn small ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>← Prev</button>
        <span className="px-1 text-sm">Page {page} of {totalPages}</span>
        <button type="button" className="btn small ghost" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>Next →</button>
      </span>
      {onPageSize && (
        <label className="flex items-center gap-1 text-sm text-ink-soft">
          Per page
          <select value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))} aria-label="Items per page">
            {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      )}
      {sortOptions && onSort && (
        <label className="flex items-center gap-1 text-sm text-ink-soft">
          Sort
          <select value={`${sort || ''}|${order || 'asc'}`} aria-label="Sort order"
            onChange={(e) => { const [s, o] = e.target.value.split('|'); onSort(s, o); }}>
            {sortOptions.map((o) => (
              <option key={`${o.value}|${o.order || 'asc'}`} value={`${o.value}|${o.order || 'asc'}`}>{o.label}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
