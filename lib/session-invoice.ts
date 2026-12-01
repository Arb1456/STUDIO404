/**
 * Session auto-invoice: pure pricing and due-date rules (no network; only imports the pure lib/session-package.ts).
 * Used by app/api/session-invoice/route.ts; tested by tests/session-invoice.test.mjs.
 * Self-contained on purpose: the rental auto-invoice (lib/rental-invoice.ts) stays untouched.
 *
 * Rules (André, 2026-11-18/19):
 * - Invoiced 7 days before the session (GHL workflow wait), due 3 days before.
 * - Deposit paid online: invoice = balance + extras + HST (13% of full price + extras).
 * - Booked by hand (no deposit): full price in two parts (the calendar deposit due today,
 *   the rest 3 days before); under 3 days away, one payment due today.
 * - Holiday Mini: 5 people included, +$15/person, +$25 pet, optional add-ons ($40 / $35).
 * - Full Holiday Session: 6 people included, +$15/person, +$25 pet, same add-ons (André, Nov 27).
 * - Photo sessions: "starting at" prices, final price set after consultation, so the
 *   invoice is ALWAYS a draft at the starting price for André to adjust and send.
 */

import { DETAIL_FIELDS, parseCount, photoDeposit, priceSessionExtras, type SessionDetails, type SessionTypeRules } from './session-package.ts';

export type SessionKind = 'mini' | 'holiday' | 'photo';

export interface SessionOffer {
    kind: SessionKind;
    /** Name used on the invoice, e.g. "Holiday Mini", "Portrait Session". */
    name: string;
    price: number;
    deposit: number;
    /** Group size included in the price (holiday offers only). */
    includedPeople: number | null;
    extraPersonFee: number;
    petFee: number;
    /** Standard-package rules (photo sessions only: people limit and pets, null/false until André sets them). */
    rules: SessionTypeRules;
    /** Never sent automatically; André reviews it first. */
    draftOnly: boolean;
}

const mini: SessionOffer = { kind: 'mini', name: 'Holiday Mini', price: 125, deposit: 50, includedPeople: 5, extraPersonFee: 15, petFee: 25, rules: { includedPeople: null, petsAllowed: false }, draftOnly: false };
const holiday: SessionOffer = { kind: 'holiday', name: 'Full Holiday Session', price: 250, deposit: 75, includedPeople: 6, extraPersonFee: 15, petFee: 25, rules: { includedPeople: null, petsAllowed: false }, draftOnly: false };
const photo = (name: string, price: number, rules: SessionTypeRules = { includedPeople: null, petsAllowed: false }): SessionOffer =>
    ({ kind: 'photo', name, price, deposit: photoDeposit(price), includedPeople: null, extraPersonFee: 0, petFee: 0, rules, draftOnly: true });

/** GHL calendar id -> offer. Prices match the site (PhotoshootPage, lib/holiday.ts). */
export const SESSION_CALENDARS: Record<string, SessionOffer> = {
    qMWxfnMOJQ1KA6zGsHCB: mini,
    b4CiROJpNQTGDtossKxl: holiday,
    // Per-type rules: André, Nov 30 2026 (people included; pets are a +$25 add-on except Headshots).
    KvztVUwlUSYo3EIOqSuR: photo('Portrait Session', 225, { includedPeople: 1, petsAllowed: true }),
    qAl3TeqeHSmbM3Sisf1P: photo('Family Session', 275, { includedPeople: 5, petsAllowed: true }),
    '919dkHA4q01rbGZ9Ykd0': photo('Couple Session', 250, { includedPeople: 2, petsAllowed: true }),
    m7sfjF4uitPwOiwgP6PU: photo('Birthday Session', 275, { includedPeople: 3, petsAllowed: true, peopleNote: 'the birthday person + 2 guests' }),
    b2ZsgRNDYp1fcqodoPZu: photo('Headshots', 150, { includedPeople: 1, petsAllowed: false }),
    GSWUXn108tS992TUjrrl: photo('Maternity Session', 250, { includedPeople: 2, petsAllowed: true, peopleNote: 'you + your partner' }),
    t0I0yxtvrHnTfBUDDT70: photo('Newborn Session', 300, { includedPeople: 3, petsAllowed: true, peopleNote: 'baby + 2 parents' }), // pets with care
    // Retired Nov 30 2026 (Boudoir, Group scrapped; Product moves to the future Commercial section).
    // Kept so invoices for any existing booking on these calendars still price correctly.
    lcgpfiqtvp8m4FeoA2uX: photo('Group Session', 325),
    Sy7MiF1EHCKW8avOJsoN: photo('Boudoir Session', 300),
    aImgtWNXqNxYWZS1rUtj: photo('Product Session', 275),
};

