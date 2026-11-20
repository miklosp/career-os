import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGoogleCareersUrl, parseOnlyfyUrl } from "../lib/fetch-jd.mjs";

test("google careers: old and new URL shapes yield the same id", () => {
  const want = { idSlug: "79578135783187142-senior-product-manager", id: "79578135783187142" };
  assert.deepEqual(parseGoogleCareersUrl("https://careers.google.com/jobs/results/79578135783187142-senior-product-manager"), want);
  assert.deepEqual(
    parseGoogleCareersUrl("https://www.google.com/about/careers/applications/jobs/results/79578135783187142-senior-product-manager?loc=DE"),
    want,
  );
  assert.deepEqual(
    parseGoogleCareersUrl("https://www.google.com/about/careers/applications/jobs/results/79578135783187142"),
    { idSlug: "79578135783187142", id: "79578135783187142" },
  );
});

test("google careers: search pages and other google URLs don't match", () => {
  assert.equal(parseGoogleCareersUrl("https://www.google.com/about/careers/applications/jobs/results/?q=pm"), null);
  assert.equal(parseGoogleCareersUrl("https://www.google.com/search?q=jobs/results/123"), null);
});

test("onlyfy: job page, apply form and iframe body yield tenant + handle", () => {
  const want = { tenant: "sovendus", handle: "ao0dcw64yxvpcn2k23lq3qafutjns1" };
  for (const url of [
    "https://sovendus.onlyfy.jobs/application/en/apply/ao0dcw64yxvpcn2k23lq3qafutjns1",
    "https://sovendus.onlyfy.jobs/en/job/ao0dcw64yxvpcn2k23lq3qafutjns1",
    "https://sovendus.onlyfy.jobs/job/ao0dcw64yxvpcn2k23lq3qafutjns1",
    "https://sovendus.onlyfy.jobs/job/show/ao0dcw64yxvpcn2k23lq3qafutjns1/full?lang=en",
  ]) assert.deepEqual(parseOnlyfyUrl(url), want, url);
});

test("onlyfy: tenant root and non-onlyfy hosts don't match", () => {
  assert.equal(parseOnlyfyUrl("https://sovendus.onlyfy.jobs/"), null);
  assert.equal(parseOnlyfyUrl("https://example.com/en/job/ao0dcw64yxvpcn2k23lq3qafutjns1"), null);
});
