/* Saucebox grocery stores: where "Shop online" can send your list.
   - Kroger family: real add-to-cart through the Kroger API (server function, needs an account)
   - Instacart: one link with the whole list; pick any Instacart store there (server function)
   - Everyone else (H-E-B, Walmart, Target, …): their apps/sites don't allow other apps to fill a
     cart, so Saucebox opens each item in the store's search, one tap at a time. */
(function (root) {
  'use strict';
  const STORES = [
    { id: 'heb', name: 'H‑E‑B', color: '#DC291E', search: 'https://www.heb.com/search?q=%s' },
    { id: 'walmart', name: 'Walmart', color: '#0071DC', search: 'https://www.walmart.com/search?q=%s' },
    { id: 'target', name: 'Target', color: '#CC0000', search: 'https://www.target.com/s?searchTerm=%s' },
    { id: 'kroger', name: 'Kroger', color: '#0F4C9C', search: 'https://www.kroger.com/search?query=%s', api: 'kroger', note: 'Also Ralphs, Fry’s, King Soopers, Fred Meyer, Smith’s, Harris Teeter' },
    { id: 'instacart', name: 'Instacart', color: '#0AAD0A', search: 'https://www.instacart.com/store/s?k=%s', api: 'instacart', note: 'Costco, Aldi, Publix, Safeway, Sprouts and more' },
    { id: 'costco', name: 'Costco', color: '#E31837', search: 'https://www.costco.com/CatalogSearch?keyword=%s' },
    { id: 'samsclub', name: 'Sam’s Club', color: '#0067A0', search: 'https://www.samsclub.com/s/%s' },
    { id: 'amazonfresh', name: 'Amazon Fresh', color: '#232F3E', search: 'https://www.amazon.com/s?k=%s&i=amazonfresh' },
    { id: 'wholefoods', name: 'Whole Foods', color: '#00674B', search: 'https://www.amazon.com/s?k=%s&i=wholefoods' },
  ];

  function all(custom) {
    return [...STORES, ...(custom || []).filter((s) => s && s.name && /%s/.test(s.search || '')).map((s) => ({ ...s, custom: true, color: s.color || '#6B5F55' }))];
  }
  function byId(id, custom) { return all(custom).find((s) => s.id === id) || null; }

  /** Search link for one grocery item (keeps the words that matter, drops amounts). */
  function searchUrl(store, item) {
    const term = String(typeof item === 'string' ? item : item.name || '').replace(/\s+/g, ' ').trim();
    return store.search.replace('%s', encodeURIComponent(term));
  }

  function validCustom(name, url) {
    name = String(name || '').trim(); url = String(url || '').trim();
    if (!name || name.length > 40) return 'Give the store a short name.';
    if (!/^https:\/\/[^\s]+$/i.test(url)) return 'The address must start with https://';
    if (!url.includes('%s')) return 'Put %s where the search word goes.';
    return '';
  }

  const initials = (name) => String(name).replace(/[^A-Za-z0-9 ]/g, '').split(' ').filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';

  root.SauceStores = { STORES, all, byId, searchUrl, validCustom, initials };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.SauceStores;
})(typeof window !== 'undefined' ? window : globalThis);
