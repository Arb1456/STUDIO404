import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { waitUntil } from '@vercel/functions';
import { RENTAL_CALENDAR_HOURS, torontoDate } from '@/lib/rental-invoice';
import { SESSION_CALENDARS } from '@/lib/session-invoice';
import { depositPaidFor as depositPaidForRaw, emailAndre, ghl as ghlRaw, LOCATION_ID, textAndreOrThrow } from '@/lib/ghl-server';
import {
    ALERT_STATE_VALUE_ID, ALERT_STATE_VALUE_NAME, CARD_FIELD_IDS, CONTRACT_LEDGER_FIELD_ID,
    HEARTBEAT_VALUE_ID, HEARTBEAT_VALUE_NAME, RENTALS_PIPELINE_ID, STAGE_IDS, isConfigured,
} from '@/lib/rentals-config';
import {
    limitCreates, planCardActions, reviewSendAt,
    type CardAction, type CardState, type Checklist, type RentalFacts, type RentalInvoice, type Stage,
} from '@/lib/rentals';
import {
    digestAlerts, findProblems, hasHeartbeat, heartbeatProblem, rentalInvoiceExpectations, selectAlerts, sessionInvoiceExpectations, timerStatus,
    type AlertState, type Expectation, type Heartbeat, type Problem, type SessionRow,
} from '@/lib/watchdog';
import {
    AUTO_FROM, PS_FIELD_IDS, PS_PIPELINE_ID, PS_STAGE_IDS, kindOf, planSessionMoves,
    type PsCard, type PsFacts, type PsMove, type PsStage,
} from '@/lib/photo-sessions';

/**
 * Hourly rentals check, called every hour by cron-job.org with ?quiet=1 (see GET below), or by hand / the GitHub
 * Action (workflow_dispatch) for a full answer. Key: header x-check-key or ?key=RENTALS_CHECK_KEY.
 *   1. Reads every rental appointment (now-30d .. now+60d) and works out its checklist + stage.
 *   2. Syncs the "Rentals" pipeline cards (live mode only; log mode just counts).
 *   3. Reconciles invoices: every rental and session should have an invoice by its due time.
 *   4. Alerts André: one digest email for new email problems, at most one digest text for new sms problems
 *      (invoice missing for a rental within 3 days), then stores the heartbeat (last, so it includes send errors).
 *   Response: HTTP 200 unless no rental calendar could be read (500). `alertsFailed: true` means an alert could
 *   not be delivered or evaluated; the GitHub Action treats that as a failure and alerts André itself.
 *
 *   4b. Photo Sessions board: moves pre-shoot cards forward from GHL facts (invoice paid / shoot started -> Shoot Day,
 *       etc., lib/photo-sessions.ts). Stage change + contact note only; nothing is sent to the client.
 *
 * Switch: env RENTALS_MODE = off | log | live (default off).
 * Switch: env PHOTO_SESSIONS_MODE = off | log | live (default off), independent of RENTALS_MODE (needs it log or live to run).
 * While lib/rentals-config.ts has empty ids the route is read-only: it writes nothing and sends nothing.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Mode = 'off' | 'log' | 'live';
const DAY = 86400_000;
const TEST_CONTACT_ID = '99wxsnal4VONAdKgNOZo';
const RENTAL_LEDGER_FIELD_ID = '1XRNhPKAYlS5bSXqfEWF';
const SESSION_LEDGER_FIELD_ID = 'boUbHwR8gTnBoUe1t1Qe';
const CONCURRENCY = 3;
/** Stop starting new appointment work after this long (maxDuration is 60 s; leave room for alerts + heartbeat). */
const BUDGET_MS = 35_000;
/** Each alert send (one digest email, at most one digest SMS) gives up after this long. */
const SEND_TIMEOUT_MS = 8_000;
const INVOICE_LOOKBACK_DAYS = 120;

/** GHL answers 429 when called in bursts: wait and retry (reads and our own writes are safe to repeat on a 429, which means "not processed"). */
async function retry429<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try { return await fn(); }
        catch (err) {
            if (attempt >= 4 || !String(err instanceof Error ? err.message : err).includes('-> 429')) throw err;
            await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
        }
    }
}
const ghl = <T = any>(path: string, init: RequestInit & { version?: string } = {}) => retry429(() => ghlRaw<T>(path, init));
const depositPaidFor = (c: string, a: string) => retry429(() => depositPaidForRaw(c, a));

