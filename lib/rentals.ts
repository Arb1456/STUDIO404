/**
 * Rentals board: pure rules (no network). Later tasks call these from an API route.
 * Tested by tests/rentals.test.mjs.
 */
import { ledgerHas, torontoDate } from './rental-invoice.ts';

export const STAGES = ['New Inquiry', 'In Conversation', 'Viewing Scheduled', 'Booked', 'Ready', 'Rental Day',
    'Review Requested', 'Complete', 'Flagged', 'Charge Sent', 'Cancelled / Lost'] as const;
export type Stage = typeof STAGES[number];
export type InvoiceKind = 'deposit' | 'remainder' | 'full' | 'charge';
export interface RentalInvoice { kind: InvoiceKind; status: 'draft' | 'sent' | 'paid' | 'overdue' | 'void'; number?: string }
export interface RentalFacts {
    appointmentId: string; contactId: string; name: string;
    start: string; end: string;
    createdAt: string;
    status: 'confirmed' | 'new' | 'cancelled' | 'showed' | 'noshow' | 'invalid';
    online: boolean;
    onlineDepositPaid: number;
    contractSentLedger: string;
    contractSigned: boolean | null;
    invoices: RentalInvoice[];
}
export interface Checklist {
    bookedVia: 'Online' | 'By hand';
    contract: 'Not sent' | 'Sent' | 'Signed' | 'Unknown';
    deposit: 'Paid' | 'Not needed' | 'Due';
    remainder: 'None yet' | 'Draft' | 'Sent' | 'Paid' | 'Overdue';
}

const TEST_CONTACT_ID = '99wxsnal4VONAdKgNOZo';
/** André's own contact: his test bookings (e.g. the Dec 2 2026 rental he booked to see the client emails) never get a card. */
export const OWN_CONTACT_IDS = new Set(['wJCLuu5zR30XT3Ncx25K']);
const TZ = 'America/Toronto';
const HOUR = 3600_000;

export function deriveChecklist(f: RentalFacts): Checklist {
    const live = f.invoices.filter((i) => i.status !== 'void');
    const full = live.find((i) => i.kind === 'full');
    const depositPaid = f.onlineDepositPaid > 0 || live.some((i) => i.kind === 'deposit' && i.status === 'paid');
    const deposit: Checklist['deposit'] = depositPaid ? 'Paid' : full ? 'Not needed' : 'Due';

    const rem = live.filter((i) => i.kind === 'remainder' || i.kind === 'full');
    const rank: Record<string, number> = { paid: 4, overdue: 3, sent: 2, draft: 1 };
    const pick = [...rem].sort((a, b) => (rank[b.status] ?? 0) - (rank[a.status] ?? 0))[0];
    const remainder: Checklist['remainder'] = !pick ? 'None yet'
        : pick.status === 'paid' ? 'Paid'
        : pick.status === 'sent' ? 'Sent'
        : pick.status === 'overdue' ? 'Overdue'
        : 'Draft';

    const inLedger = ledgerHas(f.contractSentLedger, f.appointmentId);
    const contract: Checklist['contract'] = f.contractSigned === true ? 'Signed'
        : f.contractSigned === null && inLedger ? 'Unknown'
        : inLedger ? 'Sent'
        : 'Not sent';

    return { bookedVia: f.online ? 'Online' : 'By hand', contract, deposit, remainder };
}

/** Cancelled, or invalid (deposit never completed). */
const isDead = (f: RentalFacts) => f.status === 'cancelled' || f.status === 'invalid';

export function stageFor(f: RentalFacts, c: Checklist, now: Date): Stage {
    if (isDead(f)) return 'Cancelled / Lost';
    const t = now.getTime();
    if (t < new Date(f.start).getTime()) {
        return c.contract === 'Signed' && (c.deposit === 'Paid' || c.deposit === 'Not needed') ? 'Ready' : 'Booked';
    }
    if (t < new Date(f.end).getTime() + 24 * HOUR) return 'Rental Day';
    return c.remainder === 'Paid' ? 'Complete' : 'Rental Day';
}

