// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    rentalInvoiceExpectations, sessionInvoiceExpectations, findProblems, selectAlerts, heartbeatProblem,
    digestAlerts, expectsSessionInvoice, ANDRE_USER_ID, HANDS_OFF_CONTACT_IDS, hasHeartbeat,
} from '../lib/watchdog.ts';

const MIN = 60_000, HOUR = 3600_000, DAY = 24 * HOUR;
const hb = (o = {}) => ({ at: '2026-12-13T20:00:00Z', ok: true, partial: false, mode: 'live', counts: {}, errors: [], ...o });
const rental = (o = {}) => ({
    appointmentId: 'A1', contactId: 'C1', name: 'Jane Doe',
    start: '2026-12-20T20:00:00Z', end: '2026-12-20T22:00:00Z', createdAt: '2026-12-01T15:00:00Z',
    status: 'confirmed', online: true, onlineDepositPaid: 0, contractSentLedger: '', contractSigned: null,
    invoices: [], invoiceLedger: '', ...o,
});

test('online rental invoice expected 7 days before', () => {
    const now = new Date('2026-12-13T20:31:00Z'); // Dec 13 15:31 Toronto
    const exp = rentalInvoiceExpectations([rental()], now);
    assert.equal(exp.length, 1);
    assert.equal(exp[0].key, 'rental-invoice:A1');
    const p = findProblems(exp, hb(), now);
    assert.equal(p.length, 1);
    assert.equal(p[0].key, 'rental-invoice:A1');
    assert.equal(p[0].channel, 'email');
    assert.match(p[0].message, /Jane Doe/);
});

test('online rental not yet due is no problem', () => {
    const now = new Date('2026-12-13T20:10:00Z');
    assert.equal(findProblems(rentalInvoiceExpectations([rental()], now), hb(), now).length, 0);
});

test('hand rental invoice expected 30 min after booking', () => {
    const now = new Date('2026-12-05T15:00:00Z');
    const f = rental({ online: false, createdAt: new Date(now.getTime() - 31 * MIN).toISOString() });
    assert.equal(findProblems(rentalInvoiceExpectations([f], now), hb(), now).length, 1);
    const g = { ...f, invoiceLedger: 'X A1 Y' };
    assert.equal(findProblems(rentalInvoiceExpectations([g], now), hb(), now).length, 0);
});

test('sms when start within 3 days', () => {
    const now = new Date('2026-12-18T20:00:00Z');
    const p = findProblems(rentalInvoiceExpectations([rental()], now), hb(), now);
    assert.equal(p[0].channel, 'sms');
});

test('cancelled rentals are not expected to have invoices', () => {
    const now = new Date('2026-12-18T20:00:00Z');
    for (const status of ['cancelled', 'invalid']) {
        assert.equal(findProblems(rentalInvoiceExpectations([rental({ status })], now), hb(), now).length, 0);
    }
});

test('session invoice expectations', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const a = { appointmentId: 'S1', contactId: 'C', name: 'Bob', start: '2026-12-20T20:00:00Z', createdAt: '2026-12-01T00:00:00Z', status: 'confirmed', ledger: '' };
    const p = findProblems(sessionInvoiceExpectations([a], now), hb(), now);
    assert.equal(p.length, 1);
    assert.equal(p[0].key, 'session-invoice:S1');
    assert.equal(findProblems(sessionInvoiceExpectations([{ ...a, ledger: 'S1' }], now), hb(), now).length, 0);
    assert.equal(findProblems(sessionInvoiceExpectations([{ ...a, status: 'cancelled' }], now), hb(), now).length, 0);
});

test('partial run is a problem', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const p = findProblems([], hb({ partial: true }), now);
    assert.equal(p.length, 1);
    assert.equal(p[0].key, 'run-partial:2026-12-13');
    assert.equal(p[0].channel, 'email');
});

test('alert once', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const probs = [{ key: 'k1', message: 'm', channel: 'email' }];
    const first = selectAlerts(probs, {}, now);
    assert.equal(first.send.length, 1);
    assert.match(first.state.k1, /\|email$/);
    const second = selectAlerts(probs, first.state, new Date(now.getTime() + HOUR));
    assert.equal(second.send.length, 0);
});

test('fixed then broken again alerts again', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const probs = [{ key: 'k1', message: 'm', channel: 'email' }];
    const s1 = selectAlerts(probs, {}, now).state;
    const s2 = selectAlerts([], s1, new Date(now.getTime() + HOUR));
    assert.deepEqual(s2.state, {});
    assert.equal(selectAlerts(probs, s2.state, new Date(now.getTime() + 2 * HOUR)).send.length, 1);
});

