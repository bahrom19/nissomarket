"use strict";

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AdminCatalogFilters = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function text(value) {
    return typeof value === "string" ? value : "";
  }

  function normalized(value) {
    return text(value).trim().toLowerCase();
  }

  function productHasPhoto(product) {
    if (!product || typeof product !== "object") return false;
    if (text(product.image).trim()) return true;
    if (!Array.isArray(product.images)) return false;
    return product.images.some((image) => {
      if (typeof image === "string") return Boolean(image.trim());
      if (!image || typeof image !== "object") return false;
      return Boolean(text(image.url).trim() || text(image.storage_key).trim() || text(image.path).trim());
    });
  }

  function productMatchesSearch(product, query) {
    const q = normalized(query);
    if (!q) return true;
    const fields = [
      product && product.name,
      product && product.nameKz,
      product && product.category,
      product && product.categoryKz,
      product && product.description,
      product && product.descriptionKz,
      product && product.id,
      product && product.legacy_id,
      product && product.legacyId
    ];
    return fields.some((field) => normalized(field).includes(q));
  }

  function filterAdminProducts(products, filters) {
    const list = Array.isArray(products) ? products : [];
    const options = filters || {};
    const query = options.query || "";
    const category = options.category || "all";
    const status = options.status || "all";
    const photo = options.photo || "all";

    return list.filter((product) => {
      if (!product || typeof product !== "object") return false;
      if (category !== "all" && product.categoryCode !== category) return false;
      if (status !== "all" && product.status !== status) return false;
      if (photo === "without" && productHasPhoto(product)) return false;
      if (photo === "with" && !productHasPhoto(product)) return false;
      return productMatchesSearch(product, query);
    });
  }

  function countProductsWithoutPhotos(products) {
    return (Array.isArray(products) ? products : [])
      .filter((product) => product && typeof product === "object" && !productHasPhoto(product))
      .length;
  }

  return {
    productHasPhoto,
    productMatchesSearch,
    filterAdminProducts,
    countProductsWithoutPhotos
  };
});
