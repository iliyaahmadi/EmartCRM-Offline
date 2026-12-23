import { describe, expect, it } from 'vitest';

import { canUndo, planChange } from '../src/outbox';
import type { Op, OpType, QueuedOp } from '../src/types';

type Data = Record<string, unknown>;

/** A queue and the records it is about, changed the way the engine does. */
function desk(records: Record<string, Data>) {
  let seq = 0;
  const rows = new Map<string, unknown>(Object.entries(records));
  let outbox: QueuedOp[] = [];
  return {
    rows,
    queue: () => outbox,
    sent: () => (outbox = outbox.map((o) => ({ ...o, tried: true }))),
    change(type: OpType, id: string, patch: Data | null, data: Data = patch ?? {}) {
      const before = rows.get(id) ?? null;
      const after = patch && { ...(before as Data | null), ...patch };
      const op: Op = { opId: `op${++seq}`, type, id, madeAt: `t${seq}`, baseUpdatedAt: null, label: type, data, before };
      const plan = planChange(outbox, op, after);
      outbox = outbox.filter((o) => !plan.remove.includes(o.seq));
      if (plan.add) outbox.push({ ...plan.add, seq });
      if (plan.record) rows.set(id, plan.record);
      else rows.delete(id);
    },
  };
}

const deal = {
  id: 'd',
  title: 'معامله',
  amount: 5,
  stage: 'visit',
  lostReason: null,
  stageChangedAt: 'old',
  closedAt: null,
  agent: { id: 'a', name: 'نیما' },
};
const move = (d: ReturnType<typeof desk>, stage: string) =>
  d.change('deal.stage', 'd', { stage, lostReason: null, stageChangedAt: `moved-${stage}`, closedAt: null }, { stage, lostReason: null });

describe('queue of changes', () => {
  it('moving a deal back and forth 14 times leaves nothing to send and the deal as it was', () => {
    const d = desk({ d: deal });
    for (let i = 0; i < 7; i++) {
      move(d, 'negotiation');
      expect(d.queue()).toHaveLength(1);
      move(d, 'visit');
      expect(d.queue()).toHaveLength(0);
    }
    expect(d.rows.get('d')).toEqual(deal);
  });

  it('several moves count as one, with the last stage', () => {
    const d = desk({ d: deal });
    move(d, 'negotiation');
    move(d, 'agreement');
    move(d, 'closed');
    expect(d.queue().map((o) => o.data)).toEqual([{ stage: 'closed', lostReason: null }]);
  });

  it('moving back keeps an edit made in between', () => {
    const d = desk({ d: deal });
    move(d, 'negotiation');
    d.change('deal.update', 'd', { title: 'تازه' });
    move(d, 'visit');
    expect(d.queue().map((o) => o.type)).toEqual(['deal.update']);
    expect(d.rows.get('d')).toEqual({ ...deal, title: 'تازه' });
  });

  it('a change that may have been sent stays, and moving back is sent too', () => {
    const d = desk({ d: deal });
    move(d, 'negotiation');
    d.sent();
    move(d, 'visit');
    expect(d.queue().map((o) => (o.data as Data).stage)).toEqual(['negotiation', 'visit']);
    move(d, 'closed');
    move(d, 'negotiation');
    // Back to what was sent: only that is left.
    expect(d.queue().map((o) => (o.data as Data).stage)).toEqual(['negotiation']);
  });

  it("an edit undone by hand is no edit; derived fields and names of linked records don't matter", () => {
    const d = desk({ d: deal });
    d.change('deal.update', 'd', { amount: 6 });
    d.change('deal.update', 'd', { amount: 5, updatedAt: 'now', agent: { id: 'a', name: 'نام دیگر' } });
    expect(d.queue()).toHaveLength(0);
  });

  it('a later edit without an agent keeps the agent chosen before', () => {
    const d = desk({ d: deal });
    d.change('deal.update', 'd', { agent: { id: 'b' } }, { title: 'معامله', agentId: 'b' });
    d.change('deal.update', 'd', { title: 'تازه' }, { title: 'تازه', agentId: null });
    expect(d.queue().map((o) => o.data)).toEqual([{ title: 'تازه', agentId: 'b' }]);
  });

  it('completing and reopening a follow-up cancel out', () => {
    const d = desk({ f: { id: 'f', title: 'تماس', doneAt: null, result: null } });
    d.change('follow_up.complete', 'f', { doneAt: 'now', result: 'خوب' });
    d.change('follow_up.reopen', 'f', { doneAt: null, result: null });
    expect(d.queue()).toHaveLength(0);
  });

  it('a follow-up made and deleted here is never sent; one the server has is', () => {
    const d = desk({ old: { id: 'old' } });
    d.change('follow_up.create', 'f', { id: 'f', title: 'تماس' });
    d.change('follow_up.update', 'f', { title: 'بازدید' });
    d.change('follow_up.delete', 'f', null);
    d.change('follow_up.delete', 'old', null);
    expect(d.queue().map((o) => [o.type, o.id])).toEqual([['follow_up.delete', 'old']]);
  });

  it('saying a listing still has its status is sent, and trying another status and back leaves nothing', () => {
    const d = desk({ l: { id: 'l', status: 'active' } });
    d.change('listing.status', 'l', { status: 'active' });
    expect(d.queue()).toHaveLength(1);
    const e = desk({ l: { id: 'l', status: 'active' } });
    e.change('listing.status', 'l', { status: 'closed' });
    e.change('listing.status', 'l', { status: 'active' });
    expect(e.queue()).toHaveLength(0);
  });

  it('changes queued by an older version (no earlier copy) are left alone', () => {
    const old = { seq: 1, opId: 'x', type: 'deal.stage', id: 'd', madeAt: 't', baseUpdatedAt: null, label: '', data: { stage: 'visit' } } as QueuedOp;
    const plan = planChange([old], { ...old, opId: 'y', before: { ...deal } }, { ...deal, stage: 'closed' });
    expect(plan.remove).toEqual([]);
    expect(plan.add).not.toBeNull();
    expect(canUndo([old], old)).toBe(false);
  });
});

describe('taking a change back', () => {
  it('not a new client that something else needs, nor a sent change', () => {
    const d = desk({});
    d.change('client.create', 'c', { id: 'c', name: 'رضا' });
    d.change('note.create', 'n', { id: 'n', text: 'سلام' }, { clientId: 'c', text: 'سلام' });
    const undoable = () => d.queue().map((o) => canUndo(d.queue(), o));
    expect(undoable()).toEqual([false, true]);
    d.sent();
    expect(undoable()).toEqual([false, false]);
  });
});
