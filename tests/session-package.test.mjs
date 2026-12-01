import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STANDARD_PACKAGE, SESSION_ADDONS, MAX_EXTRA, priceSessionExtras, parseCount, DETAIL_FIELDS } from '../lib/session-package.ts';

const none = { people: null, pet: false, extraOutfits: 0, extraBackdrops: 0, album: false, moreEdits: false };
const rules = { includedPeople: null, petsAllowed: false };
const pick = (r) => r.items.map((i) => [i.name, i.amount]);

test('package constants and add-on list', () => {
    assert.deepEqual(STANDARD_PACKAGE, { edits: 8, outfits: 1, backdrops: 1 });
    assert.equal(MAX_EXTRA, 10);
    const byId = Object.fromEntries(SESSION_ADDONS.map((a) => [a.id, a]));
    assert.equal(byId.person.price, 15);
    assert.equal(byId.pet.price, 25);
    assert.equal(byId.outfit.label, 'Additional outfit');
    assert.equal(byId.pair.label, 'Outfit + backdrop together');
    assert.equal(byId.pair.price, 40);
    assert.equal(byId.album.label, 'Full Proof Album');
    assert.equal(byId.edits4.label, '4 More Edited Photos');
});

test('nothing extra -> no lines', () => {
    assert.deepEqual(priceSessionExtras(none, rules), { items: [], minutes: 0 });
});

test('2 outfits + 1 backdrop -> pair + outfit, 20 min', () => {
    const r = priceSessionExtras({ ...none, extraOutfits: 2, extraBackdrops: 1 }, rules);
    assert.deepEqual(pick(r), [['Outfit + backdrop together', 40], ['Additional outfit', 25]]);
    assert.equal(r.minutes, 20);
});

test('1 outfit + 1 backdrop -> one pair, 10 min', () => {
    const r = priceSessionExtras({ ...none, extraOutfits: 1, extraBackdrops: 1 }, rules);
    assert.deepEqual(pick(r), [['Outfit + backdrop together', 40]]);
    assert.equal(r.minutes, 10);
});

test('0 outfits + 2 backdrops -> multiplied line', () => {
    const r = priceSessionExtras({ ...none, extraBackdrops: 2 }, rules);
    assert.deepEqual(pick(r), [['Additional backdrop (2 × $25)', 50]]);
    assert.equal(r.minutes, 20);
});

test('2 pairs use multiplied pair line', () => {
    const r = priceSessionExtras({ ...none, extraOutfits: 2, extraBackdrops: 2 }, rules);
    assert.deepEqual(pick(r), [['Outfit + backdrop together (2 × $40)', 80]]);
    assert.equal(r.minutes, 20);
});

test('album + 4 more edits -> 35 + 40, no minutes', () => {
    const r = priceSessionExtras({ ...none, album: true, moreEdits: true }, rules);
    assert.deepEqual(pick(r), [['Full Proof Album', 35], ['4 More Edited Photos', 40]]);
    assert.equal(r.minutes, 0);
});

test('extra people beyond included', () => {
    const r = priceSessionExtras({ ...none, people: 7 }, { includedPeople: 5, petsAllowed: false });
    assert.deepEqual(pick(r), [['Additional people (2 × $15)', 30]]);
    assert.equal(r.items[0].description, '7 people, 5 included');
    assert.equal(r.minutes, 20);
});

test('single extra person uses plain label; within included or null limit -> no line', () => {
    const one = priceSessionExtras({ ...none, people: 6 }, { includedPeople: 5, petsAllowed: false });
    assert.deepEqual(pick(one), [['Additional person', 15]]);
    assert.deepEqual(priceSessionExtras({ ...none, people: 5 }, { includedPeople: 5, petsAllowed: false }).items, []);
    assert.deepEqual(priceSessionExtras({ ...none, people: 9 }, rules).items, []);
    assert.deepEqual(priceSessionExtras({ ...none, people: null }, { includedPeople: 5, petsAllowed: false }).items, []);
});

test('pet only when the session type allows pets', () => {
    const off = priceSessionExtras({ ...none, pet: true }, rules);
    assert.deepEqual(off, { items: [], minutes: 0 });
    const on = priceSessionExtras({ ...none, pet: true }, { includedPeople: null, petsAllowed: true });
    assert.deepEqual(pick(on), [['Pet fee', 25]]);
    assert.equal(on.minutes, 10);
});

test('parseCount reads text answers, never NaN', () => {
    assert.deepEqual(parseCount('2 outfits'), { n: 2 });
    assert.deepEqual(parseCount(''), { n: 0 });
    assert.deepEqual(parseCount('none'), { n: 0 });
    assert.deepEqual(parseCount('3 or 4'), { n: 3 });
    assert.deepEqual(parseCount(undefined), { n: 0 });
    assert.deepEqual(parseCount(null), { n: 0 });
    assert.deepEqual(parseCount(NaN), { n: 0 });
    assert.deepEqual(parseCount(-2), { n: 0 });
    assert.deepEqual(parseCount('-2'), { n: 0 });
    assert.deepEqual(parseCount(10), { n: 10 });
    assert.deepEqual(parseCount(2), { n: 2 });
});

test('parseCount caps absurd counts and flags them', () => {
    assert.deepEqual(parseCount(40), { n: 10, flagged: '40' });
    assert.deepEqual(parseCount('40 outfits'), { n: 10, flagged: '40 outfits' });
});

test('DETAIL_FIELDS: 8 distinct keys, 20-char GHL ids', () => {
    const entries = Object.entries(DETAIL_FIELDS);
    assert.equal(entries.length, 8);
    assert.equal(new Set(entries.map(([, k]) => k)).size, 8);
    for (const [id] of entries) assert.match(id, /^[A-Za-z0-9]{20}$/);
});

test('includedPeopleText: same words on the site and in the detail email', async () => {
    const { includedPeopleText } = await import('../lib/session-package.ts');
    assert.equal(includedPeopleText({ includedPeople: 1, petsAllowed: false }), '1 person');
    assert.equal(includedPeopleText({ includedPeople: 5, petsAllowed: true }), 'Up to 5 people');
    assert.equal(includedPeopleText({ includedPeople: 3, petsAllowed: true, peopleNote: 'baby + 2 parents' }), 'Up to 3 people (baby + 2 parents)');
    assert.equal(includedPeopleText({ includedPeople: null, petsAllowed: false }), null);
});
