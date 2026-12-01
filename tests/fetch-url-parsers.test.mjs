import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseGoogleCareersUrl, parseOnlyfyUrl, parseTeamtailorUrl, parseAshbyUrl,
} from "../lib/fetch-jd.mjs";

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

test("teamtailor: tenant host, locale path and custom career domains yield the job slug", () => {
  for (const [url, slug] of [
    ["https://acme.teamtailor.com/jobs/8772415-head-of-product", "8772415-head-of-product"],
    ["https://schibsted.teamtailor.com/sv/jobs/8772415-head-of-product-svenska-dagbladet", "8772415-head-of-product-svenska-dagbladet"],
    ["https://careers.paligo.net/jobs/8761733-senior-product-manager-nexus", "8761733-senior-product-manager-nexus"],
    ["https://careers.pasqal.com/fr/jobs/8813446-senior-product-manager-energy-x-f-m", "8813446-senior-product-manager-energy-x-f-m"],
  ]) assert.equal(parseTeamtailorUrl(url)?.slug, slug, url);
});

test("teamtailor: non-Teamtailor job paths don't match", () => {
  assert.equal(parseTeamtailorUrl("https://careers.evokeplc.com/en/jobs/42055/senior-product-manager"), null);
  assert.equal(parseTeamtailorUrl("https://careers.google.com/jobs/results/79578135783187142-senior-product-manager"), null);
  assert.equal(parseTeamtailorUrl("https://careers.se.com/jobs/139683?lang=en-us"), null);
  assert.equal(parseTeamtailorUrl("https://dswiss.careers.hibob.com/jobs/68294194-c573-4630-9cc8-d07304e7422e"), null);
  assert.equal(parseTeamtailorUrl("https://talent.sage.hr/jobs/52603971-e8d3-4d94-b859-9b9792c6d0fa/Linkedin"), null);
});

test("ashby: path id and ashby_jid query on the board yield org + id", () => {
  const id = "17be72a3-184d-4abc-aa2f-3bb717719249";
  assert.deepEqual(parseAshbyUrl(`https://jobs.ashbyhq.com/APEXX/${id}`), { org: "APEXX", id });
  assert.deepEqual(parseAshbyUrl(`https://jobs.ashbyhq.com/APEXX?ashby_jid=${id}`), { org: "APEXX", id });
  assert.deepEqual(parseAshbyUrl(`https://jobs.ashbyhq.com/APEXX/?utm_source=x&ashby_jid=${id}`), { org: "APEXX", id });
  assert.equal(parseAshbyUrl(`https://www.getyourguide.careers/?ashby_jid=${id}`), null);
});
