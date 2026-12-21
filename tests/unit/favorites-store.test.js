"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "js", "favorites-store.js"), "utf8");
const KEY = "nissomarket_favorites_v1";

class MemoryStorage {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
  }
}

class FakeCustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}

class FakeWindow {
  constructor(storage) {
    this.localStorage = storage;
    this.CustomEvent = FakeCustomEvent;
    this.listeners = new Map();
  }

  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }

  removeEventListener(type, callback) {
    const listeners = this.listeners.get(type);
    if (listeners) listeners.delete(callback);
  }

  dispatchEvent(event) {
    const listeners = this.listeners.get(event.type);
    if (listeners) {
      for (const callback of Array.from(listeners)) callback.call(this, event);
    }
    return true;
  }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function values(favorites) {
  return plain(favorites.getItems());
}

function loadTab(storage) {
  const window = new FakeWindow(storage);
  vm.runInNewContext(source, { window, console }, { filename: "js/favorites-store.js" });
  return { window, favorites: window.NissoFavorites };
}

test("favorites store exposes the required API and handles add/remove/toggle", () => {
  const storage = new MemoryStorage();
  const { favorites } = loadTab(storage);
  assert.deepEqual(Object.keys(favorites).sort(), ["add", "getItems", "has", "remove", "subscribe", "toggle"]);

  const first = favorites.add({ id: "first", name: "Первый", nameKz: "Бірінші", image: "assets/first.jpg" });
  assert.equal(first.id, "first");
  assert.equal(Number.isNaN(Date.parse(first.addedAt)), false);
  assert.equal(favorites.has("first"), true);

  favorites.add({ id: "second", name: "Второй", nameKz: "", image: "assets/second.jpg" });
  assert.deepEqual(values(favorites).map((item) => item.id), ["second", "first"]);
  assert.deepEqual(Object.keys(values(favorites)[1]).sort(), ["addedAt", "id", "image", "name", "nameKz"]);
  assert.equal(favorites.getItems()[1].nameKz, "Бірінші");
  assert.equal(favorites.getItems()[1].image, "assets/first.jpg");

  const copy = values(favorites);
  copy[0].name = "changed";
  assert.equal(favorites.getItems()[0].name, "Второй");

  const raw = JSON.parse(storage.getItem(KEY));
  assert.equal(raw.version, 1);
  assert.deepEqual(raw.items.map((item) => item.id), ["second", "first"]);

  assert.equal(favorites.remove("missing"), false);
  assert.equal(favorites.remove("first"), true);
  assert.equal(favorites.has("first"), false);
  assert.equal(favorites.toggle({ id: "second", name: "Второй" }), false);
  assert.equal(favorites.has("second"), false);
  assert.equal(favorites.toggle({ id: "third", name: "Третий" }), true);
  assert.equal(favorites.has("third"), true);
  assert.deepEqual(values(favorites).map((item) => item.id), ["third"]);
});

test("favorites store keeps one record per product, preserves order and refreshes snapshot", () => {
  const storage = new MemoryStorage();
  const { favorites } = loadTab(storage);
  const first = favorites.add({ id: "a", name: "A", nameKz: "A KZ", image: "a.jpg" });
  favorites.add({ id: "b", name: "B", nameKz: "B KZ", image: "b.jpg" });

  const repeated = favorites.add({ id: "a", name: "A updated", image: "a-new.jpg" });
  assert.equal(favorites.getItems().length, 2);
  assert.equal(repeated.id, "a");
  assert.equal(repeated.addedAt, first.addedAt);
  assert.deepEqual(values(favorites).map((item) => item.id), ["b", "a"]);
  const updated = favorites.getItems().find((item) => item.id === "a");
  assert.equal(updated.name, "A updated");
  assert.equal(updated.nameKz, "A KZ");
  assert.equal(updated.image, "a-new.jpg");

  const storageWithDuplicates = new MemoryStorage({
    [KEY]: JSON.stringify({
      version: 1,
      items: [
        { id: "x", addedAt: "2026-01-01T00:00:00.000Z", name: "X", nameKz: "X KZ", image: "x.jpg" },
        { id: "x", addedAt: "2026-01-02T00:00:00.000Z", name: "X 2", nameKz: "", image: "x2.jpg" }
      ]
    })
  });
  assert.deepEqual(values(loadTab(storageWithDuplicates).favorites), [
    { id: "x", addedAt: "2026-01-01T00:00:00.000Z", name: "X", nameKz: "X KZ", image: "x.jpg" }
  ]);
});

test("favorites store persists data between visits", () => {
  const storage = new MemoryStorage();
  const firstTab = loadTab(storage);
  firstTab.favorites.add({ id: "persisted", name: "Сохранённый", nameKz: "Сақталған", image: "p.jpg" });

  const secondTab = loadTab(storage);
  assert.equal(secondTab.favorites.has("persisted"), true);
  assert.equal(secondTab.favorites.getItems()[0].name, "Сохранённый");
  assert.equal(secondTab.favorites.getItems()[0].nameKz, "Сақталған");
});

