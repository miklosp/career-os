# Mode: tailor — Interactive per-application CV

Turns per-application CV production into a guided loop: criteria → elicit the
missing evidence from the user → generate → walk the review → PDF → hand off to
`apply`. Runs standalone via `/career-ops tailor {NUM | company | URL}`, and is
the step `apply` points you to when a role has no reviewed CV yet. This is the
**user-triggered** CV-personalization path (CLAUDE.md: CV personalization is
never part of the background pipeline). Often runs inside a cmux workspace
launched from the dashboard `t` key.

The provenance contract is CLAUDE.md → **CV Generation → Fact-Check**: this
session drafts the CV under the `[src: id]` closed-world contract, a
deterministic finalize + validator checks it, and two independent reviewers
(ATS simulation + cross-family fact-check, one merged review JSON) review it.
This mode is the drafter and orchestrates the scripts and the human decisions
between them. Two rules carry the whole flow: **never
auto-revise from reviewer output** (the user applies fixes, the reviewer only
surfaces), and **fixes are edits, not regenerations** — regenerate only on an
explicit user request, at most once.

## Step 0 — Resolve & gate

Resolve the argument to a single **NUM**, then locate:

- **JD** — glob `user/data/jds/{NUM}-*.md`.
- **Report** — newest `user/data/reports/{NUM}-*.md` by mtime.
- **Row** — the `| {NUM} |` line in `user/data/applications.md` (company, role, score, status, PDF cell).

A URL resolves by matching the report/JD `**URL:**` header or the applications.md
row; a company name resolves by matching the row. If NUM is ambiguous, ask.

Gate before doing any work:

- **No report** → stop. This mode tailors against an evaluation; there is none.
  Point the user at the eval pipeline: `/career-ops {url}`.
- **Status `Applied` / `Discarded` / `Expired` / `SKIP`** → surface it and stop, unless the
  user explicitly overrides ("do it anyway").
- **Score below 4.0/5** → per CLAUDE.md Ethical Use, recommend against applying
  and say why. Proceed only on a stated override.

## Step 1 — Criteria backfill (legacy reports only)

If the report already has a `### Criteria` section, skip this step. If it has the
legacy `### Extracted Keywords` section instead, distill **Block A** into a
Criteria ledger per the spec in `modes/_eval.md` → **### Criteria** (matches →
`[evidenced] … — [src: id]`, gaps → `[gap]`) and replace the Extracted Keywords
section in the report file **in place**. Block A only — **zero WebSearch**.

## Step 2 — Gap elicitation (one batched round)

Read the `[gap]` criteria from the report. Ask **one** `AskUserQuestion`
(`multiSelect`): "Which of these do you actually have evidence for?", listing the
gaps as options plus a final **None, keep all as gaps** option (**max 4 options
per call**, so at most 3 gaps per call; a further call only if there are more).
An empty answer also means none. For each gap the user selects, let them dictate the evidence
conversationally, then:

1. **Append** to `user/config/notes.yml` (schema: header of
   `user-template/config/notes.yml`) a `{claim, supporting_detail, source_type: "elicited", confirmed: true}` entry.
   Note ids are positional (`n1`, `n2`, … in list order) and the generator cites
   them by position — **append only, never reorder**, so existing ids stay stable.
2. **Update the report Criteria line** for that gap: `[gap]` → `[evidenced] … —
   [src: n#]` with the new note's id. Match the report's existing ` — [src: …]`
   format (this is internal data, not candidate-facing text).

Unselected gaps are accepted as-is and stay `[gap]` — the CV must not claim them.
If dictated evidence is a full STAR-shaped story, offer
`/career-ops storybank add` — but the default sink is `notes.yml`; the story bank
stays small and curated.

## Step 3 — Draft & finalize

**3a. Load every input in one call:**

```bash
node lib/cv-draft.mjs context {NUM}
```

It prints the JD / report paths, the **draft path** to write
(`user/output/customized-cvs/{NUM}-{slug}-cv-draft.md`; the slug is derived from
the JD heading), the finalize command, a stale-report warning if the JD is newer
than the report, and `lib/prompts/ats-prompt.md` with every input filled in
(id-annotated CV, the report incl. notes added in Step 2, story bank, notes with
`n#` ids, writing standards, JD). Don't re-read those files.

**3b. Draft.** Follow the printed contract exactly: it is the generator prompt,
and you are the generator. Write the three-part output (CV markdown with
`[src: id]` on every bullet and a composite `[src: …]` ending the Summary,
then `<bridges>` JSON, then `<gaps>` JSON) to the draft path with **Write**.
No commentary in the file. Copy role and sub-entry headings verbatim from the
source CV: finalize matches them against `cv.json` and projects the dates,
meta lines, and descriptions itself.

**3c. Finalize:**

```bash
node lib/cv-draft.mjs finalize user/output/customized-cvs/{NUM}-{slug}-cv-draft.md
```

- **Exit 0** → it printed the `-cv.md` and `-trace.json` paths and deleted the
  draft; use that `.md` path downstream. Soft flags it prints are for the reviewer, not blockers.
- **Non-zero** → nothing was written. Show the user the printed
  `<failed_constraints>` (or unmatched-heading) findings, fix each in the draft
  the way the block says (cite the right existing id, rephrase to what the cited
  source supports, split, cut, or move the claim to `<bridges>`/`<gaps>`), tell
  the user what you changed, and rerun finalize. Repeat until it passes. Never
  invent an id or weaken the contract to get past the validator.

