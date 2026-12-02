// Run: node --test tests/*.test.mjs
// Pure rules for the Rentals board (lib/rentals.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STAGES, deriveChecklist, stageFor, isSameDayBooking, reviewSendAt, planCardActions, limitCreates } from '../lib/rentals.ts';

const facts = (o = {}) => ({
    appointmentId: 'apptA', contactId: 'contact1', name: 'Test Renter',
    start: '2026-12-10T15:00:00Z', end: '2026-12-10T19:00:00Z',
    createdAt: '2026-12-01T15:00:00Z',
    status: 'confirmed', online: false, onlineDepositPaid: 0,
    contractSentLedger: '', contractSigned: false, invoices: [],
    ...o,
});
const before = new Date('2026-12-05T12:00:00Z');

test('online deposit paid', () => {
    const c = deriveChecklist(facts({ online: true, onlineDepositPaid: 45 }));
    assert.equal(c.deposit, 'Paid');
    assert.equal(c.bookedVia, 'Online');
});

test('full payment means deposit not needed', () => {
    const c = deriveChecklist(facts({ invoices: [{ kind: 'full', status: 'sent' }] }));
    assert.equal(c.deposit, 'Not needed');
    assert.equal(c.remainder, 'Sent');
});

test('deposit due by default, paid via deposit invoice', () => {
    assert.equal(deriveChecklist(facts()).deposit, 'Due');
    assert.equal(deriveChecklist(facts({ invoices: [{ kind: 'deposit', status: 'paid' }] })).deposit, 'Paid');
    assert.equal(deriveChecklist(facts()).remainder, 'None yet');
});

test('contract states', () => {
    assert.equal(deriveChecklist(facts()).contract, 'Not sent');
    assert.equal(deriveChecklist(facts({ contractSentLedger: 'x apptA' })).contract, 'Sent');
    assert.equal(deriveChecklist(facts({ contractSentLedger: 'apptA', contractSigned: true })).contract, 'Signed');
    assert.equal(deriveChecklist(facts({ contractSentLedger: 'apptA', contractSigned: null })).contract, 'Unknown');
});

test('ready needs signed and deposit', () => {
    const ok = facts({ contractSigned: true, onlineDepositPaid: 50 });
    assert.equal(stageFor(ok, deriveChecklist(ok), before), 'Ready');
    const due = facts({ contractSigned: true });
    assert.equal(stageFor(due, deriveChecklist(due), before), 'Booked');
});

test('rental day until paid', () => {
    const now = new Date('2026-12-12T19:00:00Z');
    const sent = facts({ invoices: [{ kind: 'remainder', status: 'sent' }] });
    assert.equal(stageFor(sent, deriveChecklist(sent), now), 'Rental Day');
    const paid = facts({ invoices: [{ kind: 'remainder', status: 'paid' }] });
    assert.equal(stageFor(paid, deriveChecklist(paid), now), 'Complete');
    const during = new Date('2026-12-10T16:00:00Z');
    assert.equal(stageFor(paid, deriveChecklist(paid), during), 'Rental Day');
});

test('cancelled goes to Cancelled / Lost', () => {
    const f = facts({ status: 'cancelled' });
    assert.equal(stageFor(f, deriveChecklist(f), before), 'Cancelled / Lost');
});

test('review time', () => {
    assert.equal(reviewSendAt('2026-12-05T21:00:00Z'), '2026-12-06T01:00:00.000Z');
    assert.equal(reviewSendAt('2026-12-05T21:30:00Z'), '2026-12-06T15:00:00.000Z');
});

test('move keeps one card', () => {
    const f = facts();
    const c = deriveChecklist(f);
    const acts = planCardActions([f], [{ id: 'card1', appointmentId: 'apptA', stage: 'Booked', start: '2026-12-09T15:00:00Z', fields: { ...c } }], before);
    assert.equal(acts.length, 1);
    assert.equal(acts[0].kind, 'update');
    assert.equal(acts[0].fields.start, f.start);
    assert.equal(acts.some((a) => a.kind === 'create'), false);
});

test('two rentals one contact', () => {
    const a = facts({ invoices: [{ kind: 'remainder', status: 'sent' }] });
    const b = facts({ appointmentId: 'apptB' });
    const acts = planCardActions([a, b], [], before);
    assert.equal(acts.length, 2);
    assert.ok(acts.every((x) => x.kind === 'create'));
    assert.equal(acts[0].fields.remainder, 'Sent');
    assert.equal(acts[1].fields.remainder, 'None yet');
});

test('never moves backwards', () => {
    const f = facts();
    const c = deriveChecklist(f);
    const acts = planCardActions([f], [{ id: 'c', appointmentId: 'apptA', stage: 'Ready', start: f.start, fields: { ...c } }], before);
    assert.equal(acts.length, 0);
    const f2 = facts({ contractSigned: true, onlineDepositPaid: 5 });
    const acts2 = planCardActions([f2], [{ id: 'c', appointmentId: 'apptA', stage: 'Booked', start: f2.start, fields: { ...deriveChecklist(f2) } }], before);
    assert.equal(acts2[0].stage, 'Ready');
});

