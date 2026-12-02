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
        if (f.contactId === TEST_CONTACT_ID) continue;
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