function keyOk(given: string | null): boolean {
    const want = process.env.RENTALS_CHECK_KEY;
    if (!want || !given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let t: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        p,
        new Promise<T>((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); }),
    ]).finally(() => clearTimeout(t));
}

async function pool<T>(items: T[], fn: (x: T) => Promise<void>) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
        while (i < items.length) await fn(items[i++]);
    }));
}

/** Appointments for one calendar, in 30-day chunks (GHL caps a query at about 31 days). */
async function appointmentsFor(calendarId: string, from: Date, to: Date): Promise<any[]> {
    const out: any[] = [];
    for (let a = from.getTime(); a < to.getTime(); a += 30 * DAY) {
        const b = Math.min(a + 30 * DAY, to.getTime());
        const r = await ghl<{ events?: any[] }>(
            `/calendars/events?locationId=${LOCATION_ID}&calendarId=${calendarId}&startTime=${a}&endTime=${b}`,
            { version: '2021-04-15' },
        );
        out.push(...(r.events ?? []));
    }
    return out.filter((e) => !e.deleted);
}

type Contact = { name: string; fields: Map<string, string>; tags: string[] };
async function readContact(id: string): Promise<Contact> {
    const { contact } = await ghl<{ contact: any }>(`/contacts/${id}`);
    const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim() || contact.name || 'Client';
    const fields = new Map<string, string>();
    for (const f of contact.customFields ?? []) fields.set(f.id, String(f.value ?? ''));
    return { name, fields, tags: contact.tags ?? [] };
}