test('old state entries are pruned after 7 days', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const probs = [{ key: 'k1', message: 'm', channel: 'email' }];
    const state = { k1: new Date(now.getTime() - 8 * DAY).toISOString() };
    const r = selectAlerts(probs, state, now);
    assert.equal(r.send.length, 1);
    assert.equal(r.state.k1, now.toISOString() + '|email');
});

test('stale heartbeat', () => {
    const now = new Date('2026-12-13T20:00:00Z');
    const last = hb({ at: new Date(now.getTime() - 125 * MIN).toISOString() });
    const p = heartbeatProblem(last, now, true);
    assert.equal(p.channel, 'sms');
    assert.equal(p.key, 'heartbeat-stale');
    assert.equal(heartbeatProblem(last, now, false).channel, 'email');
    assert.equal(heartbeatProblem(hb({ at: new Date(now.getTime() - 30 * MIN).toISOString() }), now, true), null);
    assert.notEqual(heartbeatProblem(null, now, false), null);
});

test('late online rental is not flagged before the webhook can invoice it', () => {
    const created = new Date('2026-12-18T15:00:00Z');
    const f = rental({ createdAt: created.toISOString() }); // start Dec 20, booked 2 days before
    let now = new Date(created.getTime() + 10 * MIN);
    assert.equal(findProblems(rentalInvoiceExpectations([f], now), hb(), now).length, 0);
    now = new Date(created.getTime() + 31 * MIN);
    assert.equal(findProblems(rentalInvoiceExpectations([f], now), hb(), now).length, 1);
});

test('late session is not flagged before the webhook can invoice it', () => {
    const created = new Date('2026-12-18T15:00:00Z');
    const a = { appointmentId: 'S2', contactId: 'C', name: 'Bob', start: '2026-12-20T20:00:00Z', createdAt: created.toISOString(), status: 'confirmed', ledger: '' };
    let now = new Date(created.getTime() + 10 * MIN);
    assert.equal(findProblems(sessionInvoiceExpectations([a], now), hb(), now).length, 0);
    now = new Date(created.getTime() + 31 * MIN);
    assert.equal(findProblems(sessionInvoiceExpectations([a], now), hb(), now).length, 1);
});

test('email escalates to sms once, then stays quiet', () => {
    const mk = (channel) => [{ key: 'rental-invoice:A1', message: 'm', channel }];
    const r1 = selectAlerts(mk('email'), {}, new Date('2026-12-13T20:00:00Z'));
    assert.equal(r1.send.length, 1);
    const r2 = selectAlerts(mk('sms'), r1.state, new Date('2026-12-18T20:00:00Z'));
    assert.equal(r2.send.length, 1);
    assert.equal(r2.send[0].channel, 'sms');
    const r3 = selectAlerts(mk('sms'), r2.state, new Date('2026-12-18T21:00:00Z'));
    assert.equal(r3.send.length, 0);
    const r4 = selectAlerts(mk('email'), r2.state, new Date('2026-12-18T22:00:00Z'));
    assert.equal(r4.send.length, 0);
});

test('already-started rental with no invoice stays email', () => {
    const now = new Date('2026-12-20T21:00:00Z'); // after start
    const p = findProblems(rentalInvoiceExpectations([rental()], now), hb(), now);
    assert.equal(p.length, 1);
    assert.equal(p[0].channel, 'email');
});

test('failed run (ok false, not partial) is one email problem', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const p = findProblems([], hb({ ok: false, errors: ['boom'] }), now);
    assert.equal(p.length, 1);
    assert.equal(p[0].key, 'run-failed:2026-12-13');
    assert.equal(p[0].channel, 'email');
    assert.equal(findProblems([], hb({ ok: false, partial: true }), now).length, 1);
});

test('selectAlerts: keepMissing keeps stored keys whose problem is absent (partial run)', () => {
    const now = new Date('2026-12-13T20:00:00Z');
    const state = { A: `${now.toISOString()}|email` };
    const kept = selectAlerts([], state, now, { keepMissing: true });
    assert.deepEqual(kept.send, []);
    assert.deepEqual(kept.state, state);
    assert.deepEqual(selectAlerts([], state, now, { keepMissing: false }).state, {});
});

test('heartbeat without a valid at counts as never reported: email only, no crash', () => {
    const now = new Date('2026-12-13T20:00:00Z');
    for (const bad of [{}, { at: 42 }, { at: 'not a date' }, { at: '' }, 'x', 7, null, undefined]) {
        const p = heartbeatProblem(bad, now, true);
        assert.notEqual(p, null);
        assert.equal(p.key, 'heartbeat-stale');
        assert.equal(p.channel, 'email', JSON.stringify(bad));
        assert.match(p.message, /never reported/);
    }
});

