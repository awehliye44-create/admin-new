-- Rollback for 20270418140000_offer_redemption_consume_atomic.sql
-- Emergency only. Does NOT delete historical offer_redemptions rows.
-- After DROP, Edge must not call consume_offer_for_trip until a replacement is deployed.

BEGIN;

DROP FUNCTION IF EXISTS public.consume_offer_for_trip(
  uuid, uuid, uuid, uuid, uuid, integer, integer, integer, text
);

DROP INDEX IF EXISTS public.idx_offer_redemptions_offer_trip_unique;

DELETE FROM supabase_migrations.schema_migrations
WHERE version = '20270418140000';

COMMIT;
