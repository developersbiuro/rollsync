import React, { useCallback, useRef, useState } from 'react';
import { useFocusTrap } from './ui.jsx';

/* Phase 10C owner rule: every section carries its own ? Help button
   opening THAT section's guide. Central registry: edit guide text
   here only. Content describes real behaviour. Guides are in
   English (owner rule 2026-12-13: English everywhere, no Roman Urdu
   in the app). */

export const GUIDES = {
  dashboard: {
    title: 'Dashboard Guide',
    about: 'A summary of attendance across the whole college — class by class, subject by subject and teacher by teacher. The numbers come from real records; there is no fake data.',
    steps: [
      'The cards at the top show total students, teachers, subjects and today’s attendance.',
      'In Class by Class Attendance, click a class to open the subjects for that class.',
      'Use the toggle for the teacher by teacher view — you will see subject × class rows for each teacher.',
      'Percentage = (Present + Late) ÷ Lectures counted. Exactly 75% is fine. Below 75% is short attendance.',
    ],
    notes: ['A teacher sees only their own assigned classes.', 'Scheduled lectures that have not taken place are not counted in the percentage.'],
  },
  register: {
    title: 'Register Students / Subjects Guide',
    about: 'New students and subjects are added here. Every field has its own place — select Department, Programme, Session, Semester, Shift and Group separately.',
    steps: [
      'For a student: enter Name, College Roll and Phone. GC Roll is optional — new students receive it later, so leave it blank if it has not been issued yet and add it any time from Edit. Enter the phone in 03XX-XXXXXXX format — the dash is added automatically, and a number starting with +92 also works.',
      'Then select Department → Programme → Session → Semester → Shift → Group (the Programme list is filtered automatically by department).',
      'Save. If the College Roll is a duplicate, the system will block it.',
      'If there are many students, use CSV Import — a preview is shown first, then you confirm.',
      'If a student has attached a document (such as a medical certificate), a file button appears on the application — pressing it opens the document. Only Admin/HOD and the assigned teacher can view it, and every access is written to the change history.',
      'Press the Send on WhatsApp button — your own WhatsApp will open with the message already written. Just press Send, and the message will go from your own number. You can also edit the message before sending.',
      'For a subject, enter just the name, code, type (Theory/Practical/Both) and credit hours in the Subject Catalogue; "+ Add new subject" is also available from other screens.',
    ],
    notes: ['A student is never deleted — only deactivated, so the history stays safe.', 'The QR card is made from the College Roll, so do not enter the roll number incorrectly. If the card is reissued, the old card/screenshot will no longer scan.'],
  },
  teachers: {
    title: 'Faculty Management Guide',
    about: 'Teacher records, profiles, permissions and the account lifecycle are handled here. Teachers are allocated subjects directly inside Timetable Management — this screen is only for faculty records.',
    steps: [
      'Add Teacher: press + Add Teacher, enter name, Teacher ID, official email, home department and shift. A one-time activation code is emailed; the teacher sets their own password.',
      'In the profile, set the employee ID, email, phone (03XX-XXXXXXX format), designation and department memberships — department memberships are kept for records and reports.',
      'Use the three-dot menu on a teacher row: View Profile, Edit Details, Teaching Schedule, Permissions, Transfer Future Lectures, Reset Account Access, Activity, Deactivate.',
      'Add Teacher sends a one-time activation code to the official email; the teacher sets their own password. Teaching load comes from the published timetable.',
      'Legacy Scope Migration at the bottom checks old checkbox classes against the published timetable and moves covered teachers to timetable-based access.',
      'To allocate a subject, open Timetable Management and pick the subject and teacher on the timetable entry itself.',
      'Reset Account Access signs out all sessions and emails a one-time code to the registered email. Passwords are never shown.',
    ],
    notes: ['Deactivate teachers to keep history; delete is only for a mistaken account with nothing linked.', 'Unmatched legacy scope keeps access until Admin reviews it; nobody loses access silently.'],
  },
  hods: {
    title: 'HODs Guide',
    about: 'HOD accounts are created only by the Super Admin. An HOD has full admin powers, but cannot manage another HOD or the Super Admin.',
    steps: [
      'Add HOD: enter the name, login ID, department, email (for password-reset OTP), phone (optional, 03XX-XXXXXXX format) and a temporary password.',
      'The HOD must change the password at first login.',
      'If an HOD forgets their password, an OTP code is emailed to the address on their record from the login screen. If there is no email, they will send a request — approve it here under Password Reset Requests and give the one-time code to the HOD.',
      'If needed, deactivate the HOD — their sessions will end immediately.',
    ],
    notes: ['The email OTP expires in 10 minutes; the approval code is shown only once and expires in 30 minutes.', 'Keep the HOD email address updated so the OTP reaches the right inbox.'],
  },
  subjects: {
    title: 'Subject Catalogue Guide',
    about: 'One university-wide catalogue. A subject is created only once — name, code, type (Theory/Practical/Both) and credit hours — and the same subject (for example Islamiyat) can be used in every programme, semester and class.',
    steps: [
      'Add Subject: enter the name, code, type and credit hours. No department is needed.',
      'The same subject must not be created again for another class — pick the existing one in Timetable Management.',
      'Duplicate names and codes are blocked so the catalogue stays clean.',
      'Deactivate a subject to stop new timetable entries using it; history stays safe.',
    ],
    notes: ['Teachers are allocated directly inside Timetable Management — there is no separate offering or assignment step.'],
  },
  timetable: {
    title: 'Timetable Builder Guide',
    about: 'A grid like the paper date sheet — periods in columns (Morning Period 1–6, Evening Period 7–9) and classes in rows. Each cell shows the subject code, group, teacher and room.',
    steps: [
      'At the top, select Shift, Department, Programme, Session and Semester — the class row will appear.',
      'Select the day: the "Mon–Wed" or "Thu–Sat" block, or any single day. In the Evening, the first 3 days have one set of subjects and the next 3 days have the next set.',
      'Click an empty cell (+) — the form will open already filled in with that class, day and period.',
      'Fill in the fields separately: Group, Subject (from the university catalogue — any subject works for any class), Teacher, Lecture Type, Period, Room, dates. Teacher allocation happens right here; there is no separate offering or assignment step.',
      'Use "Save as Draft" — a draft is NOT shown to students or teachers. When all entries are ready, press "Publish Timetable".',
      'On publish, lectures are created automatically, teachers receive a notification, and students start seeing My Timetable.',
      'Click a filled cell to edit the entry. Editing a published entry creates a new revision; the old one stays in history.',
    ],
    notes: [
      'On Friday, Friday timings apply automatically (same period, different time).',
      'If a teacher, class or room is double-booked, the system will block it and explain why.',
      'The teacher you pick on the entry is allocated automatically — nothing else to set up first.',
      'No lecture is created on a holiday. A lecture that has already taken place is never changed or deleted.',
    ],
  },
  myTimetable: {
    title: 'My Timetable Guide',
    about: 'The published timetable by day — period, time, subject, teacher/class, group and room. A draft timetable is never shown here.',
    steps: [
      'Each day’s lectures are shown in period order (1st, 2nd, 3rd lecture).',
      'Friday timings are different from the other days — check the time column carefully.',
      'In the Evening, Mon–Wed has one set of subjects and Thu–Sat has the next set.',
      'If the timetable is empty, it means Admin/HOD has not published it yet.',
    ],
    notes: ['Attendance is marked from My Lectures; this is only the schedule.'],
  },
  teacherAttendance: {
    title: 'Teacher Attendance Guide',
    about: 'The HOD/Super Admin marks each teacher’s daily attendance — Present, Absent, Late or Leave.',
    steps: [
      'Select the date (today by default). A list of all active teachers will appear.',
      'Next to each teacher, press Present / Absent / Late / Leave. Notes are optional.',
      'If everyone is present, press "Mark All Present", then change anyone who is absent or late.',
      'Press "Save Attendance" — everything is saved in one go.',
      'To change attendance for a past date, select the date and always write the reason.',
      'In the Monthly Summary below, each teacher’s Present/Absent/Late/Leave and % are shown; download it with Download CSV.',
    ],
    notes: ['A teacher has only one attendance record per day — saving again updates that same record.', 'Every mark/change is written to the change history, showing who marked it and when.'],
  },
  myTeacherAttendance: {
    title: 'My Attendance Guide (Teacher)',
    about: 'Your own teacher attendance, marked by the HOD/Super Admin. Only you can see it.',
    steps: [
      'Select a month — all dates, statuses and remarks for that month will be shown.',
      'At the top are the Present/Absent/Late/Leave totals and the percentage.',
      'If an entry looks wrong, tell the HOD — only they can correct it, with a reason.',
    ],
    notes: ['Percentage = (Present + Late) ÷ (Total − Leave).'],
  },
  lectures: {
    title: 'My Lectures Guide (Lecture by Lecture)',
    about: 'Your lectures in order: a Morning section and an Evening section, 1st Lecture, 2nd Lecture, 3rd Lecture… with the period number and time.',
    steps: [
      'Select the date (today by default). Your lectures will appear in the Morning/Evening sections in period order.',
      'When the class starts, open the lecture — attendance can only be marked in an Open lecture.',
      'From Mark Attendance, mark Present/Absent/Late by QR scan or from the list.',
      'When the class ends, close it. You will be asked to confirm marking unmarked students as Absent.',
    ],
    notes: ['You will not see another teacher’s lecture.', 'The Evening has 3 lectures (Period 7, 8, 9) and the Morning has 6 (Period 1–6).'],
  },
  attendance: {
    title: 'Mark Attendance Guide',
    about: 'Mark attendance by QR scan or from the list. Marking is only possible in an Open lecture.',
    steps: [
      'First open today’s lecture from My Lectures (or select the class here and start the lecture).',
      'Scan the QR on the student’s ID card — the QR contains a secret card code along with the College Roll, so an old card will not scan.',
      'If the camera does not work, press Present / Absent / Late next to the student in the list.',
      'Press the Send on WhatsApp button — your own WhatsApp will open with the message already written. Just press Send, and the message will go from your own number. You can also edit the message before sending.',
      'If you make a mistake, mark the correct status again; the correction is written to the change history.',
      'When everyone is marked, close the lecture.',
    ],
    notes: ['A student is counted only once in a lecture — a duplicate scan will say "already marked".', 'A deactivated student cannot be marked.'],
  },
  leaves: {
    title: 'Leave Requests Guide',
    about: 'Student leave applications are approved or rejected here.',
    steps: [
      'Open an application from the Pending list — check the student, dates and reason.',
      'If you approve it, the Absent entries for those dates become Leave and are removed from the percentage (if the policy is on).',
      'When rejecting, always write remarks — the student will know the reason.',
      'The student receives a notification automatically.',
      'Press the Send on WhatsApp button — your own WhatsApp will open with the message already written. Just press Send, and the message will go from your own number. You can also edit the message before sending.',
    ],
    notes: ['A teacher can see leave only for students in their own classes.', 'Admin can override any decision by giving a reason; the old decision stays in history.'],
  },
  reports: {
    title: 'Reports Guide',
    about: '9 report types: Daily, Lecture by Lecture, Student Summary, Subject by Subject, Department by Department, Teacher by Teacher, Monthly, Semester, Short Attendance.',
    steps: [
      'Select the report type, then apply the filters (department, programme, session, semester, shift, dates).',
      'View the result in the summary cards and table; sorting and pages are below.',
      'For export, select CSV / Excel / PDF — a preview is shown first, then it downloads.',
      'The Short Attendance report lists students whose attendance is below the minimum.',
      'Short Attendance and Summary rows have a Send on WhatsApp button — your own WhatsApp will open with the shortage message already written (the student’s name, their attendance % and the required %). Just press Send, and the message will go from your own number.',
    ],
    notes: ['Every report uses the same single calculation as the dashboard.', 'A teacher receives data only for their own classes.'],
  },
  news: {
    title: 'News Guide',
    about: 'College notices — Notice, Event, Holiday, Examination, General. Both English and Urdu are supported.',
    steps: [
      'Admin/HOD: in Add News, enter the title and body, and select the category and audience (All / Students / Teachers / Staff).',
      'Pin an important notice — it will stay at the top. If you give a start date, the news will publish and alert automatically on that day; after the expiry date, the news is archived automatically (readers no longer see it, but it stays in the manage list).',
      'An announcement (bell) can also have a start/expiry date — by default it expires automatically after 30 days.',
      'As soon as it is published, students receive an alert notification (for the All/Students audiences).',
      'Archive old news; it can also be deleted.',
    ],
    notes: ['News for Teachers/Staff does not send an alert to students.', 'Urdu text is shown exactly as you write it.'],
  },
  academic: {
    title: 'Academic Setup Guide',
    about: 'Departments, Programmes, Sessions, Semesters, Shifts, Groups, Rooms, Period Templates and Subjects — all records are managed here.',
    steps: [
      'Add or edit records in each tab. A Programme is always created under its Department.',
      'Period Templates: Morning = 6 lectures (Period 1–6), Evening = 3 lectures (Period 7–9), with different Friday timings. Times can be changed from here.',
      'A Group is created for a class (for example Group 1-3, BS-IT 7th Evening).',
      'Before deactivating a record, the system tells you where it is being used.',
      'For a common subject (for example THQ — Translation of Holy Quran), tick "Shared / common subject" in the Subjects tab: a single record can then be offered in every department, with no need to create a separate subject for each department. Tick the programmes it applies to (if none are ticked, it applies to all programmes).',
    ],
    notes: ['There is no delete option — deactivate instead, so the history stays safe.', 'When you change a name, old records update automatically.'],
  },
  settings: {
    title: 'Settings Guide',
    about: 'Attendance policy, minimum attendance, warning for too many lectures, WhatsApp alerts, demo dataset and system health.',
    steps: [
      'Set the Minimum Attendance (75% by default). The Late counts and Leave exclude switches are also here — saving applies them everywhere at once.',
      'Teacher workload warning: beyond this many assignments, the system asks for confirmation (it does not block).',
      'WhatsApp alerts: first get both templates approved in ZapClaw, then enter the API key and switch the toggle ON.',
      'The Demo Dataset card loads/removes the college timetable demo data — removal deletes only the demo records.',
      'Lectures are also generated daily in the background (daily maintenance); opening the timetable screen also tops them up automatically — neither method creates duplicate lectures.',
      'MFA (Two-Factor): switch it ON from the MFA card in Settings — enter your email, an OTP code will arrive in your email, and confirm with that 6-digit code. No authenticator app is needed. At every login, after the password, the OTP will arrive by email. Keep your backup codes safe.',
    ],
    notes: ['Policy changes are written to the change history.', 'Removing demo data does not affect real records.'],
  },
  audit: {
    title: 'Change History Guide',
    about: 'Every important change in the system is recorded here — who did what, and when. This record cannot be deleted or edited.',
    steps: [
      'Use the Type filter to see only one kind of action (for example teaching-assignment-create).',
      'Apply the Actor and date range filters.',
      'Download the filtered log with Download CSV.',
    ],
    notes: ['Passwords and codes are never written to the change history.'],
  },
  cards: {
    title: 'QR ID Cards Guide',
    about: 'Student ID cards — the QR code contains a secret card code along with the College Roll No.',
    steps: [
      'Select a class and the list of students will appear.',
      'Check the card preview, then press the Print / Download button.',
      'If a card is lost, reissue it — you will need to give a reason, and a record will be created.',
    ],
    notes: ['Reissuing disables the old printed copy and any shared screenshot — a new QR code is created.', 'Old printed cards will need to be printed again.', 'Teachers do not have a QR card.'],
  },
  myAttendance: {
    title: 'My Attendance Guide',
    about: 'Your own attendance — overall percentage, subject by subject breakdown and lecture-by-lecture history.',
    steps: [
      'At the top, check your overall percentage and Present/Absent/Total lectures.',
      'In the subject by subject table, attendance for each subject is shown separately.',
      'The history shows the date and status of every lecture. Use the filter to select a date range.',
      'If an entry looks wrong, send a Correction Request for it — the teacher/Admin will decide.',
    ],
    notes: ['With attendance below 75%, you may appear on the short attendance list.', 'Lectures covered by approved leave are not counted in the percentage.'],
  },
  mySubjects: {
    title: 'My Subjects Guide',
    about: 'The subjects assigned to you, grouped by class — from your published timetable entries and old checkbox classes.',
    steps: [
      'Under each class, check its subjects and lecture counts.',
      'Under each subject are the dates and statuses of recent lectures.',
      'If a subject seems to be missing, ask Admin/HOD to create a Teaching Assignment.',
    ],
    notes: ['Only the subjects assigned to you are shown.'],
  },
  myCard: {
    title: 'My QR ID Card Guide',
    about: 'This is your digital ID card. The QR contains your College Roll No. and a secret card code — if the card is reissued, an old screenshot will no longer scan, so print the new card.',
    steps: [
      'In class, the teacher marks attendance by scanning the QR — keep your card with you.',
      'You can Download/Print the card.',
      'If your card is lost, tell your teacher/Admin immediately — they will mark the card as Lost and reissue a new card (new version).',
      'The card status (Active / Lost / Deactivated) and version are shown on this page. A Lost or Deactivated card does not mark attendance when scanned.',
    ],
    notes: ['The QR is not for login — login uses College Roll + password.'],
  },
  myLeave: {
    title: 'Leave Application Guide',
    about: 'Apply for leave online. Your class details are filled in automatically from your profile.',
    steps: [
      'Select the From date, To date and reason, and write the details. Enter the contact number in 03XX-XXXXXXX format.',
      'If you wish, attach a supporting document (such as a medical certificate) — PDF, JPG or PNG, up to 5 MB. Only your teacher and Admin/HOD can view it.',
      'Submit — your teacher/Admin will receive a notification.',
      'Check the status under My Leave Applications: Pending, Approved or Rejected (with remarks).',
      'You can also withdraw a Pending application (Withdraw).',
    ],
    notes: ['You cannot apply again for the same dates while the first application is Pending/Approved.', 'Approved leave does not harm your attendance percentage.'],
  },
  myClasses: {
    title: 'My Classes Guide',
    about: 'Every class you teach — the exact scope (Department, Programme, Session, Semester, Shift, Group), subjects and number of students.',
    steps: [
      'Under each class, its subjects and the number of active students are shown.',
      'A class with the "Legacy scope" chip was assigned by the old checkbox method — it still gives full access.',
      'If a class seems to be missing, ask Admin/HOD to create a Teaching Assignment.',
    ],
    notes: ['Only your own classes are shown.'],
  },
  studentMySubjects: {
    title: 'My Subjects Guide',
    about: 'Your class subjects and their teachers — the subjects Admin/HOD has offered to your class.',
    steps: [
      'Next to each subject are its code, type (Theory/Practical) and the teacher’s name.',
      'A group subject is shown only to that group; "Whole class" is for everyone.',
      'If a subject is missing or no teacher is assigned, tell your teacher/HOD.',
    ],
    notes: ['Attendance for each subject is shown separately in My Attendance.', 'The schedule is in My Timetable.'],
  },
  install: {
    title: 'RollSync App Install Guide (Desktop + Mobile)',
    about: 'The RollSync website itself becomes the app — once installed, you get a window on desktop and a home-screen icon on mobile. Same account, same live data; QR scanning with the camera also works in the app.',
    steps: [
      'The easiest way: open rollsync.malac.pp.ua/download — there is a large Install button and steps for every device, and no login is needed.',
      'Desktop (Windows, Chrome/Edge): open the site and click the "Install App" banner at the bottom — or press the install icon on the right side of the address bar. The app will open in its own window and will also be available in the taskbar/Start.',
      'Android (Chrome): press the "Install App" banner, then confirm Install. The icon will appear on your home screen.',
      'iPhone/iPad (Safari): press the Share button → "Add to Home Screen" → Add. Apple does not show a prompt itself, so these steps have to be done manually.',
      'After installing, your login stays the same — Admin, HOD, Teacher and Student accounts all work as before.',
      'The app updates itself. You do not need to refresh it.',
    ],
    notes: [
      'Internet is required for attendance and data — attendance is not saved offline, and the app will clearly tell you when there is no internet.',
      'If you dismiss the banner, it will not appear again for 7 days; you can install at any time from the browser menu.',
    ],
  },
  account: {
    title: 'My Account Guide',
    about: 'Your profile, assignments, permissions and password change.',
    steps: [
      'My Subjects shows the classes allocated to you in the timetable.',
      'The permission chips show what you are allowed to do.',
      'To change your password, enter your current password and set a new one.',
    ],
    notes: ['Assignments can only be changed by Admin/HOD.'],
  },
};

