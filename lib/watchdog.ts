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

/** André's GHL user id. Session appointments assigned to anyone else are Andy's shoots: hands-off, no invoice expected. */
export const ANDRE_USER_ID = '4Y0acd57977BsswSio0T';
const SESSION_INVOICE_LOOKBACK = 120 * DAY;

/**
 * Clients whose shoots Andy runs (hands-off: no invoice expected, no alerts). Andy books from the GHL
 * mobile app under André's user, so the assignee alone can't tell. Add a contact id here when André
 * says a booking is Andy's. James Paul (Dec 6 2026 family shoot).
 */
export const HANDS_OFF_CONTACT_IDS: ReadonlySet<string> = new Set(['k22me2OEnVlAv0SZTv4w']);

/** Unassigned (e.g. the mini calendar) or assigned to André -> the site invoices it. */
export function expectsSessionInvoice(assignedUserId: string | null | undefined): boolean {
    return !assignedUserId || assignedUserId === ANDRE_USER_ID;
}

export interface SessionInvoiceRef { status: string; issuedAt: string }
export interface SessionRow {
    appointmentId: string; contactId: string; name: string; start: string; createdAt: string; status: string; ledger: string;
    /** The contact's invoices (any). One that is not void and issued within 120 days before the start (or after it) counts. */
    invoices?: SessionInvoiceRef[];
    assignedUserId?: string | null;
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
            // Done if the auto-invoice ledger has it, or any non-void invoice is matched to this rental (e.g. made by hand).
            done: ledgerHas(f.invoiceLedger ?? '', f.appointmentId) || (f.invoices ?? []).some((i) => i.status !== 'void'),
            cancelled: isDead(f.status),
        };
    });
}

function sessionInvoiced(a: SessionRow): boolean {
    const from = new Date(a.start).getTime() - SESSION_INVOICE_LOOKBACK;
    return (a.invoices ?? []).some((i) => {
        if (i.status === 'void') return false;
        const t = new Date(i.issuedAt).getTime();
        return !Number.isNaN(t) && t >= from;
    });
}

export function sessionInvoiceExpectations(appts: SessionRow[], _now: Date): Expectation[] {
    return appts.filter((a) => expectsSessionInvoice(a.assignedUserId) && !HANDS_OFF_CONTACT_IDS.has(a.contactId)).map((a) => ({
        key: `session-invoice:${a.appointmentId}`,
        label: `${a.name}'s session ${when(a.start)}`,
        dueAt: new Date(Math.max(new Date(a.start).getTime() - 7 * DAY, new Date(a.createdAt).getTime()) + GRACE).toISOString(),
        startsAt: a.start,
        done: ledgerHas(a.ledger ?? '', a.appointmentId) || sessionInvoiced(a),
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

/** True when a previous run left a usable heartbeat (false on the very first run). */
export function hasHeartbeat(last: unknown): boolean {
    return validHeartbeatAt(last) !== null;
}

/** A stored heartbeat is usable only if it has a parseable string `at`; anything else counts as "never reported". */
function validHeartbeatAt(last: unknown): number | null {
    if (!last || typeof last !== 'object') return null;
    const at = (last as { at?: unknown }).at;
    if (typeof at !== 'string' || !at) return null;
    const t = new Date(at).getTime();
    return Number.isNaN(t) ? null : t;
}

/**
 * Stale/missing heartbeat. "Never reported" (no valid stored heartbeat, e.g. the first run) is email only, never SMS.
 * The hourly route passes rentalWithin24h=false (email only): live outages are the GitHub Action's and the morning check's job.
 */
export function heartbeatProblem(last: unknown, now: Date, rentalWithin24h: boolean): Problem | null {
    const at = validHeartbeatAt(last);
    if (at !== null && now.getTime() - at <= STALE_AFTER) return null;
    return {
        key: 'heartbeat-stale',
        message: at !== null
            ? `The invoice check has not run since ${when(new Date(at).toISOString())}. Invoices are not being watched.`
            : 'The invoice check has never reported in. Invoices are not being watched.',
        channel: at !== null && rentalWithin24h ? 'sms' : 'email',
    };
}

/**
 * The outside hourly timer's answer (Dec 2 2026: GitHub's cron never fired, so a free external timer calls the check
 * with ?quiet=1). It gets an instant reply about the PREVIOUS run (the new run continues in the background), so its
 * failure email means: the check stopped running, or its last run failed outright. Never includes client details.
 */
export function timerStatus(last: unknown, now: Date): { ok: boolean; reason: string } {
    if (heartbeatProblem(last, now, false)) return { ok: false, reason: 'the check has not finished a run in over 2 hours' };
    const h = last as { ok?: unknown; partial?: unknown };
    if (h.ok === false && h.partial !== true) return { ok: false, reason: 'the last run failed (no rental calendar could be read)' };
    return { ok: true, reason: 'last run ok' };
}

const escapeHtml =(s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const issues = (n: number) => `${n} issue${n === 1 ? '' : 's'}`;

/** One email for every new email problem and one SMS for every new sms problem (null when there are none). */
export function digestAlerts(send: Problem[]): {
    email: { subject: string; html: string; keys: string[] } | null;
    sms: { text: string; keys: string[] } | null;
} {
    const em = send.filter((p) => p.channel === 'email');
    const sm = send.filter((p) => p.channel === 'sms');
    return {
        email: em.length ? {
            subject: `Studio 404 website check: ${issues(em.length)}`,
            html: `<ul>${em.map((p) => `<li>${escapeHtml(p.message)}</li>`).join('')}</ul>`,
            keys: em.map((p) => p.key),
        } : null,
        sms: sm.length ? {
            text: `Studio 404 check (${issues(sm.length)}): ${sm.map((p) => p.message).join(' ')}`,
            keys: sm.map((p) => p.key),
        } : null,
    };
}