const stripHtml = (s: unknown) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/** "Dec 15", the same label lib/rental-invoice.ts puts in "<label> rental". */
function dayLabel(startIso: string): string {
    return new Date(`${torontoDate(new Date(startIso))}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function mapStatus(invoiceStatus: string, dueIso?: string, partPaid?: boolean, now = new Date()): RentalInvoice['status'] {
    if (invoiceStatus === 'void') return 'void';
    if (partPaid || invoiceStatus === 'paid') return 'paid';
    if (invoiceStatus === 'draft') return 'draft';
    if (invoiceStatus === 'overdue') return 'overdue';
    if (dueIso && new Date(dueIso).getTime() < now.getTime()) return 'overdue';
    return 'sent';
}

/** Invoices of one contact that belong to the rental starting at `startIso`, as RentalInvoice facts. */
function rentalInvoicesFor(all: any[], startIso: string, now: Date): RentalInvoice[] {
    const needle = `${dayLabel(startIso)} rental`;
    const out: RentalInvoice[] = [];
    for (const inv of all) {
        const items: any[] = inv.invoiceItems ?? [];
        if (!items.some((it) => stripHtml(it.description).includes(needle))) continue;
        const issued = new Date(inv.issueDate ?? inv.createdAt ?? inv.updatedAt ?? '').getTime();
        if (!Number.isNaN(issued) && issued < new Date(startIso).getTime() - INVOICE_LOOKBACK_DAYS * DAY) continue; // same date label, a previous year
        const names = items.map((it) => String(it.name ?? ''));
        const number = inv.invoiceNumber != null ? String(inv.invoiceNumber) : undefined;
        const schedules: any[] = inv.paymentSchedule?.schedules ?? [];
        const isCharge = /charge/i.test(String(inv.title ?? '')) || /charge/i.test(String(inv.name ?? '')) || names.some((n) => /charge/i.test(n));
        if (isCharge) out.push({ kind: 'charge', status: mapStatus(inv.status, inv.dueDate, false, now), number });
        else if (names.some((n) => /Remainder/i.test(n))) out.push({ kind: 'remainder', status: mapStatus(inv.status, inv.dueDate, false, now), number });
        else if (names.some((n) => /Studio Rental/i.test(n))) {
            if (schedules.length >= 2) {
                out.push({ kind: 'deposit', status: mapStatus(inv.status, schedules[0].dueDate, schedules[0].status === 'paid', now), number });
                const rest = schedules.slice(1);
                const unpaid = rest.find((s) => s.status !== 'paid');
                out.push({ kind: 'remainder', status: mapStatus(inv.status, (unpaid ?? rest[0]).dueDate, !unpaid, now), number });
            } else out.push({ kind: 'full', status: mapStatus(inv.status, inv.dueDate, false, now), number });
        }
    }
    return out;
}

/** Studio Client Agreement documents: contactId -> completed documents' creation times (null + error when unknown). */
const DOC_PAGE_CAP = 40;
async function signedDocs(now: Date): Promise<{ map: Map<string, number[]> | null; error?: string }> {
    try {
        const map = new Map<string, number[]>();
        const stop = now.getTime() - 120 * DAY;
        let complete = false;
        for (let skip = 0, page = 0; page < DOC_PAGE_CAP; page++, skip += 21) {
            const r = await ghl<{ documents?: any[]; total?: number }>(`/proposals/document?locationId=${LOCATION_ID}&limit=21&skip=${skip}`);
            const docs = r.documents ?? [];
            for (const d of docs) {
                if (d.deleted || !/agreement|contract/i.test(String(d.name ?? ''))) continue;
                if (d.status !== 'completed') continue;
                for (const rec of d.recipients ?? []) {
                    if (!rec.id) continue;
                    const list = map.get(rec.id) ?? [];
                    list.push(new Date(d.createdAt).getTime());
                    map.set(rec.id, list);
                }
            }
            if (docs.length < 21 || docs.every((d) => new Date(d.createdAt).getTime() < stop)) { complete = true; break; }
        }
        // Page cap hit: older signed documents may be missing, so don't trust "not signed".
        if (!complete) return { map: null, error: `documents read: page cap (${DOC_PAGE_CAP} pages) reached, contract status unknown` };
        return { map };
    } catch (err) {
        console.error('rentals-check: documents read failed', err);
        return { map: null, error: `documents read: ${msg(err)}` };
    }
}

async function readValue<T>(id: string, values: any[]): Promise<T | null> {
    const raw = values.find((v) => v.id === id)?.value;
    if (!raw) return null;
    try { return JSON.parse(raw) as T; } catch { return null; }
}

async function writeValue(id: string, name: string, value: unknown) {
    await ghl(`/locations/${LOCATION_ID}/customValues/${id}`, { method: 'PUT', body: JSON.stringify({ name, value: JSON.stringify(value) }) });
}

/**
 * Every card of the Rentals pipeline, whatever its status (open / won / lost / abandoned), so a closed card still
 * blocks a duplicate create. Each status is read on its own (status is a validated enum: open,won,lost,abandoned,all)
 * so the result doesn't depend on what GHL's default or "all" includes. Throws when a page cap is hit or the count
 * doesn't match meta.total: the caller then plans no actions rather than risk duplicates.
 */
const CARD_STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;
const CARD_PAGE_CAP = 20;
async function readCards(): Promise<any[]> {
    const byId = new Map<string, any>();
    for (const status of CARD_STATUSES) {
        let got = 0;
        let total: number | undefined;
        let complete = false;
        for (let page = 1; page <= CARD_PAGE_CAP; page++) {
            const r = await ghl<{ opportunities?: any[]; meta?: { total?: number } }>(
                `/opportunities/search?location_id=${LOCATION_ID}&pipeline_id=${RENTALS_PIPELINE_ID}&status=${status}&limit=100&page=${page}`,
            );
            const ops = r.opportunities ?? [];
            if (typeof r.meta?.total === 'number') total = r.meta.total;
            for (const o of ops) byId.set(o.id, o);
            got += ops.length;
            if (ops.length < 100) { complete = true; break; }
        }
        if (!complete) throw new Error(`cards read (${status}): page cap (${CARD_PAGE_CAP} pages) reached`);
        if (total !== undefined && got < total) throw new Error(`cards read (${status}): got ${got} of ${total}`);
    }
    return [...byId.values()];
}

function cardValue(o: any, fieldId: string): string | undefined {
    const f = (o.customFields ?? []).find((x: any) => x.id === fieldId);
    if (!f) return undefined;
    for (const k of ['fieldValueString', 'fieldValueNumber', 'fieldValueDate', 'fieldValue', 'value']) {
        if (f[k] !== undefined && f[k] !== null && f[k] !== '') return String(f[k]);
    }
    return undefined;
}

const cardDay = (v?: string) => {
    if (!v) return undefined;
    const d = /^\d+$/.test(v) ? new Date(Number(v)) : new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
};

function fieldPayload(fields: Partial<Checklist & { start: string }>, extra: { reviewAt?: string } = {}) {
    const ids = CARD_FIELD_IDS;
    const out: { id: string; field_value: string }[] = [];
    const add = (id: string, v: string | undefined) => { if (v !== undefined) out.push({ id, field_value: v }); };
    add(ids.bookedVia, fields.bookedVia);
    add(ids.contract, fields.contract);
    add(ids.deposit, fields.deposit);
    add(ids.remainder, fields.remainder);
    add(ids.start, fields.start ? torontoDate(new Date(fields.start)) : undefined);
    add(ids.reviewAt, extra.reviewAt);
    return out;
}

/**
 * Key from the `x-check-key` header (preferred: stays out of URLs and logs) or `?key=`.
 * `?quiet=1` = the outside hourly timer (cron-job.org, Dec 2 2026; GitHub's cron never fired): it gets an instant
 * ok/503 about the PREVIOUS run (no client details), and this run continues in the background (waitUntil), because
 * a full run takes 20-30 s and free timers give up at 30 s.
 */
export async function GET(req: Request) {
    const url = new URL(req.url);
    if (!keyOk(req.headers.get('x-check-key') ?? url.searchParams.get('key'))) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    if (url.searchParams.get('quiet') !== '1') return runCheck(url);

    let last: unknown = null;
    let readOk = true;
    try {
        const { customValues } = await ghl<{ customValues: any[] }>(`/locations/${LOCATION_ID}/customValues`);
        last = await readValue<unknown>(HEARTBEAT_VALUE_ID, customValues);
    } catch (err) {
        readOk = false;
        console.error('hourly-check: heartbeat read failed', err);
    }
    waitUntil(runCheck(url).then(() => undefined).catch((err) => console.error('hourly-check: background run failed', err)));
    const s = readOk ? timerStatus(last, new Date()) : { ok: false, reason: 'could not read the last run' };
    return NextResponse.json(s, { status: s.ok ? 200 : 503 });
}

async function runCheck(url: URL) {
    const mode = (process.env.RENTALS_MODE ?? 'off') as Mode;
    if (mode !== 'log' && mode !== 'live') return NextResponse.json({ mode: 'off' });

    const now = new Date();
    const configured = isConfigured();
    const errors: string[] = [];
    const counts: Record<string, number> = { rentals: 0, sessions: 0, invoices: 0, cards: 0, create: 0, update: 0, createBlocked: 0, contractUnknown: 0 };
    const started = Date.now();
    let timeUp = false;
    const outOfTime = () => { if (Date.now() - started > BUDGET_MS) { timeUp = true; } return timeUp; };
    // Hourly window: 7 days back. ?from=YYYY-MM-DD widens it (one-time backfill).
    const fromParam = url.searchParams.get('from');
    let from = new Date(now.getTime() - 7 * DAY);
    if (fromParam) {
        const d = new Date(`${fromParam}T00:00:00-05:00`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fromParam) || Number.isNaN(d.getTime()) || d.getTime() >= now.getTime() || d.getTime() < now.getTime() - 365 * DAY)
            return NextResponse.json({ error: 'from must be YYYY-MM-DD, in the past year' }, { status: 400 });
        from = d;
    }
    const to = new Date(now.getTime() + 60 * DAY);

    // Previous heartbeat + alert state (only when the custom values exist).
    let lastHeartbeat: unknown = null; // validated by heartbeatProblem (a malformed value counts as "never reported")
    let alertState: AlertState = {};
    let stateReadOk = true;
    if (configured) {
        try {
            const { customValues } = await ghl<{ customValues: any[] }>(`/locations/${LOCATION_ID}/customValues`);
            lastHeartbeat = await readValue<unknown>(HEARTBEAT_VALUE_ID, customValues);
            alertState = (await readValue<AlertState>(ALERT_STATE_VALUE_ID, customValues)) ?? {};
        } catch (err) {
            stateReadOk = false;
            errors.push(`state read: ${msg(err)}`);
        }
    }

    // 1. Appointments.
    const rentals: { appt: any; hours: number }[] = [];
    let rentalCalendarsRead = 0;
    await pool(Object.keys(RENTAL_CALENDAR_HOURS), async (cal) => {
        try {
            for (const appt of await appointmentsFor(cal, from, to)) rentals.push({ appt, hours: RENTAL_CALENDAR_HOURS[cal] });
            rentalCalendarsRead++;
        } catch (err) { errors.push(`rental calendar ${cal}: ${msg(err)}`); }
    });
    const sessions: any[] = [];
    await pool(Object.keys(SESSION_CALENDARS), async (cal) => {
        try { sessions.push(...await appointmentsFor(cal, from, to)); }
        catch (err) { errors.push(`session calendar ${cal}: ${msg(err)}`); }
    });

    const fatal = rentalCalendarsRead === 0;
    let cards: any[] = [];
    let cardsOk = true;
    if (!fatal && configured) {
        try { cards = await readCards(); } catch (err) { cardsOk = false; errors.push(`cards read: ${msg(err)}`); }
    }
    const stageName = new Map(Object.entries(STAGE_IDS).map(([name, id]) => [id, name as Stage]));
    const cardByAppt = new Map<string, any>();
    for (const o of cards) { const a = cardValue(o, CARD_FIELD_IDS.appointmentId); if (a) cardByAppt.set(a, o); }
    counts.cards = cards.length;

    // 2. Facts per rental.
    let docs: Map<string, number[]> | null = null;
    if (!fatal) {
        const r = await signedDocs(now);
        docs = r.map;
        if (r.error) errors.push(r.error);
    }
    const contactCache = new Map<string, Promise<Contact>>();
    const contactOf = (id: string) => { if (!contactCache.has(id)) contactCache.set(id, readContact(id)); return contactCache.get(id)!; };
    const invoiceCache = new Map<string, Promise<any[]>>();
    const invoicesOf = (id: string) => {
        if (!invoiceCache.has(id)) invoiceCache.set(id, ghl<{ invoices?: any[]; total?: number }>(`/invoices/?altId=${LOCATION_ID}&altType=location&contactId=${id}&limit=100&offset=0`).then((r) => {
            const list = r.invoices ?? [];
            if (typeof r.total === 'number' && r.total > list.length) errors.push(`invoices of ${id}: only ${list.length} of ${r.total} read`);
            return list;
        }));
        return invoiceCache.get(id)!;
    };

    const facts: (RentalFacts & { invoiceLedger: string; hours: number })[] = [];
    await pool(rentals, async ({ appt, hours }) => {
        if (outOfTime()) return;
        if (appt.contactId === TEST_CONTACT_ID) return;
        const dead = ['cancelled', 'invalid'].includes(appt.appointmentStatus);
        if (dead && !cardByAppt.has(appt.id)) return;
        try {
            const online = appt.createdBy?.source === 'booking_widget';
            const contact = await contactOf(appt.contactId);
            const invs = await invoicesOf(appt.contactId);
            const onlineDepositPaid = online ? await depositPaidFor(appt.contactId, appt.id) : 0;
            if (!appt.dateAdded) errors.push(`rental ${appt.id}: no dateAdded, used ${appt.createdAt ? 'createdAt' : 'the start time'} as booking time`);
            const createdAt = new Date(appt.dateAdded ?? appt.createdAt ?? appt.startTime).toISOString();
            const contractLedger = contact.fields.get(CONTRACT_LEDGER_FIELD_ID) ?? '';
            let contractSigned: boolean | null = null;
            if (docs) contractSigned = (docs.get(appt.contactId) ?? []).some((t) => t >= new Date(createdAt).getTime() - DAY);
            facts.push({
                appointmentId: appt.id, contactId: appt.contactId, name: contact.name,
                start: new Date(appt.startTime).toISOString(), end: new Date(appt.endTime).toISOString(), createdAt,
                status: appt.appointmentStatus, online, onlineDepositPaid,
                contractSentLedger: contractLedger, contractSigned,
                invoices: rentalInvoicesFor(invs, appt.startTime, now),
                invoiceLedger: contact.fields.get(RENTAL_LEDGER_FIELD_ID) ?? '', hours,
            });
        } catch (err) { errors.push(`rental ${appt.id}: ${msg(err)}`); }
    });
    facts.sort((a, b) => a.start.localeCompare(b.start));
    counts.rentals = facts.length;
    counts.invoices = facts.reduce((n, f) => n + f.invoices.length, 0);
    counts.contractUnknown = facts.filter((f) => f.contractSigned === null).length;

    // 3. Plan card actions (align a card's stored date with the fact when it is the same Toronto day).
    const factByAppt = new Map(facts.map((f) => [f.appointmentId, f]));
    const cardStates: CardState[] = [];
    for (const [apptId, o] of cardByAppt) {
        const f = factByAppt.get(apptId);
        const day = cardDay(cardValue(o, CARD_FIELD_IDS.start));
        // A card in a stage we don't know is kept (no duplicate create) and treated as a stage the sync never moves.
        const stage: Stage = stageName.get(o.pipelineStageId) ?? 'Flagged';
        cardStates.push({
            id: o.id, appointmentId: apptId, stage,
            start: f && day === torontoDate(new Date(f.start)) ? f.start : day,
            fields: {
                bookedVia: cardValue(o, CARD_FIELD_IDS.bookedVia) as Checklist['bookedVia'],
                contract: cardValue(o, CARD_FIELD_IDS.contract) as Checklist['contract'],
                deposit: cardValue(o, CARD_FIELD_IDS.deposit) as Checklist['deposit'],
                remainder: cardValue(o, CARD_FIELD_IDS.remainder) as Checklist['remainder'],
            },
        });
    }
    // A failed cards read means we can't tell which rentals have a card: plan nothing rather than create duplicates.
    const actions: CardAction[] = cardsOk || !configured ? planCardActions(facts, cardStates, now) : [];
    counts.create = actions.filter((a) => a.kind === 'create').length;
    counts.update = actions.filter((a) => a.kind === 'update').length;

    // Create circuit breaker (live only, where creates happen): hourly run > 5 creates -> none; ?from backfill -> at most 80.
    const limited = limitCreates(actions, { backfill: Boolean(fromParam) });
    const extraProblems: Problem[] = [];
    if (mode === 'live' && configured) {
        counts.createBlocked = limited.blocked;
        if (limited.tripped) {
            errors.push(`create breaker: ${limited.blocked} new cards planned in an hourly run (limit 5), none created`);
            extraProblems.push({
                key: `create-breaker:${torontoDate(now)}`,
                message: `The hourly check wanted to create ${limited.blocked} Rentals cards at once (more than 5), so it created none. Check the board, then run a backfill with ?from=YYYY-MM-DD if they are real.`,
                channel: 'email',
            });
        } else if (limited.blocked > 0) {
            errors.push(`create cap: ${limited.blocked} new cards over the backfill limit of 80 were not created this run`);
        }
    }

    if (mode === 'live' && configured) {
        const byCard = new Map(cardStates.map((c) => [c.id, c.appointmentId]));
        await pool(limited.actions, async (a) => {
            try {
                if (a.kind === 'create') {
                    const f = factByAppt.get(a.appointmentId)!;
                    await ghl('/opportunities/', {
                        method: 'POST',
                        body: JSON.stringify({
                            pipelineId: RENTALS_PIPELINE_ID, locationId: LOCATION_ID,
                            name: `${f.name} - ${f.hours}h Rental - ${dayLabel(f.start)}`,
                            pipelineStageId: STAGE_IDS[a.stage], status: 'open', contactId: f.contactId, monetaryValue: 0,
                            customFields: [...fieldPayload(a.fields, { reviewAt: reviewSendAt(f.end) }), { id: CARD_FIELD_IDS.appointmentId, field_value: f.appointmentId }],
                        }),
                    });
                } else {
                    const f = factByAppt.get(byCard.get(a.cardId) ?? '');
                    await ghl(`/opportunities/${a.cardId}`, {
                        method: 'PUT',
                        body: JSON.stringify({
                            ...(a.stage ? { pipelineStageId: STAGE_IDS[a.stage] } : {}),
                            ...(a.fields ? { customFields: fieldPayload(a.fields, f && a.fields.start ? { reviewAt: reviewSendAt(f.end) } : {}) } : {}),
                        }),
                    });
                }
            } catch (err) { errors.push(`card action: ${msg(err)}`); }
        });
    }

    // 4. Invoice reconciliation. Only bookings still ahead are expected to need an invoice.
    const futureFacts = facts.filter((f) => new Date(f.start).getTime() > now.getTime());
    const exp: Expectation[] = rentalInvoiceExpectations(futureFacts, now);
    const sessionRows: SessionRow[] = [];
    await pool(sessions.filter((s) => s.contactId !== TEST_CONTACT_ID && new Date(s.startTime).getTime() > now.getTime()), async (s) => {
        if (outOfTime()) return;
        try {
            if (!s.dateAdded) errors.push(`session ${s.id}: no dateAdded, used the start time as booking time`);
            const c = await contactOf(s.contactId);
            const invs = await invoicesOf(s.contactId);
            sessionRows.push({
                appointmentId: s.id, contactId: s.contactId, name: c.name, start: new Date(s.startTime).toISOString(),
                createdAt: new Date(s.dateAdded ?? s.startTime).toISOString(), status: s.appointmentStatus, ledger: c.fields.get(SESSION_LEDGER_FIELD_ID) ?? '',
                invoices: invs.map((inv) => ({ status: String(inv.status ?? ''), issuedAt: String(inv.issueDate ?? inv.createdAt ?? '') })),
                assignedUserId: s.assignedUserId ?? null,
            });
        } catch (err) { errors.push(`session ${s.id}: ${msg(err)}`); }
    });
    counts.sessions = sessionRows.length;
    exp.push(...sessionInvoiceExpectations(sessionRows, now));

    // 4b. Photo Sessions board: pre-shoot moves from GHL facts (André, Dec 2: fine as long as nothing is sent).
    const psMode = (process.env.PHOTO_SESSIONS_MODE ?? 'off') as Mode;
    let sessionMoves: (PsMove & { done: boolean })[] = [];
    if (psMode === 'log' || psMode === 'live') {
        try {
            const stageById = new Map(Object.entries(PS_STAGE_IDS).map(([name, id]) => [id, name]));
            const apptById = new Map(sessions.map((s) => [s.id, s]));
            const contactByCard = new Map<string, string>();
            const typeByCard = new Map<string, string | undefined>();
            const psCards: PsCard[] = [];
            for (const o of await readSessionCards()) {
                const stage = stageById.get(o.pipelineStageId) ?? '?';
                const appointmentId = cardValue(o, PS_FIELD_IDS.appointmentId);
                if (!appointmentId || !AUTO_FROM.includes(stage as PsStage)) continue;
                psCards.push({
                    id: o.id, name: o.name, stage, appointmentId,
                    hold: cardValue(o, PS_FIELD_IDS.hold), holdUntil: cardDay(cardValue(o, PS_FIELD_IDS.holdUntil)),
                });
                contactByCard.set(o.id, o.contactId);
                typeByCard.set(o.id, cardValue(o, PS_FIELD_IDS.sessionType));
            }
            const psFacts = new Map<string, PsFacts>();
            await pool(psCards, async (c) => {
                if (outOfTime()) return;
                try {
                    const appt = apptById.get(c.appointmentId)
                        ?? (await ghl<{ appointment?: any }>(`/calendars/events/appointments/${c.appointmentId}`)).appointment;
                    if (!appt || appt.deleted) return;
                    const contact = await contactOf(appt.contactId);
                    const invs = await invoicesOf(appt.contactId);
                    psFacts.set(c.appointmentId, {
                        kind: kindOf(typeByCard.get(c.id)), tags: contact.tags, status: String(appt.appointmentStatus ?? ''),
                        start: new Date(appt.startTime).toISOString(),
                        bookedAt: new Date(appt.dateAdded ?? appt.createdAt ?? appt.startTime).toISOString(),
                        invoices: invs.map((inv) => ({ status: String(inv.status ?? ''), issuedAt: String(inv.issueDate ?? inv.createdAt ?? '') })),
                    });
                } catch (err) { errors.push(`photo session card ${c.id}: ${msg(err)}`); }
            });
            const plan = planSessionMoves(psCards, psFacts, now);
            counts.sessionMoves = plan.moves.length;
            if (plan.blocked) {
                errors.push(`photo sessions breaker: ${plan.blocked} card moves planned in one run, none made`);
                extraProblems.push({
                    key: `ps-move-breaker:${torontoDate(now)}`,
                    message: `The hourly check wanted to move ${plan.blocked} Photo Sessions cards at once, so it moved none. Check the board (pipeline.py board / sync).`,
                    channel: 'email',
                });
            }
            sessionMoves = plan.moves.map((m) => ({ ...m, done: false }));
            if (psMode === 'live') {
                await pool(sessionMoves, async (m) => {
                    try {
                        await ghl(`/opportunities/${m.cardId}`, { method: 'PUT', body: JSON.stringify({ pipelineStageId: PS_STAGE_IDS[m.to] }) });
                        m.done = true;
                        const contactId = contactByCard.get(m.cardId);
                        if (contactId) await ghl(`/contacts/${contactId}/notes`, {
                            method: 'POST', body: JSON.stringify({ body: `[Photo Sessions pipeline] card moved ${m.from} -> ${m.to} (hourly check)` }),
                        });
                    } catch (err) { errors.push(`photo session move ${m.name}: ${msg(err)}`); }
                });
            }
        } catch (err) { errors.push(`photo sessions: ${msg(err)}`); }
    }

    if (timeUp) errors.push('time budget reached: some bookings were not checked this run');
    const partial = errors.length > 0 && !fatal;
    const runStatus = (): Heartbeat => {
        const isPartial = errors.length > 0 && !fatal;
        return { at: now.toISOString(), ok: !fatal && !isPartial, partial: isPartial, mode, counts, errors: errors.slice(0, 10) };
    };

    // 5. Problems and alerts. Anything that throws here is recorded and the heartbeat is still written below.
    let problems: Problem[] = [];
    let wouldSend: Problem[] = [];
    const sent: string[] = [];
    let alertsFailed = false;
    try {
        problems = findProblems(exp, runStatus(), now);
        problems.push(...extraProblems);
        if (configured) {
            // Email only: live outages are alerted by the GitHub Action and the morning check.
            // No previous heartbeat = this is the first run: nothing to be stale against.
            const hb = hasHeartbeat(lastHeartbeat) ? heartbeatProblem(lastHeartbeat, now, false) : null;
            if (hb) problems.push(hb);
        }
        const selected = selectAlerts(problems, alertState, now, { keepMissing: partial || fatal });
        // Can't dedupe without the stored state: stay quiet this run, and say so (the Action alerts on alertsFailed).
        const send = stateReadOk ? selected.send : [];
        if (!stateReadOk && selected.send.length > 0) alertsFailed = true;
        wouldSend = send;
        const state = selected.state;

        if (configured && stateReadOk) {
            // Record before sending so a timeout after a send can't make it repeat every hour.
            try { await writeValue(ALERT_STATE_VALUE_ID, ALERT_STATE_VALUE_NAME, state); }
            catch (err) { errors.push(`alert state write: ${msg(err)}`); }

            const digest = digestAlerts(send);
            const failedKeys: string[] = [];
            if (digest.email) {
                try {
                    await withTimeout(emailAndre(digest.email.subject, digest.email.html), SEND_TIMEOUT_MS, 'alert email');
                    sent.push(...digest.email.keys);
                } catch (err) { errors.push(`alert email: ${msg(err)}`); failedKeys.push(...digest.email.keys); }
            }
            if (digest.sms) {
                try {
                    await withTimeout(textAndreOrThrow(digest.sms.text), SEND_TIMEOUT_MS, 'alert sms');
                    sent.push(...digest.sms.keys);
                } catch (err) { errors.push(`alert sms: ${msg(err)}`); failedKeys.push(...digest.sms.keys); }
            }
            if (failedKeys.length) {
                alertsFailed = true;
                // Not delivered: roll those keys back so the next run tries again.
                for (const k of failedKeys) {
                    if (alertState[k] !== undefined) state[k] = alertState[k]; else delete state[k];
                }
                try { await writeValue(ALERT_STATE_VALUE_ID, ALERT_STATE_VALUE_NAME, state); }
                catch (err) { errors.push(`alert state rollback write: ${msg(err)}`); }
            }
        }
    } catch (err) {
        alertsFailed = true;
        errors.push(`problems/alerts: ${msg(err)}`);
    }

    // 6. Heartbeat last, so it includes any send/write errors above.
    const run = runStatus();
    if (configured) {
        try { await writeValue(HEARTBEAT_VALUE_ID, HEARTBEAT_VALUE_NAME, run); }
        catch (err) { errors.push(`heartbeat write: ${msg(err)}`); }
    }

    const body = {
        mode, configured, counts, partial: !fatal && errors.length > 0, alertsFailed, errors: errors.slice(0, 10), problems,
        actions: actions.map((a) => {
            const f = factByAppt.get(a.kind === 'create' ? a.appointmentId : byCardAppt(cardStates, a.cardId));
            return { ...a, name: f?.name, date: f ? torontoDate(new Date(f.start)) : undefined };
        }),
        ...(configured ? { sent } : { wouldSend }),
        photoSessions: { mode: psMode, moves: sessionMoves },
    };
    return NextResponse.json(body, { status: fatal ? 500 : 200 });
}

/** Open cards of the Photo Sessions board (only open cards can need a pre-shoot move). */
async function readSessionCards(): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 5; page++) {
        const r = await ghl<{ opportunities?: any[] }>(
            `/opportunities/search?location_id=${LOCATION_ID}&pipeline_id=${PS_PIPELINE_ID}&status=open&limit=100&page=${page}`,
        );
        const ops = r.opportunities ?? [];
        out.push(...ops);
        if (ops.length < 100) return out;
    }
    throw new Error('photo session cards read: page cap (5 pages) reached');
}

function byCardAppt(cards: CardState[], cardId: string): string {
    return cards.find((c) => c.id === cardId)?.appointmentId ?? '';
}

function msg(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).slice(0, 160);
}
