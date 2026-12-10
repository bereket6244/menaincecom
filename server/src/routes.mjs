import { Router } from 'express';
import { normalizeStorefrontAd } from './storefront-ad.mjs';
import { googleAuthRouter } from './google-auth.mjs';
import { updateGuestlinkShopCredentials } from './guestlink-credentials.mjs';
import { telegramAuthRouter } from './telegram-auth.mjs';
import { emailSignupRouter } from './email-verification.mjs';
import multer from 'multer';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { records, dbRoute, ensureWritablePersistence, persistenceStatus } from './db.mjs';
import {
  signToken, publicUser, hashPassword, verifyPassword,
  requireAuth, requireAdmin, optionalAuth,
} from './auth.mjs';
import { formatOrderMessage, sendTelegram, sendWhatsApp, pushToAdmins } from './notify.mjs';
import {
  isPublicProduct,
  normalizeProductStatus,
  publicProduct,
  telegramProductIdentity,
} from './product-model.mjs';
import {
  createTelegramProductPost,
  deleteTelegramProductPost,
  shouldCreateTelegramPost,
  shouldDeleteTelegramPost,
  shouldUpdateTelegramPost,
  updateTelegramProductPost,
  replaceTelegramProductPost,
} from './product-telegram.mjs';
import { normalizePriceTiers, tieredUnitPrice } from './tiered-pricing.mjs';
import { reconcileDeletedTelegramPost } from './product-telegram-reconcile.mjs';
import { checkTelegramPostPresence } from './telegram-presence.mjs';

import { invalidPrice, materialInput, pricedProduct, validMargin } from './cost-pricing.mjs';
import {
  dashboardCatalog, draftProductFrom, requireIntegrationToken, requireIntegrationWrite, shopCostFromRecipe,
} from './integration.mjs';

const costInputs = () => records.list('cost_inputs');
async function catalogProducts() {
  const [products, inputs] = await Promise.all([records.list('products'), costInputs()]);
  return products.map((product) => pricedProduct(product, inputs));
}

export const api = Router();
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uploadsDir = path.join(serverRoot, 'uploads');

function publicCache(res, seconds = 60) {
  res.set('Cache-Control', `private, max-age=${seconds}, stale-while-revalidate=300`);
}

const STRONG_PASSWORD_MESSAGE =
  'Password must be at least 14 characters and include uppercase, lowercase, a number and a symbol.';

function isStrongAdminPassword(password) {
  return (
    password.length >= 14
    && /[a-z]/.test(password)
    && /[A-Z]/.test(password)
    && /\d/.test(password)
    && /[^A-Za-z0-9]/.test(password)
  );
}

const PHONE_RE = /^\+?\d{9,15}$/;

function normalizePhone(value) {
  return String(value || '').replace(/[\s\-().]/g, '');
}

/**
 * Minimal in-memory rate limiter (per IP, fixed window). Protects the
 * password endpoints from brute force and the public order/upload endpoints
 * from flooding without any extra dependency.
 */
function rateLimit({ windowMs, max, message }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    // Opportunistic cleanup so the map can't grow without bound.
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    }
    const key = req.ip || 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.reset < now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.reset - now) / 1000)));
      return res.status(429).json({ error: 'rate_limited', message });
    }
    next();
  };
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000, max: 20,
  message: 'Too many login attempts. Please try again in a few minutes.',
});
const signupLimiter = rateLimit({
  windowMs: 60 * 60_000, max: 20,
  message: 'Too many accounts created from this connection. Please try again later.',
});
const orderLimiter = rateLimit({
  windowMs: 10 * 60_000, max: 30,
  message: 'Too many orders in a short time. Please wait a moment and try again.',
});

/* ---------------------------------- health --------------------------------- */

api.get('/health', async (req, res) => {
  const version = req.app.get('deployVersion');
  try {
    const persistence = await ensureWritablePersistence();
    res.json({ ok: true, db: persistence.primary === 'mysql', version, ...persistence });
  } catch (err) {
    res.status(503).json({
      ...persistenceStatus(),
      ok: false,
      db: false,
      writable: false,
      error: 'db_unavailable',
      reason: err?.code || err?.name || 'storage_error',
      version,
    });
  }
});

/* ----------------------------------- auth ---------------------------------- */

api.use('/auth/google', googleAuthRouter(loginLimiter));
api.use('/auth/telegram', telegramAuthRouter(loginLimiter));
api.use('/auth/signup', emailSignupRouter(signupLimiter));

api.post('/auth/login', loginLimiter, dbRoute(async (req, res) => {
  const { identifier, password } = req.body || {};
  const norm = String(identifier || '').trim().toLowerCase();
  const user = await records.find('users', (u) => u.identifier === norm);
  // Always run the hash comparison so unknown accounts take the same time as
  // wrong passwords (no user enumeration through timing).
  const valid = await verifyPassword(String(password || ''), user?.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: 'invalid_credentials', message: 'Wrong email/phone or password.' });
  }
  res.json({ token: signToken(user), user: publicUser(user) });
}));

api.get('/auth/me', optionalAuth, dbRoute(async (req, res) => {
  if (!req.auth) return res.status(401).json({ error: 'unauthorized' });
  const user = await records.get('users', req.auth.id);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  res.json({ user: publicUser(user) });
}));

// GuestLink administrators can reset credentials only for an account already linked to GuestLink.
// This endpoint calls GuestLink to verify the admin JWT and resolve the exact shop user ID.
api.patch('/auth/guestlink/accounts/:accountId/credentials', loginLimiter, dbRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const result = await updateGuestlinkShopCredentials({
    accountId: req.params.accountId,
    token,
    username: req.body?.username,
    password: req.body?.password,
  });
  res.status(result.status).json(result.ok ? { ok: true } : { message: result.message });
}));

