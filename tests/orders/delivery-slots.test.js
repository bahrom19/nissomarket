"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  generateDeliverySlots,
  nextAvailableDeliveryDate,
  validateDeliverySlot
} = require("../../delivery-slots");

const labels = ["09:00–11:00", "11:00–13:00", "13:00–15:00", "15:00–17:00", "17:00–19:00", "19:00–21:00"];

test("delivery slots cover the approved daily 09:00-21:00 schedule", () => {
  const data = generateDeliverySlots("2099-01-01", { now: new Date("2026-12-18T03:00:00Z") });
  assert.deepEqual(data.slots.map((slot) => slot.label), labels);
  assert.equal(data.slots[0].start, "2099-01-01T04:00:00.000Z");
  assert.equal(data.slots.at(-1).end, "2099-01-01T16:00:00.000Z");
});

test("delivery enforces the one-hour preparation minimum", () => {
  const at0830 = generateDeliverySlots("2026-12-18", { now: new Date("2026-12-18T03:30:00Z") });
  assert.equal(at0830.slots[0].label, "11:00–13:00");
  assert.equal(at0830.slots.some((slot) => slot.label === "09:00–11:00"), false);
  const at0800 = generateDeliverySlots("2026-12-18", { now: new Date("2026-12-18T03:00:00Z") });
  assert.equal(at0800.slots[0].label, "09:00–11:00");
});

test("past dates and slots after the working day are not offered", () => {
  const past = generateDeliverySlots("2026-12-17", { now: new Date("2026-12-18T03:00:00Z") });
  assert.equal(past.slots.length, 0);
  const late = generateDeliverySlots("2026-12-18", { now: new Date("2026-12-18T16:00:00Z") });
  assert.equal(late.slots.length, 0);
  const afterCutoff = nextAvailableDeliveryDate({ now: new Date("2026-12-18T16:00:00Z") });
  assert.equal(afterCutoff.date, "2026-12-19");
  assert.equal(afterCutoff.slots.length, 6);
});

test("slot validation rejects wrong windows and accepts the approved snapshot", () => {
  const now = new Date("2026-12-18T03:00:00Z");
  assert.equal(validateDeliverySlot("2026-12-18", "2026-12-18T04:00:00.000Z", "2026-12-18T06:00:00.000Z", { now }).label, "09:00–11:00");
  assert.equal(validateDeliverySlot("2026-12-18", "2026-12-18T04:00:00.000Z", "2026-12-18T07:00:00.000Z", { now }), null);
});

test("delivery slot is available exactly one hour before start and not one millisecond later", () => {
  const slotStart = "2026-12-18T04:00:00.000Z";
  const now = (iso) => new Date(iso);
  const atOneHour = generateDeliverySlots("2026-12-18", { now: now("2026-12-18T03:00:00.000Z") });
  const lessThanOneHour = generateDeliverySlots("2026-12-18", { now: now("2026-12-18T03:00:00.001Z") });
  const moreThanOneHour = generateDeliverySlots("2026-12-18", { now: now("2026-12-18T02:59:59.999Z") });
  assert.equal(atOneHour.slots[0].start, slotStart);
  assert.equal(atOneHour.slots.some((slot) => slot.start === slotStart), true);
  assert.equal(lessThanOneHour.slots.some((slot) => slot.start === slotStart), false);
  assert.equal(moreThanOneHour.slots.some((slot) => slot.start === slotStart), true);
});

test("lead-time boundary is computed in Asia/Almaty regardless of the host timezone", () => {
  const { execFileSync } = require("node:child_process");
  const path = require("node:path");
  const modulePath = path.resolve(__dirname, "../../delivery-slots.js");
  const script = [
    `const { generateDeliverySlots } = require(${JSON.stringify(modulePath)});`,
    "const data = generateDeliverySlots('2026-12-18', { now: new Date('2026-12-18T03:00:00.000Z') });",
    "process.stdout.write(JSON.stringify({ labels: data.slots.map((slot) => slot.label), today: data.today }));"
  ].join("\n");
  for (const timeZone of ["UTC", "America/Los_Angeles", "Pacific/Kiritimati"]) {
    const output = execFileSync(process.execPath, ["-e", script], {
      env: { ...process.env, TZ: timeZone },
      encoding: "utf8"
    });
    const data = JSON.parse(output);
    assert.equal(data.today, "2026-12-18", timeZone);
    assert.equal(data.labels[0], "09:00–11:00", timeZone);
  }
});
