/**
 * Runs INSIDE the page. Plain JS on purpose — it is handed to Playwright's
 * evaluate() and stringified, so it must be self-contained and free of types,
 * imports and closures.
 *
 * What it produces is deliberately *not* a DOM dump. It is the same shape a
 * screen reader (or a Windows UIAutomation client) would produce: role,
 * accessible name, value, state, bounds. That is the abstraction the recorded
 * artifact is written against, which is why the artifact does not care that this
 * particular app is a 2003 frameset full of nested tables.
 *
 * Name derivation order matters most on legacy apps, where the only thing
 * connecting a label to an input is that they sit in adjacent <td>s.
 */

export function collectSnapshot(opts) {
  const MAX_NODES = opts && opts.maxNodes ? opts.maxNodes : 400;
  const MAX_TEXT = opts && opts.maxText ? opts.maxText : 20000;

  const norm = (s) => (s == null ? '' : String(s).replace(/[\u00a0\s]+/g, ' ').trim());

  function visible(el) {
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return false;
    return true;
  }

  const HEADINGISH = '[class*=sect],[class*=head],[class*=title]';
  const ALERTISH = '[class*=err],[class*=warn],[class*=alert],[class*=msg],[class*=notice]';

  function roleOf(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) {
      const map = {
        button: 'button', link: 'link', textbox: 'textbox', combobox: 'combobox',
        checkbox: 'checkbox', radio: 'radio', dialog: 'dialog', alert: 'alert',
        alertdialog: 'dialog', heading: 'heading', cell: 'cell', row: 'row',
        gridcell: 'cell', table: 'table', tab: 'tab', menuitem: 'menuitem',
        region: 'region', list: 'list', listitem: 'listitem', option: 'option',
      };
      if (map[explicit]) return map[explicit];
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'password') return 'password';
      if (t === 'submit' || t === 'button' || t === 'image' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'hidden') return 'unknown';
      return 'textbox';
    }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'option') return 'option';
    if (tag === 'button') return 'button';
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'unknown';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'td' || tag === 'th') return 'cell';
    if (tag === 'tr') return 'row';
    if (tag === 'table') return 'table';
    if (tag === 'form') return 'form';
    if (tag === 'img') return 'image';
    if (tag === 'li') return 'listitem';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'iframe' || tag === 'frame') return 'frame';

    // Legacy enterprise HTML has no landmark elements: section headers and error
    // banners are divs with a class. Recognising them is what lets the recorder
    // derive real checkpoints and scopes on a page with no semantic markup.
    try {
      const own = ownText(el);
      if (own && el.matches(HEADINGISH) && own.length <= 70) return 'heading';
      if (own && el.matches(ALERTISH) && own.length <= 300) return 'alert';
    } catch (e) { /* matches() unsupported on this node */ }

    return 'unknown';
  }

  function ownText(el) {
    // Text of this element excluding nested interactive controls, so a <td>
    // wrapping an <input> does not steal the input's identity.
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue;
      else if (child.nodeType === 1) {
        const t = child.tagName.toLowerCase();
        if (['input', 'select', 'textarea', 'button', 'a'].includes(t)) continue;
        out += ' ' + (child.textContent || '');
      }
    }
    return norm(out);
  }

  /** Returns [name, source]. Source is surfaced in the artifact so a reviewer
   *  can see *why* a control is identified the way it is. */
  function accessibleName(el, role) {
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (norm(aria)) return [norm(aria), 'aria'];

    const labelledby = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => norm(n.textContent));
      if (parts.join(' ').trim()) return [norm(parts.join(' ')), 'aria'];
    }

    if (role === 'button') {
      const v = el.getAttribute && el.getAttribute('value');
      const txt = norm(el.textContent);
      if (txt) return [txt, 'text'];
      if (norm(v)) return [norm(v), 'value'];
      const img = el.querySelector && el.querySelector('img[alt]');
      if (img && norm(img.getAttribute('alt'))) return [norm(img.getAttribute('alt')), 'title'];
      const title = el.getAttribute && el.getAttribute('title');
      if (norm(title)) return [norm(title), 'title'];
    }

    if (role === 'link' || role === 'heading' || role === 'cell' || role === 'listitem' ||
        role === 'option' || role === 'text' || role === 'alert' || role === 'row') {
      const txt = ownText(el) || norm(el.textContent);
      if (txt) return [txt, 'text'];
    }

    if (role === 'textbox' || role === 'password' || role === 'combobox' ||
        role === 'checkbox' || role === 'radio') {
      const id = el.getAttribute('id');
      if (id) {
        let lbl = null;
        try { lbl = document.querySelector('label[for="' + CSS.escape(id) + '"]'); } catch (e) { lbl = null; }
        if (lbl && norm(lbl.textContent)) return [norm(lbl.textContent), 'label'];
      }
      const wrapping = el.closest && el.closest('label');
      if (wrapping && norm(wrapping.textContent)) return [norm(wrapping.textContent), 'label'];

      // ---- the legacy case: label lives in a sibling table cell ----
      const cell = el.closest && el.closest('td, th');
      if (cell) {
        let prev = cell.previousElementSibling;
        while (prev) {
          const t = ownText(prev);
          if (t) return [t.replace(/[:*]\s*$/, ''), 'rowLabel'];
          prev = prev.previousElementSibling;
        }
        // Some legacy forms stack label above field in the previous row.
        const row = cell.closest('tr');
        const prevRow = row && row.previousElementSibling;
        if (prevRow && prevRow.querySelectorAll('input, select, textarea').length === 0) {
          const t = norm(prevRow.textContent);
          if (t && t.length < 60) return [t.replace(/[:*]\s*$/, ''), 'rowLabel'];
        }
      }

      const ph = el.getAttribute('placeholder');
      if (norm(ph)) return [norm(ph), 'placeholder'];
      const title = el.getAttribute('title');
      if (norm(title)) return [norm(title), 'title'];
      const nm = el.getAttribute('name');
      if (nm) return [humanize(nm), 'attr'];
    }

    const txt = ownText(el);
    if (txt) return [txt, 'text'];
    return ['', 'text'];
  }

  function humanize(s) {
    return norm(String(s).replace(/[_\-.]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2'));
  }

  function scopeOf(el) {
    const out = [];
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 14) {
      const tag = cur.tagName.toLowerCase();
      let label = '';
      if (tag === 'fieldset') {
        const lg = cur.querySelector('legend');
        label = lg ? norm(lg.textContent) : '';
      } else if (tag === 'table') {
        const cap = cur.querySelector('caption');
        label = cap ? norm(cap.textContent) : '';
        if (!label) {
          const summary = cur.getAttribute('summary');
          if (summary) label = norm(summary);
        }
      } else if (cur.hasAttribute && cur.hasAttribute('aria-label')) {
        label = norm(cur.getAttribute('aria-label'));
      } else if (tag === 'form') {
        label = norm(cur.getAttribute('name') || cur.getAttribute('id') || '');
        if (label) label = humanize(label);
      } else if (tag === 'section' || (cur.hasAttribute && cur.getAttribute('role') === 'region')) {
        const h = cur.querySelector('h1,h2,h3,h4');
        label = h ? norm(h.textContent) : '';
      }
      if (label) out.unshift(label);
      cur = cur.parentElement;
      depth++;
    }

    // Legacy apps mark sections with a styled header row rather than a heading
    // tag, so also take the nearest preceding heading-ish text in document order.
    const heading = nearestPrecedingHeading(el);
    if (heading && out.indexOf(heading) === -1) out.push(heading);
    return out.slice(-4);
  }

  function nearestPrecedingHeading(el) {
    const all = document.querySelectorAll('h1,h2,h3,h4,legend,caption,' + HEADINGISH);
    let best = '';
    for (const h of all) {
      const pos = h.compareDocumentPosition(el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        const t = norm(h.textContent);
        if (t && t.length <= 60) best = t;
      }
    }
    return best;
  }

  function rowContextOf(el) {
    const row = el.closest && el.closest('tr');
    if (!row) return undefined;
    const cells = [];
    for (const c of row.children) {
      const t = ownText(c);
      if (t) cells.push(t);
    }
    return cells.length ? cells.slice(0, 8) : undefined;
  }

  function domHintOf(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6 && cur.tagName.toLowerCase() !== 'body') {
      const tag = cur.tagName.toLowerCase();
      const nm = cur.getAttribute && cur.getAttribute('name');
      let seg = tag;
      if (nm) seg += '[name=' + nm + ']';
      else {
        let i = 0;
        let sib = cur.previousElementSibling;
        while (sib) { if (sib.tagName === cur.tagName) i++; sib = sib.previousElementSibling; }
        seg += '[' + i + ']';
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join('/');
  }

  const SELECTOR = [
    'input:not([type=hidden])', 'select', 'textarea', 'button', 'a[href]',
    '[role=button]', '[role=link]', '[role=tab]', '[role=menuitem]',
    'h1', 'h2', 'h3', 'h4', 'legend', 'caption',
    '[class*=sect]', '[class*=head]', '[class*=title]',
    '[class*=err]', '[class*=warn]', '[class*=alert]', '[class*=msg]', '[class*=notice]',
    '[role=dialog]', '[role=alertdialog]', '[role=alert]', '.dialog', '.modal',
    'td', 'th', 'li', 'label',
  ].join(',');

  const registry = [];
  const nodes = [];
  const els = Array.prototype.slice.call(document.querySelectorAll(SELECTOR));

  for (const el of els) {
    if (nodes.length >= MAX_NODES) break;
    const role = roleOf(el);
    if (role === 'unknown') continue;

    const isVisible = visible(el);
    const nameInfo = accessibleName(el, role);
    const name = nameInfo[0];

    // Non-interactive noise filter: keep cells/list items only when they carry
    // text a detector or an anchor could use.
    const interactive = ['button', 'link', 'textbox', 'password', 'combobox', 'checkbox',
      'radio', 'tab', 'menuitem', 'option'].indexOf(role) >= 0;
    if (!interactive && !name) continue;
    if (!interactive && name.length > 120 && role !== 'alert') continue;
    if (!isVisible && !interactive) continue;

    const r = el.getBoundingClientRect();
    const idx = registry.length;
    registry.push(el);

    nodes.push({
      ref: String(idx),
      role: role,
      name: name,
      rawName: (function () {
        const t = norm(el.textContent);
        return t && t !== name ? t.slice(0, 120) : undefined;
      })(),
      value: role === 'password'
        ? (el.value ? '[set]' : '')
        : ('value' in el ? String(el.value == null ? '' : el.value) : undefined),
      text: interactive ? undefined : name,
      state: {
        disabled: !!el.disabled,
        readonly: !!el.readOnly,
        checked: el.type === 'checkbox' || el.type === 'radio' ? !!el.checked : undefined,
        selected: el.tagName.toLowerCase() === 'option' ? !!el.selected : undefined,
        focused: document.activeElement === el,
        hidden: !isVisible,
      },
      bounds: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      scope: scopeOf(el),
      rowContext: rowContextOf(el),
      domHint: domHintOf(el),
      nameSource: nameInfo[1],
    });
  }

  window.__cuaNodes = registry;

  const bodyText = norm(document.body ? (document.body.innerText || document.body.textContent) : '');

  return {
    url: location.href,
    title: document.title,
    nodes: nodes,
    text: bodyText.slice(0, MAX_TEXT),
    scrollY: window.scrollY,
  };
}

/** Actuate a registered node from inside the page. Used for the 'dom' fallback
 *  path and for <select>, where a coordinate click cannot pick an option. */
export function actInPage(arg) {
  const el = (window.__cuaNodes || [])[Number(arg.index)];
  if (!el) return { ok: false, detail: 'stale ref: node registry was replaced (page navigated?)' };
  try {
    if (arg.kind === 'scroll') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { ok: true, bounds: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
    }
    if (arg.kind === 'click') {
      el.click();
      return { ok: true };
    }
    if (arg.kind === 'clear') {
      el.focus();
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    if (arg.kind === 'type') {
      el.focus();
      el.value = arg.text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    if (arg.kind === 'select') {
      const want = String(arg.text).trim().toLowerCase();
      let matched = false;
      for (const o of el.options || []) {
        const label = (o.textContent || '').trim().toLowerCase();
        if (label === want || String(o.value).trim().toLowerCase() === want) {
          el.value = o.value;
          matched = true;
          break;
        }
      }
      if (!matched) {
        const available = Array.prototype.map.call(el.options || [], (o) => (o.textContent || '').trim());
        return { ok: false, detail: 'no option matching "' + arg.text + '"; available: ' + available.join(' | ') };
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, detail: 'unsupported in-page action ' + arg.kind };
  } catch (e) {
    return { ok: false, detail: String(e && e.message ? e.message : e) };
  }
}

/** Re-read live bounds for a ref without a full re-snapshot. */
export function boundsInPage(index) {
  const el = (window.__cuaNodes || [])[Number(index)];
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
