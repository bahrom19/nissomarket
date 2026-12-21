-- Phase 35.2: stocktake document foundation.
-- Incomplete stocktakes never mutate store_inventory. No completion is implemented here.

CREATE TABLE public.stocktakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'open',
  scope text NOT NULL,
  note text,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  completed_at timestamptz,
  cancelled_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  CONSTRAINT stocktakes_status CHECK (status IN ('open', 'completed', 'cancelled')),
  CONSTRAINT stocktakes_scope CHECK (scope IN ('all', 'selected')),
  CONSTRAINT stocktakes_note_length CHECK (note IS NULL OR char_length(note) <= 500),
  UNIQUE (id, store_id)
);

CREATE UNIQUE INDEX stocktakes_one_open_per_store
  ON public.stocktakes (store_id) WHERE status = 'open';
CREATE INDEX stocktakes_store_created_idx
  ON public.stocktakes (store_id, created_at DESC, id DESC);

CREATE TABLE public.stocktake_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stocktake_id uuid NOT NULL,
  store_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  baseline_on_hand numeric(14,3) NOT NULL,
  baseline_version integer NOT NULL,
  baseline_reserved numeric(14,3) NOT NULL,
  baseline_safety_stock numeric(14,3) NOT NULL,
  actual_on_hand numeric(14,3),
  counted_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  counted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stocktake_items_actual_nonnegative
    CHECK (actual_on_hand IS NULL OR actual_on_hand >= 0),
  CONSTRAINT stocktake_items_baseline_nonnegative
    CHECK (baseline_on_hand >= 0 AND baseline_reserved >= 0 AND baseline_safety_stock >= 0),
  CONSTRAINT stocktake_items_baseline_version_nonnegative
    CHECK (baseline_version >= 0),
  CONSTRAINT stocktake_items_reserved_within_on_hand
    CHECK (baseline_reserved <= baseline_on_hand),
  CONSTRAINT stocktake_items_stocktake_same_store
    FOREIGN KEY (stocktake_id, store_id) REFERENCES public.stocktakes(id, store_id) ON DELETE CASCADE,
  CONSTRAINT stocktake_items_variant_same_store
    FOREIGN KEY (variant_id, store_id) REFERENCES public.product_variants(id, store_id) ON DELETE RESTRICT,
  CONSTRAINT stocktake_items_stocktake_variant_unique UNIQUE (stocktake_id, variant_id)
);

CREATE INDEX stocktake_items_stocktake_idx ON public.stocktake_items (stocktake_id);
CREATE INDEX stocktake_items_store_variant_idx ON public.stocktake_items (store_id, variant_id);

ALTER TABLE public.stocktakes OWNER TO nissomarket_owner;
ALTER TABLE public.stocktake_items OWNER TO nissomarket_owner;

REVOKE ALL ON TABLE public.stocktakes, public.stocktake_items FROM PUBLIC;
GRANT SELECT ON TABLE public.stocktakes, public.stocktake_items TO nissomarket_catalog;

