// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    rentalInvoiceExpectations, sessionInvoiceExpectations, findProblems, selectAlerts, heartbeatProblem,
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
    const a = { appointmentId: 'S1', contactId: 'C', name: 'Bob', start: '2026-12-20T20:00:00Z', status: 'confirmed', ledger: '' };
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
    assert.equal(r.state.k1, now.toISOString());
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
