# Round 6 AUDIT-01 — EVIDENCE-QUALITY-06 (audit assertion records)

Task: task-18; baseline `origin/main = c982561a569eb9a6acacbd25d199fdef56e06a39`
(only Round-5 evidence/report commits after `06d2cee`; audit source unchanged from Round 5).

## Problem being fixed (taskbook §7)

Round-5 consistency checker warning `audit_regression`: `total=805 / passed=805` came from producer
runtime counters; the evidence JSON had no per-assertion rows, so the checker could not independently
recompute the counts. Round 6: every assertion becomes a record with a stable id, ok, actual observed
value, expected value and scope; total/passed/failed are derived from the records only.

## Changes (write scope: audit scripts + docs/audit only; no product code)

- **new** [`scripts/lib/audit-records.mjs`](../scripts/lib/audit-records.mjs) — pure helper shared by
  producer and selftest: `createAssertionRecorder`, `summarizeAssertionRecords`,
  `validateAssertionRecords`, `stableAssertionId`, `routePathOf`, `ASSERTION_RECORDS_SCHEMA`.
- [`scripts/frontend_audit.mjs`](../scripts/frontend_audit.mjs) — removed the old `assert()/fail()/
  checksTotal` runtime counter. Every old assertion call becomes `check(key, title, ok, observed,
  expected, message)`; auth `step()` and `recordHttpGate()` write records too. Assertion set, order,
  conditional execution and failure strings are unchanged (old `fail()` only incremented the counter
  when the failure branch executed → same semantics; clean run remains **805** records).
  `failures[]` is appended by the recorder's `onFail` and equals fail-record `message` in order.
  Producer self-validates records against summary/failures/exit_code before writing (mismatch → fatal
  exit 2 rather than a self-contradictory evidence file). Fatal catch path also carries records.
- [`scripts/frontend_audit_selftest.mjs`](../scripts/frontend_audit_selftest.mjs) — original 24
  scenarios / 107 checks kept; adds `assertion-records-schema` (10 checks) and
  `assertion-records-tamper-detection` (10 checks) → **26/26 scenarios, 127/127 checks, exit 0**
  standalone. Optional `--audit-json=<round6-final.json>` adds `assertion-records-live-audit`
  (validates the real producer output with independent recompute).

## Schema (`data2x.assertion-records/v1`)

Top-level:

```json
{
  "assertion_records_schema": "data2x.assertion-records/v1",
  "assertion_records": [ /* one object per assertion, pass+fail */ ],
  "assertion_summary": {
    "schema": "data2x.assertion-records/v1",
    "total": 805, "passed": 805, "failed": 0, "ok": true,
    "unique_ids": 805, "duplicate_ids": [],
    "by_scenario": { "route": {"total": 770, "passed": 770, "failed": 0}, "...": {} },
    "by_viewport": { "1440x900": {"total": 161, "passed": 161, "failed": 0}, "...": {} }
  },
  "total": 805, "passed": 805, "failed": 0,
  "failures": [ /* fail record.message strings in record order; empty when failed=0 */ ],
  "exit_code": 0,
  "summary": { "total": 805, "passed": 805, "failed": 0, "ok": true, "...existing fields..." : "unchanged" }
}
```

Every record:

| field | meaning |
|---|---|
| `id` | stable: `scenario|viewport|route|check` (no sequence/time; only a repeated same-scope same-check failure gets `~2` suffix, recorder-managed; `duplicate_ids` must be `[]`) |
| `scenario` | `route` / `shell-navigation` / `page-errors` / `auth-flow` / `auth-page-errors` / `http-gate` |
| `viewport` | `1440x900` / `1280x720` / `1024x768` / `768x1024` / `390x844` / `1440x900-auth` |
| `route` | route pathname (`/jobs`, `/runs`, `/login`, `/settings`, ...) |
| `page` | full path incl. query at assertion time (`/login?next=/settings`, ...) |
| `check` | stable check slug (`h1-present`, `nav-links-count`, `content-surfaces-opaque`, `inline-badges-valid`, `auth-login-success`, `http-500-GET-/api/mv`, ...) |
| `title` | human-readable description |
| `ok` | boolean |
| `observed` | actual observation (JSON value; falsy `0`/`false` preserved; never undefined) |
| `expected` | expected condition/value (JSON value; never undefined) |
| `message` | `null` on pass; on fail the exact legacy failure string (identical to `failures[i]`) |

Recompute rule (independent checker / selftest):
`total = records.length`, `passed = count(ok === true)`, `failed = count(ok === false)`,
`ok = failed === 0`, `unique_ids`/`duplicate_ids` from ids; top-level, `summary.*` and
`assertion_summary.*` must all equal these; `failures.length === failed` and fail-record messages
must equal `failures[]` in order; `exit_code === (failed > 0 ? 1 : 0)`; every required key present,
ids non-empty/unique and derived from scope+check.

## Count mapping (clean pass = 805, unchanged from Round 5)