test("favorites store safely handles corrupted JSON, invalid versions and malformed records", () => {
  for (const raw of [
    "{broken",
    "[]",
    "null",
    JSON.stringify({ version: 2, items: [] }),
    JSON.stringify({ version: 1, items: {} })
  ]) {
    const tab = loadTab(new MemoryStorage({ [KEY]: raw }));
    assert.deepEqual(values(tab.favorites), []);
    assert.equal(tab.favorites.has("anything"), false);
  }

  const storage = new MemoryStorage({
    [KEY]: JSON.stringify({
      version: 1,
      items: [
        { id: "valid", addedAt: "2026-01-01T00:00:00.000Z", name: "Valid", nameKz: "", image: "valid.jpg" },
        { id: "valid", addedAt: "2026-01-02T00:00:00.000Z", name: "Duplicate" },
        null,
        { id: "" },
        { id: " leading" },
        { id: "trailing " },
        { id: 123 },
        { id: "control\u0000id" },
        { id: "second" },
        { id: "x".repeat(201) }
      ]
    })
  });
  const tab = loadTab(storage);
  assert.deepEqual(values(tab.favorites).map((item) => item.id), ["valid", "second"]);
  assert.equal(tab.favorites.getItems()[0].name, "Valid");
  assert.equal(tab.favorites.getItems()[1].name, "");

  const repairStorage = new MemoryStorage({ [KEY]: "{broken" });
  const repairTab = loadTab(repairStorage);
  assert.equal(repairTab.favorites.add({ id: "repaired", name: "Repaired" }).id, "repaired");
  assert.equal(JSON.parse(repairStorage.getItem(KEY)).version, 1);
  assert.equal(repairTab.favorites.has("repaired"), true);
});

test("favorites store rejects invalid IDs and products without changing storage", () => {
  const storage = new MemoryStorage();
  const { favorites } = loadTab(storage);
  assert.deepEqual(values(favorites), []);
  assert.equal(favorites.has(null), false);
  assert.equal(favorites.has(undefined), false);
  assert.equal(favorites.has(12), false);
  assert.equal(favorites.has(""), false);
  assert.equal(favorites.has(" "), false);
  assert.equal(favorites.has(" leading"), false);
  assert.equal(favorites.has("trailing "), false);
  assert.equal(favorites.has("bad id"), false);
  assert.equal(favorites.has("x".repeat(201)), false);
  assert.equal(favorites.add(null), null);
  assert.equal(favorites.add({}), null);
  assert.equal(favorites.add({ id: " " }), null);
  assert.equal(favorites.add({ id: 123 }), null);
  assert.equal(favorites.add({ id: "bad id" }), null);
  assert.equal(favorites.add({ id: "bad\u0000id" }), null);
  assert.equal(favorites.toggle(null), false);
  assert.equal(favorites.toggle({}), false);
  assert.equal(favorites.remove(null), false);
  assert.equal(favorites.remove(" "), false);
  assert.equal(favorites.getItems().length, 0);
  assert.equal(storage.getItem(KEY), null);
});

test("favorites store notifies current-tab subscribers and dispatches local events", () => {
  const storage = new MemoryStorage();
  const { window, favorites } = loadTab(storage);
  const received = [];
  const events = [];
  const unsubscribe = favorites.subscribe((items) => received.push(items));
  window.addEventListener("nisso:favorites-changed", (event) => events.push(event.detail));

  favorites.add({ id: "a", name: "A", nameKz: "A KZ", image: "a.jpg" });
  favorites.add({ id: "a", name: "A", nameKz: "A KZ", image: "a.jpg" });
  favorites.remove("a");

  assert.equal(received.length, 2);
  assert.equal(events.length, 2);
  assert.equal(events[0].source, "local");
  assert.equal(events[0].items[0].id, "a");
  assert.equal(events[0].items[0].nameKz, "A KZ");
  assert.deepEqual(plain(events[1].items), []);

  unsubscribe();
  favorites.add({ id: "b", name: "B" });
  assert.equal(received.length, 2);
  assert.equal(typeof favorites.subscribe(null), "function");

  let brokenCalls = 0;
  favorites.subscribe(() => { throw new Error("broken subscriber"); });
  favorites.subscribe(() => { brokenCalls += 1; });
  favorites.add({ id: "c", name: "C" });
  assert.equal(brokenCalls, 1);
});

test("favorites store synchronizes changes between tabs through storage events", () => {
  const storage = new MemoryStorage();
  const firstTab = loadTab(storage);
  const secondTab = loadTab(storage);
  const secondReceived = [];
  const secondEvents = [];
  secondTab.favorites.subscribe((items) => secondReceived.push(items));
  secondTab.window.addEventListener("nisso:favorites-changed", (event) => secondEvents.push(event.detail));

  firstTab.favorites.add({ id: "shared", name: "Общий", nameKz: "Ортақ", image: "shared.jpg" });
  assert.equal(secondTab.favorites.has("shared"), false);

  secondTab.window.dispatchEvent(new FakeCustomEvent("storage", { key: "unrelated" }));
  assert.equal(secondTab.favorites.has("shared"), false);

  secondTab.window.dispatchEvent(new FakeCustomEvent("storage", { key: KEY }));
  assert.equal(secondTab.favorites.has("shared"), true);
  assert.equal(secondReceived.length, 1);
  assert.equal(secondEvents.length, 1);
  assert.equal(secondEvents[0].source, "storage");
  assert.equal(secondEvents[0].items[0].nameKz, "Ортақ");

  secondTab.window.dispatchEvent(new FakeCustomEvent("storage", { key: KEY }));
  assert.equal(secondReceived.length, 1, "unchanged storage should not notify twice");

  secondTab.favorites.remove("shared");
  firstTab.window.dispatchEvent(new FakeCustomEvent("storage", { key: KEY }));
  assert.equal(firstTab.favorites.has("shared"), false);

  firstTab.favorites.add({ id: "before-clear", name: "Before clear" });
  storage.clear();
  firstTab.window.dispatchEvent(new FakeCustomEvent("storage", { key: null }));
  assert.deepEqual(values(firstTab.favorites), []);
});
