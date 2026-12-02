/**
 * GHL ids for the Rentals board and the hourly check (app/api/rentals/check).
 * Filled in from the output of `docs/plans/ghl-scripts/rentals.py setup --go`.
 * While any id below is empty the route runs read-only ("unconfigured"): it computes
 * what it WOULD do but writes nothing and sends no alerts.
 */
import type { Stage } from './rentals.ts';

export const RENTALS_PIPELINE_ID = 'O1eVgpv00AuVoZiZVnyi';

export const STAGE_IDS: Record<Stage, string> = {
    'New Inquiry': '3f0f7203-9a77-4731-a35d-1a191d4fd638',
    'In Conversation': '2723d4cb-4152-462b-93df-50a47981c571',
    'Viewing Scheduled': '42861458-67e4-4052-a0e2-1dfe24962b7a',
    'Booked': 'f1ac8366-70d8-4a9c-8fe3-cb6e074364dd',
    'Ready': '23a10644-ccd9-4209-b116-1b825332f754',
    'Rental Day': '5964cc61-6bc1-462f-a0a3-dadf51bebb62',
    'Review Requested': '9feff7e2-3ba9-4a79-80b7-1cee656c09de',
    'Complete': 'cc98db99-131d-4151-9cda-6a5d921955a9',
    'Flagged': '4f29762f-42ec-4efa-9c5b-d22304982945',
    'Charge Sent': 'b8a2d119-a0c8-47a3-a0c5-ca416dc40720',
    'Cancelled / Lost': '18c42873-6884-4cb2-9fa5-590fd9f609b1',
};

/** Opportunity (card) custom fields. "Booking Start Time" and "Appointment ID" already exist (Photo Sessions board). */
export const CARD_FIELD_IDS = {
    bookedVia: 'ciqlx7y7yjfN4RqdxBDh',
    contract: 'pqsCXswGucqbaaBWJtIx',
    deposit: 'CqVXBDJd9qfMuhUVDwPy',
    remainder: 'R8jPxsYOm1tdoKPCCBz6',
    reviewAt: 'p5wp1W1zfe9jZ1ADdnOF',
    flag: 'XJcur4u7BS8uglX3bZQq',
    flagNote: 'ePqbpFWaP8NTvRoF0M2l',
    appointmentId: 'CMRgG17zVoOY304Irkk8',
    start: 'WaYGzi5f7BHHYhdP3nKD',
};

/** Contact field "Rental Contracts Sent" (appointment ids whose contract was sent). */
export const CONTRACT_LEDGER_FIELD_ID = 'I6mDNk2vhH8VXPKDSqL6';

/** Location custom values written by every run (JSON). */
export const HEARTBEAT_VALUE_ID = 'jZOFQB32YBDO9W76tx9i';
export const ALERT_STATE_VALUE_ID = 'ZnUNIHn74hwEMtPFoo32';
export const HEARTBEAT_VALUE_NAME = 'site_check_heartbeat';
export const ALERT_STATE_VALUE_NAME = 'site_check_alerts';

export function isConfigured(): boolean {
    return Boolean(
        RENTALS_PIPELINE_ID && HEARTBEAT_VALUE_ID && ALERT_STATE_VALUE_ID
        && Object.values(STAGE_IDS).every(Boolean) && Object.values(CARD_FIELD_IDS).every(Boolean),
    );
}