- route assertions: 70 routes × 11 checks = 770
  (`h1-present`, `nav-links-count`, `doc-no-horizontal-overflow`, `viewport-overflow-elements`,
  `main-view-present`, `main-view-no-nested-view`, `main-view-scroll-container`,
  `topbar-height-matches-view-padding`, `content-surfaces-no-glass`, `content-surfaces-opaque`,
  `inline-badges-valid`)
- shell navigation: 2 desktop viewports (1440/1280: >1024px) × 3 + 3 narrow viewports (1024/768/390)
  × 5 = 21 (`nav-crumb-runs`, `sidebar-collapse-grid`, `sidebar-expand-button` / `drawer-open-button`,
  `drawer-open-state`, `drawer-closes-on-nav`, `drawer-esc-closes`, `drawer-esc-focus-return`)
- per-viewport `page-errors-empty`: 5
- auth flow: 8 steps + `auth-page-errors` `page-errors-empty` = 9
- total **770 + 21 + 5 + 9 = 805**

Conditional failure guards (badScroll, clip hard/ellipsisNoFull/boxOverflow, main-view hscroll,
HTTP gate failures) only write a record when they fire — exactly matching the old `fail()` semantics
(they added to `checksTotal` only inside the failure branch). Therefore a passing Round-6 run has
805 records; a failing run adds 1 record per failure (e.g. Round-5's first failed run would be 810 =
805 + 5 badScroll fails).

## Selftest coverage (new)

- `assertion-records-schema`: 4 records, total/passed/failed/ok; stable id = scenario|viewport|route|check;
  same scope+check re-record same id; all required keys present, ok boolean; falsy observed/expected
  preserved; fail message equals failures text, pass message null; by_scenario/by_viewport recompute;
  `validateAssertionRecords` passes on consistent declared/failures/exit_code; duplicate base check
  gets `~2` suffix and duplicate_ids stays empty; `routePathOf` strips query/hash.
- `assertion-records-tamper-detection`: baseline valid; flip ok=true→false → recomputed failed=1 vs
  declared 0 detected; delete record but keep old total → detected; duplicate id → detected;
  missing observed / missing expected → detected; failures vs fail-record message mismatch → detected;
  ok non-boolean → detected; non-derived id (`assertion-1`) → detected; failed=0 but exit_code=1 →
  detected.
- optional `assertion-records-live-audit --audit-json=...`: real producer JSON checked for schema,
  validate, top/summary equality, unique ids, failures↔message, observed/expected, scenario coverage.

## Final Round-6 verification (collection-time source binding `a9a303b6…`)

Command (password masked in JSON):

```
node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 \
  --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** \
  --qa-allow-unreachable-doris \
  --out=docs/audit/frontend-screenshots-round6-final \
  --json=docs/audit/frontend-audit-round6-final.json
```

Result: **exit 0**, `5 viewports, 70 route checks, 8 auth steps, 805 assertions, 0 failures, 76 warnings`,
screenshots 75. Log: `docs/audit/frontend-audit-round6-final.log`.
JSON sha256: `48bc7c62fbe2a7eb9c526bf5b4937b4c437971666033cfa47853d519ab7a6365`.

- `assertion_records`: **805** records, unique ids **805**, `duplicate_ids=[]`, all `ok=true`,
  `failures=[]`. `assertion_summary`:
  - by_scenario: `route` 770, `shell-navigation` 21, `page-errors` 5, `auth-flow` 8,
    `auth-page-errors` 1
  - by_viewport: 1440x900 158, 1280x720 158, 1024x768 160, 768x1024 160, 390x844 160,
    1440x900-auth 9
  - top-level `total/passed/failed` = `summary.total/passed/failed` = `805/805/0`; `validateAssertionRecords`
    passes (records ↔ summary ↔ failures ↔ exit_code).
- Source: `git_head=04e9ced8732a3021e335dc699f6bfc4dcf0b3769` (`main`), `source_state=clean`,
  `worktree_clean=true`, `source_stable=true`, `untracked_manifest_sha256=e3b0…`.
  **Collection-time fingerprint `a9a303b66d32aa2d2d8bd0399150f3bae64460f9c306d4fc6fbb7d443f519f1e`**:
  at collection time two tracked `docs/audit` files (Round-5 revision report/claims) were modified
  in-flight; `collectSourceState`'s unfiltered `git diff --binary HEAD` therefore hashes
  `git_diff_binary_sha256=838f0a763fd6…` (9245 bytes, docs-only; `tracked_changed_files=[]` because
  docs/audit is excluded from the tracked-changes list, source content clean). Evidence-consistency
  confirmed **all Round-6 after/E2E evidence share this same collection-time fingerprint** and the
  manifest/runlog records it (`git_head 04e9ced + diff 838f0a… + untracked e3b0… → a9a303…`), with a
  note that the two docs files were in-flight; do **not** rerun only audit against a later clean diff
  (that would be `330aa70d…` and inconsistent with the other Round-6 evidence).
