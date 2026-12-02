/**
 * Invoice watchdog: pure rules (no network). The hourly API route gathers facts,
 * calls these, sends the chosen alerts, and stores Heartbeat/AlertState in GHL custom values.
 * Tested by tests/watchdog.test.mjs.
 */
import { ledgerHas, torontoDate } from './rental-invoice.ts';
import type { RentalFacts } from './rentals.ts';

const TZ = 'America/Toronto';
const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const GRACE = 30 * MIN;
const SMS_WITHIN = 3 * DAY;
const STALE_AFTER = 2 * HOUR;
const STATE_TTL = 7 * DAY;

export interface Expectation { key: string; label: string; dueAt: string; startsAt: string; done: boolean; cancelled: boolean }
export interface Problem { key: string; message: string; channel: 'email' | 'sms' }
export interface Heartbeat { at: string; ok: boolean; partial: boolean; mode: string; counts: Record<string, number>; errors: string[] }
export type AlertState = Record<string, string>; // problem key -> ISO first alerted

const isDead = (status: string) => status === 'cancelled' || status === 'invalid';

/** "Sat Dec 5 9:00 am" in Toronto. */
function when(iso: string): string {
    const d = new Date(iso);
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.weekday} ${p.month} ${p.day} ${p.hour}:${p.minute} ${String(p.dayPeriod).toLowerCase()}`;
}

export function rentalInvoiceExpectations(facts: (RentalFacts & { invoiceLedger: string })[], _now: Date): Expectation[] {
    return facts.map((f) => {
        const due = f.online
            ? new Date(f.start).getTime() - 7 * DAY + GRACE
            : new Date(f.createdAt).getTime() + GRACE;
        return {
            key: `rental-invoice:${f.appointmentId}`,
            label: `${f.name}'s rental ${when(f.start)}`,
            dueAt: new Date(due).toISOString(),
            startsAt: f.start,
            done: ledgerHas(f.invoiceLedger ?? '', f.appointmentId),
            cancelled: isDead(f.status),
        };
    });
}

export function sessionInvoiceExpectations(
    appts: { appointmentId: string; contactId: string; name: string; start: string; status: string; ledger: string }[],
    _now: Date,
): Expectation[] {
    return appts.map((a) => ({
        key: `session-invoice:${a.appointmentId}`,
        label: `${a.name}'s session ${when(a.start)}`,
        dueAt: new Date(new Date(a.start).getTime() - 7 * DAY + GRACE).toISOString(),
        startsAt: a.start,
        done: ledgerHas(a.ledger ?? '', a.appointmentId),
        cancelled: isDead(a.status),
    }));
}

export function findProblems(exp: Expectation[], run: Heartbeat, now: Date): Problem[] {
    const out: Problem[] = [];
    const t = now.getTime();
    for (const e of exp) {
        if (e.cancelled || e.done) continue;
        if (new Date(e.dueAt).getTime() > t) continue;
        const soon = new Date(e.startsAt).getTime() - t <= SMS_WITHIN;
        out.push({
            key: e.key,
            message: `No invoice yet for ${e.label} (due by ${when(e.dueAt)}).`,
            channel: soon ? 'sms' : 'email',
        });
    }
    if (run.partial) {
        out.push({
            key: `run-partial:${torontoDate(now)}`,
            message: `The invoice check could not read everything this run (${run.errors.slice(0, 3).join('; ') || 'partial data'}). Some bookings may not have been checked.`,
            channel: 'email',
        });
    }
    return out;
}

export function selectAlerts(problems: Problem[], state: AlertState, now: Date): { send: Problem[]; state: AlertState } {
    const live = new Set(problems.map((p) => p.key));
    const next: AlertState = {};
    for (const [k, at] of Object.entries(state)) {
        if (!live.has(k)) continue; // fixed: drop so a recurrence alerts again
        if (now.getTime() - new Date(at).getTime() > STATE_TTL) continue; // pruned: may re-alert
        next[k] = at;
    }
    const send: Problem[] = [];
    for (const p of problems) {
        if (next[p.key]) continue;
        send.push(p);
        next[p.key] = now.toISOString();
    }
    return { send, state: next };
}

export function heartbeatProblem(last: Heartbeat | null, now: Date, rentalWithin24h: boolean): Problem | null {
    if (last && now.getTime() - new Date(last.at).getTime() <= STALE_AFTER) return null;
    return {
        key: 'heartbeat-stale',
        message: last
            ? `The invoice check has not run since ${when(last.at)}. Invoices are not being watched.`
            : 'The invoice check has never reported in. Invoices are not being watched.',
        channel: rentalWithin24h ? 'sms' : 'email',
    };
}