/* -------------------------------- wishlist -------------------------------- */

api.get('/wishlist', requireAuth, dbRoute(async (req, res) => {
  const items = await records.list('wishlist_items');
  const productIds = items
    .filter((item) => item.userId === req.auth.id)
    .map((item) => item.productId);
  res.json({ productIds: [...new Set(productIds)] });
}));

api.put('/wishlist/:productId', requireAuth, dbRoute(async (req, res) => {
  const product = await records.get('products', req.params.productId);
  if (!product) return res.status(404).json({ error: 'not_found', message: 'Product not found.' });
  const existing = await records.find(
    'wishlist_items',
    (item) => item.userId === req.auth.id && item.productId === product.id
  );
  if (existing) return res.json({ ok: true });
  await records.insert('wishlist_items', { userId: req.auth.id, productId: product.id });
  res.json({ ok: true });
}));

api.delete('/wishlist/:productId', requireAuth, dbRoute(async (req, res) => {
  const existing = await records.find(
    'wishlist_items',
    (item) => item.userId === req.auth.id && item.productId === req.params.productId
  );
  if (existing) await records.remove('wishlist_items', existing.id);
  res.json({ ok: true });
}));

/* ------------------------------- admin users ------------------------------- */

api.get('/admin/users/admins', requireAdmin, dbRoute(async (_req, res) => {
  const users = await records.list('users');
  res.json(users.filter((u) => u.role === 'admin').map(publicUser));
}));

api.post('/admin/users/admins', requireAdmin, dbRoute(async (req, res) => {
  const { identifier, password, name } = req.body || {};
  const norm = String(identifier || '').trim().toLowerCase();
  const cleanName = String(name || '').trim();
  const cleanPassword = String(password || '');

  if (!norm || !cleanName || !cleanPassword) {
    return res.status(400).json({ error: 'bad_request', message: 'Name, email/phone and password are required.' });
  }
  if (!isStrongAdminPassword(cleanPassword)) {
    return res.status(400).json({ error: 'bad_request', message: STRONG_PASSWORD_MESSAGE });
  }
  if (await records.find('users', (u) => u.identifier === norm)) {
    return res.status(409).json({ error: 'exists', message: 'An account with this email/phone already exists.' });
  }

  const user = await records.insert('users', {
    identifier: norm,
    name: cleanName,
    role: 'admin',
    passwordHash: await hashPassword(cleanPassword),
  });
  res.status(201).json({ user: publicUser(user) });
}));

api.post('/admin/users/admins/promote', requireAdmin, dbRoute(async (req, res) => {
  const identifier = String(req.body?.identifier || '').trim().toLowerCase();
  if (!identifier || identifier.length > 190) {
    return res.status(400).json({ error: 'bad_request', message: 'Enter an existing account email or phone.' });
  }
  const user = await records.find('users', (u) => u.identifier === identifier);
  if (!user) return res.status(404).json({ error: 'not_found', message: 'No account was found with that email or phone.' });
  if (user.role === 'admin') return res.status(409).json({ error: 'exists', message: 'This account is already an admin.' });
  const promoted = await records.update('users', user.id, { role: 'admin' });
  res.json({ user: publicUser(promoted) });
}));

api.delete('/admin/users/admins/:id', requireAdmin, dbRoute(async (req, res) => {
  if (req.params.id === req.auth.id) {
    return res.status(400).json({ error: 'bad_request', message: 'You cannot delete your own admin account.' });
  }
  const user = await records.get('users', req.params.id);
  if (!user || user.role !== 'admin') return res.status(404).json({ error: 'not_found' });
  const admins = (await records.list('users')).filter((u) => u.role === 'admin');
  if (admins.length <= 1) {
    return res.status(400).json({ error: 'bad_request', message: 'At least one admin account must remain.' });
  }
  res.json({ ok: await records.remove('users', req.params.id) });
}));

/* ------------------------------ public catalog ----------------------------- */

