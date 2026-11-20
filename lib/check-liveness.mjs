#!/usr/bin/env node

/**
 * check-liveness.mjs — Zero-token liveness sweep over the open pipeline.
 *
 * For every applications.md row still in play, re-checks its posting URL via
 * fetch-jd.mjs's checkLiveness() (same per-ATS handlers as the fetch path:
 * API flags, board-list membership, HTTP 404/410).
 *
 *   Fetched / Evaluated            closed → Status `Expired`, Notes gets
 *                                  "posting closed YYYY-MM-DD" appended.
 *                                  scan.mjs reopens an Expired row when its
 *                                  exact URL shows up live on a board again
 *                                  (expiredUrlKeys).
 *   Applied / Responded / Interview closed → reported only (a closed posting
 *                                  is not a rejection; status untouched).
 *
 * Only an `expired` verdict acts. `active` from an HTML-scrape handler (xh,
 * …) just means the page loaded, so it is never treated as proof of life, but
 * it is never acted on either. Skipped without a network call: rows with no
 * resolvable URL, `unknown-host`, and Firecrawl-backed handlers (`paid`).
 *
 * URL per row: the linked report's `**URL:**` header, else the JD file's
 * (`data/jds/{NUM}-*.md`). LinkedIn URLs go through Voyager (needs
 * LINKEDIN_LI_AT + LINKEDIN_JSESSIONID), serially with the scan's pacing;
 * the first cookie error stops further LinkedIn checks this run.
 *
 * Usage:
 *   node lib/check-liveness.mjs              # check + update applications.md
 *   node lib/check-liveness.mjs --dry-run    # check + report, write nothing
 *   node lib/check-liveness.mjs --company X  # only rows whose company matches
 *
 * Also called by scan.mjs as its liveness level (runLivenessCheck).
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { checkLiveness, urlKey } from './fetch-jd.mjs';
import { APPLICATIONS_FILE, JDS_DIR, userPath } from './paths.mjs';

const EXPIRE_ON_CLOSE = new Set(['Fetched', 'Evaluated']);
const REPORT_ON_CLOSE = new Set(['Applied', 'Responded', 'Interview']);
const CONCURRENCY = 5;
const LINKEDIN_DELAY_MS = 1500;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function readUrl(path) {
  if (!path || !existsSync(path)) return null;
  return readFileSync(path, 'utf-8').match(/^\*\*URL:\*\*\s*(\S+)/m)?.[1] ?? null;
}

function rowUrl(num, reportCell, jdFiles) {
  const link = reportCell.match(/\]\(([^)]+)\)/)?.[1];
  const fromReport = link && readUrl(userPath(link));
  if (fromReport) return fromReport;
  const prefix = `${String(num).padStart(3, '0')}-`;
  const jd = jdFiles.find(f => f.startsWith(prefix));
  return jd ? readUrl(join(JDS_DIR, jd)) : null;
}

function parseRow(line) {
  const parts = line.split('|').map(s => s.trim());
  if (parts.length < 10 || !/^\d+$/.test(parts[1])) return null;
  return { num: parts[1], company: parts[3], role: parts[4], status: parts[6], report: parts[8] };
}

export async function runLivenessCheck({
  dryRun = false, company = null, log = () => {}, check = checkLiveness,
} = {}) {
  const stats = {
    checked: 0, active: 0, closed: 0, expired: 0, closedApplied: 0,
    noUrl: 0, unknownHost: 0, paid: 0, errors: 0, linkedinStopped: null,
  };
  const closedRows = [];
  if (!existsSync(APPLICATIONS_FILE)) return { stats, closedRows };

  const jdFiles = existsSync(JDS_DIR) ? readdirSync(JDS_DIR) : [];
  const rows = readFileSync(APPLICATIONS_FILE, 'utf-8').split('\n')
    .map(parseRow)
    .filter(r => r && (EXPIRE_ON_CLOSE.has(r.status) || REPORT_ON_CLOSE.has(r.status)))
    .filter(r => !company || r.company.toLowerCase().includes(company))
    .map(r => ({ ...r, url: rowUrl(r.num, r.report, jdFiles) }));

  const tally = (row, res) => {
    if (res.status === 'expired') {
      stats.checked++; stats.closed++;
      closedRows.push(row);
      log(`closed: #${row.num} ${row.company} | ${row.role} (${row.status})`);
    } else if (res.status === 'active') { stats.checked++; stats.active++; }
    else if (res.status === 'unknown-host') stats.unknownHost++;
    else if (res.status === 'paid') stats.paid++;
    else { stats.errors++; log(`error: #${row.num} ${res.url}: ${res.reason}`); }
  };

  const withUrl = rows.filter(r => r.url);
  stats.noUrl = rows.length - withUrl.length;
  const isLinkedIn = r => /linkedin\.com\/jobs\//.test(r.url);

  // Non-LinkedIn: bounded parallel.
  const queue = withUrl.filter(r => !isLinkedIn(r));
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let r; (r = queue.shift());) tally(r, await check(r.url));
  }));

  // LinkedIn: serial + paced (Voyager is authed and ToS-sensitive).
  for (const r of withUrl.filter(isLinkedIn)) {
    if (stats.linkedinStopped) { stats.errors++; continue; }
    const res = await check(r.url);
    if (res.status === 'error' && /LINKEDIN_LI_AT/.test(res.reason || '')) {
      stats.linkedinStopped = res.reason;
    }
    tally(r, res);
    await sleep(LINKEDIN_DELAY_MS);
  }

  const toExpire = closedRows.filter(r => EXPIRE_ON_CLOSE.has(r.status));
  stats.closedApplied = closedRows.length - toExpire.length;

  if (!dryRun && toExpire.length) {
    // Re-read: the sweep takes a while and the user may have edited rows.
    const date = new Date().toISOString().slice(0, 10);
    const byNum = new Map(toExpire.map(r => [r.num, r]));
    const lines = readFileSync(APPLICATIONS_FILE, 'utf-8').split('\n').map(line => {
      const row = parseRow(line);
      if (!row || byNum.get(row.num)?.status !== row.status) return line;
      const cells = line.split('|');
      cells[6] = ' Expired ';
      const note = cells[9].trim();
      cells[9] = ` ${note ? `${note}; ` : ''}posting closed ${date} `;
      stats.expired++;
      return cells.join('|');
    });
    writeFileSync(APPLICATIONS_FILE, lines.join('\n'));
  }

  return { stats, closedRows };
}

/** urlKeys of every Expired row's posting URL — scan.mjs re-dispatches these when seen live. */
export function expiredUrlKeys() {
  if (!existsSync(APPLICATIONS_FILE)) return new Set();
  const jdFiles = existsSync(JDS_DIR) ? readdirSync(JDS_DIR) : [];
  return new Set(readFileSync(APPLICATIONS_FILE, 'utf-8').split('\n')
    .map(parseRow)
    .filter(r => r?.status === 'Expired')
    .map(r => urlKey(rowUrl(r.num, r.report, jdFiles)))
    .filter(Boolean));
}

