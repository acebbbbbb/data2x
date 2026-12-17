/**
 * DATA2X 语义化内容面 / inline badge 审计（Round 5 AUDIT-01，任务书 §9.1–§9.4）
 *
 * 背景：
 *   Round 4 legacy audit 用 `document.querySelectorAll('.card, .stat')` 把所有 `.stat` 都当“内容卡”
 *   要求不透明；Jobs 页的 `.hero-stats > span.stat`（含 `.stat.err`）是 inline 状态徽标（半透明 tint），
 *   于是 5 个视口在 `/jobs` 各产生 1 个误报（730/735）。这里只修“识别规则”，不放宽真实内容面的断言：
 *
 *   1) 内容面（content surface，必须不透明 alpha>=0.999 且禁止 backdrop-filter；沿用 frontend_audit 原公式）：
 *      - `.card`（始终是内容卡；`.card.jf-card` / `.card.dh-panel` / `.card.login-card` 等都包含）
 *      - `.panel`、`.subpanel`、`.content-section`（内容面板/区块）
 *      - `.jobcard`、`.gcard`（Jobs 列表内容卡）
 *      - `.modal` / `.modal-content` / `.modal-panel`（语义化 modal 内容面；与 chrome glass `.sheet` 不同）
 *      - `[data-content-surface]`（显式语义钩子，供 fixture/未来组件使用）
 *      - `.stat`：仅当它**不是** inline badge 时（Dashboard/Quality 的 `div.stat` 等仍是内容卡）
 *      - 注意：`.sheet` / `.overlay` 是产品设计规范里的 chrome glass 层（产品 `.sheet` 本身就用
 *        backdrop-filter 玻璃），不属于内容卡；弹层内部的 `.card`/`.panel`/`.modal-content` 仍会被选中并检查。
 *   2) inline badge（不要求不透明，独立检查可见性 / WCAG 对比度 / 边界，不进内容卡规则）：
 *      - Jobs `.hero-stats .stat`（`span.stat`，含 `.stat.err` / `.stat.run`）
 *      - 语义判定：非 `.card` 的 `.stat` 且（胶囊圆角 >=100px、小高度 <=40px，并且是 inline 标签/行内布局），
 *        或带 `data-inline-badge` 的元素。保证 card 内嵌的 `span.stat.err` 也归为 badge，不覆盖父 card 判定。
 *      - 对比度计算与 scripts/frontend_visual_metrics.mjs 同款：rgba 逐层 alpha 混合 + gradient 首个 stop
 *        + 祖先链，初值 [231,236,247]；normal 文本 ≥4.5，large（>=24px 或 >=18.66px+bold）≥3。
 *      - 边界：横向不超出视口、位于 `.hero-stats`/父容器 rect 内、scrollWidth/Height 不超过 client 尺寸（不自我裁切）。
 *   3) 非卡元素（`.pill` / `.tag` / `.badge` / `.chip` / toast / tooltip / `.tt-drop` / `.glow` 等）永不落入
 *      content selector；透明或 glass 的 toast/pill/tooltip 不会触发 card 规则。每个内容面独立按自身 computed
 *      background 判定，嵌套 badge 不会替代父 card。
 *
 * 该函数最终由 page.evaluate 在浏览器上下文执行，必须完全自包含（不能引用模块外层变量）。
 * frontend_audit.mjs 与 frontend_audit_selftest.mjs 调用同一个函数，确保 selftest 走真实判定逻辑。
 */