api.get('/categories', dbRoute(async (_req, res) => {
  publicCache(res);
  const cats = await records.list('categories');
  res.json(cats.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
}));

api.get('/products', dbRoute(async (_req, res) => {
  publicCache(res, 30);
  const products = await catalogProducts();
  res.json(products.filter(isPublicProduct).map(publicProduct));
}));

api.get('/products/:id', optionalAuth, dbRoute(async (req, res) => {
  const stored = await records.get('products', req.params.id);
  const product = stored && pricedProduct(stored, await costInputs());
  if (!product || (!isPublicProduct(product) && req.auth?.role !== 'admin')) {
    return res.status(404).json({ error: 'not_found' });
  }
  res.json(req.auth?.role === 'admin' ? product : publicProduct(product));
}));

api.get('/gallery', dbRoute(async (_req, res) => {
  publicCache(res);
  const items = await records.list('gallery');
  res.json(items.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
}));

api.get('/content/business', dbRoute(async (_req, res) => {
  publicCache(res);
  const doc = await records.find('content', (c) => c.key === 'business');
  res.json(doc || { key: 'business' });
}));

api.get('/complimentary-items', dbRoute(async (_req, res) => {
  publicCache(res);
  const items = await records.list('complimentary_items');
  res.json(items.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
}));

/* ---------------------------------- orders --------------------------------- */

const COMPLIMENTARY_MAX_MULTIPLIER = 2.5;
const COMPLIMENTARY_EXTRA_MAX_QTY = 100000;

function complimentaryForProduct(product, qty, selections = {}) {
  if (!product || product.isAddon) return [];
  const limit = Math.max(0, Math.floor((Number(qty) || 0) * COMPLIMENTARY_MAX_MULTIPLIER));
  if (limit <= 0) return [];
  return (product.complimentaryItems || [])
    .filter((item) => item?.enabled && String(item.name || '').trim() && Number(item.qty) > 0)
    .map((item) => {
      const isMultiplier = item.type === 'multiplier';
      const rawQty = isMultiplier
        ? Math.floor((Number(qty) || 0) * Number(item.qty))
        : Math.floor(Number(item.qty) || 0);
      // Mirrors the client (lib/complimentary.ts): only per-card (multiplier)
      // allowances scale with the order and get capped; a fixed allowance is
      // exactly the number the admin entered.
      const freeQty = isMultiplier ? Math.min(rawQty, limit) : rawQty;
      const name = String(item.name).trim().slice(0, 100);
      const hasSelection = Object.prototype.hasOwnProperty.call(selections, name);
      const selectedQty = hasSelection
        ? Math.min(COMPLIMENTARY_EXTRA_MAX_QTY, Math.max(0, Math.floor(Number(selections[name]) || 0)))
        : 0;
      const extraQty = Math.max(0, selectedQty - freeQty);
      const extraPriceEach = item.extraPriceEach == null ? null : Math.max(0, Number(item.extraPriceEach) || 0);
      return {
        name,
        qty: selectedQty,
        maxQty: freeQty,
        freeQty,
        extraQty,
        extraPriceEach,
        extraTotal: extraPriceEach != null ? extraQty * extraPriceEach : 0,
      };
    })
    .filter((item) => item.freeQty > 0 || item.qty > 0);
}

function resolveComplimentaryProduct(product, universalItems) {
  if (!product) return product;
  const selectedUniversalIds = new Set(product.universalComplimentaryItemIds || []);
  const universal = (universalItems || [])
    .filter((item) => item?.enabled && selectedUniversalIds.has(item.id))
    .map((item) => ({
      id: `universal:${item.id}`,
      enabled: item.enabled,
      name: item.name,
      type: item.type,
      qty: item.qty,
      extraPriceEach: item.extraPriceEach,
    }));

  return {
    ...product,
    complimentaryItems: [...universal, ...(product.complimentaryItems || [])],
  };
}

/**
 * Every order creates or updates a lead so the studio can follow up. Matching
 * is by phone first, then email — a returning customer bumps `orderCount`
 * instead of adding a duplicate row. Orders with no contact details at all
 * (guests who send from their own chat app) leave no lead behind.
 */
async function upsertLead(customer, channel, userId) {
  const phone = customer.phone || '';
  const email = (customer.email || '').toLowerCase();
  if (!phone && !email) return null;

  const existing = await records.find(
    'leads',
    (lead) =>
      (phone && lead.phone === phone)
      || (email && String(lead.email || '').toLowerCase() === email)
  );

  if (existing) {
    return records.update('leads', existing.id, {
      name: customer.name && customer.name !== 'Guest' ? customer.name : existing.name,
      phone: phone || existing.phone,
      email: customer.email || existing.email,
      userId: userId || existing.userId || null,
      source: userId ? 'account' : existing.source || 'guest',
      lastChannel: channel,
      orderCount: Math.max(0, Number(existing.orderCount) || 0) + 1,
    });
  }

  return records.insert('leads', {
    name: customer.name || 'Guest',
    phone,
    email: customer.email || '',
    userId: userId || null,
    source: userId ? 'account' : 'guest',
    lastChannel: channel,
    orderCount: 1,
  });
}

api.post('/orders', orderLimiter, optionalAuth, dbRoute(async (req, res) => {
  const { items: rawItems, customer, channel, note } = req.body || {};
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 60) {
    return res.status(400).json({ error: 'bad_request', message: 'Order has no items (or too many).' });
  }
  // Credentials are optional — guests check out straight to chat. Contact
  // details are attached automatically for signed-in customers.
  const phone = normalizePhone(customer?.phone);
  if (phone && !PHONE_RE.test(phone)) {
    return res.status(400).json({ error: 'bad_request', message: 'Please enter a valid phone number, e.g. 09… or +2519…' });
  }
  if (!['whatsapp', 'telegram', 'sms'].includes(channel)) {
    return res.status(400).json({ error: 'bad_request', message: 'Invalid channel.' });
  }

  const [allProducts, universalComplimentaryItems] = await Promise.all([
    catalogProducts(),
    records.list('complimentary_items'),
  ]);
  const products = allProducts.filter(isPublicProduct);
  const productById = new Map(products.map((p) => [p.id, resolveComplimentaryProduct(p, universalComplimentaryItems)]));

  // Prices always come from the catalog — never trust amounts sent by the browser.
  for (const raw of rawItems) {
    const product = productById.get(String(raw?.productId || ''));
    if (!product) return res.status(400).json({ message: 'An item is unavailable. Remove it before ordering.' });
    const qty = Math.min(100000, Math.max(1, Math.floor(Number(raw?.qty)) || 1));
    const maxOrderQty = cleanMaxOrderQty(product.maxOrderQty);
    if (maxOrderQty && qty > maxOrderQty) {
      return res.status(400).json({
        error: 'quantity_limit_exceeded',
        message: `${product.name} is limited to ${maxOrderQty.toLocaleString('en-US')} item(s). Please lower the quantity before ordering.`,
      });
    }
  }

  const items = rawItems
    .map((raw) => {
      const product = productById.get(String(raw?.productId || ''));
      const qty = Math.min(100000, Math.max(1, Math.floor(Number(raw?.qty)) || 1));
      const variantSelections = Object.fromEntries(
        Object.entries(raw?.variantSelections || {})
          .filter(([k, v]) => typeof k === 'string' && typeof v === 'string')
          .slice(0, 12)
      );
      const base = { qty, note: raw?.note ? String(raw.note).slice(0, 500) : '', variantSelections };
      if (!product) return null;
      const complimentarySelections = Object.fromEntries(
        (Array.isArray(raw?.complimentaryItems) ? raw.complimentaryItems : [])
          .filter((item) => item && typeof item.name === 'string')
          .map((item) => [String(item.name).trim().slice(0, 100), Number(item.qty)])
      );
      const priceEach = product.pricingMode === 'tiered'
        ? tieredUnitPrice(product.priceTiers, qty)
        : product.pricingMode !== 'quote' && product.price != null ? Number(product.price) : null;
      if (raw.expectedPriceEach !== undefined && raw.expectedPriceEach !== priceEach) {
        throw Object.assign(new Error('The price changed. Refresh your cart and review the new total.'), { status: 409 });
      }
      return {
        ...base,
        productId: product.id,
        name: product.name,
        photo: product.photos?.[0] || '',
        isAddon: !!product.isAddon,
        pricingMode: product.pricingMode,
        priceEach,
        priceTiers: product.pricingMode === 'tiered' ? normalizePriceTiers(product.priceTiers) : [],
        complimentaryItems: complimentaryForProduct(product, qty, complimentarySelections),
      };
    })
    .filter(Boolean);

  if (items.length === 0) {
    return res.status(400).json({ error: 'bad_request', message: 'The items in your order are no longer available.' });
  }

  const priced = items.filter((i) => i.priceEach != null);
  const extraTotal = items.reduce(
    (sum, item) => sum + (item.complimentaryItems || []).reduce((sub, freeItem) => sub + (Number(freeItem.extraTotal) || 0), 0),
    0
  );
  const estimatedTotal = priced.length || extraTotal > 0
    ? Math.round(priced.reduce((sum, i) => sum + Math.round(i.priceEach * i.qty * 100) / 100, extraTotal) * 100) / 100
    : null;

  const orderCustomer = {
    name: customer?.name ? String(customer.name).trim().slice(0, 100) : 'Guest',
    phone,
    email: customer?.email ? String(customer.email).trim().slice(0, 254) : '',
  };

  const order = await records.insert('orders', {
    items,
    customer: orderCustomer,
    channel,
    note: note ? String(note).slice(0, 1000) : '',
    estimatedTotal,
    status: 'new',
    userId: req.auth?.id || null,
  });

  // A lead is a nice-to-have; never fail a saved order over it.
  await upsertLead(orderCustomer, channel, req.auth?.id || null).catch((err) =>
    console.error('[leads] upsert error:', err)
  );

  // Outbound delivery + admin push run in the background; the customer gets
  // an immediate confirmation once the order is safely in the database.
  // SMS orders reach the studio over Telegram — there is no outbound SMS
  // gateway, and the customer's own SMS app carries the copy they send.
  const message = formatOrderMessage(order);
  const deliver = channel === 'whatsapp' ? sendWhatsApp(message) : sendTelegram(message);
  deliver.catch((err) => console.error(`[${channel}] delivery error:`, err));
  pushToAdmins({
    title: 'New order - Mena Inc',
    body: `${order.customer.name}${order.customer.phone ? ` (${order.customer.phone})` : ''} via ${channel} — ${items.length} item(s)`,
    url: '/admin',
  }).catch((err) => console.error('[push] error:', err));

  // The client builds the WhatsApp/Telegram message from this sanitized order,
  // so the forwarded summary always matches catalog prices.
  res.json({ ok: true, id: order.id, order });
}));

/* ------------------------------- admin: CRUD -------------------------------- */

function crud(collection) {
  const r = Router();
  r.get('/', requireAdmin, dbRoute(async (_req, res) => res.json(await records.list(collection))));
  r.post('/', requireAdmin, dbRoute(async (req, res) => res.json(await records.insert(collection, req.body))));
  r.put('/:id', requireAdmin, dbRoute(async (req, res) => {
    const doc = await records.update(collection, req.params.id, req.body);
    if (!doc) return res.status(404).json({ error: 'not_found' });
    res.json(doc);
  }));
  r.delete('/:id', requireAdmin, dbRoute(async (req, res) => {
    res.json({ ok: await records.remove(collection, req.params.id) });
  }));
  return r;
}

// Deleting a product soft-deletes it (see DELETE below) so it stays restorable
// and Telegram re-imports do not resurrect it. Deleted products are hidden from
// the admin list; products merely archived by hand still show.
api.get('/admin/products', requireAdmin, dbRoute(async (_req, res) => {
  const products = await catalogProducts();
  res.json(products.filter((product) => !product.deletedAt));
}));

const cleanKey = (value) => String(value || '').trim().toLowerCase();

function cleanVariantGroups(groups) {
  return (Array.isArray(groups) ? groups : [])
    .map((group) => ({
      ...group,
      name: String(group?.name || '').trim(),
      options: (Array.isArray(group?.options) ? group.options : [])
        .map((option) => ({ ...option, label: String(option?.label || '').trim() }))
        .filter((option) => option.label),
    }))
    .filter((group) => group.name && group.options.length > 0);
}

function mergeVariantGroups(existing, incoming) {
  const groups = cleanVariantGroups(existing);
  for (const group of cleanVariantGroups(incoming)) {
    const groupKey = cleanKey(group.name);
    const target = groups.find((item) => cleanKey(item.name) === groupKey);
    if (!target) {
      groups.push(group);
      continue;
    }
    const optionKeys = new Set(target.options.map((option) => cleanKey(option.label)));
    for (const option of group.options) {
      const optionKey = cleanKey(option.label);
      if (!optionKeys.has(optionKey)) {
        target.options.push(option);
        optionKeys.add(optionKey);
      }
    }
  }
  return groups;
}

function cleanComplimentaryItems(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => {
      const type = item?.type === 'multiplier' ? 'multiplier' : 'fixed';
      return {
        id: String(item?.id || crypto.randomUUID()),
        enabled: !!item?.enabled,
        name: String(item?.name || '').trim(),
        type,
        qty: type === 'multiplier'
          ? Math.min(COMPLIMENTARY_MAX_MULTIPLIER, Math.max(0.01, Number(item?.qty) || 1))
          : Math.max(1, Math.floor(Number(item?.qty) || 1)),
        extraPriceEach: Math.max(0, Number(item?.extraPriceEach) || 0),
      };
    })
    .filter((item) => item.name);
}

function mergeByIdentity(existing, incoming, identity) {
  const merged = [...(Array.isArray(existing) ? existing : [])];
  const keys = new Set(merged.map(identity).filter(Boolean));
  for (const item of incoming) {
    const key = identity(item);
    if (!key || keys.has(key)) continue;
    merged.push(item);
    keys.add(key);
  }
  return merged;
}

function cleanIdList(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean))];
}