export function HelpButton({ guide }) {
  const [open, setOpen] = useState(false);
  const modalRef = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  useFocusTrap(modalRef, open, close);
  const g = GUIDES[guide];
  if (!g) return null;
  return (
    <>
      <button type="button" className="btn small ghost help-btn" onClick={() => setOpen(true)}
        aria-label={`Help: ${g.title}`} title={g.title}>? Help</button>
      {open && (
        <div className="help-overlay" role="dialog" aria-modal="true" aria-label={g.title}
          onClick={() => setOpen(false)}>
          <div ref={modalRef} className="help-modal" onClick={(e) => e.stopPropagation()}>
            <div className="help-head">
              <h3 style={{ margin: 0 }}>{g.title}</h3>
              <button type="button" className="btn small ghost" onClick={() => setOpen(false)} aria-label="Close help">✕</button>
            </div>
            <p className="muted">{g.about}</p>
            <h4>How to do it — step by step</h4>
            <ol className="help-steps">
              {g.steps.map((s, i) => <li key={i}>{s}</li>)}
            </ol>
            {g.notes && g.notes.length > 0 && (
              <>
                <h4>Notes / common mistakes</h4>
                <ul className="help-steps">
                  {g.notes.map((s, i) => <li key={i}>{s}</li>)}
                </ul>
              </>
            )}
            <button type="button" className="btn" onClick={() => setOpen(false)}>Got it — Close</button>
          </div>
        </div>
      )}
    </>
  );
}
