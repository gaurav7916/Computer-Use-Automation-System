/**
 * MERIDIAN CORE — Member Services.
 *
 * A stand-in for the thing we cannot be given access to: a back-office banking
 * screen. It is written to be *hostile* in the specific ways the brief describes,
 * because a proxy target that is easy to automate proves nothing:
 *
 *   - server-rendered, full page loads, no client framework
 *   - nested table layout, <font> tags, inline onclick
 *   - no ids, no test ids, no aria; the only thing connecting a label to a field
 *     is that they are adjacent <td>s
 *   - an iframe masthead, so any perception layer has to walk frames
 *   - form control names like f_ctl03 that carry no meaning
 *
 * It also produces the runtime conditions that make replay interesting:
 *   record not found, permission denied, validation error, modal interstitial,
 *   transient backend error, session expiry, slow response.
 *
 * Two tenants run the same product with different branding and different labels,
 * which is what the cross-tenant override story is demonstrated against.
 *
 * The /_control endpoints are a TEST HOOK for arming failures. They are outside
 * the agent's route allowlist on purpose — the harness arms them over plain HTTP,
 * the automation can never reach them.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

/* ------------------------------ config ------------------------------ */

const args = process.argv.slice(2);
const argOf = (name: string, dflt: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
};

const PORT = Number(argOf('port', '8080'));
const TENANT = argOf('tenant', 'base');

interface Branding {
  institution: string;
  product: string;
  accent: string;
  memberIdLabel: string;
  lookupButton: string;
  subAccountButton: string;
  greetsWithNotice: boolean;
}

const BRANDING: Record<string, Branding> = {
  base: {
    institution: 'Bellweather Credit Union',
    product: 'Meridian Core',
    accent: '#1F4E79',
    memberIdLabel: 'Member ID',
    lookupButton: 'Look Up',
    subAccountButton: 'Open Sub-Account',
    greetsWithNotice: false,
  },
  westside: {
    institution: 'Westside Community Bank',
    product: 'Meridian Core',
    accent: '#6B2D2D',
    // Same vendor product, different configured labels. This is the whole
    // multi-tenant problem in miniature.
    memberIdLabel: 'Customer Number',
    lookupButton: 'Search',
    subAccountButton: 'New Sub-Account',
    greetsWithNotice: true,
  },
};

const brand = BRANDING[TENANT] ?? BRANDING.base!;

/* ------------------------------ data ------------------------------ */

interface Account { number: string; type: string; status: string; balance: string; }
interface Member { id: string; name: string; ssn: string; since: string; accounts: Account[]; }

const MEMBERS: Record<string, Member> = {
  '12345': {
    id: '12345', name: 'Dolores Ncube', ssn: '512-88-4417', since: '2011-03-14',
    accounts: [
      { number: '001-4471', type: 'Checking', status: 'Open', balance: '1,204.18' },
      { number: '002-4471', type: 'Savings', status: 'Open', balance: '18,340.72' },
      { number: '005-4471', type: 'Certificate', status: 'Matured', balance: '5,000.00' },
    ],
  },
  '23456': {
    id: '23456', name: 'Marcus Fenwick', ssn: '431-20-9096', since: '2019-08-02',
    accounts: [
      { number: '001-9982', type: 'Checking', status: 'Open', balance: '312.09' },
      { number: '002-9982', type: 'Savings', status: 'Open', balance: '2,750.00' },
    ],
  },
  '55555': {
    id: '55555', name: 'Priya Raghunathan', ssn: '229-45-1180', since: '2005-11-30',
    accounts: [
      { number: '001-3310', type: 'Checking', status: 'Open', balance: '8,015.44' },
      { number: '002-3310', type: 'Savings', status: 'Open', balance: '44,921.03' },
    ],
  },
};

const RESTRICTED = new Set(['99999']);

/* --------------------------- test hooks --------------------------- */

type InjectMode = 'notice' | 'error' | 'expire' | 'slow' | 'validation' | 'none';
let armed: { mode: InjectMode; count: number } = { mode: 'none', count: 0 };

function consumeInjection(): InjectMode {
  if (armed.count <= 0) return 'none';
  armed.count -= 1;
  return armed.mode;
}

/* --------------------------- sessions --------------------------- */

const sessions = new Map<string, { user: string; startedAt: number }>();

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  }
  return out;
}

/* --------------------------- rendering --------------------------- */

