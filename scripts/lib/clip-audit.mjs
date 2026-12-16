/**
 * DATA2X 裁切审计（任务书 §1.6 / §6.4）
 *
 * 由 frontend_audit.mjs 通过 page.evaluate(collectClippingAudit) 调用，必须完全自包含（不能引用模块外层变量）。
 * 也由 scripts/frontend_audit_selftest.mjs 用 fixture DOM 调用同一函数验证。
 *
 * 输出四类指标，互不混淆：
 *   textClip        真实文字裁切（逐文本节点 Range.getClientRects 与所有 overflow:hidden/clip 祖先的
 *                   padding box 求交，文本实际可见区域 > 0 且超出裁剪边界）。每条再分：
 *                     ellipsisWithFullValue  省略号截断，但 title / aria-label / aria-labelledby / data-full-* /
 *                                            详情入口可访问完整值（pass，仅 warning/记录）
 *                     ellipsisNoFullValue    省略号截断且没有可访问完整值（fail）
 *                     hardClip               无省略号的硬裁切 / line-clamp 以外的高度裁切（fail）
 *   boxOverflow     元素盒子的内容溢出（overflow:hidden/clip 容器 scrollWidth/Height 超出，由非装饰的真实子元素导致，
 *                   且不是文字裁切/表格滚动）。视口外溢（overflowEls）仍由 frontend_audit.mjs 原断言负责。
 *   tableHScroll    允许的表格横向滚动容器（overflow-x:auto/scroll 且确实可横向滚动、内部有 table）。
 *   decorativeOverflow  仅由装饰层（.glow / aria-hidden 无文本 / pointer-events:none 绝对定位 / 绝对定位无文本层 /
 *                   伪元素）造成的 overflow 裁切；不计文字裁切、不失败。
 */
