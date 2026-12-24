'use strict';

/* Server-side exports for the Reports Center. Files are generated from
   the SAME runReportQuery computation as the on-screen reports (and
   with the same teacher scoping), so exported row counts always match
   the preview and the screen. Formats: CSV (UTF-8 BOM, RFC escaping,
   spreadsheet formula-injection guard, percentages as numbers),
   XLSX (exceljs) and PDF (pdfkit, official print layout). */

const { runReportQuery, belowThreshold } = require('./stats');

/* --------------------- Urdu / Arabic script (PDF) ------------------ */
/* Phase 6 (GAP-036): pdfkit's built-in Helvetica has NO Arabic-script
   glyphs, so Urdu names printed as corrupt symbols. The fix: embed
   Noto Naskh Arabic (server/src/urduFont.js, a base64 module) and
   register it with pdfkit, and shape Arabic text before drawing —
   pdfkit does no complex-text shaping, so `arabic-reshaper` converts
   letters to their contextual presentation forms and the run is
   reversed into visual (right-to-left) order. Latin text is left
   completely untouched; a cell with no Arabic script renders exactly
   as before. If the font module or reshaper is ever unavailable, we
   fall back to Helvetica rather than failing the export. */
/* Perf: the base64 Urdu font + reshaper load lazily on the first
   PDF export, not on every serverless cold start. */
let urduFontBuffer = null;
let arabicReshaper = null;
let urduTried = false;
function loadUrdu() {
  if (urduTried) return;
  urduTried = true;
  try {
    urduFontBuffer = Buffer.from(require('./urduFont'), 'base64');
    arabicReshaper = require('arabic-reshaper');
  } catch { urduFontBuffer = null; arabicReshaper = null; }
}

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
function hasArabicScript(s) { return typeof s === 'string' && ARABIC_RE.test(s); }

/* Shape one mixed string for pdfkit: Arabic runs are reshaped +
   reversed; everything else passes through unchanged. */
function shapeForPdf(s) {
  const str = String(s ?? '');
  loadUrdu();
  if (!arabicReshaper || !hasArabicScript(str)) return str;
  return str.replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?: [\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+)*/g,
    (run) => [...arabicReshaper.convertArabic(run)].reverse().join(''));
}

const TYPES = {
  detailed: {
    title: 'Detailed Attendance Report',
    headers: ['College Roll No.', 'Student Name', 'Department', 'Session', 'Semester', 'Shift', 'Subject', 'Teacher', 'Lecture Date', 'Status'],
    pctColumn: -1,
    widths: [11, 18, 15, 9, 8, 7, 16, 14, 10, 9],
  },
  summary: {
    title: 'Student Attendance Summary',
    headers: ['College Roll No.', 'Student Name', 'Department', 'Session', 'Semester', 'Shift', 'Present', 'Late', 'Absent', 'Leave', 'Eligible Lectures', 'Attendance %'],
    pctColumn: 11,
    widths: [11, 18, 15, 9, 8, 7, 7, 6, 7, 6, 10, 9],
  },
  defaulters: {
    title: 'Short Attendance Report',
    headers: ['College Roll No.', 'Student Name', 'Department', 'Session', 'Semester', 'Shift', 'Present', 'Late', 'Absent', 'Leave', 'Eligible Lectures', 'Attendance %'],
    pctColumn: 11,
    widths: [11, 18, 15, 9, 8, 7, 7, 6, 7, 6, 10, 9],
  },
  /* Phase 7 (G-18): the remaining six Reports Center views. `daily`
     is the detailed row set for the queried (single-day) range;
     subjectwise / departmentwise are grouped here from the detailed
     rows; teacherwise / monthly / semester come from the server
     aggregates of the same runReportQuery result (semester from the
     Phase 7 semesterWise aggregate — the LECTURE's semester). */
  daily: {
    title: 'Daily Attendance Report',
    headers: ['College Roll No.', 'Student Name', 'Department', 'Session', 'Semester', 'Shift', 'Subject', 'Teacher', 'Lecture Date', 'Status'],
    pctColumn: -1,
    widths: [11, 18, 15, 9, 8, 7, 16, 14, 10, 9],
  },
  subjectwise: {
    title: 'Subject by Subject Attendance Report',
    headers: ['Subject', 'Department', 'Lectures', 'Present', 'Late', 'Absent', 'Leave', 'Not Marked', 'Eligible', 'Attendance %'],
    pctColumn: 9,
    widths: [18, 15, 8, 7, 6, 7, 6, 9, 8, 9],
  },
  departmentwise: {
    title: 'Department by Department Attendance Report',
    headers: ['Department', 'Lectures', 'Present', 'Late', 'Absent', 'Leave', 'Not Marked', 'Eligible', 'Attendance %'],
    pctColumn: 8,
    widths: [18, 8, 7, 6, 7, 6, 9, 8, 9],
  },
  teacherwise: {
    title: 'Teacher by Teacher Attendance Report',
    headers: ['Teacher', 'Lectures', 'Present', 'Late', 'Absent', 'Leave', 'Eligible', 'Attendance %'],
    pctColumn: 7,
    widths: [18, 8, 7, 6, 7, 6, 8, 9],
  },
  monthly: {
    title: 'Monthly Attendance Report',
    headers: ['Month', 'Lectures', 'Present', 'Late', 'Absent', 'Leave', 'Not Marked', 'Eligible', 'Attendance %'],
    pctColumn: 8,
    widths: [10, 8, 7, 6, 7, 6, 9, 8, 9],
  },
  semester: {
    title: 'Semester-wise Attendance Report',
    headers: ['Semester', 'Lectures', 'Present', 'Late', 'Absent', 'Leave', 'Not Marked', 'Eligible', 'Attendance %'],
    pctColumn: 8,
    widths: [10, 8, 7, 6, 7, 6, 9, 8, 9],
  },
};

