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
/** problem key -> "<ISO first alerted>|<channel last sent>" (a bare ISO means email). */
export type AlertState = Record<string, string>;

function parseState(v: string): { at: string; channel: 'email' | 'sms' } {
    const [at, ch] = v.split('|');
    return { at, channel: ch === 'sms' ? 'sms' : 'email' };
}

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
            ? Math.max(new Date(f.start).getTime() - 7 * DAY, new Date(f.createdAt).getTime()) + GRACE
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
    appts: { appointmentId: string; contactId: string; name: string; start: string; createdAt: string; status: string; ledger: string }[],
    _now: Date,
): Expectation[] {
    return appts.map((a) => ({
        key: `session-invoice:${a.appointmentId}`,
        label: `${a.name}'s session ${when(a.start)}`,
        dueAt: new Date(Math.max(new Date(a.start).getTime() - 7 * DAY, new Date(a.createdAt).getTime()) + GRACE).toISOString(),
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
        const untilStart = new Date(e.startsAt).getTime() - t;
        const soon = untilStart > 0 && untilStart <= SMS_WITHIN;
        out.push({
            key: e.key,
            message: `No invoice yet for ${e.label} (due by ${when(e.dueAt)}).`,
            channel: soon ? 'sms' : 'email',
        });
    }
    if (!run.ok && !run.partial) {
        out.push({
            key: `run-failed:${torontoDate(now)}`,
            message: `The invoice check failed this run (${run.errors.slice(0, 3).join('; ') || 'unknown error'}). Invoices were not checked.`,
            channel: 'email',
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

/** keepMissing: on a partial run a problem may be absent only because it wasn't checked, so keep its stored key. */
export function selectAlerts(problems: Problem[], state: AlertState, now: Date, opts: { keepMissing?: boolean } = {}): { send: Problem[]; state: AlertState } {
    const byKey = new Map(problems.map((p) => [p.key, p]));
    const next: AlertState = {};
    for (const [k, v] of Object.entries(state)) {
        if (!byKey.has(k) && !opts.keepMissing) continue; // fixed: drop so a recurrence alerts again
        if (now.getTime() - new Date(parseState(v).at).getTime() > STATE_TTL) continue; // pruned: may re-alert
        next[k] = v;
    }
    const send: Problem[] = [];
    for (const p of problems) {
        const prev = next[p.key] ? parseState(next[p.key]) : null;
        if (prev && !(prev.channel === 'email' && p.channel === 'sms')) continue; // same or lower channel
        send.push(p);
        next[p.key] = `${prev ? prev.at : now.toISOString()}|${p.channel}`;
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
