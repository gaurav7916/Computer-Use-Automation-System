/**
 * Operator console — deliberately minimal, deliberately real.
 *
 * "Real" means the specific thing the brief asks for: the human drives the SAME
 * live session the automation was using. This server runs in the same process as
 * the run, holds a reference to the same Surface and the same SessionLease, and
 * every operator action goes through the same policy guard and the same act()
 * path the automation uses. There is no second browser and no replayed copy.
 *
 * "Minimal" means what it is not: no WebSocket co-browsing, no cursor streaming,
 * no auth. The screen is a polled PNG and the controls are a picker over the
 * accessibility snapshot. That is a mock of the *presentation*, not of the
 * mechanism — swapping the polled image for a CDP-backed live view changes this
 * file and nothing else.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { LeaseToken, Surface, UISnapshot } from '../core/types.ts';
import { SessionLease } from '../core/lease.ts';
import { PolicyGuard } from '../core/policy.ts';
import { sensitiveRefs } from '../core/mask.ts';
import type { Intervention, InterventionStore, Resolution } from './intervention.ts';
import { Redactor } from '../core/redact.ts';

export interface ConsoleDeps {
  surface: Surface;
  lease: SessionLease;
  guard: PolicyGuard;
  store: InterventionStore;
  redactor: Redactor;
  port: number;
}

export class OperatorConsole {
  private server?: Server;
  private operatorToken?: LeaseToken;
  private lastSnapshot?: UISnapshot;

  private readonly deps: ConsoleDeps;

  constructor(deps: ConsoleDeps) {
    this.deps = deps;
  }

  get url(): string {
    return `http://localhost:${this.deps.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`operator console error: ${e instanceof Error ? e.message : String(e)}`);
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(this.deps.port, resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/') return this.renderList(res);
    if (parts[0] !== 'i' || !parts[1]) return notFound(res);

    const id = parts[1];
    const iv = this.deps.store.get(id);
    if (!iv) return notFound(res);
    const action = parts[2] ?? '';

    if (req.method === 'GET' && action === '') return this.renderDetail(res, iv);
    if (req.method === 'GET' && action === 'screen.png') return this.renderScreen(res);
    if (req.method === 'GET' && action === 'state.json') return this.renderState(res);

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (action === 'take') return this.take(res, iv, body);
      if (action === 'act') return this.act(res, iv, body);
      if (action === 'resume') return this.resume(res, iv, body);
    }
    return notFound(res);
  }

  /* --------------------------- actions --------------------------- */

  private take(res: ServerResponse, iv: Intervention, body: Record<string, string>): void {
    // force=true: the operator is allowed to pre-empt a wedged automation.
    // The lease records the transfer, so the audit trail shows the pre-emption.
    this.operatorToken = this.deps.lease.acquire(
      'operator',
      `operator "${body.who || 'anonymous'}" took control for ${iv.id}`,
      true,
    );
    this.deps.store.take(iv.id, body.who || 'anonymous');
    redirect(res, `/i/${iv.id}`);
  }

  private async act(res: ServerResponse, iv: Intervention, body: Record<string, string>): Promise<void> {
    if (!this.operatorToken || !this.deps.lease.isHeldBy('operator')) {
      return html(res, 400, page('Take control first', `<p class="msg">Control is held by <b>${this.deps.lease.holder}</b>. Take control before acting.</p><p><a href="/i/${iv.id}">Back</a></p>`));
    }
    const snap = this.lastSnapshot ?? (await this.deps.surface.snapshot());
    const node = snap.nodes.find((n) => n.ref === body.ref);
    const kind = (body.kind ?? 'click') as 'click' | 'type' | 'select' | 'press' | 'navigate';

    const verdict = this.deps.guard.check({
      action: kind === 'navigate' ? 'navigate' : kind === 'press' ? 'press' : kind,
      node,
      url: kind === 'navigate' ? body.url : undefined,
      phase: 'operator',
    });

    if (!verdict.allow) {
      this.deps.store.recordHumanAction(iv.id, {
        at: new Date().toISOString(), kind, targetRole: node?.role, targetName: node?.name,
        ok: false, detail: `blocked by policy: ${verdict.reason}`,
      });
      return html(res, 403, page('Blocked by policy', `<p class="msg err">${escapeHtml(verdict.reason)}</p><p><a href="/i/${iv.id}">Back</a></p>`));
    }

    let ok = false;
    let detail = '';
    try {
      const r = await this.deps.surface.act(
        {
          kind: kind === 'navigate' ? 'navigate' : kind,
          ref: body.ref,
          text: body.text,
          key: body.key || 'Enter',
          url: body.url,
        },
        this.operatorToken,
      );
      ok = r.ok;
      detail = r.detail ?? '';
    } catch (e) {
      detail = e instanceof Error ? e.message : String(e);
    }

    this.deps.store.recordHumanAction(iv.id, {
      at: new Date().toISOString(),
      kind,
      targetRole: node?.role,
      targetName: node?.name,
      text: body.text ? this.deps.redactor.text(body.text) : undefined,
      ok,
      detail,
      flagged: verdict.allow ? verdict.flag : undefined,
    });
    redirect(res, `/i/${iv.id}`);
  }

  private resume(res: ServerResponse, iv: Intervention, body: Record<string, string>): void {
    const resolution = (body.resolution ?? 'retry_step') as Resolution;
    if (this.operatorToken && this.deps.lease.isHeldBy('operator')) {
      this.deps.lease.release(this.operatorToken, `operator handed control back (${resolution})`);
      this.operatorToken = undefined;
    }
    iv.leaseHistory = [...this.deps.lease.history];
    this.deps.store.resolve(iv.id, resolution, body.notes);
    html(res, 200, page(
      'Control handed back',
      `<p class="msg ok">Resolution <b>${escapeHtml(resolution)}</b> sent. The run has resumed.</p>
       <p class="dim">Automation re-verifies the step precondition before it acts again.</p>
       <p><a href="/">All requests</a></p>`,
    ));
  }

  /* --------------------------- views --------------------------- */

  private renderList(res: ServerResponse): void {
    const items = this.deps.store.list();
    const rows = items.length
      ? items.map((i) => `
        <tr>
          <td><a href="/i/${i.id}">${i.id}</a></td>
          <td>${escapeHtml(i.reason)}</td>
          <td>${escapeHtml(i.stepId ?? '—')}</td>
          <td><span class="pill ${i.status}">${i.status}</span></td>
          <td class="dim">${escapeHtml(i.createdAt)}</td>
        </tr>`).join('')
      : `<tr><td colspan="5" class="dim">No intervention requests yet. This console stays open for the life of the run.</td></tr>`;

    html(res, 200, page('Intervention queue', `
      ${this.controlBar()}
      <table class="grid">
        <thead><tr><th>Request</th><th>Reason</th><th>Step</th><th>Status</th><th>Raised</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`));
  }

  private controlBar(): string {
    const holder = this.deps.lease.holder;
    return `
      <div class="control ${holder}">
        <span class="control-label">Control</span>
        <span class="control-holder">${holder.toUpperCase()}</span>
        <span class="control-epoch">epoch ${this.deps.lease.epoch}</span>
      </div>`;
  }

  private renderDetail(res: ServerResponse, iv: Intervention): void {
    const taken = this.deps.lease.isHeldBy('operator');
    const actions = iv.humanActions.length
      ? `<ol class="actions">${iv.humanActions.map((a) => `
          <li class="${a.ok ? 'ok' : 'err'}">
            <code>${escapeHtml(a.kind)}</code>
            ${a.targetName ? `→ ${escapeHtml(a.targetRole ?? '')} “${escapeHtml(a.targetName)}”` : ''}
            ${a.text ? `<span class="dim">= ${escapeHtml(a.text)}</span>` : ''}
            ${a.detail ? `<span class="dim">${escapeHtml(a.detail)}</span>` : ''}
          </li>`).join('')}</ol>`
      : `<p class="dim">Nothing yet. Anything you do below is recorded into the run evidence.</p>`;

    html(res, 200, page(`Request ${iv.id}`, `
      ${this.controlBar()}
      <div class="cols">
        <section>
          <h2>Why the run stopped</h2>
          <dl class="facts">
            <dt>Reason</dt><dd><b>${escapeHtml(iv.reason)}</b></dd>
            <dt>Goal</dt><dd>${escapeHtml(iv.goal)}</dd>
            ${iv.capabilityId ? `<dt>Capability</dt><dd>${escapeHtml(iv.capabilityId)} v${escapeHtml(iv.capabilityVersion ?? '')}</dd>` : ''}
            ${iv.stepId ? `<dt>Step</dt><dd>${escapeHtml(iv.stepId)} — ${escapeHtml(iv.stepDescription ?? '')}</dd>` : ''}
            ${iv.expected ? `<dt>Expected</dt><dd class="mono">${escapeHtml(iv.expected)}</dd>` : ''}
            ${iv.observed ? `<dt>Observed</dt><dd class="mono err">${escapeHtml(iv.observed)}</dd>` : ''}
            ${iv.nearest?.length ? `<dt>On screen</dt><dd class="mono dim">${escapeHtml(iv.nearest.join(', '))}</dd>` : ''}
            <dt>URL</dt><dd class="mono dim">${escapeHtml(iv.url ?? '')}</dd>
          </dl>

          <h2>Take over</h2>
          ${taken
            ? `<p class="msg ok">You hold the session. The automation cannot act until you hand control back.</p>`
            : `<form method="post" action="/i/${iv.id}/take">
                 <input name="who" placeholder="your name" value="operator" />
                 <button class="primary">Take control of this session</button>
               </form>`}

          <fieldset ${taken ? '' : 'disabled'}>
            <legend>Act on the live screen</legend>
            <form method="post" action="/i/${iv.id}/act" class="act">
              <label>Control<select name="ref" id="refSelect"><option>loading…</option></select></label>
              <label>Do<select name="kind">
                <option value="click">click</option>
                <option value="type">type</option>
                <option value="select">select option</option>
              </select></label>
              <label>Text<input name="text" placeholder="only for type / select" /></label>
              <button>Run it</button>
            </form>
            <form method="post" action="/i/${iv.id}/act" class="act">
              <label>Key<input name="key" value="Enter" /></label>
              <input type="hidden" name="kind" value="press" />
              <button>Press key</button>
            </form>
          </fieldset>

          <h2>What you did</h2>
          ${actions}

          <fieldset ${taken ? '' : 'disabled'}>
            <legend>Hand control back</legend>
            <form method="post" action="/i/${iv.id}/resume" class="resume">
              <label>Outcome<select name="resolution">
                <option value="retry_step">I fixed the screen — retry the step</option>
                <option value="step_done_continue">I did this step — continue from the next one</option>
                <option value="complete">I finished the task — verify and close</option>
                <option value="abort">Stop the run</option>
              </select></label>
              <label>Notes<input name="notes" placeholder="what you changed, for the audit trail" /></label>
              <button class="primary">Hand back</button>
            </form>
          </fieldset>
        </section>

        <section>
          <h2>Live session</h2>
          <p class="dim">Polled every 1.5s. Regulated fields are painted over before capture.</p>
          <img id="screen" src="/i/${iv.id}/screen.png" alt="live session" />
        </section>
      </div>

      <script>
        const id = ${JSON.stringify(iv.id)};
        setInterval(() => {
          const img = document.getElementById('screen');
          if (img) img.src = '/i/' + id + '/screen.png?t=' + Date.now();
        }, 1500);
        async function loadRefs() {
          try {
            const r = await fetch('/i/' + id + '/state.json');
            const s = await r.json();
            const sel = document.getElementById('refSelect');
            if (!sel) return;
            sel.innerHTML = '';
            for (const n of s.nodes) {
              const o = document.createElement('option');
              o.value = n.ref;
              o.textContent = n.role + ' — ' + (n.name || '(unnamed)') + (n.frame !== 'main' ? '  [' + n.frame + ']' : '');
              sel.appendChild(o);
            }
          } catch (e) { /* console stays usable without the picker */ }
        }
        loadRefs();
        setInterval(loadRefs, 5000);
      </script>`));
  }

  private async renderScreen(res: ServerResponse): Promise<void> {
    try {
      const snap = await this.deps.surface.snapshot();
      this.lastSnapshot = snap;
      const png = await this.deps.surface.screenshot({ maskRefs: sensitiveRefs(snap) });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(Buffer.from(png));
    } catch (e) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end(`live screen unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async renderState(res: ServerResponse): Promise<void> {
    const snap = this.lastSnapshot ?? (await this.deps.surface.snapshot());
    this.lastSnapshot = snap;
    const nodes = snap.nodes
      .filter((n) => !n.state.hidden)
      .filter((n) => ['button', 'link', 'textbox', 'password', 'combobox', 'checkbox', 'radio'].includes(n.role))
      .map((n) => ({ ref: n.ref, role: n.role, name: n.name, frame: n.frame }));
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ url: snap.url, nodes }));
  }
}

/* --------------------------- plumbing --------------------------- */

function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const out: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
      resolve(out);
    });
  });
}

function html(res: ServerResponse, code: number, body: string): void {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

function redirect(res: ServerResponse, to: string): void {
  res.writeHead(303, { location: to });
  res.end();
}

function notFound(res: ServerResponse): void {
  html(res, 404, page('Not found', '<p class="msg">No such request. <a href="/">Back to the queue</a></p>'));
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * One template. The console has exactly one job — make it obvious who holds the
 * session — so the control bar is the only loud element and everything else is
 * quiet monospace.
 */
function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · operator console</title>
<style>
  :root{
    --bg:#12161B; --panel:#181D24; --line:#2A323C; --ink:#D6DEE8; --dim:#7C8899;
    --automation:#4FB3C9; --operator:#E0A33E; --none:#5B6673; --err:#E2725B; --ok:#6FBF8B;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
       font:13px/1.55 ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace}
  header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;gap:14px;align-items:baseline}
  header b{letter-spacing:.14em;text-transform:uppercase;font-size:11px;color:var(--dim)}
  header h1{margin:0;font-size:15px;font-weight:600}
  main{padding:20px;max-width:1180px}
  a{color:var(--automation)}
  h2{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);
     margin:26px 0 10px;border-bottom:1px solid var(--line);padding-bottom:6px}
  .control{display:flex;align-items:baseline;gap:14px;padding:12px 16px;margin-bottom:6px;
     border:1px solid var(--line);border-left-width:4px;background:var(--panel)}
  .control.automation{border-left-color:var(--automation)}
  .control.operator{border-left-color:var(--operator)}
  .control.none{border-left-color:var(--none)}
  .control-label{font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--dim)}
  .control-holder{font-size:20px;letter-spacing:.08em}
  .control.automation .control-holder{color:var(--automation)}
  .control.operator .control-holder{color:var(--operator)}
  .control-epoch{margin-left:auto;color:var(--dim);font-size:11px}
  .cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px}
  @media (max-width:900px){.cols{grid-template-columns:1fr}}
  table.grid{width:100%;border-collapse:collapse;margin-top:12px}
  table.grid th{text-align:left;font-size:10px;letter-spacing:.14em;text-transform:uppercase;
     color:var(--dim);border-bottom:1px solid var(--line);padding:8px 10px}
  table.grid td{padding:8px 10px;border-bottom:1px solid var(--line)}
  dl.facts{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0}
  dl.facts dt{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.1em}
  dl.facts dd{margin:0}
  .mono{word-break:break-word}
  .dim{color:var(--dim)}
  .err{color:var(--err)}
  .ok{color:var(--ok)}
  .pill{padding:2px 8px;border:1px solid var(--line);font-size:11px}
  .pill.open{color:var(--operator);border-color:var(--operator)}
  .pill.resolved{color:var(--ok);border-color:var(--ok)}
  fieldset{border:1px solid var(--line);background:var(--panel);padding:14px 16px;margin:14px 0}
  fieldset[disabled]{opacity:.45}
  legend{font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);padding:0 6px}
  form.act,form.resume{display:flex;flex-wrap:wrap;gap:10px;align-items:end}
  label{display:flex;flex-direction:column;gap:4px;font-size:10px;letter-spacing:.12em;
        text-transform:uppercase;color:var(--dim)}
  input,select{background:#0D1116;color:var(--ink);border:1px solid var(--line);padding:7px 9px;
        font:inherit;min-width:150px}
  input:focus,select:focus,button:focus{outline:2px solid var(--automation);outline-offset:1px}
  button{background:transparent;color:var(--ink);border:1px solid var(--line);padding:7px 14px;
        font:inherit;cursor:pointer}
  button:hover{border-color:var(--automation)}
  button.primary{border-color:var(--operator);color:var(--operator)}
  .msg{padding:10px 14px;border:1px solid var(--line);background:var(--panel)}
  .msg.ok{border-left:3px solid var(--ok)}
  .msg.err{border-left:3px solid var(--err)}
  ol.actions{padding-left:20px;margin:0}
  ol.actions li{margin:4px 0}
  ol.actions li.err{color:var(--err)}
  img#screen{width:100%;border:1px solid var(--line);background:#000}
</style></head>
<body>
<header><b>Operator console</b><h1>${escapeHtml(title)}</h1></header>
<main>${body}</main>
</body></html>`;
}
