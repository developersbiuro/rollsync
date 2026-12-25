import React, { useEffect, useState } from 'react';
import { api, departmentShort } from '../api.js';
import { COLLEGE_BUILDING } from '../assets/collegeBuilding.js';

/* ------------------------------------------------------------------ */
/* Small inline SVG icon set (stroke style, no emoji in the new UI).  */
/* ------------------------------------------------------------------ */
const P = ({ children, size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
export const I = {
  home: (s) => <P size={s}><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></P>,
  check: (s) => <P size={s}><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /><polyline points="9 16 11 18 15 14" /></P>,
  users: (s) => <P size={s}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></P>,
  userPlus: (s) => <P size={s}><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="8.5" cy="7" r="4" /><line x1="20" y1="8" x2="20" y2="14" /><line x1="23" y1="11" x2="17" y2="11" /></P>,
  book: (s) => <P size={s}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></P>,
  clock: (s) => <P size={s}><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></P>,
  qr: (s) => <P size={s}><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3z" /><path d="M21 14v3h-3" /><path d="M14 21h3" /><path d="M21 21v-.01" /></P>,
  send: (s) => <P size={s}><line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" /></P>,
  chart: (s) => <P size={s}><line x1="12" y1="20" x2="12" y2="10" /><line x1="18" y1="20" x2="18" y2="4" /><line x1="6" y1="20" x2="6" y2="16" /></P>,
  sliders: (s) => <P size={s}><line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" /><line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" /><line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" /><line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" /></P>,
  bell: (s) => <P size={s}><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></P>,
  search: (s) => <P size={s}><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></P>,
  menu: (s) => <P size={s}><line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" /></P>,
  x: (s) => <P size={s}><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></P>,
  logout: (s) => <P size={s}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></P>,
  cap: (s) => <P size={s}><polygon points="12 3 22 8 12 13 2 8 12 3" /><path d="M6 10.5V16c0 1.66 2.69 3 6 3s6-1.34 6-3v-5.5" /><line x1="22" y1="8" x2="22" y2="13" /></P>,
  idCard: (s) => <P size={s}><rect x="2" y="5" width="20" height="14" rx="2" /><circle cx="8" cy="11" r="2" /><path d="M5.2 17c.4-1.4 1.5-2 2.8-2s2.4.6 2.8 2" /><line x1="14" y1="9" x2="19" y2="9" /><line x1="14" y1="13" x2="19" y2="13" /></P>,
  list: (s) => <P size={s}><line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" /></P>,
  file: (s) => <P size={s}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></P>,
  calendar: (s) => <P size={s}><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></P>,
  checkCircle: (s) => <P size={s}><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" /></P>,
  xCircle: (s) => <P size={s}><circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" /></P>,
  info: (s) => <P size={s}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></P>,
  pin: (s) => <P size={s}><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" /><circle cx="12" cy="10" r="3" /></P>,
  news: (s) => <P size={s}><path d="M4 22h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-4 0V9" /><path d="M18 14h-8" /><path d="M15 18h-5" /><path d="M10 6h8v4h-8z" /></P>,
  key: (s) => <P size={s}><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4" /></P>,
};

/* ------------------------- date helpers ------------------------- */
const pad = (n) => String(n).padStart(2, '0');
export const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayLocal = () => fmtDate(new Date());

export function weekDates() {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const out = [];
  for (let i = 0; i < 6; i++) { /* Mon-Sat college week */
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    out.push(fmtDate(d));
  }
  return out;
}
export function monthDates() {
  const now = new Date();
  const out = [];
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  for (let day = 1; day <= daysInMonth; day++) out.push(fmtDate(new Date(now.getFullYear(), now.getMonth(), day)));
  return out;
}

export const dayLabel = (dateStr) => {
  const d = new Date(`${dateStr}T12:00:00`);
  return {
    l1: d.toLocaleDateString('en', { weekday: 'short' }),
    l2: `(${d.toLocaleDateString('en', { month: 'short' })} ${d.getDate()})`,
  };
};

/* Daily present-% series built from the real register endpoint.
   Empty days keep pct:null so the axis shows the real range. */
export async function fetchDailySeries(dates, teacherId) {
  const rows = await Promise.all(dates.map(async (date) => {
    try {
      const r = await api.get(`/api/reports/register?date=${date}`);
      let lectures = r.lectures || [];
      if (teacherId) lectures = lectures.filter((l) => l.teacherId === teacherId);
      let present = 0; let marked = 0;
      lectures.forEach((l) => (l.roster || []).forEach((s) => {
        if (s.status) { marked++; if (s.status === 'Present' || s.status === 'Late') present++; }
      }));
      return { date, present, marked, pct: marked ? Math.round((present / marked) * 1000) / 10 : null, ...dayLabel(date) };
    } catch { return { date, present: 0, marked: 0, pct: null, ...dayLabel(date) }; }
  }));
  return rows; /* empty days stay blank on the real axis */
}

/* Lecture progress → status pill (lectures have no clock time in the
   data, so status honestly reflects marking progress). */
export function lectureProgress(lecture) {
  /* Dashboard payload sends counts only (scaling fix); register /
     marking payloads still embed the roster — support both. */
  if (typeof lecture.rosterTotal === 'number') {
    const total = lecture.rosterTotal;
    const marked = lecture.rosterMarked || 0;
    const present = lecture.rosterPresent || 0;
    const status = total > 0 && marked >= total ? 'Completed' : marked > 0 ? 'Ongoing' : 'Upcoming';
    return { total, marked, present, status };
  }
  const roster = lecture.roster || [];
  const total = roster.length;
  const marked = roster.filter((s) => s.status).length;
  const present = roster.filter((s) => s.status === 'Present' || s.status === 'Late').length;
  const status = total > 0 && marked >= total ? 'Completed' : marked > 0 ? 'Ongoing' : 'Upcoming';
  return { total, marked, present, status };
}
export const pillKind = (status) => (status === 'Completed' || status === 'Present' ? 'done'
  : status === 'Ongoing' || status === 'Leave' ? 'going'
    : status === 'Absent' ? 'bad' : 'up');

/* ------------------------------ Hero ------------------------------ */
export function Hero({ heading, showReports, goTo }) {
  return (
    <div className="hero relative flex min-h-[196px] items-stretch overflow-hidden rounded-2xl bg-[#0B2239] text-white">
      <div className="relative z-[2] flex max-w-full flex-col justify-center px-6 py-6 sm:max-w-[60%] sm:px-8">
        <div className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#9FB8CE]">Govt. Graduate College Samanabad, Faisalabad</div>
        <h1 className="mb-1.5 mt-2 text-[27px] font-extrabold leading-tight text-white [&>span]:text-[#38B6D9]">{heading}</h1>
        <p className="mb-4 text-[15px] text-[#D7E2EE]">Smart Attendance. Better Management.</p>
        {showReports && <button className="w-fit rounded-full border border-[#8FB8D8] bg-[#8FB8D8] px-5 py-2.5 text-sm font-bold text-[#231a04] hover:bg-[#A8CBE4]" onClick={() => goTo && goTo('reports')}>View Reports</button>}
      </div>
      <div className="hero-photo absolute inset-y-0 right-0 hidden w-[42%] border-l-4 border-[#8FB8D8] sm:block" aria-hidden="true">
        <img src={COLLEGE_BUILDING} alt="" className="block h-full w-full object-cover" />
      </div>
    </div>
  );
}

/* ---------------------------- Clock card ---------------------------- */
export function ClockCard() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  const tz = { timeZone: 'Asia/Karachi' };
  const weekday = now.toLocaleDateString('en', { ...tz, weekday: 'long' });
  const dateLine = now.toLocaleDateString('en', { ...tz, month: 'short', day: 'numeric', year: 'numeric' });
  const time = now.toLocaleTimeString('en', { ...tz, hour: '2-digit', minute: '2-digit', hour12: true });
  return (
    <div className="clockcard flex flex-col justify-center rounded-2xl border border-[#D8E1EA] border-t-4 border-t-[#8FB8D8] bg-white p-5 text-left">
      <div className="flex items-center gap-3">
        <span className="dash-clock-ic flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#EAF3F9] text-[#0A6E8C]">{I.calendar(22)}</span>
        <div>
          <div className="dash-clock-day text-[15px] font-extrabold text-[#0C2239]">Today, {weekday}</div>
          <div className="dash-clock-date text-sm text-[#476076]">{dateLine}</div>
        </div>
      </div>
      <div className="dash-clock-time mt-3.5 text-[37px] font-extrabold leading-none tracking-wide text-[#0C2239]">{time}</div>
      <div className="dash-clock-lbl mt-2 flex items-center gap-2 text-[13px] font-semibold text-[#476076]"><span className="h-2.5 w-2.5 rounded-full bg-[#22C55E]" /> College Time</div>
    </div>
  );
}

export function HeroRow({ heading, showReports, goTo }) {
  return (
    <div className="mb-4 grid grid-cols-1 items-stretch gap-4 xl:grid-cols-[minmax(0,1fr)_302px]">
      <Hero heading={heading} showReports={showReports} goTo={goTo} />
      <ClockCard />
    </div>
  );
}

/* ---------------------------- Stat cards ---------------------------- */
const STAT_TONE = {
  navy: 'border-l-[#274B73] bg-white text-[#274B73]',
  green: 'border-l-[#1FA97A] bg-[#F2FBF6] text-[#177245]',
  teal: 'border-l-[#19A7CE] bg-white text-[#0A6E8C]',
  gold: 'border-l-[#8FB8D8] bg-[#EEF4F9] text-[#0A6E8C]',
  red: 'border-l-[#C0392B] bg-[#FFF6F6] text-[#B3261E]',
};
export function StatCard({ color, icon, label, value, delta }) {
  const tone = STAT_TONE[color] || STAT_TONE.teal;
  const headline = /attendance|rate/i.test(label || '');
  return (
    <div className={`statcard flex min-w-0 items-center gap-3.5 rounded-2xl border border-[#D8E1EA] border-l-[5px] p-4 sm:p-[18px] ${tone}`}>
      <span className="statcard-ic flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/70 ring-1 ring-black/5 sm:h-[54px] sm:w-[54px]">{icon}</span>
      <div className="min-w-0">
        <div className="statcard-label text-[13px] font-bold leading-snug text-[#476076]">{label}</div>
        <div className={`statcard-value flex flex-wrap items-baseline gap-2 font-extrabold leading-tight text-[#0C2239] ${headline ? 'text-[23px] sm:text-[34px]' : 'text-[22px] sm:text-[27px]'}`}>
          {value}
          {delta ? <span className={`text-[13px] font-extrabold ${delta.down ? 'text-[#D64550]' : 'text-[#1FA97A]'}`}>{delta.text}</span> : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ Chart ------------------------------ */
export function AttendanceChart({ series, tabs, activeTab, onTabChange, emptyText }) {
  const W = 660; const H = 232; const PL = 46; const PR = 16; const PT = 34; const PB = 36;
  const iw = W - PL - PR; const ih = H - PT - PB;
  const n = series.length;
  const xAt = (i) => PL + (n <= 1 ? iw / 2 : (i * iw) / (n - 1));
  const yAt = (pct) => PT + ih - (pct / 100) * ih;
  const pts = series.map((d, i) => ({ ...d, i, x: xAt(i), y: d.pct == null ? null : yAt(d.pct) }))
    .filter((d) => d.pct != null);
  /* Line/area only between consecutive calendar days — a gap with no
     marked attendance stays blank instead of implying data. */
  const segments = [];
  pts.forEach((pt) => {
    const seg = segments[segments.length - 1];
    if (seg && pt.i === seg[seg.length - 1].i + 1) seg.push(pt);
    else segments.push([pt]);
  });
  const segLine = (seg) => seg.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  /* Sparse x ticks that never crowd: at most ~7, always first + last. */
  const step = n > 7 ? Math.ceil((n - 1) / 6) : 1;
  let tickIdx = [];
  for (let i = 0; i < n; i += step) tickIdx.push(i);
  if (n > 1 && tickIdx[tickIdx.length - 1] !== n - 1) {
    if (n - 1 - tickIdx[tickIdx.length - 1] < step * 0.6) tickIdx[tickIdx.length - 1] = n - 1;
    else tickIdx.push(n - 1);
  }
  const anchorFor = (i) => (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle');
  const badgeX = last ? Math.min(Math.max(last.x - 26, PL), W - PR - 52) : 0;
  const badgeY = last ? Math.max(last.y - 42, 2) : 0;
  return (
    <div className="card dash-card">
      <div className="dash-head">
        <h3><span className="dash-ic">{I.chart(20)}</span> Attendance Overview</h3>
        {tabs && (
          <div className="seg">
            {tabs.map((t) => (
              <button key={t.key} className={activeTab === t.key ? 'active' : ''} onClick={() => onTabChange(t.key)}>{t.label}</button>
            ))}
          </div>
        )}
      </div>
      {pts.length === 0 && <p className="muted">{emptyText || 'No marked attendance in this range yet.'}</p>}
      {pts.length > 0 && (
        <>
        <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Daily attendance percentage chart">
          {[0, 25, 50, 75, 100].map((g) => {
            const y = yAt(g);
            return (
              <g key={g}>
                <line x1={PL} y1={y} x2={W - PR} y2={y} stroke="#E3EAF2" strokeWidth="1" />
                <text x={PL - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#64748B">{g}%</text>
              </g>
            );
          })}
          {segments.filter((seg) => seg.length > 1).map((seg) => (
            <path key={`a${seg[0].date}`} d={`${segLine(seg)} L${seg[seg.length - 1].x.toFixed(1)},${(PT + ih).toFixed(1)} L${seg[0].x.toFixed(1)},${(PT + ih).toFixed(1)} Z`} fill="#19A7CE" fillOpacity="0.14" />
          ))}
          {segments.filter((seg) => seg.length > 1).map((seg) => (
            <path key={`l${seg[0].date}`} d={segLine(seg)} fill="none" stroke="#19A7CE" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {pts.map((pt) => (
            <g key={pt.date}>
              <title>{`${pt.l1} ${pt.l2}: ${pt.pct}% (${pt.present}/${pt.marked} present)`}</title>
              <circle cx={pt.x} cy={pt.y} r="4.5" fill="#fff" stroke="#19A7CE" strokeWidth="2.5" />
              {pts.length <= 7 && pt !== last && (
                <text x={pt.x < PL + 26 ? pt.x + 9 : pt.x} y={Math.max(pt.y - 12, 12)}
                  textAnchor={pt.x < PL + 26 ? 'start' : 'middle'} fontSize="11" fontWeight="600" fill="#41546E">{pt.pct}%</text>
              )}
            </g>
          ))}
          {tickIdx.map((i) => (
            <g key={series[i].date}>
              <text x={xAt(i)} y={H - 18} textAnchor={anchorFor(i)} fontSize="11.5" fontWeight="600" fill="#41546E">{series[i].l1}</text>
              <text x={xAt(i)} y={H - 4} textAnchor={anchorFor(i)} fontSize="10.5" fill="#8496AC">{series[i].l2}</text>
            </g>
          ))}
          {last && (
            <g>
              <rect x={badgeX} y={badgeY} width="52" height="22" rx="7" fill="#0A6E8C" />
              <text x={badgeX + 26} y={badgeY + 15} textAnchor="middle" fontSize="12" fontWeight="700" fill="#fff">{last.pct}%</text>
            </g>
          )}
        </svg>
        <p className="muted" style={{ marginTop: 4, fontSize: 12.5 }}>
          Attendance marked on {pts.length} {pts.length === 1 ? 'day' : 'days'} so far in this range. Days with no marked attendance are left blank.
        </p>
        </>
      )}
    </div>
  );
}

/* --------------------------- Quick actions --------------------------- */
export function QuickActions({ items }) {
  const [first, ...rest] = items;
  return (
    <div className="qa-panel h-full rounded-2xl bg-[#0A6E8C] p-[18px] text-white">
      <h3 className="mb-3.5 flex items-center gap-2 text-[16.5px] font-bold text-white!">
        <span className="inline-flex text-[#BFF3EC]">{I.cap(20)}</span> Quick Actions
      </h3>
      {first && (
        <button key={first.label} className="qa-tile mb-2.5 flex min-h-[52px] w-full items-center gap-3 rounded-xl bg-white px-4 py-3 text-left text-sm font-bold text-[#0C2239] hover:bg-[#EAF3F9]" onClick={first.onClick}>
          <span className="flex shrink-0 text-[#0A6E8C]">{first.icon}</span>
          <span>{first.label}</span>
        </button>
      )}
      <div className="grid grid-cols-2 gap-2.5">
        {rest.map((it) => (
          <button key={it.label} className="qa-tile flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl bg-white px-1.5 py-3 text-center text-[12.5px] font-bold leading-tight text-[#0C2239] hover:bg-[#EAF3F9]" onClick={it.onClick}>
            <span className="flex text-[#0A6E8C]">{it.icon}</span>
            <span>{it.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/* -------------------------- Today's lectures -------------------------- */
export function TodayLectures({ lectures, onViewAll, title = "Today's Lectures" }) {
  return (
    <div className="card dash-card">
      <div className="dash-head">
        <h3><span className="dash-ic">{I.book(20)}</span> {title}</h3>
        {onViewAll && <button className="link-btn" onClick={onViewAll}>View All →</button>}
      </div>
      {lectures.length === 0 && <p className="muted">No lectures recorded today yet. Lectures appear here as teachers open their class lists.</p>}
      {lectures.length > 0 && (
        <div className="tbl-wrap">
          <table className="dash-tbl">
            <thead><tr><th>Lecture</th><th>Subject / Course</th><th>Teacher</th><th>Class</th><th>Marked</th><th>Status</th></tr></thead>
            <tbody>
              {lectures.map((l, i) => (
                <tr key={l.id || i}>
                  <td className="muted">#{i + 1}</td>
                  <td><b>{l.subject}</b></td>
                  <td>{l.teacherName || '—'}</td>
                  <td className="muted">{departmentShort(l.department)} • {l.shift}</td>
                  <td>{l.marked}/{l.total}</td>
                  <td><span className={`pill ${pillKind(l.status)}`}><span className="pill-dot" />{l.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* --------------------------- Recent activity --------------------------- */
export function RecentActivity({ items, onViewAll }) {
  return (
    <div className="card dash-card">
      <div className="dash-head">
        <h3><span className="dash-ic gold">{I.bell(20)}</span> Recent Activity</h3>
        {onViewAll && <button className="link-btn" onClick={onViewAll}>View All →</button>}
      </div>
      {items.length === 0 && <p className="muted">Nothing recent yet — scans, leave applications and corrections will appear here.</p>}
      <div className="activity">
        {items.map((a, i) => (
          <div className="act-item" key={a.id || i}>
            <span className={`act-ic ${a.color || 'teal'}`}>{a.icon}</span>
            <div className="act-body">
              <div className="act-text">{a.text}</div>
              <div className="muted">{a.sub}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* Relative day label for activity timestamps. */
export function relDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  const yest = new Date(); yest.setDate(yest.getDate() - 1);
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (same(d, today)) return `Today • ${time}`;
  if (same(d, yest)) return `Yesterday • ${time}`;
  return `${d.toLocaleDateString('en', { day: 'numeric', month: 'short' })} • ${time}`;
}
