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

// ---- matchRentalInvoices: tie a contact's invoices to their rentals (Dec 3 2026: hand-made and moved-booking invoices) ----
import { matchRentalInvoices } from '../lib/rentals.ts';

const inv = (o = {}) => ({
    invoiceNumber: '000900', name: 'New invoice', title: 'INVOICE', status: 'sent',
    issueDate: '2026-11-20', dueDate: '2026-12-20T04:59:59Z', invoiceItems: [], ...o,
});
const item = (name, description = '') => ({ name, description });
const now3 = new Date('2026-12-03T20:00:00Z');
const DEC5 = '2026-12-05T14:00:00Z';   // 9 AM Toronto
const NOV30 = '2026-11-30T15:00:00Z';  // 10 AM Toronto
const DEC15 = '2026-12-15T13:00:00Z';

test('match: "<Mon D> rental" in an item description (auto-invoice) still matches', () => {
    const m = matchRentalInvoices([inv({ invoiceItems: [item('1h Rental – Remainder', '<p>Dec 5 rental (deposit already paid)</p>')] })], [DEC5], now3);
    assert.deepEqual(m.get(DEC5).map((i) => i.kind), ['remainder']);
});

test('match: date only in the invoice name, with an ordinal ("Dec 5th")', () => {
    const m = matchRentalInvoices([inv({ name: 'Claude Andrea Dec 5th 3h Rental Invoice', status: 'paid', invoiceItems: [item('Studio Rental - 3h Rental')] })], [DEC5], now3);
    assert.deepEqual(m.get(DEC5), [{ kind: 'full', status: 'paid', number: '000900' }]);
    const c = deriveChecklist(facts({ invoices: m.get(DEC5) }));
    assert.equal(c.deposit, 'Not needed');
    assert.equal(c.remainder, 'Paid');
});

test('match: any rental item that is not a remainder counts as full ("5h Rental — Custom Price")', () => {
    const m = matchRentalInvoices([inv({ name: 'Dec 15 5h Rental Kheyi', invoiceItems: [item('5h Rental — Custom Price')] })], [DEC15], now3);
    assert.deepEqual(m.get(DEC15).map((i) => i.kind), ['full']);
});

test('match: overtime / added time is a charge, never the rental payment', () => {
    const m = matchRentalInvoices([inv({ invoiceItems: [item('Overtime – 2 hours', 'Mon Nov 30 rental, booked 10:00 AM to 12:00 PM')] })], [NOV30], now3);
    assert.deepEqual(m.get(NOV30).map((i) => i.kind), ['charge']);
});

test('match: invoice dated for a day with no booking goes to the nearest rental within 7 days (booking moved)', () => {
    const moved = inv({ name: 'Nov 27 2h Rental – Donald', status: 'paid', invoiceItems: [item('2h Rental – Remainder', 'Nov 27 rental (deposit already paid)')] });
    const m = matchRentalInvoices([moved], [NOV30, DEC15], now3);
    assert.deepEqual(m.get(NOV30).map((i) => i.status), ['paid']);
    assert.equal(m.get(DEC15).length, 0);
});

test('match: a dated invoice more than 7 days from every rental stays unmatched', () => {
    const old = inv({ name: 'Nov 10 1h Rental', invoiceItems: [item('1h Rental – Remainder', 'Nov 10 rental')] });
    assert.equal(matchRentalInvoices([old], [NOV30], now3).get(NOV30).length, 0);
});

test('match: undated rental invoice issued 14 days before to 3 days after the rental goes to the closest rental', () => {
    const undated = inv({ issueDate: '2026-11-26', status: 'paid', invoiceItems: [item('1h Rental – Remainder')] });
    const m = matchRentalInvoices([undated], [NOV30, DEC15], now3);
    assert.equal(m.get(NOV30).length, 1);
    assert.equal(m.get(DEC15).length, 0);
});

test('match: old undated invoices (regular renter) are ignored', () => {
    const old = inv({ issueDate: '2026-10-01', status: 'paid', invoiceItems: [item('1h Rental – Remainder')] });
    assert.equal(matchRentalInvoices([old], [NOV30], now3).get(NOV30).length, 0);
});

test('match: fallbacks only fill rentals that have no exact match', () => {
    const exact = inv({ invoiceNumber: '1', invoiceItems: [item('1h Rental – Remainder', 'Nov 30 rental')] });
    const undated = inv({ invoiceNumber: '2', issueDate: '2026-11-28', invoiceItems: [item('1h Rental – Remainder')] });
    const m = matchRentalInvoices([exact, undated], [NOV30], now3);
    assert.deepEqual(m.get(NOV30).map((i) => i.number), ['1']);
});

test('match: non-rental invoices (minis, custom items) are ignored', () => {
    const mini = inv({ name: 'Dec 5 Holiday Mini – X', invoiceItems: [item('Holiday Mini – Balance', 'Dec 5 session')] });
    const custom = inv({ name: 'One-time', issueDate: '2026-12-01', invoiceItems: [item('Custom Item')] });
    assert.equal(matchRentalInvoices([mini, custom], [DEC5], now3).get(DEC5).length, 0);
});

test('match: two-part schedule = deposit + remainder', () => {
    const two = inv({ name: 'Dec 15 10h Rental – Donald', invoiceItems: [item('10h Studio Rental', 'Dec 15 rental')],
        paymentSchedule: { schedules: [{ dueDate: '2026-12-01T05:00:00Z', status: 'pending' }, { dueDate: '2026-12-12T05:00:00Z', status: 'pending' }] } });
    const m = matchRentalInvoices([two], [DEC15], now3);
    assert.deepEqual(m.get(DEC15).map((i) => `${i.kind}:${i.status}`), ['deposit:overdue', 'remainder:sent']);
});

test("André's own contact never gets a card", () => {
    const acts = planCardActions([facts({ contactId: 'wJCLuu5zR30XT3Ncx25K' })], [], before);
    assert.equal(acts.length, 0);
});

test('match: an overtime charge on the rental day does not stop the moved invoice from matching (Donald, Nov 30)', () => {
    const overtime = inv({ invoiceNumber: '762', invoiceItems: [item('Overtime – 2 hours', 'Mon Nov 30 rental, booked 10:00 AM to 12:00 PM')] });
    const moved = inv({ invoiceNumber: '746', name: 'Nov 27 2h Rental – Donald', status: 'paid', invoiceItems: [item('2h Rental – Remainder', 'Nov 27 rental (deposit already paid)')] });
    const m = matchRentalInvoices([overtime, moved], [NOV30], now3);
    assert.deepEqual(m.get(NOV30).map((i) => `${i.number}:${i.kind}`).sort(), ['746:remainder', '762:charge']);
    assert.equal(deriveChecklist(facts({ invoices: m.get(NOV30) })).remainder, 'Paid');
});
