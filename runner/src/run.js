'use strict';
// Zara India sale/restock Telegram alerts.
// Reads the public JSON the Zara India website itself uses. No browser, no login.
// Every failure that could hide a blocked or truncated scan is fatal, not silent.

const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../config.json');
const { parseFilter } = require('./filter');

const BASE = 'https://www.zara.com';
const MARKET = `/${String(config.marketPath || 'in/en').replace(/^\/+|\/+$/g, '')}`;
const HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': config.acceptLanguage || 'en-IN,en;q=0.9',
  Referer: `${BASE}${MARKET}/`,
  'x-requested-with': 'XMLHttpRequest',
};
const CATEGORY_CAP = 3000;
const OMNI = [/^view all$/i, /^from \d+%\s*off$/i, /^starting from \d+%\s*off$/i];
// Personalised spaces and new-collection links have no anonymous sale product list.
const PERSONALISED = /PERSONALIZED|SELECTION_FORYOU|FORYOU|ENLACE_NUEVA_COLECCION/i;
const STRUCTURAL = /DIVIDER|LINE_BREAK/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Blocked extends Error {}

async function getJson(url, label) {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 200).replace(/\s+/g, ' ');
    if (response.status === 403 || response.status === 429 || response.status === 503) {
      throw new Blocked(`ZARA BLOCKED on ${label}: HTTP ${response.status}: ${body}`);
    }
    throw new Error(`Zara ${label} HTTP ${response.status}: ${body}`);
  }
  return response.json();
}

// ---------- category tree ----------

// The first request of a run is also the one whose failure ends the whole run, and
// Akamai sometimes answers it with a bare 403 ("Service Unavailable") that clears on
// its own. Retry only this request, a few times, and then fail loudly as before.
const TREE_ATTEMPTS = 3;
const TREE_BACKOFF_MS = [5000, 15000];

async function fetchTree() {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const data = await getJson(`${BASE}${MARKET}/categories?ajax=true`, 'category tree');
      if (!Array.isArray(data.categories)) throw new Error('Unexpected Zara category tree shape');
      return data.categories;
    } catch (error) {
      if (!(error instanceof Blocked) || attempt >= TREE_ATTEMPTS) throw error;
      const wait = TREE_BACKOFF_MS[attempt - 1] ?? TREE_BACKOFF_MS[TREE_BACKOFF_MS.length - 1];
      console.warn(`tree_blocked attempt=${attempt}/${TREE_ATTEMPTS} retrying_in=${wait}ms ${error.message}`);
      await sleep(wait);
    }
  }
}

function nodeName(node) {
  return String(node?.name || '').trim();
}

// Menu plumbing with no products of its own: dividers and unnamed wrappers.
function isStructural(node) {
  return !nodeName(node) || STRUCTURAL.test(String(node.key || ''));
}

// Entry points that duplicate other categories: VIEW ALL and "FROM 40% OFF".
function isOmnibus(node) {
  if (isStructural(node)) return false;
  if (/^discover the new collection$/i.test(nodeName(node))) return true;
  return OMNI.some((re) => re.test(nodeName(node))) || PERSONALISED.test(String(node.key || ''));
}

// A family is the sale's own category (DRESSES, KNITWEAR...). Where Zara gives it a
// VIEW ALL child, that child is the full list. Otherwise a node is a family when its
// children are only VIEW ALL entries, and a grouping to walk through when they are not.
function familyTarget(node) {
  const children = node.subcategories || [];
  if (!children.length) return { id: node.redirectCategoryId || node.id, label: nodeName(node) };
  const viewAll = children.find((child) => /^view all$/i.test(nodeName(child)));
  if (viewAll) return { id: viewAll.redirectCategoryId || viewAll.id, label: nodeName(node) };
  if (children.every((child) => isStructural(child) || isOmnibus(child))) {
    return { id: node.redirectCategoryId || node.id, label: nodeName(node) };
  }
  return null;
}

