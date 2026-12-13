'use strict';

/* Unit tests for the "WhatsApp par bhejein" wa.me helper
   (client/src/whatsapp.js — pure ESM, loaded via dynamic import).
   Owner decision 2026-12-11: official click-to-chat only, message
   goes from the logged-in staff member's own number. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'client', 'src', 'whatsapp.js')).href);

test('whatsapp-button: Pakistani number normalization', async () => {
  const { normalizePkPhone, waMeLink } = await load();
  // All common writings of the same mobile normalize identically.
  for (const raw of ['0303-6253428', '03036253428', '+92 303 6253428', '923036253428', '00923036253428', '3036253428', ' 0303 625 3428 ']) {
    assert.equal(normalizePkPhone(raw), '923036253428', raw);
  }
  // Invalid / landline / junk → '' so the button disables itself.
  for (const raw of ['', null, undefined, '12345', '042-35781234', '0303-625342', '030362534289', 'abcdefghijk', '+1 555 123 4567']) {
    assert.equal(normalizePkPhone(raw), '', String(raw));
  }
  assert.equal(waMeLink('0303-6253428', 'Assalam-o-Alaikum'), 'https://wa.me/923036253428?text=Assalam-o-Alaikum');
  assert.equal(waMeLink('0303-6253428', ''), 'https://wa.me/923036253428');
  assert.equal(waMeLink('junk', 'hi'), '');
  // Message is URL-encoded (spaces, %, newlines survive the round trip).
  const link = waMeLink('03036253428', 'attendance 60% hai\n— Sir');
  assert.equal(decodeURIComponent(link.split('?text=')[1]), 'attendance 60% hai\n— Sir');
});

test('whatsapp-button: prefilled English messages', async () => {
  const { shortageMessage, contactMessage, leaveMessage } = await load();
  const shortage = shortageMessage({ studentName: 'Ali Raza', percentage: 62.5, threshold: 75, sender: 'Prof. Khalid' });
  assert.match(shortage, /Ali Raza/);
  assert.match(shortage, /62\.5%/);
  assert.match(shortage, /75%/);
  assert.match(shortage, /Prof\. Khalid/);
  const contact = contactMessage({ studentName: 'Ali Raza', sender: 'Ayesha Khan' });
  assert.match(contact, /Ali Raza/);
  assert.match(contact, /Ayesha Khan/);
  const approved = leaveMessage({ studentName: 'Ali Raza', status: 'Approved', fromDate: '2026-12-14', toDate: '2026-12-16', sender: 'Prof. Khalid' });
  assert.match(approved, /has been approved/);
  assert.match(approved, /2026-12-14/);
  const rejected = leaveMessage({ studentName: 'Ali Raza', status: 'Rejected', fromDate: '2026-12-14', toDate: '2026-12-16', sender: '' });
  assert.match(rejected, /could not be approved/);
  // No sensitive fields ever ride along.
  for (const m of [shortage, contact, approved, rejected]) {
    assert.doesNotMatch(m, /GC Roll|password|code/i);
  }
});

test('whatsapp-button: sender name + role in every message (owner 2026-12-12)', async () => {
  const { senderLabel, attendanceMessage, absentMessage } = await load();
  assert.equal(senderLabel({ type: 'admin', admin: { name: 'Prof. Khalid', role: 'hod' } }), 'Prof. Khalid (HOD)');
  assert.equal(senderLabel({ type: 'admin', admin: { name: 'Muhammad Abdullah', role: 'super' } }), 'Muhammad Abdullah (Super Admin)');
  assert.equal(senderLabel({ type: 'admin', admin: { name: 'Admin' } }), 'Admin (Super Admin)');
  assert.equal(senderLabel({ type: 'teacher', teacher: { name: 'Ayesha Khan' } }), 'Ayesha Khan (Teacher)');
  assert.equal(senderLabel(null), '');
  assert.equal(senderLabel({ type: 'student', student: { name: 'Ali' } }), '');
  const att = attendanceMessage({ studentName: 'Ali Raza', percentage: 83.6, threshold: 75, sender: 'Prof. Khalid (HOD)' });
  assert.match(att, /Ali Raza/); assert.match(att, /83\.6%/); assert.match(att, /75%/);
  assert.match(att, /Prof\. Khalid \(HOD\), Govt\. Graduate College Samanabad/);
  const abs = absentMessage({ studentName: 'Ali Raza', subject: 'ICT', date: '2026-12-12', sender: 'Ayesha Khan (Teacher)' });
  assert.match(abs, /absent/); assert.match(abs, /ICT/); assert.match(abs, /Ayesha Khan \(Teacher\)/);
});
