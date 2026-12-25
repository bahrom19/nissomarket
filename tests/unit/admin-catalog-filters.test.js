"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  productHasPhoto,
  productMatchesSearch,
  filterAdminProducts,
  countProductsWithoutPhotos
} = require("../../js/admin-catalog-filters");

const products = [
  {
    id: "tomatoes-cherry",
    name: "Томаты Черри",
    nameKz: "Шие қызанақ",
    category: "Овощи, фрукты, зелень",
    categoryKz: "Көкөністер, жемістер, шөптер",
    description: "Свежие томаты",
    descriptionKz: "Жаңа қызанақ",
    categoryCode: "produce",
    status: "active",
    image: "assets/img/tomatoes.jpg",
    images: [{ url: "assets/img/tomatoes.jpg" }]
  },
  {
    id: "nsk-clean-0001",
    name: "Айналайн 3,2 % 1 л",
    nameKz: "",
    category: "Молоко, сыр, яйца",
    categoryKz: "Сүт, ірімшік, жұмыртқа",
    description: "",
    descriptionKz: "",
    categoryCode: "dairy",
    status: "draft",
    image: "",
    images: []
  },
  {
    id: "nsk-clean-0902",
    name: "Ловита печенье",
    category: "Сладости, снеки, чипсы",
    categoryKz: "Тәттілер, снектер, чипсылар",
    description: "",
    descriptionKz: "",
    categoryCode: "sweets",
    status: "draft",
    image: "",
    images: []
  },
  {
    id: "nsk-clean-1048",
    name: "Чипсоны зеленый лук",
    category: "Сладости, снеки, чипсы",
    categoryKz: "Тәттілер, снектер, чипсылар",
    description: "",
    descriptionKz: "",
    categoryCode: "sweets",
    status: "draft",
    image: "",
    images: [{ url: "uploads/chips.jpg" }]
  }
];

test("photo presence checks both the main image and the gallery", () => {
  assert.equal(productHasPhoto(products[0]), true);
  assert.equal(productHasPhoto(products[1]), false);
  assert.equal(productHasPhoto(products[3]), true);
});

test("search by name continues to work", () => {
  assert.deepEqual(
    filterAdminProducts(products, { query: "Томаты" }).map((product) => product.id),
    ["tomatoes-cherry"]
  );
  assert.deepEqual(
    filterAdminProducts(products, { query: "ловита" }).map((product) => product.id),
    ["nsk-clean-0902"]
  );
});

test("search by full legacy_id finds the exact imported product", () => {
  assert.deepEqual(
    filterAdminProducts(products, { query: "nsk-clean-0001" }).map((product) => product.id),
    ["nsk-clean-0001"]
  );
  assert.deepEqual(
    filterAdminProducts(products, { query: "NSK-CLEAN-1048" }).map((product) => product.id),
    ["nsk-clean-1048"]
  );
});

test("search also covers KZ fields, category and description", () => {
  assert.deepEqual(
    filterAdminProducts(products, { query: "Шие" }).map((product) => product.id),
    ["tomatoes-cherry"]
  );
  assert.deepEqual(
    filterAdminProducts(products, { query: "Сладости" }).map((product) => product.id),
    ["nsk-clean-0902", "nsk-clean-1048"]
  );
});

test("without-photo filter returns only products with no main image and no gallery", () => {
  assert.deepEqual(
    filterAdminProducts(products, { photo: "without" }).map((product) => product.id),
    ["nsk-clean-0001", "nsk-clean-0902"]
  );
  assert.deepEqual(
    filterAdminProducts(products, { photo: "all" }).map((product) => product.id),
    ["tomatoes-cherry", "nsk-clean-0001", "nsk-clean-0902", "nsk-clean-1048"]
  );
});

test("filters compose with search, category and status", () => {
  assert.deepEqual(
    filterAdminProducts(products, {
      query: "nsk-clean",
      category: "dairy",
      status: "draft",
      photo: "without"
    }).map((product) => product.id),
    ["nsk-clean-0001"]
  );
  assert.deepEqual(
    filterAdminProducts(products, { query: "nsk-clean", photo: "without" }).map((product) => product.id),
    ["nsk-clean-0001", "nsk-clean-0902"]
  );
});

test("no-photo counter matches the actual count", () => {
  assert.equal(countProductsWithoutPhotos(products), 2);
  assert.equal(countProductsWithoutPhotos([]), 0);
  assert.equal(countProductsWithoutPhotos(null), 0);
  assert.equal(productMatchesSearch(products[1], "nsk-clean-0001"), true);
});

test("admin page wires the no-photo filter, counter, helper and legacy search placeholder", () => {
  const root = path.join(__dirname, "..", "..");
  const html = fs.readFileSync(path.join(root, "admin.html"), "utf8");
  const js = fs.readFileSync(path.join(root, "js", "admin.js"), "utf8");
  assert.match(html, /data-admin-photo-filter/);
  assert.match(html, /<option value="without">Без фото<\/option>/);
  assert.match(html, /data-stat-no-photo/);
  assert.match(html, /placeholder="Название или legacy_id"/);
  assert.ok(html.indexOf("js/admin-catalog-filters.js") < html.indexOf("js/admin.js"));
  assert.match(js, /CatalogFilters\.filterAdminProducts/);
  assert.match(js, /CatalogFilters\.countProductsWithoutPhotos/);
});