function collectFamilies(node, out, seen) {
  for (const child of node.subcategories || []) {
    if (isStructural(child)) {
      collectFamilies(child, out, seen);
      continue;
    }
    if (isOmnibus(child)) continue;
    const target = familyTarget(child);
    if (target) {
      const id = String(target.id);
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, key: child.key || id, label: target.label || String(id) });
      }
      continue;
    }
    collectFamilies(child, out, seen);
  }
  return out;
}

function findSection(sectionName, tree) {
  return tree.find((n) => String(n.sectionName || '').toUpperCase() === sectionName) || null;
}

function findSaleNode(root) {
  if (!root) return null;
  const children = root.subcategories || [];
  const named = children.filter((n) => /^sale$/i.test(nodeName(n)));
  const keyed = children.filter((n) => /REBAJAS/i.test(String(n.key || '')));
  const candidates = [...named, ...keyed];
  // The menu carries more than one "SALE" entry; the real one has categories under it.
  candidates.sort((a, b) => (b.subcategories || []).length - (a.subcategories || []).length);
  return candidates[0] || null;
}

// Everything the tree says about one section, resolved once per run so a filter
// can be checked and a category list can be published without extra requests.
function planSection(section, tree) {
  const root = findSection(section.treeName || section.id.toUpperCase(), tree);
  const saleNode = root ? findSaleNode(root) : null;
  const families = saleNode ? collectFamilies(saleNode, [], new Set()) : [];
  return { section, root, saleNode, families };
}

// ---------- listing ----------

function productUrl(product) {
  const seo = product.seo || {};
  if (seo.keyword && seo.seoProductId) return `${BASE}${MARKET}/${seo.keyword}-p${seo.seoProductId}.html`;
  return '';
}

function discountOf(product) {
  if (Number.isFinite(product.displayDiscountPercentage)) return product.displayDiscountPercentage;
  const price = Number(product.price);
  const old = Number(product.oldPrice);
  if (old > 0 && price > 0 && old > price) return Math.round(((old - price) / old) * 100);
  return 0;
}

async function fetchCategory(category) {
  const url = `${BASE}${MARKET}/category/${category.id}/products?ajax=true`;
  let data;
  try {
    data = await getJson(url, `category ${category.label} (${category.id})`);
  } catch (error) {
    if (error instanceof Blocked) throw error;
    console.warn(`category_skipped ${category.label} (${category.id}): ${error.message}`);
    return null;
  }
  const components = [];
  for (const group of data.productGroups || []) {
    for (const element of group.elements || []) {
      for (const component of element.commercialComponents || []) {
        if (component && component.type === 'Product') components.push(component);
      }
    }
  }
  if (components.length >= CATEGORY_CAP) {
    throw new Error(`Zara category cap reached (${components.length}) for ${category.label} (${category.id}) - results may be truncated, refusing to continue`);
  }
  return components.map((product) => ({
    id: String(product.id),
    name: String(product.name || '').trim(),
    color: String(product.detail?.colors?.[0]?.name || '').trim(),
    price: Number(product.price),
    oldPrice: Number(product.oldPrice) || 0,
    discount: discountOf(product),
    url: productUrl(product),
    unavailable: Boolean(product.priceUnavailable),
  }));
}

// ---------- product detail (sizes and per-size stock) ----------

function shortSize(label) {
  const text = String(label || '').trim();
  let m = text.match(/^(\d+)\s*-\s*(\d+)\s*years/i);
  if (m) return `${m[1]}-${m[2]}Y`;
  m = text.match(/^(\d+)\s*-\s*(\d+)\s*months/i);
  if (m) return `${m[1]}-${m[2]}M`;
  return text;
}

async function fetchSizes(productId) {
  let data;
  try {
    data = await getJson(`${BASE}/api/storefront/1/stores/${config.storeId}/products/id/${productId}`, `product ${productId}`);
  } catch (error) {
    if (error instanceof Blocked) throw error;
    if (/HTTP 404/.test(error.message)) return null; // delisted since it was seen
    throw error;
  }
  const detail = data.simplifiedCommercialComponent;
  if (!detail) throw new Error(`Unexpected Zara product detail shape for ${productId}`);
  const sizes = (detail.sizes || []).map((size) => ({
    label: shortSize(size?.nomenclature?.name),
    availability: String(size?.availability || ''),
  }));
  return {
    sizes,
    inStock: [...new Set(sizes.filter((s) => s.label && s.availability && s.availability !== 'out_of_stock').map((s) => s.label))],
  };
}