- Served: index SHA-256 `857e3abe6ac89c8419193229aecdf5de7ec9ea799de8c0f5c6238b76bdfd0033`
  (`index-BDKH8P8M.js`), 42 assets, served/local index + manifest identical, `served_stable=true`.
- HTTP: requests 1072 / responses 1051; 4xx **83**, 5xx **20**, allowlisted **103**, failed_responses
  **0**, requestfailed_failed **0**, canceled **21** (navigation_unload 20 + 1 unattributed diag/jank
  abort warning), console_errors 103 all expected_allowlisted, unexpected **0**, page_errors **0**,
  pending 0. Allowlist hits: `auth-off-me-401` 75, `qa-doris-mv-list` 5, `qa-doris-mv-base` 5,
  `qa-doris-runs-all-cursor` 10, auth fixtures `unauth-me` 2 / wrong-password 1 / unauth-overview 2 /
  unauth-diag 3.
- Auth: 8/8 steps true; auth HTTP requests 40 / responses 39, 4xx 8 all allowlisted, failed 0,
  canceled 1 navigation_unload.
- Content surfaces/badges: transparent 0, glassy 0; inline badges 20 (Jobs 4 per viewport) all 0
  issues; clip hard 0, ellipsisNoFull 0, ellipsisWithFull 10, boxOverflow 0, tableHScroll 7,
  hScrollOther 0; Jobs contentSurfaceCount 20/18/13/14/11.
- Warnings 76 = 70 × `<12px` metadata pill + 5 × ellipsisWithFullValue + 1 × unattributed diag/jank
  abort. No source/served unstable warning; no `total-not-derivable` (records-derived).
- Selftest on final audit JSON:
  - `node scripts/frontend_audit_selftest.mjs --json=docs/audit/frontend-audit-selftest-round6-final.json --audit-json=docs/audit/frontend-audit-round6-final.json`
    → **27/27 scenarios, 134/134 checks, exit 0** (`assertion-records-live-audit` 7/7 checks on the real
    805-record final JSON).
  - standalone (no `--audit-json`): `--json=docs/audit/frontend-audit-selftest-round6-standalone-final.json`
    → **26/26 scenarios, 127/127 checks, exit 0**.
  - Both selftest JSONs carry the same collection-time source fields (head 04e9ced, diff 838f0a…,
    fp a9a303…, source_stable=true). (They were executed in `data/_testtmp` to avoid overwriting
    evidence paths during the run, then their JSON/log outputs copied byte-for-byte to the final
    `docs/audit/*-round6*` names; `command.argv` inside keeps the original `--json=data/_testtmp/...`
    output path, the `--audit-json=docs/audit/frontend-audit-round6-final.json` input path is canonical.)
- Round-5 evidence (`frontend-audit-round5-final.json`, `frontend-screenshots-round5-final/`,
  Round-5 selftest files) untouched.

### Real / expected-HTTP composition (taskbook §7.2–7.3)

- The audit is a **real QA browser run** (Round-6 build served by QA 18877, AUTH=off base; real
  AUTH=on auth 18888 for the auth flow). No requests are mocked: `http.totals.mocked_responses = 0`,
  no route interception / synthetic responses.
- The only non-2xx traffic is the explicitly allowlisted expected infrastructure/auth fixture HTTP:
  `GET /api/auth/me → 401` in the AUTH=off baseline (75 hits), QA unreachable Doris endpoints
  `GET /api/mv → 500` (5), `GET /api/mv/base → 500` (5), `GET /api/runs/all → 503` (10), plus auth-flow
  expected 401s (`unauth-me` 2, wrong-password login 1, `unauth-overview` 2, `unauth-diag` 3).
  Every allowlist rule + hit count is in `http.allowlist_rules` and `http.allowlist.hits`; all other
  4xx/5xx/requestfailed/unexpected-console/pageerror are failures (none in final).
- `http.totals` final: responses 1051 (4xx 83, 5xx 20, allowlisted 103, failed_responses 0,
  requestfailed_failed 0, canceled 21 = 20 navigation_unload + 1 unattributed diag beacon warning);
  console errors 103 all `expected_allowlisted_http`, unexpected 0; page_errors 0; `mocked_responses 0`.
- No real Doris is available in QA; the Doris 500/503 responses are expected unreachable-infrastructure
  fixtures and are labelled `qa_unreachable_doris`, not claimed as real database performance.

### Note on the temporary 806/1 run

An earlier temp audit on the then-current QA build (`data/_testtmp/r6-audit-temp.json`) produced
806 records / 805 passed / **1 failed** — a transient QA backend HTTP 500 on `GET /api/mv/base`
(`os error 10022` body, not the allowlisted Doris SSL message), recorded as a legitimate
`http-gate` failed record (`id=http-gate|1280x720|/modeling|http-http_5xx-GET-/api/mv/base-500`).
`validateAssertionRecords` accepted the failing evidence (failed=1, failures=[message], exit_code=1).
The final clean Round-6 run had all 5 `qa-doris-mv-base` 500s allowlisted again (failed 0), with no
allowlist change or weakening.