test('inquiry and flag stages untouched', () => {
    const f = facts({ contractSigned: true, onlineDepositPaid: 5 });
    for (const stage of ['Viewing Scheduled', 'In Conversation', 'New Inquiry', 'Flagged', 'Charge Sent']) {
        const acts = planCardActions([f], [{ id: 'c', appointmentId: 'apptA', stage, start: f.start, fields: {} }], before);
        assert.ok(acts.every((a) => a.stage === undefined), stage);
        const fc = facts({ status: 'cancelled' });
        const acts2 = planCardActions([fc], [{ id: 'c', appointmentId: 'apptA', stage, start: f.start, fields: {} }], before);
        assert.ok(acts2.every((a) => a.stage === undefined), stage + ' cancel');
    }
});

test('cancellation moves a Booked..Complete card even backwards', () => {
    const f = facts({ status: 'cancelled' });
    const acts = planCardActions([f], [{ id: 'c', appointmentId: 'apptA', stage: 'Ready', start: f.start, fields: { ...deriveChecklist(f) } }], before);
    assert.equal(acts[0].stage, 'Cancelled / Lost');
});

test('test contact skipped', () => {
    const f = facts({ contactId: '99wxsnal4VONAdKgNOZo' });
    assert.deepEqual(planCardActions([f], [], before), []);
});

test('same-day booking', () => {
    assert.equal(isSameDayBooking(facts({ createdAt: '2026-12-10T13:00:00Z' })), true);
    assert.equal(isSameDayBooking(facts()), false);
    assert.ok(STAGES.includes('Complete'));
});

test('review time in summer (EDT)', () => {
    assert.equal(reviewSendAt('2026-07-10T20:00:00Z'), '2026-07-11T00:00:00.000Z');
    assert.equal(reviewSendAt('2026-07-10T20:30:00Z'), '2026-07-11T14:00:00.000Z');
});

test('cancelled or invalid with no card gives no action', () => {
    assert.deepEqual(planCardActions([facts({ status: 'cancelled' })], [], before), []);
    assert.deepEqual(planCardActions([facts({ status: 'invalid' })], [], before), []);
});

test('invalid with a card goes to Cancelled / Lost', () => {
    const f = facts({ status: 'invalid' });
    const acts = planCardActions([f], [{ id: 'c', appointmentId: 'apptA', stage: 'Booked', start: f.start, fields: { ...deriveChecklist(f) } }], before);
    assert.equal(acts[0].stage, 'Cancelled / Lost');
});

test('unpaid remainders pick by severity', () => {
    const f = facts({ invoices: [{ kind: 'remainder', status: 'draft' }, { kind: 'remainder', status: 'overdue' }] });
    assert.equal(deriveChecklist(f).remainder, 'Overdue');
    const g = facts({ invoices: [{ kind: 'remainder', status: 'overdue' }, { kind: 'remainder', status: 'sent' }, { kind: 'remainder', status: 'draft' }] });
    assert.equal(deriveChecklist(g).remainder, 'Overdue');
});

test('paid full invoice after end + 24h is Complete', () => {
    const f = facts({ invoices: [{ kind: 'full', status: 'paid' }] });
    assert.equal(stageFor(f, deriveChecklist(f), new Date('2026-12-12T19:00:00Z')), 'Complete');
});

test('void invoice is ignored', () => {
    const f = facts({ invoices: [{ kind: 'full', status: 'void' }, { kind: 'remainder', status: 'void' }] });
    const c = deriveChecklist(f);
    assert.equal(c.deposit, 'Due');
    assert.equal(c.remainder, 'None yet');
});

test('unknown contract status never changes an existing card contract field', () => {
    const card = { id: 'c1', appointmentId: 'apptA', stage: 'Ready', start: '2026-12-10T15:00:00Z',
        fields: { bookedVia: 'By hand', contract: 'Signed', deposit: 'Paid', remainder: 'None yet' } };
    const f = facts({ contractSigned: null, invoices: [{ kind: 'deposit', status: 'paid' }] });
    const acts = planCardActions([f], [card], before);
    assert.ok(acts.every((a) => !(a.fields && 'contract' in a.fields)), JSON.stringify(acts));
    // Known status still updates it.
    const g = facts({ contractSigned: false, invoices: [{ kind: 'deposit', status: 'paid' }] });
    const acts2 = planCardActions([g], [card], before);
    assert.equal(acts2[0].fields.contract, 'Not sent');
});

const creates = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'create', appointmentId: `a${i}`, stage: 'Booked', fields: {} }));
const upd = { kind: 'update', cardId: 'c1', stage: 'Ready' };

test('create breaker: hourly run with more than 5 creates creates nothing', () => {
    const r = limitCreates([...creates(6), upd], { backfill: false });
    assert.equal(r.tripped, true);
    assert.equal(r.blocked, 6);
    assert.deepEqual(r.actions, [upd]);
    const ok = limitCreates([...creates(5), upd], { backfill: false });
    assert.equal(ok.tripped, false);
    assert.equal(ok.blocked, 0);
    assert.equal(ok.actions.length, 6);
});

test('create breaker: backfill (?from) allows creates up to 80', () => {
    const r = limitCreates([...creates(85), upd], { backfill: true });
    assert.equal(r.tripped, false);
    assert.equal(r.blocked, 5);
    assert.equal(r.actions.filter((a) => a.kind === 'create').length, 80);
    assert.ok(r.actions.includes(upd));
    assert.equal(limitCreates(creates(30), { backfill: true }).blocked, 0);
});
