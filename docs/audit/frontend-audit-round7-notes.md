# Round 7 AUDIT notes — R7-08 audit revalidation + warnings disposition

Tasks: `task-25` (R7-08 warnings disposition + Round7 audit revalidation); baseline
`origin/main = e0afd83db2980688ce4e7a524e732b10e809a9d0` (Round6 code `04e9ced` + evidence/report only).
No product or audit-tool logic changes were made in Round7 by audit-infra: the Round6 assertion-records
mechanism (`scripts/lib/audit-records.mjs`, `scripts/frontend_audit.mjs`, `scripts/frontend_audit_selftest.mjs`)
is unchanged. The only code edit by audit-infra is the lead-approved removal of one stale
`// eslint-disable-next-line no-console` line in `web/src/lib/__tests__/jobsVirtualList.test.ts:456`
(zero behavior change; warnings 203 → 202).

## Final clean audit (head `d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd`)

Command (password masked in JSON):

```
node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 \
  --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** \
  --qa-allow-unreachable-doris \
  --out=docs/audit/frontend-screenshots-round7-final \
  --json=docs/audit/frontend-audit-round7-final.json
```

Result: **exit 0**, `5 viewports, 70 route checks, 8 auth steps, 805 assertions, 0 failures, 77 warnings`,
`assertion_records: 805 unique ids, recomputed from records`. Screenshots 75 (top-level PNG; the
`frontend-screenshots-round7-final/overlays/` subdirectory belongs to perf-trace capture and is not part
of the audit manifest).

- Source: `git_head=d93c3e95f15ae0a3f9cb52c64bd3962672f6efcd` (`main`), `source_state=clean`,
  `worktree_clean=true`, `source_stable=true`, `tracked_changed_files=[]`, `untracked_files=[]`,
  `git_diff_binary_sha256=e3b0…` (empty), `untracked_manifest_sha256=e3b0…` (empty),
  `source_fingerprint_sha256=e87ff99c32032b8ca32a4d8ccd920e91a1d3443bca6c142ab62739a6bd191f87`
  (collection-time evidence-consistency fingerprint; shared with Round7 final selftests and other
  Round7 clean-head evidence where applicable — coordinate adoption with evidence-consistency).
- Served frontend: index SHA-256 `c485a4a59f809ffbf1b9d536a91ce0f4e5ca76a87664cef71e83e7bcb7ea1291`
  (`index-rDJHpseP.js`, 198353 B), 42 assets; served/local index + asset manifest identical
  (`index_matches=true`, `assets_manifest_matches=true`, changed 0, only_served 0, only_local 0);
  `served_stable=true`, `local_web_dist_stable=true`.
- JSON sha256 `90369293de9ea94bf8f37f25f06c894a2e04dd0def94aeaacfa8166f175286b9` (4,284,998 B);
  log sha256 `c12a50cffc49fc23a9843822e8f19d48a88b5118255bd371f85e24c713e49ee7`.

### Assertion records (unchanged Round6 mechanism)

- `assertion_records_schema="data2x.assertion-records/v1"`, **805** records, unique ids **805**,
  `duplicate_ids=[]`, `failures=[]`, all `ok=true`.
- by_scenario: `route` 770, `shell-navigation` 21, `page-errors` 5, `auth-flow` 8,
  `auth-page-errors` 1. by_viewport: 1440x900 158, 1280x720 158, 1024x768 160, 768x1024 160,
  390x844 160, 1440x900-auth 9.
- `assertion_summary`, top-level `total/passed/failed`, `summary.total/passed/failed/ok` all equal the
  independent records recompute; `validateAssertionRecords(records, declared=assertion_summary,
  failures, exit_code=0)` → ok true. `exit_code=0`.
