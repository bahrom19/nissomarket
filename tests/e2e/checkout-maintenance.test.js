"use strict";

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const { startApp } = require("../support/app-server");
const { openAdminClient } = require("../support/test-db");
const fx = require("../support/fixtures");

let app;
let admin;
let browser;
let owner;
let manager;
let originalSettings;

function chromePath() {
  const value = process.env.CHROME_PATH;
  if (!value) throw new Error("CHROME_PATH is required for test:e2e");
  return value;
}

async function loginAdmin(page, user) {
  await page.goto(`${app.base}/admin.html?lang=ru`, { waitUntil: "domcontentloaded" });
  await page.fill("#adminLogin", user.email);
  await page.fill("#adminPassword", user.password);
  await page.click("[data-login-submit]");
  await page.waitForSelector("[data-admin-view]:not([hidden])");
}

async function openSettings(page, lang = "ru") {
  await page.goto(`${app.base}/admin-settings.html?lang=${lang}`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-settings-app]:not([hidden])").waitFor({ state: "visible" });
  await page.locator("[data-checkout-settings]:not([hidden])").waitFor({ state: "visible" });
}

before(async () => {
  chromePath();
  admin = await openAdminClient();
  await fx.resetTestFixtures(admin);
  const stored = await admin.query("SELECT settings FROM public.stores WHERE id=$1", [fx.STORE_ID]);
  originalSettings = stored.rows[0].settings;
  await admin.query(
    `UPDATE public.stores
        SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{checkout_enabled}', 'true'::jsonb, true)
      WHERE id=$1`,
    [fx.STORE_ID]
  );
  app = await startApp({ buyerAccessMode: "guest" });
  owner = await fx.createUser(admin, { role: "owner", label: "checkout-e2e-owner" });
  manager = await fx.createUser(admin, { role: "manager", label: "checkout-e2e-manager" });
  browser = await chromium.launch({ headless: true, executablePath: chromePath() });
});

after(async () => {
  try {
    if (browser) await browser.close();
    if (app) await app.stop();
    if (admin) {
      await admin.query("UPDATE public.stores SET settings=$2 WHERE id=$1", [fx.STORE_ID, originalSettings]);
      await fx.resetTestFixtures(admin);
    }
  } finally {
    if (admin) await admin.end().catch(() => {});
  }
});

test("owner pauses/resumes checkout from the settings page and the toggle follows RU/KZ", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await loginAdmin(page, owner);
    await openSettings(page, "ru");
    assert.equal((await page.locator("[data-checkout-label]").innerText()).trim(), "Приём заказов включён");
    assert.equal((await page.locator("[data-checkout-current]").innerText()).trim(), "Приём заказов включён");
    assert.equal(await page.locator("[data-checkout-enabled]").isChecked(), true);

    await page.locator("[data-lang='kz']").click();
    await page.waitForFunction(() => document.querySelector("[data-checkout-label]").textContent.trim() === "Тапсырыс қабылдау қосулы");
    assert.equal((await page.locator("[data-checkout-current]").innerText()).trim(), "Тапсырыс қабылдау қосулы");

    await page.uncheck("[data-checkout-enabled]");
    page.once("dialog", (dialog) => dialog.accept());
    const [pausedResponse] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/settings/checkout" && r.request().method() === "PUT"),
      page.locator("[data-checkout-save]").click()
    ]);
    assert.equal(pausedResponse.status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-checkout-label]").textContent.trim() === "Тапсырыс қабылдау тоқтатылды");
    assert.equal((await page.locator("[data-checkout-current]").innerText()).trim(), "Тапсырыс қабылдау тоқтатылды");
    const stored = await admin.query("SELECT settings->'checkout_enabled' AS enabled FROM public.stores WHERE id=$1", [fx.STORE_ID]);
    assert.equal(stored.rows[0].enabled, false);

    await page.locator("[data-lang='ru']").click();
    await page.waitForFunction(() => document.querySelector("[data-checkout-label]").textContent.trim() === "Приём заказов приостановлен");
    assert.equal((await page.locator("[data-checkout-current]").innerText()).trim(), "Приём заказов приостановлен");

    await page.check("[data-checkout-enabled]");
    page.once("dialog", (dialog) => dialog.accept());
    const [resumedResponse] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/settings/checkout" && r.request().method() === "PUT"),
      page.locator("[data-checkout-save]").click()
    ]);
    assert.equal(resumedResponse.status(), 200);
    await page.waitForFunction(() => document.querySelector("[data-checkout-label]").textContent.trim() === "Приём заказов включён");
    const audit = await admin.query(
      "SELECT count(*)::int AS n FROM public.audit_logs WHERE action='checkout_mode.updated'"
    );
    assert.equal(audit.rows[0].n, 2);
  } finally {
    await context.close();
  }
});

test("manager sees checkout state as read-only", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  try {
    await loginAdmin(page, manager);
    await openSettings(page, "ru");
    assert.equal(await page.locator("[data-checkout-enabled]").isDisabled(), true);
    assert.equal(await page.locator("[data-checkout-readonly]").isVisible(), true);
    assert.equal(await page.locator("[data-checkout-save]").isHidden(), true);
  } finally {
    await context.close();
  }
});
