# Mode: apply — Live Application Assistant

Interactive mode that drives a chosen job application form up to the point of submission. It is **launched with the application already decided** — from the dashboard `a` key, or occasionally as `/career-ops apply …` typed in a chat session — and is **handed its full context**: application number, company, role, the exact evaluation report path, the customized CV PDF path, and the form URL.

This mode does **not** detect or search for which job is being applied to. Its job: open the form, read the handed report, fill every field with customized answers, and always stop before Submit so the candidate reviews and sends.

## Inputs (handed in — never discovered)

The dispatch names everything this mode needs. Read what you are given; do **not** grep `user/data/reports/` or `user/data/applications.md` to reconstruct context.

- **Application #NUM · company · role** — the identity of the application.
- **Report** — exact path to the evaluation report (`user/data/reports/{NUM}-…-….md`). Open it directly.
- **CV PDF** — exact path to the customized CV (`user/output/customized-cvs/{NUM}-…-cv.pdf`), when one exists.
- **Form URL** — the application form to open.

If a required input is missing — no report path, no form URL — **ask the user** for it. Do not go searching. The single exception: if no CV PDF path was given, you may check `user/output/customized-cvs/{NUM}-*-cv.pdf` once; if nothing is there, tell the user this application has no customized CV yet and ask how to proceed.

**No reviewed CV yet (PDF ❌)?** When that check turns up no CV PDF, offer `/career-ops tailor {NUM}` before form-filling — it tailors the CV against the JD, walks the fact-check review, and renders the PDF, then hands back here. Proceeding without one is fine if the user prefers the generic CV; don't block on it.

## Browser prerequisite

Apply is the **one** mode that prefers the terminal's **built-in browser** (cmux or Ghostex) over a standalone agent-browser. Decide once at the start of the flow and stick to it for the whole session:

- **`CMUX_WORKSPACE_ID` is set** *and* `cmux` is on PATH → **cmux path (preferred)**.
- Else **`GHOSTEX_GLOBAL_SESSION_REF` is set** *and* `ghostex` is on PATH → **Ghostex path**.
- Otherwise → **agent-browser fallback** (the original ephemeral headed-Chromium path).

This preference is scoped to apply only. Fetch / scan / scoring never use cmux or Ghostex — they keep agent-browser / Firecrawl / Playwright unchanged.

### cmux path (preferred)

The form opens in a visible cmux browser surface in the candidate's own workspace, on their real, already-logged-in profile. No ephemeral session, no profile dance, **no teardown**.

**Sandbox prerequisite (if this `claude` runs under Agent Safehouse — the `safe` wrapper).** cmux is driven through a Unix control socket at `$CMUX_SOCKET_PATH` (`~/Library/Application Support/cmux/cmux.sock`), using the `CMUX_*` env for socket + caller-workspace targeting. Safehouse is deny-by-default: it blocks that path and strips `CMUX_*`, so a sandboxed `claude` gets `Error: Socket not found` from every `cmux …` call.

- **Launched via the dashboard `a` key:** handled automatically. The (unsandboxed) dashboard injects `SAFEHOUSE_ENV_PASS=<all CMUX_* names>` and `SAFEHOUSE_ADD_DIRS=<dirname of CMUX_SOCKET_PATH>` into the spawned workspace, so the `safe` wrapper grants the socket dir + passes `CMUX_*` through. Nothing to do.
- **Launched manually** (`/career-ops apply …` typed in a sandboxed shell): the dashboard bridge isn't there. The repo ships a `.safehouse` workdir config granting the socket dir (`add-dirs=`), but Safehouse ignores it unless trusted — `export SAFEHOUSE_TRUST_WORKDIR_CONFIG=1` (or `safe --trust-workdir-config …`). The config format has **no env-pass key** (docs-confirmed: only `add-dirs`/`add-dirs-ro`), so `CMUX_*` passthrough still needs `--env-pass`/`SAFEHOUSE_ENV_PASS`. Full manual invocation:
  `SAFEHOUSE_TRUST_WORKDIR_CONFIG=1 safe --env-pass "$(env | sed -n 's/^\(CMUX_[^=]*\)=.*/\1/p' | paste -sd, -)" claude …` — or just fall back to the **agent-browser path**.

