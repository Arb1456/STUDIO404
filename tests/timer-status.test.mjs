// Run: node --test tests/*.test.mjs
// What the outside hourly timer is told (lib/watchdog.ts timerStatus): ok unless the LAST run is missing, stale or fatal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timerStatus } from '../lib/watchdog.ts';

const now = new Date('2026-12-02T20:00:00Z');
const hb = (o = {}) => ({ at: '2026-12-02T19:25:00Z', ok: true, partial: false, mode: 'log', counts: {}, errors: [], ...o });

test('last run recent and fine: ok', () => {
    assert.deepEqual(timerStatus(hb(), now), { ok: true, reason: 'last run ok' });
});

test('last run partial (some errors, already emailed by the check): still ok', () => {
    assert.equal(timerStatus(hb({ ok: false, partial: true }), now).ok, true);
});

test('last run fatal: not ok', () => {
    const s = timerStatus(hb({ ok: false, partial: false }), now);
    assert.equal(s.ok, false);
    assert.match(s.reason, /failed/);
});

test('stale (over 2 h) or never reported: not ok', () => {
    assert.equal(timerStatus(hb({ at: '2026-12-02T17:30:00Z' }), now).ok, false);
    assert.equal(timerStatus(null, now).ok, false);
    assert.equal(timerStatus({ at: 'garbage' }, now).ok, false);
});

test('reason never carries client details', () => {
    const s = timerStatus(hb({ ok: false, partial: false, errors: ['rental x: Jane Doe'] }), now);
    assert.doesNotMatch(s.reason, /Jane/);
});