function cleanCategoryIds(value, fallback) {
  const ids = cleanIdList(value);
  const legacy = String(fallback || '').trim();
  return ids.length ? ids : legacy ? [legacy] : [];
}

function cleanMaxOrderQty(value) {
  const limit = Math.floor(Number(value) || 0);
  return limit > 0 ? Math.min(100000, limit) : null;
}

function cleanProductInput(input, { includeDefaultLimit = false } = {}) {
  const next = { ...input };
  if (next.priceTiers != null) {
    if (!Array.isArray(next.priceTiers) || next.priceTiers.some((tier) =>
      !Number.isSafeInteger(tier?.minQty) || tier.minQty < 1 || !Number.isFinite(tier.priceEach)
      || tier.priceEach <= 0 || Math.abs(tier.priceEach * 100 - Math.round(tier.priceEach * 100)) > 0.000001)
      || new Set(next.priceTiers.map(t => t.minQty)).size !== next.priceTiers.length)
      invalidPrice('Enter unique whole quantity thresholds and positive ETB rates with up to two decimals.');
  }
  if (includeDefaultLimit || Object.prototype.hasOwnProperty.call(next, 'maxOrderQty')) {
    next.maxOrderQty = cleanMaxOrderQty(next.maxOrderQty);
  }
  return next;
}