/** Holiday add-ons (minis + Full Holiday), matched on the start of the booking-form checkbox label. */
export const HOLIDAY_ADDON_PRICES: { match: string; name: string; price: number }[] = [
    { match: '4 More Edited Photos', name: 'Add-on: 4 More Edited Photos', price: 40 },
    { match: 'Full Proof Album', name: 'Add-on: Full Proof Album', price: 35 },
];

export type FormFieldKey = 'people' | 'pet' | 'petOld' | 'addons' | 'lateAddons' | 'extraOutfits' | 'extraBackdrops' | 'sessionAddons';

/** GHL contact fields shared by every session type. */
const SHARED_FIELDS: Record<string, FormFieldKey> = {
    diRt7iG4C3bqFRd21VKv: 'people', // How many people will be in the photos?
    '53fz0Jt5VX6lwM3zqlHt': 'pet', // Pet Coming? (radio, current)
    b2BCedUgFCqxbhmpYiA9: 'petOld', // Bringing a Pet? (checkbox, older bookings)
};

/**
 * Add-on fields, separate per offer. GHL stores form answers on the contact, so a client who
 * books a mini and later a Full Holiday must not have the mini add-ons billed again.
 */
const ADDON_FIELDS: Partial<Record<SessionKind, Record<string, FormFieldKey>>> = {
    mini: {
        '0VQtPeEuZX2SmZSlPZBQ': 'addons', // Mini Add-Ons (Holiday Mini Form)
        SBRcfng8zpzBlRtbr0M8: 'lateAddons', // Mini Late Add-Ons (mini day-after form)
    },
    holiday: {
        NNn7tQ79uFoB8wfC06NX: 'addons', // Full Holiday Add-Ons (Holiday Form)
        oZ7azVtdIMvXoqClEAAC: 'lateAddons', // Full Holiday Late Add-Ons (Full Holiday day-after form)
    },
};

/**
 * Photo-session detail form: only the answers that change the price (text fields like "vision" are not invoice
 * inputs). Holiday offers must never read these: the contact keeps them from earlier bookings.
 */
const PHOTO_DETAIL_FIELDS: Record<string, FormFieldKey> = Object.fromEntries(
    Object.entries(DETAIL_FIELDS).filter(([, k]) => k === 'extraOutfits' || k === 'extraBackdrops' || k === 'sessionAddons'),
) as Record<string, FormFieldKey>;

/** Contact field id -> answer key, for one session type. */
export function formFieldsFor(kind: SessionKind): Record<string, FormFieldKey> {
    return { ...SHARED_FIELDS, ...(kind === 'photo' ? PHOTO_DETAIL_FIELDS : {}), ...(ADDON_FIELDS[kind] ?? {}) };
}

export const HST_RATE = 0.13;
export const DUE_DAYS_BEFORE = 3;
const TZ = 'America/Toronto';
const round2 = (n: number) => Math.round(n * 100) / 100;