export function isSameDayBooking(f: RentalFacts): boolean {
    return torontoDate(new Date(f.createdAt)) === torontoDate(new Date(f.start));
}

/** ISO send time for the review request: end <= 16:00 Toronto -> 20:00 same day, else 10:00 next day. */
export function reviewSendAt(end: string): string {
    const d = new Date(end);
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
    const h = Number(parts.find((p) => p.type === 'hour')!.value);
    const m = Number(parts.find((p) => p.type === 'minute')!.value);
    const early = h < 16 || (h === 16 && m === 0);
    const day = torontoDate(d);
    const [y, mo, da] = day.split('-').map(Number);
    const targetDay = early ? day : new Date(Date.UTC(y, mo - 1, da + 1)).toISOString().slice(0, 10);
    return torontoWallToUtc(targetDay, early ? 20 : 10).toISOString();
}

/** Toronto wall-clock 'YYYY-MM-DD' + hour -> UTC instant (DST-safe). */
function torontoWallToUtc(ymd: string, hour: number): Date {
    const [y, mo, da] = ymd.split('-').map(Number);
    const guess = Date.UTC(y, mo - 1, da, hour);
    const shown = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(guess));
    const g = (t: string) => Number(shown.find((p) => p.type === t)!.value);
    const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'));
    return new Date(guess - (asUtc - guess));
}

export interface CardState { id: string; appointmentId: string; stage: Stage; start?: string; fields: Partial<Checklist> }
export type CardAction =
    | { kind: 'create'; appointmentId: string; stage: Stage; fields: Checklist & { start: string } }
    | { kind: 'update'; cardId: string; stage?: Stage; fields?: Partial<Checklist & { start: string }> };

const FIRST_AUTO = STAGES.indexOf('Booked');
const LAST_AUTO = STAGES.indexOf('Complete');
const isAuto = (s: Stage) => STAGES.indexOf(s) >= FIRST_AUTO && STAGES.indexOf(s) <= LAST_AUTO;

export function planCardActions(facts: RentalFacts[], cards: CardState[], now: Date): CardAction[] {
    const byAppt = new Map(cards.map((c) => [c.appointmentId, c]));
    const actions: CardAction[] = [];
    for (const f of facts) {
        if (f.contactId === TEST_CONTACT_ID || OWN_CONTACT_IDS.has(f.contactId)) continue;
        const c = deriveChecklist(f);
        const target = stageFor(f, c, now);
        const card = byAppt.get(f.appointmentId);
        if (!card) {
            if (isDead(f)) continue;
            actions.push({ kind: 'create', appointmentId: f.appointmentId, stage: target, fields: { ...c, start: f.start } });
            continue;
        }
        const changed: Partial<Checklist & { start: string }> = {};
        for (const k of Object.keys(c) as (keyof Checklist)[]) {
            // Signed documents could not be read this run: keep whatever the card says (never downgrade Signed).
            if (k === 'contract' && f.contractSigned === null) continue;
            if (card.fields[k] !== c[k]) (changed as Record<string, string>)[k] = c[k];
        }
        if (card.start !== f.start) changed.start = f.start;

        let stage: Stage | undefined;
        if (isAuto(card.stage) && target !== card.stage) {
            if (target === 'Cancelled / Lost') stage = target;
            else if (isAuto(target) && STAGES.indexOf(target) > STAGES.indexOf(card.stage)) stage = target;
        }
        const hasFields = Object.keys(changed).length > 0;
        if (stage || hasFields) {
            actions.push({ kind: 'update', cardId: card.id, ...(stage ? { stage } : {}), ...(hasFields ? { fields: changed } : {}) });
        }
    }
    return actions;
}

/** Hourly runs may create at most this many cards; more means something is off (e.g. the cards read came back short). */
export const HOURLY_CREATE_LIMIT = 5;
/** A ?from backfill run may create at most this many cards. */
export const BACKFILL_CREATE_LIMIT = 80;