Verify once before relying on it: `cmux current-workspace` returns a workspace (not a socket error). macOS `sandbox-exec` can need more than a path grant to permit `connect()` on an AF_UNIX socket — this check is the proof, not an assumption. If it errors and can't be fixed → use the **agent-browser fallback**.

```bash
cmux --json browser open "<Form URL>"          # → note the returned surface ref, e.g. surface:7
cmux browser surface:7 get url                 # confirm navigation landed
cmux browser surface:7 snapshot -i             # interactive refs — bare eN (NO @ prefix)
```

Reuse the one `surface:N` for the entire flow. Fill / interact:

```bash
cmux browser surface:7 fill eN "..."
cmux browser surface:7 click eN
```

**File uploads (Resume / CV PDF): cmux has no upload command.** Do NOT try to script the file input. Tell the candidate the exact PDF path (the `CV PDF:` path from the dispatch) and ask them to attach it themselves in the visible surface — the native file picker is theirs to drive. This is the one capability the agent-browser path has that cmux doesn't; it is an accepted trade for the persistent-login + visible-surface benefits.

**Never close the surface.** It is the candidate's persistent browser, not an ephemeral session. There is no teardown step in the cmux path (Step 6.3 applies to the agent-browser fallback only).

### Ghostex path

The form opens in a visible Ghostex built-in browser pane in this project, on the candidate's persistent Ghostex profile. It is driven by **agent-browser attached over CDP** to Ghostex's embedded Chromium (port `9334`, or `$GHOSTEX_CEF_REMOTE_DEBUGGING_PORT` when set), so every agent-browser command — including `upload` — works. Plain localhost TCP: no sandbox bridge needed.

Verify once: `xh -b 127.0.0.1:9334/json/version` returns a `Browser: Chrome/…` object. If it errors → **agent-browser fallback**.

```bash
ghostex focus "$GHOSTEX_GLOBAL_SESSION_REF"              # bring the candidate to this project
ghostex browser open "<Form URL>" --project-id "$(cut -d: -f2 <<<"$GHOSTEX_GLOBAL_SESSION_REF")" --reuse exact   # visible pane in this project
agent-browser --session gx-apply-{NUM} --cdp 9334 tab list     # find the tab showing the Form URL
agent-browser --session gx-apply-{NUM} --cdp 9334 tab tN       # select it
agent-browser --session gx-apply-{NUM} --cdp 9334 snapshot -i  # @eN refs
```

- **`--session gx-apply-{NUM}`, never `--session-name`.** `--session-name` turns on agent-browser's restore, which replays its saved cookies/storage into the candidate's Ghostex profile. One session per NUM: a session holds a single selected tab and `@eN` ref set, so parallel applies sharing one session fill each other's forms.
- **Other tabs in the pane are the candidate's** (e.g. their logged-in LinkedIn). Select the form tab by URL and never act on, navigate, or close any other.
- **The selected tab drifts between commands.** Tabs opened elsewhere in Ghostex can become the session's selected tab, so a fill aimed at the form lands in another page that happens to share the field id. Chain `tab tN && fill ...` in the same Bash command for every fill batch, and confirm `location.href` in the `eval` read-back.
- Screenshots can render page text black-on-black; verify values with `eval`, as Step 5 requires anyway.

### agent-browser fallback (no cmux or Ghostex)

Apply spawns an ephemeral headed Chromium via `agent-browser --session-name apply --headed`. No shared CDP port, no detect/ensure/launch dance, no profile collisions with fetch. The session name persists ATS cookies between apply runs (so a saved LinkedIn or Workday login survives), but the browser process itself starts fresh each session and **must** be torn down at the end of the apply flow (see Step 6.3).

Open it on demand:

```bash
agent-browser --session-name apply --headed open "<Form URL>"
agent-browser --session-name apply snapshot -i   # interactive-only refs (@eN)
```

If a previous apply session is somehow still running, `agent-browser close --session-name apply` first to start clean.

## Per-ATS playbook (read this before filling anything)

Every ATS has its own mechanics, and the ones that bite are not discoverable from a snapshot - hidden required fields, ids that break CSS selectors, widgets that ignore `fill`, verification that silently reads the wrong element. `modes/_ats/` holds a playbook per ATS with the selectors and failure symptoms observed on real forms.

Identify the ATS from the form host, then **read the matching file** before your first fill:

| Host pattern | Playbook |
|---|---|
| `jobs.ashbyhq.com` | `modes/_ats/ashby.md` |
| `job-boards.greenhouse.io`, `boards.greenhouse.io`, any `?gh_jid=` iframe | `modes/_ats/greenhouse.md` |
| `jobs.lever.co` | `modes/_ats/lever.md` |
| `*.teamtailor.com` | `modes/_ats/teamtailor.md` |
| `*.recruitee.com` | `modes/_ats/recruitee.md` |
| `ats.talentadore.com` | `modes/_ats/talentadore.md` |
| `jobs.deel.com` | `modes/_ats/deel.md` |
| `*.myworkdayjobs.com` | `modes/_ats/workday.md` |
| `ycombinator.com/companies/*/jobs/*` | `modes/_ats/yc.md` |

`modes/_ats/README.md` carries the cross-ATS rules that hold everywhere (command syntax, verification discipline, shell traps) - read it too the first time you touch a form in a session.

**No playbook for this host?** Work the form normally, then write what you learned to `modes/_ats/{slug}.md` when the application is submitted, in the same shape as the existing files. That file is the deliverable that makes the next application on that ATS cheap.

## Rules (every browser path)

- NEVER click the Submit/Send/Apply button. Fill everything, take a final screenshot, hand off to the candidate.
- Do not tick consent checkboxes that imply agreement to policies the candidate hasn't read — leave those for the candidate.
- Resume / CV PDF upload — the PDF path is handed to you in the dispatch (`CV PDF:`):
  - **cmux path:** no upload command — give the candidate the exact PDF path and ask them to attach it themselves in the visible surface.
  - **Ghostex path:** `agent-browser --session gx-apply-{NUM} --cdp 9334 upload @eN "<CV PDF path>"`.
  - **agent-browser fallback:** `agent-browser --session-name apply upload @eN "<CV PDF path>"`.
- After fill, screenshot top and bottom of the form to `/tmp/career-apply-screens/{NUM}-*.png` and present both to the candidate for review (`cmux browser surface:N screenshot --out <path>`, `agent-browser --session gx-apply-{NUM} --cdp 9334 screenshot <path>`, or `agent-browser --session-name apply screenshot`).

## Fallback — no browser control

Stop and alert the user.

## Workflow

```
1. OPEN     → Open the Form URL in the browser
2. LOAD     → Read the handed report (proof points, stories, prior Section G)
3. ANALYZE  → Identify every visible form question
4. GENERATE → Draft each answer, then voice pass + scrub pass
5. FILL     → Fill fields, screenshot, STOP before Submit
6. RECORD   → Section G, tracker status, teardown
```

## Step 1 — Open the form

Open the **Form URL** from the dispatch. Pick the browser path once (see Browser prerequisite) and keep it for the whole flow.

**cmux path (preferred — `CMUX_WORKSPACE_ID` set):**
1. `cmux --json browser open "<Form URL>"` — note the returned `surface:N`.
2. `cmux browser surface:N snapshot -i` — grab bare `eN` refs for every interactive element.
3. Confirm the page landed: `cmux browser surface:N get url` + the snapshot header.