test('rental with a non-void matched invoice is done even without the ledger', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const withInv = rental({ invoices: [{ kind: 'deposit', status: 'draft' }] });
    assert.equal(findProblems(rentalInvoiceExpectations([withInv], now), hb(), now).length, 0);
    const onlyVoid = rental({ invoices: [{ kind: 'full', status: 'void' }] });
    assert.equal(findProblems(rentalInvoiceExpectations([onlyVoid], now), hb(), now).length, 1);
});

test('session with a recent non-void invoice for the contact is done', () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const a = { appointmentId: 'S1', contactId: 'C', name: 'Bob', start: '2026-12-20T20:00:00Z', createdAt: '2026-12-01T00:00:00Z', status: 'confirmed', ledger: '' };
    const p = (invoices) => findProblems(sessionInvoiceExpectations([{ ...a, invoices }], now), hb(), now).length;
    assert.equal(p([{ status: 'sent', issuedAt: '2026-12-01T05:00:00Z' }]), 0);
    assert.equal(p([{ status: 'draft', issuedAt: '2026-12-21T05:00:00Z' }]), 0, 'issued after the start counts');
    assert.equal(p([{ status: 'paid', issuedAt: '2026-08-01T05:00:00Z' }]), 1, 'older than 120 days does not count');
    assert.equal(p([{ status: 'void', issuedAt: '2026-12-01T05:00:00Z' }]), 1, 'void does not count');
    assert.equal(p([{ status: 'sent', issuedAt: 'garbage' }]), 1, 'unknown issue date does not count');
    assert.equal(p([]), 1);
});

test("Andy's shoots (assigned to another user) expect no invoice", () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const a = { appointmentId: 'S1', contactId: 'C', name: 'Bob', start: '2026-12-20T20:00:00Z', createdAt: '2026-12-01T00:00:00Z', status: 'confirmed', ledger: '' };
    assert.equal(expectsSessionInvoice(undefined), true);
    assert.equal(expectsSessionInvoice(null), true);
    assert.equal(expectsSessionInvoice(''), true);
    assert.equal(expectsSessionInvoice(ANDRE_USER_ID), true);
    assert.equal(expectsSessionInvoice('someoneElse'), false);
    assert.equal(sessionInvoiceExpectations([{ ...a, assignedUserId: 'someoneElse' }], now).length, 0);
    assert.equal(sessionInvoiceExpectations([{ ...a, assignedUserId: ANDRE_USER_ID }], now).length, 1);
    assert.equal(sessionInvoiceExpectations([a], now).length, 1);
});

test('digest: one email for all email problems, one sms for all sms problems', () => {
    const send = [
        { key: 'a', message: 'A <b>', channel: 'email' },
        { key: 'b', message: 'B', channel: 'email' },
        { key: 'c', message: 'C', channel: 'sms' },
        { key: 'd', message: 'D', channel: 'sms' },
    ];
    const d = digestAlerts(send);
    assert.equal(d.email.subject, 'Studio 404 website check: 2 issues');
    assert.deepEqual(d.email.keys, ['a', 'b']);
    assert.match(d.email.html, /A &lt;b&gt;/);
    assert.match(d.email.html, /B/);
    assert.deepEqual(d.sms.keys, ['c', 'd']);
    assert.match(d.sms.text, /C/);
    assert.match(d.sms.text, /D/);
    const one = digestAlerts([send[0]]);
    assert.equal(one.email.subject, 'Studio 404 website check: 1 issue');
    assert.equal(one.sms, null);
    const none = digestAlerts([]);
    assert.equal(none.email, null);
    assert.equal(none.sms, null);
});

test("hands-off clients (Andy's, booked under André) expect no invoice", () => {
    const now = new Date('2026-12-13T20:31:00Z');
    const a = { appointmentId: 'S9', contactId: [...HANDS_OFF_CONTACT_IDS][0], name: 'James', start: '2026-12-20T20:00:00Z', createdAt: '2026-12-01T00:00:00Z', status: 'new', ledger: '', assignedUserId: ANDRE_USER_ID };
    assert.equal(sessionInvoiceExpectations([a], now).length, 0);
    assert.equal(sessionInvoiceExpectations([{ ...a, contactId: 'someoneElse' }], now).length, 1);
});

test('first run has no heartbeat to be stale against', () => {
    assert.equal(hasHeartbeat(null), false);
    assert.equal(hasHeartbeat({}), false);
    assert.equal(hasHeartbeat({ at: 'garbage' }), false);
    assert.equal(hasHeartbeat({ at: '2026-12-01T20:00:00Z', ok: true }), true);
});