/* Group detailed rows by a key into aggregate rows (Phase 7, G-18). */
function groupRows(rows, keyOf, labelOf) {
  const map = new Map();
  rows.forEach((r) => {
    const k = keyOf(r);
    if (!map.has(k)) map.set(k, { label: labelOf(r), first: r, lectureIds: new Set(), present: 0, late: 0, absent: 0, leave: 0, notMarked: 0, eligible: 0 });
    const e = map.get(k);
    e.lectureIds.add(r.lectureId);
    e.eligible++;
    if (r.status === 'Present') e.present++;
    else if (r.status === 'Late') e.late++;
    else if (r.status === 'Absent') e.absent++;
    else if (r.status === 'Leave') e.leave++;
    else e.notMarked++;
  });
  return [...map.values()].sort((a, b) => String(a.label).localeCompare(String(b.label)));
}
const aggPct = (e, policy) => {
  const attended = e.present + (!policy || policy.lateCountsAsAttended !== false ? e.late : 0);
  return e.eligible ? Math.round((attended / e.eligible) * 1000) / 10 : 0;
};

function summaryRow(s) {
  return [s.collegeRoll, s.studentName, s.department, s.session, s.semester, s.shift,
    s.present, s.late, s.absent, s.leave, s.eligible, s.percentage];
}

