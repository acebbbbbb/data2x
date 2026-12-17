# Round 5 AUDIT-01 notes — legacy audit `.stat.err` false positive fix

Scope: `scripts/frontend_audit.mjs`, new `scripts/lib/audit-cards.mjs`, `scripts/frontend_audit_selftest.mjs`.
Product CSS / `web/src/**` unchanged; old evidence untouched.

## Root cause (Round 4: 730/735, exit 1)

`frontend_audit.mjs` used one heuristic selector for both content cards and every `.stat`:

```js
const cards = [...document.querySelectorAll('.card, .stat')];
// afterwards: every matched element must be opaque (alpha >= 0.999) and must not use backdrop-filter
```

On `/jobs`, `Jobs.vue` renders its hero statistics as **inline badges**:

```html
<div class="hero-stats" aria-label="任务统计">
  <span class="stat"><b>119</b> 个任务</span>
  <span class="stat err"><span class="dot" />3 最近失败</span>   <!-- background: rgba(255,59,48,.1) -->
  ...
</div>
```

`.stat.err` is a translucent status tint (`--err-bg: rgba(255,59,48,.1)`), so the legacy rule reported
`内容卡非不透明背景: [{"cls":"stat err","bg":"none"}]` once per viewport on `/jobs` (5 failures).
It is not a content card and must not be made opaque to satisfy a selector bug.
The global `.stat` class is also used for real KPI cards (`div.stat` in Dashboard/Quality,
`div.card.stat.kpi` in DataHealth/Mv), so `.stat` cannot simply be removed from the audit.

## Fix: semantic classification (scripts/lib/audit-cards.mjs)

`collectCardAudit()` is a self-contained browser function used by `page.evaluate` in both
`frontend_audit.mjs` and `frontend_audit_selftest.mjs`.

### 1) Content surfaces — still must be opaque, still no backdrop-filter

Original opaque formula and both original assertions are unchanged
(`glassyCards.length === 0`, `transparentCards.length === 0`).
Selectors classified as content surfaces:

| kind | selector / semantics |
|---|---|
| `content_card` | `.card` (incl. `.card.jf-card`, `.card.dh-panel`, `.card.dapi-panel`, `.card.login-card`, `.card.state-card`, `.card.notice-card`, `.card.jobs-hero`, `.card.jobs-filter`, `.card.pager`, `.card.chains`) |
| `content_panel` | `.panel`, `.subpanel` |
| `content_section` | `.content-section`, `[data-content-surface]` |
| `content_modal` | `.modal`, `.modal-content`, `.modal-panel` |
| `list_card` | `.jobcard`, `.gcard` (Jobs list rows) |
| `content_stat` | `.stat` **only when it is not an inline badge** (Dashboard/Quality `div.stat`, `.card.stat.kpi`) |

Opaque rule (same as legacy):
`gradient` → all rgba stops alpha ≥ 0.999; otherwise `backgroundColor` alpha ≥ 0.999.
`backdrop-filter !== none` on any content surface is still a failure.

`.sheet` / `.overlay` / `.topbar` / `.rail` / `.drawer-scrim` are **chrome glass** layers by the design
system (the product `.sheet` deliberately uses `backdrop-filter`), so they are not content surfaces.
Content surfaces *inside* a sheet (`.card`, `.panel`, `.modal-content`, `.content-section`) are still
checked element-by-element. No base route opened a `.sheet` during the 14-route audit.

### 2) Inline badges — not required to be opaque; separate checks

Classified as `inline_badge` (never content surfaces):

- `.hero-stats .stat` (Jobs `span.stat`, including `.stat.err` / `.stat.run`)
- a non-`.card` `.stat` that looks like a capsule badge: border-radius ≥ 100px, height ≤ 40px,
  and inline tag/layout (so a `span.stat.err` nested in a card is also a badge, not a card)
- explicit `[data-inline-badge]`
- `.card` always wins over `.stat`.

Separate checks per badge:

- **visibility**: rendered rect > 0, `opacity ≥ 0.9`, non-empty text
- **contrast**: WCAG ratio using the same compositing as `frontend_visual_metrics.mjs`
  (ancestor chain, rgba alpha blend, first gradient stop, fallback `[231,236,247]`).
  normal text ≥ 4.5, large text (≥24px or ≥18.66px bold) ≥ 3. Translucent badge backgrounds are
  *not* failures by themselves — only the resulting contrast ratio is.