function telegramErrorPatch(error) {
  return {
    ...error?.telegramPatch,
    telegramSyncStatus: 'error',
    telegramSyncError: error?.telegram || {
      message: error?.message || 'Telegram product synchronization failed.',
      code: error?.code || null,
    },
    telegramLastSyncedAt: new Date().toISOString(),
  };
}

async function resolveTelegramProduct(product) {
  const universalComplimentaryItems = await records.list('complimentary_items');
  product = pricedProduct(product, await costInputs());
  return resolveComplimentaryProduct(product, universalComplimentaryItems);
}

async function syncProductPublicationTransition(previous, next) {
  if (shouldUpdateTelegramPost(previous, next)) {
    try {
      const patch = await updateTelegramProductPost(await resolveTelegramProduct(next), {
        persist: (patch) => records.update('products', next.id, patch),
      });
      return await records.update('products', next.id, patch) || { ...next, ...patch };
    } catch (error) {
      const patch = telegramErrorPatch(error);
      console.error('[telegram] product edit sync failed:', patch.telegramSyncError.message);
      return await records.update('products', next.id, patch) || { ...next, ...patch };
    }
  }

  if (shouldCreateTelegramPost(previous, next)) {
    try {
      const patch = await createTelegramProductPost(await resolveTelegramProduct(next));
      return await records.update('products', next.id, { ...patch, telegramDeletedAt: null }) || { ...next, ...patch };
    } catch (error) {
      console.error('[telegram] product publish sync failed:', error.message);
      const patch = telegramErrorPatch(error);
      return await records.update('products', next.id, patch) || { ...next, ...patch };
    }
  }

  if (normalizeProductStatus(previous?.status) === 'published' && normalizeProductStatus(next?.status) !== 'published' && shouldDeleteTelegramPost(previous)) {
    try {
      const patch = await deleteTelegramProductPost(previous);
      return await records.update('products', next.id, patch) || { ...next, ...patch };
    } catch (error) {
      console.error('[telegram] product unpublish sync failed:', error.message);
      const patch = telegramErrorPatch(error);
      return await records.update('products', next.id, patch) || { ...next, ...patch };
    }
  }

  return next;
}

