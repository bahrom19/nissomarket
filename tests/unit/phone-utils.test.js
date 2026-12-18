"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  MOBILE_CODES,
  FIXED_CODES,
  OTHER_SERVICE_CODES,
  InvalidKzPhoneError,
  countryRange,
  parseKzPhone,
  normalizeKzPhone,
  normalizeKzMobilePhone,
  classifyKzPhoneMatch,
  normalizeLegacyCheckoutPhone
} = require("../../phone-utils");

function syntheticMobile(code, tail = "0123456") {
  return `+7 ${code} ${tail.slice(0, 3)} ${tail.slice(3)}`;
}

test("every official mobile code is accepted by parse and mobile normalizer", () => {
  assert.equal(MOBILE_CODES.size, 13);
  for (const code of MOBILE_CODES) {
    const parsed = parseKzPhone(syntheticMobile(code));
    assert.equal(parsed.range, "KZ", code);
    assert.equal(parsed.service, "mobile", code);
    assert.equal(parsed.e164, `+7${code}0123456`, code);
    assert.equal(normalizeKzPhone(syntheticMobile(code)), `+7${code}0123456`, code);
    assert.equal(normalizeKzMobilePhone(syntheticMobile(code)), `+7${code}0123456`, code);
  }
});

test("every official fixed code is accepted by general normalization and rejected for mobile-only", () => {
  assert.equal(FIXED_CODES.size, 18);
  for (const code of FIXED_CODES) {
    const parsed = parseKzPhone(syntheticMobile(code));
    assert.equal(parsed.service, "fixed", code);
    assert.equal(normalizeKzPhone(syntheticMobile(code)), `+7${code}0123456`, code);
    assert.throws(() => normalizeKzMobilePhone(syntheticMobile(code)), {
      name: "InvalidKzPhoneError",
      code: "INVALID_KZ_PHONE"
    });
  }
});

test("other-service codes are rejected as active subscriber numbers", () => {
  for (const code of OTHER_SERVICE_CODES) {
    assert.equal(parseKzPhone(syntheticMobile(code)).service, "other", code);
    assert.throws(() => normalizeKzPhone(syntheticMobile(code)), { code: "INVALID_KZ_PHONE" });
    assert.throws(() => normalizeKzMobilePhone(syntheticMobile(code)), { code: "INVALID_KZ_PHONE" });
  }
});

test("0XX and 6XX parse as KZ country ranges but are not active services", () => {
  for (const input of ["+7 600 000 0000", "+7 0 123 456 789", "8 600 000 0000", "8 0 123 456 789"]) {
    const parsed = parseKzPhone(input);
    assert.equal(parsed.range, "KZ", input);
    assert.equal(parsed.service, "unassigned", input);
    assert.throws(() => normalizeKzPhone(input), { code: "INVALID_KZ_PHONE" });
  }
});

test("shared KZ/Russian ranges are recognized but rejected", () => {
  for (const input of ["+7 100 000 0000", "+7 800 000 0000", "+7 881 000 0000"]) {
    const parsed = parseKzPhone(input);
    assert.equal(parsed.range, "SHARED", input);
    assert.equal(parsed.service, "shared", input);
    assert.throws(() => normalizeKzPhone(input), { code: "INVALID_KZ_PHONE" });
  }
});

test("Russian-only ranges are recognized but rejected", () => {
  for (const code of ["200", "300", "400", "500", "900", "495"]) {
    const parsed = parseKzPhone(syntheticMobile(code));
    assert.equal(parsed.range, "RU", code);
    assert.equal(parsed.service, "foreign", code);
    assert.throws(() => normalizeKzPhone(syntheticMobile(code)), { code: "INVALID_KZ_PHONE" });
  }
});

test("common-reserve ranges are rejected", () => {
  for (const code of ["819", "829", "832", "870", "874"]) {
    const parsed = parseKzPhone(syntheticMobile(code));
    assert.equal(parsed.range, "RESERVE", code);
    assert.equal(parsed.service, "reserve", code);
    assert.throws(() => normalizeKzPhone(syntheticMobile(code)), { code: "INVALID_KZ_PHONE" });
  }
});

test("unassigned 7XX codes are rejected", () => {
  for (const code of ["703", "704", "709", "719", "720", "730", "761", "762", "764", "780", "785"]) {
    const parsed = parseKzPhone(syntheticMobile(code));
    assert.equal(parsed.range, "KZ", code);
    assert.equal(parsed.service, "unassigned", code);
    assert.throws(() => normalizeKzPhone(syntheticMobile(code)), { code: "INVALID_KZ_PHONE" });
  }
});

test("all accepted input formats normalize to the same mobile number", () => {
  const formats = [
    "+7 701 123 45 67",
    "7 701 123 45 67",
    "8 701 123 45 67",
    "7011234567",
    "+7 (701) 123-45-67",
    "+7\u00a0701\u2011123\u201345\u201367"
  ];
  assert.deepEqual([...new Set(formats.map(normalizeKzMobilePhone))], ["+77011234567"]);
});

