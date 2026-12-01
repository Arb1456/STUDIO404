#!/usr/bin/env node
/**
 * Photo-session add-on quote for the overview helper (docs/plans/ghl-scripts/session_details.py review).
 * Pricing lives in lib/session-package.ts and lib/session-invoice.ts; this only wraps it for Python.
 *
 * stdin JSON, one of:
 *   { "details": SessionDetails, "rules": SessionTypeRules }   -> priceSessionExtras JSON ({ items, minutes })
 *   { "fields": { "<GHL contact field id>": value }, "calendarId"?: "<standard session calendar id>" }
 *       -> answers parsed exactly like the auto-invoice (parseExtras), then
 *          { session, sessionPrice, details, items, minutes, addonsTotal, addonsHst, estimateWithHst, countsFlagged, peopleRejected }
 * Exit 1 with a message on stderr for bad input or a non-standard calendar.
 *
 *   echo '{"fields":{"3OjZxA44sRT3PMqI1KrO":"2"}}' | node scripts/session-quote.mjs
 */
import { priceSessionExtras } from '../lib/session-package.ts';
import { SESSION_CALENDARS, HST_RATE, formFieldsFor, parseExtras } from '../lib/session-invoice.ts';

const round2 = (n) => Math.round(n * 100) / 100;
const fail = (msg) => {
    process.stderr.write(`session-quote: ${msg}\n`);
    process.exit(1);
};

function quote(input) {
    if (input && typeof input === 'object' && input.details && input.rules) return priceSessionExtras(input.details, input.rules);
    if (!input || typeof input !== 'object' || !input.fields || typeof input.fields !== 'object')
        fail('expected {details, rules} or {fields, calendarId?}');

    const offer = input.calendarId ? SESSION_CALENDARS[input.calendarId] : null;
    if (input.calendarId && !offer) fail(`unknown calendar ${input.calendarId}`);
    if (offer && offer.kind !== 'photo') fail(`${offer.name} is not a standard photo session (holiday pricing stays in session-invoice.ts)`);
    // No calendar given: generic rules (no people limit, no pets). Pass calendarId for the per-type rules.
    const rules = offer ? offer.rules : { includedPeople: null, petsAllowed: false };

    const raw = {};
    const map = formFieldsFor('photo');
    for (const [id, value] of Object.entries(input.fields)) if (map[id]) raw[map[id]] = value;
    // Detail-form answers present (even blank) -> the standard package applies.
    raw.extraOutfits ??= '';
    const extras = parseExtras(raw);
    const { items, minutes } = priceSessionExtras(extras.details, rules);
    const addonsTotal = round2(items.reduce((s, i) => s + i.amount, 0));
    return {
        session: offer ? offer.name : null,
        sessionPrice: offer ? offer.price : null,
        details: extras.details,
        items,
        minutes,
        addonsTotal,
        addonsHst: round2(addonsTotal * HST_RATE),
        estimateWithHst: offer ? round2((offer.price + addonsTotal) * (1 + HST_RATE)) : null,
        countsFlagged: extras.countsFlagged ?? [],
        peopleRejected: extras.peopleRejected ?? null,
    };
}

let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (text += c));
process.stdin.on('end', () => {
    let input;
    try {
        input = JSON.parse(text);
    } catch {
        fail('stdin is not JSON');
    }
    process.stdout.write(JSON.stringify(quote(input)) + '\n');
});
