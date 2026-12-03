// Run: node --test tests/*.test.mjs
// Pure rules for the Photo Sessions board's automatic moves (lib/photo-sessions.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stageFromFacts, isOnHold, planSessionMoves, MOVE_LIMIT } from '../lib/photo-sessions.ts';

const now = new Date('2026-12-02T20:00:00Z'); // Dec 2, 3 pm Toronto
const facts = (o = {}) => ({
    kind: 'mini', tags: [], start: '2026-12-10T17:00:00Z', bookedAt: '2026-11-20T15:00:00Z',
    status: 'confirmed', invoices: [], ...o,
});
const inv = (status, issuedAt = '2026-11-25T12:00:00Z') => ({ status, issuedAt });
const card = (o = {}) => ({ id: 'card1', stage: 'Booked', appointmentId: 'appt1', name: 'Client - Holiday Mini - Dec 10', ...o });

test('no form, no invoice: Booked', () => {
    assert.equal(stageFromFacts(facts(), now), 'Booked');
});

test('form sent tag: Session Details (any case)', () => {
    assert.equal(stageFromFacts(facts({ tags: ['Mini Day-After Sent'] }), now), 'Session Details');
    assert.equal(stageFromFacts(facts({ kind: 'photo', tags: ['session details sent'] }), now), 'Session Details');
});

test('invoice made: Invoiced; a standard-session DRAFT does not count', () => {
    assert.equal(stageFromFacts(facts({ invoices: [inv('sent')] }), now), 'Invoiced');
    assert.equal(stageFromFacts(facts({ invoices: [inv('draft')] }), now), 'Invoiced');
    assert.equal(stageFromFacts(facts({ kind: 'photo', invoices: [inv('draft')], tags: ['session details sent'] }), now), 'Session Details');
    assert.equal(stageFromFacts(facts({ kind: 'photo', invoices: [inv('sent')] }), now), 'Invoiced');
});

test('every invoice paid: Shoot Day, even before the shoot', () => {
    assert.equal(stageFromFacts(facts({ invoices: [inv('paid'), inv('paid')] }), now), 'Shoot Day');
    assert.equal(stageFromFacts(facts({ invoices: [inv('paid'), inv('sent')] }), now), 'Invoiced');
});

test('start time reached: Shoot Day, paid or not', () => {
    assert.equal(stageFromFacts(facts({ start: '2026-12-02T19:59:00Z' }), now), 'Shoot Day');
    assert.equal(stageFromFacts(facts({ start: '2026-12-02T20:01:00Z' }), now), 'Booked');
});

test('void invoices and invoices from before this booking are ignored (returning client)', () => {
    assert.equal(stageFromFacts(facts({ invoices: [inv('void')] }), now), 'Booked');
    assert.equal(stageFromFacts(facts({ invoices: [inv('paid', '2026-10-01T12:00:00Z')] }), now), 'Booked');
    // made the day before the by-hand booking still counts
    assert.equal(stageFromFacts(facts({ invoices: [inv('paid', '2026-11-19T18:00:00Z')] }), now), 'Shoot Day');
});

test('hold: set and no end date, or end date still ahead', () => {
    assert.equal(isOnHold({ hold: 'Andy\'s shoot' }, now), true);
    assert.equal(isOnHold({ hold: 'wait', holdUntil: '2026-12-05' }, now), true);
    assert.equal(isOnHold({ hold: 'wait', holdUntil: '2026-12-02' }, now), false);
    assert.equal(isOnHold({}, now), false);
});

test('moves forward only, and only up to Shoot Day', () => {
    const f = new Map([['appt1', facts({ invoices: [inv('paid')] })]]);
    assert.deepEqual(planSessionMoves([card({ stage: 'Invoiced' })], f, now).moves,
        [{ cardId: 'card1', name: 'Client - Holiday Mini - Dec 10', from: 'Invoiced', to: 'Shoot Day' }]);
    // already further than the facts: never backwards
    const g = new Map([['appt1', facts()]]);
    assert.deepEqual(planSessionMoves([card({ stage: 'Invoiced' })], g, now).moves, []);
});

test('post-shoot cards are never touched (photos agent moves those)', () => {
    const f = new Map([['appt1', facts({ invoices: [inv('paid')], start: '2026-11-28T17:00:00Z' })]]);
    for (const stage of ['Shoot Day', 'Selections Sent', 'Editing', 'Delivered', 'Complete', 'Cancelled / Lost', 'New Inquiry', 'In Conversation'])
        assert.deepEqual(planSessionMoves([card({ stage })], f, now).moves, [], stage);
});

test('held, cancelled or unknown bookings are skipped', () => {
    const paid = facts({ invoices: [inv('paid')] });
    assert.deepEqual(planSessionMoves([card({ hold: 'Andy\'s shoot' })], new Map([['appt1', paid]]), now).moves, []);
    for (const status of ['cancelled', 'invalid', 'noshow'])
        assert.deepEqual(planSessionMoves([card()], new Map([['appt1', { ...paid, status }]]), now).moves, [], status);
    assert.deepEqual(planSessionMoves([card()], new Map(), now).moves, []);
});

test('breaker: more moves than the limit in one run = none, flagged', () => {
    const many = Array.from({ length: MOVE_LIMIT + 1 }, (_, i) => card({ id: `c${i}`, appointmentId: `a${i}` }));
    const f = new Map(many.map((c) => [c.appointmentId, facts({ invoices: [inv('paid')] })]));
    const r = planSessionMoves(many, f, now);
    assert.deepEqual(r.moves, []);
    assert.equal(r.blocked, MOVE_LIMIT + 1);
    const ok = planSessionMoves(many.slice(0, MOVE_LIMIT), f, now);
    assert.equal(ok.moves.length, MOVE_LIMIT);
    assert.equal(ok.blocked, 0);
});
