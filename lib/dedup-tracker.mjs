#!/usr/bin/env node
/**
 * dedup-tracker.mjs — Remove duplicate entries from applications.md
 *
 * Groups by normalized company + fuzzy role match, or by the same posting
 * (`**URL:**` header of the linked reports), which catches identical generic
 * titles the fuzzy match can't ("Senior Product Manager" twice).
 * Keeps the entry whose report holds a Section G (submitted answers), else the
 * one with highest score. If discarded entry had more advanced status,
 * preserves that status. Outcome columns (applied date, channel, furthest
 * stage, rejection reason) are merged via mergeOutcome so a removed row never
 * takes the stage reached with it.
 *
 * Run: node career-ops/dedup-tracker.mjs [--dry-run]
 *
 * The dedup runs in main(), guarded by an entrypoint check at the bottom, so the
 * pure normalization helpers (normalizeCompany, normalizeRole) can be imported
 * without triggering a dedup pass — lib/detect-reposts.mjs reuses them.
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'fs';
import { pathToFileURL } from 'url';
import { APPLICATIONS_FILE, DATA_DIR, userPath } from './paths.mjs';

// Status advancement order (higher = more advanced in pipeline)
// Aplicado > Rechazado because active application > terminal state;
// Rechazado > Evaluated because a rejection means the candidate applied
const STATUS_RANK = {
  // English canonicals (states.yml labels)
  'skip': 0,
  'discarded': 0,
  'expired': 0,
  'evaluated': 1,
  'rejected': 2,
  'applied': 3,
  'responded': 4,
  'interview': 5,
  'offer': 6,
  // Spanish aliases — kept for backwards compat with existing tracker data
  'no_aplicar': 0,
  'no aplicar': 0,
  'descartado': 0,
  'descartada': 0,
  'evaluada': 1,
  'rechazado': 2,  // Terminal — below active states
  'rechazada': 2,
  'aplicado': 3,
  'respondido': 4,
  'entrevista': 5,
  'oferta': 6,
};

function normalizeCompany(name) {
  return name.toLowerCase()
    .replace(/[()]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

function normalizeRole(role) {
  return role.toLowerCase()
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 /]/g, '')
    .trim();
}

const ROLE_STOPWORDS = new Set([
  'senior', 'junior', 'lead', 'staff', 'principal', 'head', 'chief',
  'manager', 'director', 'associate', 'intern', 'contractor',
  'remote', 'hybrid', 'onsite',
  'engineer', 'engineering',
]);

const LOCATION_STOPWORDS = new Set([
  'tokyo', 'japan', 'london', 'berlin', 'paris', 'singapore',
  'york', 'francisco', 'angeles', 'seattle', 'austin', 'boston',
  'chicago', 'denver', 'toronto', 'amsterdam', 'dublin', 'sydney',
  'remote', 'global', 'emea', 'apac', 'latam',
]);

function roleMatch(a, b) {
  const filterStopwords = (words) =>
    words.filter(w => !ROLE_STOPWORDS.has(w) && !LOCATION_STOPWORDS.has(w));

  const wordsA = filterStopwords(normalizeRole(a).split(/\s+/).filter(w => w.length > 2));
  const wordsB = filterStopwords(normalizeRole(b).split(/\s+/).filter(w => w.length > 2));

  if (wordsA.length === 0 || wordsB.length === 0) return false;

  const overlap = wordsA.filter(w => wordsB.some(wb => wb === w));
  const smaller = Math.min(wordsA.length, wordsB.length);
  const ratio = overlap.length / smaller;

  return overlap.length >= 2 && ratio >= 0.6;
}

// Outcome columns after Notes: cells 10–13 of a split row.
const OUTCOME_START = 10;
const OUTCOME_FIELDS = ['appliedDate', 'channel', 'furthestStage', 'rejectionReason'];
// Order matches templates/states.yml outcome.furthest_stage (furthest last).
const STAGE_RANK = ['none', 'screen', 'assessment', 'hm', 'panel', 'final', 'offer'];

// Keeper's non-empty value wins per field; otherwise the first non-empty one
// from the removed rows. furthestStage takes the furthest stage of the cluster.
function mergeOutcome(keeper, others) {
  const merged = { ...keeper };
  for (const f of OUTCOME_FIELDS) {
    if (!merged[f]) merged[f] = others.map(o => o[f]).find(Boolean) || '';
  }
  for (const o of others) {
    if (STAGE_RANK.indexOf(o.furthestStage) > STAGE_RANK.indexOf(merged.furthestStage)) {
      merged.furthestStage = o.furthestStage;
    }
  }
  return merged;
}

// Posting URL and Section G presence of a row's linked report, if any.
function readReport(reportCell) {
  const m = reportCell.match(/\]\(([^)]+)\)/);
  const path = m && userPath(m[1]);
  if (!path || !existsSync(path)) return { url: null, sectionG: false };
  const text = readFileSync(path, 'utf-8');
  return {
    url: text.match(/^\*\*URL:\*\*\s*(\S+)/m)?.[1] ?? null,
    sectionG: /^## Section G\b/m.test(text),
  };
}

function parseScore(s) {
  const m = s.replace(/\*\*/g, '').match(/([\d.]+)/);
  return m ? parseFloat(m[1]) : 0;
}