- Round7 selftests on this exact JSON:
  - `node scripts/frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-round7-final.json --audit-json=docs/audit/frontend-audit-round7-final.json`
    → **exit 0, 27/27 scenarios, 134/134 checks**; `assertion-records-live-audit` 7/7 on the 805
    records. sha256 `81a7ce67…`; same head/fp/clean/stable.
  - standalone `--json=docs/audit/frontend-audit-selftest-round7-standalone-final.json`
    → **exit 0, 26/26 scenarios, 127/127 checks**; sha256 `114eaf8d…`; same head/fp/clean/stable.

### HTTP / auth

- requests 1060 / responses 1041; 4xx **81**, 5xx **20**, allowlisted **101**, `failed_responses=0`,
  `requestfailed_failed=0`, canceled **20** (navigation_unload 18 + unattributed diag/jank abort 2,
  warnings only); console_errors 101 all `expected_allowlisted_http`; unexpected **0**;
  page_errors **0**; pending 0; `mocked_responses=0`.
- Allowlist hits: `auth-off-me-401` 75; `qa-doris-mv-list` 5; `qa-doris-mv-base` 5;
  `qa-doris-runs-all-cursor` 10; auth-flow `unauth-me` 2 / wrong-password 1 / `unauth-overview` 2 /
  `unauth-diag` 1. No allowlist changes; QA Doris 500/503 remained expected allowlisted fixtures.
- Auth 8/8 steps true; auth HTTP: requests 37 / responses 36, 4xx 6 all allowlisted, failed 0,
  canceled 2 (navigation_unload 0 + diag beacon aborts). Round7 password verified on fresh Round7 auth DB.

### Content surfaces / badges / clipping

- Content surfaces: 376 across 70 routes; `transparentCardCount` **0**, `glassyCards` **0**.
- inline badges 20 (Jobs 4 per viewport) all 0 issues; `.stat.err` contrast 6.4, other `.stat` 9.85
  (Round5 rules kept; `.card/.panel/.subpanel/.content-section/.jobcard/.gcard/.modal*/.stat(content)`).
- Jobs content surfaces 20/18/13/14/11 (content_card 4 + virtualized list cards).
- clip: hardClip 0, ellipsisNoFull 0, ellipsisWithFull 10, boxOverflow 0, tableHScroll 7,
  hScrollOther 0.
- **Round7 software-render tier**: R7 adds `web/src/lib/rendererTier.ts` + `main.ts` pre-mount fallback:
  on headless SwiftShader (and other matched software renderers) `<html>` gets the existing
  `flat` + `lite` classes (chrome becomes solid, fewer animations/shadows; real-GPU glass unchanged;
  no new CSS). The audit runs headless Edge/SwiftShader, so this flat/lite tier was active in this
  final run. Audit has no assertion requiring chrome/`.sheet/.overlay` backdrop-filter; content-surface
  opacity + no-backdrop rules are unchanged and all pass (805/0). **Real GPU glass / glass rendering
  is not verified by this headless audit** (not claimed); `flat/lite` is a software-render fallback,
  not content-surface transparency. Audit JSON itself has no `render_tier` field; the app exposes
  `window.__D2X_RENDER_TIER__` (pagination-web diagnostics) and the screenshots are headless captures.

### Warnings in Round7 final audit (77) vs Round6 (76)

- **70 `audit:tiny-fonts`** warnings: 14 routes × 5 viewports, 257 actual 11px elements
  (`pill idle` 70, `pill idle version-pill` 70, `pill ok rail-status` 28, `pill ok` 16, `(none)` 15,
  `pill idle mono` 5, `tag` 5, `stat` 5, `stat err` 5, `mono jr-id` 5, `pill` 5, `pill mono` 5,
  `field-label` 5, `mono` 4, `muted` 4, `verb get` 4, buttons 4, `msize` 1, `more-txt` 1).
  Accepted exception (design metadata at `--fs-xs`; contrast separately passes; warning is advisory,
  never failure). Owner: large-split (views) + lead (design token); R8-02 design review.
- **5 `audit:ellipsis-with-full-value`**: `/runs` 2 `.small.muted.ell` per viewport (10 occurrences,
  has `title` full value; pass, warning only). Accepted exception; owner perf-jank; R8-02.