- **bounds**: horizontal viewport containment, inside nearest `.hero-stats`/parent rect,
  no self-clipping (`scrollWidth/Height ≤ client + 1.5`).

`inlineBadgeIssues` non-empty fails a new assertion (one per route; +70 checks when all pass).
Issues include `contrast`, `low_opacity`, `empty_text`, `outside_viewport`, `outside_container`,
`clipped`, `no_color`.

**Transient animation opacity note**: `.jobs-page.fade-up` runs `fadeUp` 0→1. With headless frame gaps
(occasionally >600ms), a 390-wide probe briefly sampled an ancestor mid-animation with opacity < 0.9
and would have flagged `low_opacity` on all four `.stat` badges. That is a transient page-enter
animation, not badge unreadability. `opacityOf()` therefore skips nodes that have a CSS `animation`
(`animationName !== 'none'`) when computing effective opacity. A badge's own **static** opacity
(e.g. `opacity: .35` in the negative fixture) is still counted and still fails `low_opacity`.

### 3) Non-card elements never trigger the card rule

`.pill`, `.tag`, `.badge`, `.chip`, `.sf-toast(s)`, `.toast`, `.tooltip`, `[role="tooltip"]`,
`.tt-drop`, `.tt-hint`, `.glow`, and chrome layers are never selected by any content selector.
Transparent or glass pills/toasts/tooltips therefore do not enter `contentSurfaces`,
`transparentCards` or `glassyCards`. Every content surface is evaluated independently from its own
computed background, so a nested badge can never replace or mask the parent card's judgement.

## Negative / positive fixtures (selftest)

`frontend_audit_selftest.mjs` keeps the original 17 scenarios / 66 checks and adds 7 scenarios / 41 checks
(24 scenarios / 107 checks total, exit 0):

| scenario | covers |
|---|---|
| `card-audit-positive` | `.stat.err` (rgba(255,59,48,.1), err-ink) is an inline badge, not a content surface; contrast 6.4 ≥ 4.5, 0 issues; opaque card/panel/subpanel/content-section/modal/modal-content/jobcard/gcard/content stat all pass; transparent/glass pills, toast, tooltips, chrome sheet never selected |
| `card-audit-transparent-card-fails` | transparent `.card` still enters `transparentCards`; `backdrop-filter` `.card` still enters `glassyCards` → original assertions still fail |
| `card-audit-nested-badge-independent` | opaque card + badge: parent passes; transparent card + badge: parent still flagged; nested badge is an inline badge, never a content surface |
| `card-audit-noncard-exclusions` | 6 transparent/glass non-card elements (pill/tag/toast/tooltip×2/chrome sheet) are in no content/transparent/glassy list; `transparentCardCount` unchanged at 10 |
| `card-audit-transparent-panel-modal-section-fails` | transparent `.panel`, `.subpanel`, `.content-section`, `.modal`, `.modal-content`, `.jobcard`, `.gcard`, and non-inline `div.stat` (`kind=content_stat`) each still fail |
| `card-audit-inline-badge-issues` | low contrast, low static opacity, clipped, out-of-viewport/container badges flagged; legal `.stat.err` 0 issues; `inlineBadgeIssueCount=4`; gate fail |
| `card-audit-live-dom-state` | live DOM: opaque card switched to transparent is caught on re-evaluation; `.stat.err` recolored to low contrast is caught as a badge contrast issue, still not a content card |

## Extra harness fixes needed for the Round-5 build (not product changes)

1. **Virtual-list scroll containers** — the old P1-01 `badScroll` filter only allowed
   `sheet-body` / `code` / `textarea` / `rail-scroll`. Round 5 adds real virtual lists with their own
   bounded scroll container (required by taskbook §2.3: "滚动容器应有明确高度和滚动语义"):
   Jobs `div.jobs-vlist[data-jobs-virtual-scroll]` (`height: clamp(300px,68vh,720px); overflow-y:auto`)
   and Runs `.v-scroll[data-virtualized="1"]`. Without recognition the audit reported 5 false failures
   (one per viewport) on `/jobs`. Fix: `verticalScrollers[]` records
   `virtualList: el.matches('[data-jobs-virtual-scroll], [data-virtualized="1"]')`; `badScroll` only
   skips `s.virtualList` in addition to the existing allowed containers. All other nested vertical
   scrolling still fails as before. (Patch included in `7f55307`.)
