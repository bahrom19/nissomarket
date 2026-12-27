# Nissomarket 2.0 — Phase 19 Railway runtime image
FROM node:22.23.1-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends gosu \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY server.js schema-compatibility.js auth.js customer-auth.js customer-identity.js customer-otp-provider.js customer-admin-service.js buyer-access-service.js delivery-slots.js delivery-zone.js phone-utils.js argon-worker.js product-service.js commerce-service.js inventory-service.js stocktake-service.js order-expiry-scheduler.js storage-service.js db-resilience.js observability.js alerting.js offsite-storage.js ./
COPY index.html catalog.html product.html favorites.html admin.html admin-password.html admin-orders.html admin-categories.html admin-customers.html admin-deliveries.html admin-stocktakes.html admin-stocktake.html admin-inventory-analytics.html admin-settings.html orders.html profile.html install.html offline.html account.html addresses.html login.html register.html recovery.html order.html manifest.webmanifest sw.js ./
COPY css ./css
COPY js ./js
COPY assets ./assets
COPY data ./data
COPY migrations ./migrations
COPY scripts/bootstrap-superadmin.js scripts/import-staging-products.js scripts/import-clean-catalog.js scripts/catalog-import-lib.js scripts/check-schema.js scripts/offsite-replicate.js scripts/offsite-monitor.js scripts/offsite-download.js scripts/backup-crypto.js ./scripts/
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /data \
 && chown -R node:node /app /data

EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.js"]
