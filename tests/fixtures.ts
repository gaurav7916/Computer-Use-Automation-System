import type { UINode, UISnapshot } from '../src/core/types.ts';

let counter = 0;

export function node(partial: Partial<UINode> & Pick<UINode, 'role'>): UINode {
  counter += 1;
  return {
    ref: partial.ref ?? `0:${counter}`,
    role: partial.role,
    name: partial.name ?? '',
    value: partial.value,
    text: partial.text,
    state: { hidden: false, ...(partial.state ?? {}) },
    bounds: partial.bounds ?? { x: 0, y: 0, w: 80, h: 20 },
    frame: partial.frame ?? 'main',
    scope: partial.scope ?? [],
    rowContext: partial.rowContext,
    domHint: partial.domHint,
    nameSource: partial.nameSource ?? 'text',
  };
}

export function snapshot(nodes: UINode[], over: Partial<UISnapshot> = {}): UISnapshot {
  return {
    url: over.url ?? 'http://localhost:8080/member?mid=12345',
    title: over.title ?? 'Member Detail - Meridian Core',
    frames: over.frames ?? ['main', 'main>masthead'],
    nodes,
    text: over.text ?? nodes.map((n) => n.name).filter(Boolean).join(' '),
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** The member detail screen: legacy table, balances identified only by their row. */
export function memberDetailSnapshot(balance = '18,340.72'): UISnapshot {
  const accountsRow = (type: string, num: string, status: string, bal: string): UINode[] => {
    const row = [type, num, status, bal];
    return [
      node({ role: 'cell', name: type, rowContext: row, scope: ['Deposit Accounts'], domHint: `table[1]/tr[1]/td[0]` }),
      node({ role: 'cell', name: num, rowContext: row, scope: ['Deposit Accounts'] }),
      node({ role: 'cell', name: status, rowContext: row, scope: ['Deposit Accounts'] }),
      node({ role: 'cell', name: bal, rowContext: row, scope: ['Deposit Accounts'], domHint: `table[1]/tr[1]/td[3]` }),
    ];
  };

  return snapshot(
    [
      node({ role: 'link', name: 'Member Services', frame: 'main>masthead' }),
      node({ role: 'link', name: 'Sign Out', frame: 'main>masthead' }),
      node({ role: 'cell', name: 'Member Name', rowContext: ['Member Name', 'Dolores Ncube'] }),
      node({ role: 'cell', name: 'Dolores Ncube', rowContext: ['Member Name', 'Dolores Ncube'] }),
      node({ role: 'cell', name: 'Tax ID', rowContext: ['Tax ID', '512-88-4417'] }),
      node({ role: 'cell', name: '512-88-4417', rowContext: ['Tax ID', '512-88-4417'] }),
      ...accountsRow('Checking', '001-4471', 'Open', '1,204.18'),
      ...accountsRow('Savings', '002-4471', 'Open', balance),
      node({ role: 'button', name: 'Open Sub-Account', scope: ['Member Detail'] }),
      node({ role: 'link', name: 'Back to Member Services' }),
    ],
    { text: `Member Detail Dolores Ncube Deposit Accounts Checking Savings ${balance}` },
  );
}

/** The search screen: label lives in the adjacent table cell, not in a <label>. */
export function homeSnapshot(): UISnapshot {
  return snapshot(
    [
      node({ role: 'link', name: 'Member Services', frame: 'main>masthead' }),
      node({
        role: 'textbox', name: 'Member ID', nameSource: 'rowLabel',
        rowContext: ['Member ID'], scope: ['Member Services'], domHint: 'form[0]/table[0]/tr[0]/td[1]/input[name=mid]',
      }),
      node({ role: 'button', name: 'Look Up', scope: ['Member Services'] }),
    ],
    { url: 'http://localhost:8080/home', title: 'Member Services', text: 'Member Services Member ID Look Up' },
  );
}