export function printLivenessSummary({ stats, closedRows }, { dryRun = false } = {}) {
  console.log(
    `Liveness (pipeline):   ${stats.checked} checked, ${stats.active} active, ${stats.closed} closed`,
  );
  const expired = dryRun ? closedRows.length - stats.closedApplied : stats.expired;
  console.log(`  Expired:             ${expired} Fetched/Evaluated rows${dryRun ? ' (dry run — not written)' : ''}`);
  console.log(`  Closed after apply:  ${stats.closedApplied} (reported only, status untouched)`);
  console.log(
    `  Not checked:         ${stats.noUrl} no URL, ${stats.unknownHost} unknown host, ${stats.paid} paid handler, ${stats.errors} errors`,
  );
  if (stats.linkedinStopped) console.log(`  ⚠ LinkedIn checks stopped: ${stats.linkedinStopped}`);
  if (closedRows.length) {
    console.log('\nClosed postings:');
    for (const r of closedRows) {
      const action = EXPIRE_ON_CLOSE.has(r.status) ? '→ Expired' : `(still ${r.status})`;
      console.log(`  - #${r.num} ${r.company} | ${r.role} ${action}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const ci = args.indexOf('--company');
  const company = ci !== -1 ? args[ci + 1]?.toLowerCase() : null;
  const result = await runLivenessCheck({
    dryRun, company, log: (...a) => console.error('[liveness]', ...a),
  });
  printLivenessSummary(result, { dryRun });
}
