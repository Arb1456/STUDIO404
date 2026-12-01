/**
 * Standard photo-session package and add-on pricing: pure rules (no network, no imports).
 * Single source of truth for the Photoshoot page, lib/session-invoice.ts and the booking CLI.
 * Tested by tests/session-package.test.mjs.
 *
 * Every standard session includes 8 edited photos, 1 outfit and 1 backdrop.
 * Holiday Mini and Full Holiday keep their own pricing (lib/session-invoice.ts) and do not use this.
 */

export const STANDARD_PACKAGE = { edits: 8, outfits: 1, backdrops: 1 } as const;

/** Standard photo sessions take a 30% deposit at booking (André, Nov 30 2026; GHL charges this, e.g. $82.50 on $275). */
export const PHOTO_DEPOSIT_RATE = 0.3;
export const photoDeposit = (price: number): number => Math.round(price * PHOTO_DEPOSIT_RATE * 100) / 100;
/** "$75" or "$82.50" */
export const formatDeposit = (price: number): string => {
    const d = photoDeposit(price);
    return Number.isInteger(d) ? `$${d}` : `$${d.toFixed(2)}`;
};

export type AddonId = 'person' | 'pet' | 'outfit' | 'backdrop' | 'pair' | 'album' | 'edits4';

export interface SessionAddon {
    id: AddonId;
    label: string;
    price: number;
    /** Extra session time this add-on needs. */
    minutes: number;
}

export const SESSION_ADDONS: SessionAddon[] = [
    { id: 'person', label: 'Additional person', price: 15, minutes: 10 },
    { id: 'pet', label: 'Pet fee', price: 25, minutes: 10 },
    { id: 'outfit', label: 'Additional outfit', price: 25, minutes: 10 },
    { id: 'backdrop', label: 'Additional backdrop', price: 25, minutes: 10 },
    { id: 'pair', label: 'Outfit + backdrop together', price: 40, minutes: 10 },
    { id: 'album', label: 'Full Proof Album', price: 35, minutes: 0 },
    { id: 'edits4', label: '4 More Edited Photos', price: 40, minutes: 0 },
];

const addon = (id: AddonId): SessionAddon => SESSION_ADDONS.find((a) => a.id === id)!;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Most extra outfits or backdrops a real session can have. Bigger answers are capped and flagged. */
export const MAX_EXTRA = 10;

export interface SessionDetails {
    people: number | null;
    pet: boolean;
    extraOutfits: number;
    extraBackdrops: number;
    album: boolean;
    moreEdits: boolean;
}

export interface SessionTypeRules {
    /** Group size included in the price, or null when not set yet (no extra-people line). */
    includedPeople: number | null;
    petsAllowed: boolean;
    /** Who the included people are, shown on the site and in the detail-form email, e.g. "baby + 2 parents". */
    peopleNote?: string;
}

/** "1 person" / "Up to 3 people (the birthday person + 2 guests)": same words on the site and in the email. */
export function includedPeopleText(rules: SessionTypeRules): string | null {
    const n = rules.includedPeople;
    if (n == null) return null;
    if (n === 1) return '1 person';
    return `Up to ${n} people` + (rules.peopleNote ? ` (${rules.peopleNote})` : '');
}

export interface PackageItem {
    name: string;
    description: string;
    amount: number;
}

const count = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Extras the client asked for -> invoice lines and the extra session minutes they need. */
export function priceSessionExtras(d: SessionDetails, rules: SessionTypeRules): { items: PackageItem[]; minutes: number } {
    const items: PackageItem[] = [];
    let minutes = 0;
    const add = (a: SessionAddon, n: number, description: string, plural = a.label) => {
        items.push({ name: n > 1 ? `${plural} (${n} × $${a.price})` : a.label, description, amount: round2(n * a.price) });
        minutes += a.minutes * n;
    };

    const outfits = count(d.extraOutfits);
    const backdrops = count(d.extraBackdrops);
    const pairs = Math.min(outfits, backdrops);
    if (pairs > 0) add(addon('pair'), pairs, 'Extra outfit and backdrop together');
    if (outfits > pairs) add(addon('outfit'), outfits - pairs, 'Extra outfit');
    if (backdrops > pairs) add(addon('backdrop'), backdrops - pairs, 'Extra backdrop');

    if (rules.includedPeople != null && d.people != null) {
        const extra = count(d.people - rules.includedPeople);
        if (extra > 0) add(addon('person'), extra, `${d.people} people, ${rules.includedPeople} included`, 'Additional people');
    }
    if (d.pet && rules.petsAllowed) add(addon('pet'), 1, 'Pet in the photos');
    if (d.album) add(addon('album'), 1, 'Full proof album');
    if (d.moreEdits) add(addon('edits4'), 1, '4 more edited photos');

    return { items, minutes };
}

/**
 * Form answer (number or free text such as "2 outfits", "none", "3 or 4") -> count.
 * First integer wins; empty, negative or no number -> 0 (never NaN). Above MAX_EXTRA -> capped, with the
 * original text in `flagged` so the invoice can be held for review.
 */
export function parseCount(v: unknown): { n: number; flagged?: string } {
    let n = 0;
    if (typeof v === 'number') n = Number.isFinite(v) ? Math.trunc(v) : 0;
    else if (v != null) {
        const m = String(v).match(/-?\d+/);
        n = m ? parseInt(m[0], 10) : 0;
    }
    if (n < 0) n = 0;
    if (n > MAX_EXTRA) return { n: MAX_EXTRA, flagged: String(v) };
    return { n };
}

/** Keys of the photo-session detail form. The pet and people answers reuse the shared fields in lib/session-invoice.ts. */
export type DetailFieldKey =
    | 'extraOutfits' | 'extraBackdrops' | 'sessionAddons' | 'vision'
    | 'images' | 'subjects' | 'outfitStyles' | 'notes';

/** GHL contact custom-field id -> detail-form key (created by docs/plans/ghl-scripts/session_detail_fields.py). */
export const DETAIL_FIELDS: Record<string, DetailFieldKey> = {
    '3OjZxA44sRT3PMqI1KrO': 'extraOutfits',
    'eVo2rBZ0z5cne5VJuWyY': 'extraBackdrops',
    'nhXmFxyezkcNbVCz06uJ': 'sessionAddons',
    'pVYHfrFARNTk3F8eNYmC': 'vision',
    '8lrbBfKwp6sbwEnh7AGy': 'images',
    'fA2VvLSgWA2iy5n5c9fY': 'subjects',
    'EWKXEm3Qb3xPLaZDG2Fp': 'outfitStyles',
    'eflwpgGAmMEBZpnOAYQ3': 'notes',
};
