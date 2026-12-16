import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusTrap } from './ui.jsx';
import { api } from '../api.js';

/* Student photo (owner 2026-12-12): OPTIONAL everywhere. Browse a
   JPG/PNG, AUTO-CROP to the ID card photo box ratio with manual
   drag/zoom adjust (owner: "auto crop ho lekin apni mrzi se zoom
   wagera kr sake adjust" + "jo card me space hai utni bnao").
   Measured in browser 2026-12-12: card 340x216, photo box
   79.89x111.67 → ratio 0.7154 ≈ 5:7. Output 400x560 JPEG.
   small. Used by the register form, the edit form and the
   student's own profile — one shared picker, crop everywhere. */
export function compressPhoto(file) {
  return new Promise((resolve, reject) => {
    if (!['image/jpeg', 'image/png'].includes(file.type)) {
      reject(new Error('Only JPG or PNG photos are supported — please choose a JPG/PNG image.'));
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      reject(new Error('The photo is larger than 8 MB — please choose a smaller photo.'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const W = 400; const H = 560; const ratio = W / H;
      let sw = img.width; let sh = img.height;
      if (sw / sh > ratio) sw = Math.round(sh * ratio); else sh = Math.round(sw / ratio);
      const sx = Math.round((img.width - sw) / 2);
      const sy = Math.round((img.height - sh) / 2);
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      resolve({
        fileName: file.name.replace(/\.[^.]+$/, '') + '.jpg',
        dataBase64: dataUrl.split(',')[1],
        preview: dataUrl,
      });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('The photo could not be read — please try another JPG/PNG.')); };
    img.src = url;
  });
}

/* ID-card-ratio cropper modal (5:7 = measured photo box 79.89x111.67
   on the 340px card): photo auto-fits (cover, centred) on open, then
   drag / zoom slider / pinch adjust. Output always 400x560 JPEG. */
const CROP_W = 240; const CROP_H = 336; // 5:7 frame
function PhotoCropper({ file, onDone, onCancel }) {
  const [src, setSrc] = useState('');
  const [nat, setNat] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [off, setOff] = useState({ x: 0, y: 0 });
  const drag = useRef(null);
  const modalRef = useRef(null);
  const cancel = useCallback(() => onCancel(), [onCancel]);
  useFocusTrap(modalRef, true, cancel);
  const pointers = useRef(new Map());
  const pinch = useRef(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { setNat({ w: img.width, h: img.height }); setSrc(url); };
    img.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const base = nat ? Math.max(CROP_W / nat.w, CROP_H / nat.h) : 1;
  const scale = base * zoom;
  const dispW = nat ? nat.w * scale : CROP_W;
  const dispH = nat ? nat.h * scale : CROP_H;
  const clamp = (o, z = zoom) => {
    if (!nat) return o;
    const sc = base * z;
    const mx = Math.max(0, (nat.w * sc - CROP_W) / 2);
    const my = Math.max(0, (nat.h * sc - CROP_H) / 2);
    return { x: Math.max(-mx, Math.min(mx, o.x)), y: Math.max(-my, Math.min(my, o.y)) };
  };
  function onPointerDown(e) {
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom };
      drag.current = null;
    } else {
      drag.current = { sx: e.clientX, sy: e.clientY, ox: off.x, oy: off.y };
    }
  }
  function onPointerMove(e) {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const z = Math.max(1, Math.min(3, pinch.current.zoom * (d / pinch.current.d)));
      setZoom(z); setOff((o) => clamp(o, z));
      return;
    }
    if (!drag.current) return;
    setOff(clamp({ x: drag.current.ox + (e.clientX - drag.current.sx), y: drag.current.oy + (e.clientY - drag.current.sy) }));
  }
  function onPointerUp(e) {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    drag.current = null;
  }
  function apply() {
    const img = new Image();
    img.onload = () => {
      // Visible card-ratio rect in source pixels.
      const sw = CROP_W / scale; const sh = CROP_H / scale;
      const cx = nat.w / 2 - off.x / scale;
      const cy = nat.h / 2 - off.y / scale;
      const sx = Math.max(0, Math.min(nat.w - sw, cx - sw / 2));
      const sy = Math.max(0, Math.min(nat.h - sh, cy - sh / 2));
      const canvas = document.createElement('canvas');
      canvas.width = 400; canvas.height = 560;
      canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, 400, 560);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      onDone({
        fileName: file.name.replace(/\.[^.]+$/, '') + '.jpg',
        dataBase64: dataUrl.split(',')[1],
        preview: dataUrl,
      });
    };
    img.src = src;
  }
  return (
    <div className="fixed inset-0 z-[1100] flex items-center justify-center bg-[rgba(10,20,40,0.6)] p-4" role="dialog" aria-modal="true" aria-label="Crop Photo (ID Card Size)">
      <div ref={modalRef} className="card w-full max-w-[360px] text-center">
        <h3 style={{ marginTop: 0 }}>Crop Photo (ID Card Size)</h3>
        <p className="muted" style={{ margin: '0 0 10px' }}>The photo has been auto-cropped to ID card size — drag or zoom to adjust it as you like.</p>
        <div
          data-testid="photo-crop-frame"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          style={{
            width: CROP_W, height: CROP_H, margin: '0 auto', borderRadius: 12, overflow: 'hidden',
            position: 'relative', background: '#0b2239', cursor: 'grab', touchAction: 'none',
            border: '2px solid var(--teal, #17a398)',
          }}
        >
          {src && nat && (
            <img src={src} alt="Crop preview" draggable={false} style={{
              position: 'absolute', width: dispW, height: dispH, maxWidth: 'none',
              left: (CROP_W - dispW) / 2 + off.x, top: (CROP_H - dispH) / 2 + off.y,
              userSelect: 'none', pointerEvents: 'none',
            }} />
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '14px 4px 0' }}>
          <span className="muted" style={{ fontSize: 12 }}>Zoom</span>
          <input type="range" min="1" max="3" step="0.01" value={zoom} style={{ flex: 1 }}
            onChange={(e) => { const z = Number(e.target.value); setZoom(z); setOff((o) => clamp(o, z)); }} />
        </div>
        <div className="row" style={{ marginTop: 14, justifyContent: 'center' }}>
          <button type="button" className="btn amber" onClick={apply} disabled={!nat}>Crop and Apply</button>
          <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/* Browse + crop + preview picker. value = { fileName, dataBase64,
   preview } or null. Optional: leaving it empty is always fine. */
export function PhotoPicker({ value, onChange, label = 'Student Photo (optional)' }) {
  const inputRef = useRef(null);
  const [err, setErr] = useState('');
  const [cropFile, setCropFile] = useState(null);
  function pick(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    setErr('');
    if (!['image/jpeg', 'image/png'].includes(file.type)) { setErr('Only JPG or PNG photos are supported — please choose a JPG/PNG image.'); return; }
    if (file.size > 8 * 1024 * 1024) { setErr('The photo is larger than 8 MB — please choose a smaller photo.'); return; }
    setCropFile(file);
  }
  return (
    <div>
      <label>{label}</label>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{
          width: 64, height: 90, borderRadius: 10, overflow: 'hidden', flex: '0 0 auto',
          background: '#dbeafe', border: '1px solid var(--line, #dde3ec)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: '#1e40af', fontSize: 11, textAlign: 'center', padding: 4,
        }}>
          {value && value.preview
            ? <img src={value.preview} alt="Student photo preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            : 'No photo'}
        </div>
        <div>
          <input ref={inputRef} type="file" accept="image/jpeg,image/png" style={{ display: 'none' }} onChange={pick} />
          <button type="button" className="btn small" onClick={() => inputRef.current && inputRef.current.click()}>
            {value ? 'Change Photo (Browse)' : 'Browse Photo'}
          </button>
          {value && (
            <button type="button" className="btn small ghost" style={{ marginLeft: 6 }} onClick={() => onChange(null)}>Remove</button>
          )}
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            JPG/PNG — browse for a photo; it will be auto-cropped to ID card size and you can adjust it with zoom/drag. Optional — if there is no photo now, the student can upload one later from their own portal.
          </div>
          {err && <div className="error" style={{ marginTop: 4 }}>{err}</div>}
        </div>
      </div>
      {cropFile && (
        <PhotoCropper file={cropFile}
          onCancel={() => setCropFile(null)}
          onDone={(v) => { setCropFile(null); onChange(v); }} />
      )}
    </div>
  );
}

/* Fetch a student's stored photo (authorized route). Returns a
   dataUrl or '' — placeholder/initials show until a photo exists. */
export function useStudentPhoto(student) {
  const [src, setSrc] = useState('');
  const id = student && student.id;
  const has = !!(student && student.hasPhoto);
  const stamp = student && student.photoUpdatedAt;
  useEffect(() => {
    let live = true;
    if (!id || !has) { setSrc(''); return undefined; }
    api.get(`/api/students/${id}/photo`)
      .then((r) => { if (live) setSrc(r.dataUrl || ''); })
      .catch(() => { if (live) setSrc(''); });
    return () => { live = false; };
  }, [id, has, stamp]);
  return src;
}

export function StudentAvatar({ student, size = 40 }) {
  const src = useStudentPhoto(student);
  const initials = String(student.name || '?').split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return (
    <span style={{
      width: size, height: size, borderRadius: '50%', overflow: 'hidden', flex: '0 0 auto',
      background: '#dbeafe', color: '#1e40af', display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: size * 0.36,
      verticalAlign: 'middle', marginRight: 8,
    }}>
      {src ? <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : initials}
    </span>
  );
}
