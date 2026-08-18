/**
 * The web driver.
 *
 * Design position, stated once because it drives everything below:
 *
 *   We PERCEIVE like a screen reader and ACT like a human.
 *
 * Perception goes through the accessibility-shaped snapshot in
 * perceive.browser.js, never CSS selectors, because that is the only
 * representation that also exists on a Win32/WPF desktop app.
 *
 * Actuation defaults to real input events at real coordinates (mouse.click,
 * keyboard.type) rather than element.click(). Legacy enterprise apps hang
 * behaviour off mousedown/keyup/blur handlers that a synthetic .click() never
 * fires, and coordinate input is also the only thing available on a desktop
 * surface. The programmatic path exists as an explicit, logged fallback for the
 * cases coordinates cannot handle (obscured elements, <select> options).
 */

import { chromium } from 'playwright';
import type { Browser, BrowserContext, Frame, Page } from 'playwright';
import { collectSnapshot, actInPage, boundsInPage } from './perceive.browser.js';
import type {
  ActResult, LeaseToken, Surface, SurfaceAction, UINode, UISnapshot,
} from '../../core/types.ts';
import { SessionLease } from '../../core/lease.ts';

interface RawSnapshot {
  url: string;
  title: string;
  nodes: Omit<UINode, 'frame'>[];
  text: string;
}

export interface WebSurfaceOptions {
  headless?: boolean;
  viewport?: { width: number; height: number };
  slowMo?: number;
  defaultTimeoutMs?: number;
}

export class WebSurface implements Surface {
  readonly kind = 'web' as const;
  private browser!: Browser;
  private context!: BrowserContext;
  private pageRef!: Page;
  private frameIndex: Frame[] = [];
  private readonly lease: SessionLease;
  private readonly opts: Required<WebSurfaceOptions>;

  private constructor(lease: SessionLease, opts: Required<WebSurfaceOptions>) {
    this.lease = lease;
    this.opts = opts;
  }

  static async launch(lease: SessionLease, opts: WebSurfaceOptions = {}): Promise<WebSurface> {
    const full: Required<WebSurfaceOptions> = {
      headless: opts.headless ?? true,
      viewport: opts.viewport ?? { width: 1280, height: 900 },
      slowMo: opts.slowMo ?? 0,
      defaultTimeoutMs: opts.defaultTimeoutMs ?? 10_000,
    };
    const s = new WebSurface(lease, full);
    s.browser = await chromium.launch({ headless: full.headless, slowMo: full.slowMo });
    s.context = await s.browser.newContext({ viewport: full.viewport });
    s.context.setDefaultTimeout(full.defaultTimeoutMs);
    s.pageRef = await s.context.newPage();
    return s;
  }

  /** Exposed so the operator console can drive the *same* page. */
  get page(): Page {
    return this.pageRef;
  }

  async location(): Promise<{ url: string; title: string }> {
    return { url: this.pageRef.url(), title: await this.pageRef.title().catch(() => '') };
  }

  private framePath(f: Frame): string {
    if (f === this.pageRef.mainFrame()) return 'main';
    const parts: string[] = [];
    let cur: Frame | null = f;
    while (cur && cur !== this.pageRef.mainFrame()) {
      const parent: Frame | null = cur.parentFrame();
      const name = cur.name();
      if (name) parts.unshift(name);
      else {
        const sibs = parent ? parent.childFrames() : [];
        parts.unshift(`f${Math.max(0, sibs.indexOf(cur))}`);
      }
      cur = parent;
    }
    return ['main', ...parts].join('>');
  }

