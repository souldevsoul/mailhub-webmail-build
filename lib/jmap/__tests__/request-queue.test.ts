import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '../client';
import { RequestQueue, requestLane, parallelRequestBudget } from '../request-queue';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('parallelRequestBudget', () => {
  it('leaves half of the server ceiling for other tabs', () => {
    expect(parallelRequestBudget(16)).toBe(8);
    expect(parallelRequestBudget(4)).toBe(2);
    expect(parallelRequestBudget(1)).toBe(1);
  });
  it('is bounded, also when the server advertises nothing', () => {
    expect(parallelRequestBudget(1000)).toBe(8);
    expect(parallelRequestBudget(undefined)).toBe(8);
    expect(parallelRequestBudget(0)).toBe(8);
  });
});

describe('requestLane', () => {
  it('sorts changes, lists/bodies and background reads', () => {
    expect(requestLane([['Email/set', {}, '0']])).toBe('write');
    expect(requestLane([['Mailbox/get', {}, '0'], ['EmailSubmission/set', {}, '1']])).toBe('write');
    expect(requestLane([['Email/query', { limit: 50 }, '0'], ['Email/get', {}, '1']])).toBe('view');
    expect(requestLane([['Email/get', {}, '0']])).toBe('view');
    expect(requestLane([['Email/query', { limit: 1 }, '0']])).toBe('background');
    expect(requestLane([['Mailbox/get', {}, '0']])).toBe('background');
  });
});

describe('RequestQueue', () => {
  it('never runs more than the budget, takes writes first, then the newest view', async () => {
    const queue = new RequestQueue(() => 1);
    const order: string[] = [];
    let release!: () => void;
    const blocker = queue.run('background', () => new Promise<void>((r) => { release = r; }));
    const job = (lane: 'write' | 'view' | 'background', name: string) => queue.run(lane, async () => { order.push(name); });
    const all = [job('background', 'bg1'), job('view', 'old'), job('view', 'new'), job('write', 'w1'), job('write', 'w2'), job('background', 'bg2')];
    await tick();
    expect(order).toEqual([]);
    release();
    await Promise.all([blocker, ...all]);
    expect(order).toEqual(['w1', 'w2', 'new', 'old', 'bg1', 'bg2']);
  });

  it('frees the slot when a request fails', async () => {
    const queue = new RequestQueue(() => 1);
    await expect(queue.run('view', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(queue.run('view', async () => 'ok')).resolves.toBe('ok');
  });
});

describe('opening an inbox while the folders of 100 inboxes load', () => {
  const LIMIT = 16;
  let running = 0, peak = 0, refused = 0;
  const answered: string[] = [];
  const session = {
    capabilities: { 'urn:ietf:params:jmap:core': { maxConcurrentRequests: LIMIT } },
    accounts: { a: { name: 'a', isPersonal: true, accountCapabilities: {} } },
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'a' },
    apiUrl: 'https://mail.example.com/jmap/', downloadUrl: 'https://mail.example.com/d', uploadUrl: 'https://mail.example.com/u', eventSourceUrl: 'https://mail.example.com/e',
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  beforeEach(() => {
    running = peak = refused = 0; answered.length = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(session);
      if (running >= LIMIT) { refused++; return json({ type: 'urn:ietf:params:jmap:error:limit', status: 400, limit: 'maxConcurrentRequests' }, 400); }
      running++; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 15));
      running--;
      const calls = JSON.parse(String(init.body)).methodCalls as [string, { accountId: string }, string][];
      answered.push(`${calls[0][0]}:${calls[0][1].accountId}`);
      return json({ methodResponses: calls.map(([m, args, id]) => [m, m === 'Email/get' ? { state: 's', list: [{ id: 'mail-1', receivedAt: '2026-12-31T10:38:00Z', mailboxIds: { inbox: true } }] } : { ids: ['mail-1'], total: 1, list: [], accountId: args.accountId }, id]) });
    }) as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('answers the opened inbox early and the server refuses nothing', async () => {
    const client = new JMAPClient('https://mail.example.com', 'u', 'p');
    await client.connect();
    const flood = Array.from({ length: 200 }, (_, i) => client.getMailboxes(`acct-${i}`));
    await tick();
    const { emails } = await client.getEmails('inbox', 'scaleon');
    expect(emails.map((e) => e.id)).toEqual(['mail-1']);
    expect(answered.indexOf('Email/query:scaleon')).toBeLessThan(20);
    await Promise.all(flood);
    expect(refused).toBe(0);
    expect(peak).toBeLessThanOrEqual(8);
  });
});