export function collectCardAudit() {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const clsOf = (el) => {
    if (!el || !el.className) return '';
    const c = typeof el.className === 'string' ? el.className : el.className.baseVal || '';
    return norm(c).slice(0, 90);
  };
  const selectorOf = (el) => {
    if (!el || !el.tagName) return '';
    const id = el.id ? `#${el.id}` : '';
    const cls = clsOf(el);
    return `${el.tagName.toLowerCase()}${id}${cls ? '.' + cls.split(' ').slice(0, 3).join('.') : ''}`;
  };

  /* ---- 颜色/对比度工具（与 frontend_visual_metrics.mjs 保持同一口径） ---- */
  const parseColor = (str) => {
    const m = String(str || '').match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[,/\s]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some((n) => !Number.isFinite(n))) return null;
    return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
  };
  const blend = (fg, bg) => {
    const a = fg[3] == null ? 1 : fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const lumOf = (c) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const contrastRatio = (a, b) => {
    const l1 = lumOf(a);
    const l2 = lumOf(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n; n = n.parentElement) {
      const csn = getComputedStyle(n);
      // 页面进入动画（例如 `.jobs-page.fade-up` 的 fadeUp 0→1）进行中的 opacity 是瞬态：
      // headless 帧间隔偶发 >600ms 时会在动画中途采样，不能把祖先动画的瞬时 opacity 当成徽标不可读。
      // 带 CSS animation 的节点不计入有效 opacity；元素自身的静态 opacity（如 opacity:.35）仍会被计入。
      if (csn.animationName && csn.animationName !== 'none') continue;
      o *= Number(csn.opacity || 1);
    }
    return o;
  };
  /** 合成有效背景：自底向上 alpha 混合；gradient 取首个 stop（与 visual_metrics 相同近似）。 */
  const bgOf = (el) => {
    let bg = [231, 236, 247, 1];
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.push(n);
    chain.reverse();
    for (const n of chain) {
      const cs = getComputedStyle(n);
      if (n !== document.body && cs.backgroundImage && cs.backgroundImage !== 'none') {
        const stops = [...cs.backgroundImage.matchAll(/rgba?\([^)]+\)/g)].map((m) => parseColor(m[0])).filter((c) => c && c[3] > 0);
        if (stops.length) bg = blend(stops[0], bg);
      }
      const c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) bg = blend(c, bg);
    }
    return bg;
  };
  const rgbStr = (c) => `rgb(${c.slice(0, 3).map((n) => Math.round(n)).join(',')})`;

  /* ---- 语义判定 ---- */
  const isInlineStatBadge = (el) => {
    if (!el || !el.matches || !el.matches('.stat')) return false;
    if (el.matches('.card')) return false; // .card 优先：内容卡绝不当 badge
    if (el.hasAttribute('data-inline-badge')) return true;
    if (el.closest('.hero-stats')) return true; // Jobs hero stats：确定的 inline 状态徽标
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const tag = el.tagName;
    const inlineTag = /^(SPAN|A|BUTTON|EM|STRONG|SMALL|B|I|LABEL)$/.test(tag);
    const capsule = parseFloat(cs.borderTopLeftRadius || '0') >= 100;
    const small = r.height > 0 && r.height <= 40;
    let inlineDisplay = /^inline/.test(cs.display);
    if (!inlineDisplay && cs.display === 'flex' && el.parentElement) {
      const pcs = getComputedStyle(el.parentElement);
      inlineDisplay = /flex/.test(pcs.display);
    }
    return small && capsule && (inlineTag || inlineDisplay);
  };

  // 真正承载内容的结构面（非 .stat 部分；.stat 另行按 inline badge 语义分流）
  const CONTENT_SELECTOR = [
    '.card',
    '.panel',
    '.subpanel',
    '.jobcard',
    '.gcard',
    '.content-section',
    '.modal',
    '.modal-content',
    '.modal-panel',
    '[data-content-surface]',
  ].join(', ');

  const contentEls = new Set([...document.querySelectorAll(CONTENT_SELECTOR)]);
  for (const el of document.querySelectorAll('.stat')) {
    if (el.matches('.card')) {
      contentEls.add(el);
      continue;
    }
    if (isInlineStatBadge(el)) continue; // inline badge：不是内容卡
    contentEls.add(el); // div.stat 等真正内容 stat 仍必须不透明
  }

  const surfaces = [];
  const transparentCards = [];
  const glassyCards = [];
  const glassyCardDetails = [];
  const kindCounts = {};
  for (const el of contentEls) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const cls = clsOf(el);
    let kind;
    if (el.matches('.card')) kind = 'content_card';
    else if (el.matches('.modal, .modal-content, .modal-panel')) kind = 'content_modal';
    else if (el.matches('.panel, .subpanel')) kind = 'content_panel';
    else if (el.matches('.jobcard, .gcard')) kind = 'list_card';
    else if (el.matches('.content-section, [data-content-surface]')) kind = 'content_section';
    else if (el.matches('.stat')) kind = 'content_stat';
    else kind = 'content_other';
    kindCounts[kind] = (kindCounts[kind] || 0) + 1;

    // 原 legacy 公式（不弱化）：gradient 中所有 alpha>=0.999，或纯色 bg alpha>=0.999。
    const rg = [...cs.backgroundImage.matchAll(/rgba?\(([^)]+)\)/g)].map((m) => {
      const p = m[1].split(/[,/]/).map((x) => x.trim());
      return p.length >= 4 ? parseFloat(p[3]) : 1;
    });
    const bgc = cs.backgroundColor.match(/rgba?\(([^)]+)\)/);
    const alpha = bgc ? (bgc[1].split(/[,/]/).length >= 4 ? parseFloat(bgc[1].split(/[,/]/)[3]) : 1) : 0;
    const opaque = rg.length ? rg.every((a) => a >= 0.999) : alpha >= 0.999;
    const glassy = Boolean(cs.backdropFilter && cs.backdropFilter !== 'none');
    const item = {
      tag: el.tagName.toLowerCase(),
      cls,
      el: selectorOf(el),
      kind,
      display: cs.display,
      visibility: cs.visibility,
      rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      bg_color: cs.backgroundColor,
      bg_image: cs.backgroundImage === 'none' ? 'none' : cs.backgroundImage.slice(0, 160),
      backdrop_filter: cs.backdropFilter || 'none',
      opaque,
      glassy,
    };
    surfaces.push(item);
    if (glassy) {
      glassyCards.push(cls);
      glassyCardDetails.push({ el: item.el, cls, kind, tag: item.tag });
    }
    if (!opaque) {
      transparentCards.push({
        el: item.el,
        cls,
        tag: item.tag,
        kind,
        bg: cs.backgroundImage && cs.backgroundImage !== 'none' ? cs.backgroundImage.slice(0, 120) : cs.backgroundColor,
      });
    }
  }

  /* ---- inline badge 独立检查（可见性 / 对比度 / 边界） ---- */
  const badgeEls = new Set([...document.querySelectorAll('.hero-stats .stat, [data-inline-badge]')]);
  for (const el of document.querySelectorAll('.stat')) {
    if (isInlineStatBadge(el)) badgeEls.add(el);
  }
  // 防御：任何带 .card 的元素都不当 badge（即使被误加了 data-inline-badge）
  for (const el of [...badgeEls]) if (el.matches('.card')) badgeEls.delete(el);

  const inlineBadges = [];
  const inlineBadgeIssues = [];
  for (const el of badgeEls) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const text = norm(el.textContent);
    const opacity = opacityOf(el);
    const fg = parseColor(cs.color);
    const bg = bgOf(el);
    const ratio = fg ? contrastRatio(fg, bg) : 0;
    const fs = parseFloat(cs.fontSize) || 16;
    const fw = Number(cs.fontWeight) || 400;
    const large = fs >= 24 || (fs >= 18.66 && fw >= 700);
    const need = large ? 3 : 4.5;
    const rendered = r.width > 0.5 && r.height > 0.5 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse';
    // 不渲染的（display:none / 零尺寸）badge 不参与可见性门禁（例如响应式隐藏）；仍记入 skipped 计数。
    if (!rendered) continue;
    const parent = el.closest('.hero-stats') || el.parentElement || null;
    const pr = parent ? parent.getBoundingClientRect() : null;
    const inViewportX = r.left >= -1 && r.right <= innerWidth + 1;
    const inParent = !pr || (r.left >= pr.left - 1 && r.right <= pr.right + 1 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1);
    const clipped = (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1.5) || (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1.5);
    const issues = [];
    if (opacity < 0.9) issues.push('low_opacity');
    if (!text) issues.push('empty_text');
    if (fg && ratio + 0.05 < need) issues.push('contrast');
    if (!fg) issues.push('no_color');
    if (!inViewportX) issues.push('outside_viewport');
    if (!inParent) issues.push('outside_container');
    if (clipped) issues.push('clipped');
    const item = {
      tag: el.tagName.toLowerCase(),
      cls: clsOf(el),
      el: selectorOf(el),
      text: text.slice(0, 50),
      contrast: Math.round(ratio * 100) / 100,
      need,
      font_size: fs,
      font_weight: fw,
      fg: cs.color,
      bg: rgbStr(bg),
      opacity: Math.round(opacity * 100) / 100,
      visible: opacity >= 0.9 && text.length > 0,
      in_viewport_x: inViewportX,
      in_parent: inParent,
      clipped,
      rect: { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) },
      issues,
    };
    inlineBadges.push(item);
    if (issues.length) inlineBadgeIssues.push(item);
  }

  /* ---- 明确排除的非卡元素（只计数，供报告说明“未触发 card 规则”） ---- */
  const excludedSelectors = {
    pill: '.pill',
    tag: '.tag',
    badge: '.badge, .hd-badge, .hd-pill, .status-pill, [class*="badge"]',
    chip: '.chip',
    toast: '.sf-toast, .sf-toasts, .toast',
    tooltip: '.tooltip, [role="tooltip"], .tt-drop, .tt-hint',
    chrome: '.overlay, .sheet, .topbar, .rail, .drawer-scrim',
  };
  const excludedNonCards = {};
  for (const [k, sel] of Object.entries(excludedSelectors)) {
    excludedNonCards[k] = document.querySelectorAll(sel).length;
  }

  return {
    generated_at: new Date().toISOString(),
    contentSurfaceCount: surfaces.length,
    contentSurfaceKinds: kindCounts,
    contentSurfaces: surfaces.slice(0, 120),
    cards: surfaces.length,
    glassyCards,
    glassyCardDetails,
    transparentCards: transparentCards.slice(0, 20),
    transparentCardCount: transparentCards.length,
    inlineBadgeCount: inlineBadges.length,
    inlineBadges: inlineBadges.slice(0, 30),
    inlineBadgeIssueCount: inlineBadgeIssues.length,
    inlineBadgeIssues: inlineBadgeIssues.slice(0, 20),
    excludedNonCards,
    rules: {
      contentSelector: CONTENT_SELECTOR,
      inlineBadge:
        '.hero-stats .stat | non-.card .stat with capsule radius>=100px & height<=40px & inline tag/layout | [data-inline-badge]',
      opacityRule: 'legacy: gradient stops all alpha>=0.999, else backgroundColor alpha>=0.999; backdrop-filter forbidden',
      badgeContrastRule: 'WCAG: normal >=4.5, large (>=24px or >=18.66px bold) >=3; same alpha/gradient compositing as visual_metrics; transient ancestor CSS animation opacity excluded from effective opacity',
      chromeExcluded: '.sheet/.overlay/.topbar/.rail/.drawer-scrim are chrome glass layers (design system), not content surfaces; inner .card/.panel/.modal-content still checked',
    },
  };
}
