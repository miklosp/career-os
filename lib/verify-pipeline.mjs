#!/usr/bin/env node
/**
 * verify-pipeline.mjs — Health check for career-ops pipeline integrity
 *
 * Checks:
 * 1. All statuses are canonical (per states.yml)
 * 2. No duplicate company+role entries
 * 3. All report links point to existing files
 * 4. Scores match format X.XX/5 or N/A or DUP
 * 5. All rows have proper pipe-delimited format
 * 6. No pending TSVs in tracker-additions/ (only in merged/ or archived/)
 * 7. states.yml canonical IDs for cross-system consistency
 * 9. Outcome columns (applied date, channel, furthest stage) hold valid values
 * 10. No report ends in a leaked `</content>` line (a Write-tool artifact of
 *     the eval agents); --fix strips it
 *
 * Run: node career-ops/verify-pipeline.mjs [--fix]
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import yaml from 'js-yaml';
import { APPLICATIONS_FILE, DATA_DIR, REPORTS_DIR as USER_REPORTS_DIR, TRACKER_ADDITIONS_DIR, userPath } from './paths.mjs';

const CAREER_OPS = dirname(dirname(fileURLToPath(import.meta.url)));
const APPS_FILE = APPLICATIONS_FILE;
const ADDITIONS_DIR = TRACKER_ADDITIONS_DIR;
const REPORTS_DIR = USER_REPORTS_DIR;
const STATES_FILE = existsSync(join(CAREER_OPS, 'templates/states.yml'))
  ? join(CAREER_OPS, 'templates/states.yml')
  : join(CAREER_OPS, 'states.yml');

// Ensure required directories exist (fresh setup)
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(REPORTS_DIR, { recursive: true });

// Load canonical states + aliases from the single source of truth.
const statesDoc = yaml.load(readFileSync(STATES_FILE, 'utf-8'));
const CANONICAL_STATUSES = (statesDoc.states || []).map(s => s.id.toLowerCase());
const ALIASES = {};
for (const s of statesDoc.states || []) {
  for (const alias of s.aliases || []) {
    ALIASES[alias.toLowerCase()] = s.id.toLowerCase();
  }
}
const CHANNELS = statesDoc.outcome?.channel || [];
const STAGES = statesDoc.outcome?.furthest_stage || [];

let errors = 0;
let warnings = 0;

function error(msg) { console.log(`❌ ${msg}`); errors++; }
function warn(msg) { console.log(`⚠️  ${msg}`); warnings++; }
function ok(msg) { console.log(`✅ ${msg}`); }

// --- Read applications.md ---
if (!existsSync(APPS_FILE)) {
  console.log('\n📊 No applications.md found. This is normal for a fresh setup.');
  console.log('   The file will be created when you evaluate your first offer.\n');
  process.exit(0);
}
const content = readFileSync(APPS_FILE, 'utf-8');
const lines = content.split('\n');

const entries = [];
for (const line of lines) {
  if (!line.startsWith('|')) continue;
  const parts = line.split('|').map(s => s.trim());
  if (parts.length < 9) continue;
  const num = parseInt(parts[1]);
  if (isNaN(num)) continue;
  entries.push({
    num, date: parts[2], company: parts[3], role: parts[4],
    score: parts[5], status: parts[6], pdf: parts[7], report: parts[8],
    notes: parts[9] || '',
    appliedDate: parts[10] || '', channel: parts[11] || '', stage: parts[12] || '',
  });
}

console.log(`\n📊 Checking ${entries.length} entries in applications.md\n`);

// --- Check 1: Canonical statuses ---
let badStatuses = 0;
for (const e of entries) {
  const clean = e.status.replace(/\*\*/g, '').trim().toLowerCase();
  // Strip trailing dates
  const statusOnly = clean.replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '').trim();

  if (!CANONICAL_STATUSES.includes(statusOnly) && !ALIASES[statusOnly]) {
    error(`#${e.num}: Non-canonical status "${e.status}"`);
    badStatuses++;
  }

  // Check for markdown bold in status
  if (e.status.includes('**')) {
    error(`#${e.num}: Status contains markdown bold: "${e.status}"`);
    badStatuses++;
  }

  // Check for dates in status
  if (/\d{4}-\d{2}-\d{2}/.test(e.status)) {
    error(`#${e.num}: Status contains date: "${e.status}" — dates go in date column`);
    badStatuses++;
  }
}
if (badStatuses === 0) ok('All statuses are canonical');

// --- Check 2: Duplicates ---
const companyRoleMap = new Map();
let dupes = 0;
for (const e of entries) {
  const key = e.company.toLowerCase().replace(/[^a-z0-9]/g, '') + '::' +
    e.role.toLowerCase().replace(/[^a-z0-9 ]/g, '');
  if (!companyRoleMap.has(key)) companyRoleMap.set(key, []);
  companyRoleMap.get(key).push(e);
}
for (const [key, group] of companyRoleMap) {
  if (group.length > 1) {
    warn(`Possible duplicates: ${group.map(e => `#${e.num}`).join(', ')} (${group[0].company} — ${group[0].role})`);
    dupes++;
  }
}
if (dupes === 0) ok('No exact duplicates found');

// --- Check 3: Report links ---
let brokenReports = 0;
for (const e of entries) {
  const match = e.report.match(/\]\(([^)]+)\)/);
  if (!match) continue;
  const reportPath = userPath(match[1]);
  if (!existsSync(reportPath)) {
    error(`#${e.num}: Report not found: ${match[1]}`);
    brokenReports++;
  }
}
if (brokenReports === 0) ok('All report links valid');

