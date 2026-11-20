import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// Short `/jobs/{ref}` WTTJ URLs carry no org/slug for the API. They must
// surface as `error` (deferred to a solo agent), never as a blank-company
// `expired` that writes an empty tracker row (#4487/#4488).
test("wttj short /jobs/{ref} URL is an error, not a blank expired", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fetch-wttj-")));
  mkdirSync(join(dir, "data/jds"), { recursive: true });
  writeFileSync(join(dir, "data/applications.md"), "# Applications Tracker\n");
  for (const url of [
    "https://www.welcometothejungle.com/jobs/JAKAL_mwoV9Je",
    "https://app.welcometothejungle.com/jobs/Kwf1RTy6",
  ]) {
    const out = execFileSync("node", ["lib/fetch-jd.mjs", "--dry-run", url], {
      cwd: REPO, env: { ...process.env, CAREER_OPS_USER_DIR: dir }, encoding: "utf8",
    });
    const res = JSON.parse(out.trim().split("\n").pop());
    assert.equal(res.status, "error", url);
    assert.equal(res.handler, "wttj");
  }
});
