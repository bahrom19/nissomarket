"use strict";

const DELIVERY_TIMEZONE = "Asia/Almaty";
const SLOT_START_HOURS = [9, 11, 13, 15, 17, 19];
const SLOT_DURATION_MINUTES = 120;
const MIN_LEAD_MINUTES = 60;

function pad(value) {
  return String(value).padStart(2, "0");
}

function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function dateInTimeZone(value, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const data = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${data.year}-${data.month}-${data.day}`;
}

function timeZoneOffsetMinutes(value, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(value);
  const name = parts.find((part) => part.type === "timeZoneName")?.value || "GMT+00:00";
  const match = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(name);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3] || 0);
  return match[1] === "-" ? -minutes : minutes;
}

function zonedDateTimeToUtc(dateString, hour, minute, timeZone) {
  const [year, month, day] = dateString.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = timeZoneOffsetMinutes(new Date(guess), timeZone);
  return new Date(guess - offset * 60000);
}

function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function generateDeliverySlots(dateString, options = {}) {
  const timeZone = options.timeZone || DELIVERY_TIMEZONE;
  const now = options.now instanceof Date ? options.now : new Date();
  const leadMinutes = Number.isFinite(options.leadMinutes) ? options.leadMinutes : MIN_LEAD_MINUTES;
  if (!isValidDateString(dateString)) {
    throw Object.assign(new Error("Некорректная дата доставки"), { status: 400, code: "INVALID_DELIVERY_DATE" });
  }
  const today = dateInTimeZone(now, timeZone);
  const slots = [];
  if (dateString >= today) {
    for (const startHour of SLOT_START_HOURS) {
      const start = zonedDateTimeToUtc(dateString, startHour, 0, timeZone);
      const end = zonedDateTimeToUtc(dateString, startHour + SLOT_DURATION_MINUTES / 60, 0, timeZone);
      if (start.getTime() - now.getTime() < leadMinutes * 60000) continue;
      slots.push({
        date: dateString,
        start: start.toISOString(),
        end: end.toISOString(),
        label: `${pad(startHour)}:00–${pad(startHour + SLOT_DURATION_MINUTES / 60)}:00`
      });
    }
  }
  return { timezone: timeZone, today, date: dateString, slots };
}

function nextAvailableDeliveryDate(options = {}) {
  const timeZone = options.timeZone || DELIVERY_TIMEZONE;
  const now = options.now instanceof Date ? options.now : new Date();
  const today = dateInTimeZone(now, timeZone);
  const current = generateDeliverySlots(today, { ...options, timeZone, now });
  if (current.slots.length) return current;
  const tomorrow = addDays(today, 1);
  return generateDeliverySlots(tomorrow, { ...options, timeZone, now });
}

function validateDeliverySlot(dateString, start, end, options = {}) {
  const startDate = new Date(start);
  const endDate = new Date(end);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return null;
  let generated;
  try {
    generated = generateDeliverySlots(dateString, options);
  } catch {
    return null;
  }
  return generated.slots.find((slot) =>
    slot.start === startDate.toISOString() && slot.end === endDate.toISOString()
  ) || null;
}

module.exports = {
  DELIVERY_TIMEZONE,
  SLOT_START_HOURS,
  SLOT_DURATION_MINUTES,
  MIN_LEAD_MINUTES,
  isValidDateString,
  dateInTimeZone,
  generateDeliverySlots,
  nextAvailableDeliveryDate,
  validateDeliverySlot
};