function applyProductBulkPatch(product, body) {
  const patch = {};
  const set = body?.set && typeof body.set === 'object' ? body.set : {};
  if (set.status !== undefined) patch.status = normalizeProductStatus(set.status);
  if (set.categoryIds !== undefined || set.categoryId !== undefined) {
    const categoryIds = cleanCategoryIds(set.categoryIds, set.categoryId);
    patch.categoryIds = categoryIds;
    patch.categoryId = categoryIds[0] || '';
  }
  if (set.featured !== undefined) patch.featured = !!set.featured;
  if (set.isAddon !== undefined) {
    patch.isAddon = !!set.isAddon;
    if (patch.isAddon) {
      patch.categoryId = '';
      patch.categoryIds = [];
      patch.complimentaryItems = [];
      patch.universalComplimentaryItemIds = [];
      patch.suggestedAddonIds = [];
    }
  }
  if (set.pricingMode !== undefined || set.price !== undefined) {
    if (!product.cost && product.pricingMode !== 'tiered') {
      if (!Number.isFinite(set.price) || set.price <= 0) invalidPrice('Enter a positive exact price.');
      patch.pricingMode = 'exact';
      patch.price = set.price;
    }
  }
  if (set.maxOrderQty !== undefined) patch.maxOrderQty = cleanMaxOrderQty(set.maxOrderQty);

  const variants = body?.variants;
  if (variants?.mode === 'replace') patch.variants = cleanVariantGroups(variants.groups);
  if (variants?.mode === 'add') patch.variants = mergeVariantGroups(product.variants, variants.groups);

  if (!patch.isAddon && !product.isAddon) {
    const complimentaryItems = body?.complimentaryItems;
    if (complimentaryItems?.mode === 'replace') {
      patch.complimentaryItems = cleanComplimentaryItems(complimentaryItems.items);
    }
    if (complimentaryItems?.mode === 'add') {
      patch.complimentaryItems = mergeByIdentity(
        cleanComplimentaryItems(product.complimentaryItems),
        cleanComplimentaryItems(complimentaryItems.items),
        (item) => cleanKey(item.id) || cleanKey(item.name)
      );
    }

    const universal = body?.universalComplimentaryItemIds;
    if (universal?.mode === 'replace') patch.universalComplimentaryItemIds = cleanIdList(universal.ids);
    if (universal?.mode === 'add') {
      patch.universalComplimentaryItemIds = cleanIdList([...(product.universalComplimentaryItemIds || []), ...cleanIdList(universal.ids)]);
    }

    const addons = body?.suggestedAddonIds;
    if (addons?.mode === 'replace') patch.suggestedAddonIds = cleanIdList(addons.ids);
    if (addons?.mode === 'add') {
      patch.suggestedAddonIds = cleanIdList([...(product.suggestedAddonIds || []), ...cleanIdList(addons.ids)]);
    }
  }

  return patch;
}

async function marginChoices() {
  const saved = await records.list('cost_margins');
  return [...new Set([25, 10, 5, ...saved.map(row => row.percent)])].sort((a, b) => b - a);
}

api.get('/admin/cost-margins', requireAdmin, dbRoute(async (_req, res) => res.json(await marginChoices())));
api.post('/admin/cost-margins', requireAdmin, dbRoute(async (req, res) => {
  const percent = req.body?.percent;
  if (!validMargin(percent)) invalidPrice('Margin percentage must be a finite number of zero or more.');
  const choices = await marginChoices();
  if (!choices.includes(percent)) await records.insert('cost_margins', { percent });
  res.json(await marginChoices());
}));

async function priceForSave(input, previous = null) {
  const { price, pricingMode, priceTiers, cost } = pricedProduct(input, await costInputs(), previous);
  if (price == null && normalizeProductStatus(input.status) === 'published') invalidPrice('Enter an exact selling price before publishing.');
  return { price, pricingMode, priceTiers, ...(cost && { cost }) };
}

// Read-only catalog with costs for the operations dashboard (server-to-server).
api.get('/integration/catalog', requireIntegrationToken, dbRoute(async (_req, res) => {
  const [products, inputs] = await Promise.all([catalogProducts(), costInputs()]);
  res.set('Cache-Control', 'no-store');
  res.json(dashboardCatalog(products, inputs));
}));

// Dashboard: turn a variation into its own shop item (a draft), or add an item
// sold only in person (hidden = archived). Either way nothing is published or
// posted to Telegram from here.
api.post('/integration/products', requireIntegrationWrite, dbRoute(async (req, res) => {
  const { name, recipe, baseProductId, variationId, actor, hidden } = req.body || {};
  const inputs = await costInputs();
  const cost = shopCostFromRecipe(recipe, inputs);
  const cleanName = String(name || '').trim().toLowerCase();
  const duplicate = (await records.list('products')).find((p) => !p.deletedAt && String(p.name || '').trim().toLowerCase() === cleanName);
  if (duplicate) return res.status(409).json({ error: 'duplicate', message: `The shop already has "${duplicate.name}".`, id: duplicate.id });
  const base = baseProductId ? await records.get('products', String(baseProductId)) : null;
  const input = cleanProductInput(draftProductFrom({ name, base: base?.deletedAt ? null : base, cost, actor, variationId, hidden: hidden === true }), { includeDefaultLimit: true });
  Object.assign(input, await priceForSave(input));
  const product = await records.insert('products', { ...input, contentVersion: 1 });
  res.status(201).json(pricedProduct(product, inputs));
}));

// Dashboard: change a product's recipe for the whole shop. The website price
// follows the recipe, and a published product's Telegram post is edited in
// place, exactly as when the recipe is changed in the shop admin.
api.put('/integration/products/:id/recipe', requireIntegrationWrite, dbRoute(async (req, res) => {
  const existing = await records.get('products', req.params.id);
  if (!existing || existing.deletedAt) return res.status(404).json({ error: 'not_found', message: 'That shop item no longer exists.' });
  const cost = shopCostFromRecipe(req.body?.recipe, await costInputs());
  const nextVersion = Math.max(1, Number(existing.contentVersion) || 1) + 1;
  const doc = await records.update('products', existing.id, {
    ...await priceForSave({ ...existing, cost }, existing),
    contentVersion: nextVersion,
    lastCostEdit: { source: 'dashboard', by: String(req.body?.actor || '').slice(0, 100) || null, at: new Date().toISOString() },
  });
  const synced = await syncProductPublicationTransition(existing, doc);
  res.json({ previousPrice: existing.price ?? null, product: pricedProduct(synced, await costInputs()) });
}));

