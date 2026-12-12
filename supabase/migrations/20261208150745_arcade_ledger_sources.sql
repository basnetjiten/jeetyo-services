-- Arcade games (Scratch Card, Mega Slots, Three Cups, Tic-Tac-Toe online) pay with earned coins.
-- New enum values live in their own migration: Postgres cannot use a value added by
-- ALTER TYPE ... ADD VALUE in the same transaction (20261208150800_arcade_games uses them).
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'scratch';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'slots';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'cups';
ALTER TYPE public.ledger_source ADD VALUE IF NOT EXISTS 'tic_tac_toe';