const STYLE = `
  body{margin:0;background:#DCE3EA;font-family:Verdana,Geneva,sans-serif;font-size:11px;color:#12232E}
  table{border-collapse:collapse}
  /* Fills the window. The period look comes from the frameset, the nested tables
     and the control naming — not from a 940px column with dead space beside it. */
  .frame{width:100%;box-sizing:border-box;margin:0;min-height:100vh;
        display:flex;flex-direction:column;background:#FFF;border:1px solid #9AAAB8}
  .sect{background:${brand.accent};color:#FFF;font-weight:bold;padding:4px 8px;font-size:11px;
        letter-spacing:.06em;text-transform:uppercase}
  .pane{padding:12px 14px}
  .lbl{background:#EEF2F6;padding:5px 10px;border:1px solid #C7D2DC;white-space:nowrap;text-align:right;width:150px}
  .fld{padding:5px 10px;border:1px solid #C7D2DC}
  .grid td,.grid th{border:1px solid #C7D2DC;padding:5px 9px}
  .grid th{background:#EEF2F6;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:.05em}
  .num{text-align:right;font-family:"Courier New",monospace}
  input[type=text],input[type=password],select{border:1px solid #8FA3B4;padding:3px 5px;
        font-family:Verdana,sans-serif;font-size:11px;background:#FFF}
  input[type=submit],button{border:1px solid #7A8C9B;background:#E7EDF3;padding:4px 14px;
        font-family:Verdana,sans-serif;font-size:11px;cursor:pointer}
  .err{background:#FBE9E7;border:1px solid #C0392B;color:#8E2A20;padding:8px 12px;margin:10px 0}
  .warn{background:#FFF6DF;border:1px solid #C79A2E;padding:8px 12px;margin:10px 0}
  .modal{background:#FFF;border:3px solid ${brand.accent};padding:18px 22px;width:520px;margin:60px auto}
  a{color:${brand.accent}}
  .foot{margin-top:auto;padding:8px 14px;color:#6B7C8B;border-top:1px solid #C7D2DC;font-size:10px}
`;

function chrome(title: string, body: string, opts: { frames?: boolean } = {}): string {
  const masthead = opts.frames === false ? '' :
    `<iframe src="/chrome/masthead" name="masthead" width="100%" height="52" frameborder="0" scrolling="no"></iframe>`;
  return `<!doctype html>
<html><head><title>${title} - ${brand.product}</title><style>${STYLE}</style></head>
<body>
<div class="frame">
${masthead}
${body}
<div class="foot">${brand.product} 8.4.2 &nbsp;|&nbsp; ${brand.institution} &nbsp;|&nbsp; tenant: ${TENANT}</div>
</div>
</body></html>`;
}

