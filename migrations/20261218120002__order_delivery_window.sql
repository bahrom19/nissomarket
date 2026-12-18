-- Persist the customer-selected delivery date and time window, with legacy
-- orders remaining NULL and fully readable.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS delivery_date date,
  ADD COLUMN IF NOT EXISTS delivery_window_start timestamptz,
  ADD COLUMN IF NOT EXISTS delivery_window_end timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'orders_delivery_window_check'
       AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_delivery_window_check
      CHECK (
        (delivery_date IS NULL AND delivery_window_start IS NULL AND delivery_window_end IS NULL)
        OR (
          fulfillment_type = 'delivery'
          AND delivery_date IS NOT NULL
          AND delivery_window_start IS NOT NULL
          AND delivery_window_end IS NOT NULL
          AND delivery_window_end > delivery_window_start
        )
      );
  END IF;
END $$;

COMMENT ON COLUMN public.orders.delivery_date IS
  'Customer-selected delivery date in the store timezone; NULL for legacy orders and pickup.';
COMMENT ON COLUMN public.orders.delivery_window_start IS
  'Selected delivery window start (UTC), snapshot at checkout.';
COMMENT ON COLUMN public.orders.delivery_window_end IS
  'Selected delivery window end (UTC), snapshot at checkout.';