/**
 * Create circuit breaker. Hourly run (no ?from): more than 5 planned creates -> create none (tripped).
 * Backfill run (?from): creates allowed, capped at 80 (the rest are blocked and picked up by another run).
 * Updates always pass through.
 */
export function limitCreates(actions: CardAction[], opts: { backfill: boolean }): { actions: CardAction[]; blocked: number; tripped: boolean } {
    const creates = actions.filter((a) => a.kind === 'create');
    const others = actions.filter((a) => a.kind !== 'create');
    if (!opts.backfill) {
        if (creates.length > HOURLY_CREATE_LIMIT) return { actions: others, blocked: creates.length, tripped: true };
        return { actions, blocked: 0, tripped: false };
    }
    const allowed = creates.slice(0, BACKFILL_CREATE_LIMIT);
    return { actions: [...allowed, ...others], blocked: creates.length - allowed.length, tripped: false };
}


// ---- Tie a contact's invoices to their rentals ----

/** The GHL invoice fields matchRentalInvoices reads. */
export interface RawInvoice {
    invoiceNumber?: string | number; name?: string; title?: string; status: string;
    issueDate?: string; createdAt?: string; updatedAt?: string; dueDate?: string;
    invoiceItems?: { name?: string; description?: string }[];
    paymentSchedule?: { schedules?: { dueDate?: string; status?: string }[] } | null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86400_000;
/** An invoice dated for a day with no booking (the booking moved) may go to a rental up to this many days away. */
export const MOVED_INVOICE_MAX_DAYS = 7;
/** An undated rental invoice may go to a rental it was issued 14 days before to 3 days after. */
export const UNDATED_BEFORE_DAYS = 14;
export const UNDATED_AFTER_DAYS = 3;
/** "Dec 5 rental" from a year ago must not match this year's Dec 5. */
const LOOKBACK_DAYS = 120;

const strip = (s: unknown) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

function mapInvoiceStatus(status: string, dueIso: string | undefined, partPaid: boolean, now: Date): RentalInvoice['status'] {
    if (status === 'void') return 'void';
    if (partPaid || status === 'paid') return 'paid';
    if (status === 'draft') return 'draft';
    if (status === 'overdue') return 'overdue';
    if (dueIso && new Date(dueIso).getTime() < now.getTime()) return 'overdue';
    return 'sent';
}

/** What a rental-related invoice pays for, or null when it isn't about a rental (minis, sessions, custom items). */
function classify(inv: RawInvoice, now: Date): RentalInvoice[] | null {
    const items = inv.invoiceItems ?? [];
    const names = items.map((it) => String(it.name ?? ''));
    const head = `${inv.name ?? ''} ${inv.title ?? ''}`;
    const number = inv.invoiceNumber != null ? String(inv.invoiceNumber) : undefined;
    const st = (due?: string, partPaid = false) => mapInvoiceStatus(inv.status, due, partPaid, now);
    if (/charge|overtime|additional time|added time/i.test(head) || names.some((n) => /charge|overtime|additional time|added time/i.test(n)))
        return [{ kind: 'charge', status: st(inv.dueDate), number }];
    if (names.some((n) => /remainder/i.test(n))) return [{ kind: 'remainder', status: st(inv.dueDate), number }];
    if (!names.some((n) => /rental/i.test(n))) return null;
    const schedules = inv.paymentSchedule?.schedules ?? [];
    if (schedules.length >= 2) {
        const rest = schedules.slice(1);
        const unpaid = rest.find((s) => s.status !== 'paid');
        return [
            { kind: 'deposit', status: st(schedules[0].dueDate, schedules[0].status === 'paid'), number },
            { kind: 'remainder', status: st((unpaid ?? rest[0]).dueDate, !unpaid), number },
        ];
    }
    return [{ kind: 'full', status: st(inv.dueDate), number }];
}

/** "Dec 5" style label of a rental start, Toronto day (same as lib/rental-invoice.ts writes in "<label> rental"). */
function labelOf(startIso: string): { month: number; day: number; ymd: string } {
    const ymd = torontoDate(new Date(startIso));
    const [, m, d] = ymd.split('-').map(Number);
    return { month: m - 1, day: d, ymd };
}

/** The date an invoice is for: "<Mon D> rental" in an item description, else "<Mon D>[th]" in its name or title. */
function invoiceLabel(inv: RawInvoice): { month: number; day: number } | null {
    const re = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i;
    for (const it of inv.invoiceItems ?? []) {
        const m = strip(it.description).match(new RegExp(re.source + /\s+rental/i.source, 'i'));
        if (m) return { month: MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), day: Number(m[2]) };
    }
    const m = `${inv.name ?? ''} ${inv.title ?? ''}`.match(re);
    return m ? { month: MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), day: Number(m[2]) } : null;
}