api.get('/admin/cost-inputs', requireAdmin, dbRoute(async (_req, res) => res.json(await costInputs())));
api.delete('/admin/cost-inputs/:id', requireAdmin, dbRoute(async (req, res) => {
  const input = await records.get('cost_inputs', req.params.id);
  if (!input) return res.status(404).json({ message: 'Material no longer exists.' });
  const usedBy = (await records.list('products')).filter(p => p.cost?.items?.some(row => row.inputId === input.id));
  if (usedBy.length) return res.status(409).json({ message: 'This material is used by ' + usedBy.map(p => p.name).join(', ') + '. Remove it from those product recipes first (including archived products).' });
  res.json({ ok: await records.remove('cost_inputs', input.id) });
}));
api.post('/admin/cost-inputs', requireAdmin, dbRoute(async (req, res) => {
  const existing = req.body.id ? await records.get('cost_inputs', req.body.id) : null;
  if (req.body.id && !existing) return res.status(404).json({ message: 'Cost input no longer exists.' });
  const input = materialInput(req.body, existing);
  if (req.body.id) {
    const inputs = (await costInputs()).map(i => i.id === req.body.id ? { ...i, ...input } : i);
    for (const p of await records.list('products')) {
      const rows = p.cost?.items.filter(i => i.inputId === req.body.id) || [];
      for (const row of rows) {
        if (row.optionId && !input.options.some(option => option.id === row.optionId))
          invalidPrice('An option you removed is used by ' + p.name + '. Change its product recipe first.');
      }
      if (rows.length) pricedProduct(p, inputs);
    }
  }
  const doc = req.body.id ? await records.update('cost_inputs', req.body.id, input) : await records.insert('cost_inputs', input);
  if (!doc) return res.status(404).json({ message: 'Cost input no longer exists.' });
  if (req.body.id) {
    const affected = (await catalogProducts()).filter(p => !p.deletedAt && p.cost?.items.some(i => i.inputId === doc.id));
    for (const p of affected) {
      if (!shouldUpdateTelegramPost(p, { ...p, contentVersion: (p.contentVersion || 1) + 1 })) continue;
      const next = await records.update('products', p.id, { contentVersion: (p.contentVersion || 1) + 1 });
      await syncProductPublicationTransition(p, next);
    }
  }
  res.json(doc);
}));

api.patch('/admin/products/bulk', requireAdmin, dbRoute(async (req, res) => {
  const ids = cleanIdList(req.body?.ids).slice(0, 200);
  if (!ids.length) return res.status(400).json({ error: 'bad_request', message: 'Choose at least one product.' });
  const updated = [];
  for (const id of ids) {
    const existing = await records.get('products', id);
    if (!existing || existing.deletedAt) continue;
    const patch = applyProductBulkPatch(existing, req.body);
    if (Object.keys(patch).length === 0) continue;
    if (patch.status === 'published' || patch.price !== undefined) {
      Object.assign(patch, await priceForSave({ ...existing, ...patch }, existing));
    }
    const doc = await records.update('products', id, {
      ...patch,
      contentVersion: Math.max(1, Number(existing.contentVersion) || 1) + 1,
    });
    if (doc) updated.push(await syncProductPublicationTransition(existing, doc));
  }
  res.json({
    ok: true,
    updated: updated.length,
    products: updated,
  });
}));

api.post('/admin/products', requireAdmin, dbRoute(async (req, res) => {
  const input = cleanProductInput(
    { ...req.body, status: normalizeProductStatus(req.body?.status) },
    { includeDefaultLimit: true }
  );
  Object.assign(input, await priceForSave(input));
  const identity = telegramProductIdentity(input);
  if (identity) {
    const existing = await records.find('products', (product) => telegramProductIdentity(product) === identity);
    if (existing) return res.json({ ...existing, importAction: 'skipped_existing' });
  }
  const product = await records.insert('products', {
    ...input,
    contentVersion: Math.max(1, Number(input.contentVersion) || 1),
  });
  res.status(201).json(await syncProductPublicationTransition(null, product));
}));

api.post('/admin/products/:id/telegram/reconcile', requireAdmin, dbRoute(async (req, res) => {
  if (process.env.TELEGRAM_SYNC_ENABLED !== 'true') {
    return res.status(409).json({ status: 'blocked', reason: 'telegram_sync_disabled', message: 'Telegram product synchronization is disabled.' });
  }
  const result = await reconcileDeletedTelegramPost(req.params.id, {
    resolve: resolveTelegramProduct,
    releaseStaleClaim: req.body?.releaseStaleClaim === true,
  });
  res.status(result.status === 'not_found' ? 404 : result.status === 'blocked' ? 409 : 200)
    .json(result.status === 'blocked' ? { ...result, message: result.message || `Telegram reconciliation needs review: ${result.reason}.` } : result);
}));

api.post('/admin/products/:id/telegram/check', requireAdmin, dbRoute(async (req, res) => {
  const product = await records.get('products', req.params.id);
  if (!product) return res.status(404).json({ error: 'not_found' });
  const presence = await checkTelegramPostPresence(product);
  res.json({ status: presence.state, reason: presence.reason, present: presence.present || [], absent: presence.absent || [] });
}));

api.post('/admin/products/:id/telegram/replace', requireAdmin, dbRoute(async (req, res) => {
  if (process.env.TELEGRAM_SYNC_ENABLED !== 'true') {
    return res.status(409).json({ status: 'blocked', reason: 'telegram_sync_disabled', message: 'Telegram product synchronization is disabled.' });
  }
  const product = await records.get('products', req.params.id);
  if (!product) return res.status(404).json({ error: 'not_found' });
  if (normalizeProductStatus(product.status) !== 'published' || !product.telegramMessageId) {
    return res.status(409).json({ status: 'blocked', reason: 'no_linked_published_post', message: 'This product has no linked published Telegram post to replace.' });
  }
  try {
    const resolved = await resolveTelegramProduct(product);
    const replacement = await replaceTelegramProductPost(resolved, (patch) => records.update('products', product.id, patch));
    res.json({ ...replacement, status: 'replaced' });
  } catch (error) {
    const patch = telegramErrorPatch(error);
    await records.update('products', product.id, patch);
    throw error;
  }
}));

