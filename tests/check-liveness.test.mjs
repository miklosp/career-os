import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HEADER =
  "# Applications Tracker\n\n" +
  "| # | Date | Company | Role | Score | Status | PDF | Report | Notes | Applied Date | Channel | Furthest Stage | Rejection Reason |\n" +
  "|---|------|---------|------|-------|--------|-----|--------|-------|--------------|---------|----------------|------------------|\n";

// paths.mjs resolves CAREER_OPS_USER_DIR at import time: set it first.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-liveness-")));
process.env.CAREER_OPS_USER_DIR = dir;
const { runLivenessCheck, expiredUrlKeys } = await import("../lib/check-liveness.mjs");

const URL = (n) => `https://jobs.lever.co/acme/${n}`;
const CLOSED = new Set([URL(1), URL(2), URL(4)]);
const check = async (url) => ({ status: CLOSED.has(url) ? "expired" : "active", url });
const today = new Date().toISOString().slice(0, 10);

function setup() {
  mkdirSync(join(dir, "data/reports"), { recursive: true });
  mkdirSync(join(dir, "data/jds"), { recursive: true });
  for (const n of [1, 2, 3]) {
    writeFileSync(join(dir, `data/reports/00${n}-acme.md`), `**Score:** 4/5\n**ID:** ${n}\n**URL:** ${URL(n)}\n`);
  }
  writeFileSync(join(dir, "data/jds/004-acme.md"), `# Acme\n\n**URL:** ${URL(4)}\n`);
  const r = (n, status, notes) =>
    `| ${n} | 2026-11-01 | Acme | Role ${n} | 4.0/5 | ${status} | ❌ | ${n === 4 ? "" : `[${n}](data/reports/00${n}-acme.md)`} | ${notes} |  |  |  |  |`;
  writeFileSync(
    join(dir, "data/applications.md"),
    HEADER + [r(1, "Evaluated", "good fit"), r(2, "Applied", ""), r(3, "Evaluated", ""), r(4, "Fetched", "")].join("\n") + "\n",
  );
}
const row = (n) =>
  readFileSync(join(dir, "data/applications.md"), "utf8").split("\n").find((l) => l.startsWith(`| ${n} |`));

test("dry run reports closed rows and writes nothing", async () => {
  setup();
  const before = readFileSync(join(dir, "data/applications.md"), "utf8");
  const { stats, closedRows } = await runLivenessCheck({ dryRun: true, check });
  assert.deepEqual(closedRows.map((r) => r.num), ["1", "2", "4"]);
  assert.equal(stats.closedApplied, 1);
  assert.equal(readFileSync(join(dir, "data/applications.md"), "utf8"), before);
});

test("closed pre-apply rows become Expired; applied and live rows are untouched", async () => {
  setup();
  const { stats } = await runLivenessCheck({ check });
  assert.equal(stats.expired, 2);
  assert.match(row(1), new RegExp(`\\| Expired \\| .* \\| good fit; posting closed ${today} \\|`));
  assert.match(row(4), new RegExp(`\\| Expired \\| .* \\| posting closed ${today} \\|`));
  assert.match(row(2), /\| Applied \|/);
  assert.match(row(3), /\| Evaluated \|/);
  assert.equal(row(1).split("|").length, row(3).split("|").length);
});

test("expiredUrlKeys lists the posting URLs of Expired rows only", async () => {
  setup();
  await runLivenessCheck({ check });
  assert.deepEqual([...expiredUrlKeys()].sort(), [URL(1), URL(4)]);
});