function send(res: ServerResponse, code: number, html: string, headers: Record<string, string> = {}): void {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(html);
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string> = {}): void {
  res.writeHead(302, { location: to, ...headers });
  res.end();
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function readForm(req: IncomingMessage): Promise<Record<string, string>> {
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ pages ------------------------------ */

function loginPage(message?: string): string {
  return chrome('Sign In', `
<div class="sect">Operator Sign In</div>
<div class="pane">
${message ? `<div class="warn">${esc(message)}</div>` : ''}
<form method="post" action="/login">
<table cellpadding="0" cellspacing="0"><tr>
  <td class="lbl">Operator ID</td>
  <td class="fld"><input type="text" name="f_ctl01" size="24"></td>
</tr><tr>
  <td class="lbl">Passcode</td>
  <td class="fld"><input type="password" name="f_ctl02" size="24"></td>
</tr><tr>
  <td class="lbl">&nbsp;</td>
  <td class="fld"><input type="submit" value="Sign In"></td>
</tr></table>
</form>
<p><font size="1" color="#6B7C8B">Unauthorized access is prohibited and monitored.
Use of this system constitutes consent to monitoring.</font></p>
</div>`, { frames: false });
}

function homePage(message?: string): string {
  return chrome('Member Services', `
<div class="sect">Member Services</div>
<div class="pane">
${message ? `<div class="warn">${esc(message)}</div>` : ''}
<form method="get" action="/member">
<table cellpadding="0" cellspacing="0"><tr>
  <td class="lbl">${brand.memberIdLabel}</td>
  <td class="fld"><input type="text" name="mid" size="14" maxlength="5"></td>
  <td class="fld"><input type="submit" value="${brand.lookupButton}"></td>
</tr></table>
</form>
<p><font size="1">Enter a 5 digit ${brand.memberIdLabel.toLowerCase()}.
For household lookups use the Relationship module.</font></p>
</div>`);
}

function noticePage(back: string): string {
  // A GET form throws away the query string in its own action and rebuilds it from
  // the form fields, so the parameters identifying the interrupted request have to
  // ride along as hidden inputs. Without them Acknowledge returned to "/member?"
  // with no member id and the step that resumed had nothing to read.
  // It stays a submit button on purpose: the recovery rule targets it by role.
  const [path, query = ''] = back.split('?');
  const carry = [...new URLSearchParams(query)]
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('\n      ');
  return chrome('System Notice', `
<div class="modal">
  <div class="sect">System Notice</div>
  <div class="pane">
    <p><b>Scheduled maintenance advisory.</b></p>
    <p>Nightly batch posting completes at 02:15 local time. Balances shown before
    completion may exclude in-flight items. This notice appears once per session.</p>
    <form method="get" action="${path}">
      ${carry}
      <input type="submit" value="Acknowledge">
    </form>
  </div>
</div>`, { frames: false });
}

function errorPage(back: string): string {
  return chrome('Service Error', `
<div class="sect">Service Error</div>
<div class="pane">
  <div class="err">
    <b>The servicing tier is temporarily unavailable.</b><br>
    Reference SVC-5031. Please try again in a moment.
  </div>
  <p><a href="${back}">Retry</a></p>
</div>`);
}

function notFoundPage(mid: string): string {
  return chrome('Member Services', `
<div class="sect">Member Services</div>
<div class="pane">
  <div class="err">No member record found for ${esc(mid)}.</div>
  <p>Check the number and try again, or search by name in the Relationship module.</p>
  <form method="get" action="/member">
  <table cellpadding="0" cellspacing="0"><tr>
    <td class="lbl">${brand.memberIdLabel}</td>
    <td class="fld"><input type="text" name="mid" size="14" maxlength="5"></td>
    <td class="fld"><input type="submit" value="${brand.lookupButton}"></td>
  </tr></table>
  </form>
</div>`);
}

function deniedPage(mid: string): string {
  return chrome('Member Services', `
<div class="sect">Member Services</div>
<div class="pane">
  <div class="err">
    Access denied. Your role does not permit servicing of member ${esc(mid)}.<br>
    This record is flagged RESTRICTED. Contact the Security Administrator.
  </div>
  <p><a href="/home">Return to Member Services</a></p>
</div>`);
}

function memberPage(m: Member): string {
  const rows = m.accounts.map((a) => `
    <tr>
      <td>${esc(a.type)}</td>
      <td>${esc(a.number)}</td>
      <td>${esc(a.status)}</td>
      <td class="num">${esc(a.balance)}</td>
    </tr>`).join('');

  return chrome('Member Detail', `
<div class="sect">Member Detail</div>
<div class="pane">
<table cellpadding="0" cellspacing="0"><tr>
  <td class="lbl">Member Name</td><td class="fld"><b>${esc(m.name)}</b></td>
  <td class="lbl">Member Since</td><td class="fld">${esc(m.since)}</td>
</tr><tr>
  <td class="lbl">Member ID</td><td class="fld">${esc(m.id)}</td>
  <td class="lbl">Tax ID</td><td class="fld">${esc(m.ssn)}</td>
</tr></table>

<br>
<div class="sect">Deposit Accounts</div>
<table class="grid" cellpadding="0" cellspacing="0" width="100%">
  <tr><th>Type</th><th>Account</th><th>Status</th><th>Current Balance</th></tr>
  ${rows}
</table>

<br>
<form method="get" action="/subaccount/new">
  <input type="hidden" name="mid" value="${esc(m.id)}">
  <input type="submit" value="${brand.subAccountButton}">
</form>
<p><a href="/home">Back to Member Services</a></p>
</div>`);
}

function subAccountForm(m: Member, error?: string): string {
  return chrome('New Sub-Account', `
<div class="sect">Open Sub-Account &mdash; ${esc(m.name)}</div>
<div class="pane">
${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="post" action="/subaccount/review">
<input type="hidden" name="mid" value="${esc(m.id)}">
<table cellpadding="0" cellspacing="0">
<tr><td class="lbl">Account Type</td><td class="fld">
  <select name="f_ctl11">
    <option value="">-- select --</option>
    <option value="SAV">Savings</option>
    <option value="MMK">Money Market</option>
    <option value="HOL">Holiday Club</option>
  </select></td></tr>
<tr><td class="lbl">Initial Deposit</td><td class="fld">
  <input type="text" name="f_ctl12" size="12"> <font size="1">USD</font></td></tr>
<tr><td class="lbl">Purpose Code</td><td class="fld">
  <input type="text" name="f_ctl13" size="12" maxlength="4"></td></tr>
<tr><td class="lbl">Identity Verified</td><td class="fld">
  <input type="checkbox" name="f_ctl14" value="Y"> Member identity confirmed in person or by callback</td></tr>
<tr><td class="lbl">&nbsp;</td><td class="fld">
  <input type="submit" value="Continue to Review"></td></tr>
</table>
</form>
<p><a href="/member?mid=${esc(m.id)}">Cancel</a></p>
</div>`);
}

function reviewPage(m: Member, f: Record<string, string>): string {
  const types: Record<string, string> = { SAV: 'Savings', MMK: 'Money Market', HOL: 'Holiday Club' };
  return chrome('Review', `
<div class="sect">Review New Sub-Account</div>
<div class="pane">
<div class="warn">Confirming will open a live account and post the initial deposit. This cannot be undone from this screen.</div>
<table class="grid" cellpadding="0" cellspacing="0">
  <tr><th>Member</th><td>${esc(m.name)} (${esc(m.id)})</td></tr>
  <tr><th>Account Type</th><td>${esc(types[f.f_ctl11 ?? ''] ?? f.f_ctl11 ?? '')}</td></tr>
  <tr><th>Initial Deposit</th><td class="num">${esc(f.f_ctl12 ?? '')}</td></tr>
  <tr><th>Purpose Code</th><td>${esc(f.f_ctl13 ?? '')}</td></tr>
</table>
<br>
<form method="post" action="/subaccount/confirm">
  <input type="hidden" name="mid" value="${esc(m.id)}">
  <input type="hidden" name="f_ctl11" value="${esc(f.f_ctl11 ?? '')}">
  <input type="hidden" name="f_ctl12" value="${esc(f.f_ctl12 ?? '')}">
  <input type="submit" value="Confirm and Open Account">
</form>
<p><a href="/subaccount/new?mid=${esc(m.id)}">Amend details</a></p>
</div>`);
}

function confirmationPage(m: Member, ref: string): string {
  return chrome('Confirmation', `
<div class="sect">Sub-Account Opened</div>
<div class="pane">
<p><b>Confirmation number ${esc(ref)}</b></p>
<table class="grid" cellpadding="0" cellspacing="0">
  <tr><th>Member</th><td>${esc(m.name)} (${esc(m.id)})</td></tr>
  <tr><th>Status</th><td>Open</td></tr>
</table>
<p><a href="/member?mid=${esc(m.id)}">Return to member</a></p>
</div>`);
}

/* ------------------------------ router ------------------------------ */

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const path = url.pathname;
  const jar = cookies(req);
  const sid = jar.sid;
  const authed = !!sid && sessions.has(sid);

  // ---- test hooks (outside the agent's allowlist by design) ----
  if (path === '/_control/arm') {
    armed = {
      mode: (url.searchParams.get('mode') ?? 'none') as InjectMode,
      count: Number(url.searchParams.get('count') ?? '1'),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ armed }));
  }
  if (path === '/_control/reset') {
    armed = { mode: 'none', count: 0 };
    sessions.clear();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (path === '/_control/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ tenant: TENANT, armed, sessions: sessions.size }));
  }

  if (path === '/chrome/masthead') {
    return send(res, 200, `<!doctype html><html><head><style>
      body{margin:0;font-family:Verdana,sans-serif;font-size:11px}
      .bar{background:${brand.accent};color:#fff;padding:9px 14px;display:flex;justify-content:space-between}
      .bar a{color:#DCE9F5;margin-left:14px}
      </style></head><body><div class="bar">
      <span><b>${brand.institution}</b> &nbsp;&middot;&nbsp; ${brand.product}</span>
      <span><a href="/home" target="_top">Member Services</a><a href="/logout" target="_top">Sign Out</a></span>
      </div></body></html>`);
  }

  if (path === '/') return send(res, 200, loginPage(url.searchParams.get('m') ?? undefined));

  if (path === '/login' && req.method === 'POST') {
    const f = await readForm(req);
    if (!f.f_ctl01 || !f.f_ctl02) return send(res, 200, loginPage('Operator ID and passcode are required.'));
    const newSid = randomUUID();
    sessions.set(newSid, { user: f.f_ctl01, startedAt: Date.now() });
    return redirect(res, brand.greetsWithNotice ? '/notice?next=/home' : '/home', {
      'set-cookie': `sid=${newSid}; Path=/; HttpOnly`,
    });
  }

  if (path === '/logout') {
    if (sid) sessions.delete(sid);
    return redirect(res, '/?m=You+have+been+signed+out.');
  }

  // ---- everything below requires a session ----
  if (!authed) return redirect(res, '/?m=Your+session+has+expired.+Please+sign+in+again.');

  if (path === '/notice') {
    return send(res, 200, noticePage(url.searchParams.get('next') ?? '/home'));
  }

  if (path === '/home') return send(res, 200, homePage(url.searchParams.get('m') ?? undefined));

  if (path === '/member') {
    const mid = (url.searchParams.get('mid') ?? '').trim();

    const inject = consumeInjection();
    if (inject === 'expire') {
      sessions.delete(sid!);
      return redirect(res, '/?m=Your+session+has+expired.+Please+sign+in+again.');
    }
    if (inject === 'error') return send(res, 503, errorPage(req.url ?? '/home'));
    if (inject === 'slow') await sleep(2600);
    if (inject === 'notice') return send(res, 200, noticePage(req.url ?? '/home'));

    if (!/^\d{1,5}$/.test(mid)) {
      return send(res, 200, homePage(`"${mid}" is not a valid ${brand.memberIdLabel.toLowerCase()}. Enter up to 5 digits.`));
    }
    if (RESTRICTED.has(mid)) return send(res, 403, deniedPage(mid));

    const m = MEMBERS[mid];
    if (!m) return send(res, 200, notFoundPage(mid));
    return send(res, 200, memberPage(m));
  }

  if (path === '/subaccount/new') {
    const m = MEMBERS[(url.searchParams.get('mid') ?? '').trim()];
    if (!m) return send(res, 200, notFoundPage(url.searchParams.get('mid') ?? ''));
    return send(res, 200, subAccountForm(m));
  }

  if (path === '/subaccount/review' && req.method === 'POST') {
    const f = await readForm(req);
    const m = MEMBERS[(f.mid ?? '').trim()];
    if (!m) return send(res, 200, notFoundPage(f.mid ?? ''));
    if (consumeInjection() === 'validation') {
      return send(res, 200, subAccountForm(m, 'Purpose Code is not recognised for this product.'));
    }
    if (!f.f_ctl11) return send(res, 200, subAccountForm(m, 'Account Type is required.'));
    if (!/^[\d,]+(\.\d{2})?$/.test(f.f_ctl12 ?? '')) {
      return send(res, 200, subAccountForm(m, 'Initial Deposit must be an amount, for example 250.00'));
    }
    if (f.f_ctl14 !== 'Y') {
      return send(res, 200, subAccountForm(m, 'Identity Verified must be checked before review.'));
    }
    return send(res, 200, reviewPage(m, f));
  }

  if (path === '/subaccount/confirm' && req.method === 'POST') {
    const f = await readForm(req);
    const m = MEMBERS[(f.mid ?? '').trim()];
    if (!m) return send(res, 200, notFoundPage(f.mid ?? ''));
    const ref = `SA-${Math.floor(100000 + Math.random() * 899999)}`;
    return send(res, 200, confirmationPage(m, ref));
  }

  send(res, 404, chrome('Not Found', `<div class="pane"><div class="err">No such screen.</div>
    <p><a href="/home">Return to Member Services</a></p></div>`));
});

server.listen(PORT, () => {
  process.stdout.write(
    `Meridian Core mock listening on http://localhost:${PORT}  (tenant: ${TENANT}, ${brand.institution})\n` +
    `  members: ${Object.keys(MEMBERS).join(', ')}   restricted: ${[...RESTRICTED].join(', ')}\n` +
    `  arm a failure:  curl "http://localhost:${PORT}/_control/arm?mode=error&count=1"\n` +
    `  modes: notice | error | expire | slow | validation\n`,
  );
});