  /** Reads are lease-free: watching is always safe. */
  async snapshot(): Promise<UISnapshot> {
    await this.settle();
    const frames = this.pageRef.frames();
    this.frameIndex = frames;
    const nodes: UINode[] = [];
    const framePaths: string[] = [];
    const texts: string[] = [];

    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i]!;
      const path = this.framePath(frame);
      framePaths.push(path);
      let raw: RawSnapshot;
      try {
        raw = (await frame.evaluate(collectSnapshot, { maxNodes: 400 })) as RawSnapshot;
      } catch {
        // Detached or cross-origin frame — record the gap rather than pretending.
        continue;
      }
      for (const n of raw.nodes) {
        nodes.push({ ...(n as UINode), frame: path, ref: `${i}:${n.ref}` });
      }
      if (raw.text) texts.push(raw.text);
    }

    return {
      url: this.pageRef.url(),
      title: await this.pageRef.title().catch(() => ''),
      frames: framePaths,
      nodes,
      text: texts.join('\n').slice(0, 40_000),
      capturedAt: new Date().toISOString(),
    };
  }

  private parseRef(ref: string): { frame: Frame; index: number } {
    const [fi, ni] = ref.split(':');
    const frame = this.frameIndex[Number(fi)];
    if (!frame) throw new Error(`stale frame ref "${ref}" — re-snapshot before acting`);
    return { frame, index: Number(ni) };
  }

  private async frameOffset(frame: Frame): Promise<{ x: number; y: number }> {
    if (frame === this.pageRef.mainFrame()) return { x: 0, y: 0 };
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      return box ? { x: box.x, y: box.y } : { x: 0, y: 0 };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  async act(action: SurfaceAction, token: LeaseToken): Promise<ActResult> {
    this.lease.assert(token);

    if (action.kind === 'wait') {
      await sleep(action.ms ?? 500);
      return { ok: true };
    }

    if (action.kind === 'navigate') {
      if (!action.url) return { ok: false, detail: 'navigate requires a url' };
      await this.pageRef.goto(action.url, { waitUntil: 'domcontentloaded' });
      await this.settle();
      return { ok: true, navigated: true };
    }

    if (action.kind === 'press') {
      await this.pageRef.keyboard.press(action.key ?? 'Enter');
      await this.settle();
      return { ok: true };
    }

    if (!action.ref) return { ok: false, detail: `${action.kind} requires a ref` };
    const { frame, index } = this.parseRef(action.ref);
    const mode = action.mode ?? 'human';

    // <select> has no honest coordinate story in a headless browser; the option
    // list is browser chrome. Documented exception to the human-input rule.
    if (action.kind === 'select') {
      const res = (await frame.evaluate(actInPage, {
        kind: 'select', index, text: action.text ?? '',
      })) as ActResult;
      await this.settle();
      return res;
    }

    if (action.kind === 'scroll') {
      await frame.evaluate(actInPage, { kind: 'scroll', index });
      return { ok: true };
    }

    if (action.kind === 'clear') {
      const res = (await frame.evaluate(actInPage, { kind: 'clear', index })) as ActResult;
      return res;
    }

    const urlBefore = this.pageRef.url();

    if (mode === 'dom') {
      const res = (await frame.evaluate(actInPage, {
        kind: action.kind === 'type' ? 'type' : 'click',
        index,
        text: action.text ?? '',
      })) as ActResult;
      await this.settle();
      return { ...res, navigated: this.pageRef.url() !== urlBefore, detail: `${res.detail ?? ''} (dom fallback)`.trim() };
    }

    // ---- human path: scroll into view, click real coordinates ----
    const bounds = (await frame.evaluate(boundsInPage, index)) as
      | { x: number; y: number; w: number; h: number }
      | null;
    if (!bounds) return { ok: false, detail: 'ref no longer present in page registry' };
    if (bounds.w <= 0 || bounds.h <= 0) {
      return { ok: false, detail: 'control has zero size (hidden or collapsed)' };
    }
    const off = await this.frameOffset(frame);
    const px = off.x + bounds.x + bounds.w / 2;
    const py = off.y + bounds.y + bounds.h / 2;

    try {
      await this.pageRef.mouse.move(px, py);
      await this.pageRef.mouse.click(px, py);
    } catch (e) {
      return { ok: false, detail: `coordinate click failed: ${errMsg(e)}` };
    }

    if (action.kind === 'type') {
      await frame.evaluate(actInPage, { kind: 'clear', index });
      await this.pageRef.keyboard.type(action.text ?? '', { delay: 12 });
      // blur so legacy onchange validation fires before we assert anything
      await this.pageRef.keyboard.press('Tab').catch(() => {});
    }

    await this.settle();
    return { ok: true, navigated: this.pageRef.url() !== urlBefore };
  }

  /**
   * Bounded wait for the page to stop moving. We do not use networkidle: legacy
   * apps often hold a long-poll open forever and networkidle never fires.
   * Instead: document ready + two consecutive identical DOM size readings.
   */
  private async settle(maxMs = 4000): Promise<void> {
    const started = Date.now();
    try {
      await this.pageRef.waitForLoadState('domcontentloaded', { timeout: maxMs });
    } catch { /* keep going; a slow load is a runtime condition, not a crash */ }
    let last = -1;
    let stable = 0;
    while (Date.now() - started < maxMs) {
      let size = -1;
      try {
        size = (await this.pageRef.mainFrame().evaluate(
          () => document.documentElement.innerHTML.length,
        )) as number;
      } catch {
        await sleep(80);
        continue;
      }
      if (size === last) {
        stable += 1;
        if (stable >= 2) return;
      } else {
        stable = 0;
        last = size;
      }
      await sleep(90);
    }
  }

  /**
   * Screenshot with in-page masking. We paint over sensitive controls *before*
   * capture rather than post-processing the PNG, so the raw pixels never exist.
   */
  async screenshot(opts: { maskRefs?: string[] } = {}): Promise<Uint8Array> {
    const masked: { frame: Frame; index: number }[] = [];
    for (const ref of opts.maskRefs ?? []) {
      try {
        masked.push(this.parseRef(ref));
      } catch { /* stale ref, nothing to mask */ }
    }
    const byFrame = new Map<Frame, number[]>();
    for (const m of masked) {
      const list = byFrame.get(m.frame) ?? [];
      list.push(m.index);
      byFrame.set(m.frame, list);
    }
    for (const [frame, idxs] of byFrame) {
      await frame.evaluate((indices: number[]) => {
        const reg = (window as unknown as { __cuaNodes?: HTMLElement[] }).__cuaNodes ?? [];
        for (const i of indices) {
          const el = reg[i];
          if (!el) continue;
          el.setAttribute('data-cua-mask-prev', el.getAttribute('style') ?? '');
          el.style.color = 'transparent';
          el.style.textShadow = 'none';
          el.style.backgroundColor = '#101418';
          el.style.outline = '2px solid #101418';
        }
      }, idxs).catch(() => {});
    }

    // fullPage, because a viewport-only capture silently cut off everything below
    // the fold — and the evidence trail is worthless if the row that explains the
    // failure is the one that got cropped.
    const png = await this.pageRef.screenshot({ fullPage: true });

    for (const [frame, idxs] of byFrame) {
      await frame.evaluate((indices: number[]) => {
        const reg = (window as unknown as { __cuaNodes?: HTMLElement[] }).__cuaNodes ?? [];
        for (const i of indices) {
          const el = reg[i];
          if (!el) continue;
          el.setAttribute('style', el.getAttribute('data-cua-mask-prev') ?? '');
          el.removeAttribute('data-cua-mask-prev');
        }
      }, idxs).catch(() => {});
    }
    return png;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
