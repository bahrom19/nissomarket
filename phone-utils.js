"use strict";

/*
 * Kazakhstan phone rules (Phase 23.1.1A).
 *
 * Country allocation: ITU Operational Bulletin No. 1341 (1 June 2026).
 * National service allocation: ITU Kazakhstan national numbering plan dated
 * 1 June 2022. The 2026 agreement assigns country ranges, not new mobile/fixed
 * service ranges; +7 0XX and +7 6XX are KZ country ranges without active
 * subscriber services in the published plan.
 */

class InvalidKzPhoneError extends Error {
  constructor(message = "Некорректный номер телефона Казахстана") {
    super(message);
    this.name = "InvalidKzPhoneError";
    this.code = "INVALID_KZ_PHONE";
    this.status = 400;
  }
}

const MOBILE_CODES = new Set([
  "700", "701", "702", "705", "706", "707", "708", "747",
  "771", "775", "776", "777", "778"
]);

const FIXED_CODES = new Set([
  "710", "711", "712", "713", "714", "715", "716", "717", "718",
  "721", "722", "723", "724", "725", "726", "727", "728", "729"
]);

const OTHER_SERVICE_CODES = new Set(["750", "751", "753", "760", "763", "790"]);

function countryRange(prefix) {
  const n = Number(prefix);
  if ((n >= 0 && n <= 99) || (n >= 600 && n <= 699) || (n >= 700 && n <= 799)) return "KZ";
  if ((n >= 100 && n <= 199) || (n >= 800 && n <= 809) || (n >= 881 && n <= 899)) return "SHARED";
  if (
    (n >= 200 && n <= 599) ||
    (n >= 810 && n <= 818) ||
    (n >= 820 && n <= 821) ||
    n === 831 ||
    (n >= 833 && n <= 836) ||
    (n >= 840 && n <= 848) ||
    (n >= 850 && n <= 851) ||
    (n >= 855 && n <= 857) ||
    (n >= 860 && n <= 863) ||
    (n >= 865 && n <= 867) ||
    n === 869 ||
    (n >= 871 && n <= 873) ||
    (n >= 877 && n <= 880) ||
    (n >= 900 && n <= 999)
  ) return "RU";
  return "RESERVE";
}

function classifyNationalService(national, range) {
  if (!national) return null;
  if (range !== "KZ") {
    if (range === "SHARED") return "shared";
    if (range === "RU") return "foreign";
    if (range === "RESERVE") return "reserve";
    return "unassigned";
  }
  if (national[0] === "0" || national[0] === "6") return "unassigned";
  if (national[0] !== "7") return "unassigned";
  const prefix = national.slice(0, 3);
  if (MOBILE_CODES.has(prefix)) return "mobile";
  if (FIXED_CODES.has(prefix)) return "fixed";
  if (OTHER_SERVICE_CODES.has(prefix)) return "other";
  return "unassigned";
}

function parseKzPhone(value) {
  if (typeof value !== "string") throw new InvalidKzPhoneError();
  let input = value.trim();
  if (!input) throw new InvalidKzPhoneError();

  let hasPlus = false;
  if (input.startsWith("+")) {
    hasPlus = true;
    input = input.slice(1);
  }
  if (input.includes("+")) throw new InvalidKzPhoneError();

  let depth = 0;
  for (const ch of input) {
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) throw new InvalidKzPhoneError();
    }
  }
  if (depth !== 0) throw new InvalidKzPhoneError();

  const digits = input.replace(/[\s()\-\u2010-\u2015]/gu, "");
  if (!/^[0-9]+$/.test(digits)) throw new InvalidKzPhoneError();

  let national;
  if (hasPlus) {
    if (digits.length !== 11 || digits[0] !== "7") throw new InvalidKzPhoneError();
    national = digits.slice(1);
  } else if (digits.length === 10) {
    national = digits;
  } else if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8")) {
    national = digits.slice(1);
  } else {
    throw new InvalidKzPhoneError();
  }

  if (national.length !== 10) throw new InvalidKzPhoneError();
  const prefix = national.slice(0, 3);
  const range = countryRange(prefix);
  return {
    e164: "+7" + national,
    national,
    prefix,
    range,
    service: classifyNationalService(national, range)
  };
}

function normalizeKzPhone(value, { mobileOnly = false } = {}) {
  const parsed = parseKzPhone(value);
  if (parsed.range !== "KZ") {
    throw new InvalidKzPhoneError("Номер не относится к выделенному диапазону Казахстана");
  }
  if (parsed.service !== "mobile" && parsed.service !== "fixed") {
    throw new InvalidKzPhoneError("Номер не является активным абонентским номером Казахстана");
  }
  if (mobileOnly && parsed.service !== "mobile") {
    throw new InvalidKzPhoneError("Для аккаунта требуется мобильный номер Казахстана");
  }
  return parsed.e164;
}

function customerPhoneNormalization(value) {
  try {
    const parsed = parseKzPhone(value);
    if (parsed.service === "mobile") {
      return { state: "supported", normalized: parsed.e164 };
    }
    return { state: "unsupported", normalized: null };
  } catch {
    return { state: "invalid", normalized: null };
  }
}

function normalizeKzMobilePhone(value) {
  return normalizeKzPhone(value, { mobileOnly: true });
}

/*
 * Pure matching policy for the future account layer. It never merges records.
 * The caller must pass customer records containing id and phone.
 */
function classifyKzPhoneMatch(customers, input, { mobileOnly = false } = {}) {
  let canonical;
  try {
    canonical = normalizeKzPhone(input, { mobileOnly });
  } catch {
    return { status: "invalid", canonical: null, customerId: null, matchCount: 0 };
  }

  const matches = (Array.isArray(customers) ? customers : []).filter((customer) => {
    try {
      return normalizeKzPhone(customer && customer.phone, { mobileOnly }) === canonical;
    } catch {
      return false;
    }
  });

  if (matches.length === 0) {
    return { status: "none", canonical, customerId: null, matchCount: 0 };
  }
  if (matches.length === 1) {
    return { status: "unique", canonical, customerId: matches[0].id, matchCount: 1 };
  }
  return { status: "ambiguous", canonical, customerId: null, matchCount: matches.length };
}

/*
 * Checkout compatibility only.
 *
 * This is the exact legacy behavior used by guest checkout before buyer accounts:
 * strip to digits and accept 10–15 digits. It is intentionally kept separate
 * from the approved KZ mobile/fixed rules. Do not use it for buyer-auth.
 * Remove it only after a separate legacy customer-matching decision is approved.
 */
function normalizeLegacyCheckoutPhone(value) {
  const cleaned = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 30);
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) {
    throw Object.assign(new Error("Некорректный телефон"), { status: 400 });
  }
  return digits;
}

module.exports = {
  InvalidKzPhoneError,
  MOBILE_CODES,
  FIXED_CODES,
  OTHER_SERVICE_CODES,
  countryRange,
  parseKzPhone,
  normalizeKzPhone,
  normalizeKzMobilePhone,
  customerPhoneNormalization,
  classifyKzPhoneMatch,
  normalizeLegacyCheckoutPhone
};