**Ghostex path (`GHOSTEX_GLOBAL_SESSION_REF` set):**
1. `ghostex focus "$GHOSTEX_GLOBAL_SESSION_REF"`, then `ghostex browser open "<Form URL>" --project-id "$(cut -d: -f2 <<<"$GHOSTEX_GLOBAL_SESSION_REF")" --reuse exact` — opens a visible pane in this project. `--project-id` (the middle segment of the session ref) pins the pane here; the `focus` matters because a candidate who has switched to another project otherwise never sees the pane open and reads it as lost.
2. `agent-browser --session gx-apply-{NUM} --cdp 9334 tab list`, then `tab tN` on the tab showing the Form URL.
3. `agent-browser --session gx-apply-{NUM} --cdp 9334 snapshot -i` — grab `@eN` refs; confirm the page from the snapshot header.

**agent-browser fallback (no cmux or Ghostex):**
1. `agent-browser --session-name apply --headed open "<Form URL>"` — spawns the headed browser on first call; subsequent commands reuse it within the session.
2. `agent-browser --session-name apply snapshot -i` — grab `@eN` refs for every interactive element.
3. Confirm the page from the snapshot header.

**No-browser fallback:** the candidate shares a screenshot or pastes the questions.

**Sanity check before filling anything.** The open form should be the company and role you were handed. If the page is clearly a different role, or the posting is closed / expired / redirected, **stop and tell the user** — do not fill a form that no longer matches the evaluation. This is a guardrail confirming the handed context, not a re-evaluation: you are not discovering new context, just refusing to proceed on a stale one.

## Step 2 — Load the context

Read the **Report** at the exact path from the dispatch. That is the only file to open — don't grep for siblings. Pull what the answers will draw on:

- **Header** — archetype and score, for the output banner.
- **Block A: CV Match** — the cited matches (`[src: id]`) mapping JD requirements to CV lines and stories.
- **Criteria ledger** (bottom of the report) — the employer's screening needs as `[evidenced]`/`[gap]` bullets. This is the ranked needs list every answer must prove against.
- **Section G**, if the report already has one — answers from a prior apply run against this company. They are battle-tested; use them as the base and refine, don't start from scratch.

When a question calls for a full story ("tell us about a project"), resolve the cited `S0xx` ids in `user/config/story-bank.md` — but only the ids the selected criteria cite, not the whole bank.

## Step 3 — Analyze form questions

Identify ALL visible questions:
- Free text fields (cover letter, why this role, etc.)
- Dropdowns (how did you hear, work authorization, etc.)
- Yes/No (relocation, visa, etc.)
- Salary fields (range, expectation)
- Upload fields (resume, cover letter PDF)

Classify each question:
- **Already answered in Section G** → adapt the existing answer.
- **New question** → generate an answer from the report + `user/config/cv.md`.

## Step 4 — Generate answers

**Cover letter:** if the form allows one (free-text field or PDF upload), ALWAYS include it. Generate it via `modes/cover-letter.md` for application #NUM — that mode elicits, drafts the letter, and renders the PDF (plus a paste-ready `.txt`) with `style/cover-letter.css`. Upload the `.pdf` to an upload field, or paste the `.txt` into a free-text field. Do not draft the letter inline here — `cover-letter.md` is the single source of cover-letter logic.

**MANDATORY: every free-text answer goes through the two passes below before it enters the form.** Short factual fields (name, phone, LinkedIn URL, Yes/No, dropdowns) are exempt. Everything the reviewer actually reads — cover notes, "why us", "why you", "tell us about a project", custom long-answer questions — gets both passes. The standards are in-repo; this mode is self-contained and depends on no external skill.

**Before drafting: answer the literal question, and stop.** A form field is not a mini-cover-letter. Map the answer to exactly what was asked and cut the rest:

- Decompose the question into its parts and answer only those. "Describe the product you're most proud of and its impact" asks for *what it was* and *what changed* — nothing else. Method ("I started from research:"), process, and reflection ("the lesson that stuck is...") answer questions the field did not ask; delete them unless the field explicitly asks for how or what-you-learned.
- A credibility signal can ride along, but sparingly — at most one, and never at the cost of length. If a sentence is there to impress rather than to answer, it goes.
- Default short. Two tight paragraphs beat four; one strong paragraph often beats two. Length is not thoroughness — the reviewer reads dozens of these.

