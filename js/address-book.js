/* Nissomarket buyer address book. Uses the existing buyer-auth HTTP client. */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const I18n = window.NissoI18n;
  const t = (value) => (I18n && typeof I18n.t === "function" ? I18n.t(value) : value);
  const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
  const ADDRESS_LABEL_ALIASES = {
    "Дом": "Дом",
    "Үй": "Дом",
    "Работа": "Работа",
    "Жұмыс": "Работа",
    "Другой": "Другой",
    "Басқа": "Другой"
  };

  let addresses = [];
  let editingId = null;
  let busy = false;

  function api() {
    return window.NissoBuyer && window.NissoBuyer.api;
  }

  function canonicalAddressLabel(value) {
    return ADDRESS_LABEL_ALIASES[String(value == null ? "" : value).trim()] || "";
  }

  function addressLabelText(value) {
    const canonical = canonicalAddressLabel(value);
    if (canonical) return t(canonical);
    const label = String(value == null ? "" : value).trim();
    return label || t("Адрес");
  }

  function addressLine(address) {
    const line = [address.city, address.street, address.house].filter(Boolean).join(", ");
    return line || address.formattedAddress || "";
  }

  function setAlert(message, type) {
    const alert = $("[data-address-alert]");
    if (!alert) return;
    alert.textContent = message || "";
    alert.hidden = !message;
    alert.classList.toggle("is-error", type === "error");
    alert.classList.toggle("is-success", type === "success");
  }

  function handleError(error, fallback) {
    if (error && error.status === 401) {
      window.location.assign("login.html");
      return;
    }
    setAlert((error && error.message) || fallback, "error");
  }

  function syncLabelPresets() {
    const form = $("[data-address-form]");
    if (!form || !form.elements.label) return;
    const current = form.elements.label.value.trim();
    const canonical = canonicalAddressLabel(current);
    $$("[data-address-label-preset]").forEach((button) => {
      const key = button.dataset.addressLabelPreset;
      const active = Boolean(canonical && canonical === key) || current === key;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function clearFieldErrors() {
    const form = $("[data-address-form]");
    if (!form) return;
    ["city", "street", "house"].forEach((name) => {
      if (form.elements[name]) form.elements[name].removeAttribute("aria-invalid");
      const message = $('[data-address-error-for="' + name + '"]');
      if (message) message.hidden = true;
    });
  }

  function validatePayload(payload) {
    const form = $("[data-address-form]");
    if (!form) return true;
    clearFieldErrors();
    const missing = ["city", "street", "house"].filter((name) => !payload[name]);
    if (!missing.length) return true;
    missing.forEach((name) => {
      const input = form.elements[name];
      if (input) input.setAttribute("aria-invalid", "true");
      const message = $('[data-address-error-for="' + name + '"]');
      if (message) message.hidden = false;
    });
    setAlert(t("Укажите город, улицу и дом."), "error");
    form.elements[missing[0]].focus();
    return false;
  }

  function syncFormMode() {
    const title = $("[data-address-form-title]");
    if (title) title.textContent = editingId ? t("Редактировать адрес") : t("Добавить адрес");
    const save = $("[data-address-save]");
    if (save) save.textContent = editingId ? t("Сохранить изменения") : t("Сохранить адрес");
    const cancel = $("[data-address-cancel]");
    if (cancel) cancel.hidden = !editingId;
  }

  function render() {
    const list = $("[data-addresses-list]");
    const empty = $("[data-addresses-empty]");
    if (!list) return;
    list.innerHTML = addresses.map((address) => {
      const label = addressLabelText(address.label);
      const actions = [];
      if (!address.isDefault) {
        actions.push('<button class="btn btn-ghost btn-sm address-card-default-action" type="button" data-address-default="' + esc(address.id) + '">' + esc(t("Сделать основным")) + "</button>");
      }
      actions.push('<button class="btn btn-ghost btn-sm" type="button" data-address-edit="' + esc(address.id) + '">' + esc(t("Редактировать")) + "</button>");
      actions.push('<button class="btn btn-ghost btn-sm address-card-delete" type="button" data-address-delete="' + esc(address.id) + '">' + esc(t("Удалить")) + "</button>");
      const details = [];
      if (address.apartment) details.push('<span class="address-card-detail"><span class="address-card-detail-label">' + esc(t("Квартира/офис")) + ":</span> " + esc(address.apartment) + "</span>");
      if (address.entrance) details.push('<span class="address-card-detail"><span class="address-card-detail-label">' + esc(t("Подъезд")) + ":</span> " + esc(address.entrance) + "</span>");
      if (address.floor) details.push('<span class="address-card-detail"><span class="address-card-detail-label">' + esc(t("Этаж")) + ":</span> " + esc(address.floor) + "</span>");
      return '<article class="address-card' + (address.isDefault ? " is-default" : "") + '" data-address-card="' + esc(address.id) + '">' +
        '<div class="address-card-head"><strong>' + esc(label) + "</strong>" +
        (address.isDefault ? '<span class="address-default-badge">' + esc(t("Основной")) + "</span>" : "") +
        "</div>" +
        '<p class="address-card-text">' + esc(addressLine(address)) + "</p>" +
        (details.length ? '<div class="address-card-details">' + details.join("") + "</div>" : "") +
        (address.comment ? '<p class="address-card-comment"><span class="address-card-comment-label">' + esc(t("Комментарий")) + "</span>" + esc(address.comment) + "</p>" : "") +
        '<div class="address-card-actions">' + actions.join("") + "</div>" +
        "</article>";
    }).join("");
    if (empty) empty.hidden = addresses.length > 0;
  }

  function resetForm() {
    const form = $("[data-address-form]");
    if (!form) return;
    form.reset();
    editingId = null;
    $("[data-address-id]").value = "";
    clearFieldErrors();
    syncFormMode();
    syncLabelPresets();
  }

  function editAddress(id) {
    const address = addresses.find((item) => item.id === id);
    if (!address) return;
    const form = $("[data-address-form]");
    if (!form) return;
    editingId = id;
    $("[data-address-id]").value = id;
    clearFieldErrors();
    ["city", "street", "house", "apartment", "entrance", "floor", "comment"].forEach((name) => {
      if (form.elements[name]) form.elements[name].value = address[name] || "";
    });
    if (form.elements.label) {
      const canonical = canonicalAddressLabel(address.label);
      form.elements.label.value = canonical ? t(canonical) : (address.label || "");
    }
    form.elements.isDefault.checked = Boolean(address.isDefault);
    syncFormMode();
    syncLabelPresets();
    setAlert("", "");
    form.scrollIntoView({ behavior: "smooth", block: "start" });
    form.elements.city.focus({ preventScroll: true });
  }

  async function load() {
    const buyer = api();
    if (!buyer) return;
    try {
      const data = await buyer.listAddresses();
      addresses = Array.isArray(data.addresses) ? data.addresses : [];
      if (editingId && !addresses.some((item) => item.id === editingId)) resetForm();
      render();
    } catch (error) {
      handleError(error, t("Не удалось загрузить адреса."));
    }
  }

  async function boot() {
    const loading = $("[data-addresses-loading]");
    const content = $("[data-addresses-content]");
    const errorBox = $("[data-addresses-error]");
    const buyer = api();
    if (!buyer) {
      if (errorBox) { errorBox.textContent = t("Сервис временно недоступен"); errorBox.hidden = false; }
      if (loading) loading.hidden = true;
      return;
    }
    try {
      const me = await buyer.me();
      if (!me || !me.authenticated) {
        window.location.assign("login.html");
        return;
      }
      await load();
      if (loading) loading.hidden = true;
      if (content) content.hidden = false;
    } catch (error) {
      if (loading) loading.hidden = true;
      if (error && error.status === 401) {
        window.location.assign("login.html");
        return;
      }
      if (errorBox) { errorBox.textContent = (error && error.message) || t("Не удалось открыть адреса."); errorBox.hidden = false; }
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    const form = $("[data-address-form]");
    const list = $("[data-addresses-list]");
    if (form) {
      ["city", "street", "house"].forEach((name) => {
        if (!form.elements[name]) return;
        form.elements[name].addEventListener("input", () => {
          form.elements[name].removeAttribute("aria-invalid");
          const message = $('[data-address-error-for="' + name + '"]');
          if (message) message.hidden = true;
        });
      });
      if (form.elements.label) form.elements.label.addEventListener("input", syncLabelPresets);
      $$("[data-address-label-preset]").forEach((button) => {
        button.addEventListener("click", () => {
          if (!form.elements.label) return;
          form.elements.label.value = t(button.dataset.addressLabelPreset);
          syncLabelPresets();
          form.elements.label.focus();
        });
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (busy) return;
        setAlert("", "");
        const rawLabel = form.elements.label.value.trim();
        const payload = {
          label: canonicalAddressLabel(rawLabel) || rawLabel,
          city: form.elements.city.value.trim(),
          street: form.elements.street.value.trim(),
          house: form.elements.house.value.trim(),
          apartment: form.elements.apartment.value.trim(),
          entrance: form.elements.entrance.value.trim(),
          floor: form.elements.floor.value.trim(),
          comment: form.elements.comment.value.trim(),
          isDefault: Boolean(form.elements.isDefault.checked)
        };
        if (!validatePayload(payload)) return;
        busy = true;
        const save = $("[data-address-save]");
        if (save) save.disabled = true;
        try {
          const buyer = api();
          if (editingId) await buyer.updateAddress(editingId, payload);
          else await buyer.createAddress(payload);
          resetForm();
          await load();
          setAlert(t("Адрес сохранён."), "success");
        } catch (error) {
          handleError(error, t("Не удалось сохранить адрес."));
        } finally {
          busy = false;
          if (save) save.disabled = false;
        }
      });
      const cancel = $("[data-address-cancel]");
      if (cancel) cancel.addEventListener("click", resetForm);
    }
    if (list) {
      list.addEventListener("click", async (event) => {
        const edit = event.target.closest("[data-address-edit]");
        const remove = event.target.closest("[data-address-delete]");
        const makeDefault = event.target.closest("[data-address-default]");
        if (edit) return editAddress(edit.dataset.addressEdit);
        if (busy) return;
        if (remove) {
          const target = addresses.find((address) => address.id === remove.dataset.addressDelete);
          if (!window.confirm(t("Удалить адрес?") + " " + (target ? addressLabelText(target.label) : t("Адрес")))) return;
          busy = true;
          try {
            await api().deleteAddress(remove.dataset.addressDelete);
            if (editingId === remove.dataset.addressDelete) resetForm();
            await load();
            setAlert(t("Адрес удалён."), "success");
          } catch (error) {
            handleError(error, t("Не удалось удалить адрес."));
          } finally {
            busy = false;
          }
          return;
        }
        if (makeDefault) {
          busy = true;
          try {
            await api().setDefaultAddress(makeDefault.dataset.addressDefault);
            await load();
            setAlert(t("Адрес по умолчанию обновлён."), "success");
          } catch (error) {
            handleError(error, t("Не удалось выбрать основной адрес."));
          } finally {
            busy = false;
          }
        }
      });
    }
    document.addEventListener("nisso:langchange", () => {
      render();
      syncFormMode();
      if (form && form.elements.label) {
        const canonical = canonicalAddressLabel(form.elements.label.value);
        if (canonical) form.elements.label.value = t(canonical);
      }
      syncLabelPresets();
    });
    syncFormMode();
    syncLabelPresets();
    boot();
  });
})();