2. **Auth-flow phase timing** — during the debug build's ~24s PBKDF2 login, the login page can emit
   `POST /api/diag/jank` (unauthenticated diag beacon) which correctly returns 401 while the URL is
   still `/login?next=/settings`. Setting `authPhase='authed'` before clicking "login" made one such
   beacon fail the auth flow. Fix: flip `authPhase='authed'` only after
   `waitForURL(u => u.pathname === '/settings')` succeeds; logout still flips to `unauth` before clicking
   logout (existing handling), so log-in-state 401s still fail. Included in final head `06d2cee`.
   These 401s are only allowed for the auth flow's `phase=unauth` (exact method/path/status/body);
   base AUTH=off still only allows `GET /api/auth/me` 401.

## Final Round-5 clean verification (head `06d2cee78a2141832fa5028ef75a3fa773f8b1a6`)

Command (pass masked in JSON):

```
node scripts/frontend_audit.mjs --base=http://127.0.0.1:18877 \
  --auth-base=http://127.0.0.1:18888 --user=admin --pass=*** \
  --qa-allow-unreachable-doris \
  --out=docs/audit/frontend-screenshots-round5-final \
  --json=docs/audit/frontend-audit-round5-final.json
```

Result: **exit 0**, `5 viewports, 70 route checks, 8 auth steps, 805 assertions, 0 failures, 77 warnings`,
screenshots 75. Log: `docs/audit/frontend-audit-round5-final.log`.

- Source state: `git_head=06d2cee78a2141832fa5028ef75a3fa773f8b1a6`, branch `main`,
  `source_state=clean`, `worktree_clean=true`, `source_stable=true`,
  `git_diff_binary_sha256=e3b0c442...` (empty), `untracked_manifest_sha256=e3b0c442...` (empty; docs/audit
  and data/_testtmp are excluded from source hashing), `source_fingerprint_sha256=5c11adc0706a048ab4e8a35b5e4d4770c66ebae7d533ab00169d061037db8eec`.
  (HEAD was `8f7add8` for the first failed attempt; final clean run is on `06d2cee`.)
- Served frontend: index SHA-256 `f140feea5dd04dcd020f85758685dc3e76d5840cd7582938bfcf6df3c117bc97`
  (`index-DCm04X3e.js`), 42 assets; served/local index+asset manifests identical, `served_stable=true`.
- HTTP: requests 1069 / responses 1044; 4xx **85** (all allowlisted), 5xx **20** (all allowlisted),
  allowlisted **105**, failed_responses **0**, requestfailed_failed **0**, canceled **25**
  (23 navigation_unload + 2 unattributed diag/jank aborts — warnings only), console errors 105 all
  `expected_allowlisted_http`, unexpected **0**, page_errors **0**, pending 0.
  Allowlist hits: `auth-off-me-401` 75; `qa-doris-mv-list` 5; `qa-doris-mv-base` 5;
  `qa-doris-runs-all-cursor` 10; auth fixtures `unauth-me` 2, wrong-password 1, unauth-overview 2,
  unauth-diag 5.
- Content surfaces / badges (70 routes aggregate): content surfaces 376, transparent **0**, glassy **0**;
  inline badges **20** (Jobs 4 per viewport), badge issues **0**; `.stat.err` contrast **6.4** (need 4.5),
  other `.stat` 9.85. Jobs content surfaces per viewport = 20/18/13/14/11
  (`content_card` 4 + virtualized `list_card` 16/14/9/10/7; Round4 same page had 54 surfaces before
  virtualization) — virtual-list recovery confirmed.
- Clip audit: hardClip 0, ellipsisNoFullValue 0, ellipsisWithFullValue 10 (Runs `.small.muted.ell` with
  title, recorded warnings only), boxOverflow 0, tableHScroll 7 (legal), hScrollOther 0.
- Warnings 77 = 70 × `<12px` metadata pills + 5 × ellipsisWithFullValue + 2 × unattributed
  `net::ERR_ABORTED` diag beacon aborts (recorded as canceled, not failures). No `source_unstable` in
  final run.
- Old Round-4 evidence is untouched (`docs/audit/frontend-audit-round4-final.json`,
  `frontend-screenshots-round4-final/`, etc.).
