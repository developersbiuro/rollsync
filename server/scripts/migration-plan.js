'use strict';

/**
 * Migration + rollback PLAN printer (Phase A items 5/6 prep).
 *
 * Usage:
 *   node scripts/migration-plan.js --file <backup-snapshot.json> [--json]
 *
 * Analyses an exported COPY only and prints the unique-index /
 * lecture-identity plan with its duplicate gates. Executes
 * NOTHING against any database — production migration needs
 * explicit owner approval (see docs/SECURITY-PHASE-A.md).
 */

const fs = require('fs');
const { buildMigrationPlan, formatMigrationPlan } = require('../src/migrationPlan');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}

const file = arg('file');
if (!file) {
  console.error('Usage: node scripts/migration-plan.js --file <backup-snapshot.json> [--json]');
  process.exit(2);
}
if (/\.enc$/i.test(file)) {
  console.error('[migration-plan] Encrypted snapshot — decrypt it with the backup tool into a copy first; refusing to guess.');
  process.exit(2);
}
let input;
try {
  input = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (err) {
  console.error(`[migration-plan] Cannot read ${file}: ${err.message}`);
  process.exit(2);
}
const plan = buildMigrationPlan(input);
console.log(process.argv.includes('--json') ? JSON.stringify(plan, null, 2) : formatMigrationPlan(plan));
process.exit(plan.allIndexesReady && plan.lectureIdentity.safeToMigrate ? 0 : 1);
