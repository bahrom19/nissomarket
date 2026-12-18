"use strict";

/*
 * Read-only customer administration.
 *
 * Customers and customer accounts are read through the existing auth database
 * role; order aggregates are read through the existing catalog role. The two
 * result sets are joined in application code after grouping orders by
 * customer_id, so no database join can multiply customer rows.
 */
function createCustomerAdminService({ auth, commerceService }) {
  const authQuery = (text, params) => auth.query(text, params);
  const orderQuery = (text, params) => commerceService.getPool().query(text, params);

  function buildSearch(query) {
    const value = String(query == null ? "" : query).trim().slice(0, 100);
    if (!value) return { where: "", params: [] };
    const params = [value.toLowerCase()];
    const conditions = [
      "position($1 in lower(coalesce(c.full_name,''))) > 0",
      "position($1 in lower(coalesce(a.display_name,''))) > 0"
    ];
    const digits = value.replace(/\D/g, "");
    const phoneLike = /^[0-9+()\s-]+$/.test(value);
    if (phoneLike && digits.length > 0) {
      const terms = new Set([digits]);
      if (digits.length === 11 && digits[0] === "8") terms.add("7" + digits.slice(1));
      if (digits.length === 11 && digits[0] === "7") terms.add("8" + digits.slice(1));
      for (const term of terms) {
        params.push(term);
        const index = params.length;
        conditions.push(`coalesce(c.phone_normalized,'') like '%' || $${index} || '%'`);
        conditions.push(`regexp_replace(coalesce(c.phone,''), '[^0-9]', '', 'g') like '%' || $${index} || '%'`);
      }
    }
    return { where: "WHERE (" + conditions.join(" OR ") + ")", params };
  }

  const customerColumns = `
    c.id,c.full_name,c.phone,c.phone_normalized,c.email,c.created_at,
    a.customer_id AS account_id,a.display_name,a.status AS account_status,a.created_at AS account_created_at
  `;

  function mapCustomer(row) {
    return {
      id: row.id,
      type: row.account_id ? "registered" : "guest",
      accountStatus: row.account_status || null,
      name: row.display_name || row.full_name || "",
      fullName: row.full_name || "",
      phone: row.phone_normalized || row.phone || "",
      email: row.email || null,
      createdAt: row.created_at,
      registeredAt: row.account_created_at || null
    };
  }

  function emptyMetrics() {
    return {
      ordersCount: 0,
      completedOrdersCount: 0,
      totalSpentMinor: 0,
      lastOrderAt: null
    };
  }

  async function orderMetricsByCustomer(storeId, customerIds) {
    const result = new Map();
    if (!customerIds.length) return result;
    const rows = await orderQuery(
      `WITH order_stats AS (
         SELECT customer_id,
                COUNT(*)::int AS orders_count,
                COUNT(*) FILTER (WHERE status='completed')::int AS completed_orders_count,
                COALESCE(SUM(total_minor) FILTER (WHERE status='completed'),0) AS total_spent_minor,
                MAX(placed_at) AS last_order_at
           FROM public.orders
          WHERE store_id=$1
            AND customer_id=ANY($2::uuid[])
          GROUP BY customer_id
       )
       SELECT customer_id,orders_count,completed_orders_count,total_spent_minor,last_order_at
         FROM order_stats`,
      [storeId, customerIds]
    );
    for (const row of rows.rows) {
      result.set(row.customer_id, {
        ordersCount: Number(row.orders_count) || 0,
        completedOrdersCount: Number(row.completed_orders_count) || 0,
        totalSpentMinor: Number(row.total_spent_minor) || 0,
        lastOrderAt: row.last_order_at || null
      });
    }
    return result;
  }

  async function listCustomers({ query = "", limit = 50, offset = 0, storeId } = {}) {
    const search = buildSearch(query);
    const count = await authQuery(
      `SELECT count(*)::int AS total
         FROM public.customers c
         LEFT JOIN public.customer_accounts a ON a.customer_id=c.id
         ${search.where}`,
      search.params
    );
    const total = Number(count.rows[0] && count.rows[0].total ? count.rows[0].total : 0);
    const params = [...search.params, limit, offset];
    const rows = await authQuery(
      `SELECT ${customerColumns}
         FROM public.customers c
         LEFT JOIN public.customer_accounts a ON a.customer_id=c.id
         ${search.where}
        ORDER BY c.created_at DESC,c.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const customers = rows.rows.map(mapCustomer);
    const metrics = await orderMetricsByCustomer(storeId, customers.map((customer) => customer.id));
    return {
      customers: customers.map((customer) => ({ ...customer, ...(metrics.get(customer.id) || emptyMetrics()) })),
      total,
      limit,
      offset,
      hasMore: offset + customers.length < total
    };
  }

  async function getCustomer({ customerId, storeId, ordersLimit = 20, ordersOffset = 0 } = {}) {
    const found = await authQuery(
      `SELECT ${customerColumns}
         FROM public.customers c
         LEFT JOIN public.customer_accounts a ON a.customer_id=c.id
        WHERE c.id=$1`,
      [customerId]
    );
    if (!found.rows[0]) throw Object.assign(new Error("Покупатель не найден"), { status: 404 });
    const customer = mapCustomer(found.rows[0]);
    const metrics = (await orderMetricsByCustomer(storeId, [customerId])).get(customerId) || emptyMetrics();
    const history = await orderQuery(
      `SELECT id,order_number,status,payment_status,fulfillment_type,total_minor,currency,item_count,placed_at
         FROM public.orders
        WHERE store_id=$1 AND customer_id=$2
        ORDER BY placed_at DESC,id DESC
        LIMIT $3 OFFSET $4`,
      [storeId, customerId, ordersLimit, ordersOffset]
    );
    const orders = history.rows.map((row) => ({
      id: row.id,
      number: row.order_number,
      status: row.status,
      paymentStatus: row.payment_status,
      fulfillmentType: row.fulfillment_type,
      totalMinor: Number(row.total_minor),
      currency: row.currency,
      itemCount: Number(row.item_count),
      placedAt: row.placed_at
    }));
    return {
      customer: { ...customer, ...metrics },
      orders,
      orderPagination: {
        limit: ordersLimit,
        offset: ordersOffset,
        total: metrics.ordersCount,
        hasMore: ordersOffset + orders.length < metrics.ordersCount
      }
    };
  }

  return { listCustomers, getCustomer };
}

module.exports = { createCustomerAdminService };
