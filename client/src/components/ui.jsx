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
      <DialogHost />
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


/* ---------------- In-app dialogs (owner 2026-12-20) ----------------
   Browser prompt/confirm/alert render blank/unlabelled in the
   Android WebView (reopen-reason screenshot), so every dialog is a
   styled English in-app modal. askConfirm -> boolean,
   askPrompt -> string|null, askAlert -> void. Queued one at a time. */
function openDialog(detail) {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('rollsync-dialog', { detail: { ...detail, resolve } }));
  });
}
export function askConfirm(message, opts = {}) { return openDialog({ kind: 'confirm', message, ...opts }); }
export function askPrompt(message, defaultValue = '', opts = {}) { return openDialog({ kind: 'prompt', message, defaultValue: defaultValue ?? '', ...opts }); }
export function askAlert(message, opts = {}) { return openDialog({ kind: 'alert', message, ...opts }); }

function parseDialog(d) {
  const parts = String(d.message || '').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
  let title = d.title || parts.shift() || 'RollSync';
  let label = d.label || '';
  const body = [];
  for (const part of parts) {
    const lines = part.split('\n').map((x) => x.trim()).filter(Boolean);
    for (const line of lines) {
      if (!label && d.kind === 'prompt' && /^(reason|date|start time|end time|room|type the exact name|teaching weeks|why\b.*|note)\b.*:?$/i.test(line) && line.length < 110) label = line.replace(/:$/, '');
      else body.push(line);
    }
  }
  if (d.kind === 'prompt' && !label) label = /reason/i.test(title) ? 'Reason' : 'Your answer';
  const required = d.required != null ? d.required : /required/i.test(`${title} ${label} ${body.join(' ')}`);
  return { title, body, label, required };
}

function DialogHost() {
  const [queue, setQueue] = useState([]);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const ref = useRef(null);
  const current = queue[0] || null;
  useEffect(() => {
    const onDialog = (e) => setQueue((q) => [...q, e.detail]);
    window.addEventListener('rollsync-dialog', onDialog);
    return () => window.removeEventListener('rollsync-dialog', onDialog);
  }, []);
  useEffect(() => {
    if (current) { setValue(current.defaultValue || ''); setError(''); }
  }, [current]);
  const finish = useCallback((result) => {
    setQueue((q) => { const [head, ...rest] = q; if (head) head.resolve(result); return rest; });
  }, []);
  const cancel = useCallback(() => {
    if (!current) return;
    finish(current.kind === 'confirm' ? false : current.kind === 'prompt' ? null : undefined);
  }, [current, finish]);
  useFocusTrap(ref, !!current, cancel);
  if (!current) return null;
  const { title, body, label, required } = parseDialog(current);
  const danger = current.danger || /\b(delete|deactivate|revoke|remove all|reset all|cancel this lecture|withdraw|archive|end dynamic)/i.test(title);
  const confirmLabel = current.confirmLabel || (current.kind === 'alert' ? 'OK' : current.kind === 'prompt' ? 'Continue' : danger ? 'Yes, Continue' : 'Confirm');
  const isReason = /reason|why/i.test(label);
  const inputType = /date/i.test(label) ? 'date' : /time/i.test(label) ? 'time' : /weeks/i.test(label) ? 'number' : 'text';
  const submit = () => {
    if (current.kind === 'prompt') {
      if (required && !value.trim()) { setError(`${label.replace(/\s*\(.*\)\s*$/, '')} is required.`); return; }
      finish(value);
    } else finish(current.kind === 'confirm' ? true : undefined);
  };
  return (
    <div className="help-overlay" role="dialog" aria-modal="true" aria-label={title} onClick={cancel} style={{ zIndex: 1300 }}>
      <div ref={ref} className="help-modal w-[min(440px,calc(100vw-24px))]" onClick={(e) => e.stopPropagation()}>
        <div className="help-head">
          <h3 className="m-0 text-lg font-bold text-[#0D233B]">{title}</h3>
          <button type="button" className="btn small ghost min-h-[44px] min-w-[44px]" onClick={cancel} aria-label="Close">✕</button>
        </div>
        {body.map((line, i) => <p key={i} className="my-2 text-[15px] leading-relaxed text-slate-600">{line}</p>)}
        {current.kind === 'prompt' && (
          <div className="mt-3">
            <label htmlFor="rs-dialog-input" className="mb-1 block text-sm font-semibold text-[#0D233B]">
              {label}{required && !/required/i.test(label) ? ' (required)' : ''}
            </label>
            {isReason ? (
              <textarea id="rs-dialog-input" autoFocus rows={3} value={value} placeholder={current.placeholder || 'Write the reason here'}
                onChange={(e) => { setValue(e.target.value); setError(''); }}
                className="w-full rounded-lg border border-slate-300 px-3 py-2.5 text-base outline-none focus:border-[#19A7CE]" />
            ) : (
              <input id="rs-dialog-input" autoFocus type={inputType} value={value} placeholder={current.placeholder || ''}
                onChange={(e) => { setValue(e.target.value); setError(''); }}
                onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
                className="min-h-[44px] w-full rounded-lg border border-slate-300 px-3 py-2.5 text-base outline-none focus:border-[#19A7CE]" />
            )}
            {error && <p role="alert" className="mt-1.5 text-sm font-medium text-red-700">{error}</p>}
          </div>
        )}
        <div className="mt-5 flex gap-2.5">
          {current.kind !== 'alert' && (
            <button type="button" onClick={cancel} className="min-h-[44px] flex-1 rounded-lg border border-slate-300 bg-white px-4 font-semibold text-slate-700">Cancel</button>
          )}
          <button type="button" autoFocus={current.kind !== 'prompt'} onClick={submit}
            className={`min-h-[44px] flex-1 rounded-lg px-4 font-semibold text-white ${danger ? 'bg-red-700' : 'bg-[#0A6E8C]'}`}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