function parseAppLine(line) {
  const parts = line.split('|').map(s => s.trim());
  if (parts.length < 9) return null;
  const num = parseInt(parts[1]);
  if (isNaN(num)) return null;
  return {
    num,
    date: parts[2],
    company: parts[3],
    role: parts[4],
    score: parts[5],
    status: parts[6],
    pdf: parts[7],
    report: parts[8],
    notes: parts[9] || '',
    outcome: Object.fromEntries(OUTCOME_FIELDS.map((f, i) => [f, parts[OUTCOME_START + i] ?? ''])),
    raw: line,
  };
}

function main() {
  const APPS_FILE = APPLICATIONS_FILE;
  const DRY_RUN = process.argv.includes('--dry-run');

  // Ensure required directories exist (fresh setup)
  mkdirSync(DATA_DIR, { recursive: true });

  // Read
  if (!existsSync(APPS_FILE)) {
    console.log('No applications.md found. Nothing to dedup.');
    process.exit(0);
  }
  const content = readFileSync(APPS_FILE, 'utf-8');
  const lines = content.split('\n');

  // Parse all entries
  const entries = [];
  const entryLineMap = new Map(); // num → line index

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('|')) continue;
    const app = parseAppLine(lines[i]);
    if (app && app.num > 0) {
      entries.push({ ...app, ...readReport(app.report) });
      entryLineMap.set(app.num, i);
    }
  }

  console.log(`📊 ${entries.length} entries loaded`);

  // Group by company+role
  const groups = new Map();
  for (const entry of entries) {
    const key = normalizeCompany(entry.company);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  // Find duplicates
  let removed = 0;
  const linesToRemove = new Set();

  for (const [company, companyEntries] of groups) {
    if (companyEntries.length < 2) continue;

    // Within same company, find role matches
    const processed = new Set();
    for (let i = 0; i < companyEntries.length; i++) {
      if (processed.has(i)) continue;
      const cluster = [companyEntries[i]];
      processed.add(i);

      for (let j = i + 1; j < companyEntries.length; j++) {
        if (processed.has(j)) continue;
        const a = companyEntries[i], b = companyEntries[j];
        if (roleMatch(a.role, b.role) || (a.url && a.url === b.url)) {
          cluster.push(companyEntries[j]);
          processed.add(j);
        }
      }

      if (cluster.length < 2) continue;

      // Keep the one with Section G, then highest score
      cluster.sort((a, b) => (b.sectionG - a.sectionG) || (parseScore(b.score) - parseScore(a.score)));
      const keeper = cluster[0];

      // Check if any removed entry has more advanced status
      let bestStatusRank = STATUS_RANK[keeper.status.toLowerCase()] || 0;
      let bestStatus = keeper.status;
      for (let k = 1; k < cluster.length; k++) {
        const rank = STATUS_RANK[cluster[k].status.toLowerCase()] || 0;
        if (rank > bestStatusRank) {
          bestStatusRank = rank;
          bestStatus = cluster[k].status;
        }
      }

      const outcome = mergeOutcome(keeper.outcome, cluster.slice(1).map(e => e.outcome));
      const outcomeChanged = OUTCOME_FIELDS.some(f => outcome[f] !== keeper.outcome[f]);

      // Update keeper's status if a removed entry had a more advanced one,
      // and its outcome columns if a removed entry carried outcome data.
      if (bestStatus !== keeper.status || outcomeChanged) {
        const lineIdx = entryLineMap.get(keeper.num);
        if (lineIdx !== undefined) {
          const parts = lines[lineIdx].split('|').map(s => s.trim());
          parts[6] = bestStatus;
          const cells = parts.slice(1, OUTCOME_START).concat(OUTCOME_FIELDS.map(f => outcome[f]));
          lines[lineIdx] = '| ' + cells.join(' | ') + ' |';
          if (bestStatus !== keeper.status) {
            console.log(`  📝 #${keeper.num}: status promoted to "${bestStatus}" (from #${cluster.find(e => e.status === bestStatus)?.num})`);
          }
          if (outcomeChanged) console.log(`  📝 #${keeper.num}: outcome merged from removed duplicates`);
        }
      }

      // Remove duplicates
      for (let k = 1; k < cluster.length; k++) {
        const dup = cluster[k];
        const lineIdx = entryLineMap.get(dup.num);
        if (lineIdx !== undefined) {
          linesToRemove.add(lineIdx);
          removed++;
          console.log(`🗑️  Remove #${dup.num} (${dup.company} — ${dup.role}, ${dup.score}) → kept #${keeper.num} (${keeper.score})`);
        }
      }
    }
  }

  // Remove lines (in reverse order to preserve indices)
  const sortedRemoveIndices = [...linesToRemove].sort((a, b) => b - a);
  for (const idx of sortedRemoveIndices) {
    lines.splice(idx, 1);
  }

  console.log(`\n📊 ${removed} duplicates removed`);

  if (!DRY_RUN && removed > 0) {
    copyFileSync(APPS_FILE, APPS_FILE + '.bak');
    writeFileSync(APPS_FILE, lines.join('\n'));
    console.log('✅ Written to applications.md (backup: applications.md.bak)');
  } else if (DRY_RUN) {
    console.log('(dry-run — no changes written)');
  } else {
    console.log('✅ No duplicates found');
  }
}

export { normalizeCompany, normalizeRole, mergeOutcome };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