export function collectClippingAudit() {
  const TOL = 1.25;
  const MAX_SAMPLES = 16;
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const clsOf = (el) => {
    if (!el || !el.className) return '';
    const c = typeof el.className === 'string' ? el.className : el.className.baseVal || '';
    return norm(c).slice(0, 90);
  };
  const csCache = new Map();
  const getCs = (el, pseudo) => {
    const key = pseudo ? null : el;
    if (key && csCache.has(key)) return csCache.get(key);
    const c = getComputedStyle(el, pseudo || undefined);
    if (key) csCache.set(key, c);
    return c;
  };
  const rectCache = new Map();
  const rectOf = (el) => {
    if (rectCache.has(el)) return rectCache.get(el);
    const r = el.getBoundingClientRect();
    rectCache.set(el, r);
    return r;
  };
  const docEl = document.documentElement;
  const inInert = (el) => !!(el && el.closest && el.closest('[inert]'));
  const laidOut = (el) => {
    if (!el || !el.isConnected) return false;
    if (inInert(el)) return false;
    const c = getCs(el);
    if (c.display === 'none' || c.visibility === 'hidden' || c.visibility === 'collapse') return false;
    const r = rectOf(el);
    return r.width > 0.5 && r.height > 0.5;
  };
  const selectorOf = (el) => {
    if (!el || !el.tagName) return '';
    const cls = clsOf(el);
    return el.tagName.toLowerCase() + (cls ? '.' + cls.split(' ').slice(0, 3).join('.') : '');
  };

  function isSrOnly(el) {
    for (let n = el; n && n !== docEl; n = n.parentElement) {
      const c = getCs(n);
      if (c.clip && c.clip !== 'auto' && /rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/.test(c.clip)) return true;
      if (c.clipPath && /inset\(\s*(50|100)%/.test(c.clipPath)) return true;
      const r = rectOf(n);
      if (r.width <= 1.5 && r.height <= 1.5) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ *
   * 1) 真实文字裁切：逐文本节点，Range rects × clip chain
   * ------------------------------------------------------------------ */
  const rawTextClips = [];
  const textClipEls = new Set();
  let textNodesScanned = 0;
  let textNodesWithClipChain = 0;
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = tw.nextNode())) {
    const text = norm(node.nodeValue);
    if (!text) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE|OPTION|TEXTAREA)$/.test(parent.tagName)) continue;
    if (!laidOut(parent)) continue;
    textNodesScanned += 1;
    const range = document.createRange();
    range.selectNodeContents(node);
    let rects;
    try {
      rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 1);
    } catch (e) {
      continue;
    }
    if (!rects.length) continue;
    // 所有会裁剪的祖先（overflow-x/y 为 hidden|clip），从近到远。
    // 同时记录：该祖先自身在对应轴上是否真的内容溢出（scrollWidth/Height 超出），以及从文本到该祖先之间
    // 是否存在「真正可滚动」的 auto/scroll 祖先（如侧栏 .rail-scroll：文字滚出视口但可滚动到达，不算硬裁切）。
    const chain = [];
    let el = parent;
    let scrollableX = false;
    let scrollableY = false;
    while (el && el !== docEl && el !== document.body) {
      const c = getCs(el);
      const ovX = el.scrollWidth > el.clientWidth + 1.5;
      const ovY = el.scrollHeight > el.clientHeight + 1.5;
      if ((c.overflowX === 'auto' || c.overflowX === 'scroll') && ovX) scrollableX = true;
      if ((c.overflowY === 'auto' || c.overflowY === 'scroll') && ovY) scrollableY = true;
      const clipX = c.overflowX === 'hidden' || c.overflowX === 'clip';
      const clipY = c.overflowY === 'hidden' || c.overflowY === 'clip';
      if (clipX || clipY) {
        const r = rectOf(el);
        const left = r.left + el.clientLeft;
        const top = r.top + el.clientTop;
        const right = left + el.clientWidth;
        const bottom = top + el.clientHeight;
        if (right - left > 0.5 && bottom - top > 0.5) {
          chain.push({ el, clipX, clipY, left, top, right, bottom, ovX, ovY, scrollableX, scrollableY });
        }
      }
      el = el.parentElement;
    }
    if (!chain.length) continue;
    textNodesWithClipChain += 1;
    let L = -Infinity;
    let T = -Infinity;
    let R = Infinity;
    let B = Infinity;
    for (const c of chain) {
      if (c.clipX) {
        L = Math.max(L, c.left);
        R = Math.min(R, c.right);
      }
      if (c.clipY) {
        T = Math.max(T, c.top);
        B = Math.min(B, c.bottom);
      }
    }
    let visibleArea = 0;
    for (const r of rects) {
      const vw = Math.max(0, Math.min(r.right, R) - Math.max(r.left, L));
      const vh = Math.max(0, Math.min(r.bottom, B) - Math.max(r.top, T));
      visibleArea += vw * vh;
    }
    // 完全被隐藏/裁到不可见（折叠面板、sr-only、离屏）不算“可见文字被裁”
    if (visibleArea < 1) continue;
    // 找到最内层真正切到该文本的裁剪祖先。
    // 必须同时满足：① 文本 Range rect 超出该祖先的裁剪盒；② 该祖先在对应轴上确实有内容溢出
    // （排除仅因字体 ascent/descent 超出 line-height 1–2px 的假阳性，例如 div.v.small-v「还没跑过」）；
    // ③ 该轴没有可滚动祖先可到达（侧栏 .rail-scroll 中滚出视口的导航项不算硬裁切）。
    let culprit = null;
    for (const c of chain) {
      let cutX = false;
      let cutY = false;
      for (const r of rects) {
        if (c.clipX && (r.right > c.right + TOL || r.left < c.left - TOL)) cutX = true;
        if (c.clipY && (r.bottom > c.bottom + TOL || r.top < c.top - TOL)) cutY = true;
      }
      const ccc = getCs(c.el);
      const clampHere = parseInt(ccc.webkitLineClamp || '0', 10) || 0;
      const realX = cutX && c.ovX && !c.scrollableX;
      const realY = cutY && c.ovY && !c.scrollableY;
      const lineClampCut = clampHere > 0 && cutY && !c.scrollableY;
      if (realX || realY || lineClampCut) {
        culprit = c;
        break;
      }
    }
    if (!culprit) continue;
    if (isSrOnly(culprit.el)) continue;
    const ccs = getCs(culprit.el);
    const lineClamp = parseInt(ccs.webkitLineClamp || '0', 10) || 0;
    const ellipsis = ccs.textOverflow === 'ellipsis' || lineClamp > 0;

    let fullValue = null;
    if (ellipsis) {
      // 1) title / aria-label / aria-labelledby / data-full-*（元素自身或祖先）
      for (let n = culprit.el; n && n !== document.body && n !== docEl; n = n.parentElement) {
        const title = n.getAttribute && n.getAttribute('title');
        if (title && norm(title).includes(text)) {
          fullValue = { via: 'title', detail: norm(title).slice(0, 120), owner: selectorOf(n) };
          break;
        }
        if (n.getAttribute) {
          const al = n.getAttribute('aria-label');
          if (al && norm(al).includes(text)) {
            fullValue = { via: 'aria-label', detail: norm(al).slice(0, 120), owner: selectorOf(n) };
            break;
          }
          const lb = n.getAttribute('aria-labelledby');
          if (lb) {
            const labelText = norm(
              lb
                .split(/\s+/)
                .map((id) => document.getElementById(id))
                .filter(Boolean)
                .map((x) => x.textContent || '')
                .join(' '),
            );
            if (labelText.includes(text)) {
              fullValue = { via: 'aria-labelledby', detail: labelText.slice(0, 120), owner: selectorOf(n) };
              break;
            }
          }
          for (const attr of ['data-full-value', 'data-full-text', 'data-fulltext', 'data-tooltip', 'data-title']) {
            const v = n.getAttribute(attr);
            if (v && norm(v).includes(text)) {
              fullValue = { via: attr, detail: norm(v).slice(0, 120), owner: selectorOf(n) };
              break;
            }
          }
          if (fullValue) break;
        }
      }
      // 2) 详情入口：链接 / 菜单 / 打开 dialog 的按钮 / 历史行按钮
      if (!fullValue) {
        const d = culprit.el.closest(
          'a[href], [role="link"], [data-detail], [data-detail-entry], [aria-haspopup="dialog"], button.hrow, button[class*="hrow"]',
        );
        if (d) {
          fullValue = {
            via: 'detail-entry',
            detail: selectorOf(d) + (d.getAttribute('href') ? `[href=${d.getAttribute('href')}]` : ''),
            owner: selectorOf(d),
          };
        }
      }
    }
    const classification = !ellipsis ? 'hardClip' : fullValue ? 'ellipsisWithFullValue' : 'ellipsisNoFullValue';
    const firstRect = rects[0];
    const entry = {
      tag: culprit.el.tagName.toLowerCase(),
      cls: clsOf(culprit.el),
      el: selectorOf(culprit.el),
      text: text.slice(0, 60),
      textLength: text.length,
      classification,
      clipType: lineClamp > 0 ? 'lineClamp' : ellipsis ? 'textOverflowEllipsis' : 'overflowHidden',
      css: {
        overflowX: ccs.overflowX,
        overflowY: ccs.overflowY,
        textOverflow: ccs.textOverflow,
        lineClamp: ccs.webkitLineClamp || 'none',
        whiteSpace: ccs.whiteSpace,
      },
      scroll: {
        scrollWidth: culprit.el.scrollWidth,
        clientWidth: culprit.el.clientWidth,
        scrollHeight: culprit.el.scrollHeight,
        clientHeight: culprit.el.clientHeight,
      },
      clipBox: { left: Math.round(L), top: Math.round(T), right: Math.round(R), bottom: Math.round(B) },
      rangeRect: { left: Math.round(firstRect.left), right: Math.round(firstRect.right), top: Math.round(firstRect.top), bottom: Math.round(firstRect.bottom) },
      fullValueVia: fullValue ? fullValue.via : null,
      fullValueDetail: fullValue ? fullValue.detail : null,
      fullValueOwner: fullValue ? fullValue.owner : null,
    };
    rawTextClips.push(entry);
    textClipEls.add(culprit.el);
  }

  const uniqByKey = (arr, keyFn, limit) => {
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const k = keyFn(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
      if (out.length >= limit) break;
    }
    return out;
  };

  const hardClipAll = rawTextClips.filter((x) => x.classification === 'hardClip');
  const ellipsisNoFullAll = rawTextClips.filter((x) => x.classification === 'ellipsisNoFullValue');
  const ellipsisWithFullAll = rawTextClips.filter((x) => x.classification === 'ellipsisWithFullValue');
  const textKey = (x) => `${x.el}|${x.text}|${x.classification}|${x.fullValueVia || ''}`;

  /* ------------------------------------------------------------------ *
   * 2) 表格横向滚动（允许）与其他横向滚动
   * ------------------------------------------------------------------ */
  const tableHScroll = [];
  const hScrollOther = [];
  const all = Array.from(document.querySelectorAll('body *'));
  for (const el of all) {
    if (!laidOut(el)) continue;
    const c = getCs(el);
    if (!/(auto|scroll)/.test(c.overflowX)) continue;
    if (el.scrollWidth <= el.clientWidth + 2) continue;
    const isMain = el.tagName === 'MAIN' || /(^|\s)view(\s|$)/.test(clsOf(el));
    const hasTable = !!el.querySelector('table, [role="table"]') || el.matches('table') || /tbl|table/i.test(clsOf(el));
    const rec = {
      tag: el.tagName.toLowerCase(),
      cls: clsOf(el),
      el: selectorOf(el),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      overflowX: c.overflowX,
      has_table: hasTable,
      is_main_view: isMain,
      aria_label: (el.getAttribute('aria-label') || '').slice(0, 60),
    };
    if (hasTable && !isMain) tableHScroll.push(rec);
    else if (isMain) {
      // 诊断信息：main.view 内哪些非滚动容器子元素越过了右边界（帮助定位真问题）。
      const mr = rectOf(el);
      const limit = mr.left + el.clientLeft + el.clientWidth;
      const over = [];
      for (const d of el.querySelectorAll('*')) {
        const dr = rectOf(d);
        if (dr.width < 2 || dr.height < 2 || dr.right <= limit + 1) continue;
        let a = d.parentElement;
        let inX = false;
        while (a && a !== el) {
          const ac = getCs(a);
          if (/(auto|scroll)/.test(ac.overflowX)) {
            inX = true;
            break;
          }
          a = a.parentElement;
        }
        if (!inX) over.push(selectorOf(d));
      }
      hScrollOther.push({ ...rec, classification: 'main_view_scrolls_horizontally', overflowing_children: [...new Set(over)].slice(0, 8) });
    } else hScrollOther.push(rec);
  }

  /* ------------------------------------------------------------------ *
   * 3) 装饰层判定 + 盒子内容溢出
   * ------------------------------------------------------------------ */
  const isDecorativeLayer = (d) => {
    if (!d || !d.tagName) return false;
    if (d.closest('[inert]')) return true;
    const text = norm(d.textContent);
    if (text) return false; // 含真实文本的层不当作纯装饰
    const c = getCs(d);
    const cls = clsOf(d);
    if (/glow|halo|aurora|blob|orb|decor|sparkle|sheen/i.test(cls)) return true;
    if (d.getAttribute('aria-hidden') === 'true') return true;
    if (c.position === 'absolute' || c.position === 'fixed') return true; // 无文本的绝对定位装饰层
    if (c.pointerEvents === 'none') return true;
    return false;
  };
  const pseudoDecorative = (el) => {
    for (const pe of ['::before', '::after']) {
      try {
        const p = getComputedStyle(el, pe);
        if (p && p.content && p.content !== 'none' && p.content !== 'normal' && p.content !== '""') {
          if (p.position === 'absolute' || p.position === 'fixed') return pe;
        }
      } catch (e) {
        /* ignore */
      }
    }
    return null;
  };

  const decorativeOverflow = [];
  const boxOverflow = [];
  for (const el of all) {
    if (el === document.body || el === docEl) continue;
    if (!laidOut(el)) continue;
    if (isSrOnly(el)) continue; // .sr-only / visually-hidden 的 1px 裁剪盒是读屏专用，不是内容溢出
    if (textClipEls.has(el)) continue; // 该元素的溢出已由 textClip 覆盖
    const c = getCs(el);
    const clipX = c.overflowX === 'hidden' || c.overflowX === 'clip';
    const clipY = c.overflowY === 'hidden' || c.overflowY === 'clip';
    if (!clipX && !clipY) continue;
    const ovX = clipX && el.scrollWidth > el.clientWidth + 2;
    const ovY = clipY && el.scrollHeight > el.clientHeight + 2;
    if (!ovX && !ovY) continue;
    const r = rectOf(el);
    const box = {
      left: r.left + el.clientLeft,
      top: r.top + el.clientTop,
      right: r.left + el.clientLeft + el.clientWidth,
      bottom: r.top + el.clientTop + el.clientHeight,
    };
    // 该容器内、超出其裁剪盒且不在滚动容器里的真实后代
    const culprits = [];
    for (const d of el.querySelectorAll('*')) {
      if (d.closest('[inert]')) continue;
      const dr = rectOf(d);
      if (dr.width < 1 || dr.height < 1) continue;
      const c2 = getCs(d);
      if (c2.display === 'none' || c2.visibility === 'hidden') continue;
      const overX = clipX && (dr.right > box.right + 2 || dr.left < box.left - 2);
      const overY = clipY && (dr.bottom > box.bottom + 2 || dr.top < box.top - 2);
      if (!overX && !overY) continue;
      // 位于可滚动子容器内的溢出是合法滚动（如表格横滚）
      let a = d.parentElement;
      let inScroller = false;
      while (a && a !== el) {
        const ac = getCs(a);
        if ((overX && /(auto|scroll)/.test(ac.overflowX)) || (overY && /(auto|scroll)/.test(ac.overflowY))) {
          inScroller = true;
          break;
        }
        a = a.parentElement;
      }
      if (inScroller) continue;
      culprits.push(d);
    }
    const realCulprits = culprits.filter((d) => !isDecorativeLayer(d));
    const decoCulprits = culprits.filter((d) => isDecorativeLayer(d));
    const pseudo = pseudoDecorative(el);
    const base = {
      tag: el.tagName.toLowerCase(),
      cls: clsOf(el),
      el: selectorOf(el),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowX: c.overflowX,
      overflowY: c.overflowY,
    };
    if (realCulprits.length === 0 && (decoCulprits.length > 0 || pseudo)) {
      decorativeOverflow.push({
        ...base,
        reason: pseudo ? `pseudo-element ${pseudo}` : 'all overflowing descendants are decorative layers',
        decorative_children: decoCulprits.slice(0, 6).map(selectorOf),
        pseudo: pseudo || undefined,
      });
    } else if (realCulprits.length > 0) {
      boxOverflow.push({
        ...base,
        reason: `content overflows ${ovX ? 'X' : ''}${ovX && ovY ? '+' : ''}${ovY ? 'Y' : ''} clip box due to non-decorative descendants`,
        overflowing_children: realCulprits.slice(0, 8).map(selectorOf),
        decorative_children: decoCulprits.slice(0, 4).map(selectorOf),
      });
    } else {
      // 没有可归因子的溢出（例如 transform / 伪元素 / 滚动条）
      if (pseudo) {
        decorativeOverflow.push({ ...base, reason: `pseudo-element ${pseudo}`, pseudo });
      } else {
        boxOverflow.push({ ...base, reason: 'scroll overflow without identifiable child/pseudo cause (manual review)' });
      }
    }
  }

  return {
    generated_at: new Date().toISOString(),
    scanned: {
      elements: all.length,
      text_nodes: textNodesScanned,
      text_nodes_in_clip_containers: textNodesWithClipChain,
    },
    textClipCount: rawTextClips.length,
    textClip: uniqByKey(rawTextClips, textKey, MAX_SAMPLES),
    hardClipCount: hardClipAll.length,
    hardClip: uniqByKey(hardClipAll, textKey, MAX_SAMPLES),
    ellipsisNoFullValueCount: ellipsisNoFullAll.length,
    ellipsisNoFullValue: uniqByKey(ellipsisNoFullAll, textKey, MAX_SAMPLES),
    ellipsisWithFullValueCount: ellipsisWithFullAll.length,
    ellipsisWithFullValue: uniqByKey(ellipsisWithFullAll, textKey, MAX_SAMPLES),
    boxOverflowCount: boxOverflow.length,
    boxOverflow: boxOverflow.slice(0, MAX_SAMPLES),
    tableHScrollCount: tableHScroll.length,
    tableHScroll: tableHScroll.slice(0, MAX_SAMPLES),
    hScrollOtherCount: hScrollOther.length,
    hScrollOther: hScrollOther.slice(0, MAX_SAMPLES),
    decorativeOverflowCount: decorativeOverflow.length,
    decorativeOverflow: decorativeOverflow.slice(0, MAX_SAMPLES),
  };
}