export function torontoDate(d: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function addDays(ymd: string, days: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const dayLabel = (ymd: string, month: 'short' | 'long') =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-CA', { month, day: 'numeric', timeZone: 'UTC' });

/** Most people a real group can be. Bigger answers (e.g. a phone number typed in the box) are treated as unanswered. */
export const MAX_PEOPLE = 25;

/** A session invoice above this is never sent automatically; André gets it as a draft to check. */
export const MAX_AUTO_SEND_TOTAL = 600;

export interface SessionExtras {
    /** People in the photos, or null if the form wasn't answered (or the answer can't be a head count). */
    people: number | null;
    pet: boolean;
    /** Raw add-on checkbox labels from the booking form. */
    addons: string[];
    /** Set when the head-count answer was rejected as implausible; holds what the client typed. */
    peopleRejected?: string;
    /** Standard-package answers from the photo-session detail form (photo offers only). */
    details?: SessionDetails;
    /** Count answers that were capped (label of the answer -> what the client typed). */
    countsFlagged?: { label: string; answer: string }[];
}

/**
 * Raw contact field values -> extras. Keys: people (how_many_people_will_be_in_the_photos),
 * pet (pet_coming radio, current), petOld (bringing_a_pet checkbox, older bookings), addons (booking form),
 * lateAddons (day-after form; own field so it can't overwrite the booking answers). See formFieldsFor.
 */
export function parseExtras(raw: { people?: unknown; pet?: unknown; petOld?: unknown; addons?: unknown; lateAddons?: unknown; extraOutfits?: unknown; extraBackdrops?: unknown; sessionAddons?: unknown }): SessionExtras {
    const n = raw.people === '' || raw.people == null ? NaN : Number(raw.people);
    const yes = (v: unknown) => (Array.isArray(v) ? v : [v]).some((x) => String(x).trim().toLowerCase() === 'yes');
    const pet = raw.pet != null && raw.pet !== '' ? yes(raw.pet) : yes(raw.petOld);
    const list = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter(Boolean);
    const addons = [...new Set([...list(raw.addons), ...list(raw.lateAddons)])];
    const people = Number.isFinite(n) && n > 0 ? Math.round(n) : null;

    // Standard-package answers (detail form). Counts go through parseCount: never NaN, capped and flagged.
    let details: SessionDetails | undefined;
    const countsFlagged: { label: string; answer: string }[] = [];
    if (raw.extraOutfits !== undefined || raw.extraBackdrops !== undefined || raw.sessionAddons !== undefined) {
        const count = (v: unknown, label: string) => {
            const c = parseCount(v);
            if (c.flagged !== undefined) countsFlagged.push({ label, answer: c.flagged });
            return c.n;
        };
        // Booking-form and detail-form ticks are merged so the same add-on is billed once.
        const ticked = (prefix: string) => [...addons, ...list(raw.sessionAddons)].some((x) => x.trim().startsWith(prefix));
        details = {
            people,
            pet,
            extraOutfits: count(raw.extraOutfits, 'extra outfits'),
            extraBackdrops: count(raw.extraBackdrops, 'extra backdrops'),
            album: ticked('Full Proof Album'),
            moreEdits: ticked('4 More Edited Photos'),
        };
    }
    const out: SessionExtras = { people, pet, addons };
    if (details) out.details = details;
    if (countsFlagged.length) out.countsFlagged = countsFlagged;
    if (Number.isFinite(n) && n > MAX_PEOPLE) return { ...out, people: null, peopleRejected: String(raw.people), ...(details ? { details: { ...details, people: null } } : {}) };
    return out;
}

/** Why an invoice must stay a draft for André to check, or null if it looks normal. */
export function reviewReason(extras: SessionExtras, plan: SessionInvoicePlan): string | null {
    if (extras.peopleRejected) return `The group-size answer was "${extras.peopleRejected}", which can't be a head count, so no extra-people fee was added. Ask the client how many people are coming.`;
    if (extras.countsFlagged?.length) {
        const f = extras.countsFlagged[0];
        return `The ${f.label} answer was "${f.answer}", which is too many for one session, so it was capped at 10. Check it with the client.`;
    }
    if (plan.total > MAX_AUTO_SEND_TOTAL) return `The total is $${plan.total.toFixed(2)}, which is unusually high.`;
    return null;
}

export interface InvoiceItem {
    name: string;
    description: string;
    amount: number;
}

export interface SessionInvoicePlan {
    kind: 'remainder' | 'deposit+remainder' | 'full';
    items: InvoiceItem[];
    total: number;
    dueDate: string;
    schedule: { value: number; dueDate: string }[] | null;
    /** e.g. "Dec 6" */
    dayLabel: string;
}

export function planSessionInvoice(input: {
    offer: SessionOffer;
    extras: SessionExtras;
    startTime: string;
    today: string;
    depositPaid: number;
}): SessionInvoicePlan {
    const { offer, extras, startTime, today, depositPaid } = input;
    const sessionDay = torontoDate(new Date(startTime));
    const label = dayLabel(sessionDay, 'short');
    const due = addDays(sessionDay, -DUE_DAYS_BEFORE);
    const dueDate = due > today ? due : today;

    const extraItems: InvoiceItem[] = [];
    if (offer.kind !== 'photo') {
        const extraPeople = offer.includedPeople && extras.people ? Math.max(0, extras.people - offer.includedPeople) : 0;
        if (extraPeople > 0)
            extraItems.push({ name: `Additional people (${extraPeople} × $${offer.extraPersonFee})`, description: `${extras.people} people, ${offer.includedPeople} included`, amount: extraPeople * offer.extraPersonFee });
        if (extras.pet) extraItems.push({ name: 'Pet cleaning fee', description: '', amount: offer.petFee });
    }
    if (offer.kind === 'photo' && extras.details) {
        for (const i of priceSessionExtras(extras.details, offer.rules).items) extraItems.push({ name: i.name, description: i.description, amount: i.amount });
    }
    if (offer.kind !== 'photo') {
        for (const a of HOLIDAY_ADDON_PRICES)
            if (extras.addons.some((x) => x.trim().startsWith(a.match))) extraItems.push({ name: a.name, description: '', amount: a.price });
    }

    const taxable = round2(offer.price + extraItems.reduce((s, i) => s + i.amount, 0));
    const hst: InvoiceItem = { name: 'HST - Manual entry', description: `13% of ${taxable}$`, amount: round2(taxable * HST_RATE) };

    if (depositPaid > 0) {
        const balance = round2(offer.price - depositPaid);
        const word = offer.kind === 'photo' ? 'Remainder' : 'Balance';
        const items = [{ name: `${offer.name} – ${word}`, description: `${label} session (deposit already paid)`, amount: balance }, ...extraItems, hst];
        return { kind: 'remainder', items, total: round2(items.reduce((s, i) => s + i.amount, 0)), dueDate, schedule: null, dayLabel: label };
    }

    const first = offer.kind === 'mini' ? `${offer.name} Session` : offer.name;
    const items = [{ name: first, description: `${label} session`, amount: offer.price }, ...extraItems, hst];
    const total = round2(items.reduce((s, i) => s + i.amount, 0));
    if (dueDate <= today) return { kind: 'full', items, total, dueDate: today, schedule: null, dayLabel: label };
    return {
        kind: 'deposit+remainder',
        items,
        total,
        dueDate,
        schedule: [
            { value: offer.deposit, dueDate: today },
            { value: round2(total - offer.deposit), dueDate },
        ],
        dayLabel: label,
    };
}

/** Client-facing note for a two-part invoice (GHL's own text/email only shows the final due date). */
export function sessionNote(plan: SessionInvoicePlan): string {
    if (!plan.schedule) return '';
    const [dep, rest] = plan.schedule;
    return `Payment schedule: the deposit of $${dep.value.toFixed(2)} is due now to hold your session. The balance of $${rest.value.toFixed(2)} is due ${dayLabel(rest.dueDate, 'long')}.`;
}

/** "Session Invoices Sent" contact field: space-separated appointment IDs. */
export function ledgerHas(ledger: string, id: string): boolean {
    return ledger.split(/\s+/).includes(id);
}

export function ledgerAdd(ledger: string, id: string): string {
    const ids = ledger.split(/\s+/).filter(Boolean);
    if (!ids.includes(id)) ids.push(id);
    return ids.join(' ');
}

/** Text André gets when a draft is NOT sent (needs a check, or a photo session at the starting price). */
export function draftAlertText(offer: SessionOffer, problem: string | null, name: string, parts: string): string | null {
    if (offer.draftOnly) {
        const note = problem ? ` CHECK: ${problem}` : '';
        return `PHOTO SESSION invoice drafted at the STARTING price (not sent): ${name}, ${parts}.${note} Adjust to the agreed price in GHL > Payments > Invoices, then click Send.`;
    }
    if (problem) return `Session invoice NEEDS A CHECK (draft, not sent): ${name}, ${parts}. ${problem} Fix it in GHL > Payments > Invoices, then click Send.`;
    return null;
}
