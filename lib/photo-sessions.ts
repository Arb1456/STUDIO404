/**
 * Photo Sessions board: automatic pre-shoot moves (pure rules, no network).
 * Called by the hourly check (app/api/rentals/check). Tested by tests/photo-sessions.test.mjs.
 *
 * André, Dec 2 2026: cards may move on their own as long as no communication goes out. Moving a card and adding
 * a contact note send nothing (Dec 1 audit: no published GHL workflow is opportunity-triggered).
 * Same rules as docs/plans/ghl-scripts/pipeline.py stage_from_facts (keep them in step), limited to the website's
 * stages: Booked -> Session Details -> Invoiced -> Shoot Day. Post-shoot stages belong to the photos agent.
 */
import { torontoDate } from './rental-invoice.ts';

export const PS_STAGES = ['New Inquiry', 'In Conversation', 'Booked', 'Session Details', 'Invoiced', 'Shoot Day',
    'Selections Sent', 'Editing', 'Delivered', 'Complete', 'Cancelled / Lost'] as const;
export type PsStage = typeof PS_STAGES[number];
/** Stages the hourly check may move a card FROM. Shoot Day is the furthest it moves one TO. */
export const AUTO_FROM: readonly PsStage[] = ['Booked', 'Session Details', 'Invoiced'];
/** More moves than this in one run = something is wrong (bad read, rule bug): move none and say so. */
export const MOVE_LIMIT = 8;

/** GHL ids of the "Photo Sessions (draft)" pipeline (same board as pipeline.py; read Dec 2 2026). */
export const PS_PIPELINE_ID = 'i6ljm0QMKcql99BN82Dl';
export const PS_STAGE_IDS: Record<PsStage, string> = {
    'New Inquiry': 'd5405c83-50a3-45e3-b09b-226da735d50c',
    'In Conversation': '0706a388-0eb9-4814-ab61-0e003e550e38',
    'Booked': '10a7b98c-99b3-4cf8-9833-6aec18170c79',
    'Session Details': '8e24c322-0f00-4e3d-bad1-d336d5ff4da9',
    'Invoiced': '03ea61bb-5af3-4609-a64d-447e80e50a7f',
    'Shoot Day': '44f3b3b7-2ef3-445f-abb8-d6d869c15f44',
    'Selections Sent': '51056cc4-af61-466a-80d2-703ea92caf36',
    'Editing': '89538539-6ff9-433a-87da-92057da99dc2',
    'Delivered': 'dfdfc9e9-12e5-45ac-862b-d3cf417baebe',
    'Complete': '002af532-b98f-4f0b-b481-0a44f02e3e42',
    'Cancelled / Lost': 'adba93cf-9ee7-4a1a-aaf8-d750bbb97f35',
};
/** Card (opportunity) custom fields the move rules read. */
export const PS_FIELD_IDS = {
    appointmentId: 'CMRgG17zVoOY304Irkk8',
    sessionType: 'K9IDE1xP5H4W5F7kepg8',
    hold: '2pTG1pCN74G95RWXS05u',
    holdUntil: 'n1wPqkt9lYbCIQg061Kw',
} as const;

export type PsKind = 'mini' | 'holiday' | 'photo';
export interface PsInvoice { status: string; issuedAt: string }
export interface PsFacts {
    kind: PsKind;
    tags: string[];
    start: string;      // appointment start (ISO)
    bookedAt: string;   // appointment created (ISO); invoices older than a day before this belong to an earlier booking
    status: string;     // appointment status
    invoices: PsInvoice[];
}
export interface PsCard { id: string; name: string; stage: PsStage | string; appointmentId: string; hold?: string; holdUntil?: string }
export interface PsMove { cardId: string; name: string; from: PsStage; to: PsStage }

const FORM_SENT_TAGS = ['mini day-after sent', 'full holiday day-after sent', 'session details sent'];
const DEAD = ['cancelled', 'invalid', 'noshow'];
const DAY = 86400_000;

export function kindOf(sessionType: string | undefined): PsKind {
    return sessionType === 'Holiday Mini' ? 'mini' : sessionType === 'Full Holiday' ? 'holiday' : 'photo';
}

/** Furthest pre-shoot stage the facts prove. */
export function stageFromFacts(f: PsFacts, now: Date): PsStage {
    const since = new Date(f.bookedAt).getTime() - DAY;
    const invs = f.invoices.filter((i) => i.status !== 'void' && !(new Date(i.issuedAt).getTime() < since));
    const paid = invs.length > 0 && invs.every((i) => i.status === 'paid');
    if (paid || new Date(f.start).getTime() <= now.getTime()) return 'Shoot Day';
    // Standard sessions: the invoice only counts once it's SENT (it stays a draft until the detail form is in).
    if (invs.some((i) => !(f.kind === 'photo' && i.status === 'draft'))) return 'Invoiced';
    const tags = f.tags.map((t) => t.toLowerCase());
    if (FORM_SENT_TAGS.some((t) => tags.includes(t))) return 'Session Details';
    return 'Booked';
}

/** On hold = the On Hold field is set and Hold Until (a YYYY-MM-DD day) is empty or still ahead. */
export function isOnHold(c: { hold?: string; holdUntil?: string }, now: Date): boolean {
    if (!c.hold) return false;
    return !(c.holdUntil && c.holdUntil.slice(0, 10) <= torontoDate(now));
}

export function planSessionMoves(cards: PsCard[], factsByAppt: Map<string, PsFacts>, now: Date): { moves: PsMove[]; blocked: number } {
    const moves: PsMove[] = [];
    for (const c of cards) {
        if (!AUTO_FROM.includes(c.stage as PsStage) || isOnHold(c, now)) continue;
        const f = factsByAppt.get(c.appointmentId);
        if (!f || DEAD.includes(f.status)) continue;
        const to = stageFromFacts(f, now);
        if (PS_STAGES.indexOf(to) > PS_STAGES.indexOf(c.stage as PsStage)) moves.push({ cardId: c.id, name: c.name, from: c.stage as PsStage, to });
    }
    return moves.length > MOVE_LIMIT ? { moves: [], blocked: moves.length } : { moves, blocked: 0 };
}
