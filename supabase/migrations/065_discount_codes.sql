-- 065: discount codes (coupon-style).
--
-- A buyer picks ordinary tickets, then enters a discount code at checkout.
-- The organiser funds the discount: each discounted ticket's price
-- (tickets.subtotal) is the discounted price, so Ventry's fee (buyer share
-- and host share alike) is worked out on what was actually charged, and
-- payouts, refunds and daily sales already read subtotal.
--
-- Separate from the 054 promo-code tiers (tier_access_codes), which still
-- unlock a hidden tier with its own price.
--
--   discount_codes            one code per row, unique per event.
--     kind/value              'percent' (1-95) or 'amount' (naira off each ticket).
--     tier_ids                NULL = every paid tier on the event.
--     max_uses                NULL = no limit. Counted in tickets.
--     used_count              discounted tickets issued (bumped at ticket creation).
--     expires_at              NULL = never.
--   tickets.discount_code_id  the code a ticket was bought with.
--   tickets.discount_amount   naira taken off that ticket's price.
--   ticket_tiers.discount_total  running sum of discounts given on the tier,
--                             so dashboards can show price*sold - discounts
--                             without reading every ticket.
--
-- Idempotent: safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS discount_codes (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        UUID        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  code            TEXT        NOT NULL CHECK (code ~ '^[A-Z0-9]{4,16}$'),
  kind            TEXT        NOT NULL CHECK (kind IN ('percent', 'amount')),
  value           NUMERIC     NOT NULL CHECK (value > 0),
  tier_ids        UUID[],
  max_uses        INTEGER     CHECK (max_uses IS NULL OR max_uses > 0),
  used_count      INTEGER     NOT NULL DEFAULT 0,
  expires_at      TIMESTAMPTZ,
  active          BOOLEAN     NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deactivated_at  TIMESTAMPTZ,
  CONSTRAINT discount_codes_event_code_key UNIQUE (event_id, code),
  CONSTRAINT discount_codes_percent_range CHECK (kind <> 'percent' OR value <= 95)
);
CREATE INDEX IF NOT EXISTS discount_codes_event_idx ON discount_codes (event_id);

-- Server-only: the service role bypasses RLS; nobody else may read codes.
ALTER TABLE discount_codes ENABLE ROW LEVEL SECURITY;

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS discount_code_id UUID REFERENCES discount_codes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discount_amount  NUMERIC;
CREATE INDEX IF NOT EXISTS tickets_discount_code_idx ON tickets (discount_code_id) WHERE discount_code_id IS NOT NULL;

ALTER TABLE ticket_tiers
  ADD COLUMN IF NOT EXISTS discount_total NUMERIC NOT NULL DEFAULT 0;

-- Records discounted tickets once they are issued: bumps the code's use count
-- and the tier's discount total in one statement each. Called after payment,
-- so it never refuses (a paid ticket is always honoured).
CREATE OR REPLACE FUNCTION record_discount_use(p_code_id UUID, p_tier_id UUID, p_tickets INTEGER, p_amount NUMERIC)
RETURNS void LANGUAGE sql AS $$
  UPDATE discount_codes SET used_count = used_count + p_tickets WHERE id = p_code_id;
  UPDATE ticket_tiers   SET discount_total = discount_total + p_amount WHERE id = p_tier_id;
$$;

COMMIT;