1. **Select evidence, then draft:**
   - **Selection first**: name which 1–2 Criteria-ledger items (or Block-A matches) this question probes. The answer draws on the evidence behind those — at most two proofs/stories — unless the question explicitly asks for more. Everything else stays out, however strong it is.
   - **Report context**: Block-A matches and `[evidenced]` criteria with their `[src: id]` evidence; resolve `S0xx` ids in `user/config/story-bank.md` for story questions.
   - **Prior Section G**: if a draft answer exists, use it as a base and refine.
   - **"I'm choosing you" tone**: same framework as auto-pipeline.
   - **Specificity**: reference something concrete from the JD visible on screen.
2. **Voice pass** — rewrite the draft in the candidate's signature per `user/config/profile.md` → **Voice & Branding** (first person, proof-before-claim, builder's register, confident close). Keep the selected evidence intact; cut anything that doesn't answer the literal question, and never re-add evidence the selection step left out.
3. **Scrub pass** — enforce `modes/_writing.md` §2–§4 on the result: kill corporate-speak and AI-tell vocabulary, strip AI-writing patterns (em-dash/rule-of-three/negative-parallelism/vague-attribution/filler), fix passive voice, vary structure. Then the §6 self-check.
4. Only after both passes is the answer ready — proceed to Step 5 to fill it (or present it for copy-paste).

Why mandatory: ATS reviewers and AI screeners both flag generic LLM output. Form answers are held to the same bar as the user's case studies — voice first, then a ruthless AI-tell scrub.

**Output format:**

```
## Answers for [Company] — [Role]

Based on: Report #NNN | Score: X.X/5 | Archetype: [type]

---

### 1. [Exact form question]

[Answer ready for copy-paste — PLAIN TEXT, no blockquote `>`, no indentation, no wrapper characters. The candidate copies this directly into the form field.]

### 2. [Next question]

[Answer]

...

---

Notes:
- [Any observations about the role, changes, etc.]
- [Personalization suggestions the candidate should review]
```

**MANDATORY — no blockquote formatting around answers.** Whether writing answers in the chat, in Section G, or anywhere else the candidate might copy them: use plain text paragraphs under the `###` question heading. Do not wrap answers in `> ` blockquotes, do not indent them, do not use code fences. Blockquote markers and leading spaces get included when copying and break the paste into form fields. This applies to all free-text answers in apply mode.

## Step 5 — Fill and review

Fill each field only after its answer has cleared both passes.
- **cmux:** `cmux browser surface:N fill eN "..."` / `cmux browser surface:N click eN`
- **Ghostex:** `agent-browser --session gx-apply-{NUM} --cdp 9334 tab tN && agent-browser --session gx-apply-{NUM} --cdp 9334 fill @eN "..."` (re-select the form tab in the same command; see Ghostex path)
- **agent-browser:** `agent-browser --session-name apply fill @eN "..."`

Browser-filled text has no normalizer in its path — apply the `modes/_writing.md` §5 Unicode substitutions by hand before filling.

**CV PDF upload.** The path is in the dispatch (`CV PDF:`).
- **cmux path:** no upload command — give the candidate that exact path and ask them to attach it in the visible surface.
- **Ghostex path:** `agent-browser --session gx-apply-{NUM} --cdp 9334 upload @eN "<CV PDF path>"`.
- **agent-browser fallback:** `agent-browser --session-name apply upload @eN "<CV PDF path>"`.

**Proofread the candidate's own edits before Submit.** When the candidate hands back their own rewrite of a letter or a free-text answer, do not treat "as edited by me" as final and clean. Their rewrites beat the draft on substance - they replace the framing with the motivation he actually holds - but they are typed straight into a browser textarea with no normalizer in the path, so they arrive with mechanical errors. On one application an edited letter carried four into a form about to be submitted: `similiar`, "agents that earns the trust", a present-tense overclaim ("the features I shipped ensure a 100 percent renewal rate" - `acme-b10` only supports "achieving 100% contract renewal rate"), and a curly apostrophe. All four fixes were accepted.

