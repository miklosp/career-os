# Talentadore - apply-path playbook

Per-ATS mechanics reference loaded by `modes/apply.md` when an application form is hosted on Talentadore.

**Host pattern:** `ats.talentadore.com/apply/{slug}/{token}`. The job page and the form are the same URL: the "Apply for this position" link is an in-page anchor, and the whole form is rendered below the JD. Verified on Disruptive Ventures (#4292, 2026-10-29) via the **Ghostex path** (agent-browser over CDP 9334).

- **Plain HTML ids, no widget fights.** `fill "#first_name"`, `#last_name`, `#email`, `#telephone`, `#description` (the "Free description" textarea), `#linkedin`, and `#alpaca3` (the first "Link" row; "Add new" adds more). All filled first try and read back clean via `eval`.
- **Phone:** the country combobox defaults to Sweden +46 for Stockholm roles; fill `#telephone` with the national number only (`761657066`), no prefix.
- **Uploads drive directly** on the Ghostex/agent-browser paths: `upload "#applicant_attachment1"` (CV), `#applicant_attachment2` (cover letter), `#applicant_attachment3` (other). Verify with `eval applicant_attachment1.files[0]?.name`. `#applicant_image` is the optional photo; leave it.
- **No custom screening questions** on this form: basic info, free description, links, attachments, privacy checkbox (`agree_saving_data`, candidate ticks it), "Send application".
- **Success signal:** the page navigates to `/submit/{slug}/{token}?event=applicant_add...` with "Thank you - Your application was saved successfully". The candidate gets an email link to edit the application afterwards.
- **Ghostex tab drift:** between turns the `gx-apply-{NUM}` session's selected tab drifted to another of the candidate's tabs, so `fill "#..."` failed with "Element not found". Run `eval location.href` before every fill batch and `tab tN` back to the form if it is wrong.