/** Days between a month/day label and a rental day, trying the rental's year and the years either side. */
function labelDistanceDays(label: { month: number; day: number }, ymd: string): number {
    const [y, m, d] = ymd.split('-').map(Number);
    const rental = Date.UTC(y, m - 1, d);
    return Math.min(...[y - 1, y, y + 1].map((yy) => Math.abs(Date.UTC(yy, label.month, label.day) - rental) / DAY_MS));
}

const issuedAt = (inv: RawInvoice) => new Date(inv.issueDate ?? inv.createdAt ?? inv.updatedAt ?? '').getTime();

/**
 * One contact's invoices -> the invoices of each of their rentals (keyed by the rental's start ISO, as given).
 * 1. Exact: the invoice's date (item "<Mon D> rental", else "<Mon D>[th]" in its name) is the rental's day.
 * 2. Only for rentals with no exact match (an overtime charge doesn't count), unclaimed rental invoices:
 *    dated for a day with no booking (the booking moved) -> nearest rental within 7 days;
 *    undated -> the rental closest to its issue date, issued 14 days before to 3 days after the start.
 * Minis, sessions and custom items are ignored; overtime/added time are charges.
 */
export function matchRentalInvoices(all: RawInvoice[], rentalStarts: string[], now: Date): Map<string, RentalInvoice[]> {
    const out = new Map<string, RentalInvoice[]>(rentalStarts.map((s) => [s, []]));
    const rentals = rentalStarts.map((start) => ({ start, ...labelOf(start), t: new Date(start).getTime() }));
    const candidates = all
        .map((inv) => ({ inv, kinds: classify(inv, now), label: invoiceLabel(inv), issued: issuedAt(inv) }))
        .filter((c): c is typeof c & { kinds: RentalInvoice[] } => c.kinds !== null);
    const used = new Set<number>();
    candidates.forEach((c, i) => {
        if (!c.label) return;
        const r = rentals.find((r) => r.month === c.label!.month && r.day === c.label!.day
            && (Number.isNaN(c.issued) || c.issued >= r.t - LOOKBACK_DAYS * DAY_MS));
        if (r) { out.get(r.start)!.push(...c.kinds); used.add(i); }
    });
    const open = rentals.filter((r) => out.get(r.start)!.every((i) => i.kind === 'charge'));
    candidates.forEach((c, i) => {
        if (used.has(i) || c.kinds[0].kind === 'charge' || open.length === 0) return;
        let best: { r: (typeof open)[number]; d: number } | null = null;
        for (const r of open) {
            let d: number;
            if (c.label) {
                d = labelDistanceDays(c.label, r.ymd);
                if (d > MOVED_INVOICE_MAX_DAYS || Number.isNaN(c.issued) || c.issued < r.t - LOOKBACK_DAYS * DAY_MS) continue;
            } else {
                if (Number.isNaN(c.issued) || c.issued < r.t - UNDATED_BEFORE_DAYS * DAY_MS || c.issued > r.t + UNDATED_AFTER_DAYS * DAY_MS) continue;
                d = Math.abs(c.issued - r.t) / DAY_MS;
            }
            if (!best || d < best.d) best = { r, d };
        }
        if (best) { out.get(best.r.start)!.push(...c.kinds); used.add(i); }
    });
    return out;
}
