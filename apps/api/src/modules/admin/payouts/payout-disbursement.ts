import { WithdrawalMethod } from '@app/data-access';

/**
 * Automated disbursement boundary — STUBBED.
 *
 * eSewa / Khalti merchant disbursement (and bank) APIs require a business agreement and
 * credentials that Jeetyo doesn't have yet. Until then payouts are MANUAL:
 *   1. POST /v1/admin/payout-batches {method}      → approved → processing, CSV download
 *   2. pay the CSV in the eSewa / Khalti / bank portal
 *   3. POST /v1/admin/payout-batches/:id/mark-paid  → processing → paid (settles locked coins)
 *      or per withdrawal: mark_failed (unlocks coins) for any line the portal rejects.
 *
 * To automate later: implement this interface per method and call it from
 * AdminPayoutsService.createBatch, then mark each withdrawal paid/failed from the vendor result.
 */
export interface PayoutDisbursementProvider {
  readonly method: WithdrawalMethod;
  disburse(item: {
    withdrawalId: string;
    accountId: string;
    accountName: string | null;
    /** Amount to pay in [currency] (NPR for eSewa/Khalti/bank, USD for PayPal, INR for UPI). */
    amount: number;
    currency: 'NPR' | 'USD' | 'INR';
  }): Promise<{ status: 'paid' | 'failed' | 'pending'; txReference?: string; error?: string }>;
}
