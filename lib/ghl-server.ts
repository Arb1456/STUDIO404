/** Server-side GHL helpers shared by the API routes. */

const GHL = 'https://services.leadconnectorhq.com';
export const LOCATION_ID = 'cDtp2a3Mcml7dTHdhndk';
/** André's own contact (613 number): gets the review / failure texts. */
export const ALERT_CONTACT_ID = 'wJCLuu5zR30XT3Ncx25K';

export async function ghl<T = any>(path: string, init: RequestInit & { version?: string } = {}): Promise<T> {
    const res = await fetch(`${GHL}${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${process.env.GHL_PRIVATE_TOKEN}`,
            Version: init.version ?? '2021-07-28',
            Accept: 'application/json',
            'Content-Type': 'application/json',
        },
        cache: 'no-store',
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GHL ${init.method ?? 'GET'} ${path.split('?')[0]} -> ${res.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
}

export async function textAndre(message: string) {
    try {
        await ghl('/conversations/messages', {
            method: 'POST',
            version: '2021-04-15',
            body: JSON.stringify({ type: 'SMS', contactId: ALERT_CONTACT_ID, message }),
        });
    } catch (err) {
        console.error('rental-invoice: alert text failed', err);
    }
}

/** Same text, but throws when GHL refuses it (textAndre swallows errors on purpose for the invoice route). */
export async function textAndreOrThrow(message: string) {
    await ghl('/conversations/messages', {
        method: 'POST',
        version: '2021-04-15',
        body: JSON.stringify({ type: 'SMS', contactId: ALERT_CONTACT_ID, message }),
    });
}

/** Email to André's own contact (from the studio address, as GHL sends it). Throws on failure. */
export async function emailAndre(subject: string, html: string) {
    await ghl('/conversations/messages', {
        method: 'POST',
        version: '2021-04-15',
        body: JSON.stringify({ type: 'Email', contactId: ALERT_CONTACT_ID, subject, html }),
    });
}

/** Deposit actually paid online for this appointment (0 if booked by hand). */
export async function depositPaidFor(contactId: string, appointmentId: string): Promise<number> {
    const orders = await ghl<{ data?: any[] }>(
        `/payments/orders?altId=${LOCATION_ID}&altType=location&locationId=${LOCATION_ID}&contactId=${contactId}&limit=100`,
    );
    let order = (orders.data ?? []).find((o) => o?.source?.appointmentId === appointmentId);
    if (!order) {
        // The order list can leave out `source` (seen 2026-11-19); read each order in full.
        for (const o of orders.data ?? []) {
            if (o?.source?.appointmentId || !o?._id) continue;
            const full = await ghl<any>(`/payments/orders/${o._id}?altId=${LOCATION_ID}&altType=location&locationId=${LOCATION_ID}`);
            if (full?.source?.appointmentId === appointmentId) {
                order = full;
                break;
            }
        }
    }
    if (!order) return 0;
    const tx = await ghl<{ data?: any[] }>(
        `/payments/transactions?altId=${LOCATION_ID}&altType=location&contactId=${contactId}&limit=100`,
    );
    return (tx.data ?? [])
        .filter((t) => t.entityId === order._id && t.status === 'succeeded')
        .reduce((sum, t) => sum + Number(t.amount || 0), 0);
}