test("same number in different formats is ambiguous across multiple customers", () => {
  const result = classifyKzPhoneMatch([
    { id: "c1", phone: "87012345678" },
    { id: "c2", phone: "+7 (701) 234-56-78" }
  ], "7012345678", { mobileOnly: true });
  assert.equal(result.status, "ambiguous");
  assert.equal(result.customerId, null);
  assert.equal(result.matchCount, 2);
});

test("one matching customer returns unique; none returns none", () => {
  const unique = classifyKzPhoneMatch([{ id: "c1", phone: "87012345678" }], "+7 701 234-56-78", { mobileOnly: true });
  assert.equal(unique.status, "unique");
  assert.equal(unique.customerId, "c1");
  assert.equal(unique.matchCount, 1);
  assert.equal(classifyKzPhoneMatch([], "7012345678", { mobileOnly: true }).status, "none");
});

test("invalid input is rejected by both normalizers", () => {
  for (const input of ["", "   ", "123", "123456789", "+7700123456", "770012345678", "+770012345678",
    "+8 701 123 45 67", "+1 701 123 4567", "++77001234567", "7+7012345678"]) {
    assert.throws(() => normalizeKzPhone(input), { name: "InvalidKzPhoneError", code: "INVALID_KZ_PHONE" });
    assert.throws(() => normalizeKzMobilePhone(input), { name: "InvalidKzPhoneError" });
  }
});

test("invalid structure is rejected", () => {
  for (const input of ["7 (701 123-45-67", "7 )701( 123-45-67", "7.701.123.45.67", "7/701/123/45/67",
    "7 701 123 45 67 ext 1", "+7 701 123 45 67 дол."]) {
    assert.throws(() => normalizeKzPhone(input), { code: "INVALID_KZ_PHONE" });
  }
});

test("non-string input is rejected", () => {
  for (const input of [null, undefined, 77001234567, {}, []]) {
    assert.throws(() => normalizeKzPhone(input), { name: "InvalidKzPhoneError" });
  }
});

test("775 fixture is validated as +7 775, not as 77501234567", () => {
  assert.equal(normalizeKzMobilePhone("+7 775 012 3456"), "+77750123456");
  assert.equal(normalizeKzMobilePhone("77750123456"), "+77750123456");
  assert.throws(() => normalizeKzMobilePhone("77501234567"), { code: "INVALID_KZ_PHONE" });
});

test("parse exposes e164, range and service classification", () => {
  const parsed = parseKzPhone("8 (701) 123-45-67");
  assert.deepEqual(parsed, {
    e164: "+77011234567",
    national: "7011234567",
    prefix: "701",
    range: "KZ",
    service: "mobile"
  });
  assert.equal(countryRange("700"), "KZ");
  assert.equal(countryRange("800"), "SHARED");
  assert.equal(countryRange("900"), "RU");
  assert.equal(countryRange("819"), "RESERVE");
});

test("parse rejects malformed input", () => {
  for (const input of ["", " ", "+", "++77001234567", "770012345678", "+7700123456", null, 77001234567]) {
    assert.throws(() => parseKzPhone(input), { name: "InvalidKzPhoneError" });
  }
});

test("normalizers do not mutate input", () => {
  const input = " +7 (701) 123-45-67 ";
  assert.equal(normalizeKzPhone(input), "+77011234567");
  assert.equal(input, " +7 (701) 123-45-67 ");
});

test("legacy checkout normalization preserves the old 10–15 digit behavior", () => {
  assert.equal(normalizeLegacyCheckoutPhone("+7 775 012 3456"), "77750123456");
  assert.equal(normalizeLegacyCheckoutPhone("+7 999 123 45 67"), "79991234567");
  assert.equal(normalizeLegacyCheckoutPhone("123456789012"), "123456789012");
  assert.equal(normalizeLegacyCheckoutPhone("1234567890"), "1234567890");
  assert.equal(normalizeLegacyCheckoutPhone("123456789012345"), "123456789012345");
  assert.throws(() => normalizeLegacyCheckoutPhone("1234567890123456"), { status: 400 });
  assert.throws(() => normalizeLegacyCheckoutPhone("123"), {
    message: "Некорректный телефон",
    status: 400
  });
});

test("legacy behavior remains distinct from strict mobile rules", () => {
  assert.throws(() => normalizeKzMobilePhone("+7 999 123 45 67"), { code: "INVALID_KZ_PHONE" });
  assert.equal(normalizeLegacyCheckoutPhone("+7 999 123 45 67"), "79991234567");
});

test("InvalidKzPhoneError carries API-compatible status and code", () => {
  try {
    normalizeKzPhone("123");
    assert.fail("expected InvalidKzPhoneError");
  } catch (error) {
    assert.ok(error instanceof InvalidKzPhoneError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "INVALID_KZ_PHONE");
  }
});
