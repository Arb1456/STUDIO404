/**
 * GHL ids for the Rentals board and the hourly check (app/api/rentals/check).
 * Filled in from the output of `docs/plans/ghl-scripts/rentals.py setup --go`.
 * While any id below is empty the route runs read-only ("unconfigured"): it computes
 * what it WOULD do but writes nothing and sends no alerts.
 */
import type { Stage } from './rentals.ts';

export const RENTALS_PIPELINE_ID = '';

export const STAGE_IDS: Record<Stage, string> = {
    'New Inquiry': '',
    'In Conversation': '',
    'Viewing Scheduled': '',
    'Booked': '',
    'Ready': '',
    'Rental Day': '',
    'Review Requested': '',
    'Complete': '',
    'Flagged': '',
    'Charge Sent': '',
    'Cancelled / Lost': '',
};

/** Opportunity (card) custom fields. "Booking Start Time" and "Appointment ID" already exist (Photo Sessions board). */
export const CARD_FIELD_IDS = {
    bookedVia: '',
    contract: '',
    deposit: '',
    remainder: '',
    reviewAt: '',
    flag: '',
    flagNote: '',
    appointmentId: 'CMRgG17zVoOY304Irkk8',
    start: 'WaYGzi5f7BHHYhdP3nKD',
};

/** Contact field "Rental Contracts Sent" (appointment ids whose contract was sent). */
export const CONTRACT_LEDGER_FIELD_ID = 'I6mDNk2vhH8VXPKDSqL6';

/** Location custom values written by every run (JSON). */
export const HEARTBEAT_VALUE_ID = '';
export const ALERT_STATE_VALUE_ID = '';
export const HEARTBEAT_VALUE_NAME = 'site_check_heartbeat';
export const ALERT_STATE_VALUE_NAME = 'site_check_alerts';

export function isConfigured(): boolean {
    return Boolean(
        RENTALS_PIPELINE_ID && HEARTBEAT_VALUE_ID && ALERT_STATE_VALUE_ID
        && Object.values(STAGE_IDS).every(Boolean) && Object.values(CARD_FIELD_IDS).every(Boolean),
    );
}
