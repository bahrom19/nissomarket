"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "js", "i18n.js"), "utf8");
global.window = global;
global.document = { addEventListener() {}, querySelectorAll() { return []; }, body: null };
global.localStorage = { getItem() { return null; }, setItem() {} };
global.location = { search: "", pathname: "/", href: "https://example.invalid/" };
global.NodeFilter = { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 };
global.MutationObserver = function () { this.observe = () => {}; };
global.CustomEvent = function () {};
global.history = { replaceState() {} };
vm.runInThisContext(source);
const I18n = window.NissoI18n;
const D = I18n.dictionary;

test("KZ dictionary has no missing or empty values and preserves approved terminology", () => {
  assert.deepEqual(I18n.missingKeys(), []);
  const required = {
    "Каталог": "Каталог",
    "Поиск товаров": "Тауарларды іздеу",
    "В корзину": "Себетке қосу",
    "Корзина": "Себет",
    "Оформить заказ": "Тапсырысты рәсімдеу",
    "Заказ оформлен": "Тапсырыс қабылданды",
    "Продолжить покупки": "Сатып алуды жалғастыру",
    "Нет товаров": "Тауарлар жоқ",
    "В наличии": "Қолда бар",
    "Сохранить": "Сақтау",
    "Отмена": "Болдырмау",
    "Удалить": "Жою",
    "Войти": "Кіру",
    "Выйти": "Шығу",
    "Оплата получена": "Төлем алынды",
    "QR и удалённая оплата подтверждаются вручную. Заказ не считается оплаченным до подтверждения администратором. Наличные оплачиваются при получении.": "QR және қашықтан төлеу қолмен расталады. Тапсырыс әкімші растағанға дейін төленген болып саналмайды. Қолма-қол ақша алынған кезде төленеді.",
    "Некоторые товары в корзине недоступны": "Себеттегі кейбір тауарлар қолжетімсіз",
    "Некоторые товары из корзины больше недоступны. Удалите их, чтобы продолжить.": "Себеттегі кейбір тауарлар енді қолжетімсіз. Жалғастыру үшін оларды жойыңыз.",
    "Товар снят с продажи": "Тауар сатылымнан алынды",
    "Категория товара недоступна": "Тауар санаты қолжетімсіз",
    "Вариант товара недоступен": "Тауар нұсқасы қолжетімсіз",
    "Удалить недоступные товары": "Қолжетімсіз тауарларды жою",
    "Недоступные товары удалены из корзины": "Қолжетімсіз тауарлар себеттен жойылды",
    "Не удалось удалить недоступные товары. Попробуйте ещё раз.": "Қолжетімсіз тауарларды жою мүмкін болмады. Қайталап көріңіз.",
    "Недостаточно товара на складе": "Қоймада тауар жеткіліксіз",
    "Недостаточно товара на складе. Уменьшите количество или удалите недоступные товары.": "Қоймада тауар жеткіліксіз. Санын азайтыңыз немесе қолжетімсіз тауарларды жойыңыз.",
    "Недостаточно на складе": "Қоймада жеткіліксіз",
    "Запрошено": "Сұралған"
  };
  for (const [key, value] of Object.entries(required)) assert.equal(D[key], value, key);
});

test("unknown text falls back to the source string and no missing marker is present", () => {
  assert.equal(I18n.t("__phase22b3_unknown_key__"), "__phase22b3_unknown_key__");
  assert.equal(Object.values(D).some((v) => /translation\.missing_key|missing_key/.test(String(v))), false);
  assert.equal(Object.keys(D).some((k) => !k.trim()), false);
  assert.equal(D["Корзина"], "Себет");
  assert.ok(I18n.dateLocale());
});

test("productUnit prioritizes sale unit while productPackage keeps packaging separate", () => {
  const product = { unitLabel: "упаковка", color: "500 г" };
  assert.equal(I18n.productUnit(product), "упаковка");
  assert.equal(I18n.productPackage(product), "500 г");
  assert.equal(I18n.productUnit({ color: "500 г" }), "500 г");
});