function prepareExport(db, type, filters = {}, actorTeacherId = null) {
  const spec = TYPES[type];
  if (!spec) return null;
  const result = runReportQuery(db, filters, actorTeacherId);
  let rows;
  const detailedRow = (r) => [r.collegeRoll, r.studentName, r.department, r.session, r.semester, r.shift, r.subject, r.teacherName, r.date, r.status];
  if (type === 'detailed' || type === 'daily') {
    rows = result.lectures.map(detailedRow);
  } else if (type === 'summary') {
    rows = result.summary.map(summaryRow);
  } else if (type === 'defaulters') {
    rows = result.summary.filter((s) => belowThreshold(s.attended, s.eligible, result.threshold)).map(summaryRow);
  } else if (type === 'subjectwise') {
    rows = groupRows(result.allRows, (r) => `${r.subject}|${r.department}`, (r) => r.subject)
      .map((e) => [e.label, e.first.department || '', e.lectureIds.size, e.present, e.late, e.absent, e.leave, e.notMarked, e.eligible, aggPct(e, result.policy)]);
  } else if (type === 'departmentwise') {
    rows = groupRows(result.allRows, (r) => r.department, (r) => r.department)
      .map((e) => [e.label, e.lectureIds.size, e.present, e.late, e.absent, e.leave, e.notMarked, e.eligible, aggPct(e, result.policy)]);
  } else if (type === 'teacherwise') {
    rows = result.teacherWise.map((t) => [t.teacherName || t.teacherId, t.lectures, t.present, t.late, t.absent, t.leave, t.eligible, t.percentage]);
  } else if (type === 'monthly') {
    rows = result.monthly.map((m) => [m.month, m.lectures, m.present, m.late, m.absent, m.leave, m.notMarked, m.eligible, m.percentage]);
  } else if (type === 'semester') {
    rows = (result.semesterWise || []).map((m) => [m.semester, m.lectures, m.present, m.late, m.absent, m.leave, m.notMarked, m.eligible, m.percentage]);
  } else {
    return null;
  }
  const deptPart = String(filters.department || 'all').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'all';
  const fromPart = filters.from || 'start';
  const toPart = filters.to || 'today';
  const filename = `rollsync-${type}-${deptPart}-${fromPart}_to_${toPart}`;
  const filterParts = [];
  if (filters.from || filters.to) filterParts.push(`Range: ${filters.from || '…'} to ${filters.to || '…'}`);
  if (filters.department) filterParts.push(`Department: ${filters.department}`);
  if (filters.session) filterParts.push(`Session: ${filters.session}`);
  if (filters.semester) filterParts.push(`Semester: ${filters.semester}`);
  if (filters.shift) filterParts.push(`Shift: ${filters.shift}`);
  if (filters.subject) filterParts.push(`Subject: ${filters.subject}`);
  if (filters.teacherId) filterParts.push(`Teacher: ${filters.teacherId}`);
  if (filters.status) filterParts.push(`Status: ${filters.status}`);
  if (filters.collegeRoll) filterParts.push(`College Roll: ${filters.collegeRoll}`);
  if (type === 'defaulters') filterParts.push(`Threshold: below ${result.threshold}%`);
  return {
    type, spec, rows, count: rows.length, filename,
    title: type === 'defaulters' ? `${spec.title} (below ${result.threshold}%)` : spec.title,
    filtersLine: filterParts.length ? filterParts.join(' • ') : 'All records',
    sample: rows.slice(0, 10),
    headers: spec.headers,
  };
}

/* ------------------------------- CSV ------------------------------- */
/* Formula-injection guard: a text cell whose first non-space character
   is one of = + - @ would be executed as a formula by Excel/Sheets —
   neutralise it with a leading apostrophe. Numbers are never guarded. */
function guardCell(v) {
  if (typeof v !== 'string') return v;
  return /^\s*[=+\-@]/.test(v) ? `'${v}` : v;
}

function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvBuffer(prepared) {
  const lines = [prepared.headers.map(csvEscape).join(',')];
  prepared.rows.forEach((r) => lines.push(r.map((c) => csvEscape(guardCell(c))).join(',')));
  // UTF-8 BOM so Excel renders Urdu / non-Latin names correctly.
  return Buffer.from(`\uFEFF${lines.join('\r\n')}`, 'utf8');
}

/* ------------------------------- XLSX ------------------------------ */
async function xlsxBuffer(prepared) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RollSync';
  const ws = wb.addWorksheet('Report');
  const header = ws.addRow(prepared.headers);
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF172B4D' } };
  });
  prepared.rows.forEach((r) => ws.addRow(r.map(guardCell)));
  prepared.spec.widths.forEach((w, i) => { ws.getColumn(i + 1).width = w + 4; });
  if (prepared.spec.pctColumn >= 0) ws.getColumn(prepared.spec.pctColumn + 1).numFmt = '0.0';
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

/* ------------------------------- PDF ------------------------------- */
/* Official print layout: college header, report title, the filters in
   force, who generated it and when, then the table with page numbers.
   Rows are written one by one (streamed), so large reports stay lean. */
