'use strict';

/**
 * Read-only duplicate audit (Phase A item 5 prep).
 *
 * Usage:
 *   node scripts/duplicate-audit.js --file <backup-snapshot.json>
 *   node scripts/duplicate-audit.js --file <export.json> --json
 *
 * Reads an exported COPY only (backup snapshot from
 * ~/workspace/rollsync-backups or any {students,teachers,...}
 * export). Never connects to a database, never writes.
 * Exit code 0 = no blocking duplicates, 1 = blocking duplicates,
 * 2 = usage/read error. Encrypted (.json.enc) snapshots: decrypt
 * with the backup tool first — this script refuses them plainly.
 */

const fs = require('fs');
const { auditDuplicates, formatAuditReport } = require('../src/duplicateAudit');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}

const file = arg('file');
if (!file) {
  console.error('Usage: node scripts/duplicate-audit.js --file <backup-snapshot.json> [--json]');
  process.exit(2);
}
if (/\.enc$/i.test(file)) {
  console.error('[duplicate-audit] Encrypted snapshot — decrypt it with the backup tool (ROLLSYNC_BACKUP_PASSPHRASE) into a copy first; refusing to guess.');
  process.exit(2);
}
let input;
try {
  input = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (err) {
  console.error(`[duplicate-audit] Cannot read ${file}: ${err.message}`);
  process.exit(2);
}
const report = auditDuplicates(input);
console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatAuditReport(report));
process.exit(report.ok ? 0 : 1);