- Read the value back out of the live field via `eval`. Never trust the paste in chat, and never trust screenshots.
- Check for misspellings, subject-verb agreement, tense drift, and smart quotes / em-dashes (`modes/_writing.md` §5).
- Check any metric phrasing back against its `[src: id]` evidence - their edits sometimes tighten a claim into a stronger causal assertion than the source supports.
- Present the errors as a short before/after table naming the issue, then apply on one confirmation. **Fix errors only** - never re-impose your own wording on their voice.

When every field is filled, screenshot the top and bottom of the form to `/tmp/career-apply-screens/{NUM}-*.png` (`cmux browser surface:N screenshot --out <path>`, `agent-browser --session gx-apply-{NUM} --cdp 9334 screenshot <path>`, or `agent-browser --session-name apply screenshot`) and present both to the candidate.

**STOP. Never click Submit/Send/Apply.** The candidate reviews and submits.

## Step 6 — Record the application (post-apply, MANDATORY)

When the candidate confirms they submitted (or says they did it themselves):

1. **Verify tracker status.** Find the row for application #NUM in `user/data/applications.md`; if it's not yet `Applied`, update it (merge-tracker is the user's job, but a direct single-status flip is fine). Match the row on its `| NUM |` cell — you already have NUM, so this is a targeted edit, not a search. In the same edit fill the outcome columns if empty: **Applied Date** = the submit date (YYYY-MM-DD), **Channel** = how the application reached the company (`cold-ats` by default; `referral`, `recruiter`, `exec-search` or `outreach` when the candidate says so — ask if the dispatch hinted at a contact), **Furthest Stage** = `none`. Vocabularies: `templates/states.yml` `outcome`.
2. **Append Section G to the report** — MANDATORY, not optional. Write the ACTUAL text that went into each form field, verbatim, under a `## Section G — Submitted Answers` heading at the bottom of the report. Include:
   - **Form URL** and the date submitted.
   - Each question as a `###` subheading. Place the submitted answer as plain-text paragraphs directly under the heading — NO `> ` blockquote wrapping, NO indentation. The candidate should be able to copy an answer directly into a reused form field without cleanup.
   - A short **Drafting notes** subsection at the end — what voice moves worked (e.g. "led with the Globex pilot not the generic opener"), any phrasing the candidate pushed back on, and which antipatterns the scrub pass caught. This is the future-self handoff; it compounds across applications.
   If a cover letter went in (paste or PDF), also keep it: copy the letter as
   actually sent, including the candidate's edits, to
   `user/config/cover-letters/{NUM}-{slug}.md` per `modes/cover-letter.md` Step 8.
   That directory is the only corpus of accepted letters and feeds the next
   draft.

3. **Tear down the apply browser — agent-browser fallback ONLY.** If this session used agent-browser: `agent-browser close --session-name apply` — MANDATORY, not optional. The session-named cookies stay on disk for the next run; only the Chromium process exits. Skipping this is how processes leak. If the candidate wants to keep the window open to copy something, ask, then close. **If this session used the cmux path: do NOT close anything** — the surface is the candidate's persistent browser. There is no teardown. **Ghostex path:** `agent-browser --session gx-apply-{NUM} close` only detaches (agent-browser doesn't own Ghostex's browser); leave the pane and its tabs open.

Section G is not a nice-to-have. It's the only record of what the candidate *actually* said, separate from the auto-generated draft in Step 4. If the candidate reopens this application six weeks later, or applies to another Ashby form at the same company, Section G is the battle-tested starting point.

## Scroll handling

If the form has more questions than are visible:
- Ask the candidate to scroll and share another screenshot.
- Or paste the remaining questions.
- Process in iterations until the full form is covered.
