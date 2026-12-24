/* "Send on WhatsApp" — official wa.me click-to-chat only.
   Owner decision (2026-12-11): no templates, no automation. Whoever
   is logged in (Admin / HOD / Teacher) taps the button, THEIR OWN
   WhatsApp opens with the message prefilled, and they press Send —
   the message goes from their own number. The separate ZapClaw
   template alerts in Settings are untouched by this. */

/* Normalize a Pakistani mobile number to international digits for
   wa.me: 03xx-xxxxxxx / 03xxxxxxxxx / +92 3xx xxxxxxx / 923xx… all
   become 923xxxxxxxxx. Returns '' when the number cannot be a valid
   Pakistani mobile (wrong length, landline, junk) so the button can
   disable itself instead of opening a dead chat. */
export function normalizePkPhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('0092')) d = d.slice(2); // 0092… → 92…
  if (d.startsWith('0')) d = `92${d.slice(1)}`; // 03xx… → 923xx…
  else if (d.length === 10 && d.startsWith('3')) d = `92${d}`; // 3xxxxxxxxx
  // Valid PK mobile: country 92 + 10 digits starting with 3.
  if (!/^923\d{9}$/.test(d)) return '';
  return d;
}

export function waMeLink(phone, message) {
  const num = normalizePkPhone(phone);
  if (!num) return '';
  const text = String(message ?? '').trim();
  return `https://wa.me/${num}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

/* Name + role of whoever is logged in, for the message signature
   (owner 2026-12-12: "message ese jay login kr message send kre uska
   name mention ho"). HOD accounts sign in through the admin endpoint
   with role 'hod' on the admin record, so the label is built from
   that record — Prof. Khalid signs as "Prof. Khalid (HOD)". */
export function senderLabel(session) {
  if (!session) return '';
  if (session.type === 'teacher') {
    const t = session.teacher || {};
    return t.name ? `${t.name} (Teacher)` : '';
  }
  if (session.type === 'admin') {
    const a = session.admin || {};
    if (!a.name) return '';
    return `${a.name} (${a.role === 'hod' ? 'HOD' : 'Super Admin'})`;
  }
  return '';
}

export function senderName() {
  try {
    return senderLabel(JSON.parse(localStorage.getItem('qattend_session') || 'null'));
  } catch { return ''; }
}

const sign = (sender) => (sender ? `\n— ${sender}, Govt. Graduate College Samanabad Faisalabad` : '\n— Govt. Graduate College Samanabad Faisalabad');

/* Shortage / defaulter message (Reports → Defaulters). */
export function shortageMessage({ studentName, percentage, threshold, sender }) {
  const pct = percentage != null ? `${percentage}%` : '';
  const req = threshold != null ? `${threshold}%` : '75%';
  return `Hello ${studentName || ''}, your attendance is ${pct}, which is below the college requirement of ${req}. Please improve your attendance, otherwise you may be placed on the short attendance list.${sign(sender)}`;
}

/* Generic contact message. */
export function contactMessage({ studentName, sender }) {
  return `Hello ${studentName || ''}, I am contacting you from the college. Please reply to this message.${sign(sender)}`;
}

/* Leave decision message (Leave Requests). */
export function leaveMessage({ studentName, status, fromDate, toDate, sender }) {
  const period = fromDate && toDate ? ` (${fromDate} to ${toDate})` : '';
  if (status === 'Approved') {
    return `Hello ${studentName || ''}, your leave application${period} has been approved.${sign(sender)}`;
  }
  if (status === 'Rejected') {
    return `Hello ${studentName || ''}, your leave application${period} could not be approved. Please visit the college for details.${sign(sender)}`;
  }
  return `Hello ${studentName || ''}, I am contacting you about your leave application${period}.${sign(sender)}`;
}

/* Attendance report message (Student Summary / Detailed rows at or
   above the required percentage): name + current % + required %. */
export function attendanceMessage({ studentName, percentage, threshold, sender }) {
  const pct = percentage != null ? `${percentage}%` : '';
  const req = threshold != null ? `${threshold}%` : '75%';
  return `Hello ${studentName || ''}, your attendance is currently ${pct}. The college requirement is ${req} — please keep up your attendance.${sign(sender)}`;
}

/* Absent-today message (Daily report): subject + date named. */
export function absentMessage({ studentName, subject, date, sender }) {
  const what = subject ? ` (${subject}${date ? `, ${date}` : ''})` : '';
  return `Hello ${studentName || ''}, you were marked absent in today's lecture${what}. Please share the reason and take care of your attendance in future.${sign(sender)}`;
}