function pdfToResponse(prepared, res, meta) {
  const PDFDocument = require('pdfkit');
  const landscape = prepared.type === 'detailed' || prepared.rows.length && prepared.headers.length > 10;
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 36, bufferPages: true });
  doc.pipe(res);
  /* Register the embedded Nastaliq font (Phase 6) when available;
     cells containing Arabic script are drawn with it, shaped by
     shapeForPdf(). Everything else keeps Helvetica, unchanged. */
  loadUrdu();
  const hasUrduFont = !!urduFontBuffer;
  if (hasUrduFont) { try { doc.registerFont('RollSyncUrdu', urduFontBuffer); } catch { /* fall back silently */ } }
  const drawCell = (value, x, y, width) => {
    const v = String(value ?? '');
    if (hasUrduFont && hasArabicScript(v)) {
      /* Segment the cell by script: Arabic runs are shaped and drawn
         in the embedded Naskh font, Latin/digit runs in Helvetica —
         a mixed name like "Muhammad احمد" keeps BOTH parts (the
         Naskh font has no Latin glyphs, so a single-font draw would
         silently drop the English part). */
      const runs = v.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?: [\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+)*|[^\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/g) || [v];
      let cx = x + 3;
      const maxX = x + width - 6;
      for (const run of runs) {
        if (cx >= maxX) break;
        if (hasArabicScript(run)) {
          doc.font('RollSyncUrdu').fontSize(9).fillColor('#222222');
          const t = shapeForPdf(run);
          doc.text(t, cx, y + 1, { lineBreak: false });
          cx += doc.widthOfString(t);
        } else {
          doc.font('Helvetica').fontSize(7.5).fillColor('#222222');
          doc.text(run, cx, y + 3, { lineBreak: false });
          cx += doc.widthOfString(run);
        }
      }
    } else {
      doc.font('Helvetica').fontSize(7.5).fillColor('#222222');
      doc.text(v, x + 3, y + 3, { width: width - 6, ellipsis: true, lineBreak: false });
    }
  };

  const left = doc.page.margins.left;
  const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalW = prepared.spec.widths.reduce((a, b) => a + b, 0);
  const colW = prepared.spec.widths.map((w) => (w / totalW) * usable);
  const rowH = 13;

  doc.font('Helvetica-Bold').fontSize(14).fillColor('#172B4D')
    .text('Govt. Graduate College Samanabad Faisalabad', left, 30);
  doc.font('Helvetica').fontSize(9).fillColor('#3A9C9A')
    .text('RollSync — Smart Attendance System', left, 50);
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#172B4D')
    .text(prepared.title, left, 68);
  doc.font('Helvetica').fontSize(8).fillColor('#444444')
    .text(prepared.filtersLine, left, 86, { width: usable });
  if (hasUrduFont && hasArabicScript(meta.byName)) {
    doc.text('Generated by ', left, 100, { continued: true });
    doc.font('RollSyncUrdu').fontSize(9).text(shapeForPdf(meta.byName), { continued: true });
    doc.font('Helvetica').fontSize(8).text(` (${meta.byRole}) • ${meta.at} • ${prepared.count} record(s)`);
  } else {
    doc.text(`Generated by ${meta.byName} (${meta.byRole}) • ${meta.at} • ${prepared.count} record(s)`, left, 100);
  }

  let y = 122;
  const drawHeader = () => {
    doc.rect(left, y, usable, rowH + 3).fill('#172B4D');
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF');
    let x = left;
    prepared.headers.forEach((h, i) => {
      doc.text(h, x + 3, y + 4, { width: colW[i] - 6, ellipsis: true, lineBreak: false });
      x += colW[i];
    });
    y += rowH + 3;
    doc.fillColor('#222222');
  };
  drawHeader();

  prepared.rows.forEach((r, ri) => {
    if (y + rowH > doc.page.height - doc.page.margins.bottom - 18) {
      doc.addPage();
      y = doc.page.margins.top;
      drawHeader();
    }
    if (ri % 2 === 1) doc.rect(left, y, usable, rowH).fill('#F7F7F4');
    let x = left;
    r.forEach((c, i) => {
      const v = prepared.spec.pctColumn === i && typeof c === 'number' ? c.toFixed(1) : String(c ?? '');
      drawCell(v, x, y, colW[i]);
      x += colW[i];
    });
    y += rowH;
  });
  if (prepared.rows.length === 0) {
    doc.font('Helvetica-Oblique').fontSize(9).fillColor('#666666')
      .text('No records match the selected filters.', left, y + 8);
  }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.font('Helvetica').fontSize(7.5).fillColor('#888888')
      .text(`Page ${i + 1} of ${range.count}`, left, doc.page.height - 24, { width: usable, align: 'center', lineBreak: false });
  }
  doc.end();
}

module.exports = { TYPES, prepareExport, csvBuffer, xlsxBuffer, pdfToResponse, guardCell, csvEscape, hasArabicScript, shapeForPdf, urduFontAvailable: () => { loadUrdu(); return !!urduFontBuffer; } };