// ---------- alerts ----------

function thresholdFor(section, category) {
  const table = section.categories || {};
  // Overrides can be keyed by the category key (changes with each season) or by its label.
  const override = table[category.key] || table[category.label] || {};
  const min = Number(override.minDiscount ?? section.minDiscount ?? config.defaults.minDiscount);
  const high = Number(override.highDiscount ?? section.highDiscount ?? config.defaults.highDiscount ?? min);
  return { min, high: Math.max(min, high) };
}

function esc(text = '') {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

function rupees(paise) {
  const value = Number(paise) / 100;
  if (!Number.isFinite(value)) return '₹0';
  return `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function itemText(alert, index) {
  const name = alert.product.color ? `${alert.product.name} (${alert.product.color})` : alert.product.name;
  const lines = [`${index}. <b>${esc(name)}</b>`, `MRP: ${rupees(alert.product.oldPrice || alert.product.price)} | Price: ${rupees(alert.product.price)} | <b>${alert.discount}% OFF</b>`];
  if (alert.tag === 'RESTOCK') lines.push(`🔄 <b>Back in stock:</b> ${alert.restockSizes.map(esc).join(', ')}`);
  else lines.push(`Sizes: ${alert.sizes.length ? alert.sizes.map(esc).join(', ') : 'none in stock'}`);
  if (alert.product.url) lines.push(`<a href="${esc(alert.product.url)}">Click here</a>`);
  return lines.join('\n');
}

function batch(alerts, section, highPriority, limit = 3800) {
  const buckets = new Map();
  for (const alert of alerts) {
    if (!buckets.has(alert.category.key)) buckets.set(alert.category.key, { category: alert.category, alerts: [] });
    buckets.get(alert.category.key).alerts.push(alert);
  }
  const groups = [];
  for (const { category, alerts: items } of buckets.values()) {
    const highThreshold = items[0]?.highThreshold ?? config.defaults.highDiscount ?? 70;
    const header = (part, total) =>
      `<b>[${highPriority ? '🔥 ' : ''}ZARA ${esc(section.label)} • ${esc(category.label)}${highPriority ? ` • ${highThreshold}%+ AND UP` : ''} • ${items.length} Found${total > 1 ? ` (${part}/${total})` : ''}]</b>\n\n`;
    const reserve = header(99, 99).length;
    const chunks = [];
    let chunk = [];
    let length = 0;
    for (const alert of items) {
      const text = `${itemText(alert, chunk.length + 1)}\n\n`;
      if (chunk.length && length + text.length > limit - reserve) {
        chunks.push(chunk);
        chunk = [];
        length = 0;
      }
      chunk.push(alert);
      length += text.length;
    }
    if (chunk.length) chunks.push(chunk);
    chunks.forEach((chunkAlerts, i) => {
      const body = chunkAlerts.map((alert, n) => itemText(alert, n + 1)).join('\n\n');
      const text = header(i + 1, chunks.length) + body;
      if (text.length > limit) throw new Error(`Zara batch for ${category.label} exceeds the Telegram limit`);
      groups.push({ text, alerts: chunkAlerts });
    });
  }
  return groups;
}

async function send(text, token, chatId) {
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok) throw new Error(`Telegram send failed (HTTP ${response.status})`);
  return body.result?.message_id;
}

// ---------- state ----------

function freshState() {
  return { version: 1, items: {} };
}

const DAY = 86400000;

function prune(state, now) {
  const items = {};
  for (const [key, item] of Object.entries(state.items)) {
    if (!item.lastSeenAt || now - Date.parse(item.lastSeenAt) <= 45 * DAY) items[key] = item;
  }
  return items;
}

// The category list the control bot shows, taken from the tree this run just read,
// so it follows a season change instead of drifting from a hand-kept list.
function categorySnapshot(plan) {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    sections: plan
      .filter((entry) => entry.saleNode)
      .map((entry) => ({
        id: entry.section.id,
        label: entry.section.label || entry.section.id,
        categories: entry.families.map((family) => ({ key: String(family.id), label: family.label })),
      })),
  };
}

// ---------- main ----------

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const forceResend = process.argv.includes('--force-resend');
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const listOnly = process.argv.includes('--list-categories');
  const filter = parseFilter(process.env.FILTER);
  if (!dryRun && !listOnly && (!token || !chatId)) throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');

  const restock = String(process.env.RESTOCK_ALERTS ?? config.restockAlerts ?? false).toLowerCase() === 'true';
  const statePath = process.env.STATE_FILE || path.join(process.cwd(), 'data', 'seen.json');

  let state = freshState();
  try {
    state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!state.items) state.items = {};

  const tree = await fetchTree();
  console.log(`canary tree=ok sections=${tree.map((n) => n.sectionName).join(',')}`);
  const plan = (config.sections || []).map((section) => planSection(section, tree));

  if (listOnly) {
    for (const { section, saleNode, families } of plan) {
      console.log(`section=${section.id} sale=${saleNode ? `${saleNode.id}:${saleNode.key}` : 'none'} families=${families.length}`);
      for (const family of families) console.log(`  ${family.id}\t${family.key}\t${family.label}`);
    }
    return;
  }

  if (filter) {
    for (const id of filter.sectionIds()) {
      if (!(config.sections || []).some((section) => section.id === id && section.enabled !== false)) {
        throw new Error(`Unknown or disabled section in FILTER: ${id}`);
      }
    }
    for (const { section, saleNode, families } of plan) {
      if (!saleNode) continue;
      const unknown = filter.unknownKeys(section.id, new Set(families.map((family) => String(family.id))));
      if (unknown.length) console.warn(`filter_unknown_categories=${section.id}:${unknown.join('+')}`);
    }
    console.log(`filter=${filter.describe()}`);
  }

  const only = process.env.SECTIONS ? process.env.SECTIONS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  const sections = plan.filter(({ section }) => section.enabled !== false && (filter ? filter.hasSection(section.id) : !only || only.includes(section.id)));
  if (!sections.length) {
    throw new Error(`No enabled sections${filter ? ` matching FILTER ${filter.describe()}` : only ? ` matching ${only.join(',')}` : ''}`);
  }

  const nowIso = new Date().toISOString();
  let totalProducts = 0;
  let totalAlerts = 0;

  let sectionsScanned = 0;
  for (const { section, root, saleNode, families: allFamilies } of sections) {
    if (!root) {
      console.warn(`section=${section.id} missing from the category tree, skipped`);
      continue;
    }
    if (!saleNode) {
      console.log(`section=${section.id} sale=none (no sale node under ${section.treeName || section.id})`);
      continue;
    }
    sectionsScanned += 1;
    const families = filter ? allFamilies.filter((family) => filter.keeps(section.id, String(family.id))) : allFamilies;
    // State items remember the family key, so a filtered run's restock check can stay
    // inside the selected categories instead of alerting on the rest of the sale.
    const selectedKeys = filter ? new Set(families.map((family) => family.key)) : null;
    const rawLimit = process.env.FIRST_RUN_LIMIT?.trim();
    let firstRunLimit;
    if (rawLimit) {
      firstRunLimit = rawLimit.toLowerCase() === 'all' ? 'all' : Number(rawLimit);
      if (firstRunLimit !== 'all' && (!Number.isInteger(firstRunLimit) || firstRunLimit < 0)) {
        throw new Error(`first_run_limit must be a non-negative integer or all, got "${rawLimit}"`);
      }
    } else {
      firstRunLimit = section.firstRunLimit ?? config.firstRunLimit ?? 20;
    }

    const products = [];
    let skipped = 0;
    for (const family of families) {
      const found = await fetchCategory(family);
      if (!found) {
        skipped += 1;
        continue;
      }
      for (const product of found) products.push({ ...product, category: family });
      if (config.delayMs) await sleep(config.delayMs);
    }
    if (skipped > 3) throw new Error(`${skipped} Zara categories failed in ${section.id}; refusing to continue with a partial scan`);
    // The same colour can sit in more than one sale category; keep the first.
    const unique = new Map();
    for (const product of products) if (!unique.has(product.id)) unique.set(product.id, product);
    products.length = 0;
    products.push(...unique.values());
    totalProducts += products.length;
    const filterInfo = filter ? ` filtered_families=${families.map((family) => family.label).join('|')}` : '';
    console.log(`section=${section.id} families=${families.length} skipped=${skipped} products=${products.length}${filterInfo}`);

    const updates = {};
    const candidates = [];
    const hasHistory = Object.keys(state.items).some((key) => key.startsWith(`${section.id}:`));
    const firstRun = forceResend || !hasHistory;

    for (const product of products) {
      if (product.unavailable || !product.id) continue;
      const key = `${section.id}:${product.id}`;
      const previous = state.items[key];
      const { min, high } = thresholdFor(section, product.category);
      const item = {
        ...previous,
        name: product.name,
        color: product.color,
        categoryKey: product.category.key,
        categoryLabel: product.category.label,
        lastSeenDiscount: product.discount,
        lastSeenPrice: product.price,
        lastSeenAt: nowIso,
      };
      updates[key] = item;
      const qualifies = product.discount >= min;
      if (!qualifies) continue;
      if (forceResend || !previous || previous.lastAlertedDiscount == null || product.discount > previous.lastAlertedDiscount) {
        candidates.push({
          product,
          key,
          discount: product.discount,
          category: product.category,
          high: product.discount >= high,
          highThreshold: high,
          tag: forceResend ? 'RESEND' : previous ? 'UP' : 'NEW',
        });
      }
    }

    candidates.sort((a, b) => b.discount - a.discount || a.key.localeCompare(b.key));
    const selected = firstRun && firstRunLimit !== 'all' ? candidates.slice(0, firstRunLimit) : candidates;

    // Sizes cost one small request per item, so only fetch them for what we will send.
    for (let i = selected.length - 1; i >= 0; i -= 1) {
      const detail = await fetchSizes(selected[i].product.id);
      if (!detail) {
        console.warn(`candidate_gone ${selected[i].key}`);
        selected.splice(i, 1);
        continue;
      }
      selected[i].sizes = detail.inStock;
      selected[i].sizesSnapshot = detail.inStock;
      if (config.delayMs) await sleep(config.delayMs);
    }

    // Restock: only items alerted recently, bounded per run.
    const restockAlerts = [];
    if (restock) {
      const windowStart = Date.now() - (config.restockWindowDays ?? 7) * DAY;
      const tracked = Object.entries(state.items)
        .filter(([key, item]) => key.startsWith(`${section.id}:`) && item.lastAlertedAt && Date.parse(item.lastAlertedAt) >= windowStart && Array.isArray(item.sizesInStock))
        .filter(([, item]) => !selectedKeys || selectedKeys.has(item.categoryKey))
        .filter(([key]) => !candidates.some((c) => c.key === key))
        .sort((a, b) => Date.parse(b[1].lastAlertedAt) - Date.parse(a[1].lastAlertedAt))
        .slice(0, config.maxRestockChecks ?? 300);
      for (const [key, item] of tracked) {
        const productId = key.slice(section.id.length + 1);
        const detail = await fetchSizes(productId);
        if (!detail) {
          console.warn(`tracked_gone ${key}`);
          continue;
        }
        const { inStock } = detail;
        const back = inStock.filter((label) => !item.sizesInStock.includes(label));
        if (back.length) {
          const product = products.find((p) => String(p.id) === productId) || {
            id: productId,
            name: item.name || '',
            color: item.color || '',
            price: item.lastSeenPrice || 0,
            oldPrice: 0,
            discount: item.lastSeenDiscount || 0,
            url: '',
          };
          const category = { key: item.categoryKey || 'uncategorised', label: item.categoryLabel || 'Uncategorised' };
          restockAlerts.push({ product, key, discount: item.lastSeenDiscount || 0, category, tag: 'RESTOCK', restockSizes: back, sizes: inStock });
        }
        updates[key] = { ...(updates[key] || item), sizesInStock: inStock };
        if (config.delayMs) await sleep(config.delayMs);
      }
      console.log(`section=${section.id} restock_checked=${tracked.length} restock_found=${restockAlerts.length}`);
    }

    if (firstRun) {
      for (const alert of candidates) {
        const item = updates[alert.key] || {};
        item.lastAlertedDiscount = alert.discount;
        item.lastAlertedPrice = alert.product.price;
        item.lastAlertedAt = nowIso;
        if (alert.sizesSnapshot) item.sizesInStock = alert.sizesSnapshot;
        updates[alert.key] = item;
      }
    }
    console.log(`section=${section.id} matches=${selected.length} first_run=${firstRun}${firstRun ? ` limit=${firstRunLimit}` : ''}`);

    const outgoing = [...selected, ...restockAlerts];
    totalAlerts += outgoing.length;

    if (dryRun) {
      console.log(`dry_run alerts=${outgoing.slice(0, 25).map((a) => `${a.key}:${a.tag}:${a.discount}`).join(',')}`);
      if (outgoing.length) {
        const high = outgoing.filter((a) => a.tag !== 'RESTOCK' && a.high);
        const normal = outgoing.filter((a) => a.tag !== 'RESTOCK' && !a.high);
        const preview = [...batch(high, section, true), ...batch(normal, section, false), ...batch(restockAlerts, section, false)][0];
        console.log(`dry_run preview=${JSON.stringify(preview?.text || '').slice(0, 1200)}`);
        if (restockAlerts.length) console.log(`dry_run restock_preview=${JSON.stringify(batch(restockAlerts, section, false)[0]?.text || '').slice(0, 600)}`);
      }
      state = { version: 1, items: { ...state.items, ...updates } };
      continue;
    }
    if (!outgoing.length) {
      state = { version: 1, items: { ...state.items, ...updates } };
      continue;
    }

    // Send high-priority items first, then the rest, then restocks.
    const high = outgoing.filter((a) => a.tag !== 'RESTOCK' && a.high);
    const normal = outgoing.filter((a) => a.tag !== 'RESTOCK' && !a.high);
    const groups = [...batch(high, section, true), ...batch(normal, section, false), ...batch(restockAlerts, section, false)];
    for (const group of groups) {
      await send(group.text, token, chatId);
      for (const alert of group.alerts) {
        const item = updates[alert.key] || state.items[alert.key] || {};
        if (alert.tag !== 'RESTOCK') {
          item.lastAlertedDiscount = alert.discount;
          item.lastAlertedPrice = alert.product.price;
          item.lastAlertedAt = new Date().toISOString();
        }
        if (alert.sizes) item.sizesInStock = alert.sizes;
        updates[alert.key] = item;
      }
      state = { version: 1, items: { ...state.items, ...updates } };
      await fs.mkdir(path.dirname(statePath), { recursive: true });
      await fs.writeFile(`${statePath}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
      await fs.rename(`${statePath}.tmp`, statePath);
      await sleep(1000);
    }
    console.log(`section=${section.id} telegram_batches=${groups.length}`);
  }

  if (!sectionsScanned) throw new Error('No Zara section had a sale node; the category tree may have changed');
  if (!dryRun) {
    const pruned = { version: 1, items: prune(state, Date.now()) };
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(`${statePath}.tmp`, `${JSON.stringify(pruned, null, 2)}\n`);
    await fs.rename(`${statePath}.tmp`, statePath);
    // Published next to seen.json so the Telegram control panel lists the same
    // categories this run saw, without a second copy of the tree logic anywhere.
    const categoriesPath = path.join(path.dirname(statePath), 'categories.json');
    await fs.writeFile(`${categoriesPath}.tmp`, `${JSON.stringify(categorySnapshot(plan), null, 2)}\n`);
    await fs.rename(`${categoriesPath}.tmp`, categoriesPath);
  }
  console.log(`result=ok products=${totalProducts} alerts=${totalAlerts} dry_run=${dryRun} force_resend=${forceResend}`);
}

main().catch((error) => {
  console.error(`result=failed reason=${String(error.message).replace(/[\r\n]/g, ' ').slice(0, 400)}`);
  process.exitCode = 1;
});