// --- Check 10: Leaked </content> tag at the end of reports ---
const LEAKED_TAG = /\n<\/content>\s*$/;
const FIX = process.argv.includes('--fix');
let leaked = 0;
for (const f of readdirSync(REPORTS_DIR).filter(f => f.endsWith('.md'))) {
  const path = join(REPORTS_DIR, f);
  const text = readFileSync(path, 'utf-8');
  if (!LEAKED_TAG.test(text)) continue;
  if (FIX) {
    writeFileSync(path, text.replace(LEAKED_TAG, '\n'));
    ok(`Stripped </content> from ${f}`);
  } else {
    error(`${f}: ends in a leaked </content> line — run with --fix`);
    leaked++;
  }
}
if (leaked === 0) ok('No leaked </content> tags in reports');

// --- Check 4: Score format ---
let badScores = 0;
const noScoreStatuses = new Set(['fetched', 'skipped-location', 'discarded', 'expired']);
for (const e of entries) {
  const s = e.score.replace(/\*\*/g, '').trim();
  const status = (e.status || '').toLowerCase().trim();
  // Rows with Fetched / Skipped-Location statuses are allowed to have an empty
  // or placeholder score — they haven't been scored yet.
  if ((s === '' || s === '-') && noScoreStatuses.has(status)) continue;
  if (!/^\d+\.?\d*\/5$/.test(s) && s !== 'N/A' && s !== 'DUP') {
    error(`#${e.num}: Invalid score format: "${e.score}"`);
    badScores++;
  }
}
if (badScores === 0) ok('All scores valid');

// --- Check 5: Row format ---
let badRows = 0;
for (const line of lines) {
  if (!line.startsWith('|')) continue;
  if (line.includes('---') || line.includes('Empresa')) continue;
  const parts = line.split('|');
  // 13 columns → 15 parts (empty before the leading and after the trailing pipe).
  // A stray pipe in a cell shifts every column after it.
  if (parts.length !== 15) {
    error(`Row with ${parts.length - 2} columns (expected 13): ${line.substring(0, 80)}...`);
    badRows++;
  }
}
if (badRows === 0) ok('All rows properly formatted');

// --- Check 6: Pending TSVs ---
let pendingTsvs = 0;
if (existsSync(ADDITIONS_DIR)) {
  const files = readdirSync(ADDITIONS_DIR).filter(f => f.endsWith('.tsv'));
  pendingTsvs = files.length;
  if (pendingTsvs > 0) {
    warn(`${pendingTsvs} pending TSVs in tracker-additions/ (not merged)`);
  }
}
if (pendingTsvs === 0) ok('No pending TSVs');

// --- Check 7: Bold in scores ---
let boldScores = 0;
for (const e of entries) {
  if (e.score.includes('**')) {
    warn(`#${e.num}: Score has markdown bold: "${e.score}"`);
    boldScores++;
  }
}
if (boldScores === 0) ok('No bold in scores');

// --- Check 8: ATS registry integrity (every handler name resolves) ---
// Regression guard: a registry entry whose `handler` is not a real handler in
// fetch-jd.mjs is silently skipped by resolveHandler — the host then re-falls
// back to the costly LLM _fetch.md path on every hit instead of the learned
// zero-token path. Assert each learned handler exists in the builtin set.
try {
  const list = JSON.parse(
    execSync('node lib/fetch-jd.mjs --list', { cwd: CAREER_OPS, encoding: 'utf-8' }),
  );
  const builtin = new Set(list.builtinHandlers || []);
  const dead = (list.registry || []).filter(e => !builtin.has(e.handler));
  if (dead.length) {
    for (const e of dead) {
      error(`Registry "${e.match}" → unknown handler "${e.handler}" (won't resolve; falls back to LLM). Known: ${[...builtin].join(', ')}`);
    }
  } else {
    ok(`ATS registry: all ${(list.registry || []).length} entries map to a real handler`);
  }
} catch (e) {
  warn(`ATS registry check skipped: ${e.message}`);
}

// --- Check 9: Outcome columns ---
let badOutcomes = 0;
for (const e of entries) {
  if (e.appliedDate && !/^\d{4}-\d{2}-\d{2}$/.test(e.appliedDate)) {
    error(`#${e.num}: Applied Date "${e.appliedDate}" is not YYYY-MM-DD`);
    badOutcomes++;
  }
  if (e.channel && !CHANNELS.includes(e.channel)) {
    error(`#${e.num}: Channel "${e.channel}" not in states.yml outcome.channel (${CHANNELS.join(', ')})`);
    badOutcomes++;
  }
  if (e.stage && !STAGES.includes(e.stage)) {
    error(`#${e.num}: Furthest Stage "${e.stage}" not in states.yml outcome.furthest_stage (${STAGES.join(', ')})`);
    badOutcomes++;
  }
}
if (badOutcomes === 0) ok('All outcome columns valid');

// --- Summary ---
console.log('\n' + '='.repeat(50));
console.log(`📊 Pipeline Health: ${errors} errors, ${warnings} warnings`);
if (errors === 0 && warnings === 0) {
  console.log('🟢 Pipeline is clean!');
} else if (errors === 0) {
  console.log('🟡 Pipeline OK with warnings');
} else {
  console.log('🔴 Pipeline has errors — fix before proceeding');
}

process.exit(errors > 0 ? 1 : 0);