CREATE OR REPLACE FUNCTION public.app_create_stocktake(
  p_store_id uuid,
  p_actor_user_id uuid,
  p_scope text,
  p_product_ids text[] DEFAULT '{}'::text[],
  p_note text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_scope text := btrim(coalesce(p_scope, ''));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_product_ids text[];
  v_stocktake_id uuid;
  v_item_count integer;
  v_skipped jsonb;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF v_scope NOT IN ('all', 'selected') THEN
    RAISE EXCEPTION 'INVALID_SCOPE' USING ERRCODE = 'P0001';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'INVALID_NOTE' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  IF v_scope = 'selected' THEN
    SELECT coalesce(array_agg(DISTINCT btrim(x) ORDER BY btrim(x)), '{}'::text[])
      INTO v_product_ids
      FROM unnest(coalesce(p_product_ids, '{}'::text[])) x
     WHERE btrim(coalesce(x, '')) <> '';

    IF coalesce(array_length(v_product_ids, 1), 0) = 0 THEN
      RAISE EXCEPTION 'STOCKTAKE_EMPTY' USING ERRCODE = 'P0001';
    END IF;

    -- A foreign or missing product is an invalid selection, not an inventory skip.
    IF EXISTS (
      SELECT 1
        FROM unnest(v_product_ids) req
       WHERE NOT EXISTS (
         SELECT 1
           FROM public.products p
          WHERE p.store_id = p_store_id
            AND coalesce(p.legacy_id, p.id::text) = req
       )
    ) THEN
      RAISE EXCEPTION 'STOCKTAKE_PRODUCT_NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_product_ids := '{}'::text[];
  END IF;

  INSERT INTO public.stocktakes(store_id, status, scope, note, created_by)
  VALUES (p_store_id, 'open', v_scope, v_note, p_actor_user_id)
  ON CONFLICT (store_id) WHERE status = 'open' DO NOTHING
  RETURNING id INTO v_stocktake_id;

  IF v_stocktake_id IS NULL THEN
    RAISE EXCEPTION 'STOCKTAKE_ALREADY_OPEN' USING ERRCODE = 'P0001';
  END IF;

  -- One INSERT ... SELECT fixes the whole baseline snapshot in one statement.
  -- Draft, archived and active products are intentionally not filtered by status.
  INSERT INTO public.stocktake_items(
    stocktake_id, store_id, variant_id,
    baseline_on_hand, baseline_version, baseline_reserved, baseline_safety_stock
  )
  SELECT v_stocktake_id, i.store_id, i.variant_id,
         i.on_hand, i.version, i.reserved, i.safety_stock
    FROM public.store_inventory i
    JOIN public.product_variants v
      ON v.id = i.variant_id AND v.store_id = i.store_id AND v.is_default
    JOIN public.products p
      ON p.id = v.product_id AND p.store_id = i.store_id
   WHERE i.store_id = p_store_id
     AND (
       v_scope = 'all'
       OR coalesce(p.legacy_id, p.id::text) = ANY(v_product_ids)
     );

  GET DIAGNOSTICS v_item_count = ROW_COUNT;
  IF v_item_count = 0 THEN
    RAISE EXCEPTION 'STOCKTAKE_EMPTY' USING ERRCODE = 'P0001';
  END IF;

  IF v_scope = 'selected' THEN
    SELECT coalesce(jsonb_agg(
             jsonb_build_object('productId', req, 'reason', 'INVENTORY_NOT_CONFIGURED')
             ORDER BY req
           ), '[]'::jsonb)
      INTO v_skipped
      FROM unnest(v_product_ids) req
     WHERE NOT EXISTS (
       SELECT 1
         FROM public.products p
         JOIN public.product_variants v
           ON v.product_id = p.id AND v.store_id = p.store_id AND v.is_default
         JOIN public.store_inventory i
           ON i.variant_id = v.id AND i.store_id = p.store_id
        WHERE p.store_id = p_store_id
          AND coalesce(p.legacy_id, p.id::text) = req
     );
  ELSE
    SELECT coalesce(jsonb_agg(
             jsonb_build_object('productId', missing.product_id, 'reason', 'INVENTORY_NOT_CONFIGURED')
             ORDER BY missing.product_id
           ), '[]'::jsonb)
      INTO v_skipped
      FROM (
        SELECT coalesce(p.legacy_id, p.id::text) AS product_id
          FROM public.products p
         WHERE p.store_id = p_store_id
           AND NOT EXISTS (
             SELECT 1
               FROM public.product_variants v
               JOIN public.store_inventory i
                 ON i.variant_id = v.id AND i.store_id = p.store_id
              WHERE v.product_id = p.id
                AND v.store_id = p.store_id
                AND v.is_default
           )
      ) missing;
  END IF;

  RETURN jsonb_build_object(
    'stocktakeId', v_stocktake_id,
    'scope', v_scope,
    'itemsCount', v_item_count,
    'skipped', v_skipped
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.app_set_stocktake_item_actual(
  p_store_id uuid,
  p_stocktake_id uuid,
  p_item_id uuid,
  p_actual_on_hand numeric,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actual numeric := p_actual_on_hand;
  v_stocktake public.stocktakes%ROWTYPE;
  v_item public.stocktake_items%ROWTYPE;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_stocktake_id IS NULL OR p_item_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual IS NULL OR v_actual < 0 THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual <> round(v_actual, 3) THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
  END IF;
  IF v_actual > 99999999999.999 THEN
    RAISE EXCEPTION 'INVALID_ACTUAL_ON_HAND' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_stocktake
    FROM public.stocktakes
   WHERE id = p_stocktake_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_stocktake.status <> 'open' THEN
    RAISE EXCEPTION 'STOCKTAKE_CLOSED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_item
    FROM public.stocktake_items
   WHERE id = p_item_id
     AND stocktake_id = p_stocktake_id
     AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_ITEM_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.stocktake_items
     SET actual_on_hand = v_actual,
         counted_by = p_actor_user_id,
         counted_at = now(),
         updated_at = now()
   WHERE id = p_item_id
     AND stocktake_id = p_stocktake_id
     AND store_id = p_store_id
   RETURNING * INTO v_item;

  RETURN jsonb_build_object(
    'stocktakeId', v_item.stocktake_id,
    'itemId', v_item.id,
    'variantId', v_item.variant_id,
    'actualOnHand', v_item.actual_on_hand,
    'countedBy', v_item.counted_by,
    'countedAt', v_item.counted_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.app_cancel_stocktake(
  p_store_id uuid,
  p_stocktake_id uuid,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_stocktake public.stocktakes%ROWTYPE;
BEGIN
  PERFORM public.app_inventory_assert_caller();

  IF p_store_id IS NULL OR p_stocktake_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = 'P0001';
  END IF;
  IF NOT public.app_has_permission(p_actor_user_id, p_store_id, 'inventory.adjust') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_stocktake
    FROM public.stocktakes
   WHERE id = p_stocktake_id AND store_id = p_store_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCKTAKE_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_stocktake.status <> 'open' THEN
    RAISE EXCEPTION 'STOCKTAKE_CLOSED' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.stocktakes
     SET status = 'cancelled',
         cancelled_by = p_actor_user_id,
         cancelled_at = now()
   WHERE id = p_stocktake_id AND store_id = p_store_id
   RETURNING * INTO v_stocktake;

  RETURN jsonb_build_object(
    'stocktakeId', v_stocktake.id,
    'status', v_stocktake.status,
    'cancelledBy', v_stocktake.cancelled_by,
    'cancelledAt', v_stocktake.cancelled_at
  );
END;
$$;

ALTER FUNCTION public.app_create_stocktake(uuid,uuid,text,text[],text) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid) OWNER TO nissomarket_owner;
ALTER FUNCTION public.app_cancel_stocktake(uuid,uuid,uuid) OWNER TO nissomarket_owner;

REVOKE ALL ON FUNCTION public.app_create_stocktake(uuid,uuid,text,text[],text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_cancel_stocktake(uuid,uuid,uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_create_stocktake(uuid,uuid,text,text[],text) TO nissomarket_catalog;
GRANT EXECUTE ON FUNCTION public.app_set_stocktake_item_actual(uuid,uuid,uuid,numeric,uuid) TO nissomarket_catalog;
GRANT EXECUTE ON FUNCTION public.app_cancel_stocktake(uuid,uuid,uuid) TO nissomarket_catalog;
