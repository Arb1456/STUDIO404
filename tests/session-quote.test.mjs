import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../scripts/session-quote.mjs', import.meta.url));
const run = (input) => {
    const r = spawnSync(process.execPath, [CLI], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
};
const none = { people: null, pet: false, extraOutfits: 0, extraBackdrops: 0, album: false, moreEdits: false };
const rules = { includedPeople: null, petsAllowed: false };
const PORTRAIT = 'KvztVUwlUSYo3EIOqSuR';

test('details + rules: 2 outfits + 1 backdrop -> pair + outfit, 20 min (priceSessionExtras JSON)', () => {
    const r = run({ details: { ...none, extraOutfits: 2, extraBackdrops: 1 }, rules });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json, {
        items: [
            { name: 'Outfit + backdrop together', description: 'Extra outfit and backdrop together', amount: 40 },
            { name: 'Additional outfit', description: 'Extra outfit', amount: 25 },
        ],
        minutes: 20,
    });
});

test('contact fields: 2 outfits + 1 backdrop + album -> $100 add-ons, $13 HST, 20 min', () => {
    const r = run({
        calendarId: PORTRAIT,
        fields: { '3OjZxA44sRT3PMqI1KrO': '2', eVo2rBZ0z5cne5VJuWyY: '1 backdrop', nhXmFxyezkcNbVCz06uJ: ['Full Proof Album (+$35)'] },
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json.session, 'Portrait Session');
    assert.equal(r.json.sessionPrice, 225);
    assert.deepEqual(r.json.items.map((i) => [i.name, i.amount]), [
        ['Outfit + backdrop together', 40],
        ['Additional outfit', 25],
        ['Full Proof Album', 35],
    ]);
    assert.equal(r.json.minutes, 20);
    assert.equal(r.json.addonsTotal, 100);
    assert.equal(r.json.addonsHst, 13);
    assert.equal(r.json.estimateWithHst, 367.25); // (225 + 100) * 1.13
    assert.deepEqual(r.json.countsFlagged, []);
});

test('contact fields: 5 + 5 -> 5 pairs, 50 min; 40 outfits capped at 10 and flagged', () => {
    const r = run({ fields: { '3OjZxA44sRT3PMqI1KrO': 5, eVo2rBZ0z5cne5VJuWyY: 5 } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json.minutes, 50);
    assert.equal(r.json.addonsTotal, 200);
    const f = run({ fields: { '3OjZxA44sRT3PMqI1KrO': '40', eVo2rBZ0z5cne5VJuWyY: 'none' } });
    assert.equal(f.json.minutes, 100);
    assert.deepEqual(f.json.countsFlagged, [{ label: 'extra outfits', answer: '40' }]);
    assert.ok(!f.out.includes('NaN'));
});

test('holiday calendar or bad input -> exit 1 with a message', () => {
    assert.equal(run({ calendarId: 'qMWxfnMOJQ1KA6zGsHCB', fields: {} }).code, 1);
    assert.equal(run('not json').code, 1);
    assert.equal(run({}).code, 1);
});