api.put('/admin/products/:id', requireAdmin, dbRoute(async (req, res) => {
  const existing = await records.get('products', req.params.id);
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const nextVersion = Math.max(1, Number(existing.contentVersion) || 1) + 1;
  const body = cleanProductInput(req.body);
  const input = {
    ...existing,
    ...body,
    status: normalizeProductStatus(req.body?.status ?? existing.status),
    contentVersion: nextVersion,
  };
  const doc = await records.update('products', req.params.id, {
    ...body,
    ...await priceForSave(input, existing),
    status: input.status,
    contentVersion: nextVersion,
  });
  res.json(await syncProductPublicationTransition(existing, doc));
}));

api.delete('/admin/products/:id', requireAdmin, dbRoute(async (req, res) => {
  const existing = await records.get('products', req.params.id);
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const doc = await records.update('products', req.params.id, {
    status: 'archived',
    deletedAt: new Date().toISOString(),
    contentVersion: Math.max(1, Number(existing.contentVersion) || 1) + 1,
  });
  res.json({ ok: true, product: await syncProductPublicationTransition(existing, doc) });
}));

api.post('/admin/products/:id/restore', requireAdmin, dbRoute(async (req, res) => {
  const existing = await records.get('products', req.params.id);
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const status = normalizeProductStatus(req.body?.status || 'draft');
  const doc = await records.update('products', req.params.id, {
    ...await priceForSave({ ...existing, status }, existing),
    status,
    deletedAt: null,
    contentVersion: Math.max(1, Number(existing.contentVersion) || 1) + 1,
  });
  res.json(await syncProductPublicationTransition(existing, doc));
}));
api.use('/admin/complimentary-items', crud('complimentary_items'));
api.use('/admin/categories', crud('categories'));
api.use('/admin/gallery', crud('gallery'));

api.get('/admin/orders', requireAdmin, dbRoute(async (_req, res) => {
  res.json(await records.list('orders'));
}));

api.put('/admin/orders/:id', requireAdmin, dbRoute(async (req, res) => {
  const { status } = req.body || {};
  if (!['new', 'contacted', 'closed'].includes(status)) {
    return res.status(400).json({ error: 'bad_request', message: 'Invalid status.' });
  }
  const doc = await records.update('orders', req.params.id, { status });
  if (!doc) return res.status(404).json({ error: 'not_found' });
  res.json(doc);
}));

api.get('/admin/leads', requireAdmin, dbRoute(async (_req, res) => {
  const [leads, users] = await Promise.all([records.list('leads'), records.list('users')]);
  // Account holders who have not ordered yet still count as leads. An account
  // that has ordered is already represented by its lead row (matched on phone,
  // email or user id), so it must not be listed twice.
  const leadPhones = new Set(leads.map((l) => l.phone).filter(Boolean));
  const leadEmails = new Set(leads.map((l) => String(l.email || '').toLowerCase()).filter(Boolean));
  const leadUserIds = new Set(leads.map((l) => l.userId).filter(Boolean));
  const accountLeads = users
    .filter((u) => {
      if (u.role !== 'customer' || leadUserIds.has(u.id)) return false;
      const identifier = String(u.identifier || '');
      return !leadPhones.has(identifier) && !leadEmails.has(identifier.toLowerCase());
    })
    .map((u) => ({
      id: `user-${u.id}`,
      name: u.name,
      phone: u.identifier.includes('@') ? '' : u.identifier,
      email: u.identifier.includes('@') ? u.identifier : '',
      source: 'account',
      orderCount: 0,
      createdAt: u.createdAt,
    }));
  res.json([...leads, ...accountLeads]);
}));

api.put('/admin/content/business', requireAdmin, dbRoute(async (req, res) => {
  if (Object.hasOwn(req.body, 'storefrontAd')) {
    try { req.body.storefrontAd = normalizeStorefrontAd(req.body.storefrontAd); }
    catch (error) { return res.status(400).json({ error: 'invalid_ad', message: error.message }); }
  }
  const existing = await records.find('content', (c) => c.key === 'business');
  const doc = existing
    ? await records.update('content', existing.id, { ...req.body, key: 'business' })
    : await records.insert('content', { ...req.body, key: 'business' });
  res.json(doc);
}));

/* --------------------------------- uploads --------------------------------- */

// Raster images only. SVG is deliberately excluded: an uploaded SVG served
// from /uploads executes scripts in the visitor's browser (stored XSS).
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);
const IMAGE_MIME_RE = /^image\/(jpeg|png|webp|gif|avif)$/;

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadsDir,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${IMAGE_EXTENSIONS.has(ext) ? ext : '.jpg'}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024, files: 12 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (IMAGE_MIME_RE.test(file.mimetype) && (ext === '' || IMAGE_EXTENSIONS.has(ext))) {
      cb(null, true);
      return;
    }
    cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
  },
});

api.post('/admin/upload', requireAdmin, upload.array('files', 12), (req, res) => {
  res.json({ urls: (req.files || []).map((f) => `/uploads/${f.filename}`) });
});

/* -------------------------------- web push ---------------------------------- */

api.get('/admin/push/key', requireAdmin, (_req, res) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY || '' });
});

api.post('/admin/push/subscribe', requireAdmin, dbRoute(async (req, res) => {
  const { subscription } = req.body || {};
  if (!subscription?.endpoint) return res.status(400).json({ error: 'bad_request' });
  const existing = await records.find('push_subscriptions', (s) => s.subscription?.endpoint === subscription.endpoint);
  if (!existing) await records.insert('push_subscriptions', { subscription, userId: req.auth.id });
  res.json({ ok: true });
}));