Finalize overwrites `{NUM}-{slug}-cv.md`, so it belongs to this step only: once
Step 4 has run, CV changes are Edit-tool splices on the `.md`.

## Step 4 — Review

```bash
node lib/cv-fact-check.mjs --review-only user/output/customized-cvs/{NUM}-{slug}-cv.md
```

Then read `user/output/customized-cvs/{NUM}-{slug}-cv-review.json`. It carries
`findings` (each `{severity, generated_text, replacement, source_type,
unusable}`) and `simulation` (`criteria` with per-criterion `expected`/`verdict`,
plus Node-computed `deviations`, each `{type, criterion}`).

## Step 5 — Walkthrough (AskUserQuestion)

Findings first, ordered **fabricated → stretched → bridge**, batched **≤4 per
`AskUserQuestion` call**. Per finding, options like **Apply fix** / **Keep
as-is** (the built-in **Other** covers a custom rewrite); put the
`generated_text`, the issue, and the proposed `replacement` in the option
descriptions so the user decides from the file, not from memory.

- **Apply** an accepted fix with the **Edit** tool on the CV `.md`: an exact
  `generated_text` → `replacement` splice. In any text you hand-write (a custom
  rewrite), use plain-ASCII punctuation — no em/en-dashes, smart quotes, or `…`
  (`modes/_writing.md` §5; nothing normalizes these edits on this path).
- A finding flagged **`unusable: true`** cannot be spliced (its quote is not in
  the CV). Surface it for a hand edit of the affected section instead.

Then work the simulation `deviations`:

- **`overclaim`** (a `[gap]` criterion the ATS reads as *Met*) — treat with
  **fabrication** severity: rewrite the offending CV text so the gap is no longer
  claimed.
- **`uncertain_evidence`** (an `[evidenced]` criterion the ATS reads as
  *Uncertain*) — an elicitation opportunity: "the ATS would read {criterion} as
  Uncertain; do you have a concrete number or artifact?" Dictated evidence →
  `notes.yml` + report Criteria update, **same rules as Step 2**.
- **`lost_evidence`** (an `[evidenced]` criterion the ATS reads as *does not
  meet*) — the evidence exists in the ledger's cited source but the generated
  CV dropped or buried it. Propose a direct edit that puts it back: strengthen
  the relevant bullet with the cited source's specifics (closed-world — only
  what the `[src:]` id actually says), get a yes, splice with Edit.

## Step 6 — Fold new evidence in by editing, not regenerating

Notes added in Steps 2 or 5 land in the CV as **direct edits** — tailoring is
mostly editing and shuffling bullets, and a full regeneration re-rolls every
other line, risking new leaks in text the user already reviewed. For each new
`n#`: propose the minimal bullet edit (or Summary tweak) that claims exactly
what the note supports, get a yes, splice with Edit. Plain-ASCII punctuation,
same as Step 5.

Redraft (Step 3 → Step 4 again) **only if the user explicitly asks** — the
escape hatch for when the ledger changed so much the CV's whole shape is wrong.
Rerun `context` first so the new notes are in the inputs. Then walk only the
**new** findings (diff against already-actioned ones by `generated_text`), and
never redraft a second time.

## Step 7 — PDF & close out

Render (a4 default; `--format letter` only for US-market roles):

```bash
uv run --project . render-cv-pdf.py \
  --in  user/output/customized-cvs/{NUM}-{slug}-cv.md \
  --out user/output/customized-cvs/{NUM}-{slug}-cv.pdf \
  --css style/cv-template.css --format a4
```

- **Delete the review JSON** (`{NUM}-{slug}-cv-review.json`) once every finding
  was actioned — its presence is what the dashboard reads as "review-pending".
  If the user aborts mid-walkthrough, **leave it in place** (resume semantics).
- **Update the applications.md row**: flip the PDF cell to ✅. Edit the existing
  `| {NUM} |` row in place — never add a row, never touch status or run
  merge-tracker (that is the user's job).

## Step 8 — Apply now? (AskUserQuestion)

Close the flow with one `AskUserQuestion`: "Apply right away?" with options
**Apply now** and **Later**. Put the company, role, and score in the question
context so the user decides from facts on screen.

- **Apply now** → open the application URL and continue with
  `/career-ops apply`, which owns the per-ATS form mechanics and the browser.
  Detect a cmux workspace with the **`cmux current-workspace` capability
  probe** (returns a workspace, not a socket error) — **not** an env var; in a
  cmux workspace, `apply` opens the URL in the cmux browser, non-headless, so
  the user watches. Otherwise `apply`'s agent-browser fallback applies. Either
  way, restate the Ethical Use stop: forms get filled, **nothing is submitted**
  without the user.
- **Later** → stop cleanly: restate the CV/PDF paths and that the row shows
  PDF ✅; applying later is `/career-ops apply {NUM}` or the dashboard `a` key.

## Cost & pacing

Typical run is one in-session draft + 2 parallel review calls (ATS simulation
on `REVIEW_MODEL`, fact-check on `FACTCHECK_MODEL`); an explicit user-requested
redraft doubles that, once, worst case. Batch `AskUserQuestion` into groups
of ≤4. Don't ask what a file already answers: read the report, the review JSON,
and `notes.yml` before prompting.
