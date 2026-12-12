-- Multi-currency payouts, part 1: new payout methods.
-- Enum values must be committed before any statement uses them, so they live in their own migration.
--   paypal → USD (PayPal email)
--   upi    → INR (UPI ID)
ALTER TYPE public.withdrawal_method ADD VALUE IF NOT EXISTS 'paypal';
ALTER TYPE public.withdrawal_method ADD VALUE IF NOT EXISTS 'upi';
