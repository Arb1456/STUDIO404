import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { RENTAL_CALENDAR_HOURS, torontoDate } from '@/lib/rental-invoice';
import { SESSION_CALENDARS } from '@/lib/session-invoice';
import { depositPaidFor as depositPaidForRaw, emailAndre, ghl as ghlRaw, LOCATION_ID, textAndreOrThrow } from '@/lib/ghl-server';
import {
    ALERT_STATE_VALUE_ID, ALERT_STATE_VALUE_NAME, CARD_FIELD_IDS, CONTRACT_LEDGER_FIELD_ID,
    HEARTBEAT_VALUE_ID, HEARTBEAT_VALUE_NAME, RENTALS_PIPELINE_ID, STAGE_IDS, isConfigured,
} from '@/lib/rentals-config';
import {
    planCardActions, reviewSendAt,
    type CardAction, type CardState, type Checklist, type RentalFacts, type RentalInvoice, type Stage,
} from '@/lib/rentals';
import {
    findProblems, heartbeatProblem, rentalInvoiceExpectations, selectAlerts, sessionInvoiceExpectations,
    type AlertState, type Expectation, type Heartbeat, type Problem,
} from '@/lib/watchdog';

/**
 * Hourly rentals check, called by a scheduler with ?key=RENTALS_CHECK_KEY.
 *   1. Reads every rental appointment (now-30d .. now+60d) and works out its checklist + stage.
 *   2. Syncs the "Rentals" pipeline cards (live mode only; log mode just counts).
 *   3. Reconciles invoices: every rental and session should have an invoice by its due time.
 *   4. Alerts André (email, or text when the booking is close) and stores a heartbeat.
 *
 * Switch: env RENTALS_MODE = off | log | live (default off).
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
const BUDGET_MS = 40_000;
const INVOICE_LOOKBACK_DAYS = 120;
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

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

/** Studio Client Agreement documents: contactId -> completed documents' creation times. */
async function signedDocs(now: Date): Promise<Map<string, number[]> | null> {
    try {
        const map = new Map<string, number[]>();
        const stop = now.getTime() - 120 * DAY;
        for (let skip = 0, page = 0; page < 40; page++, skip += 21) {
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
            if (docs.length < 21) break;
            if (docs.every((d) => new Date(d.createdAt).getTime() < stop)) break;
        }
        return map;
    } catch (err) {
        console.error('rentals-check: documents read failed', err);
        return null;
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

/** Open cards of the Rentals pipeline as CardState (start is aligned to the fact when it is the same day). */
async function readCards(): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page < 20; page++) {
        const r = await ghl<{ opportunities?: any[] }>(`/opportunities/search?location_id=${LOCATION_ID}&pipeline_id=${RENTALS_PIPELINE_ID}&limit=100&page=${page}`);
        out.push(...(r.opportunities ?? []));
        if ((r.opportunities ?? []).length < 100) break;
    }
    return out;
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

export async function GET(req: Request) {
    const url = new URL(req.url);
    if (!keyOk(url.searchParams.get('key'))) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

    const mode = (process.env.RENTALS_MODE ?? 'off') as Mode;
    if (mode !== 'log' && mode !== 'live') return NextResponse.json({ mode: 'off' });

    const now = new Date();
    const configured = isConfigured();
    const errors: string[] = [];
    const counts: Record<string, number> = { rentals: 0, sessions: 0, invoices: 0, cards: 0, create: 0, update: 0, contractUnknown: 0 };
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
    let lastHeartbeat: Heartbeat | null = null;
    let alertState: AlertState = {};
    let stateReadOk = true;
    if (configured) {
        try {
            const { customValues } = await ghl<{ customValues: any[] }>(`/locations/${LOCATION_ID}/customValues`);
            lastHeartbeat = await readValue<Heartbeat>(HEARTBEAT_VALUE_ID, customValues);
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
    const docs = fatal ? null : await signedDocs(now);
    const contactCache = new Map<string, Promise<Contact>>();
    const contactOf = (id: string) => { if (!contactCache.has(id)) contactCache.set(id, readContact(id)); return contactCache.get(id)!; };
    const invoiceCache = new Map<string, Promise<any[]>>();
    const invoicesOf = (id: string) => {
        if (!invoiceCache.has(id)) invoiceCache.set(id, ghl<{ invoices?: any[] }>(`/invoices/?altId=${LOCATION_ID}&altType=location&contactId=${id}&limit=100&offset=0`).then((r) => r.invoices ?? []));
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

    if (mode === 'live' && configured) {
        const byCard = new Map(cardStates.map((c) => [c.id, c.appointmentId]));
        await pool(actions, async (a) => {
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
    const sessionRows: { appointmentId: string; contactId: string; name: string; start: string; createdAt: string; status: string; ledger: string }[] = [];
    await pool(sessions.filter((s) => s.contactId !== TEST_CONTACT_ID && new Date(s.startTime).getTime() > now.getTime()), async (s) => {
        if (outOfTime()) return;
        try {
            const c = await contactOf(s.contactId);
            sessionRows.push({
                appointmentId: s.id, contactId: s.contactId, name: c.name, start: new Date(s.startTime).toISOString(),
                createdAt: new Date(s.dateAdded ?? s.startTime).toISOString(), status: s.appointmentStatus, ledger: c.fields.get(SESSION_LEDGER_FIELD_ID) ?? '',
            });
        } catch (err) { errors.push(`session ${s.id}: ${msg(err)}`); }
    });
    counts.sessions = sessionRows.length;
    exp.push(...sessionInvoiceExpectations(sessionRows, now));

    if (timeUp) errors.push('time budget reached: some bookings were not checked this run');
    const partial = errors.length > 0 && !fatal;
    const run: Heartbeat = { at: now.toISOString(), ok: !fatal && !partial, partial, mode, counts, errors: errors.slice(0, 10) };
    const problems: Problem[] = findProblems(exp, run, now);
    if (configured) {
        const rentalSoon = futureFacts.some((f) => new Date(f.start).getTime() - now.getTime() <= DAY);
        const hb = heartbeatProblem(lastHeartbeat, now, rentalSoon);
        if (hb) problems.push(hb);
    }
    const selected = selectAlerts(problems, alertState, now, { keepMissing: partial || fatal });
    const send = stateReadOk ? selected.send : []; // can't dedupe without the stored state: stay quiet this run
    const state = selected.state;

    const sent: string[] = [];
    if (configured) {
        for (const p of send) {
            try {
                if (p.channel === 'sms') await textAndreOrThrow(`Studio 404 check: ${p.message}`);
                else await emailAndre('Studio 404 invoice check', `<p>${escapeHtml(p.message)}</p>`);
                sent.push(p.key);
            } catch (err) {
                errors.push(`alert ${p.key}: ${msg(err)}`);
                if (alertState[p.key] !== undefined) state[p.key] = alertState[p.key]; else delete state[p.key]; // not delivered: try again next run
            }
        }
        try {
            if (stateReadOk) await writeValue(ALERT_STATE_VALUE_ID, ALERT_STATE_VALUE_NAME, state);
        } catch (err) { errors.push(`alert state write: ${msg(err)}`); }
        try {
            await writeValue(HEARTBEAT_VALUE_ID, HEARTBEAT_VALUE_NAME, run);
        } catch (err) { errors.push(`heartbeat write: ${msg(err)}`); }
    }

    const body = {
        mode, configured, counts, partial, errors: errors.slice(0, 10), problems,
        actions: actions.map((a) => {
            const f = factByAppt.get(a.kind === 'create' ? a.appointmentId : byCardAppt(cardStates, a.cardId));
            return { ...a, name: f?.name, date: f ? torontoDate(new Date(f.start)) : undefined };
        }),
        ...(configured ? { sent } : { wouldSend: send }),
    };
    return NextResponse.json(body, { status: fatal ? 500 : 200 });
}

function byCardAppt(cards: CardState[], cardId: string): string {
    return cards.find((c) => c.id === cardId)?.appointmentId ?? '';
}

function msg(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)).slice(0, 160);
}
