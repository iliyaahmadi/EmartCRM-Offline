import { beforeEach, describe, expect, it } from 'vitest';

import { type FollowUp, handleLocal, type Kind, type Listing, type LocalContext, type Needs, type Op, type Query, type Row } from '../src';

let ops: Omit<Op, 'opId' | 'madeAt'>[];
let ctx: LocalContext;

const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
  const answer = await handleLocal(ctx, method, path, { get: () => null, getAll: () => [] } as Query, body);
  return answer!.body;
};

beforeEach(() => {
  const kinds: Kind[] = ['clients', 'deals', 'followUps', 'listings', 'notes', 'needs', 'areas', 'colleagues'];
  const rows = Object.fromEntries(kinds.map((k) => [k, new Map<string, Row>()])) as LocalContext['rows'];
  let made = 0;
  ops = [];
  ctx = {
    me: { userId: 'me', name: 'نیما', role: 'manager', permissions: [] } as unknown as LocalContext['me'],
    users: [],
    rows,
    newId: () => `n${++made}`,
    canWrite: true,
    subscriptionEnded: false,
    change: async ({ upserts = [], removes = [], op }) => {
      for (const { kind, row } of upserts) rows[kind].set(row.id, row);
      for (const { kind, id } of removes) rows[kind].delete(id);
      ops.push(op);
    },
  };
  rows.clients.set('c', {
    id: 'c',
    changedAt: null,
    data: { id: 'c', name: 'سارا', phone: '09120000001', type: 'buyer', assignedAgent: { id: 'me', name: 'نیما' } },
  } as Row);
});

describe('what the newer sections add works without internet too', () => {
  it('a visit keeps its listing and what came out of it', async () => {
    const visit = (await call('POST', 'crm/follow-ups', {
      clientId: 'c',
      type: 'visit',
      title: 'بازدید',
      dueAt: '2026-12-25T10:00:00Z',
      subjectId: 'home',
    })) as FollowUp;
    expect(visit).toMatchObject({ subjectId: 'home', outcome: null });
    expect(ops[0].data).toMatchObject({ subjectId: 'home' });

    expect(await call('POST', `crm/follow-ups/${visit.id}/complete`, { outcome: 'too_dark' })).toMatchObject({ outcome: 'too_dark' });
    expect(ops[1].data).toEqual({ result: null, outcome: 'too_dark' });
    expect(await call('POST', `crm/follow-ups/${visit.id}/reopen`)).toMatchObject({ outcome: null, doneAt: null });
  });

  it('an edit that says nothing about building or builders leaves them', async () => {
    const land = { title: 'کلنگی', dealType: 'partnership', propertyType: 'teardown', size: 260, area: 'ونک' };
    const building = { partnership: 'build', ownerSharePercent: 55, needsRenovation: false };
    const made = (await call('POST', 'real-estate/listings', { ...land, building })) as Listing;
    expect(await call('PUT', `real-estate/listings/${made.id}`, { ...land, size: 270 })).toMatchObject({ size: 270, building });

    const needs = { dealType: 'partnership', areas: ['ونک'], sizeMin: 200 };
    const builder = { jobs: ['partner_to_build'], ownerShareMax: 60 };
    await call('PUT', 'real-estate/clients/c/needs', { ...needs, builder });
    const saved = (await call('PUT', 'real-estate/clients/c/needs', needs)) as Needs;
    expect(saved).toMatchObject({ builder, missing: ['budget'] });
    expect(await call('PUT', 'real-estate/clients/c/needs', { ...needs, dealType: 'sale' })).toMatchObject({ builder: null });
  });

  it('keeps nice-to-haves that a form does not send, except what became a must', async () => {
    const needs = { dealType: 'sale', mustHaves: ['parking'] };
    await call('PUT', 'real-estate/clients/c/needs', { ...needs, niceToHaves: ['storage', 'elevator'] });
    expect(await call('PUT', 'real-estate/clients/c/needs', { ...needs, mustHaves: ['elevator'] })).toMatchObject({
      mustHaves: ['elevator'],
      niceToHaves: ['storage'],
    });
  });
});