- **2 `audit:diag-abort-unattributed`** (Round6 had 1): pagehide/navigation aborted
  `POST /api/diag/jank` (1280x720 nav-interactions `/settings`; 1440x900-auth `/login`) recorded as
  canceled, not failure. Expected exception; owner audit-infra; R8-01 optional deterministic
  attribution improvement. Tiny and ellipsis counts unchanged from Round6; no new warning class.
- No `source_unstable`/`served_unstable` warnings in the final run. Warnings are retained in
  `warnings[]`; none deleted or suppressed.

### Stale archived run (not evidence)

The earlier `197e9bf` audit completed exit0 (805/805) just before the lead announced the IME follow-up
fix; it was moved to `data/_testtmp/r7-audit-197e9bf-final.json/.log` + `data/_testtmp/r7-audit-197e9bf-shots/`.
It is **not** final evidence (source_stable=false because other agents were editing during that run;
77 warnings included 1 source_unstable). Final Round7 evidence is on `d93c3e9` only.

## Warnings disposition (R7-08)

Files: `docs/audit/round7-warnings-disposition.json` (sha256 `0243f0f6…`) and
`docs/audit/round7-warnings-disposition.md` (sha256 `f2fa8c10…`), phase `round7-final`.

- Web final `cd web && npm run check` on clean head d93c3e9: **exit 0; typecheck 0 errors; ESLint
  0 errors / 202 warnings**. Log `docs/audit/web-check-round7-final.log` (sha256 `a897ec95…`);
  structured `docs/audit/web-check-round7-final-eslint.json` (sha256 `3647fbd0…`).
  - 202 = `@typescript-eslint/no-explicit-any` **200** + `vue/require-default-prop` **2**.
  - History: R4 170 → R5 189 (+19) → R6 203 (+14) → R7 baseline 203 → R7 final **202**.
  - R7 new warnings **0**; R7 cleanup **1** — lead-approved removal of the stale
    `eslint-disable-next-line no-console` at `src/lib/__tests__/jobsVirtualList.test.ts:456`
    (R7 baseline 203 → 202, zero behavior change). Before this, active R7 code briefly produced
    2 transient eslint errors (`'ord'` unused) and 3 new any in Runs tests; owners fixed them (0 errors
    final, any count back to 200).
  - Categories: historical pre-R6 **188** (after removing the stale R5 directive), R6-introduced **14**
    (new `RunsHistoryVirtualListR6.test.ts` +11; `useRunsHistory.test.ts` 2→5 +3), R7-introduced **0**.
  - Dispositions: `fixable_scheduled` **202** (all 200 any + 2 require-default-prop); `accepted_exception`
    0 for Web; `resolved_in_round7` 1. No warning deleted, no eslint-disable added, no rules disabled
    or downgraded, no thresholds changed (`no_silent_suppression` block in JSON).
  - Owners: large-split 105 (12 views), perf-jank 62 (8 Runs/test files), lead 27 (`api.ts` 24 +
    `lib/auth.ts` 3), pagination-web 8 (6 any + 2 require-default-prop). Per-file deadlines:
    R8-01 (2026-12-31) tests/R6-new + require-default-prop; R8-02 (2027-01-15) historical tests;
    R8-03 (2027-01-31) Runs/lib/api-core; R8-04 (2027-02-28) large views.
- Audit warnings **77** (Round6 76 → Round7 77, +1 diag-abort only; tiny/ellipsis unchanged):
  classes and dispositions per `audit.classes[]`; all three are `accepted_exception` with owner,
  deadline, action, rationale, suppression=none (see above and disposition docs).
- Baseline logs preserved: `docs/audit/web-check-round7-baseline.log`,
  `docs/audit/web-check-round7-baseline-eslint.json`; historical `web-check-round4/5/6-final.log`.

## Round6 evidence untouched

`docs/audit/frontend-audit-round6-final.json`, `frontend-screenshots-round6-final/`, Round6 selftests and
warnings notes remain in place; Round7 outputs use new `-round7-final` names only.
