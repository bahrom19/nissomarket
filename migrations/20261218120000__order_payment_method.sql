-- Persist the checkout-selected payment method separately from payment status.
-- Existing orders keep NULL and are presented as "Не указан" in admin details.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_method text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'orders_payment_method_check'
       AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_payment_method_check
      CHECK (payment_method IS NULL OR payment_method IN ('cash','remote','qr'));
  END IF;
END $$;

COMMENT ON COLUMN public.orders.payment_method IS
  'Checkout-selected payment method: cash, remote, or qr. NULL for legacy orders.';
