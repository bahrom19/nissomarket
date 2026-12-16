-- The app must not write operational tables directly. Phase 3 checkout/outbox
-- services will use SECURITY DEFINER functions owned by nissomarket_owner.
REVOKE INSERT ON public.orders, public.order_items, public.payments,
                 public.stock_reservations, public.inventory_movements,
                 public.outbox_events
FROM nissomarket_app;
