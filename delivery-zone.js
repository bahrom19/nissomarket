"use strict";

const DELIVERY_CITY = "Сатпаев";
const DELIVERY_CITY_ALIASES = new Set([
  "сатпаев",
  "сәтбаев",
  "satpayev",
  "satpaev"
]);

function normalizeDeliveryCity(value) {
  return String(value == null ? "" : value)
    .replace(/ё/g, "е")
    .toLowerCase()
    .replace(/^(?:г\.?|город|қала)\s+/u, "")
    .replace(/[.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDeliveryCity(value) {
  return DELIVERY_CITY_ALIASES.has(normalizeDeliveryCity(value));
}

function cityFromAddress(value) {
  const raw = normalizeDeliveryCity(value);
  for (const alias of DELIVERY_CITY_ALIASES) {
    if (raw.includes(alias)) return DELIVERY_CITY;
  }
  return null;
}

module.exports = { DELIVERY_CITY, normalizeDeliveryCity, isDeliveryCity, cityFromAddress };
