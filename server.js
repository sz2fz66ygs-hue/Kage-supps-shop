import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { randomUUID, createHmac, createHash, scryptSync, timingSafeEqual, randomBytes, randomInt } from "crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import TelegramBot from "node-telegram-bot-api";

/**
 * Promotions Manager + price overrides for the Kage Telegram shop bot.
 *
 * Drop this next to server.js and wire the hooks in INTEGRATION.md.
 *
 * What this adds (admin-only, persisted in SQLite):
 * - View product IDs (already in the bot; this module can render the same list)
 * - Create / edit / pause / delete promotions
 * - Change a product's selling price without editing products.json
 * - Server-side promo calculation at checkout
 * - Conflict protection: a product can only sit in one ACTIVE promotion
 *
 * Promotion types:
 * - percent: X% off each eligible unit (requiredQuantity defaults to 1)
 * - fixed_amount: £X off each eligible unit
 * - fixed_bundle: N eligible units for a fixed bundle price
 *   (repeats for each complete bundle; leftover units stay full price)
 *
 * RT40 is not in the current bot. It is not an affiliate code and it is
 * not the store-wide WEEKEND10 promo. Create it from the manager if you
 * want a 40% code-style offer — or use type "percent" and discount 40
 * on the product IDs that should get it. This module does not invent RT40.
 */

function initPromotions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS promotions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS price_overrides (
      product_id INTEGER PRIMARY KEY,
      price_pence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const insertPromotionStmt = db.prepare(`
    INSERT INTO promotions (json) VALUES (?)
  `);

  const updatePromotionStmt = db.prepare(`
    UPDATE promotions SET json = ? WHERE id = ?
  `);

  const deletePromotionStmt = db.prepare(`
    DELETE FROM promotions WHERE id = ?
  `);

  const upsertPriceStmt = db.prepare(`
    INSERT INTO price_overrides (product_id, price_pence, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(product_id)
    DO UPDATE SET
      price_pence = excluded.price_pence,
      updated_at = excluded.updated_at
  `);

  const deletePriceStmt = db.prepare(`
    DELETE FROM price_overrides WHERE product_id = ?
  `);

  const getPriceStmt = db.prepare(`
    SELECT price_pence FROM price_overrides WHERE product_id = ?
  `);

  function loadPromotions() {
    return db.prepare(`SELECT id, json FROM promotions ORDER BY id`).all()
      .map(row => {
        try {
          const promo = JSON.parse(row.json);
          promo.id = Number(row.id);
          return promo;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  function savePromotion(promo) {
    const payload = JSON.stringify({
      ...promo,
      id: undefined
    });

    if (promo.id) {
      updatePromotionStmt.run(payload, Number(promo.id));
      return Number(promo.id);
    }

    const result = insertPromotionStmt.run(payload);
    return Number(result.lastInsertRowid);
  }

  function getPromotion(id) {
    return loadPromotions().find(promo => promo.id === Number(id)) || null;
  }

  function getPriceOverride(productId) {
    const row = getPriceStmt.get(Number(productId));
    if (!row) return null;
    const price = Number(row.price_pence);
    return Number.isInteger(price) && price >= 0 ? price : null;
  }

  function setPriceOverride(productId, pricePence) {
    upsertPriceStmt.run(
      Number(productId),
      Number(pricePence),
      new Date().toISOString()
    );
  }

  function clearPriceOverride(productId) {
    deletePriceStmt.run(Number(productId));
  }

  function deletePromotion(id) {
    deletePromotionStmt.run(Number(id));
  }

  return {
    loadPromotions,
    savePromotion,
    getPromotion,
    deletePromotion,
    getPriceOverride,
    setPriceOverride,
    clearPriceOverride
  };
}

function getEffectivePricePence(product, getPriceOverride) {
  const override = getPriceOverride(Number(product.id));
  if (override !== null) return override;
  return Number(product.pricePence);
}

/**
 * Apply active promotions to priced line items.
 * lineItems: [{ id, name, quantity, pricePence }]
 * Returns discount plus a breakdown. Does not mutate input.
 *
 * Bundle rule: only complete bundles are discounted.
 * Percent / fixed_amount: every eligible unit is discounted.
 * One product, one active promo — guaranteed by conflict checks —
 * so discounts are summed, never stacked on the same unit.
 */
// Words an admin can use instead of product IDs when creating a promotion.
// Matching by category keeps promotions working when product IDs change.
function productIdsForCategoryWord(word) {
  const w = String(word || "").trim().toLowerCase();
  const matches = product => {
    const category = String(product.category || "").toLowerCase();
    if (w === "all") return true;
    if (w === "pouches" || w === "pouch") return category === "research compounds" || /pouch/i.test(`${product.name} ${product.subtitle || ""}`);
    if (w === "peps" || w === "peptides" || w === "peptide") return category === "peps" && product.section !== "Supplies";
    if (w === "orals" || w === "oral") return category === "orals";
    if (w === "oils" || w === "oil") return category === "oils";
    if (w === "pharma") return category === "pharma";
    return false;
  };
  return [...productsById.values()].filter(matches).map(product => Number(product.id));
}

const CATEGORY_WORDS = ["all", "pouches", "pouch", "peps", "peptides", "peptide", "orals", "oral", "oils", "oil", "pharma"];

function calculatePromotionDiscount(lineItems, promotions, telegramId) {
  const active = (promotions || []).filter(promo => promo.active);
  const applied = [];
  let promotionDiscountPence = 0;

  for (const promo of active) {
    const eligibleIds = new Set((promo.productIds || []).map(Number));
    const promoCats = new Set((promo.categories || []).map(c => String(c).toLowerCase()));
    const units = [];
    const matchedIds = new Set();

    for (const item of lineItems) {
      const product = productsById.get(Number(item.id));
      const inCat = promoCats.size && product && promoCats.has(String(product.category||"").toLowerCase());
      if (!eligibleIds.has(Number(item.id)) && !inCat) continue;
      matchedIds.add(Number(item.id));
      const qty = Number(item.quantity || 0);
      const price = Number(item.pricePence || 0);
      for (let i = 0; i < qty; i += 1) {
        units.push({ id: Number(item.id), pricePence: price, name: item.name });
      }
    }

    if (!units.length) continue;

    const maxUnits = Number(promo.maxUnits || 0);
    if (maxUnits > 0 && units.length > maxUnits) units.length = maxUnits;

    const required = Math.max(1, Number(promo.requiredQuantity || 1));
    let discount = 0;
    let bundles = 0;

    if (promo.type === "cheapest_half") {
      // Buy N (default 2): items are grouped from the most expensive down and
      // the cheapest item in each complete group is half price.
      const need = Math.max(2, Number(promo.requiredQuantity || 2));
      const groups = Math.floor(units.length / need);
      if (!groups) continue;
      const sorted = units.slice().sort((a, b) => b.pricePence - a.pricePence);
      for (let g = 0; g < groups; g += 1) {
        discount += Math.round(sorted[g * need + need - 1].pricePence / 2);
      }
      bundles = groups;
    } else if (promo.type === "cheapest_free") {
      const need = Math.max(2, Number(promo.requiredQuantity || 3));
      const groups = Math.floor(units.length / need);
      if (!groups) continue;
      const sorted = units.slice().sort((a, b) => a.pricePence - b.pricePence);
      for (let i = 0; i < groups; i += 1) {
        discount += sorted[i].pricePence;
      }
      bundles = groups;
    } else if (promo.type === "multibuy") {
      const byId = new Map();
      for (const unit of units) {
        const existing = byId.get(unit.id) || { price: unit.pricePence, qty: 0 };
        existing.qty += 1;
        byId.set(unit.id, existing);
      }
      for (const item of byId.values()) {
        const second = item.qty >= 2 ? Math.round(item.price * 0.15) : 0;
        const after = item.qty >= 3 ? Math.round(item.price * (item.qty - 2) * 0.2) : 0;
        discount += second + after;
      }
      bundles = byId.size;
    } else if (promo.type === "fixed_bundle") {
      bundles = Math.floor(units.length / required);
      if (!bundles) continue;

      const bundleUnits = units
        .slice()
        .sort((a, b) => b.pricePence - a.pricePence)
        .slice(0, bundles * required);

      const normal = bundleUnits.reduce((sum, unit) => sum + unit.pricePence, 0);
      const bundled = bundles * Number(promo.bundlePricePence || 0);
      discount = Math.max(0, normal - bundled);
    } else {
      const qualifying = Math.floor(units.length / required) * required;
      if (!qualifying) continue;

      const chosen = units.slice(0, qualifying);
      bundles = qualifying / required;

      if (promo.type === "fixed_amount") {
        const perUnit = Number(promo.discountPence || 0);
        discount = chosen.reduce(
          (sum, unit) => sum + Math.min(unit.pricePence, perUnit),
          0
        );
      } else {
        const percent = Number(promo.discountPercent || 0);
        discount = chosen.reduce(
          (sum, unit) => sum + Math.round(unit.pricePence * (percent / 100)),
          0
        );
      }
    }

    discount = Math.max(0, discount);
    if (!discount) continue;

    applied.push({
      id: promo.id,
      name: promo.name,
      type: promo.type,
      discountPence: discount,
      bundles,
      // Every product this promo actually matched, including category matches,
      // so overlap checks and the storewide 5%/10% split see them.
      productIds: [...new Set([...eligibleIds, ...matchedIds])],
      stackWithDeals: promo.stackWithDeals !== false,
      stackWithAffiliate: promo.stackWithAffiliate !== false
    });
  }

  const usedProducts = new Set();
  const kept = [];
  for (const promo of applied.sort((a, b) => b.discountPence - a.discountPence)) {
    const ids = promo.productIds || [];
    const overlaps = ids.some(id => usedProducts.has(id));
    if (overlaps && !promo.stackWithDeals) continue;
    if (!promo.stackWithDeals) ids.forEach(id => usedProducts.add(id));
    kept.push(promo);
    promotionDiscountPence += promo.discountPence;
  }

  return {
    promotionDiscountPence,
    applied: kept
  };
}

function formatPromotion(promo, money) {
  const ids = (promo.productIds || []).join(", ") || "none";
  const status = promo.active ? "🟢 ACTIVE" : "🔴 PAUSED";
  let rule = "";

  if (promo.type === "cheapest_half") {
    rule = `Buy ${Math.max(2, Number(promo.requiredQuantity || 2))}, cheapest half price`;
  } else if (promo.type === "cheapest_free") {
    rule = `Buy ${Math.max(2, Number(promo.requiredQuantity || 3))}, cheapest free`;
  } else if (promo.type === "multibuy") {
    rule = "2nd 15% off, 3 or more 20% off";
  } else if (promo.type === "fixed_bundle") {
    rule = `${promo.requiredQuantity} for ${money(promo.bundlePricePence)}`;
  } else if (promo.type === "fixed_amount") {
    rule = `${money(promo.discountPence)} off each eligible unit`;
    if (Number(promo.requiredQuantity) > 1) {
      rule += ` (buy ${promo.requiredQuantity})`;
    }
  } else {
    rule = `${promo.discountPercent}% off`;
    if (Number(promo.requiredQuantity) > 1) {
      rule += ` when buying ${promo.requiredQuantity}`;
    }
  }

  return [
    `#${promo.id} ${promo.name}`,
    status,
    `Type: ${promo.type}`,
    `Rule: ${rule}`,
    `Product IDs: ${ids}`,
    `Stacks with other deals: ${promo.stackWithDeals === false ? "NO" : "YES"}`,
    `Stacks with affiliate code: ${promo.stackWithAffiliate === false ? "NO" : "YES"}`,
    `Per order: ${Number(promo.maxUnits) > 0 ? promo.maxUnits + " at this price" : "no limit"}`,
    `One buyer only: ${promo.oneBuyer ? "YES" : "NO"}`
  ].join("\n");
}

function parseProductIds(text) {
  const ids = String(text || "")
    .split(/[^0-9]+/)
    .map(part => Number(part))
    .filter(id => Number.isInteger(id) && id > 0);

  return [...new Set(ids)];
}

function parseMoneyToPence(text) {
  const cleaned = String(text || "").replace(/[£,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);

/* =========================================================
   ENVIRONMENT
   ========================================================= */

const token =
  process.env.TELEGRAM ||
  process.env.TELEGRAM_BOT_TOKEN;

// USDT (ERC-20) payment addresses. New orders take turns: order 1 gets the
// first, order 2 the second, and so on. Each order remembers the address it
// was shown and its payment is checked against that address.
// ETH_RECEIVING_ADDRESSES (comma-separated) in the environment replaces this
// list if set.
const PAYMENT_ADDRESSES_DEFAULT = [
  "0x1129AC4727Fcb981E3F23F6d398927436aa7cD5f",
  "0xeE8E0d0c0AF8B6D17928f88A27467D3472C7C02f"
];
const paymentAddresses = (
  process.env.ETH_RECEIVING_ADDRESSES
    ? String(process.env.ETH_RECEIVING_ADDRESSES).split(",")
    : PAYMENT_ADDRESSES_DEFAULT
).map(address => address.trim()).filter(address => /^0x[0-9a-fA-F]{40}$/.test(address));

// Orders placed before the rotation was added were shown the old single
// address (ETH_RECEIVING_ADDRESS), so their payments are still checked
// against it. It is never given to a new order.
const legacyReceivingAddress =
  process.env.ETH_RECEIVING_ADDRESS || paymentAddresses[0] || "";

// "Is a payment address set up at all?"
const receivingAddress = paymentAddresses[0] || legacyReceivingAddress;

const etherscanApiKey =
  process.env.ETHERSCAN ||
  process.env.ETHERSCAN_API_KEY ||
  "";

const webAppUrl =
  process.env.WEBAPP_URL || "";

/* =========================================================
   ADMINS
   ========================================================= */

const ownerTelegramId =
  String(
    process.env.OWNER_TELEGRAM_ID ||
    ""
  ).trim();

const singleAdminId =
  String(
    process.env.ADMIN_TELEGRAM_ID ||
    ""
  ).trim();

const adminIdsFromEnv =
  String(
    process.env.ADMIN_TELEGRAM_IDS ||
    ""
  )
    .split(",")
    .map(id => id.trim())
    .filter(Boolean);

const configuredAdminIds =
  new Set(
    [
      ownerTelegramId,
      singleAdminId,
      ...adminIdsFromEnv
    ].filter(Boolean)
  );

const adminTelegramId =
  ownerTelegramId ||
  singleAdminId ||
  adminIdsFromEnv[0] ||
  "";

const DATA_DIR =
  process.env.DATA_DIR || ".";

const supportTelegramIds =
  (process.env.SUPPORT_TELEGRAM_IDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

/* =========================================================
   SHOP SETTINGS
   ========================================================= */

const MINIMUM_ORDER_PENCE = 2500;

// Most of any one Pharma product (e.g. 3 strips of Memantine 10mg) a
// customer can buy in one order. Each strength counts separately. Other
// categories are limited only by stock.
const PHARMA_MAX_PER_ORDER = 3;

function maxPerOrderFor(product) {
  return String(product?.category || "").trim().toLowerCase() === "pharma" ? PHARMA_MAX_PER_ORDER : 0;
}
const SHIPPING_PENCE = 500;
// Delivery is free when the goods come to this much or more after discounts.
const FREE_SHIPPING_FROM_PENCE = 12000;
const shippingFor = goodsPence => (Number(goodsPence) >= FREE_SHIPPING_FROM_PENCE ? 0 : SHIPPING_PENCE);
const LOW_STOCK_THRESHOLD = 5;
const STOCK_RESERVATION_MINUTES = Number(process.env.STOCK_RESERVATION_MINUTES || 90);
const STOCK_RESERVATION_MS = STOCK_RESERVATION_MINUTES * 60 * 1000;

/* =========================================================
   AFFILIATE CODES
   ========================================================= */

// Referral / affiliate codes are switched off. Nobody can use one at
// checkout, and no code is reseeded on start. The list below is kept only so
// the affiliates' earnings (money already owed to them) can still be viewed
// and paid out. Set to true to bring the codes back.
const REFERRAL_CODES_ENABLED = false;

const AFFILIATE_DISCOUNT_PERCENT = 7.5;
const AFFILIATE_COMMISSION_PERCENT = 5;

const affiliateCodes = [
  { code: "Y8", owner: "@Y8_JKO" },
  { code: "TWARD", owner: "@tward1994" },
  { code: "CHODE10", owner: "@Hex_case" },
  { code: "DOMINATE", owner: "@dom_harriss" },
  { code: "STEVIEWONDER", owner: "@Steviewonder987" },
  { code: "KITTYSJ10", owner: "@sjobje" },
  { code: "DABBLE", owner: "@Peachy001" },
  { code: "JAM97", owner: "@Jam97" }
];

/* =========================================================
   STORE-WIDE PROMO
   ========================================================= */

// The promo has no start/end date. It is controlled manually
// from the Telegram admin dashboard and stays in its saved state
// across restarts/redeploys.
const STOREWIDE_PROMO_DEFAULTS = {
  code: "WEEKEND10",
  discountPercent: 10,
  active: true
};

/* =========================================================
   EXPRESS
   ========================================================= */

// Render (and most hosts) sit behind a reverse proxy. Without this, req.ip is the
// proxy's address and every visitor shares one rate-limit bucket and one ban.
// TRUST_PROXY is the number of proxy hops in front of the app (default 1).
app.set("trust proxy", Number.isFinite(Number(process.env.TRUST_PROXY)) ? Number(process.env.TRUST_PROXY) : 1);

app.use(express.json({ limit: "1mb" }));

/* =========================================================
   HONEYPOT + PROGRESSIVE BANS + BASIC CSRF
   ========================================================= */
const banList = new Map(); // ip -> { until, strikes }

function isBanned(ip) {
  // Strike records are kept after a ban ends (so strikes keep adding up) and
  // are cleared by the housekeeping timer once they are an hour old.
  const b = banList.get(ip);
  return Boolean(b && b.until && Date.now() < b.until);
}

function strike(ip) {
  const b = banList.get(ip) || { strikes: 0, until: 0 };
  b.strikes++;
  b.lastStrikeAt = Date.now();
  if (b.strikes >= 5) b.until = Date.now() + 60 * 60 * 1000; // 1 hour
  else if (b.strikes >= 3) b.until = Date.now() + 10 * 60 * 1000; // 10 min
  banList.set(ip, b);
}

app.use((req, res, next) => {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (isBanned(ip)) return res.status(429).set("Retry-After", "600").json({ error: "Too many requests." });
  next();
});

app.use((req, res, next) => {
  if (req.method === "POST" && req.body && (req.body.website || req.body.honeypot)) {
    const ip = req.ip || "unknown";
    strike(ip);
    logBlock(req, "honeypot");
    return res.status(400).json({ error: "Invalid request." });
  }
  next();
});



/* =========================================================
   AUTOMATED ACCESS BLOCKING
   ========================================================= */
const blockedUAs = /bot|crawl|spider|scrape|scrapy|curl|python-requests|selenium|puppeteer|playwright|headless|GPTBot|ClaudeBot|CCBot|Google-Extended|PerplexityBot|Bytespider|Amazonbot|ahrefs|semrush/i;
const securityLog = [];

function logBlock(req, reason) {
  securityLog.unshift({
    ip: req.ip || req.socket?.remoteAddress,
    ua: req.headers["user-agent"] || "",
    path: req.path,
    reason,
    time: new Date().toISOString()
  });
  if (securityLog.length > 200) securityLog.pop();
}

app.use((req, res, next) => {
  const ua = req.headers["user-agent"] || "";
  if (blockedUAs.test(ua) && !/googlebot|bingbot/i.test(ua)) {
    logBlock(req, "blocked-ua");
    return res.status(403).send("Forbidden");
  }
  next();
});

app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send(`User-agent: *
Disallow: /manage
Disallow: /api
Disallow: /checkout
Disallow: /cart
Disallow: /account

User-agent: GPTBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: PerplexityBot
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: Amazonbot
Disallow: /
`);
});

app.use((req, res, next) => {
  if (req.path.startsWith("/manage") || req.path.includes("checkout") || req.path.includes("order")) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
  next();
});

app.get("/api/admin/security-log", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  res.json(securityLog.slice(0, 100));
});


/* =========================================================
   BASIC SECURITY HEADERS + LIGHT RATE LIMIT
   ========================================================= */
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  next();
});

const rateBuckets = new Map();
function rateLimit(name, windowMs, max) {
  return (req, res, next) => {
    // Each limiter has its own bucket so, e.g., order requests do not use up
    // the login-code allowance.
    const key = `${name}:${req.ip || req.socket.remoteAddress || "unknown"}`;
    const now = Date.now();
    let bucket = rateBuckets.get(key) || { count: 0, reset: now + windowMs };
    if (now > bucket.reset) bucket = { count: 0, reset: now + windowMs };
    bucket.count++;
    rateBuckets.set(key, bucket);
    if (bucket.count > max) return res.status(429).json({ error: "Too many requests. Try again shortly." });
    next();
  };
}
app.use("/api/site/request-code", rateLimit("site-request", 60_000, 5));
app.use("/api/site/verify-code", rateLimit("site-verify", 60_000, 10));
app.use("/api/admin/passkey-login", rateLimit("admin-passkey", 60_000, 10));
app.use("/api/admin/verify-code", rateLimit("admin-verify", 60_000, 10));
app.use("/api/account", rateLimit("account", 60_000, 10));
app.use("/api/store-credit", rateLimit("store-credit", 60_000, 20));
app.use("/api/basket-live", rateLimit("basket-live", 60_000, 60));
app.use("/api/orders", rateLimit("orders", 60_000, 20));

// Housekeeping so in-memory maps cannot grow without limit.
const housekeepingTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) if (now > bucket.reset) rateBuckets.delete(key);
  for (const [ip, ban] of banList) {
    if (now > (ban.until || 0) && now - (ban.lastStrikeAt || 0) > 60 * 60 * 1000) banList.delete(ip);
  }
}, 10 * 60 * 1000);
housekeepingTimer.unref?.();


/* =========================================================
   DATABASE
   ========================================================= */

mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(
  path.join(DATA_DIR, "kage.sqlite")
);

const promotionsApi = initPromotions(db);

db.exec(`
CREATE TABLE IF NOT EXISTS category_alerts (
  category TEXT NOT NULL,
  telegram_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (category, telegram_id)
);
CREATE TABLE IF NOT EXISTS restock_alerts (
  product_id INTEGER NOT NULL,
  telegram_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (product_id, telegram_id)
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discount_codes (
  code TEXT PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS referral_earnings (
  code TEXT PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  productId INTEGER NOT NULL,
  action TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory (
  product_id INTEGER PRIMARY KEY,
  stock INTEGER
);

CREATE TABLE IF NOT EXISTS product_limits (
  product_id INTEGER PRIMARY KEY,
  max_qty INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_credit (
  telegram_id TEXT PRIMARY KEY,
  balance_pence INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT,
  phone TEXT UNIQUE,
  telegram TEXT UNIQUE,
  verified INTEGER NOT NULL DEFAULT 0,
  method TEXT,
  created_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE TABLE IF NOT EXISTS verification_codes (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  code TEXT NOT NULL,
  method TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_handles (
  username TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  joined_group_at TEXT
);

CREATE TABLE IF NOT EXISTS referrals (
  referee_telegram_id TEXT PRIMARY KEY,
  referrer_telegram_id TEXT,
  referrer_handle TEXT NOT NULL,
  created_at TEXT NOT NULL,
  credited INTEGER NOT NULL DEFAULT 0,
  order_id INTEGER
);

CREATE TABLE IF NOT EXISTS product_costs (
  product_id INTEGER PRIMARY KEY,
  cost_pence INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  product_name TEXT,
  old_stock INTEGER,
  new_stock INTEGER,
  added INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,
  telegram_id TEXT,
  display_name TEXT NOT NULL,
  rating INTEGER NOT NULL,
  review_text TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`);

/* =========================================================
   DATABASE STATEMENTS
   ========================================================= */

const upsertOrderStmt = db.prepare(`
  INSERT INTO orders (id, json)
  VALUES (?, ?)
  ON CONFLICT(id)
  DO UPDATE SET json = excluded.json
`);

const upsertDiscountStmt = db.prepare(`
  INSERT INTO discount_codes (code, json)
  VALUES (?, ?)
  ON CONFLICT(code)
  DO UPDATE SET json = excluded.json
`);

const upsertReferralStmt = db.prepare(`
  INSERT INTO referral_earnings (code, json)
  VALUES (?, ?)
  ON CONFLICT(code)
  DO UPDATE SET json = excluded.json
`);

const upsertMetaStmt = db.prepare(`
  INSERT INTO meta (key, value)
  VALUES (?, ?)
  ON CONFLICT(key)
  DO UPDATE SET value = excluded.value
`);

const insertCartEventStmt = db.prepare(`
  INSERT INTO cart_events (productId, action, createdAt)
  VALUES (?, ?, ?)
`);

const insertInventoryStmt = db.prepare(`
  INSERT OR IGNORE INTO inventory (product_id, stock)
  VALUES (?, ?)
`);

const getInventoryStmt = db.prepare(`
  SELECT stock
  FROM inventory
  WHERE product_id = ?
`);

const setInventoryStmt = db.prepare(`
  INSERT INTO inventory (product_id, stock)
  VALUES (?, ?)
  ON CONFLICT(product_id) DO UPDATE SET stock = excluded.stock
`);

/* =========================================================
   PRODUCT CATALOGUE
   ========================================================= */

let products = [];

const PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
const BUNDLED_PRODUCTS = path.join(__dirname, "public", "products.json");

/**
 * Every product description follows the same pattern, however it was typed
 * (bot, /manage panel or products.json):
 *   tablets   "10mg • 10 tablets per strip"   (or "per tub")
 *   capsules  "20mg per capsule • 30 capsules per pouch"
 *   peptides  "10mg vial"
 *   oils      "250mg/ml • 10ml vial"
 * Units are joined to the number in lower case ("10 MG" → "10mg"), parts are
 * separated by " • ", the pack size goes last, and a tablet strength in grams
 * is written in mg ("1g" → "1000mg").
 */
function tidySubtitle(raw, category = "") {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(/(\d),(\d{3})(?!\d)/g, "$1$2")
    .replace(/[µμ]g\b/gi, "mcg")
    .replace(/(^|[^\d.])\.(\d)/g, (_, before, digit) => `${before}0.${digit}`)
    .replace(/(\d+(?:\.\d+)?)\s*(mcg|mg|ml|g)\b/gi, (_, n, unit) => n + unit.toLowerCase())
    .replace(/(\d+(?:\.\d+)?)\s*iu\b/gi, "$1 IU")
    .replace(/(\d+(?:\.\d+)?)\s+%/g, "$1%")
    // "0.5mg 10 tablets" → "0.5mg • 10 tablets"
    .replace(/(\d(?:mcg|mg|g|%))\s+(?=\d+\s*(?:tabs?|tablets?|pills?|caps?|capsules?)\b)/gi, "$1 • ")
    // "10mg x 10" / "10mg x10" → "10mg • x10"
    .replace(/(\d(?:mcg|mg|g|%)?)\s+x\s*(\d+)\b(?!\s*(?:mcg|mg|ml|g)\b)/gi, "$1 • x$2")
    .replace(/\s*(?:[•·|;]|,(?!\d)|\s[-–]\s)\s*/g, " • ");

  const tabletsIn = { tub: "tub", pot: "tub", bottle: "tub", jar: "tub" };
  let parts = s.split(" • ").map(part => part.trim()).filter(Boolean).map(part => {
    let m;
    if ((m = part.match(/^(?:x\s*(\d+)|(\d+)\s*x)$/i))) return `${m[1] || m[2]} tablets per strip`;
    if ((m = part.match(/^(?:strips?|blisters?)\s+of\s+(\d+)(?:\s*(?:tabs?|tablets?|pills?))?$/i))) return `${m[1]} tablets per strip`;
    if ((m = part.match(/^(\d+)\s*(?:tabs?|tablets?|pills?)(?:\s*(?:per|\/|a|in each|each|in a)?\s*(strip|blister|tub|pot|bottle|jar))?$/i))) {
      return `${m[1]} tablets per ${tabletsIn[String(m[2] || "").toLowerCase()] || "strip"}`;
    }
    if ((m = part.match(/^(\d+)\s*(?:per|\/|a)\s*(strip|blister|tub|pot|bottle|jar)$/i))) {
      return `${m[1]} tablets per ${tabletsIn[m[2].toLowerCase()] || "strip"}`;
    }
    if ((m = part.match(/^(\d+)\s*(?:caps?|capsules?)(?:\s*(?:per|\/|a|in each|each|in a)?\s*(pouch|bag|tub|pot|bottle|jar))?$/i))) {
      return `${m[1]} capsules per ${m[2] ? (m[2].toLowerCase() === "bag" ? "pouch" : tabletsIn[m[2].toLowerCase()] || m[2].toLowerCase()) : "pouch"}`;
    }
    return part;
  });

  const isPack = part => /^\d+ (?:tablets|capsules) per /.test(part);
  if (parts.some(isPack)) {
    // Tablet strengths in mg: "1g" → "1000mg".
    parts = parts.map(part => {
      const g = part.match(/^(\d+(?:\.\d+)?)g$/);
      return g ? `${+(Number(g[1]) * 1000).toFixed(3)}mg` : part;
    });
  }
  // Peptide vials: "10mg" or "10mg • vial" → "10mg vial".
  if (String(category).toLowerCase() === "peps") {
    const vialIndex = parts.findIndex(part => /^vials?$/i.test(part));
    if (vialIndex !== -1) parts.splice(vialIndex, 1);
    if (parts.length === 1 && /^\d+(?:\.\d+)?(?:mcg|mg|ml)$/.test(parts[0])) parts[0] += " vial";
  }
  parts = [...new Set(parts)];
  return [...parts.filter(part => !isPack(part)), ...parts.filter(isPack)].join(" • ");
}

function tidyProduct(product) {
  if (!product) return product;
  if (typeof product.name === "string") product.name = product.name.replace(/\s+/g, " ").trim();
  if (product.subtitle !== undefined) product.subtitle = tidySubtitle(product.subtitle, product.category);
  return product;
}

function saveProductsFile() {
  // Saved catalogue lives in DATA_DIR so admin edits survive restarts and
  // redeploys (when DATA_DIR is a persistent disk). The bundled
  // public/products.json is left untouched so the deploy stays read-only.
  products.forEach(tidyProduct);
  const clean = products.map(({ priceOverridden, cataloguePricePence, ...item }) => {
    const live = getInventoryStmt.get(Number(item.id));
    return live ? { ...item, stock: Number(live.stock) } : item;
  });
  writeFileSync(PRODUCTS_FILE, JSON.stringify(clean, null, 2));
}

/**
 * Builds the catalogue on startup without throwing away sales.
 *
 * - Live stock is the inventory table. It is never reset just because the
 *   server restarted.
 * - Admin edits are kept in DATA_DIR/products.json.
 * - Editing an entry in public/products.json and redeploying still works:
 *   an entry that changed since the last boot replaces the saved one, and if
 *   its stock number changed, the DIFFERENCE is added to live stock
 *   (20 → 40 adds 20), so units sold since then are not wiped out.
 */
function loadCatalogue() {
  const bundled = JSON.parse(readFileSync(BUNDLED_PRODUCTS, "utf8"));
  if (!Array.isArray(bundled)) throw new Error("public/products.json must contain an array.");

  let saved = null;
  if (path.resolve(PRODUCTS_FILE) !== path.resolve(BUNDLED_PRODUCTS) && existsSync(PRODUCTS_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(PRODUCTS_FILE, "utf8"));
      if (Array.isArray(parsed)) saved = parsed;
    } catch (err) {
      console.error("Saved catalogue unreadable, using bundled products.json:", err?.message || err);
    }
  }

  const seenKey = id => `bundled_product:${id}`;
  const firstRun = !db.prepare("SELECT 1 FROM meta WHERE key LIKE 'bundled_product:%' LIMIT 1").get();
  const byId = new Map((saved || bundled).map(item => [Number(item.id), item]));

  for (const item of bundled) {
    const id = Number(item.id);
    if (!Number.isInteger(id)) continue;
    const snapshot = JSON.stringify(item);
    const lastSeen = getMetaValue(seenKey(id));
    const hasRow = getInventoryStmt.get(id) !== undefined;

    if (!byId.has(id)) {
      byId.set(id, item);
    } else if (!firstRun && lastSeen !== snapshot) {
      byId.set(id, item);
    }

    const stock = Number(item.stock);
    const cleanStock = Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0;
    let previousStock = null;
    try { previousStock = lastSeen ? Number(JSON.parse(lastSeen).stock) : null; } catch {}
    if (!hasRow) {
      insertInventoryStmt.run(id, cleanStock);
    } else if (!firstRun && lastSeen && Number.isFinite(previousStock) && previousStock !== stock) {
      const delta = cleanStock - Math.max(0, Math.floor(previousStock));
      const liveNow = Number(getInventoryStmt.get(id)?.stock || 0);
      const updated = Math.max(0, liveNow + delta);
      setInventoryStmt.run(id, updated);
      console.log(`Catalogue: #${id} stock ${liveNow} ${delta >= 0 ? "+" : "-"} ${Math.abs(delta)} = ${updated} (public/products.json changed ${previousStock} → ${cleanStock})`);
    }
    setMetaValue(seenKey(id), snapshot);
  }

  const list = [...byId.values()];
  for (const item of list) {
    if (getInventoryStmt.get(Number(item.id)) === undefined) {
      const stock = Number(item.stock);
      insertInventoryStmt.run(Number(item.id), Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0);
    }
  }

  // One-off repair: earlier deploys applied products.json changes without
  // saving them, so a later deploy fell back to the stale saved copy. That
  // re-hid restocked products (T3, Ketotifen). A product hidden in the saved
  // copy but shown in products.json, which has stock, is shown again.
  // (/hide sets stock to 0, so deliberately hidden products are untouched.)
  if (saved && getMetaValue("fix:stale_saved_catalogue_v1") !== "done") {
    const bundledById = new Map(bundled.map(item => [Number(item.id), item]));
    for (const item of list) {
      const fromFile = bundledById.get(Number(item.id));
      const live = Number(getInventoryStmt.get(Number(item.id))?.stock || 0);
      if (item.purchasable === false && fromFile && fromFile.purchasable !== false && live > 0) {
        item.purchasable = fromFile.purchasable ?? true;
        console.log(`Catalogue: #${item.id} ${item.name} shown again (it was re-hidden by a stale saved copy)`);
      }
    }
    setMetaValue("fix:stale_saved_catalogue_v1", "done");
  }

  // Keep the saved copy in step with what is live, so the next deploy
  // starts from this catalogue rather than an older one.
  if (path.resolve(PRODUCTS_FILE) !== path.resolve(BUNDLED_PRODUCTS)) {
    try {
      const clean = list.map(({ priceOverridden, cataloguePricePence, ...item }) => {
        const row = getInventoryStmt.get(Number(item.id));
        return row ? { ...item, stock: Number(row.stock) } : item;
      });
      writeFileSync(PRODUCTS_FILE, JSON.stringify(clean, null, 2));
    } catch (err) {
      console.error("Could not save catalogue:", err?.message || err);
    }
  }
  return list;
}

try {
  products = loadCatalogue();
  products.forEach(tidyProduct);
} catch (err) {
  console.error("PRODUCT LOAD ERROR:", err);
  process.exit(1);
}

const productsById = new Map(
  products.map(product => [
    Number(product.id),
    product
  ])
);


/* =========================================================
   LIVE PRODUCT HELPERS
   ========================================================= */

function getLiveStock(productId) {
  const row = getInventoryStmt.get(
    Number(productId)
  );

  if (!row) {
    return null;
  }

  return Number(row.stock);
}


function addRestockAlert(productId, telegramId) {
  if (!productId || !telegramId) return;
  db.prepare(`
    INSERT OR IGNORE INTO restock_alerts (product_id, telegram_id, created_at)
    VALUES (?, ?, ?)
  `).run(Number(productId), String(telegramId), new Date().toISOString());
}

async function notifyRestockIfBack(productId, oldStock, newStock) {
  if (!(Number(oldStock) <= 0 && Number(newStock) > 0)) return;
  const product = productsById.get(Number(productId));
  const rows = db.prepare("SELECT telegram_id FROM restock_alerts WHERE product_id = ?").all(Number(productId));
  db.prepare("DELETE FROM restock_alerts WHERE product_id = ?").run(Number(productId));
  for (const row of rows) {
    await safeSendMessage(row.telegram_id, `📦 Back in stock\n\n${product?.name || "An item"} is available again.\n\nOpen the shop to order.`);
  }
  const category = String(product?.category || "");
  if (!category) return;
  const watchers = db.prepare("SELECT telegram_id FROM category_alerts WHERE category = ?").all(category);
  db.prepare("DELETE FROM category_alerts WHERE category = ?").run(category);
  for (const row of watchers) {
    await safeSendMessage(row.telegram_id, `📦 ${category} is back\n\n${product.name} is in stock.\n\nOpen the shop to order.`);
  }
}

function getHeldQuantity(productId) {
  let held = 0;
  for (const order of orders.values()) {
    if (order.paymentStatus !== "awaiting_payment") continue;
    if (!order.stockReserved || order.stockReservationReleased) continue;
    if (reservationHasExpired(order)) continue;
    for (const item of order.items || []) {
      if (Number(item.id) === Number(productId)) held += Number(item.quantity || 0);
    }
  }
  return held;
}

function getAvailableStock(productId) {
  const live = getLiveStock(productId);
  if (live === null) return null;
  return Math.max(0, live - getHeldQuantity(productId));
}

function getLiveProducts() {
  return products.map(product => {
    const available = getAvailableStock(product.id);
    return {
      ...product,
      stock: available !== null ? available : 0,
      cataloguePricePence: Number(product.pricePence),
      pricePence: getEffectivePricePence(product, promotionsApi.getPriceOverride),
      siteName: siteName(product),
      priceOverridden: promotionsApi.getPriceOverride(product.id) !== null,
      maxPerOrder: maxPerOrderFor(product)
    };
  });
}

/* =========================================================
   LIVE PRODUCTS
   ========================================================= */

app.get("/products.json", (_req, res) => {
  res.json(getLiveProducts());
});

app.get("/api/products", (_req, res) => {
  res.json(getLiveProducts());
});

app.get("/api/shop-status", (_req, res) => {
  res.json({ open: getMetaValue("shop_open") !== "0" });
});

app.post("/api/restock-alerts", (req, res) => {
  const telegramId = verifiedTelegramId(req.body?.initData);
  const productId = Number(req.body?.productId);
  const category = String(req.body?.category || "").trim();
  if (!telegramId) return res.status(400).json({ error: "Open the shop from Telegram to set a restock alert." });
  if (category) {
    db.prepare("INSERT OR IGNORE INTO category_alerts (category, telegram_id, created_at) VALUES (?, ?, ?)").run(category, String(telegramId), new Date().toISOString());
    return res.json({ ok: true });
  }
  if (!Number.isInteger(productId)) return res.status(400).json({ error: "Choose an item." });
  addRestockAlert(productId, telegramId);
  res.json({ ok: true });
});

app.post("/api/orders/:id/add-items", async (req, res) => {
  const order = orders.get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  const buyer = getBuyer(req);
  if (!buyer || !order.telegramId || String(order.telegramId) !== buyer.id) {
    return res.status(403).json({ error: "Open the shop from Telegram to add to your order." });
  }
  if (order.paymentStatus === "awaiting_payment" && reservationHasExpired(order)) {
    expireOrderReservation(order);
  }
  if (order.paymentStatus !== "awaiting_payment") return res.status(400).json({ error: "You can only add items before you pay." });

  // Validate everything first so a failure leaves the order untouched.
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const wanted = new Map();
  for (const raw of items) {
    const product = productsById.get(Number(raw?.id));
    const quantity = Number(raw?.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1) continue;
    wanted.set(Number(product.id), (wanted.get(Number(product.id)) || 0) + quantity);
  }
  const newLines = [];
  let addedPence = 0;
  for (const [id, quantity] of wanted) {
    const product = productsById.get(id);
    // Stock held by this order is already excluded from "available".
    const available = getAvailableStock(id);
    if (available === null || quantity > available) {
      return res.status(400).json({ error: `Not enough stock for ${product.name}. Available: ${available ?? 0}.` });
    }
    const price = getEffectivePricePence(product, promotionsApi.getPriceOverride);
    newLines.push({ id, name: product.name, subtitle: product.subtitle || "", quantity, pricePence: price, lineTotalPence: price * quantity });
    addedPence += price * quantity;
  }
  if (!addedPence) return res.status(400).json({ error: "Nothing to add." });

  // Added items join the order's existing stock hold; they are deducted once,
  // together with the rest of the order, when payment is confirmed.
  order.items.push(...newLines);
  order.subtotalPence = Number(order.subtotalPence || 0) + addedPence;
  order.totalPence = Number(order.totalPence || 0) + addedPence;
  // Free delivery once the goods reach the threshold.
  const goodsPence = order.totalPence - Number(order.shippingPence || 0) + Number(order.storeCreditPence || 0);
  if (Number(order.shippingPence || 0) > 0 && shippingFor(goodsPence) === 0) {
    const charged = Number(order.shippingPence || 0) - Number(order.shippingCoveredByCreditPence || 0);
    order.totalPence = Math.max(0, order.totalPence - charged);
    order.shippingPence = 0;
    order.shippingCoveredByCreditPence = 0;
  }
  saveOrder(order);
  order.quotedUsdt = await getUsdtQuote(order.totalPence);
  saveOrder(order);
  res.json({ ok: true, orderId: order.orderId, totalPence: order.totalPence, quotedUsdt: order.quotedUsdt });
});

app.get("/api/store-credit", (req, res) => {
  const buyer = getBuyer(req);
  if (!buyer) return res.json({ balancePence: 0 });
  res.json({ balancePence: getCustomerCredit(buyer.id) });
});

app.post("/api/store-credit/redeem", (req, res) => {
  const buyer = getBuyer(req);
  if (!buyer) return res.status(400).json({ error: "Open the shop from Telegram to redeem credit." });
  const telegramId = buyer.id;
  const balance = getCustomerCredit(telegramId);
  if (balance <= 0) return res.status(400).json({ error: "No store credit to redeem." });
  const requested = req.body?.amountPence === undefined ? balance : Math.floor(Number(req.body.amountPence));
  if (!Number.isFinite(requested) || requested <= 0) return res.status(400).json({ error: "Enter an amount to redeem." });
  const amount = Math.min(requested, balance);
  const issued = issueStoreCreditCode(telegramId, amount);
  sendStoreCreditCode(telegramId, issued).catch(() => {});
  res.json({ ok: true, code: issued.code, amountPence: issued.totalPence, mergedCodes: issued.merged.map(item => item.code), remainingPence: getCustomerCredit(telegramId) });
});

app.get("/api/promotions", (_req, res) => {
  res.json(
    promotionsApi.loadPromotions()
      .filter(promo => promo.active)
      .map(promo => ({
        id: promo.id,
        name: promo.name,
        type: promo.type,
        productIds: promo.productIds,
        categories: promo.categories || [],
        requiredQuantity: promo.requiredQuantity,
        discountPercent: promo.discountPercent || 0,
        discountPence: promo.discountPence || 0,
        bundlePricePence: promo.bundlePricePence || 0,
        stackWithAffiliate: promo.stackWithAffiliate !== false,
        maxUnits: Number(promo.maxUnits || 0),
        endsAt: promo.endsAt || null
      }))
  );
});

app.get("/api/spend-threshold", (_req, res) => {
  const promo = getSpendThresholdPromo();
  res.json({
    active: promo.active,
    minPence: promo.minPence,
    percent: promo.percent
  });
});


/* =========================================================
   SPINNING LOGO IN THE MINI APP
   ========================================================= */


app.post("/api/basket-live", (req, res) => {
  // Only signed-in Telegram users are tracked, because the bot later DMs this
  // ID a reminder. Unverified IDs would let anyone make the bot message anyone.
  const buyer = getBuyer(req);
  if (!buyer) return res.json({ ok: false });
  const id = buyer.id;
  const items = (Array.isArray(req.body?.items) ? req.body.items : [])
    .slice(0, 100)
    .map(item => ({
      id: Number(item?.id),
      name: String(item?.name || "").slice(0, 120),
      quantity: Math.max(0, Math.min(1000, Math.floor(Number(item?.quantity) || 0)))
    }))
    .filter(item => productsById.has(item.id) && item.quantity > 0);
  if (!items.length) {
    liveBaskets.delete(id);
    return res.json({ ok: true });
  }
  if (!liveBaskets.has(id) && liveBaskets.size >= 5000) return res.json({ ok: false });
  liveBaskets.set(id, {
    telegramId: id,
    nudged: false,
    name: String(req.body?.name || "").slice(0, 80),
    username: buyer.username || "",
    items,
    updatedAt: new Date().toISOString()
  });
  res.json({ ok: true });
});

app.post("/api/basket-quote", (req, res) => {
  const priced = priceBasket(req.body || {}, getBuyer(req));
  if (priced.error) return res.status(priced.status || 400).json({ error: priced.error });
  res.json({
    ...publicQuote(priced),
    note: "Promotion is applied before referral codes, store credit, and shipping."
  });
});


app.get("/api/theme", (_req, res) => {
  res.json({ theme: getSeasonalTheme() });
});

const siteCodes = new Map();
const siteSessions = new Map();
try {
  const savedSessions = JSON.parse(getMetaValue("site_sessions") || "[]");
  for (const session of savedSessions) siteSessions.set(session.token, session);
} catch {}

function saveSiteSessions() {
  const sessions = [...siteSessions.entries()]
    .filter(([, session]) => Date.now() - session.createdAt < 30 * 24 * 60 * 60 * 1000)
    .map(([token, session]) => ({ token, ...session }));
  setMetaValue("site_sessions", JSON.stringify(sessions));
}

function siteName(product) {
  const override = getMetaValue(`site_name_${product.id}`);
  if (override) return override;
  return String(product.name || "").replace(/retatrutide/ig, "RT");
}


/* =========================================================
   CUSTOMER ACCOUNTS — phone primary, Telegram fallback
   ========================================================= */
const customerSessions = new Map();

function makeCode() {
  return String(randomInt(100000, 1000000));
}

app.post("/api/account/start", (req, res) => {
  const { name, phone, telegram } = req.body || {};
  const cleanName = String(name || "").trim().slice(0, 80);
  const cleanPhone = phone ? String(phone).replace(/\D/g, "") : "";
  const cleanTg = telegram ? String(telegram).replace(/^@/, "").toLowerCase() : "";
  if (!cleanName) return res.status(400).json({ error: "Name is required." });
  if (!cleanPhone && !cleanTg) return res.status(400).json({ error: "Phone or Telegram required." });
  if (cleanPhone && cleanPhone.length < 8) return res.status(400).json({ error: "Enter a valid phone number." });

  const id = randomUUID();
  const now = new Date().toISOString();
  const method = cleanPhone ? "phone" : "telegram";
  const code = makeCode();
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  db.prepare(`INSERT OR IGNORE INTO customers (id, name, phone, telegram, verified, method, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)`).run(id, cleanName, cleanPhone || null, cleanTg || null, method, now);
  const row = db.prepare(`SELECT id FROM customers WHERE phone = ? OR telegram = ?`).get(cleanPhone || null, cleanTg || null);
  const customerId = row?.id || id;
  if (cleanName) db.prepare(`UPDATE customers SET name = ? WHERE id = ?`).run(cleanName, customerId);

  db.prepare(`INSERT INTO verification_codes (id, customer_id, code, method, expires_at) VALUES (?, ?, ?, ?, ?)`).run(randomUUID(), customerId, code, method, expires);

  // The code is never returned in the response: that would let anyone verify
  // any phone number or Telegram handle.
  if (method === "telegram") {
    const user = findUserByHandle(cleanTg);
    if (user?.telegram_id) {
      safeSendMessage(user.telegram_id, `🔐 Kage Supps verification code\n\n${code}\n\nThis expires in 15 minutes.`).catch(() => {});
    }
    return res.json({ ok: true, method, message: "If that Telegram account has started the bot, a code has been sent there." });
  }
  // SMS is not wired up yet, so phone verification cannot complete.
  res.status(503).json({ error: "Phone verification is not available yet. Use your Telegram username instead." });
});

app.post("/api/account/verify", (req, res) => {
  const { phone, telegram, code } = req.body || {};
  const cleanPhone = phone ? String(phone).replace(/\D/g, "") : "";
  const cleanTg = telegram ? String(telegram).replace(/^@/, "").toLowerCase() : "";
  const row = db.prepare(`SELECT id FROM customers WHERE phone = ? OR telegram = ?`).get(cleanPhone || null, cleanTg || null);
  if (!row) return res.status(400).json({ error: "No pending verification." });

  const vc = db.prepare(`SELECT * FROM verification_codes WHERE customer_id = ? AND code = ? AND used = 0 AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`).get(row.id, String(code || ""), new Date().toISOString());
  if (!vc) {
    strike(req.ip || "unknown");
    return res.status(400).json({ error: "Invalid or expired code." });
  }

  db.prepare(`UPDATE verification_codes SET used = 1 WHERE id = ?`).run(vc.id);
  db.prepare(`UPDATE customers SET verified = 1, verified_at = ? WHERE id = ?`).run(new Date().toISOString(), row.id);

  const token = randomUUID();
  customerSessions.set(token, { customerId: row.id, verified: true });
  res.json({ ok: true, token, verified: true });
});

app.get("/api/account/me", (req, res) => {
  const token = String(req.headers["x-account-token"] || "");
  const session = customerSessions.get(token);
  if (!session) return res.status(401).json({ error: "Not signed in." });
  const customer = db.prepare(`SELECT id, name, phone, telegram, verified, method FROM customers WHERE id = ?`).get(session.customerId);
  res.json(customer || { error: "Not found." });
});

app.post("/api/site/request-code", async (req, res) => {
  const handle = String(req.body?.handle || "").replace(/^@/, "").trim().toLowerCase();
  if (!handle) return res.status(400).json({ error: "Enter your Telegram username." });
  const user = findUserByHandle(handle);
  if (!user?.telegram_id) return res.status(404).json({ error: "No account found for that username. Open the bot and tap Start first." });
  const code = makeCode();
  siteCodes.set(handle, { code, telegramId: String(user.telegram_id), expires: Date.now() + 10 * 60 * 1000, attempts: 0 });
  await safeSendMessage(user.telegram_id, `🔐 Kage Supps website code\n\n${code}\n\nThis expires in 10 minutes. If you didn't ask for it, ignore this message.`);
  res.json({ ok: true });
});

app.post("/api/site/verify-code", (req, res) => {
  const handle = String(req.body?.handle || "").replace(/^@/, "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  const entry = siteCodes.get(handle);
  if (entry && entry.code !== code) {
    // Five wrong guesses burns the code, so it cannot be brute-forced.
    entry.attempts = (entry.attempts || 0) + 1;
    if (entry.attempts >= 5) siteCodes.delete(handle);
  }
  if (!entry || entry.expires < Date.now() || entry.code !== code) return res.status(400).json({ error: "Code is wrong or expired." });
  siteCodes.delete(handle);
  const token = randomUUID();
  siteSessions.set(token, { telegramId: entry.telegramId, handle, createdAt: Date.now() });
  saveSiteSessions();
  res.json({ ok: true, token, handle, admin: isAdmin(entry.telegramId) });
});

app.get("/api/site/me", (req, res) => {
  const session = siteSessions.get(String(req.headers["x-site-token"] || ""));
  if (!session) return res.status(401).json({ error: "Log in again." });
  const mine = [...orders.values()].filter(order => String(order.telegramId || "") === session.telegramId);
  res.json({
    handle: session.handle,
    telegramId: session.telegramId,
    storeCreditPence: getCustomerCredit(session.telegramId),
    orders: mine.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 20).map(order => ({
      orderId: order.orderId,
      totalPence: order.totalPence,
      paymentStatus: order.paymentStatus,
      fulfilmentStatus: order.fulfilmentStatus,
      trackingNumber: order.trackingNumber || "",
      createdAt: order.createdAt
    }))
  });
});


app.get(["/login", "/store", "/shop", "/site", "/web"], (_req, res) => {
  res.status(404).send("Not available.");
});

const SITE_PRODUCTS_FILE = path.join(DATA_DIR, "site-products.json");

function loadSiteProducts() {
  try {
    const raw = JSON.parse(readFileSync(SITE_PRODUCTS_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveSiteProducts(items) {
  writeFileSync(SITE_PRODUCTS_FILE, JSON.stringify(items, null, 2));
}

function siteAdmin(req) {
  const session = siteSessions.get(String(req.headers["x-site-token"] || ""));
  if (!session || !isAdmin(session.telegramId)) return null;
  return session;
}

app.get("/api/site/products", (_req, res) => {
  res.json(loadSiteProducts());
});

app.post("/api/site/products", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const { name, category, strength, price, description } = req.body || {};
  if (!name || !category || !Number.isFinite(Number(price))) {
    return res.status(400).json({ error: "Name, category and price are required." });
  }
  const items = loadSiteProducts();
  const product = {
    id: randomUUID(),
    name: String(name).slice(0, 80),
    category: String(category).slice(0, 40),
    strength: String(strength || "Standard").slice(0, 40),
    price: Number(price),
    description: String(description || "").slice(0, 240),
    image: "/logo.png"
  };
  items.push(product);
  saveSiteProducts(items);
  res.json({ ok: true, product });
});

function guessSection(name, category) {
  const n = String(name || "").toLowerCase();
  const c = String(category || "").toLowerCase();
  if (c === "peps") {
    if (/bac|bacteriostatic/.test(n)) return "Supplies";
    if (/ghk|copper/.test(n)) return "Copper Peptide";
    if (/bpc|tb-?500|kpv|healing/.test(n)) return "Recovery Research";
    if (/tirz|reta|cagri|sema|glp|metabolic/.test(n)) return "Metabolic Research";
    return "Other Peptides";
  }
  if (c === "oils") {
    if (/mass on|ttm|rapid mass|blend/.test(n)) return "Blends";
    if (/doomsday|anadrol|superdrol|pre-?workout|pwo/.test(n)) return "Pre-Workout Injectables";
    return "Oils";
  }
  if (c === "orals") {
    if (/pouch|slu|bam|atx|noopept|dihexa|mk-777|sana|9-me/.test(n)) return "Pouches";
    return "Tubs";
  }
  if (c === "pharma") {
    if (/telmisartan|nebivolol|rosuvastatin|statin|valsartan|eplerenone|pitavastatin/.test(n)) return "Cardiovascular";
    if (/finasteride|minoxidil|accutane|isotretinoin|dutasteride|ketoconazole/.test(n)) return "Hair & Skin";
    if (/arimidex|aromasin|clomid|tamoxifen|caber|estradiol|progesterone|proviron|raloxifene/.test(n)) return "Hormones & Related";
    if (/metformin|empagliflozin|orlistat|pioglitazone|imeglimin/.test(n)) return "Metabolic";
    if (/modafinil|pregabalin|memantine|phenylpiracetam|noopept/.test(n)) return "Neurology & Wakefulness";
    if (/cialis|viagra|tadalafil|sildenafil/.test(n)) return "Sexual Health";
    if (/melatonin|zopiclone|lemborexant|eszopiclone|sleep/.test(n)) return "Sleep";
    return "Other Pharma";
  }
  return category || "Other";
}

function guessCategory(name) {
  const text = String(name || "").toLowerCase();
  if (/oil|vial|inject|test |sust|tren|deca|mast|eq\b/.test(text)) return "Oils";
  if (/oral|tablet|capsule|anavar|dbol|winstrol/.test(text)) return "Orals";
  if (/peptide|pep\b|bpc|ghk|mt2|reta/.test(text)) return "Peps";
  if (/pharma|tablet|cream|mg\b/.test(text)) return "Pharma";
  return "General";
}

app.post("/api/site/products/bulk", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required. Sign in again with an admin Telegram." });
  const lines = String(req.body?.text || "").split(/\n+/).map(line => line.trim()).filter(Boolean);
  const items = loadSiteProducts();
  const added = [];
  const failed = [];
  for (const line of lines) {
    const cleaned = line.replace(/^#\d+\s*[•·|-]?\s*/, "").replace(/:\s*\d+.*$/, "").trim();
    const parts = cleaned.split("|").map(part => part.trim()).filter(Boolean);
    let name = parts[0] || "";
    let category = "";
    let price = "";
    let strength = "";
    let description = "";
    if (parts.length >= 4) {
      [name, category, price, strength, description = ""] = parts;
    } else if (parts.length === 3) {
      [name, category, price] = parts;
    } else {
      const match = cleaned.match(/^(.+?)\s+(\d+(?:\.\d+)?\s*(?:mg|mcg|ml|%|iu)(?:\/ml)?)\s+£?\s*(\d+(?:\.\d+)?)(.*)$/i)
        || cleaned.match(/^(.+?)\s+£?\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?\s*(?:mg|mcg|ml|%|iu)(?:\/ml)?)(.*)$/i);
      if (match && /mg|mcg|ml|%|iu/i.test(match[2])) {
        name = match[1];
        strength = match[2];
        price = match[3];
        description = match[4].trim();
      } else if (match) {
        name = match[1];
        price = match[2];
        strength = match[3];
        description = match[4].trim();
      }
      category = guessCategory(name);
    }
    const priceNumber = Number(String(price).replace(/[^0-9.]/g, ""));
    if (!name || !Number.isFinite(priceNumber)) {
      failed.push(`${line} — needs a name and a price`);
      continue;
    }
    const product = {
      id: randomUUID(),
      name: String(name).slice(0, 80),
      category: String(category || guessCategory(name)).slice(0, 40),
      strength: String(strength || "Standard").slice(0, 40),
      price: priceNumber,
      description: String(description || "").slice(0, 240),
      image: "/logo.png"
    };
    items.push(product);
    added.push(product);
  }
  saveSiteProducts(items);
  res.json({ ok: true, added: added.length, failed });
});

app.delete("/api/site/products/:id", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  saveSiteProducts(loadSiteProducts().filter(item => item.id !== req.params.id));
  res.json({ ok: true });
});

/* =========================================================
   FULL MANAGE API — real products.json (unlimited control)
   ========================================================= */

app.get("/api/manage/products", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  res.json(products);
});

app.put("/api/manage/products/:id", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid product id." });
  const idx = products.findIndex(p => Number(p.id) === id);
  if (idx === -1) return res.status(404).json({ error: "Product not found." });
  const allowed = ["name", "category", "section", "stock", "unit", "subtitle", "pricePence", "status"];
  const updates = req.body || {};
  for (const key of allowed) {
    if (updates[key] === undefined) continue;
    if (key === "stock" || key === "pricePence") {
      const n = Number(updates[key]);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: `${key} must be a non-negative number.` });
      products[idx][key] = Math.round(n);
      if (key === "stock") {
        const oldStock = getLiveStock(id);
        setInventoryStmt.run(id, Math.round(n));
        notifyRestockIfBack(id, oldStock, Math.round(n)).catch(() => {});
      }
    } else {
      const s = String(updates[key] ?? "").trim().slice(0, 200);
      if (key === "name" && !s) return res.status(400).json({ error: "Name cannot be empty." });
      products[idx][key] = s;
    }
  }
  saveProductsFile();
  res.json({ ok: true, product: products[idx] });
});

app.post("/api/manage/products", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const b = req.body || {};
  if (!b.name || !b.category || !Number.isFinite(Number(b.pricePence))) {
    return res.status(400).json({ error: "name, category and pricePence required." });
  }
  const newId = products.reduce((max, p) => Math.max(max, Number(p.id) || 0), 0) + 1;
  const product = {
    id: newId,
    category: String(b.category),
    section: String(b.section || b.category),
    name: String(b.name),
    stock: Number(b.stock) || 0,
    unit: String(b.unit || "units"),
    subtitle: String(b.subtitle || ""),
    pricePence: Number(b.pricePence),
    status: b.status || "In inventory"
  };
  products.push(product);
  productsById.set(newId, product);
  setInventoryStmt.run(newId, Math.max(0, Math.floor(product.stock)));
  saveProductsFile();
  res.json({ ok: true, product });
});

app.delete("/api/manage/products/:id", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const id = Number(req.params.id);
  const before = products.length;
  products = products.filter(p => Number(p.id) !== id);
  productsById.delete(id);
  if (products.length === before) return res.status(404).json({ error: "Not found." });
  saveProductsFile();
  res.json({ ok: true });
});

app.post("/api/manage/products/raw", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  try {
    const parsed = JSON.parse(req.body?.json || "[]");
    if (!Array.isArray(parsed)) throw new Error("Must be an array");
    for (const p of parsed) {
      if (!p || !Number.isInteger(Number(p.id)) || !p.name || !Number.isFinite(Number(p.pricePence))) {
        throw new Error("Every product needs a numeric id, a name and pricePence.");
      }
    }
    products.length = 0;
    products.push(...parsed);
    productsById.clear();
    for (const p of products) {
      productsById.set(Number(p.id), p);
      // Raw JSON is an explicit admin edit, so its stock numbers become live stock.
      const stock = Number(p.stock);
      setInventoryStmt.run(Number(p.id), Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0);
    }
    saveProductsFile();
    res.json({ ok: true, count: products.length });
  } catch (err) {
    res.status(400).json({ error: err.message || "Invalid JSON" });
  }
});



/* =========================================================
   ADMIN PHONE LOGIN + MANAGE CONTROLS
   ========================================================= */
const adminSessions = new Map();
const adminCodes = new Map();



app.post("/api/admin/request-code", (req, res) => {
  const phone = normalisePhone(req.body?.phone);
  if (!isAdminPhone(phone)) return res.status(403).json({ error: "Not an admin phone." });
  const code = makeCode();
  adminCodes.set(phone, { code, expires: Date.now() + 10 * 60 * 1000, attempts: 0 });
  console.log(`[ADMIN SMS] code requested for an admin phone ending ${phone.slice(-3)} (SMS not configured)`);
  // TODO: send via Twilio when configured
  res.json({ ok: true });
});

app.post("/api/admin/verify-code", (req, res) => {
  const phone = normalisePhone(req.body?.phone);
  const code = String(req.body?.code || "");
  const rec = adminCodes.get(phone);
  if (rec && rec.code !== code) {
    rec.attempts = (rec.attempts || 0) + 1;
    if (rec.attempts >= 5) adminCodes.delete(phone);
  }
  if (!rec || rec.code !== code || Date.now() > rec.expires) return res.status(400).json({ error: "Invalid or expired code." });
  adminCodes.delete(phone);
  const token = randomUUID();
  adminSessions.set(token, { phone, admin: true, createdAt: Date.now() });
  res.json({ ok: true, token });
});

const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;

function adminAuth(req) {
  const token = String(req.headers["x-admin-token"] || "");
  const session = adminSessions.get(token);
  if (!session) return null;
  if (session.createdAt && Date.now() - session.createdAt > ADMIN_SESSION_MS) {
    adminSessions.delete(token);
    return null;
  }
  return session;
}

// The /manage panel logs in with a passkey (x-admin-token); the packing page
// and website log in through Telegram (x-site-token). Both are real admin
// sessions, so every admin endpoint accepts either.
function anyAdmin(req) {
  return adminAuth(req) || siteAdmin(req);
}

app.get("/api/admin/dashboard", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const customers = db.prepare("SELECT COUNT(*) as c FROM customers WHERE verified = 1").get()?.c || 0;
  res.json({ ordersToday: 0, pending: 0, customers, products: products.length });
});

app.get("/api/admin/customers", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const rows = db.prepare("SELECT id, phone, telegram, verified, method, created_at FROM customers ORDER BY created_at DESC").all();
  res.json(rows);
});

app.post("/api/admin/customers/:id/toggle", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  db.prepare("UPDATE customers SET verified = 1 - verified WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

const settingsFile = path.join(DATA_DIR, "store-settings.json");
function loadSettings() {
  try { return JSON.parse(readFileSync(settingsFile, "utf8")); } catch { return { minOrder: MINIMUM_ORDER_PENCE / 100, notice: "" }; }
}
function saveSettings(s) { writeFileSync(settingsFile, JSON.stringify(s, null, 2)); }

app.get("/api/admin/settings", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  res.json(loadSettings());
});

app.post("/api/admin/settings", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const current = loadSettings();
  const next = { ...current };
  const body = req.body || {};
  if (body.minOrder !== undefined) {
    const minOrder = Number(body.minOrder);
    if (!Number.isFinite(minOrder) || minOrder < 0 || minOrder > 10000) {
      return res.status(400).json({ error: "Minimum order must be between 0 and 10000 pounds." });
    }
    next.minOrder = Math.round(minOrder * 100) / 100;
  }
  if (body.notice !== undefined) next.notice = String(body.notice).slice(0, 500);
  saveSettings(next);
  res.json({ ok: true });
});

app.post("/api/admin/sms-settings", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const { twilioSid, twilioToken, twilioFrom } = req.body || {};
  // Store in env-like file for now (do not commit secrets)
  const smsFile = path.join(DATA_DIR, "sms.json");
  writeFileSync(smsFile, JSON.stringify({
    twilioSid: String(twilioSid || "").slice(0, 100),
    twilioToken: String(twilioToken || "").slice(0, 200),
    twilioFrom: String(twilioFrom || "").slice(0, 30)
  }, null, 2), { mode: 0o600 });
  res.json({ ok: true });
});


/* =========================================================
   ADMIN PHONE MANAGEMENT
   ========================================================= */
db.exec(`CREATE TABLE IF NOT EXISTS admin_phones (
  phone TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);`);

function allAdminPhones() {
  const fromEnv = (process.env.ADMIN_PHONES || "").split(",").map(s => s.replace(/\D/g, "")).filter(Boolean);
  const fromDb = db.prepare("SELECT phone FROM admin_phones").all().map(r => r.phone);
  return [...new Set([...fromEnv, ...fromDb])];
}

function isAdminPhone(phone) {
  const clean = normalisePhone(phone);
  return allAdminPhones().includes(clean);
}

app.get("/api/admin/admins", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const rows = allAdminPhones().map(phone => ({ phone }));
  res.json(rows);
});

app.post("/api/admin/admins", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (phone.length < 8) return res.status(400).json({ error: "Invalid phone." });
  db.prepare("INSERT OR IGNORE INTO admin_phones (phone, created_at) VALUES (?, ?)").run(phone, new Date().toISOString());
  res.json({ ok: true });
});

app.delete("/api/admin/admins/:phone", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const phone = String(req.params.phone || "").replace(/\D/g, "");
  db.prepare("DELETE FROM admin_phones WHERE phone = ?").run(phone);
  res.json({ ok: true });
});


/* =========================================================
   ADMIN PASSKEY LOGIN (no SMS required)
   ========================================================= */

function hashPasskey(passkey) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(passkey, salt, 32).toString("hex");
  return salt + ":" + hash;
}
function verifyPasskey(passkey, stored) {
  try {
    if (!stored) return false;
    const [salt, hash] = stored.split(":");
    if (!salt || !hash) return false;
    const test = scryptSync(passkey, salt, 32).toString("hex");
    if (hash.length !== test.length) return false;
    return timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(test, "hex"));
  } catch {
    return false;
  }
}

db.exec(`CREATE TABLE IF NOT EXISTS admin_passkeys (
  phone TEXT PRIMARY KEY,
  passkey TEXT NOT NULL,
  created_at TEXT NOT NULL
);`);

// Admin passkeys come from the ADMIN_PASSKEYS environment variable only:
//   ADMIN_PASSKEYS="447700900001:first long passphrase,447700900002:second passphrase"
// They are stored hashed. Passkeys that were previously stored in plain text
// (they were also committed to the repository) are deleted on startup, so
// they no longer work.
{
  const removed = db.prepare("DELETE FROM admin_passkeys WHERE passkey NOT LIKE '%:%' OR length(passkey) < 90").run();
  if (Number(removed.changes || 0) > 0) {
    console.warn(`[ADMIN] Removed ${removed.changes} plain-text admin passkey(s). Set ADMIN_PASSKEYS to log in to /manage.`);
  }
  const seedAt = new Date().toISOString();
  const upsertPasskey = db.prepare("INSERT OR REPLACE INTO admin_passkeys (phone, passkey, created_at) VALUES (?, ?, ?)");
  const addAdminPhone = db.prepare("INSERT OR IGNORE INTO admin_phones (phone, created_at) VALUES (?, ?)");
  let seeded = 0;
  for (const entry of String(process.env.ADMIN_PASSKEYS || "").split(",")) {
    const at = entry.indexOf(":");
    if (at < 1) continue;
    const phone = String(entry.slice(0, at)).replace(/\D/g, "");
    const passkey = entry.slice(at + 1).trim();
    if (!phone || passkey.length < 12) {
      console.warn("[ADMIN] Ignoring an ADMIN_PASSKEYS entry: needs phone:passphrase with at least 12 characters.");
      continue;
    }
    upsertPasskey.run(phone, hashPasskey(passkey), seedAt);
    addAdminPhone.run(phone, seedAt);
    seeded += 1;
  }
  console.log(seeded ? `[ADMIN] ${seeded} admin passkey(s) loaded from ADMIN_PASSKEYS` : "[ADMIN] ADMIN_PASSKEYS not set: passkey login to /manage is disabled");
}

function normalisePhone(input) {
  let p = String(input || "").replace(/\D/g, "");
  if (p.startsWith("0")) p = "44" + p.slice(1);
  if (p.startsWith("44") === false && p.length === 10) p = "44" + p;
  return p;
}

app.post("/api/admin/passkey-login", (req, res) => {
  const passkey = String(req.body?.passkey || "").trim();
  if (!passkey) return res.status(400).json({ error: "Enter your passkey." });
  const rows = db.prepare("SELECT phone, passkey FROM admin_passkeys").all();
  const match = rows.find(r => verifyPasskey(passkey, r.passkey));
  if (!match) {
    strike(req.ip || "unknown");
    return res.status(400).json({ error: "Invalid passkey." });
  }
  const token = randomUUID();
  adminSessions.set(token, { phone: match.phone, admin: true, createdAt: Date.now() });
  res.json({ ok: true, token });
});


app.get("/manage", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get("/pack", (_req, res) => {
  res.redirect("/manage");
});

app.get("/api/admin/orders", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const ready = [...orders.values()]
    .filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered")
    .sort((a, b) => {
      const dayA = getShippingDay(a)?.getTime() || 0;
      const dayB = getShippingDay(b)?.getTime() || 0;
      if (dayA !== dayB) return dayA - dayB;
      return new Date(a.paidAt || a.createdAt || 0) - new Date(b.paidAt || b.createdAt || 0);
    })
    .map(order => ({
      orderId: order.orderId,
      customerName: order.customerName,
      telegram: order.telegramUsername ? `@${String(order.telegramUsername).replace(/^@/, "")}` : "",
      address: order.address || "",
      phone: order.phone || "",
      fulfilmentStatus: order.fulfilmentStatus || "not_shipped",
      dispatch: formatShippingDay(getShippingDay(order)),
      trackingNumber: order.trackingNumber || "",
      items: formatOrderItems(order.items).split("\n"),
      copyAddress: shippingLabel(order),
      copyOrder: [`#${order.orderId}`, order.customerName, formatOrderItems(order.items)].filter(Boolean).join("\n")
    }));
  res.json({ count: ready.length, orders: ready });
});



app.post("/api/admin/credit", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const telegramId = String(req.body?.telegramId || "").trim();
  const pounds = Number(req.body?.pounds || 0);
  if (!telegramId || !Number.isFinite(pounds) || pounds === 0) {
    return res.status(400).json({ error: "Need telegramId and pounds." });
  }
  const pence = Math.round(pounds * 100);
  addCustomerCredit(telegramId, pence);
  res.json({ ok: true, balancePence: getCustomerCredit(telegramId) });
});

app.post("/api/admin/orders/:id/mark-paid", async (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin required." });
  const id = Number(req.params.id);
  const order = orders.get(id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  // Same path as an on-chain confirmation: deducts stock, credits the
  // affiliate, sends the packing slip and tells the customer.
  const result = await markOrderPaid(order);
  if (!result.ok) return res.status(400).json({ error: result.error || "Could not mark the order paid." });
  res.json({ ok: true, orderId: id });
});

app.post("/api/admin/orders/:id/packed", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const order = orders.get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  order.fulfilmentStatus = "packed";
  order.packedAt = new Date().toISOString();
  saveOrder(order);
  res.json({ ok: true });
});

app.post("/api/admin/orders/:id/tracking", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const order = orders.get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  const tracking = String(req.body?.tracking || "").trim().slice(0, 60);
  if (!tracking) return res.status(400).json({ error: "Enter a tracking number." });
  setOrderTracking(order, tracking).catch(() => {});
  res.json({ ok: true });
});

app.get("/api/admin/promotions", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const promos = promotionsApi.loadPromotions().map(promo => ({
    id: promo.id,
    name: promo.name,
    active: Boolean(promo.active),
    type: promo.type,
    rule: promo.type === "cheapest_half"
      ? `Buy ${Math.max(2, Number(promo.requiredQuantity || 2))}, cheapest half price`
      : promo.type === "fixed_bundle"
      ? `${promo.requiredQuantity} for £${(Number(promo.bundlePricePence || 0) / 100).toFixed(2)}`
      : promo.type === "fixed_amount"
        ? `£${(Number(promo.discountPence || 0) / 100).toFixed(2)} off`
        : `${promo.discountPercent || 0}% off`,
    productCount: (promo.productIds || []).length
  }));
  res.json(promos);
});

app.get("/api/admin/affiliates", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const firstPaid = new Map();
  for (const order of orders.values()) {
    if (order.paymentStatus !== "paid") continue;
    const key = String(order.telegramId || order.customerName || order.orderId);
    const paid = new Date(order.paidAt || order.createdAt || 0).getTime();
    if (!firstPaid.has(key) || paid < firstPaid.get(key).paid) firstPaid.set(key, { order, paid });
  }
  const counts = new Map();
  for (const { order } of firstPaid.values()) {
    const code = String(order.discountCode || "").toUpperCase();
    if (!code) continue;
    counts.set(code, (counts.get(code) || 0) + 1);
  }
  const rows = affiliateCodes.map(affiliate => {
    const record = referralEarnings.get(affiliate.code) || {};
    return {
      code: affiliate.code,
      owner: affiliate.owner,
      newCustomers: counts.get(affiliate.code) || 0,
      owed: Number(record.balancePence || 0) / 100,
      earned: Number(record.totalEarnedPence || 0) / 100,
      paid: Number(record.paidOutPence || 0) / 100
    };
  });
  res.json(rows);
});

app.get("/api/admin/all-orders", (req, res) => {
  if (!anyAdmin(req)) return res.status(401).json({ error: "Admin login required." });
  const list = [...orders.values()]
    .sort((a, b) => new Date(b.paidAt || b.createdAt || 0) - new Date(a.paidAt || a.createdAt || 0))
    .slice(0, 80)
    .map(order => ({
      orderId: order.orderId,
      customerName: order.customerName,
      telegram: order.telegramUsername ? `@${String(order.telegramUsername).replace(/^@/, "")}` : "",
      paymentStatus: order.paymentStatus,
      fulfilmentStatus: order.fulfilmentStatus || "not_shipped",
      total: Number(order.totalPence || 0) / 100,
      dispatch: order.paymentStatus === "paid" ? formatShippingDay(getShippingDay(order)) : "",
      items: formatOrderItems(order.items).split("\n")
    }));
  res.json(list);
});

app.get("/kage-basket.js", (_req, res) => {
  res.type("application/javascript");
  res.send(`(function () {
  var box = document.createElement("div");
  box.id = "kage-live-promo";
  box.style.cssText = "margin:12px 16px;padding:12px 14px;border-radius:14px;background:#fff8e8;border:1px solid #e6d3a1;color:#3b2a12;font:600 14px/1.4 sans-serif;";
  function place() {
    if (box.parentNode) return;
    var heading = Array.from(document.querySelectorAll("h1,h2")).find(function (el) {
      return /kage supps/i.test(el.textContent || "");
    });
    var host = heading ? heading.parentNode : document.body;
    if (heading && heading.nextSibling) host.insertBefore(box, heading.nextSibling);
    else host.appendChild(box);
  }
  function money(pence) {
    return "£" + (Number(pence || 0) / 100).toFixed(2);
  }
  function readBasket() {
    var keys = ["basket", "cart", "kage-cart", "kageCart"];
    for (var i = 0; i < keys.length; i++) {
      try {
        var saved = JSON.parse(localStorage.getItem(keys[i]) || "null");
        if (Array.isArray(saved) && saved.length) return saved;
        if (saved && Array.isArray(saved.items)) return saved.items;
      } catch (err) {}
    }
    return [];
  }
  function render(promos, quote) {
    place();
    var lines = "";
    if (promos && promos.length) {
      var names = promos.map(function (promo) { return promo.name; }).join(", ");
      lines = names + " is live. It is taken off before any referral code. ";
    }
    if (quote && quote.spendThreshold && quote.spendThreshold.minPence) {
      var st = quote.spendThreshold;
      if (st.applied) {
        lines += st.percent + "% off applied! ";
      } else if (quote.subtotalPence < st.minPence) {
        var more = st.minPence - (quote.subtotalPence || 0);
        lines += "Spend " + money(more) + " more for " + st.percent + "% off. ";
      }
    }
    if (quote && quote.promotionDiscountPence > 0) {
      lines += "Basket " + money(quote.subtotalPence) + " − " + money(quote.promotionDiscountPence) + " = " + money(quote.totalBeforeCodesPence) + " before referral.";
    } else if (!lines) {
      lines = "No promotion is live.";
    }
    box.textContent = lines.trim() || "Add items to see offers.";
  }
  function refresh() {
    fetch("/api/promotions").then(function (response) { return response.json(); }).then(function (promos) {
      var items = readBasket();
      if (!items.length) return render(promos || [], null);
      return fetch("/api/basket-quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: items })
      }).then(function (response) { return response.json(); }).then(function (quote) {
        render(promos || [], quote);
      });
    }).catch(function () {});
  }
  refresh();
  setInterval(refresh, 4000);
  fetch("/api/theme").then(function (response) { return response.json(); }).then(function (data) {
    if (!data || !data.theme || data.theme.id !== "halloween") return;
    var style = document.createElement("style");
    style.textContent = ":root{--gold:#ff8c00;--gold-dark:#e07000}.price{color:#ff8c00 !important}.brand{color:#ff8c00}.card,.product-card{border-color:#111}.tabs button,.section-chip{border-color:#111}.min-bar{border-color:#111}.promo-banner{border-color:#111}.topbar{border-bottom-color:#111}";
    document.head.appendChild(style);
  }).catch(function () {});
})();`);
});

app.get("/kage-spin.js", (_req, res) => {
  res.type("application/javascript");
  res.send(`(function () {
  if (document.getElementById("kage-spin-logo")) return;
  var sources = ["/logo.png", "/logo.jpg", "/logo.webp", "/kage.png", "/icon.png", "/favicon.ico"];
  var img = new Image();
  var index = 0;
  function heading() {
    return Array.from(document.querySelectorAll("h1,h2,.brand,.title")).find(function (el) {
      return /kage supps/i.test(el.textContent || "");
    }) || null;
  }
  function mount(src) {
    var title = heading();
    if (title) {
      title.childNodes.forEach(function (node) {
        if (node.nodeType === 3 && node.textContent.indexOf("⚡") !== -1) {
          node.textContent = node.textContent.replace(/⚡/g, "");
        }
      });
      Array.from(title.querySelectorAll("span,i,em")).forEach(function (el) {
        if ((el.textContent || "").indexOf("⚡") !== -1) el.remove();
      });
    }
    var badge = document.createElement("span");
    badge.id = "kage-spin-logo";
    badge.style.cssText = "display:inline-flex;width:28px;height:28px;margin-left:8px;border-radius:50%;overflow:visible;vertical-align:middle;background:transparent;perspective:200px;";
    var el = document.createElement(src ? "img" : "span");
    if (src) {
      el.src = src;
      el.alt = "Kage Supps";
      el.style.cssText = "width:100%;height:100%;object-fit:cover;"; el.style.animation = "kageSpin 2.8s linear infinite"; el.style.transformStyle = "preserve-3d"; el.style.backfaceVisibility = "visible";
    } else {
      el.textContent = "K";
      el.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#b8860b;font:700 16px sans-serif;"; el.style.animation = "kageSpin 2.8s linear infinite"; el.style.transformStyle = "preserve-3d"; el.style.backfaceVisibility = "visible";
    }
    badge.appendChild(el);
    var style = document.createElement("style");
    style.textContent = "@keyframes kageSpin{from{transform:rotateY(0deg)}to{transform:rotateY(360deg)}}";
    document.head.appendChild(style);
    if (title) title.appendChild(badge);
    else {
      badge.style.position = "fixed";
      badge.style.top = "64px";
      badge.style.right = "16px";
      badge.style.zIndex = "99999";
      document.body.appendChild(badge);
    }
  }
  function tryNext() {
    if (index >= sources.length) return mount("");
    var src = sources[index++];
    img.onload = function () { mount(src); };
    img.onerror = tryNext;
    img.src = src;
  }
  function begin() {
    if (heading() || document.body) tryNext();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", begin);
  else begin();
})();`);
});

const assetVersions = new Map();
function assetVersion(file) {
  try {
    const full = path.join(__dirname, "public", file);
    const stamp = statSync(full).mtimeMs;
    const cached = assetVersions.get(file);
    if (cached && cached.stamp === stamp) return cached.version;
    const version = createHash("sha1").update(readFileSync(full)).digest("hex").slice(0, 10);
    assetVersions.set(file, { stamp, version });
    return version;
  } catch {
    return "0";
  }
}

app.use((req, res, next) => {
  const acceptsHtml = String(req.headers.accept || "").includes("text/html");
  const isPage = req.method === "GET" && (req.path === "/" || req.path.endsWith(".html"));
  if (!acceptsHtml || !isPage) return next();

  const publicDir = path.join(__dirname, "public");
  const filePath = req.path === "/"
    ? path.join(publicDir, "index.html")
    : path.resolve(publicDir, "." + path.posix.normalize("/" + req.path));
  if (!filePath.startsWith(publicDir + path.sep)) return next();

  try {
    let html = readFileSync(filePath, "utf8");
    // Stamp script/stylesheet links with a hash of the file, so phones load
    // the new version as soon as it changes instead of an old cached copy.
    html = html.replace(/(src|href)="\/(app\.js|style\.css|web\.js|site\.css|shop\.css|admin\.js|pack\.js)(\?v=[^"]*)?"/g,
      (_match, attr, file) => `${attr}="/${file}?v=${assetVersion(file)}"`);
    if (!html.includes("kage-spin.js")) {
      html = html.replace(
        "</body>",
        '<script src="/kage-spin.js"></script><script src="/kage-basket.js"></script></body>'
      );
    }
    res.type("html").send(html);
  } catch {
    next();
  }
});


app.use(
  express.static(
    path.join(__dirname, "public")
  )
);

/* =========================================================
   MEMORY
   ========================================================= */


function findOrdersByName(query, list) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return [];
  const words = needle.split(/\s+/).filter(Boolean);
  return list.filter(order => {
    const name = String(order.customerName || "").toLowerCase();
    const username = String(order.telegramUsername || "").toLowerCase();
    const haystack = `${name} ${username}`;
    return words.every(word => haystack.includes(word));
  }).sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
}

// A UK postcode anywhere in the text, e.g. "SW1A 1AA", "m11ae".
const UK_POSTCODE = /\b(?:GIR\s*0AA|[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;

function splitAddressForLabel(address) {
  const lines = String(address || "").split(/\n|,/).map(line => line.trim()).filter(Boolean);
  const postcodeIndex = [...lines].reverse().findIndex(line => /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(line));
  if (postcodeIndex === -1) return { lines, postcode: "" };
  const index = lines.length - 1 - postcodeIndex;
  return { lines: lines.filter((_, i) => i !== index), postcode: lines[index].toUpperCase() };
}

// A line that looks like a person's name rather than part of an address.
function looksLikeName(line) {
  const text = String(line || "").trim();
  return Boolean(text) && !/\d/.test(text) && !/@/.test(text) && text.split(/\s+/).length <= 4 && text.length <= 40;
}

// The name to print on the label. Customers are asked to put their name on
// the first line; if they started with the street instead, use the name on
// their Telegram account.
function shippingName(order) {
  const first = splitAddressForLabel(order.address).lines[0];
  if (looksLikeName(first)) return first;
  if (looksLikeName(order.customerName)) return order.customerName;
  return String(order.telegramName || "").trim() || String(order.telegramUsername || "").replace(/^@/, "") || "No name";
}

// The whole shipping label as one block, ready to copy:
// name, address lines, postcode, phone (email lines left off).
function shippingLabel(order) {
  const split = splitAddressForLabel(order.address);
  const lines = split.lines.filter(line => !/@/.test(line));
  const name = shippingName(order);
  if (lines.length && lines[0].toLowerCase() === name.toLowerCase()) lines.shift();
  // Phone numbers typed into the address box go after the postcode.
  const isPhone = line => !/[a-z]/i.test(line) && line.replace(/\D/g, "").length >= 10;
  const addressLines = lines.filter(line => !isPhone(line));
  const phoneLines = lines.filter(isPhone);
  const phone = String(order.phone || "").trim();
  const phoneDigits = phone.replace(/\D/g, "");
  const phoneListed = phoneDigits && phoneLines.some(line => line.replace(/\D/g, "").includes(phoneDigits));
  return [name, ...addressLines, split.postcode, ...phoneLines, phoneListed ? "" : phone].filter(Boolean).join("\n");
}

async function sendLabelParts(chatId, order) {
  const tg = order.telegramUsername
    ? `@${String(order.telegramUsername).replace(/^@/, "")}`
    : (order.telegramName || "");
  const itemLines = formatOrderItems(order.items);
  const tracking = order.trackingNumber ? `Tracking: ${order.trackingNumber}` : "";

  // Label on its own, with blank lines around it, so it copies cleanly.
  const note = [
    `📦 Order #${order.orderId}${tg ? ` · ${tg}` : ""}`,
    shippingLabel(order),
    itemLines,
    tracking
  ].filter(Boolean).join("\n\n");

  await safeSendMessage(chatId, note, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🚫 Out of stock", callback_data: `oos_${order.orderId}` },
          { text: "🏷 Label done", callback_data: `labeldone_${order.orderId}` }
        ],
        [
          { text: "🚚 Add tracking", callback_data: `admin_tracking_${order.orderId}` }
        ]
      ]
    }
  });
}

// Next address in the rotation for a new order.
function nextPaymentAddress() {
  if (!paymentAddresses.length) return legacyReceivingAddress;
  const index = Number(getMetaValue("payment_address_next") || 0) % paymentAddresses.length;
  setMetaValue("payment_address_next", String((index + 1) % paymentAddresses.length));
  return paymentAddresses[index];
}

// The address this order was shown (older orders: the old single address).
function paymentAddressFor(order) {
  return order?.paymentAddress || legacyReceivingAddress;
}

function getPackingChatId() {
  return getMetaValue("packing_chat_id") || "";
}

function extractStrength(name, subtitle) {
  const source = `${name || ""} ${subtitle || ""}`;
  const mgml = source.match(/(\d+(?:\.\d+)?)\s*mg\s*\/\s*ml/i);
  if (mgml) return `${mgml[1]}mg/ml`;
  const mg = source.match(/(\d+(?:\.\d+)?)\s*mg/i);
  if (mg) return `${mg[1]}mg`;
  const pct = source.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pct) return `${pct[1]}%`;
  return "";
}

function getLondonDate(date = new Date()) {
  return new Date(date.toLocaleString("en-US", { timeZone: "Europe/London" }));
}

// "YYYY-MM-DD" for the London calendar day. Do not build this from
// toLocaleString("en-GB"): new Date() misreads dd/mm/yyyy as mm/dd/yyyy.
function londonDayKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function getShippingDay(order) {
  const created = new Date(order.paidAt || order.createdAt || Date.now());
  const london = getLondonDate(created);
  const day = london.getDay(); // 0 Sun, 1 Mon, 2 Tue, 3 Wed, 4 Thu, 5 Fri, 6 Sat
  const minutes = london.getHours() * 60 + london.getMinutes();

  const cutoffs = { 1: 12 * 60, 3: 12 * 60, 5: 10 * 60 }; // Mon 12pm, Wed 12pm, Fri 10am
  const shippingDays = [1, 3, 5];

  // If it's a shipping day and before the cut-off, ship that day
  if (shippingDays.includes(day) && minutes < cutoffs[day]) {
    return startOfDay(london);
  }

  // Otherwise next shipping day
  const next = new Date(london);
  next.setDate(next.getDate() + 1);
  next.setHours(0, 0, 0, 0);
  while (!shippingDays.includes(next.getDay())) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

// When the order was placed, in UK time: "Mon 30 Nov, 14:05"
// (short form for buttons: "30 Nov 14:05").
function formatOrderedAt(order, short = false) {
  const when = new Date(order?.createdAt || 0);
  if (!when.getTime()) return "unknown";
  const options = short
    ? { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }
    : { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false };
  return when.toLocaleString("en-GB", options).replace(/,(?= \d{2}:)/, short ? "" : ",");
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function formatShippingDay(date) {
  return date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" });
}

async function sendShippingStages(chatId) {
  const toSend = [...orders.values()].filter(order =>
    order.paymentStatus === "paid" &&
    order.fulfilmentStatus !== "shipped" &&
    order.fulfilmentStatus !== "delivered" &&
    !order.trackingNumber &&
    !(order.cleared || []).includes("dispatch")
  );

  const groups = new Map();
  for (const order of toSend) {
    const day = getShippingDay(order);
    const key = day ? day.toISOString().slice(0, 10) : "unknown";
    if (!groups.has(key)) groups.set(key, { date: day, orders: [] });
    groups.get(key).orders.push(order);
  }

  const sorted = [...groups.values()].sort((a, b) => (a.date?.getTime() || 0) - (b.date?.getTime() || 0));
  if (!sorted.length) {
    return safeSendMessage(chatId, "📦 Nothing to ship right now.");
  }

  const lines = sorted.map(group => {
    const header = `📅 ${group.date ? formatShippingDay(group.date) : "Unknown"} (${group.orders.length})`;
    const items = group.orders.slice(0, 12).map(order => {
      const units = (order.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      const packed = order.fulfilmentStatus === "packed" ? " ✅" : "";
      return `#${order.orderId} · ${shippingName(order)} · ${units}u${packed}`;
    }).join("\n");
    const more = group.orders.length > 12 ? `\n+ ${group.orders.length - 12} more` : "";
    return `${header}\n${items}${more}`;
  });

  return safeSendMessage(chatId, `📦 TO SHIP\n\n${lines.join("\n\n")}`);
}

// Which exact product this is, e.g. "30ml vial", "40mcg • 100 tablets per
// tub". Normally just the strength (first part of the subtitle); if another
// product with the same name has the same strength, the pack size is added
// so the two can never be confused on an order sheet.
function productVariantLabel(item) {
  const product = productsById.get(Number(item.id));
  const name = String(item.name || product?.name || "");
  const subtitle = String(item.subtitle || product?.subtitle || "").trim();
  if (!subtitle) return "";
  const parts = subtitle.split(/\s*•\s*/).filter(Boolean);
  const first = parts[0] || subtitle;
  const sameFirst = [...productsById.values()].filter(other =>
    Number(other.id) !== Number(item.id) &&
    String(other.name || "").toLowerCase() === name.toLowerCase() &&
    String(other.subtitle || "").split(/\s*•\s*/)[0].toLowerCase() === first.toLowerCase()
  );
  return sameFirst.length ? parts.join(" • ") : first;
}

function formatOrderItem(item) {
  const qty = Number(item.quantity || 0);
  const product = productsById.get(Number(item.id));
  const name = item.name || product?.name || "Item";
  const label = productVariantLabel(item);
  return `${qty} × ${name}${label ? ` (${label})` : ""}`;
}

function formatOrderItems(items) {
  const combined = new Map();
  for (const item of items || []) {
    const product = productsById.get(Number(item.id));
    const name = item.name || product?.name || "Item";
    const subtitle = item.subtitle || product?.subtitle || "";
    const strength = extractStrength(name, subtitle);
    const key = `${Number(item.id)}|${name}|${strength}`;
    const existing = combined.get(key);
    if (existing) existing.quantity += Number(item.quantity || 0);
    else combined.set(key, { ...item, quantity: Number(item.quantity || 0) });
  }
  return [...combined.values()].map(formatOrderItem).join("\n") || "No items";
}

// Royal Mail tracking numbers look like AB123456789GB.
function trackingLink(tracking) {
  const t = String(tracking || "").trim().toUpperCase();
  return /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(t) ? `https://www.royalmail.com/track-your-item#/tracking-results/${t}` : "";
}

// The one place tracking is added to an order, whichever way it was
// entered (packing group, /tracking, Add tracking button, name lists,
// /pack page). Saves it on the order the customer sees in My Orders and
// sends them the same dispatch message with a tracking link.
async function setOrderTracking(order, trackingRaw) {
  const tracking = String(trackingRaw || "").trim().replace(/\s+/g, "").toUpperCase().slice(0, 60);
  if (!order || !tracking) return null;
  const already = order.trackingNumber === tracking;
  order.trackingNumber = tracking;
  order.fulfilmentStatus = "shipped";
  order.shippedAt = order.shippedAt || new Date().toISOString();
  order.trackingAddedAt = new Date().toISOString();
  saveOrder(order);
  if (order.telegramId && !already) {
    const link = trackingLink(tracking);
    await safeSendMessage(
      order.telegramId,
      `📦 Your order has been dispatched\n\nOrder #${order.orderId}\n\nTracking:\n${tracking}${link ? `\n\nTrack it here:\n${link}` : ""}\n\nYou can also see this in 📦 My Orders.\n\nTap below when it arrives.`,
      { reply_markup: { inline_keyboard: [[{ text: "✅ I've received it", callback_data: `received_${order.orderId}` }]] } }
    );
  }
  return tracking;
}

async function sendPackingSlip(order) {
  const packingChat = getPackingChatId();
  const ids = new Set();
  if (packingChat) ids.add(String(packingChat));
  for (const id of configuredAdminIds) ids.add(String(id));
  if (adminTelegramId) ids.add(String(adminTelegramId));
  for (const id of ids) {
    await sendLabelParts(id, order);
  }
}

function lowStockLimit() {
  const saved = Number(getMetaValue("low_stock_limit") || 5);
  return Number.isFinite(saved) && saved >= 0 ? saved : 5;
}

function pingLowStock(productId) {
  const product = productsById.get(Number(productId));
  if (!product) return;
  const stock = getLiveStock(productId);
  if (stock === null) return;
  const limit = lowStockLimit();
  const key = `lowstock_pinged:${productId}`;
  if (stock > 0 && stock <= limit) {
    if (getMetaValue(key) === "1") return;
    setMetaValue(key, "1");
    notifyAdmins(`📉 LOW STOCK\n\n#${product.id} ${product.name}\n${stock} left`).catch(() => {});
    return;
  }
  if (stock > limit && getMetaValue(key) === "1") setMetaValue(key, "0");
}

const orders = new Map();
const liveBaskets = new Map();
const discountCodes = new Map();
const referralEarnings = new Map();

let nextOrderId = 1001;

/* =========================================================
   LOAD SAVED DATA
   ========================================================= */

for (
  const row of db
    .prepare("SELECT id, json FROM orders")
    .all()
) {
  try {
    orders.set(
      Number(row.id),
      JSON.parse(row.json)
    );
  } catch {}
}

for (
  const row of db
    .prepare("SELECT code, json FROM discount_codes")
    .all()
) {
  try {
    discountCodes.set(
      String(row.code).toUpperCase(),
      JSON.parse(row.json)
    );
  } catch {}
}

for (
  const row of db
    .prepare("SELECT code, json FROM referral_earnings")
    .all()
) {
  try {
    referralEarnings.set(
      String(row.code).toUpperCase(),
      JSON.parse(row.json)
    );
  } catch {}
}

const savedNextOrderId = db
  .prepare(
    "SELECT value FROM meta WHERE key = ?"
  )
  .get("nextOrderId");

if (savedNextOrderId) {
  nextOrderId =
    Number(savedNextOrderId.value) ||
    1001;
}

/* =========================================================
   HELPERS
   ========================================================= */


function money(pence) {
  return `£${(
    Number(pence || 0) / 100
  ).toFixed(2)}`;
}

function getSeasonalTheme(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const month = parts.find(part => part.type === "month")?.value;
  const day = parts.find(part => part.type === "day")?.value;
  if (month === "10" && day === "31") {
    return { id: "halloween", label: "Halloween", greeting: "🎃 Happy Halloween" };
  }
  return null;
}

function normaliseCode(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

function normaliseUsername(value) {
  return String(value || "")
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
}

function saveOrder(order) {
  orders.set(
    Number(order.orderId),
    order
  );

  upsertOrderStmt.run(
    Number(order.orderId),
    JSON.stringify(order)
  );
}

function saveNextOrderId(value) {
  nextOrderId = value;

  upsertMetaStmt.run(
    "nextOrderId",
    String(value)
  );
}

function getMetaValue(key, fallback = null) {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(key);

  return row ? row.value : fallback;
}

function setMetaValue(key, value) {
  upsertMetaStmt.run(
    key,
    String(value)
  );
}

function getStorewidePromo() {
  return {
    code: normaliseCode(
      getMetaValue(
        "storewidePromo:code",
        STOREWIDE_PROMO_DEFAULTS.code
      )
    ),
    discountPercent: Number(
      getMetaValue(
        "storewidePromo:discountPercent",
        STOREWIDE_PROMO_DEFAULTS.discountPercent
      )
    ) || STOREWIDE_PROMO_DEFAULTS.discountPercent,
    active: ["true", "1"].includes(String(
      getMetaValue(
        "storewidePromo:active",
        STOREWIDE_PROMO_DEFAULTS.active ? "true" : "false"
      )
    ))
  };
}

function isStorewidePromoLive(promo = getStorewidePromo()) {
  return Boolean(
    promo &&
    promo.active
  );
}

function getSpendThresholdPromo() {
  const active = String(getMetaValue("spendThreshold:active", "false")) === "true";
  const minPence = Number(getMetaValue("spendThreshold:minPence", "15000")) || 15000;
  const percent = Number(getMetaValue("spendThreshold:percent", "15")) || 15;
  return {
    active,
    minPence: Math.max(0, Math.round(minPence)),
    percent: Math.max(0, Math.min(100, percent))
  };
}

function spendThresholdDiscountForSubtotal(subtotalPence, promo = getSpendThresholdPromo()) {
  if (!promo || !promo.active) return 0;
  const sub = Number(subtotalPence) || 0;
  if (sub < promo.minPence) return 0;
  const discount = Math.round(sub * (promo.percent / 100));
  return Math.min(sub, Math.max(0, discount));
}

function getAffiliateEarningsText() {
  let totalBalancePence = 0;
  let totalEarnedPence = 0;
  let totalPaidOutPence = 0;

  const sections = affiliateCodes.map(affiliate => {
    const record = referralEarnings.get(affiliate.code);
    const balancePence = Number(record?.balancePence || 0);
    const totalEarnedPenceForCode = Number(record?.totalEarnedPence || 0);
    const paidOutPence = Number(record?.paidOutPence || 0);

    totalBalancePence += balancePence;
    totalEarnedPence += totalEarnedPenceForCode;
    totalPaidOutPence += paidOutPence;

    return `👤 ${affiliate.owner}
Code: ${affiliate.code}

Currently owed:
${money(balancePence)}

Lifetime earned:
${money(totalEarnedPenceForCode)}

Paid out:
${money(paidOutPence)}`;
  });

  return `💰 AFFILIATE EARNINGS

${sections.join("\n\n")}

━━━━━━━━━━━━━━

TOTAL CURRENTLY OWED:
${money(totalBalancePence)}

TOTAL AFFILIATE EARNINGS:
${money(totalEarnedPence)}

TOTAL PAID OUT:
${money(totalPaidOutPence)}`;
}

function saveDiscountCode(
  code,
  record
) {
  const clean = normaliseCode(code);

  discountCodes.set(
    clean,
    record
  );

  upsertDiscountStmt.run(
    clean,
    JSON.stringify(record)
  );
}

function saveReferralEarnings(
  code,
  record
) {
  const clean = normaliseCode(code);

  referralEarnings.set(
    clean,
    record
  );

  upsertReferralStmt.run(
    clean,
    JSON.stringify(record)
  );
}

function calculateDiscount(
  subtotalPence,
  record
) {
  if (!record) {
    return 0;
  }

  if (
    record.discountType ===
    "percent"
  ) {
    return Math.min(
      subtotalPence,
      Math.round(
        subtotalPence *
        (
          Number(record.discountValue) /
          100
        )
      )
    );
  }

  return Math.min(
    subtotalPence,
    Number(
      record.discountValue ||
      0
    )
  );
}

function orderBelongsToViewer(
  order,
  viewer
) {
  if (
    viewer.telegramId &&
    order.telegramId &&
    String(viewer.telegramId) ===
      String(order.telegramId)
  ) {
    return true;
  }

  const a = normaliseUsername(
    order.telegramUsername
  );

  const b = normaliseUsername(
    viewer.telegramUsername
  );

  if (a && b && a === b) return true;

  // Also match if either side has the username stored differently
  if (a && b && (a.includes(b) || b.includes(a))) return true;

  // Fallback: match by customer name if Telegram was not saved on the order
  if (!order.telegramId && !order.telegramUsername && viewer.telegramUsername) {
    const name = String(order.customerName || "").toLowerCase().trim();
    const uname = normaliseUsername(viewer.telegramUsername);
    if (name && uname && name.includes(uname)) return true;
  }

  return false;
}

// Only this Telegram account can turn the bot (shop) on and off. Other
// admins don't see the button and can't use it.
const SHOP_SWITCH_OWNER_ID = "8792155848";

// Safety net: an error while handling one message or button press is logged
// instead of stopping the whole bot (Render would otherwise restart it, the
// same message would arrive again, and it would crash again).
process.on("unhandledRejection", err => {
  console.error("UNHANDLED ERROR (bot kept running):", err?.stack || err);
});
process.on("uncaughtException", err => {
  console.error("UNCAUGHT ERROR (bot kept running):", err?.stack || err);
});

function canSwitchShop(userId) {
  return userId !== undefined && userId !== null && String(userId) === SHOP_SWITCH_OWNER_ID;
}

function isAdmin(userId) {
  if (
    userId === undefined ||
    userId === null
  ) {
    return false;
  }

  return configuredAdminIds.has(
    String(userId)
  );
}

/* =========================================================
   AFFILIATE CODE SETUP
   Existing earnings are preserved.
   ========================================================= */

for (const affiliate of affiliateCodes) {
  saveDiscountCode(
    affiliate.code,
    {
      code: affiliate.code,
      discountType: "percent",
      discountValue: affiliate.discountPercent ?? AFFILIATE_DISCOUNT_PERCENT,
      referralOwner: affiliate.owner,
      commissionPercent: AFFILIATE_COMMISSION_PERCENT,
      cashOnly: true,
      active: REFERRAL_CODES_ENABLED,
      protected: true
    }
  );

  if (!referralEarnings.has(affiliate.code)) {
    saveReferralEarnings(
      affiliate.code,
      {
        code: affiliate.code,
        owner: affiliate.owner,
        balancePence: 0,
        totalEarnedPence: 0,
        paidOutPence: 0,
        cashOnly: true
      }
    );
  } else {
    const existing = referralEarnings.get(affiliate.code);
    existing.owner = affiliate.owner;
    existing.cashOnly = true;
    existing.balancePence = Number(existing.balancePence || 0);
    existing.totalEarnedPence = Number(existing.totalEarnedPence || 0);
    existing.paidOutPence = Number(existing.paidOutPence || 0);

    saveReferralEarnings(
      affiliate.code,
      existing
    );
  }
}

// With referral codes switched off, every referral code in the database
// (including ones not in the list above) is turned off too.
if (!REFERRAL_CODES_ENABLED) {
  for (const [code, record] of discountCodes) {
    if (record && record.active !== false) {
      record.active = false;
      saveDiscountCode(code, record);
    }
  }
}

// Remove retired affiliate codes that may still be in the database
for (const retired of ["BENS33"]) {
  const record = discountCodes.get(retired);
  if (record) {
    record.active = false;
    saveDiscountCode(retired, record);
  }
}

// Seed the store-wide promo only when no saved value exists.
// Old startsAt/endsAt values can remain in SQLite; they are ignored.
if (getMetaValue("storewidePromo:code") === null) {
  setMetaValue("storewidePromo:code", STOREWIDE_PROMO_DEFAULTS.code);
}
if (getMetaValue("storewidePromo:discountPercent") === null) {
  setMetaValue("storewidePromo:discountPercent", STOREWIDE_PROMO_DEFAULTS.discountPercent);
}
// The on/off state is only seeded when missing, so the admin toggle survives
// restarts and redeploys.
// One-off repair: switch back on promotions that were paused automatically
// by the "One buyer only" setting after a sale. Promotions paused by hand
// are left alone (they have no usedByOrderId).
// One-off: Memantine 5mg (#242) and 10mg (#248) become one product,
// #242 Memantine 10mg at £6, with 20 strips available. Orders that
// haven't gone out yet are switched to it so packing slips say 10mg.
if (getMetaValue("fix:memantine_10mg_v1") !== "done") {
  const KEEP = 242, DROP = 248, AVAILABLE = 20;
  const notSentYet = order => ["awaiting_payment", "payment_submitted", "paid"].includes(order.paymentStatus) &&
    !["shipped", "delivered", "cancelled"].includes(order.fulfilmentStatus);
  let switched = 0;
  for (const order of orders.values()) {
    if (!notSentYet(order)) continue;
    let changed = false;
    for (const item of order.items || []) {
      if (Number(item.id) === KEEP || Number(item.id) === DROP) {
        item.id = KEEP;
        item.name = "Memantine";
        item.subtitle = "10mg • 10 tablets per strip";
        changed = true;
      }
    }
    if (changed) { saveOrder(order); switched += 1; }
  }
  // Exactly what the admin said is available to sell.
  setInventoryStmt.run(KEEP, AVAILABLE);
  db.prepare("DELETE FROM inventory WHERE product_id = ?").run(DROP);
  promotionsApi.clearPriceOverride(KEEP);
  promotionsApi.clearPriceOverride(DROP);
  const keep = productsById.get(KEEP);
  if (keep) Object.assign(keep, { subtitle: "10mg • 10 tablets per strip", pricePence: 600, purchasable: true });
  const dropIndex = products.findIndex(product => Number(product.id) === DROP);
  if (dropIndex !== -1) products.splice(dropIndex, 1);
  productsById.delete(DROP);
  try { saveProductsFile(); } catch {}
  console.log(`Memantine: merged into #${KEEP} 10mg £6, stock ${AVAILABLE}, ${switched} order(s) switched`);
  setMetaValue("fix:memantine_10mg_v1", "done");
}

// One-off: stock delivery of 2 Dec 2026 (stock_items.csv).
// - `add` goes on top of whatever is live now (nothing sold is lost).
// - Glutathione 600mg is set to 30 in total: the 30 vials on the shelf,
//   less any already set aside for paid orders that haven't gone out.
// - New products get the next free id, unless one with the same name and
//   subtitle already exists, in which case stock is added to that one.
// Runs once; public/products.json stock numbers are deliberately left as they
// were so the deploy doesn't add the same delivery a second time.
if (getMetaValue("fix:stock_delivery_2026_12_02") !== "done") {
  const report = [];
  const live = id => Number(getInventoryStmt.get(Number(id))?.stock || 0);
  const applyUpdate = (id, { add = 0, setTotal = null, fields = {}, priceChanged = false }) => {
    const product = productsById.get(Number(id));
    if (!product) { report.push(`#${id} not found, skipped`); return; }
    const before = live(id);
    const after = setTotal !== null ? Math.max(0, setTotal) : before + add;
    setInventoryStmt.run(Number(id), after);
    product.stock = after;
    Object.assign(product, fields);
    if (after > 0) product.purchasable = true;
    if (priceChanged) promotionsApi.clearPriceOverride(Number(id));
    report.push(`#${id} ${product.name} ${product.subtitle || ""}: ${before} → ${after}`);
  };

  applyUpdate(212, { add: 30 });                                      // Oral Minoxidil 5mg
  applyUpdate(188, { add: 30 });                                      // Melatonin 60mg
  applyUpdate(170, { add: 14, fields: { subtitle: "500mg • 20 tablets per strip" } }); // Metformin 500mg
  applyUpdate(189, { add: 30 });                                      // Melatonin 10mg
  applyUpdate(233, { add: 25 });                                      // Ketotifen 1mg
  applyUpdate(203, { add: 10, fields: { pricePence: 400 }, priceChanged: true }); // Accutane 10mg £4
  applyUpdate(147, { add: 10 });                                      // Glutathione 1500mg
  applyUpdate(149, { add: 10 });                                      // Cagri 10mg

  // Glutathione 600mg: 30 vials in total.
  {
    const ID = 146, ON_SHELF = 30;
    const notSentYet = order => !["shipped", "delivered", "cancelled"].includes(order.fulfilmentStatus);
    const setAside = [...orders.values()]
      .filter(order => order.paymentStatus === "paid" && order.stockDeducted && notSentYet(order))
      .flatMap(order => order.items || [])
      .filter(item => Number(item.id) === ID)
      .reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    applyUpdate(ID, { setTotal: ON_SHELF - setAside });
    if (setAside) report.push(`(${setAside} Glutathione 600mg set aside for paid orders not yet sent)`);
  }

  // New products.
  const newProducts = [
    { name: "Memantine", subtitle: "5mg • 10 tablets per strip", category: "Pharma", section: "Neurology & Wakefulness", pricePence: 400, stock: 30 },
    { name: "Accutane", subtitle: "20mg • 10 tablets per strip", category: "Pharma", section: "Hair & Skin", pricePence: 600, stock: 10 },
    { name: "L-Carnitine", subtitle: "600mg vial", category: "Peps", section: "Metabolic Research", pricePence: 1500, stock: 20 }
  ];
  for (const entry of newProducts) {
    const existing = products.find(product =>
      String(product.name).toLowerCase() === entry.name.toLowerCase() &&
      String(product.subtitle || "").toLowerCase() === entry.subtitle.toLowerCase());
    if (existing) {
      applyUpdate(existing.id, { add: entry.stock, fields: { pricePence: entry.pricePence }, priceChanged: true });
      continue;
    }
    const usedIds = [
      ...products.map(product => Number(product.id)),
      ...db.prepare("SELECT product_id FROM inventory").all().map(row => Number(row.product_id))
    ].filter(Number.isFinite);
    const id = Math.max(250, ...usedIds) + 1;
    const product = { id, ...entry, unit: "items", purchasable: true };
    products.push(product);
    productsById.set(id, product);
    setInventoryStmt.run(id, entry.stock);
    report.push(`Added #${id} ${entry.name} ${entry.subtitle} £${(entry.pricePence / 100).toFixed(2)}, stock ${entry.stock}`);
  }

  try { saveProductsFile(); } catch {}
  console.log(`Stock delivery 2 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:stock_delivery_2026_12_02", "done");
}

// One-off: Pharma price review of 2 Dec 2026 (agreed strength by strength).
// Any price override set in the admin for these products is cleared so the
// new price is the one customers see.
if (getMetaValue("fix:pharma_prices_2026_12_02") !== "done") {
  const NEW_PRICES = {
    238: 400, 177: 600,            // Cabergoline 0.25mg / 0.5mg
    239: 400, 168: 600,            // Empagliflozin 10mg / 25mg
    240: 400, 173: 600,            // Yohimbine 5mg / 10mg
    161: 400, 241: 600,            // Rosuvastatin 10mg / 40mg
    189: 300, 190: 400, 188: 600,  // Melatonin 10mg / 20mg / 60mg
    247: 300, 212: 400, 243: 600,  // Oral Minoxidil 2.5mg / 5mg / 10mg
    207: 500, 208: 600, 206: 700,  // Isotretinoin cream 0.025% / 0.05% / 0.1%
    194: 400, 195: 700,            // Armodafinil 150mg / 250mg
    163: 400, 249: 600,            // Eplerenone 25mg / 50mg
    169: 400, 250: 600,            // Imeglimin 500mg / 1000mg
    187: 1800, 186: 2300           // Lemborexant 5mg / 10mg
  };
  const report = [];
  for (const [id, pricePence] of Object.entries(NEW_PRICES)) {
    const product = productsById.get(Number(id));
    if (!product) { report.push(`#${id} not found, skipped`); continue; }
    const before = Number(promotionsApi.getPriceOverride(Number(id)) ?? product.pricePence);
    product.pricePence = pricePence;
    promotionsApi.clearPriceOverride(Number(id));
    report.push(`#${id} ${product.name} ${String(product.subtitle || "").split(" • ")[0]}: £${(before / 100).toFixed(2)} → £${(pricePence / 100).toFixed(2)}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Pharma prices 2 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:pharma_prices_2026_12_02", "done");
}

// One-off: minimum order lowered to £25. The minimum is a saved setting
// (also changeable in /manage), so the saved value is updated once.
if (getMetaValue("fix:min_order_25") !== "done") {
  try {
    const settings = loadSettings();
    const before = settings.minOrder;
    settings.minOrder = MINIMUM_ORDER_PENCE / 100;
    saveSettings(settings);
    console.log(`Minimum order: £${before ?? "default"} → £${settings.minOrder}`);
    setMetaValue("fix:min_order_25", "done");
  } catch (err) {
    console.error("Could not update the minimum order:", err?.message || err);
  }
}

// One-off: stock delivery of 19 Dec 2026 (from the photos, less what the
// 2 Dec delivery already added, plus the extras). Added on top of live stock.
if (getMetaValue("fix:stock_delivery_2026_12_19") !== "done") {
  const report = [];
  const findProduct = (name, subtitleStart) => products.find(product =>
    String(product.name).toLowerCase() === name.toLowerCase() &&
    String(product.subtitle || "").toLowerCase().startsWith(subtitleStart.toLowerCase()));
  const addStock = (product, add, label, fields = {}) => {
    if (!product) { report.push(`${label}: not found, skipped`); return; }
    const before = Number(getInventoryStmt.get(Number(product.id))?.stock || 0);
    const after = before + add;
    setInventoryStmt.run(Number(product.id), after);
    product.stock = after;
    Object.assign(product, fields);
    if (after > 0) product.purchasable = true;
    report.push(`#${product.id} ${product.name} ${String(product.subtitle || "").split(" • ")[0]}: ${before} + ${add} = ${after}`);
  };

  addStock(productsById.get(212), 30, "Oral Minoxidil 5mg");          // 1 box from photo + 2 extra boxes
  addStock(findProduct("Memantine", "5mg"), 20, "Memantine 5mg");
  addStock(productsById.get(188), 20, "Melatonin 60mg");
  addStock(productsById.get(189), 2, "Melatonin 10mg");               // extra 2
  addStock(productsById.get(175), 25, "Anastrozole (Arimidex) 1mg");  // 20 + 5 extra
  addStock(productsById.get(163), 25, "Eplerenone 25mg");             // 20 + 5 extra
  addStock(productsById.get(229), 5, "Eperisone 50mg", { subtitle: "50mg • 10 tablets per strip" });
  addStock(productsById.get(187), 16, "Lemborexant 5mg");             // 8 boxes × 2 strips of 14
  addStock(productsById.get(186), 8, "Lemborexant 10mg");             // 4 boxes × 2 strips of 14
  addStock(productsById.get(236), 1, "Clenbuterol 40mcg tub");
  addStock(findProduct("Accutane", "20mg"), 10, "Accutane 20mg");
  addStock(productsById.get(203), 10, "Accutane 10mg");
  addStock(productsById.get(240), 10, "Yohimbine 5mg");
  addStock(productsById.get(233), 5, "Ketotifen 1mg");

  // New: Bempedoic Acid 180mg, £6, 10 strips.
  const bempedoic = { name: "Bempedoic Acid", subtitle: "180mg • 10 tablets per strip", category: "Pharma", section: "Cardiovascular", pricePence: 600 };
  const existing = findProduct(bempedoic.name, "180mg");
  if (existing) {
    addStock(existing, 10, "Bempedoic Acid 180mg", { pricePence: bempedoic.pricePence });
  } else {
    const usedIds = [
      ...products.map(product => Number(product.id)),
      ...db.prepare("SELECT product_id FROM inventory").all().map(row => Number(row.product_id))
    ].filter(Number.isFinite);
    const id = Math.max(250, ...usedIds) + 1;
    const product = { id, ...bempedoic, stock: 10, unit: "items", purchasable: true };
    products.push(product);
    productsById.set(id, product);
    setInventoryStmt.run(id, 10);
    report.push(`Added #${id} Bempedoic Acid 180mg £6.00, stock 10`);
  }

  try { saveProductsFile(); } catch {}
  console.log(`Stock delivery 19 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:stock_delivery_2026_12_19", "done");
}

// One-off: peptide stock count of 19 Dec 2026. These are the totals on the
// shelf. Units already set aside for paid orders that haven't been posted
// are still on the shelf, so they're taken off each count (unpaid orders'
// holds are handled separately, as always).
if (getMetaValue("fix:peps_count_2026_12_19") !== "done") {
  const ON_SHELF = {
    144: 9,    // KPV 10mg
    142: 17,   // BPC-157 10mg
    155: 6,    // Tirzepatide 10mg
    156: 5,    // Tirzepatide 20mg
    145: 10,   // Snap-8 10mg
    143: 8,    // DSIP 10mg
    154: 7,    // MOTS-C 20mg
    147: 20,   // Glutathione 1500mg
    146: 30,   // Glutathione 600mg
    148: 9,    // Cagri 5mg
    149: 20,   // Cagri 10mg
    153: 9,    // Retatrutide 15mg
    152: 12,   // Retatrutide 20mg
    150: 9,    // Retatrutide 30mg
    159: 27,   // BAC Water 10ml
    157: 16,   // GHK-Cu 100mg
    158: 15    // MT2 10mg
  };
  const carnitine = products.find(product => String(product.name).toLowerCase() === "l-carnitine");
  if (carnitine) ON_SHELF[carnitine.id] = 20;   // L-Carnitine 600mg

  const notSent = order => order.paymentStatus === "paid" && order.stockDeducted &&
    !["shipped", "delivered", "cancelled"].includes(order.fulfilmentStatus);
  const setAside = new Map();
  for (const order of orders.values()) {
    if (!notSent(order)) continue;
    for (const item of order.items || []) {
      setAside.set(Number(item.id), (setAside.get(Number(item.id)) || 0) + Number(item.quantity || 0));
    }
  }

  const report = [];
  for (const [id, shelf] of Object.entries(ON_SHELF)) {
    const product = productsById.get(Number(id));
    if (!product) { report.push(`#${id}: not found, skipped`); continue; }
    const before = Number(getInventoryStmt.get(Number(id))?.stock || 0);
    const held = setAside.get(Number(id)) || 0;
    const after = Math.max(0, shelf - held);
    setInventoryStmt.run(Number(id), after);
    product.stock = after;
    if (after > 0) product.purchasable = true;
    report.push(`#${id} ${product.name} ${String(product.subtitle || "").split(" • ")[0]}: ${before} → ${after}${held ? ` (${shelf} on shelf, ${held} for paid orders not yet sent)` : ""}`);
  }
  // New: CBL-514, 20 × 10mg at £40 and 10 × 20mg at £70.
  for (const entry of [
    { name: "CBL-514", subtitle: "10mg vial", pricePence: 4000, stock: 20 },
    { name: "CBL-514", subtitle: "20mg vial", pricePence: 7000, stock: 10 }
  ]) {
    const existing = products.find(product =>
      String(product.name).toLowerCase() === entry.name.toLowerCase() &&
      String(product.subtitle || "").toLowerCase() === entry.subtitle.toLowerCase());
    if (existing) {
      setInventoryStmt.run(Number(existing.id), entry.stock);
      Object.assign(existing, { pricePence: entry.pricePence, stock: entry.stock, purchasable: true });
      promotionsApi.clearPriceOverride(Number(existing.id));
      report.push(`#${existing.id} CBL-514 ${entry.subtitle}: set to ${entry.stock}, £${entry.pricePence / 100}`);
      continue;
    }
    const usedIds = [
      ...products.map(product => Number(product.id)),
      ...db.prepare("SELECT product_id FROM inventory").all().map(row => Number(row.product_id))
    ].filter(Number.isFinite);
    const id = Math.max(250, ...usedIds) + 1;
    const product = { id, name: entry.name, subtitle: entry.subtitle, category: "Peps", section: "Metabolic Research",
      pricePence: entry.pricePence, stock: entry.stock, unit: "items", purchasable: true };
    products.push(product);
    productsById.set(id, product);
    setInventoryStmt.run(id, entry.stock);
    report.push(`Added #${id} CBL-514 ${entry.subtitle} £${entry.pricePence / 100}, stock ${entry.stock}`);
  }

  try { saveProductsFile(); } catch {}
  console.log(`Peptide count 19 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:peps_count_2026_12_19", "done");
}

// One-off: Pharma prices of 19 Dec 2026. Products with two strengths:
// lowest £4.50, higher £6.50 (not Lemborexant or Cialis). Melatonin and
// Oral Minoxidil have their own three-step prices; creams and the shampoo
// are set individually, as are Doxycycline and Amoxicillin (£5). Other
// single-strength products are unchanged. Admin
// price overrides on these are cleared so the new price shows.
if (getMetaValue("fix:pharma_prices_2026_12_19") !== "done") {
  const byNameStrength = (name, strength) => products.find(product =>
    String(product.name).toLowerCase() === name.toLowerCase() &&
    String(product.subtitle || "").toLowerCase().startsWith(strength.toLowerCase()));
  const LOW = 450, HIGH = 650;
  const NEW_PRICES = [
    ["Eplerenone", "25mg", LOW], ["Eplerenone", "50mg", HIGH],
    ["Rosuvastatin", "10mg", LOW], ["Rosuvastatin", "40mg", HIGH],
    ["Ursodec", "150mg", LOW], ["Ursodec", "300mg", HIGH],
    ["Accutane", "10mg", LOW], ["Accutane", "20mg", HIGH],
    ["Cabergoline", "0.25mg", LOW], ["Cabergoline", "0.5mg", HIGH],
    ["Empagliflozin", "10mg", LOW], ["Empagliflozin", "25mg", HIGH],
    ["Imeglimin", "500mg", LOW], ["Imeglimin", "1000mg", HIGH],
    ["Yohimbine", "5mg", LOW], ["Yohimbine", "10mg", HIGH],
    ["Armodafinil", "150mg", LOW], ["Armodafinil", "250mg", HIGH],
    ["Memantine", "5mg", LOW], ["Memantine", "10mg", HIGH],
    ["Pregabalin", "150mg", LOW], ["Pregabalin", "300mg", HIGH],
    ["Tapentadol", "50mg", LOW], ["Tapentadol", "100mg", HIGH],
    ["Trazodone", "25mg", LOW], ["Trazodone", "50mg", HIGH],
    ["Melatonin", "10mg", 450], ["Melatonin", "20mg", 600], ["Melatonin", "60mg", 700],
    ["Oral Minoxidil", "2.5mg", 400], ["Oral Minoxidil", "5mg", 500], ["Oral Minoxidil", "10mg", 600],
    ["Isotretinoin cream", "0.025%", 500], ["Isotretinoin cream", "0.05%", 600], ["Isotretinoin cream", "0.1%", 700],
    ["Ketoconazole", "2%", 800],
    ["Minoxidil", "10%", 1500],
    ["Doxycycline", "100mg", 500],
    ["Amoxicillin", "500mg", 500]
  ];
  const report = [];
  for (const [name, strength, pricePence] of NEW_PRICES) {
    const product = byNameStrength(name, strength);
    if (!product) { report.push(`${name} ${strength}: not found, skipped`); continue; }
    const before = Number(promotionsApi.getPriceOverride(Number(product.id)) ?? product.pricePence);
    product.pricePence = pricePence;
    promotionsApi.clearPriceOverride(Number(product.id));
    report.push(`#${product.id} ${name} ${strength}: £${(before / 100).toFixed(2)} → £${(pricePence / 100).toFixed(2)}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Pharma prices 19 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:pharma_prices_2026_12_19", "done");
}

/* Single-strength Pharma tablet strips → £4.50 (19 Dec 2026). Products sold in
   more than one strength keep their own prices. Creams, shampoo, topical
   Minoxidil, insulin pens and tubs are not strips and are left alone, as are
   the strip prices the owner set individually (Doxycycline, Amoxicillin,
   Bempedoic Acid). */
if (getMetaValue("fix:pharma_single_450_2026_12_19") !== "done") {
  const KEEP = new Set(["doxycycline", "amoxicillin", "bempedoic acid"]);
  const pharma = products.filter(product => String(product.category || "").toLowerCase() === "pharma");
  const nameCount = new Map();
  for (const product of pharma) {
    const key = String(product.name).toLowerCase();
    nameCount.set(key, (nameCount.get(key) || 0) + 1);
  }
  const report = [];
  for (const product of pharma) {
    const key = String(product.name).toLowerCase();
    if (nameCount.get(key) !== 1 || KEEP.has(key)) continue;
    if (!/tablets per strip/i.test(String(product.subtitle || ""))) continue;
    const before = Number(promotionsApi.getPriceOverride(Number(product.id)) ?? product.pricePence);
    product.pricePence = 450;
    promotionsApi.clearPriceOverride(Number(product.id));
    if (before !== 450) report.push(`#${product.id} ${product.name} ${String(product.subtitle).split(" •")[0]}: £${(before / 100).toFixed(2)} → £4.50`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Pharma single-strength £4.50, 19 Dec 2026 (${report.length} changed):\n  ${report.join("\n  ")}`);
  setMetaValue("fix:pharma_single_450_2026_12_19", "done");
}

/* Clenbuterol correction (19 Dec 2026): the delivery was 10 strips of 10, not
   a tub. Undo the +1 tub and add 10 strips. */
if (getMetaValue("fix:clen_strips_2026_12_19") !== "done") {
  const byId = new Map(products.map(product => [Number(product.id), product]));
  const report = [];
  const change = (id, delta) => {
    const product = byId.get(id);
    if (!product) { report.push(`#${id}: not found, skipped`); return; }
    const before = Number(getInventoryStmt.get(id)?.stock || 0);
    const after = Math.max(0, before + delta);
    setInventoryStmt.run(id, after);
    product.stock = after;
    if (after > 0) product.purchasable = true;
    report.push(`#${id} ${product.name} ${String(product.subtitle || "")}: ${before} → ${after}`);
  };
  change(236, -1);  // tub
  change(178, 10);  // strips
  try { saveProductsFile(); } catch {}
  console.log(`Clenbuterol correction 19 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:clen_strips_2026_12_19", "done");
}

/* Research compounds delivery (19 Dec 2026): added on top of live stock. */
if (getMetaValue("fix:rc_delivery_2026_12_19") !== "done") {
  const byId = new Map(products.map(product => [Number(product.id), product]));
  const report = [];
  for (const [id, add] of [[130, 19], [132, 10]]) {  // SLU-PP-332 × BAM-15, ATX-304
    const product = byId.get(id);
    if (!product) { report.push(`#${id}: not found, skipped`); continue; }
    const before = Number(getInventoryStmt.get(id)?.stock || 0);
    const after = before + add;
    setInventoryStmt.run(id, after);
    product.stock = after;
    product.purchasable = true;
    report.push(`#${id} ${product.name}: ${before} + ${add} = ${after}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Research compounds delivery 19 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:rc_delivery_2026_12_19", "done");
}

/* Pharma delivery 19 Dec 2026 (second photo), added on top of live stock,
   plus four new products (£6; Indapamide SR £5). */
if (getMetaValue("fix:pharma_delivery2_2026_12_19") !== "done") {
  const byId = new Map(products.map(product => [Number(product.id), product]));
  const report = [];
  const ADD = [
    [234, 20],  // Clonidine 0.1mg (1 box of 5 x 4 x 10)
    [179, 20],  // Clomid 50mg (2 boxes of 10 x 10)
    [175, 20],  // Arimidex (anastrozole) 1mg (2 boxes)
    [184, 20],  // Raloxifene 60mg (2 boxes)
    [165, 20],  // Ezetimibe 10mg (2 boxes)
    [235, 20],  // Glutathione 500mg tablets (2 boxes of 10 x 1 x 10)
    [223, 2],   // Novorapid pens
    [222, 2],   // Lispro pens
    [214, 14],  // Amoxicillin 500mg
    [218, 20]   // Diclofenac 50mg
  ];
  for (const [id, add] of ADD) {
    const product = byId.get(id);
    if (!product) { report.push(`#${id}: not found, skipped`); continue; }
    const before = Number(getInventoryStmt.get(id)?.stock || 0);
    const after = before + add;
    setInventoryStmt.run(id, after);
    product.stock = after;
    product.purchasable = true;
    report.push(`#${id} ${product.name} ${String(product.subtitle || "").split(" • ")[0]}: ${before} + ${add} = ${after}`);
  }
  const NEW = [
    { name: "Hydrochlorothiazide", subtitle: "25mg • 10 tablets per strip", section: "Cardiovascular", stock: 20 },
    { name: "Indapamide SR", subtitle: "1.5mg • 10 tablets per strip", section: "Cardiovascular", stock: 20, pricePence: 500 },
    { name: "Ivabradine", subtitle: "5mg • 10 tablets per strip", section: "Cardiovascular", stock: 20 },
    { name: "Naltrexone", subtitle: "3mg per capsule • 10 capsules per strip", section: "Other Pharma", stock: 20 }
  ];
  for (const item of NEW) {
    const strength = item.subtitle.split(/[ •]/)[0].toLowerCase();
    const existing = products.find(product =>
      String(product.name).toLowerCase() === item.name.toLowerCase() &&
      String(product.subtitle || "").toLowerCase().startsWith(strength));
    if (existing) {
      const before = Number(getInventoryStmt.get(Number(existing.id))?.stock || 0);
      setInventoryStmt.run(Number(existing.id), before + item.stock);
      existing.stock = before + item.stock;
      existing.purchasable = true;
      report.push(`#${existing.id} ${item.name}: already in the shop, ${before} + ${item.stock} = ${before + item.stock}`);
      continue;
    }
    const usedIds = [
      ...products.map(product => Number(product.id)),
      ...db.prepare("SELECT product_id FROM inventory").all().map(row => Number(row.product_id))
    ].filter(Number.isFinite);
    const id = Math.max(250, ...usedIds) + 1;
    const product = tidyProduct({ id, name: item.name, subtitle: item.subtitle, category: "Pharma", section: item.section, pricePence: item.pricePence || 600, stock: item.stock, unit: "items", purchasable: true });
    products.push(product);
    setInventoryStmt.run(id, item.stock);
    report.push(`Added #${id} ${item.name} (${product.subtitle}) £${(product.pricePence / 100).toFixed(2)}, stock ${item.stock}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Pharma delivery 19 Dec 2026 (2nd):\n  ${report.join("\n  ")}`);
  setMetaValue("fix:pharma_delivery2_2026_12_19", "done");
}

/* Naltrexone 3mg (low-dose) belongs under Pharma › Pain. */
if (getMetaValue("fix:naltrexone_section_pain") !== "done") {
  const naltrexone = products.find(product => String(product.name).toLowerCase() === "naltrexone");
  if (naltrexone) {
    const before = naltrexone.section;
    naltrexone.section = "Pain";
    try { saveProductsFile(); } catch {}
    console.log(`Naltrexone #${naltrexone.id}: section ${before} → Pain`);
  }
  setMetaValue("fix:naltrexone_section_pain", "done");
}

/* Rosuvastatin 10mg comes in strips of 15. */
if (getMetaValue("fix:rosuvastatin10_15_per_strip") !== "done") {
  const rosuvastatin = products.find(product =>
    String(product.name).toLowerCase() === "rosuvastatin" &&
    String(product.subtitle || "").toLowerCase().startsWith("10mg"));
  if (rosuvastatin) {
    const before = rosuvastatin.subtitle;
    rosuvastatin.subtitle = "10mg • 15 tablets per strip";
    try { saveProductsFile(); } catch {}
    console.log(`Rosuvastatin #${rosuvastatin.id}: "${before}" → "${rosuvastatin.subtitle}"`);
  }
  setMetaValue("fix:rosuvastatin10_15_per_strip", "done");
}

/* SLU count (20 Dec 2026): shelf totals. Pouches already set aside for paid
   orders not yet posted are on the shelf too, so they come off the count. */
if (getMetaValue("fix:slu_count_2026_12_20") !== "done") {
  const ON_SHELF = { 135: 67, 130: 58 };  // SLU-PP-915, SLU-PP-332 x BAM-15
  const held = new Map();
  for (const order of orders.values()) {
    if (!(order.paymentStatus === "paid" && order.stockDeducted &&
      !["shipped", "delivered", "cancelled"].includes(order.fulfilmentStatus))) continue;
    for (const item of order.items || []) held.set(Number(item.id), (held.get(Number(item.id)) || 0) + Number(item.quantity || 0));
  }
  const report = [];
  for (const [id, shelf] of Object.entries(ON_SHELF).map(([id, n]) => [Number(id), n])) {
    const product = products.find(item => Number(item.id) === id);
    if (!product) { report.push(`#${id}: not found, skipped`); continue; }
    const before = Number(getInventoryStmt.get(id)?.stock || 0);
    const setAside = held.get(id) || 0;
    const after = Math.max(0, shelf - setAside);
    setInventoryStmt.run(id, after);
    product.stock = after;
    if (after > 0) product.purchasable = true;
    report.push(`#${id} ${product.name}: ${before} → ${after}${setAside ? ` (${shelf} on shelf, ${setAside} for paid orders not yet sent)` : ""}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`SLU count 20 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:slu_count_2026_12_20", "done");
}

/* Pouch prices 20 Dec 2026. Any price set in the bot for these is cleared. */
if (getMetaValue("fix:pouch_prices_2026_12_20") !== "done") {
  const NEW_PRICES = {
    129: 5000,  // SLU-PP-332
    130: 6500,  // SLU-PP-332 x BAM-15
    131: 6500,  // ATX-304 x BAM-15
    132: 5000,  // ATX-304
    134: 6000,  // BAM-15 50mg
    135: 4500,  // SLU-PP-915
    140: 3500,  // Phenylpiracetam
    141: 5000   // 9-ME-BC
  };
  const report = [];
  for (const [id, pricePence] of Object.entries(NEW_PRICES).map(([id, p]) => [Number(id), p])) {
    const product = products.find(item => Number(item.id) === id);
    if (!product) { report.push(`#${id}: not found, skipped`); continue; }
    const before = Number(promotionsApi.getPriceOverride(id) ?? product.pricePence);
    product.pricePence = pricePence;
    promotionsApi.clearPriceOverride(id);
    report.push(`#${id} ${product.name} ${String(product.subtitle || "").split(" per capsule")[0]}: £${(before / 100).toFixed(2)} → £${(pricePence / 100).toFixed(2)}`);
  }
  try { saveProductsFile(); } catch {}
  console.log(`Pouch prices 20 Dec 2026:\n  ${report.join("\n  ")}`);
  setMetaValue("fix:pouch_prices_2026_12_20", "done");
}

/* 9-ME-BC delivery (22 Dec 2026): +33 pouches on top of live stock, and the
   pouches are 20mg per capsule. */
if (getMetaValue("fix:9mebc_delivery_2026_12_22") !== "done") {
  const product = products.find(item => Number(item.id) === 141);
  if (product) {
    const before = Number(getInventoryStmt.get(141)?.stock || 0);
    const after = before + 33;
    setInventoryStmt.run(141, after);
    product.stock = after;
    product.purchasable = true;
    const oldSubtitle = product.subtitle;
    product.subtitle = "20mg per capsule • 30 capsules per pouch";
    try { saveProductsFile(); } catch {}
    console.log(`9-ME-BC delivery 22 Dec 2026: #141 stock ${before} + 33 = ${after}; "${oldSubtitle}" → "${product.subtitle}"`);
  } else {
    console.log("9-ME-BC delivery 22 Dec 2026: #141 not found, skipped");
  }
  setMetaValue("fix:9mebc_delivery_2026_12_22", "done");
}

if (getMetaValue("fix:onebuyer_autopause_v1") !== "done") {
  let restored = 0;
  for (const promo of promotionsApi.loadPromotions()) {
    if (!promo.active && promo.usedByOrderId) {
      promo.active = true;
      promo.reactivatedAfterAutoPause = new Date().toISOString();
      delete promo.usedByOrderId;
      promotionsApi.savePromotion(promo);
      restored += 1;
    }
  }
  if (restored) console.log(`Promotions: switched ${restored} automatically paused promotion(s) back on`);
  setMetaValue("fix:onebuyer_autopause_v1", "done");
}

if (getMetaValue("storewidePromo:active") === null) {
  setMetaValue("storewidePromo:active", STOREWIDE_PROMO_DEFAULTS.active ? "true" : "false");
}

/* =========================================================
   REFERRAL COMMISSION
   ========================================================= */

function creditReferralForOrder(
  order
) {
  if (
    !order ||
    order.referralCredited ||
    !order.discountCode ||
    !order.referralCommissionPence
  ) {
    return;
  }

  const code = normaliseCode(
    order.discountCode
  );

  const record =
    referralEarnings.get(code) ||
    {
      code,
      owner:
        order.referralOwner ||
        null,
      balancePence: 0,
      totalEarnedPence: 0,
      paidOutPence: 0,
      cashOnly: false
    };

  record.owner =
    record.owner ||
    order.referralOwner ||
    null;

  record.balancePence =
    Number(record.balancePence || 0) +
    Number(
      order.referralCommissionPence ||
      0
    );

  record.totalEarnedPence =
    Number(
      record.totalEarnedPence ||
      0
    ) +
    Number(
      order.referralCommissionPence ||
      0
    );

  saveReferralEarnings(
    code,
    record
  );

  order.referralCredited = true;
  saveOrder(order);
}

/* =========================================================
   STOCK RESERVATION + LEGACY DEDUCTION
   ========================================================= */

function reserveStockForOrder(order) {
  if (order.stockReserved || order.stockDeducted) {
    return { ok: true, alreadyDone: true };
  }

  for (const item of order.items || []) {
    const available = getAvailableStock(item.id);
    const qty = Number(item.quantity || 0);
    if (available === null || available < qty) {
      return {
        ok: false,
        error: `Not enough stock remaining for ${item.name}. Available: ${available ?? 0}.`
      };
    }
  }

  const now = Date.now();
  order.stockReserved = true;
  order.stockReservationReleased = false;
  order.stockReservedAt = new Date(now).toISOString();
  order.reservationExpiresAt = new Date(now + STOCK_RESERVATION_MS).toISOString();

  return { ok: true };
}

function restoreReservedStock(order) {
  if (!order?.stockReserved || order.stockReservationReleased || order.stockDeducted) {
    return { ok: true, alreadyDone: true };
  }

  // Reservation is only a hold. Releasing it does not add units back to inventory.
  order.stockReserved = false;
  order.stockReservationReleased = true;
  order.stockReleasedAt = new Date().toISOString();

  return { ok: true };
}

function restoreStoreCreditForOrder(order) {
  if (
    !order ||
    order.storeCreditRestored ||
    !order.storeCreditCode ||
    Number(order.storeCreditPence || 0) <= 0
  ) {
    return;
  }

  if (String(order.storeCreditCode || "").startsWith("tg:")) {
    addCustomerCredit(String(order.storeCreditCode).slice(3), Number(order.storeCreditPence || 0));
    order.storeCreditRestored = true;
    order.storeCreditRestoredAt = new Date().toISOString();
    saveOrder(order);
    return;
  }
  const code = normaliseCode(order.storeCreditCode);
  const record = referralEarnings.get(code);

  if (!record || record.cashOnly === true) {
    return;
  }

  record.balancePence =
    Number(record.balancePence || 0) +
    Number(order.storeCreditPence || 0);

  // When the order was placed, the part of a one-time code the order didn't
  // need went onto the customer's balance. Pull that back too, so the code
  // returns to its full value (e.g. £150, not £135 + £15 on the balance).
  const returned = Number(order.storeCreditUnusedReturnedPence || 0);
  if (record.oneTime && returned > 0 && order.telegramId && order.telegramIdVerified !== false) {
    const back = Math.min(returned, getCustomerCredit(order.telegramId));
    if (back > 0) {
      takeCustomerCredit(order.telegramId, back);
      record.balancePence += back;
      order.storeCreditUnusedReclaimedPence = back;
    }
  }

  // The code was marked used when the order was placed; it must work again
  // now its credit is back, otherwise the credit is stranded.
  record.used = false;

  saveReferralEarnings(code, record);

  order.storeCreditRestored = true;
  order.storeCreditRestoredAt = new Date().toISOString();
}

// If an order whose credit was handed back is later paid after all, the
// credit has to be taken again, otherwise the customer gets the discount and
// keeps the credit.
function retakeStoreCreditForOrder(order) {
  if (!order?.storeCreditRestored || Number(order.storeCreditPence || 0) <= 0) return;
  const amount = Number(order.storeCreditPence || 0);
  if (String(order.storeCreditCode || "").startsWith("tg:")) {
    takeCustomerCredit(String(order.storeCreditCode).slice(3), amount);
  } else {
    const code = normaliseCode(order.storeCreditCode);
    const record = referralEarnings.get(code);
    if (record && record.cashOnly !== true) {
      const left = Math.max(0, Number(record.balancePence || 0) - amount);
      if (record.oneTime) {
        // Same as when the order was first placed: the code is used up and
        // whatever is left goes back on the customer's balance.
        if (left > 0 && order.telegramId) addCustomerCredit(order.telegramId, left);
        record.balancePence = 0;
        record.used = true;
      } else {
        record.balancePence = left;
      }
      saveReferralEarnings(code, record);
    }
  }
  order.storeCreditRestored = false;
  order.storeCreditRetakenAt = new Date().toISOString();
}

function retakePersonalTenForOrder(order) {
  if (order?.personalTenRestored && Number(order.personalTenPence || 0) > 0 && order.telegramId) {
    setMetaValue("personal10:" + order.telegramId, "");
    order.personalTenRestored = false;
  }
}

function restorePersonalTenForOrder(order) {
  const grant = order?.personalTenGrant;
  if (!grant || order.personalTenRestored || !order.telegramId) return;
  if (Number(grant.expiresAt || 0) > Date.now() && !getPersonalTen(order.telegramId)) {
    setMetaValue("personal10:" + order.telegramId, JSON.stringify(grant));
  }
  order.personalTenRestored = true;
}

function reservationHasExpired(order) {
  if (!order?.reservationExpiresAt) {
    return false;
  }

  const expires = new Date(order.reservationExpiresAt).getTime();

  return Number.isFinite(expires) && Date.now() >= expires;
}

function expireOrderReservation(order) {
  if (
    !order ||
    order.paymentStatus !== "awaiting_payment" ||
    !order.stockReserved ||
    !reservationHasExpired(order)
  ) {
    return false;
  }

  restoreReservedStock(order);
  restoreStoreCreditForOrder(order);
  restorePersonalTenForOrder(order);

  order.paymentStatus = "cancelled";
  order.fulfilmentStatus = "cancelled";
  order.cancelledAt = new Date().toISOString();
  order.cancellationReason =
    `Payment was not submitted within ${STOCK_RESERVATION_MINUTES} minutes.`;

  saveOrder(order);

  return true;
}

function expireOldReservations() {
  const expired = [];

  for (const order of orders.values()) {
    if (expireOrderReservation(order)) {
      expired.push(order);
    }
  }

  return expired;
}

function deductStockForOrder(order) {
  if (order.stockDeducted) return { ok: true, alreadyDone: true };

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of order.items || []) {
      const qty = Number(item.quantity || 0);
      if (qty <= 0) continue;
      if (getLiveStock(item.id) === null) setInventoryStmt.run(Number(item.id), 0);
      db.prepare("UPDATE inventory SET stock = MAX(0, stock - ?) WHERE product_id = ?").run(qty, Number(item.id));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    return { ok: false, error: err?.message || "Could not deduct stock." };
  }

  order.stockDeducted = true;
  order.stockDeductedAt = new Date().toISOString();
  saveOrder(order);
  for (const item of order.items || []) pingLowStock(item.id);
  return { ok: true };
}

function reconcilePaidStock() {
  for (const order of orders.values()) {
    if (order.paymentStatus === "paid" && !order.stockDeducted) {
      deductStockForOrder(order);
    }
  }
}

/* =========================================================
   USDT QUOTE
   ========================================================= */

async function getUsdtQuote(
  totalPence
) {
  const pounds = Number(totalPence) / 100;
  if (!Number.isFinite(pounds) || pounds <= 0) return null;

  // Try CoinGecko first
  try {
    const response = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=gbp",
      { headers: { "Accept": "application/json" } }
    );

    if (response.ok) {
      const data = await response.json();
      const gbpPerUsdt = Number(data?.tether?.gbp);
      if (Number.isFinite(gbpPerUsdt) && gbpPerUsdt > 0) {
        return (pounds / gbpPerUsdt).toFixed(2);
      }
    }
  } catch (err) {
    console.error("USDT QUOTE CoinGecko error:", err?.message || err);
  }

  // Fallback approximate rate (roughly 1 USDT ≈ £0.78) so customers always get an amount
  const fallbackGbpPerUsdt = 0.78;
  return (pounds / fallbackGbpPerUsdt).toFixed(2);
}

/* =========================================================
   TELEGRAM
   ========================================================= */

let bot = null;

if (token) {
  try {
    bot =
      new TelegramBot(
        token,
        {
          polling: true,
          // Only for local testing against a stand-in Telegram server.
          ...(process.env.TELEGRAM_API_BASE_URL ? { baseApiUrl: process.env.TELEGRAM_API_BASE_URL } : {})
        }
      );

    bot.on("message", msg => {
      if (msg.from) rememberUser(msg.from);
    });

    if (!etherscanApiKey || !receivingAddress) {
      console.error("PAYMENT CHECKER NOT CONFIGURED — set ETHERSCAN_API_KEY");
    } else {
      console.log(`Payment checker configured. Rotating ${paymentAddresses.length} address(es): ${paymentAddresses.join(", ")}`);
    }

    bot.on("new_chat_members", msg => {
      for (const member of msg.new_chat_members || []) {
        rememberUser(member);
        if (member.username || member.id) {
          const username = String(member.username || "").replace(/^@/, "").toLowerCase();
          const key = username || ("id:" + member.id);
          db.prepare(`
            INSERT INTO user_handles (username, telegram_id, first_seen_at, joined_group_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(username) DO UPDATE SET joined_group_at = COALESCE(user_handles.joined_group_at, excluded.joined_group_at)
          `).run(key, String(member.id), new Date().toISOString(), new Date().toISOString());
        }
      }
    });

    bot.on(
      "polling_error",
      err => {
        console.error(
          "TELEGRAM POLLING ERROR:",
          err?.response?.body ||
          err?.message ||
          err
        );
      }
    );

    bot.on(
      "error",
      err => {
        console.error(
          "TELEGRAM ERROR:",
          err?.message ||
          err
        );
      }
    );

    console.log(
      "Telegram bot started."
    );

    bot.setMyCommands([
      { command: "start", description: "Main menu" },
      { command: "admin", description: "Admin dashboard" },
      { command: "orders", description: "Your old orders" },
      { command: "order", description: "Find order" },
      { command: "cancel", description: "Cancel your unpaid order" },
      { command: "summary", description: "7 day report" },
      { command: "lowstock", description: "Low stock" },
      { command: "reviews", description: "Pending reviews" },
      { command: "earnings", description: "Affiliate earnings" },
      { command: "myearnings", description: "Your affiliate earnings" },
      { command: "adjust", description: "Adjust affiliate balance" },
      { command: "zero", description: "Zero an affiliate" },
      { command: "paid", description: "Mark order paid" },
      { command: "tracking", description: "Add tracking" },
      { command: "myid", description: "Show Telegram ID" },
      { command: "checkcode", description: "Look up a store credit code" },
      { command: "stock", description: "Stock by category or search" },
      { command: "setpacking", description: "Set packing chat" },
      { command: "toship", description: "Orders by shipping day" }
    ]).catch(err => {
      console.error("SET COMMANDS ERROR:", err?.message || err);
    });
  } catch (err) {
    console.error(
      "Telegram startup failed:",
      err
    );
  }
} else {
  console.warn(
    "Telegram token missing."
  );
}


async function recordStockChange(product, oldStock, newStock) {
  const added = Number(newStock) - Number(oldStock || 0);
  if (added <= 0) return;

  db.prepare(`
    INSERT INTO stock_updates
      (product_id, product_name, old_stock, new_stock, added, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    Number(product.id),
    product.name,
    Number(oldStock || 0),
    Number(newStock),
    added,
    new Date().toISOString()
  );

  // Stock posts are manual. Use Send restock message when you want customers told.

}

const restockQueue = new Set();

async function sendCustomerBroadcast(message) {
  const ids = new Set(
    [...orders.values()].map(order => order.telegramId).filter(Boolean).map(String)
  );
  for (const id of configuredAdminIds) ids.delete(String(id));
  for (const id of ids) await safeSendMessage(id, message);
}

function promoOfferText(promo) {
  if (promo.type === "cheapest_half") return `${promo.name}: buy ${Math.max(2, Number(promo.requiredQuantity || 2))}, cheapest half price`;
  if (promo.type === "cheapest_free") return `${promo.name}: buy ${Math.max(2, Number(promo.requiredQuantity || 3))}, cheapest free`;
  if (promo.type === "fixed_bundle") return `${promo.name}: ${promo.requiredQuantity} for ${money(promo.bundlePricePence)}`;
  if (promo.type === "fixed_amount") return `${promo.name}: ${money(promo.discountPence)} off`;
  return `${promo.name}: ${promo.discountPercent}% off`;
}

async function sendRestockNotices(lines = [...restockQueue]) {
  restockQueue.clear();
  if (!lines.length) return;
  const ids = new Set(
    [...orders.values()]
      .map(order => order.telegramId)
      .filter(Boolean)
      .map(String)
  );
  for (const id of configuredAdminIds) ids.delete(String(id));
  const message = `📦 RESTOCK\n\n${lines.join("\n")}\n\nOpen the shop to order.`;
  for (const id of ids) {
    await safeSendMessage(id, message);
  }
}

async function postOrderToGroup(order) {
  const groupId = getMetaValue("orders_group_id");
  if (!groupId || !order) return;
  const items = formatOrderItems(order.items);
  const when = new Date(order.createdAt || Date.now());
  const stamp = when.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  await safeSendMessage(groupId, `#${order.orderId} · ${stamp}\n${getOrderStatusText(order)}`);
  // Shipping label as one message (name first), so it can be copied in one go.
  await safeSendMessage(groupId, shippingLabel(order));
  const tg = order.telegramUsername ? "@" + String(order.telegramUsername).replace(/^@/, "") : "";
  if (tg) await safeSendMessage(groupId, tg);
  await safeSendMessage(groupId, items);
}

async function notifyAdmins(message, options) {
  const ids = [...configuredAdminIds];
  if (!ids.length && adminTelegramId) ids.push(adminTelegramId);
  for (const id of ids) {
    await safeSendMessage(id, message, options);
  }
}

async function safeSendMessage(
  chatId,
  message,
  options
) {
  if (
    !bot ||
    !chatId
  ) {
    return null;
  }

  try {
    return await bot.sendMessage(
      chatId,
      message,
      options
    );
  } catch (err) {
    console.error(
      "TELEGRAM SEND ERROR:",
      err?.response?.body ||
      err?.message ||
      err
    );

    return null;
  }
}

async function sendPaymentReminders() {
  const wait = 30 * 60 * 1000;
  for (const order of orders.values()) {
    if (order.paymentStatus !== "awaiting_payment" || order.paymentReminderSent || !order.telegramId) continue;
    const created = new Date(order.createdAt || 0).getTime();
    if (!Number.isFinite(created) || Date.now() - created < wait) continue;
    order.paymentReminderSent = true;
    saveOrder(order);
    await safeSendMessage(
      order.telegramId,
      `⏰ Order #${order.orderId} is still waiting for payment.\n\nStill want it? We can take 10% off if you do.\n\n10% does not apply to Pharma.`,
      { reply_markup: { inline_keyboard: [
        [{ text: "✅ Yes, still want", callback_data: `stillwant_${order.orderId}` }],
        [{ text: "❌ No", callback_data: `nowant_${order.orderId}` }],
        [{ text: "🆘 Yes, but need help with crypto", callback_data: `helpcrypto_${order.orderId}` }]
      ] } }
    );
  }
}

async function runReservationCleanup() {
  reconcilePaidStock();
  await sendPaymentReminders();
  const expired = expireOldReservations();

  for (const order of expired) {
    await notifyAdmins(
      `⌛ ORDER EXPIRED\n\nOrder: #${order.orderId}\nCustomer: ${order.customerName}\n\nPayment was not submitted within ${STOCK_RESERVATION_MINUTES} minutes.\nThe temporary hold has ended.`
    );

    if (order.telegramId) {
      await safeSendMessage(
        order.telegramId,
        `⌛ Order #${order.orderId} expired because payment was not submitted within ${STOCK_RESERVATION_MINUTES} minutes. If you have already paid, send your transaction hash.`
      );
    }
  }
}

runReservationCleanup().catch(err =>
  console.error("RESERVATION CLEANUP ERROR:", err)
);

const reservationCleanupTimer = setInterval(() => {
  runReservationCleanup().catch(err =>
    console.error("RESERVATION CLEANUP ERROR:", err)
  );
}, 60 * 1000);

reservationCleanupTimer.unref?.();

async function resendShippingDayOrders() {
  const now = getLondonDate();
  const day = now.getDay();
  const hour = now.getHours();
  const shippingDays = [1, 3, 5]; // Mon, Wed, Fri
  const cutoffs = { 1: 10, 3: 10, 5: 10 };
  if (!shippingDays.includes(day) || hour !== cutoffs[day]) return;

  const todayKey = londonDayKey();
  if (getMetaValue("shipping_resend_" + todayKey) === "done") return;
  setMetaValue("shipping_resend_" + todayKey, "done");

  const packingChat = getPackingChatId();
  if (!packingChat) return;

  const today = startOfDay(now);
  const toResend = [...orders.values()].filter(order => {
    if (order.paymentStatus !== "paid") return false;
    if (order.fulfilmentStatus === "delivered") return false;
    const shipDay = getShippingDay(order);
    if (!shipDay) return false;
    const key = `${shipDay.getFullYear()}-${String(shipDay.getMonth() + 1).padStart(2, "0")}-${String(shipDay.getDate()).padStart(2, "0")}`;
    return key === todayKey;
  }).sort((a, b) => new Date(a.paidAt || a.createdAt || 0) - new Date(b.paidAt || b.createdAt || 0));

  if (!toResend.length) {
    await safeSendMessage(packingChat, `📦 ${formatShippingDay(today)}\n\nNothing to ship today.`);
    return;
  }

  await safeSendMessage(packingChat, `📦 ${formatShippingDay(today)} — ${toResend.length} to pack\n\nOldest first. Address and items are separate so each is easy to copy.`);

  for (const order of toResend) {
    const address = shippingLabel(order);
    const items = formatOrderItems(order.items);
    const packed = order.fulfilmentStatus === "packed" ? " · packed" : "";

    await safeSendMessage(packingChat, `📦 #${order.orderId}${packed}\n\n${address}`);
    await safeSendMessage(packingChat, items || "No items");
    if (order.trackingNumber) {
      await safeSendMessage(packingChat, `🚚 #${order.orderId}\n${order.trackingNumber}`);
    }
  }
}

const shippingResendTimer = setInterval(() => {
  resendShippingDayOrders().catch(err => console.error("SHIPPING RESEND ERROR:", err));
}, 30 * 60 * 1000);
shippingResendTimer.unref?.();

async function autoApprovePendingPayments() {
  if (!etherscanApiKey || !receivingAddress) return;
  const pending = [...orders.values()].filter(order =>
    order.paymentStatus === "payment_submitted" &&
    order.transactionId &&
    !order.autoApproveTriedRecently
  );
  for (const order of pending.slice(0, 8)) {
    try {
      order.autoApproveTriedRecently = true;
      saveOrder(order);
      const expected = order.quotedUsdt || order.usdtQuote || await getUsdtQuote(order.totalPence);
      if (expected && !order.quotedUsdt) {
        order.quotedUsdt = expected;
        saveOrder(order);
      }
      const check = await verifyUsdtPayment(order.transactionId, expected, order);
      order.autoCheck = { ok: Boolean(check.ok), reason: check.reason || "", received: check.received, expected: check.expected };
      saveOrder(order);
      if (check.ok) {
        const paid = await markOrderPaid(order);
        if (paid.ok) {
          await notifyAdmins(`✅ PAYMENT AUTO APPROVED\n\nOrder #${order.orderId}\n${order.customerName}\n${check.received.toFixed(2)} USDT matched ${check.expected}\nTo: ${paymentAddressFor(order)}\n${order.transactionId}`);
        }
      }
    } catch (err) {
      console.error("AUTO APPROVE ERROR:", err?.message || err);
    }
  }
  // Clear the recent flag after a while so we retry later
  setTimeout(() => {
    for (const order of orders.values()) {
      if (order.autoApproveTriedRecently && order.paymentStatus === "payment_submitted") {
        delete order.autoApproveTriedRecently;
        saveOrder(order);
      }
    }
  }, 3 * 60 * 1000);
}

const autoApproveTimer = setInterval(() => {
  autoApprovePendingPayments().catch(err => console.error("AUTO APPROVE TIMER ERROR:", err));
}, 90 * 1000);
autoApproveTimer.unref?.();

async function sendDeliveryReminders() {
  const day = 24 * 60 * 60 * 1000;
  for (const order of orders.values()) {
    if (order.paymentStatus !== "paid" || order.fulfilmentStatus !== "shipped" || order.receivedAt || order.deliveryReminderSent || !order.telegramId) continue;
    const sentAt = new Date(order.shippedAt || 0).getTime();
    if (!Number.isFinite(sentAt) || Date.now() - sentAt < day) continue;
    order.deliveryReminderSent = true;
    saveOrder(order);
    await safeSendMessage(
      order.telegramId,
      `📦 Order #${order.orderId}\n\nThis was dispatched${order.trackingNumber ? ` with tracking ${order.trackingNumber}` : ""}.\n\nTap below once it arrives.`,
      { reply_markup: { inline_keyboard: [[{ text: "✅ I've received it", callback_data: `received_${order.orderId}` }]] } }
    );
  }
}

const deliveryReminderTimer = setInterval(() => {
  sendDeliveryReminders().catch(err => console.error("DELIVERY REMINDER ERROR:", err));
}, 60 * 60 * 1000);
deliveryReminderTimer.unref?.();

async function sendMorningSummary() {
  const now = getLondonDate();
  if (now.getHours() !== 6) return;
  const today = londonDayKey();
  if (getMetaValue("morning_summary_date") === today) return;
  setMetaValue("morning_summary_date", today);
  const toSend = [...orders.values()].filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered" && !order.trackingNumber).length;
  const needsApproval = [...orders.values()].filter(order => order.paymentStatus === "payment_submitted").length;
  const waiting = [...orders.values()].filter(order => order.paymentStatus === "awaiting_payment").length;
  const low = products.filter(product => {
    const stock = getLiveStock(product.id);
    return product.purchasable !== false && stock !== null && stock > 0 && stock <= lowStockLimit();
  });
  const lowLines = low.slice(0, 12).map(product => `#${product.id} ${product.name}: ${getLiveStock(product.id)}`).join("\n") || "None";
  await notifyAdmins(`☀️ MORNING\n\n📤 To send: ${toSend}\n✅ Needs approval: ${needsApproval}\n⏳ Waiting payment: ${waiting}\n📉 Low stock:\n${lowLines}`);
}

const morningSummaryTimer = setInterval(() => {
  sendMorningSummary().catch(err => console.error("MORNING SUMMARY ERROR:", err));
}, 30 * 60 * 1000);
morningSummaryTimer.unref?.();

async function sendWeeklyRegulars() {
  const now = getLondonDate();
  if (now.getDay() !== 1 || now.getHours() !== 9) return;
  const week = londonDayKey();
  if (getMetaValue("weekly_regulars_date") === week) return;
  setMetaValue("weekly_regulars_date", week);
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const counts = new Map();
  for (const order of orders.values()) {
    if (order.paymentStatus !== "paid") continue;
    if (new Date(order.paidAt || order.createdAt || 0).getTime() < since) continue;
    for (const item of order.items || []) {
      const key = formatOrderItem({ ...item, quantity: 0 }).replace(/^0 × /, "");
      counts.set(key, (counts.get(key) || 0) + Number(item.quantity || 0));
    }
  }
  const lines = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, qty]) => `${qty} × ${name}`).join("\n") || "None";
  await notifyAdmins(`📈 WEEKLY REGULARS\n\nSold most in the last 7 days:\n${lines}`);
}

async function sendEveningStock() {
  const now = getLondonDate();
  if (now.getHours() !== 21) return;
  const today = londonDayKey();
  if (getMetaValue("evening_stock_date") === today) return;
  setMetaValue("evening_stock_date", today);
  const sold = [...orders.values()].filter(order => order.paymentStatus === "paid" && londonDayKey(new Date(order.paidAt || order.createdAt || 0)) === today);
  const soldLines = sold.slice(0, 20).map(order => `#${order.orderId} ${money(order.totalPence)}`).join("\n") || "None";
  const out = products.filter(product => product.purchasable !== false && Number(getLiveStock(product.id) || 0) <= 0).slice(0, 20);
  const outLines = out.map(product => `#${product.id} ${product.name}`).join("\n") || "None";
  await notifyAdmins(`🌙 9PM STOCK\n\nPaid today:\n${soldLines}\n\nOut of stock:\n${outLines}`);
}

async function warnExpiringCredit() {
  const rows = db.prepare("SELECT telegram_id, balance_pence, added_at FROM customer_credit WHERE balance_pence > 0 AND added_at IS NOT NULL").all();
  for (const row of rows) {
    const age = Date.now() - new Date(row.added_at).getTime();
    const days = age / 86400000;
    if (days >= 30) {
      db.prepare("UPDATE customer_credit SET balance_pence = 0 WHERE telegram_id = ?").run(row.telegram_id);
      await safeSendMessage(row.telegram_id, "Your store credit has expired after 30 days.");
    } else if (days >= 25 && getMetaValue("credit_warn:" + row.telegram_id) !== row.added_at) {
      setMetaValue("credit_warn:" + row.telegram_id, row.added_at);
      await safeSendMessage(row.telegram_id, `Your £${(row.balance_pence / 100).toFixed(2)} store credit expires in ${Math.max(1, Math.ceil(30 - days))} days.`);
    }
  }
}

async function nudgeOpenBaskets() {
  const now = Date.now();
  for (const [id, basket] of liveBaskets.entries()) {
    if (now - new Date(basket?.updatedAt || 0).getTime() > 3 * 24 * 60 * 60 * 1000) {
      liveBaskets.delete(id);
      continue;
    }
    if (!basket?.telegramId || basket.nudged) continue;
    if (now - new Date(basket.updatedAt || 0).getTime() < 2 * 60 * 60 * 1000) continue;
    basket.nudged = true;
    await safeSendMessage(basket.telegramId, "🛒 Your basket is still here.\n\nOpen the shop if you still want it. It will be cleared if you leave it.");
  }
}

const eveningTimer = setInterval(() => {
  sendEveningStock().catch(err => console.error("EVENING STOCK ERROR:", err));
  sendWeeklyRegulars().catch(err => console.error("WEEKLY REGULARS ERROR:", err));
  warnExpiringCredit().catch(err => console.error("CREDIT WARN ERROR:", err));
  nudgeOpenBaskets().catch(err => console.error("BASKET NUDGE ERROR:", err));
}, 30 * 60 * 1000);
eveningTimer.unref?.();

/* =========================================================
   REVIEW URL
   ========================================================= */

function getReviewUrl(order) {
  if (
    !webAppUrl ||
    !order.reviewToken
  ) {
    return null;
  }

  const base =
    webAppUrl.replace(
      /\/+$/,
      ""
    );

  return (
    `${base}/review/${order.orderId}` +
    `?token=${encodeURIComponent(
      order.reviewToken
    )}`
  );
}

/* =========================================================
   MARK ORDER PAID
   ========================================================= */



const USDT_CONTRACT = String(process.env.USDT_CONTRACT_ADDRESS || "0xdac17f958d2ee523a2206206994597c13d831ec7").toLowerCase();
const MIN_CONFIRMATIONS = Math.max(0, Number(process.env.MIN_CONFIRMATIONS ?? 2) || 0);
// How far (in USDT) the amount received may fall short of the quote and still
// auto-confirm. Paying more than the quote is always accepted.
const PAYMENT_TOLERANCE_USDT = (() => {
  if (process.env.PAYMENT_TOLERANCE_USDT !== undefined) return Math.max(0, Number(process.env.PAYMENT_TOLERANCE_USDT) || 0);
  if (process.env.PAYMENT_TOLERANCE_PENCE !== undefined) return Math.max(0, (Number(process.env.PAYMENT_TOLERANCE_PENCE) || 0) / 100 / 0.78);
  return 1;
})();
// Allowance for clock differences between the server and the blockchain.
const PAYMENT_CLOCK_SKEW_MS = 10 * 60 * 1000;

async function verifyUsdtPayment(hash, expectedUsdt, order = null) {
  if (!etherscanApiKey || !receivingAddress) {
    return { ok: false, reason: "Payment checker is not configured." };
  }

  const payTo = paymentAddressFor(order);
  const want = payTo.toLowerCase();
  const query = `module=account&action=tokentx&contractaddress=${USDT_CONTRACT}&address=${payTo}&page=1&offset=200&sort=desc&apikey=${etherscanApiKey}`;
  const urls = [
    `https://api.etherscan.io/v2/api?chainid=1&${query}`,
    `https://api.etherscan.io/api?${query}`
  ];

  let transfers = [];
  let lastError = "";
  for (const url of urls) {
    try {
      const response = await fetch(url);
      const data = await response.json();
      if (Array.isArray(data?.result)) {
        transfers = data.result;
        break;
      }
      lastError = data?.message || data?.result || "No transfers";
    } catch (err) {
      lastError = err?.message || "Request failed";
    }
  }

  const sameHash = transfers.filter(tx => String(tx.hash || "").toLowerCase() === String(hash || "").toLowerCase());
  if (!sameHash.length) {
    return { ok: false, reason: `Transaction not found in recent USDT transfers. ${lastError}`.trim() };
  }

  // The list also contains transfers sent FROM the shop wallet, so the
  // recipient must be checked, as must the token contract.
  const match = sameHash.find(tx =>
    String(tx.to || "").toLowerCase() === want &&
    String(tx.contractAddress || USDT_CONTRACT).toLowerCase() === USDT_CONTRACT
  );
  if (!match) {
    return { ok: false, reason: "That transaction did not send USDT to the shop's address." };
  }

  const confirmations = Number(match.confirmations || 0);
  if (confirmations < MIN_CONFIRMATIONS) {
    return { ok: false, pending: true, reason: `Waiting for confirmations (${confirmations}/${MIN_CONFIRMATIONS}).` };
  }

  const sentAt = Number(match.timeStamp || 0) * 1000;
  const orderCreated = new Date(order?.createdAt || 0).getTime();
  if (order && Number.isFinite(orderCreated) && orderCreated > 0 && sentAt && sentAt < orderCreated - PAYMENT_CLOCK_SKEW_MS) {
    return { ok: false, reason: "That transfer was made before this order was placed." };
  }

  const received = Number(match.value) / 1e6;
  const expected = Number(expectedUsdt);
  if (!Number.isFinite(expected) || expected <= 0) {
    return { ok: false, reason: "No expected USDT amount on this order.", received };
  }
  if (!(received > 0)) {
    return { ok: false, reason: "No USDT amount on this transfer.", received, expected };
  }
  const close = received >= expected - PAYMENT_TOLERANCE_USDT;
  return {
    ok: close,
    received,
    expected,
    from: String(match.from || ""),
    reason: close ? "Matched" : `Received ${received.toFixed(2)} USDT, expected about ${expected}.`
  };
}


// Telegram Mini App initData is signed with the bot token. Signatures older
// than INITDATA_MAX_AGE_HOURS (default 7 days) are rejected so a captured
// initData string cannot be replayed forever.
const INITDATA_MAX_AGE_MS = (Number(process.env.INITDATA_MAX_AGE_HOURS) || 24 * 7) * 60 * 60 * 1000;

function verifiedTelegramUser(initData) {
  if (!initData || !token || typeof initData !== "string") return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash") || "";
    if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
    const pairs = [];
    for (const [key, value] of params.entries()) {
      if (key !== "hash") pairs.push(`${key}=${value}`);
    }
    pairs.sort();
    const secret = createHmac("sha256", "WebAppData").update(token).digest();
    const check = createHmac("sha256", secret).update(pairs.join("\n")).digest();
    if (!timingSafeEqual(check, Buffer.from(hash, "hex"))) return null;
    const authDate = Number(params.get("auth_date") || 0) * 1000;
    if (!authDate || Date.now() - authDate > INITDATA_MAX_AGE_MS) return null;
    const user = JSON.parse(params.get("user") || "{}");
    const id = String(user.id || "");
    if (!id) return null;
    return { id, username: String(user.username || "") };
  } catch {
    return null;
  }
}

function verifiedTelegramId(initData) {
  return verifiedTelegramUser(initData)?.id || null;
}

/**
 * The buyer's identity, only from a source that cannot be forged: the signed
 * Telegram initData, or a website session created by a code sent over
 * Telegram. Plain telegramId / username fields in a request are claims and
 * must never be used to spend credit or read personal data.
 */
function getBuyer(req) {
  const initData = req.body?.initData || req.query?.initData || req.headers["x-telegram-init-data"] || "";
  const fromTelegram = verifiedTelegramUser(String(initData || ""));
  if (fromTelegram) return { id: fromTelegram.id, username: normaliseUsername(fromTelegram.username), source: "telegram" };
  const session = siteSessions.get(String(req.headers["x-site-token"] || ""));
  if (session?.telegramId) return { id: String(session.telegramId), username: normaliseUsername(session.handle), source: "site" };
  return null;
}

function getPersonalTen(telegramId) {
  if (!telegramId) return null;
  try {
    const saved = JSON.parse(getMetaValue("personal10:" + telegramId) || "null");
    if (!saved || saved.percent !== 10) return null;
    if (Number(saved.expiresAt || 0) <= Date.now()) {
      setMetaValue("personal10:" + telegramId, "");
      return null;
    }
    return saved;
  } catch {
    return null;
  }
}

function getCustomerCredit(telegramId) {
  if (!telegramId) return 0;
  const row = db.prepare("SELECT balance_pence FROM customer_credit WHERE telegram_id = ?").get(String(telegramId));
  return Number(row?.balance_pence || 0);
}

try { db.exec("ALTER TABLE customer_credit ADD COLUMN added_at TEXT"); } catch {}

function addCustomerCredit(telegramId, pence) {
  const amount = Math.round(pence);
  db.prepare(`
    INSERT INTO customer_credit (telegram_id, balance_pence, added_at)
    VALUES (?, ?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET
      balance_pence = customer_credit.balance_pence + excluded.balance_pence,
      added_at = CASE WHEN excluded.balance_pence > 0 THEN excluded.added_at ELSE customer_credit.added_at END
  `).run(String(telegramId), amount, new Date().toISOString());
  return getCustomerCredit(telegramId);
}

const REFERRAL_CREDIT_PENCE = 1000;
const REFERRAL_LAUNCH = getMetaValue("referral_launch_at") || new Date().toISOString();
if (!getMetaValue("referral_launch_at")) setMetaValue("referral_launch_at", REFERRAL_LAUNCH);

function rememberUser(from) {
  if (!from?.id) return;
  const username = String(from.username || "").replace(/^@/, "").toLowerCase();
  const telegramId = String(from.id);
  const existing = db.prepare("SELECT first_seen_at FROM user_handles WHERE telegram_id = ?").get(telegramId);
  const firstSeen = existing?.first_seen_at || new Date().toISOString();
  if (username) {
    db.prepare(`
      INSERT INTO user_handles (username, telegram_id, first_seen_at)
      VALUES (?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET telegram_id = excluded.telegram_id
    `).run(username, telegramId, firstSeen);
  }
  if (!existing) {
    db.prepare(`
      INSERT OR IGNORE INTO user_handles (username, telegram_id, first_seen_at)
      VALUES (?, ?, ?)
    `).run(username || ("id:" + telegramId), telegramId, firstSeen);
  }
}

function findUserByHandle(handle) {
  const username = String(handle || "").replace(/^@/, "").trim().toLowerCase();
  if (!username) return null;
  return db.prepare("SELECT telegram_id, first_seen_at, joined_group_at FROM user_handles WHERE username = ?").get(username);
}

function hasPreviousPaidOrder(telegramId, excludeOrderId) {
  if (!telegramId) return false;
  return [...orders.values()].some(order =>
    String(order.telegramId || "") === String(telegramId) &&
    order.paymentStatus === "paid" &&
    Number(order.orderId) !== Number(excludeOrderId)
  );
}

function isNewCustomerForReferral(telegramId) {
  if (!telegramId) return false;
  if (hasPreviousPaidOrder(telegramId)) return false;
  const row = db.prepare("SELECT first_seen_at, joined_group_at FROM user_handles WHERE telegram_id = ?").get(String(telegramId));
  if (!row) return false;
  const seen = row.joined_group_at || row.first_seen_at;
  return seen && seen >= REFERRAL_LAUNCH;
}

async function creditReferralIfEligible(order) {
  if (!order?.telegramId || order.referralCredited) return;
  const referral = db.prepare("SELECT * FROM referrals WHERE referee_telegram_id = ?").get(String(order.telegramId));
  if (!referral || referral.credited) return;
  if (hasPreviousPaidOrder(order.telegramId, order.orderId)) {
    db.prepare("UPDATE referrals SET credited = 1 WHERE referee_telegram_id = ?").run(String(order.telegramId));
    return;
  }
  if (!isNewCustomerForReferral(order.telegramId)) return;
  const referrerId = referral.referrer_telegram_id;
  if (!referrerId || String(referrerId) === String(order.telegramId)) return;
  addCustomerCredit(referrerId, REFERRAL_CREDIT_PENCE);
  db.prepare("UPDATE referrals SET credited = 1, order_id = ? WHERE referee_telegram_id = ?").run(order.orderId, String(order.telegramId));
  order.referralCredited = true;
  saveOrder(order);
  await safeSendMessage(
    referrerId,
    `🎁 Referral credit\n\n@${String(order.telegramUsername || "").replace(/^@/, "") || "A new customer"} placed their first order (#${order.orderId}).\n\n£10 store credit has been added to your account.`
  );
}

function takeCustomerCredit(telegramId, pence) {
  const next = Math.max(0, getCustomerCredit(telegramId) - Math.round(pence));
  db.prepare(`
    INSERT INTO customer_credit (telegram_id, balance_pence)
    VALUES (?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET balance_pence = excluded.balance_pence
  `).run(String(telegramId), next);
}

async function submitTransactionHash(order, transactionId) {
  let hash = String(transactionId || "").trim();
  const found = hash.match(/0x[a-fA-F0-9]{64}/i);
  if (found) hash = found[0];
  else if (/^[a-fA-F0-9]{64}$/.test(hash)) hash = "0x" + hash;
  hash = hash.replace(/\s+/g, "");

  if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) {
    return { ok: false, error: "That does not look like an Ethereum hash. Paste the full 0x... hash or the Etherscan link. ERC-20 only, not TRC-20 or BEP-20." };
  }

  const usedBy = [...orders.values()].find(existing =>
    existing.orderId !== order.orderId &&
    existing.transactionId?.toLowerCase() === hash.toLowerCase()
  );

  if (usedBy) {
    // Transfers to the shop address are public, so someone could submit
    // another customer's hash against their own order. Flag it for a human.
    if (!usedBy.paymentDisputedBy?.includes(order.orderId)) {
      usedBy.paymentDisputedBy = [...(usedBy.paymentDisputedBy || []), order.orderId];
      saveOrder(usedBy);
      notifyAdmins(
        `⚠️ PAYMENT HASH CLAIMED TWICE\n\nHash:\n${hash}\n\nFirst used on order #${usedBy.orderId} (${usedBy.customerName || "?"}, ${usedBy.paymentStatus}).\nNow submitted for order #${order.orderId} (${order.customerName || "?"}).\n\nCheck who really paid before dispatching #${usedBy.orderId}.`
      ).catch(() => {});
    }
    return { ok: false, error: "That transaction has already been used on another order. We have let the team know so they can check it." };
  }

  const expiredByTimer =
    order.paymentStatus === "cancelled" &&
    String(order.cancellationReason || "").includes("Payment was not submitted");

  if (order.paymentStatus === "paid") {
    return { ok: true, alreadyPaid: true };
  }

  if (order.paymentStatus === "cancelled" && !expiredByTimer) {
    return { ok: false, error: "This order was cancelled and cannot take a payment hash." };
  }

  if (order.paymentStatus === "awaiting_payment" && reservationHasExpired(order)) {
    expireOrderReservation(order);
  }

  order.transactionId = hash;
  order.paymentStatus = "payment_submitted";
  order.paymentSubmittedAt = new Date().toISOString();
  order.fulfilmentStatus = "not_shipped";
  order.reservationExpiresAt = null;
  order.stockReservationHeldForPayment = true;
  order.hashSubmittedAfterExpiry = expiredByTimer;
  saveOrder(order);

  let autoPaid = false;
  let check = null;
  try {
    const expected = order.quotedUsdt || order.usdtQuote || await getUsdtQuote(order.totalPence);
    if (expected && !order.quotedUsdt) {
      order.quotedUsdt = expected;
      saveOrder(order);
    }
    check = await verifyUsdtPayment(hash, expected, order);
    order.autoCheck = { ok: Boolean(check.ok), reason: check.reason || "", received: check.received, expected: check.expected };
    saveOrder(order);
    if (check.ok) {
      const paid = await markOrderPaid(order);
      autoPaid = Boolean(paid.ok);
    }
  } catch (err) {
    check = { ok: false, reason: err?.message || "Could not check the payment." };
  }

  await notifyAdmins(
    autoPaid
      ? `✅ PAYMENT AUTO APPROVED\n\nOrder #${order.orderId}\n${order.customerName}\n${check.received.toFixed(2)} USDT matched ${check.expected}\n${hash}`
      : `💳 PAYMENT SUBMITTED\n\nOrder:\n#${order.orderId}\n\nCustomer:\n${shippingName(order)}\n\n📍 Shipping label:\n${shippingLabel(order)}\n\nExpected total:\n${money(order.totalPence)}\n\nTransaction:\n${hash}\n\nAuto check: ${check?.reason || "not checked"}`,
    autoPaid ? undefined : { reply_markup: { inline_keyboard: [[{ text: "✅ Mark paid", callback_data: `admin_paid_${order.orderId}` }]] } }
  );

  return { ok: true, afterExpiry: expiredByTimer, autoPaid };
}

async function markOrderPaid(order) {
  if (order.paymentStatus === "paid") {
    return { ok: true, alreadyPaid: true };
  }

  // A payment can arrive after the order expired or was cancelled. It is
  // still recorded, but stock and any store credit that were handed back must
  // be taken again, and the order then goes through the normal paid flow
  // (affiliate commission, packing slip, notifications).
  const recovered = order.paymentStatus === "cancelled";

  if (order.stockReserved) {
    order.stockReserved = false;
    order.stockReservationReleased = false;
    order.stockCommitted = true;
    order.stockCommittedAt = new Date().toISOString();
    order.reservationExpiresAt = null;
  }

  if (!order.stockDeducted) {
    const stockResult = deductStockForOrder(order);
    if (!stockResult.ok) {
      return {
        ok: false,
        error: `Stock could not be updated. ${stockResult.error || ""}`.trim()
      };
    }
  }

  retakeStoreCreditForOrder(order);
  retakePersonalTenForOrder(order);

  order.paymentStatus = "paid";
  order.fulfilmentStatus = "not_shipped";
  order.paidAt = new Date().toISOString();
  if (recovered) order.recoveredAfterExpiry = true;
  saveOrder(order);

  // Paying for an order never switches a promotion off. (The "One buyer
  // only" setting used to pause the promotion here, which stopped live
  // promotions working after their first sale.)

  if (order.referralCommissionPence > 0 && !order.referralCredited) {
    creditReferralForOrder(order);
  }

  if (order.telegramIdVerified !== false) {
    await creditReferralIfEligible(order);
  }

  await notifyAdmins(`✅ Paid #${order.orderId}${recovered ? " (paid after the order had expired or been cancelled)" : ""}`);
  await sendPackingSlip(order);

  if (order.telegramId) {
    const reviewUrl = getReviewUrl(order);
    const options = reviewUrl
      ? { reply_markup: { inline_keyboard: [[{ text: "⭐ Leave a Review", url: reviewUrl }]] } }
      : undefined;

    await safeSendMessage(
      order.telegramId,
`✅ Payment confirmed

Order:
#${order.orderId}

Total:
${money(order.totalPence)}${order.paidWithStoreCredit ? " (paid in full with store credit)" : ""}

Your order is now being processed. We will message you when it is dispatched.

Thank you for your order. ⭐`,
      options
    );
  }

  return { ok: true, recovered };
}

/* =========================================================
   HEALTH
   ========================================================= */

app.get(
  "/health",
  (_req, res) => {
    res.json({
      ok: true,
      products:
        products.length,
      minimumOrderPence:
        MINIMUM_ORDER_PENCE,
      shippingPence:
        SHIPPING_PENCE,
      freeShippingFromPence:
        FREE_SHIPPING_FROM_PENCE,
      y8Loaded:
        discountCodes.has("Y8"),
      y8Owner:
        affiliateCodes.find(code => code.code === "Y8")?.owner || null,
      telegramConfigured:
        Boolean(token),
      receivingAddressConfigured:
        Boolean(receivingAddress),
      etherscanConfigured:
        Boolean(etherscanApiKey)
    });
  }
);

/* =========================================================
   CART EVENTS
   ========================================================= */

app.post(
  "/api/cart-events",
  (req, res) => {
    const productId =
      Number(
        req.body?.productId
      );

    const action =
      req.body?.action;

    if (
      !productsById.has(productId) ||
      !["add", "remove"].includes(
        action
      )
    ) {
      return res
        .status(400)
        .json({
          error:
            "Invalid cart event"
        });
    }

    insertCartEventStmt.run(
      productId,
      action,
      new Date().toISOString()
    );

    res.json({
      ok: true
    });
  }
);

/* =========================================================
   DISCOUNT LOOKUP
   ========================================================= */

app.get(
  "/api/discount-codes/:code",
  (req, res) => {
    const code =
      normaliseCode(
        req.params.code
      );

    const record =
      discountCodes.get(code);

    if (
      !REFERRAL_CODES_ENABLED ||
      !record ||
      record.active === false
    ) {
      return res
        .status(404)
        .json({
          valid: false,
          error:
            "That code isn't valid."
        });
    }

    return res.json({
      valid: true,
      code,
      discountType:
        record.discountType,
      discountValue:
        record.discountValue
    });
  }
);

/* =========================================================
   STORE-WIDE PROMO LOOKUP
   ========================================================= */

app.get("/api/storewide-promo", (_req, res) => {
  const promo = getStorewidePromo();
  if (!isStorewidePromoLive(promo)) return res.json({ active: false });
  res.json({ active: true, label: "Weekend 10% off", discountPercent: promo.discountPercent });
});

app.get(
  "/api/storewide-promo/:code",
  (req, res) => {
    const submittedCode = normaliseCode(req.params.code);
    const promo = getStorewidePromo();

    if (submittedCode !== promo.code) {
      return res
        .status(404)
        .json({
          valid: false,
          error: "That store promo code isn't valid."
        });
    }

    if (!isStorewidePromoLive(promo)) {
      return res
        .status(400)
        .json({
          valid: false,
          error: "That store promo isn't currently active."
        });
    }

    return res.json({
      valid: true,
      code: promo.code,
      discountPercent: promo.discountPercent,
      active: true,
      stackWithAffiliate: true
    });
  }
);

/* =========================================================
   REFERRAL EARNINGS
   ========================================================= */


// Unused one-time codes belonging to this Telegram account. A code already
// sitting on an unpaid order is marked used, so it is never included here.
function unusedCreditCodesFor(telegramId) {
  return [...referralEarnings.entries()].filter(([, record]) =>
    record?.oneTime &&
    !record.used &&
    Number(record.balancePence || 0) > 0 &&
    String(record.owner || "").replace(/^@/, "") === String(telegramId)
  );
}

// Turns account credit into a one-time code tied to that Telegram account.
// Any unused codes the customer already has are folded into the new one, so
// they always hold a single code (e.g. store credit + converted affiliate
// earnings). The old codes stop working.
function issueStoreCreditCode(telegramId, amountPence) {
  let code;
  do {
    code = "SC" + randomBytes(5).toString("hex").toUpperCase();
  } while (referralEarnings.has(code));

  const merged = [];
  let mergedPence = 0;
  const now = new Date().toISOString();
  for (const [oldCode, record] of unusedCreditCodesFor(telegramId)) {
    const value = Number(record.balancePence || 0);
    mergedPence += value;
    merged.push({ code: oldCode, pence: value });
    record.used = true;
    record.balancePence = 0;
    record.mergedInto = code;
    record.mergedAt = now;
    saveReferralEarnings(oldCode, record);
  }

  if (amountPence > 0) takeCustomerCredit(telegramId, amountPence);
  const totalPence = amountPence + mergedPence;
  saveReferralEarnings(code, {
    owner: "@" + telegramId,
    balancePence: totalPence,
    cashOnly: false,
    oneTime: true,
    createdAt: now,
    mergedFrom: merged.map(item => item.code)
  });
  setMetaValue("creditcode:" + telegramId, code);
  return { code, totalPence, merged };
}

// The code goes in a message of its own, in monospace, so one tap copies it.
async function sendStoreCreditCode(chatId, issued) {
  const { code, totalPence, merged } = issued;
  const mergedLine = merged.length
    ? `\n\nThis includes ${merged.map(item => `${item.code} (${money(item.pence)})`).join(", ")}, which ${merged.length === 1 ? "no longer works" : "no longer work"}. Use this new code instead.`
    : "";
  await safeSendMessage(chatId, `✅ YOUR STORE CREDIT CODE\n\nWorth ${money(totalPence)}.${mergedLine}\n\nIt works once, only on your account, and replaces the 10% and any promotions on that order. Anything the order doesn't use goes back to your balance.\n\nTap the next message to copy it, then paste it into the shop.`);
  return safeSendMessage(chatId, `<code>${code}</code>`, { parse_mode: "HTML" });
}

// A one-time store credit code is "owned" by the Telegram ID that redeemed it
// (saved as "@<id>"); older records may hold a username instead.
function creditCodeBelongsTo(record, buyer) {
  if (!record || !buyer) return false;
  const owner = String(record.owner || "").replace(/^@/, "");
  if (!owner) return false;
  return owner === buyer.id || (buyer.username && owner.toLowerCase() === buyer.username);
}

app.get("/api/store-credit-code/:code", (req, res) => {
  try {
    const code = normaliseCode(req.params.code);
    let record = referralEarnings.get(code);
    if (!record) {
      const row = db.prepare("SELECT json FROM referral_earnings WHERE code = ?").get(code);
      if (row) { try { record = JSON.parse(row.json); referralEarnings.set(code, record); } catch {} }
    }
    if (!record || !record.oneTime) return res.status(404).json({ error: "Code not found. Redeem a new one." });
    if (record.used) return res.status(400).json({ error: "This code has already been used." });
    if (!creditCodeBelongsTo(record, getBuyer(req))) return res.status(403).json({ error: "This code belongs to another account. Open the shop from the Telegram account that redeemed it." });
    return res.json({ code, balancePence: Number(record.balancePence || 0) });
  } catch { return res.status(400).json({ error: "Could not check code." }); }
});

app.get(
  "/api/referral-codes/:code/earnings",
  (req, res) => {
    try {
    const code =
      normaliseCode(
        req.params.code
      );

    let record = referralEarnings.get(code);
    if (!record) {
      const row = db.prepare("SELECT json FROM referral_earnings WHERE code = ?").get(code);
      if (row) { try { record = JSON.parse(row.json); referralEarnings.set(code, record); } catch {} }
    }
    if (!record) {
      return res.status(404).json({ error: "Code not found. Redeem a new one from Store Credit." });
    }

    // Balances are private: only the code's owner (verified through Telegram) may see them.
    const buyer = getBuyer(req);
    const owner = normaliseUsername(record.owner || "");
    const listed = affiliateCodes.find(item => item.code === code);
    const listedOwner = normaliseUsername(listed?.owner || "");
    const ok = record.oneTime
      ? creditCodeBelongsTo(record, buyer)
      : Boolean(buyer && ((buyer.username && (buyer.username === owner || buyer.username === listedOwner)) || (record.telegramId && String(record.telegramId) === buyer.id)));
    if (!ok) {
      return res.status(403).json({ error: "This code is linked to a different account." });
    }
    return res.json({
      code,
      owner:
        record.owner ||
        null,
      balancePence:
        Number(
          record.balancePence ||
          0
        ),
      totalEarnedPence:
        Number(
          record.totalEarnedPence ||
          0
        ),
      paidOutPence:
        Number(
          record.paidOutPence ||
          0
        )
    });
    } catch (e) { return res.status(400).json({ error: "Code check failed." }); }
  }
);

/* =========================================================
   PRICING — one function used by both the basket quote and order creation,
   so what the customer sees is exactly what they are charged.
   ========================================================= */

const NEEDS_USERNAME_TEXT = `👤 When you order, please enter your Telegram @username in the shop so we can contact you about your order and add your tracking.

Don't have one yet? In Telegram open Settings → Username, choose one and save it, then reopen the shop. It will then fill in automatically.`;

const CONTACT_HANDLE_TEXT = "Please enter your Telegram @username so we can contact you about your order and add your tracking.";

function getOrderStatusText(order) {
  const payment = {
    awaiting_payment: "⏳ Awaiting payment",
    payment_submitted: "💳 Payment submitted",
    paid: "✅ Paid",
    cancelled: "❌ Cancelled"
  }[order?.paymentStatus] || String(order?.paymentStatus || "Unknown");
  const fulfilment = {
    not_shipped: "",
    packed: " · 📦 Packed",
    shipped: " · 🚚 Shipped",
    delivered: " · ✅ Delivered",
    cancelled: ""
  }[order?.fulfilmentStatus] ?? ` · ${order?.fulfilmentStatus}`;
  return `${payment}${fulfilment}`;
}

function lookupReferralRecord(code) {
  let record = referralEarnings.get(code);
  if (!record) {
    try {
      const row = db.prepare("SELECT json FROM referral_earnings WHERE code = ?").get(code);
      if (row) {
        record = JSON.parse(row.json);
        referralEarnings.set(code, record);
      }
    } catch {}
  }
  return record || null;
}

/**
 * Prices a basket for a buyer. `buyer` comes from getBuyer(req) and is the
 * only identity trusted for store credit and personal offers.
 * Returns { error, status } or the full breakdown. Has no side effects.
 */
function priceBasket(body, buyer) {
  const items = Array.isArray(body?.items) ? body.items : [];
  if (!items.length) return { error: "Your basket is empty.", status: 400 };

  const quantities = new Map();
  for (const rawItem of items) {
    const id = Number(rawItem?.id);
    const quantity = Number(rawItem?.quantity);
    if (!productsById.has(id) || !Number.isInteger(quantity) || quantity <= 0) {
      return { error: "Invalid item in basket", status: 400 };
    }
    quantities.set(id, (quantities.get(id) || 0) + quantity);
  }

  const lineItems = [];
  let subtotalPence = 0;
  for (const [id, quantity] of quantities) {
    const product = productsById.get(id);
    const available = getAvailableStock(id);
    if (available !== null && quantity > available) {
      return { error: `Not enough stock for ${product.name}. Available: ${available}.`, status: 400 };
    }
    const maxPerOrder = maxPerOrderFor(product);
    if (maxPerOrder > 0 && quantity > maxPerOrder) {
      const strength = String(product.subtitle || "").split(" • ")[0];
      return { error: `${product.name}${strength ? " " + strength : ""} is limited to ${maxPerOrder} per order.`, status: 400 };
    }
    const pricePence = getEffectivePricePence(product, promotionsApi.getPriceOverride);
    if (!Number.isInteger(pricePence) || pricePence < 0) {
      return { error: `${product.name} has an invalid price.`, status: 400 };
    }
    const lineTotalPence = pricePence * quantity;
    subtotalPence += lineTotalPence;
    lineItems.push({ id, name: product.name, subtitle: product.subtitle || "", quantity, pricePence, lineTotalPence });
  }

  const settings = loadSettings();
  const minPounds = Number(settings.minOrder ?? MINIMUM_ORDER_PENCE / 100);
  const minPence = Math.round((Number.isFinite(minPounds) ? minPounds : MINIMUM_ORDER_PENCE / 100) * 100);

  // ---- Affiliate code -------------------------------------------------
  const submittedCode = body?.discountCode ? normaliseCode(body.discountCode) : "";
  const affiliateRecord = submittedCode ? discountCodes.get(submittedCode) : null;
  const validAffiliate = REFERRAL_CODES_ENABLED && affiliateRecord && affiliateRecord.active !== false ? affiliateRecord : null;
  if (submittedCode && !validAffiliate) {
    return { error: "That code isn't valid.", status: 400 };
  }
  if (validAffiliate) {
    const ownerHandle = normaliseUsername(validAffiliate.referralOwner);
    const buyerHandle = buyer?.username || normaliseUsername(body?.telegramUsername);
    const ownerId = String(validAffiliate.telegramId || "");
    if ((ownerHandle && buyerHandle && ownerHandle === buyerHandle) || (ownerId && buyer?.id && ownerId === buyer.id)) {
      return { error: "You cannot use your own affiliate code on an order.", status: 400 };
    }
  }

  // ---- Promotions and multi-buy deals ---------------------------------
  // A promotion stacks with an affiliate code unless it was set not to.
  const promotions = promotionsApi.loadPromotions().filter(promo =>
    promo.active && !(validAffiliate && promo.stackWithAffiliate === false)
  );
  const promotionResult = calculatePromotionDiscount(lineItems, promotions, buyer?.id);
  let promotionDiscountPence = promotionResult.promotionDiscountPence;
  const appliedPromotions = [...promotionResult.applied];
  const afterPromotion = Math.max(0, subtotalPence - promotionDiscountPence);

  let discountPence = 0;
  let appliedDiscountCode = null;
  let referralOwner = null;
  let referralCommissionPence = 0;
  if (validAffiliate) {
    discountPence = calculateDiscount(afterPromotion, validAffiliate);
    appliedDiscountCode = submittedCode;
    if (validAffiliate.referralOwner && Number(validAffiliate.commissionPercent) > 0) {
      referralOwner = validAffiliate.referralOwner;
      referralCommissionPence = Math.round(afterPromotion * (Number(validAffiliate.commissionPercent) / 100));
    }
  }

  // ---- Store-wide promo: half rate on promotion items, full rate on the
  // rest, both on the price after promotions. Never combined with an
  // affiliate code (the affiliate code wins).
  let storewideDiscountPence = 0;
  let appliedStorewideCode = null;
  const storewide = getStorewidePromo();
  if (!validAffiliate && isStorewidePromoLive(storewide)) {
    const rate = Number(storewide.discountPercent || 0) / 100;
    // Items in a promotion get 5%; everything else gets 10%.
    const promoIds = new Set(appliedPromotions.flatMap(p => p.productIds || []).map(Number));
    const promoTotal = lineItems.filter(i => promoIds.has(i.id)).reduce((sum, i) => sum + i.lineTotalPence, 0);
    const promoAfter = Math.max(0, promoTotal - promotionResult.promotionDiscountPence);
    const otherAfter = Math.max(0, subtotalPence - promoTotal);
    storewideDiscountPence = Math.min(afterPromotion, Math.round(promoAfter * rate / 2 + otherAfter * rate));
    appliedStorewideCode = storewide.code;
  }

  const spendPromo = getSpendThresholdPromo();
  let spendThresholdDiscountPence = spendThresholdDiscountForSubtotal(subtotalPence, spendPromo);

  const personalTenGrant = getPersonalTen(buyer?.id);
  let personalTenPence = 0;
  if (personalTenGrant) {
    const remaining = Math.max(0, subtotalPence - promotionDiscountPence - discountPence - storewideDiscountPence - spendThresholdDiscountPence);
    personalTenPence = Math.round(remaining * 0.1);
  }

  // ---- Store credit: one-time codes only, and only the buyer's own -------
  let storeCreditPence = 0;
  let appliedCreditCode = null;
  let creditCodeBalancePence = 0;
  const storeCreditCode = body?.storeCreditCode ? normaliseCode(body.storeCreditCode) : "";

  if (storeCreditCode) {
    const credit = lookupReferralRecord(storeCreditCode);
    if (!credit) return { error: "Store credit code not found. Redeem a new one.", status: 400 };
    if (credit.used) return { error: "That store credit code has already been used.", status: 400 };
    if (credit.cashOnly === true) return { error: "That code is an affiliate code, not store credit.", status: 400 };
    if (!buyer) return { error: "Open the shop from Telegram to use store credit.", status: 400 };
    const ownerOk = credit.oneTime
      ? creditCodeBelongsTo(credit, buyer)
      : Boolean(buyer.username && normaliseUsername(credit.owner) === buyer.username);
    if (!ownerOk) return { error: "This store credit code belongs to another account.", status: 400 };

    // Store credit is applied to the full price and overrides every other
    // discount, including an affiliate code (so no commission either).
    discountPence = 0;
    appliedDiscountCode = null;
    referralOwner = null;
    referralCommissionPence = 0;
    storewideDiscountPence = 0;
    appliedStorewideCode = null;
    promotionDiscountPence = 0;
    spendThresholdDiscountPence = 0;
    personalTenPence = 0;
    creditCodeBalancePence = Number(credit.balancePence || 0);
    // A store credit code pays for the products and the delivery fee.
    storeCreditPence = Math.min(subtotalPence + shippingFor(subtotalPence), creditCodeBalancePence);
    if (storeCreditPence > 0) appliedCreditCode = storeCreditCode;
  }
  // Account balances are never applied automatically: the customer redeems a
  // one-time code in the bot (💳 Store Credit → Redeem code) and enters it here.

  const afterDiscounts = Math.max(0, subtotalPence - promotionDiscountPence - discountPence - storewideDiscountPence - spendThresholdDiscountPence - personalTenPence);
  const belowMinimum = storeCreditPence <= 0 && afterDiscounts < minPence;
  const productsAfterDiscount = Math.max(0, afterDiscounts - storeCreditPence);
  const shippingPence = shippingFor(afterDiscounts);
  const shippingCoveredByCreditPence = Math.min(shippingPence, Math.max(0, storeCreditPence - afterDiscounts));
  const totalPence = productsAfterDiscount + shippingPence - shippingCoveredByCreditPence;
  const totalSavingsPence = promotionDiscountPence + discountPence + storewideDiscountPence + spendThresholdDiscountPence + personalTenPence;

  return {
    lineItems,
    subtotalPence,
    promotionDiscountPence,
    appliedPromotions: storeCreditCode ? [] : appliedPromotions,
    discountPence,
    appliedDiscountCode,
    referralOwner,
    referralCommissionPence,
    storewideDiscountPence,
    appliedStorewideCode,
    spendThresholdDiscountPence,
    spendThreshold: spendPromo.active ? { minPence: spendPromo.minPence, percent: spendPromo.percent, applied: spendThresholdDiscountPence > 0 } : null,
    personalTenPence,
    personalTenGrant: personalTenPence > 0 ? personalTenGrant : null,
    storeCreditPence,
    appliedCreditCode,
    creditCodeBalancePence,
    totalSavingsPence,
    shippingPence,
    shippingCoveredByCreditPence,
    totalPence,
    minPence,
    belowMinimum
  };
}

function publicQuote(priced) {
  return {
    subtotalPence: priced.subtotalPence,
    promotionDiscountPence: priced.promotionDiscountPence,
    appliedPromotions: priced.appliedPromotions,
    discountPence: priced.discountPence,
    affiliateDiscountPence: priced.discountPence,
    discountCode: priced.appliedDiscountCode,
    storewideDiscountPence: priced.storewideDiscountPence,
    storewideCode: priced.appliedStorewideCode,
    spendThresholdDiscountPence: priced.spendThresholdDiscountPence,
    spendThreshold: priced.spendThreshold,
    personalTenPence: priced.personalTenPence,
    storeCreditPence: priced.storeCreditPence,
    totalSavingsPence: priced.totalSavingsPence,
    shippingPence: priced.shippingPence,
    shippingCoveredByCreditPence: priced.shippingCoveredByCreditPence,
    totalBeforeShippingPence: Math.max(0, priced.totalPence - priced.shippingPence + priced.shippingCoveredByCreditPence),
    freeShippingFromPence: FREE_SHIPPING_FROM_PENCE,
    totalPence: priced.totalPence,
    minimumPence: priced.minPence,
    belowMinimum: priced.belowMinimum
  };
}

/* =========================================================
   CREATE ORDER
   ========================================================= */

app.post(
  "/api/orders",

  async (
    req,
    res
  ) => {
    try {
      if (getMetaValue("shop_open") === "0") {
        return res.status(403).json({ error: "The shop is closed while we update stock. Please try again shortly." });
      }

      const accountToken = String(req.headers["x-account-token"] || "");
      const session = customerSessions.get(accountToken);
      const customer = session ? db.prepare("SELECT id, name, phone, verified FROM customers WHERE id = ?").get(session.customerId) : null;

      const body = req.body || {};
      const {
        customerName: _formName,
        telegramUsername,
        phone: _formPhone,
        address,
        items,
        referredByHandle
      } = body;

      if (
        !_formName ||
        !address ||
        !Array.isArray(items) ||
        items.length === 0
      ) {
        return res.status(400).json({ error: "Missing order details" });
      }
      // A UK postcode is required so every parcel can be labelled.
      if (!UK_POSTCODE.test(String(address))) {
        return res.status(400).json({ error: "Please add your postcode to your delivery address." });
      }

      const buyer = getBuyer(req);
      const typedHandle = normaliseUsername(telegramUsername);
      if (buyer?.username && typedHandle && buyer.username !== typedHandle) {
        return res.status(400).json({ error: "Telegram handle does not match your account." });
      }
      // Telegram normally gives us the customer's @username. If their account
      // doesn't send one, they type it in for contact and tracking. A typed
      // handle is only used to contact them: their account (credit, orders,
      // referrals) stays tied to their verified Telegram ID.
      let handleTyped = false;
      if (buyer && !buyer.username) {
        if (!typedHandle) {
          return res.status(400).json({ error: CONTACT_HANDLE_TEXT, needsHandle: true });
        }
        if (!/^[a-z][a-z0-9_]{3,31}$/i.test(typedHandle)) {
          return res.status(400).json({ error: "That doesn't look like a Telegram username. It's 5–32 letters, numbers or _, e.g. @kevbrown.", needsHandle: true });
        }
        const knownOwner = findUserByHandle(typedHandle);
        if (knownOwner?.telegram_id && String(knownOwner.telegram_id) !== buyer.id) {
          return res.status(400).json({ error: "That username belongs to a different Telegram account. Please enter your own.", needsHandle: true });
        }
        handleTyped = true;
      }
      // Opened in a normal browser (not from the bot): the customer must type
      // their @username. It's used to contact them only; store credit and
      // anything tied to their account still need the shop opened from Telegram.
      if (!buyer) {
        if (!typedHandle) {
          return res.status(400).json({ error: "Please enter your Telegram @username so we can contact you about your order.", needsHandle: true });
        }
        if (!/^[a-z][a-z0-9_]{4,31}$/i.test(typedHandle)) {
          return res.status(400).json({ error: "That doesn't look like a Telegram username. It's 5–32 letters, numbers or _, e.g. @kevbrown.", needsHandle: true });
        }
        handleTyped = true;
      }
      const resolvedTelegram = typedHandle || buyer?.username || "";
      if (!resolvedTelegram) {
        return res.status(400).json({ error: "Please enter your Telegram @username so we can contact you about your order.", needsHandle: true });
      }

      // Everything below up to saveOrder() is synchronous on purpose: no other
      // request can run in between, so stock and store credit cannot be
      // claimed twice by two orders placed at the same moment.
      const priced = priceBasket(body, buyer);
      if (priced.error) return res.status(priced.status || 400).json({ error: priced.error });
      if (priced.belowMinimum) {
        return res.status(400).json({ error: `Minimum order is ${money(priced.minPence)} after discounts.` });
      }

      const orderId = nextOrderId;

      const order = {
        orderId,
        customerId: customer?.id || null,
        customerName: (() => {
          const typed = String(customer?.name || _formName || "").trim().slice(0, 120);
          if (looksLikeName(typed)) return typed;
          return String(body.telegramName || "").trim().slice(0, 120) || typed;
        })(),
        phone: String(customer?.phone || _formPhone || "").trim().slice(0, 40),
        personalTenPence: priced.personalTenPence,
        personalTenGrant: priced.personalTenGrant,
        telegramUsername: "@" + resolvedTelegram,
        telegramUsernameTyped: handleTyped,
        // Only a verified Telegram ID is trusted for credit, referrals and
        // order lookups. An unverified ID is kept for messages only.
        telegramId: buyer?.id || (body.telegramId ? String(body.telegramId).replace(/\D/g, "").slice(0, 20) || null : null) ||
          (findUserByHandle(resolvedTelegram)?.telegram_id ? String(findUserByHandle(resolvedTelegram).telegram_id) : null),
        telegramIdVerified: Boolean(buyer),
        telegramName: String(body.telegramName || "").trim().slice(0, 120) || null,
        address: String(address).trim().slice(0, 1000),
        items: priced.lineItems,
        subtotalPence: priced.subtotalPence,
        discountPence: priced.discountPence,
        affiliateDiscountPence: priced.discountPence,
        promotionDiscountPence: priced.promotionDiscountPence,
        appliedPromotions: priced.appliedPromotions,
        storewideDiscountPence: priced.storewideDiscountPence,
        spendThresholdDiscountPence: priced.spendThresholdDiscountPence,
        totalSavingsPence: priced.totalSavingsPence,
        storeCreditPence: priced.storeCreditPence,
        shippingPence: priced.shippingPence,
        shippingCoveredByCreditPence: priced.shippingCoveredByCreditPence,
        totalPence: priced.totalPence,
        discountCode: priced.appliedDiscountCode,
        storewideCode: priced.appliedStorewideCode,
        storeCreditCode: priced.appliedCreditCode,
        referralOwner: priced.referralOwner,
        referralCommissionPence: priced.referralCommissionPence,
        referralCredited: false,
        stockDeducted: false,
        stockReserved: false,
        stockReservationReleased: false,
        reservationExpiresAt: null,
        paymentStatus: "awaiting_payment",
        fulfilmentStatus: "not_shipped",
        quotedUsdt: null,
        transactionId: null,
        trackingNumber: null,
        adminNotes: [],
        reviewToken: randomUUID(),
        createdAt: new Date().toISOString()
      };

      const reservationResult = reserveStockForOrder(order);
      if (!reservationResult.ok) {
        return res.status(409).json({
          error: reservationResult.error || "One or more products are no longer available."
        });
      }
      // Next payment address in the rotation (orders paid in full by store
      // credit don't need one).
      if (Number(order.totalPence) > 0) order.paymentAddress = nextPaymentAddress();

      saveNextOrderId(nextOrderId + 1);

      // Spend the personal 10% offer (given back if the order expires).
      if (order.personalTenGrant && buyer?.id) {
        setMetaValue("personal10:" + buyer.id, "");
      }

      // Take the store credit now (given back if the order expires).
      const { storeCreditPence, appliedCreditCode } = priced;
      if (appliedCreditCode && storeCreditPence > 0) {
        if (appliedCreditCode.startsWith("tg:")) {
          takeCustomerCredit(appliedCreditCode.slice(3), storeCreditPence);
        } else {
          const credit = lookupReferralRecord(appliedCreditCode);
          // A one-time code is used up in full; whatever this order does not
          // need goes back to the owner's store credit balance.
          const unused = Math.max(0, Number(credit.balancePence || 0) - storeCreditPence);
          if (unused > 0 && buyer?.id) addCustomerCredit(buyer.id, unused);
          order.storeCreditUnusedReturnedPence = unused;
          if (credit.oneTime) credit.used = true;
          credit.balancePence = credit.oneTime ? 0 : Math.max(0, Number(credit.balancePence || 0) - storeCreditPence);
          saveReferralEarnings(appliedCreditCode, credit);
          setMetaValue("creditcode:" + buyer.id, "");
        }
      }

      const referrerHandle = normaliseUsername(referredByHandle);
      if (referrerHandle && buyer?.id && !hasPreviousPaidOrder(buyer.id) && isNewCustomerForReferral(buyer.id)) {
        const referrer = findUserByHandle(referrerHandle);
        const referrerId = referrer?.telegram_id || null;
        if (!referrerId || String(referrerId) !== String(buyer.id)) {
          db.prepare(`
            INSERT INTO referrals (referee_telegram_id, referrer_telegram_id, referrer_handle, created_at, credited)
            VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(referee_telegram_id) DO UPDATE SET
              referrer_telegram_id = COALESCE(excluded.referrer_telegram_id, referrals.referrer_telegram_id),
              referrer_handle = excluded.referrer_handle
          `).run(String(buyer.id), referrerId, referrerHandle, new Date().toISOString());
          order.referredByHandle = referrerHandle;
          order.referralCreditDue = true;
          if (referrerId) {
            safeSendMessage(referrerId, `🎁 Credit on the way\n\n${order.telegramUsername || "A new customer"} placed order #${order.orderId}.\n\n£10 store credit once this is confirmed.`).catch(() => {});
          }
        }
      }

      saveOrder(order);

      // Network calls happen only after the order is safely saved.
      order.quotedUsdt = await getUsdtQuote(order.totalPence);
      saveOrder(order);

      const {
        subtotalPence,
        discountPence,
        promotionDiscountPence,
        appliedPromotions,
        storewideDiscountPence,
        totalSavingsPence,
        shippingPence,
        totalPence,
        referralOwner,
        referralCommissionPence
      } = order;
      const appliedDiscountCode = order.discountCode;
      const appliedStorewideCode = order.storewideCode;
      const usdtQuote = order.quotedUsdt;
      const itemLines = formatOrderItems(order.items);

      // Notifications must never turn a saved order into an error for the customer.
      try {
        await postOrderToGroup(order);
      } catch (err) {
        console.error("ORDER GROUP POST ERROR:", err?.message || err);
      }
      notifyAdmins(

`🧾 NEW ORDER

Order:
#${orderId}

Customer:
${shippingName(order)}

Telegram:
${order.telegramUsername ? order.telegramUsername : "Not supplied"}${order.telegramUsernameTyped ? " (typed by customer, not confirmed by Telegram)" : ""}
ID: ${order.telegramId || "—"}
Name: ${order.telegramName || order.customerName || "—"}

📍 SHIPPING LABEL:
${shippingLabel(order)}

Items:
${itemLines}

Basket:
${money(subtotalPence)}

Affiliate saving:
-${money(discountPence)}

Store promo saving:
-${money(storewideDiscountPence)}

TOTAL SAVINGS:
${money(totalSavingsPence)}

Store credit used:
-${money(storeCreditPence)}${storeCreditPence > 0 ? " (store credit applied, promotions removed)" : ""}

Shipping:
${money(shippingPence)}${order.shippingCoveredByCreditPence > 0 ? ` (${money(order.shippingCoveredByCreditPence)} paid with store credit)` : ""}

TOTAL:
${money(totalPence)}

${
  appliedDiscountCode
    ? `Affiliate code: ${appliedDiscountCode}`
    : "Affiliate code: None"
}

${
  appliedStorewideCode
    ? `Store promo: ${appliedStorewideCode}`
    : "Store promo: None"
}

${
  referralCommissionPence
    ? `Referral owner: ${referralOwner}
Commission once paid: ${money(
        referralCommissionPence
      )}`
    : ""
}

${totalPence === 0 ? "Status:\nPaid in full with store credit" : `Status:
Awaiting payment

Stock reserved for:
${STOCK_RESERVATION_MINUTES} minutes

Reservation expires:
${order.reservationExpiresAt}`}`
      ).catch(err => console.error("NEW ORDER NOTIFY ERROR:", err?.message || err));

      // Store credit covered everything, including delivery: nothing to pay,
      // so the order goes straight through the normal paid flow (stock,
      // packing slip, customer message).
      let paidInFull = false;
      if (totalPence === 0) {
        order.paidWithStoreCredit = true;
        saveOrder(order);
        const paid = await markOrderPaid(order);
        paidInFull = Boolean(paid.ok);
        if (!paid.ok) console.error("STORE CREDIT ORDER COULD NOT BE MARKED PAID:", order.orderId, paid.error);
      }

      if (paidInFull) {
        return res.json({
          ok: true,
          orderId,
          paidInFull: true,
          subtotalPence,
          discountPence,
          promotionDiscountPence,
          appliedPromotions,
          storewideDiscountPence,
          totalSavingsPence,
          storeCreditPence,
          shippingPence,
          shippingCoveredByCreditPence: order.shippingCoveredByCreditPence,
          totalPence: 0,
          status: order.paymentStatus,
          payment: null
        });
      }

      return res.json({
        ok: true,
        orderId,
        referralCreditDue: Boolean(order.referralCreditDue),
        subtotalPence,
        discountPence,
        affiliateDiscountPence: discountPence,
        promotionDiscountPence,
        appliedPromotions,
        storewideDiscountPence,
        totalSavingsPence,
        storeCreditPence,
        shippingPence,
        totalPence,
        status:
          order.paymentStatus,
        reservationExpiresAt:
          order.reservationExpiresAt,
        reservationMinutes:
          STOCK_RESERVATION_MINUTES,

        payment: {
          method: "crypto",
          network: "ERC-20",
          altPayment: altPaymentAvailable(order),
          altPaymentRequested: Boolean(order.altPaymentRequestedAt),
          cryptoOnlyDiscountPence: Number(order.storewideDiscountPence || 0),
          address:
            paymentAddressFor(order),
          quote: {
            USDT:
              usdtQuote ||
              "QUOTE_PENDING"
          },
          instructions:
            receivingAddress
              ? (
                  usdtQuote
                    ? `Send ${usdtQuote} USDT using Ethereum ERC-20 only, then submit the transaction hash.`
                    : "Payment quote is temporarily unavailable."
                )
              : "Payment address is not configured."
        }
      });
    } catch (err) {
      console.error(
        "CREATE ORDER ERROR:",
        err
      );

      return res
        .status(500)
        .json({
          error:
            "Server error while creating order."
        });
    }
  }
);

/* =========================================================
   BANK / PAYPAL FOR RETURNING CUSTOMERS
   A customer with at least one earlier paid order can choose to pay by
   bank or PayPal. The shop doesn't show any details: the customer is told
   to message an admin, the admins are alerted, and an admin marks the
   order paid once the money arrives.
   ========================================================= */

const ALT_PAYMENT_HOLD_MS = 24 * 60 * 60 * 1000;

function altPaymentAvailable(order) {
  // Only for orders placed from Telegram, where we know who the customer is.
  if (!order || order.telegramIdVerified === false) return false;
  const telegramId = String(order.telegramId || "");
  const customerId = order.customerId || null;
  if (!telegramId && !customerId) return false;
  for (const other of orders.values()) {
    if (Number(other.orderId) === Number(order.orderId)) continue;
    if (other.paymentStatus !== "paid") continue;
    if ((telegramId && String(other.telegramId || "") === telegramId) ||
      (customerId && other.customerId === customerId)) return true;
  }
  return false;
}

function requesterOwnsOrder(req, order) {
  const buyer = getBuyer(req);
  if (buyer && order.telegramId && String(order.telegramId) === buyer.id) return true;
  const session = customerSessions.get(String(req.headers["x-account-token"] || ""));
  return Boolean(session && order.customerId && session.customerId === order.customerId);
}

app.post("/api/orders/:id/alt-payment", async (req, res) => {
  const order = orders.get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (!requesterOwnsOrder(req, order)) {
    return res.status(403).json({ error: "Open the shop from Telegram to change how you pay." });
  }
  if (order.paymentStatus === "awaiting_payment" && reservationHasExpired(order)) {
    expireOrderReservation(order);
  }
  if (order.paymentStatus !== "awaiting_payment") {
    return res.status(400).json({ error: "This order can't be changed now." });
  }
  if (!altPaymentAvailable(order)) {
    return res.status(403).json({ error: "Bank and PayPal are for customers who've ordered with us before." });
  }

  const firstRequest = !order.altPaymentRequestedAt;
  order.altPaymentRequestedAt = order.altPaymentRequestedAt || new Date().toISOString();
  // The storewide promo is for crypto only: switching takes it off the order.
  const removedPence = Number(order.storewideDiscountPence || 0);
  if (removedPence > 0) {
    order.storewideRemovedPence = removedPence;
    order.storewideDiscountPence = 0;
    order.storewideCode = null;
    order.totalSavingsPence = Math.max(0, Number(order.totalSavingsPence || 0) - removedPence);
    order.totalPence = Number(order.totalPence || 0) + removedPence;
    // Adding the discount back can take the goods over the free-delivery line.
    const goodsPence = order.totalPence - Number(order.shippingPence || 0) + Number(order.storeCreditPence || 0);
    if (Number(order.shippingPence || 0) > 0 && shippingFor(goodsPence) === 0) {
      order.totalPence -= Number(order.shippingPence || 0) - Number(order.shippingCoveredByCreditPence || 0);
      order.shippingPence = 0;
      order.shippingCoveredByCreditPence = 0;
    }
    try { order.quotedUsdt = await getUsdtQuote(order.totalPence); } catch {}
    if (!Array.isArray(order.adminNotes)) order.adminNotes = [];
    order.adminNotes.push({ text: `Switched to bank / PayPal: storewide discount ${money(removedPence)} removed`, at: new Date().toISOString() });
  }
  // Bank and PayPal take longer than crypto, so hold the stock for 24 hours.
  if (order.stockReserved) {
    order.reservationExpiresAt = new Date(Date.now() + ALT_PAYMENT_HOLD_MS).toISOString();
  }
  saveOrder(order);

  if (firstRequest) {
    const who = order.telegramUsername ? `@${normaliseUsername(order.telegramUsername)}` : (order.telegramId ? `ID ${order.telegramId}` : "no Telegram");
    notifyAdmins(
      `🏦 BANK / PAYPAL REQUEST\n\nOrder #${order.orderId}\n${order.customerName || ""}\n${who}\nAmount: ${money(order.totalPence)}${removedPence > 0 ? ` (storewide discount of ${money(removedPence)} removed, crypto only)` : ""}\n\nThey've been told to message an admin for the details. Stock is held for 24 hours. Tap Mark paid once the money arrives.`,
      { reply_markup: { inline_keyboard: [[{ text: "✅ Mark paid", callback_data: `admin_paid_${order.orderId}` }]] } }
    ).catch(() => {});
    if (order.telegramId) {
      safeSendMessage(
        order.telegramId,
        `🏦 Pay by bank or PayPal\n\nOrder #${order.orderId}: ${money(order.totalPence)}${removedPence > 0 ? `\n(The storewide discount is for crypto only, so ${money(removedPence)} has been added back.)` : ""}\n\nMessage one of our admins for the bank or PayPal details, and put #${order.orderId} as the reference. Your order is held for 24 hours.`,
        supportTelegramIds.length
          ? { reply_markup: { inline_keyboard: [[{ text: "💬 Message an admin", callback_data: "support" }]] } }
          : undefined
      ).catch(() => {});
    }
  }

  res.json({
    ok: true,
    reservationExpiresAt: order.reservationExpiresAt || null,
    totalPence: order.totalPence,
    quotedUsdt: order.quotedUsdt,
    storewideRemovedPence: Number(order.storewideRemovedPence || 0)
  });
});

/* =========================================================
   ORDER STATUS
   ========================================================= */

app.get("/api/my-orders", (req, res) => {
  // Orders contain names, addresses and phone numbers, so only the signed-in
  // Telegram user can see their own.
  const buyer = getBuyer(req);
  if (!buyer) return res.status(401).json({ error: "Open the shop from Telegram to see your orders." });
  const telegramId = buyer.id;
  const username = buyer.username;
  const mine = [...orders.values()]
    .filter(order => {
      if (String(order.telegramId || "") === telegramId) return order.telegramIdVerified !== false;
      // Older orders saved without an ID can still match by the verified username.
      const a = normaliseUsername(order.telegramUsername);
      return Boolean(!order.telegramId && username && a && a === username);
    })
    .filter(order => order.paymentStatus !== "cancelled")
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 20)
    .map(order => ({
      orderId: order.orderId,
      totalPence: order.totalPence,
      paymentStatus: order.paymentStatus,
      fulfilmentStatus: order.fulfilmentStatus,
      createdAt: order.createdAt,
      items: (order.items || []).map(formatOrderItem),
      trackingNumber: order.trackingNumber || "",
      trackingLink: trackingLink(order.trackingNumber),
      address: order.address || "",
      customerName: order.customerName || "",
      phone: order.phone || ""
    }));
  res.json(mine);
});

app.get(
  "/api/orders/:id",
  (
    req,
    res
  ) => {
    const order =
      orders.get(
        Number(req.params.id)
      );

    if (!order) {
      return res
        .status(404)
        .json({
          error:
            "Order not found"
        });
    }

    const open = order.paymentStatus === "awaiting_payment" || order.paymentStatus === "payment_submitted";
    return res.json({
      orderId: order.orderId,
      paymentStatus: order.paymentStatus,
      fulfilmentStatus: order.fulfilmentStatus,
      subtotalPence: order.subtotalPence,
      discountPence: order.discountPence,
      storeCreditPence: order.storeCreditPence,
      shippingPence: order.shippingPence,
      totalPence: order.totalPence,
      referralCreditDue: Boolean(order.referralCreditDue),
      quotedUsdt: order.quotedUsdt,
      trackingNumber: order.trackingNumber || null,
      reservationExpiresAt: order.reservationExpiresAt || null,
      reservationMinutes: STOCK_RESERVATION_MINUTES,
      status: order.paymentStatus,
      payment: open ? {
        method: "crypto",
        network: "ERC-20",
        altPayment: altPaymentAvailable(order),
        altPaymentRequested: Boolean(order.altPaymentRequestedAt),
        cryptoOnlyDiscountPence: Number(order.storewideDiscountPence || 0),
        address: paymentAddressFor(order),
        quote: { USDT: order.quotedUsdt || "QUOTE_PENDING" },
        instructions: receivingAddress
          ? `Send ${order.quotedUsdt || "the quoted"} USDT using Ethereum ERC-20 only, then submit the transaction hash. It can take a few minutes to confirm.`
          : "Payment address is not configured."
      } : null
    });
  }
);

/* =========================================================
   SUBMIT PAYMENT HASH
   ========================================================= */

app.post(
  "/api/orders/:id/confirm-payment",

  async (
    req,
    res
  ) => {
    const order =
      orders.get(
        Number(req.params.id)
      );

    if (!order) {
      return res
        .status(404)
        .json({
          error:
            "Order not found"
        });
    }

    if (
      order.paymentStatus ===
      "paid"
    ) {
      return res.json({
        ok: true,
        alreadyPaid: true
      });
    }

    const transactionId =
      String(
        req.body?.transactionId ||
        ""
      ).trim();

    const submitted = await submitTransactionHash(order, transactionId);

    if (!submitted.ok) {
      return res.status(400).json({ error: submitted.error });
    }

    return res.json({
      ok: true,
      orderId:
        order.orderId,
      status:
        "payment_submitted",
      message:
        "Payment submitted for confirmation."
    });
  }
);

/* =========================================================
   REVIEWS API
   ========================================================= */

app.get(
  "/api/reviews",
  (_req, res) => {
    const rows =
      db.prepare(`
        SELECT
          id,
          display_name,
          rating,
          review_text,
          created_at
        FROM reviews
        WHERE approved = 1
        ORDER BY id DESC
        LIMIT 100
      `).all();

    return res.json(rows);
  }
);

app.post(
  "/api/reviews",
  (req, res) => {
    const orderId =
      Number(
        req.body?.orderId
      );

    const reviewToken =
      String(
        req.body?.token ||
        ""
      );

    const rating =
      Number(
        req.body?.rating
      );

    const displayName =
      String(
        req.body?.displayName ||
        "Customer"
      )
        .trim()
        .slice(0, 50);

    const reviewText =
      String(
        req.body?.reviewText ||
        ""
      )
        .trim()
        .slice(0, 1000);

    const order =
      orders.get(orderId);

    if (!order) {
      return res
        .status(404)
        .json({
          error:
            "Order not found."
        });
    }

    if (
      order.paymentStatus !==
      "paid"
    ) {
      return res
        .status(403)
        .json({
          error:
            "Reviews can be left after payment is confirmed."
        });
    }

    if (
      !reviewToken ||
      reviewToken !==
        order.reviewToken
    ) {
      return res
        .status(403)
        .json({
          error:
            "Invalid review link."
        });
    }

    if (
      !Number.isInteger(rating) ||
      rating < 1 ||
      rating > 5
    ) {
      return res
        .status(400)
        .json({
          error:
            "Rating must be between 1 and 5."
        });
    }

    if (!reviewText) {
      return res
        .status(400)
        .json({
          error:
            "Please enter a review."
        });
    }

    db.prepare(`
      INSERT INTO reviews (
        order_id,
        telegram_id,
        display_name,
        rating,
        review_text,
        approved,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, 0, ?)

      ON CONFLICT(order_id)
      DO UPDATE SET
        display_name = excluded.display_name,
        rating = excluded.rating,
        review_text = excluded.review_text,
        approved = 0,
        created_at = excluded.created_at
    `).run(
      orderId,
      String(
        order.telegramId ||
        ""
      ),
      displayName,
      rating,
      reviewText,
      new Date().toISOString()
    );

    const savedReview =
      db.prepare(`
        SELECT *
        FROM reviews
        WHERE order_id = ?
      `).get(orderId);

    if (savedReview) {
      notifyAdmins(

`⭐ NEW REVIEW

Review:
#${savedReview.id}

Order:
#${orderId}

Customer:
${displayName}

Rating:
${rating}/5

Review:
${reviewText}

Waiting for approval.`,

        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text:
                    "✅ Approve",
                  callback_data:
                    `review_approve_${savedReview.id}`
                },
                {
                  text:
                    "❌ Reject",
                  callback_data:
                    `review_reject_${savedReview.id}`
                }
              ]
            ]
          }
        }
      );
    }

    return res.json({
      ok: true,
      message:
        "Thank you. Your review has been submitted."
    });
  }
);

/* =========================================================
   REVIEW PAGE
   ========================================================= */

app.get(
  "/review/:orderId",

  (
    req,
    res
  ) => {
    const orderId =
      Number(
        req.params.orderId
      );

    const reviewToken =
      String(
        req.query.token ||
        ""
      );

    const order =
      orders.get(orderId);

    if (
      !order ||
      reviewToken !==
        order.reviewToken
    ) {
      return res
        .status(404)
        .send(
          "Review link not found."
        );
    }

    if (
      order.paymentStatus !==
      "paid"
    ) {
      return res
        .status(403)
        .send(
          "Payment must be confirmed before leaving a review."
        );
    }

    const tokenJson =
      JSON.stringify(
        reviewToken
      );

    res.type("html");

    return res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta
  name="viewport"
  content="width=device-width, initial-scale=1.0"
>
<title>Leave a Review</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  padding: 24px;
  font-family: Arial, sans-serif;
  background: #ffffff;
  color: #111111;
}

.card {
  max-width: 520px;
  margin: 30px auto;
  border: 1px solid #d5b04c;
  border-radius: 18px;
  padding: 24px;
}

h1 {
  margin-top: 0;
}

.gold {
  color: #b58b16;
}

label {
  display: block;
  font-weight: 700;
  margin-top: 18px;
  margin-bottom: 8px;
}

input,
select,
textarea {
  width: 100%;
  font-size: 16px;
  padding: 13px;
  border: 1px solid #cccccc;
  border-radius: 10px;
}

textarea {
  min-height: 130px;
  resize: vertical;
}

button {
  width: 100%;
  margin-top: 22px;
  padding: 15px;
  border: 0;
  border-radius: 12px;
  background: #c9a227;
  color: #ffffff;
  font-size: 17px;
  font-weight: 700;
}

#message {
  margin-top: 18px;
  font-weight: 700;
}
</style>
</head>

<body>

<div class="card">

<h1>
  <span class="gold">★</span>
  Leave a Review
</h1>

<p>
Order #${orderId}
</p>

<label>
Name
</label>

<input
  id="name"
  maxlength="50"
  placeholder="Your name"
/>

<label>
Rating
</label>

<select id="rating">
  <option value="5">★★★★★ - 5</option>
  <option value="4">★★★★☆ - 4</option>
  <option value="3">★★★☆☆ - 3</option>
  <option value="2">★★☆☆☆ - 2</option>
  <option value="1">★☆☆☆☆ - 1</option>
</select>

<label>
Review
</label>

<textarea
  id="review"
  maxlength="1000"
  placeholder="Tell us about your experience..."
></textarea>

<button id="submit">
Submit Review
</button>

<div id="message"></div>

</div>

<script>
const orderId = ${orderId};
const token = ${tokenJson};

document
  .getElementById("submit")
  .addEventListener(
    "click",
    async () => {
      const button =
        document.getElementById(
          "submit"
        );

      const message =
        document.getElementById(
          "message"
        );

      button.disabled = true;
      message.textContent =
        "Submitting...";

      try {
        const response =
          await fetch(
            "/api/reviews",
            {
              method: "POST",
              headers: {
                "Content-Type":
                  "application/json"
              },
              body:
                JSON.stringify({
                  orderId,
                  token,
                  displayName:
                    document
                      .getElementById(
                        "name"
                      )
                      .value,
                  rating:
                    Number(
                      document
                        .getElementById(
                          "rating"
                        )
                        .value
                    ),
                  reviewText:
                    document
                      .getElementById(
                        "review"
                      )
                      .value
                })
            }
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data.error ||
            "Could not submit review."
          );
        }

        message.textContent =
          "⭐ Thank you. Your review has been submitted.";
      } catch (err) {
        message.textContent =
          err.message;

        button.disabled = false;
      }
    }
  );
</script>

</body>
</html>
    `);
  }
);

/* =========================================================
   TELEGRAM ADMIN + CUSTOMER CONTROLS
   ========================================================= */

const pendingSupport =
  new Set();

const pendingAdminApproveByName = new Set();
const pendingAdminTrackingByName = new Set();
const pendingAdminCustomer = new Set();
const pendingAdminOrderLookup =
  new Set();

const pendingAdminTracking =
  new Map();

const pendingAdminNote =
  new Map();

const pendingBulkStock = new Map();
const pendingBulkCost = new Map();
const pendingAddProduct = new Map();
const pendingBulkProducts = new Map();

const pendingStockAdjustment =
  new Map();

const pendingPromotionCreate =
  new Map();

const pendingPromotionEdit =
  new Map();

const pendingBulkPrice = new Map();
const pendingBroadcast = new Map();
const pendingAddCredit = new Map();
const pendingOrderLimit = new Map();
const pendingBulkSubtitle = new Map();
const pendingBulkChange = new Map();
const pendingSections = new Map();
const pendingWelcome = new Map();
const pendingGroupWelcome = new Map();
const pendingGroupStart = new Map();
const pendingPartialRefund = new Map();
const pendingSpendThreshold = new Map();

const pendingPriceChange =
  new Map();

if (bot) {

  function clearAdminInputs(
    chatId
  ) {
    pendingAdminApproveByName.delete(chatId);
    pendingAdminTrackingByName.delete(chatId);
    pendingAdminCustomer.delete(chatId);
    pendingAdminOrderLookup.delete(
      chatId
    );

    pendingAdminTracking.delete(
      chatId
    );

    pendingAdminNote.delete(
      chatId
    );

    pendingStockAdjustment.delete(
      chatId
    );

    pendingBulkStock.delete(
      chatId
    );

    pendingBulkCost.delete(
      chatId
    );

    pendingAddProduct.delete(
      chatId
    );

    pendingBulkProducts.delete(
      chatId
    );

    pendingPromotionCreate.delete(
      chatId
    );

    pendingPromotionEdit.delete(
      chatId
    );

    pendingPriceChange.delete(
      chatId
    );

    pendingBulkPrice.delete(
      chatId
    );

    pendingBroadcast.delete(
      chatId
    );

    pendingAddCredit.delete(
      chatId
    );

    pendingOrderLimit.delete(
      chatId
    );

    pendingBulkSubtitle.delete(
      chatId
    );

    pendingSections.delete(chatId);
    pendingBulkChange.delete(
      chatId
    );

    pendingWelcome.delete(
      chatId
    );

    pendingGroupWelcome.delete(
      chatId
    );

    pendingGroupStart.delete(
      chatId
    );
    pendingPartialRefund.delete(chatId);
    pendingSpendThreshold.delete(chatId);
  }

  function getOrderStatusText(
    order
  ) {
    if (
      order.paymentStatus ===
        "cancelled" ||
      order.fulfilmentStatus ===
        "cancelled"
    ) {
      return "Cancelled ❌";
    }

    if (order.fulfilmentStatus === "packed") {
      return "Packed ✅";
    }

    if (
      order.fulfilmentStatus ===
      "shipped"
    ) {
      return "Shipped 📦";
    }

    if (
      order.paymentStatus ===
      "paid"
    ) {
      return "Paid ✅";
    }

    if (
      order.paymentStatus ===
      "payment_submitted"
    ) {
      return "Payment submitted ⏳";
    }

    return "Awaiting payment";
  }

  function getRecentOrders(
    limit = 10
  ) {
    return [
      ...orders.values()
    ]
      .sort(
        (
          a,
          b
        ) =>
          new Date(
            b.createdAt ||
            0
          ) -
          new Date(
            a.createdAt ||
            0
          )
      )
      .slice(0, limit);
  }

  async function sendLongMessage(chatId, message) {
    const maxLength = 3500;
    if (message.length <= maxLength) return safeSendMessage(chatId, message);

    const lines = message.split("\n");
    let chunk = "";
    for (const line of lines) {
      const next = chunk ? `${chunk}\n${line}` : line;
      if (next.length > maxLength) {
        if (chunk) await safeSendMessage(chatId, chunk);
        chunk = line;
      } else {
        chunk = next;
      }
    }
    if (chunk) await safeSendMessage(chatId, chunk);
  }


  function getMainMenuKeyboard(fromId) {
    const buttons = [];
    if (webAppUrl) buttons.push([{ text: "🛍 OPEN SHOP — TAP HERE", web_app: { url: webAppUrl } }]);
    
    buttons.push([
      { text: "📦 My Orders", callback_data: "orders" },
      { text: "❓ Help & Support", callback_data: "help" }
    ]);
    buttons.push([
      { text: "💳 Store Credit", callback_data: "store_credit" },
      { text: "🎁 Refer a friend", callback_data: "refer_friend" }
    ]);
    buttons.push([
      { text: "🏷 Promotions", callback_data: "promotions" },
      { text: "⭐ Reviews", callback_data: "reviews" }
    ]);
    const groupLink = process.env.GROUP_LINK || getMetaValue("group_link");
    if (groupLink) buttons.push([{ text: "👥 Join the group", url: groupLink }]);
    if (isAdmin(fromId)) buttons.push([{ text: "🛠 Admin Dashboard", callback_data: "admin_dashboard" }]);
    return { reply_markup: { inline_keyboard: buttons } };
  }

  function getAdminDashboardOptions(viewerId) {
    return {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "📦 Orders", callback_data: "admin_orders_home" },
            { text: "📦 Stock Centre", callback_data: "admin_stock" }
          ],
          [
            { text: "🏷 Promotions", callback_data: "admin_promotions" },
            { text: "👥 Affiliates", callback_data: "admin_affiliates" }
          ],
          [
            { text: "💳 Store Credit", callback_data: "admin_credit_home" }
          ],
          [
            { text: "📊 Reports", callback_data: "admin_reports" }
          ],
          ...(canSwitchShop(viewerId) ? [[
            { text: getMetaValue("shop_open") === "0" ? "🟢 Turn bot on" : "🔴 Turn bot off", callback_data: "admin_toggle_shop" }
          ]] : []),
          [
            { text: "⬅️ Main menu", callback_data: "main_menu" }
          ]
        ]
      }
    };
  }

  async function sendAdminDashboard(
    chatId
  ) {
    clearAdminInputs(chatId);

    const paymentWaiting =
      [...orders.values()]
        .filter(
          order =>
            order.paymentStatus ===
            "payment_submitted"
        )
        .length;

    const dispatchWaiting =
      [...orders.values()]
        .filter(
          order =>
            order.paymentStatus ===
              "paid" &&
            order.fulfilmentStatus !==
              "shipped"
        )
        .length;

    const pendingReviews =
      Number(
        db.prepare(`
          SELECT COUNT(*) AS count
          FROM reviews
          WHERE approved = 0
        `).get()?.count ||
        0
      );

    const liveProducts =
      getLiveProducts();

    const lowStockCount =
      liveProducts
        .filter(
          product => {
            const stock =
              Number(
                product.stock
              );

            return (
              Number.isFinite(stock) &&
              stock > 0 &&
              stock <=
                LOW_STOCK_THRESHOLD
            );
          }
        )
        .length;

    const outOfStockCount =
      liveProducts
        .filter(
          product =>
            Number(product.stock) ===
            0
        )
        .length;

    return safeSendMessage(
      chatId,

`🛠 ADMIN DASHBOARD

📦 Orders:
${orders.size}

⏳ Payments waiting:
${paymentWaiting}

🚚 Ready to dispatch:
${dispatchWaiting}

⭐ Reviews waiting:
${pendingReviews}

📉 Low stock:
${lowStockCount}

❌ Out of stock:
${outOfStockCount}

Choose an option below.`,

      getAdminDashboardOptions(chatId)
    );
  }

  function getAdminOrderButtons(order) {
    const buttons = [];
    const cancelled = order.paymentStatus === "cancelled";

    if (!cancelled && order.paymentStatus !== "paid") {
      buttons.push([{ text: "✅ Approve / Mark Paid", callback_data: `admin_paid_${order.orderId}` }]);
    }

    if (order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered") {
      buttons.push([
        { text: "✅ Dispatched", callback_data: `disp_${order.orderId}` },
        { text: "🚚 Tracking", callback_data: `admin_tracking_${order.orderId}` }
      ]);
    }

    const extras = [{ text: "📝 Note", callback_data: `admin_note_${order.orderId}` }];
    if (order.paymentStatus === "paid") {
      extras.push({ text: "⭐ Review", callback_data: `admin_review_${order.orderId}` });
    }
    buttons.push(extras);

    if (order.paymentStatus === "paid") {
      buttons.push([{ text: "💸 Partial Refund", callback_data: `partial_refund_${order.orderId}` }]);
    }

    if (order.paymentStatus === "awaiting_payment") {
      buttons.push([{ text: "❌ Cancel", callback_data: `admin_cancel_${order.orderId}` }]);
    }

    buttons.push([{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]);

    return { reply_markup: { inline_keyboard: buttons } };
  }

  async function showPartialRefundSelection(chatId, orderId) {
    const state = pendingPartialRefund.get(chatId);
    if (!state || state.orderId !== orderId) return;
    const order = orders.get(orderId);
    if (!order) return safeSendMessage(chatId, "Order not found.");
    const items = order.items || [];
    const selected = state.selected || new Set();
    const lines = items.map((item, idx) => {
      const tick = selected.has(idx) ? "☑" : "☐";
      const lineTotal = item.lineTotalPence || (item.pricePence * item.quantity);
      return `${tick} ${formatOrderItem(item)} — ${money(lineTotal)}`;
    });
    const totalSelected = items.reduce((sum, item, idx) => {
      if (!selected.has(idx)) return sum;
      return sum + (item.lineTotalPence || item.pricePence * item.quantity);
    }, 0);
    const text = `💸 PARTIAL REFUND #${orderId}\n\nSelect items to refund as store credit:\n\n${lines.join("\n")}\n\nSelected total: ${money(totalSelected)}\n\nTap items to toggle. Confirm when done.`;
    const keyboard = items.map((item, idx) => [{
      text: `${selected.has(idx) ? "☑" : "☐"} ${item.name.slice(0, 30)}`,
      callback_data: `pr_toggle_${orderId}_${idx}`
    }]);
    keyboard.push([
      { text: "✅ Confirm refund", callback_data: `pr_confirm_${orderId}` },
      { text: "❌ Cancel", callback_data: `pr_cancel_${orderId}` }
    ]);
    return safeSendMessage(chatId, text, { reply_markup: { inline_keyboard: keyboard } });
  }

  function readyToPackList() {
    return [...orders.values()]
      .filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered" && !order.trackingNumber && !(order.cleared || []).includes("dispatch"))
      .sort((a, b) => {
        const dayA = getShippingDay(a)?.getTime() || 0;
        const dayB = getShippingDay(b)?.getTime() || 0;
        if (dayA !== dayB) return dayA - dayB;
        return new Date(a.paidAt || a.createdAt || 0) - new Date(b.paidAt || b.createdAt || 0);
      });
  }

  function renderReadyToPack(startRaw) {
    const list = readyToPackList();
    if (!list.length) {
      return {
        text: "📦 READY TO PACK\n\nNothing waiting. All packed orders have been sent.",
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]] }
      };
    }
    const PAGE = 15;
    let start = Math.max(0, Number(startRaw) || 0);
    if (start >= list.length) start = Math.max(0, list.length - PAGE);
    start -= start % PAGE;
    const shown = list.slice(start, start + PAGE);
    const packedCount = list.filter(order => order.fulfilmentStatus === "packed").length;

    const buttons = shown.map(order => {
      const units = (order.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      const isPacked = order.fulfilmentStatus === "packed";
      return [
        // Order time near the start, so it still shows if the label is cut off.
        { text: `${isPacked ? "✅ " : ""}#${order.orderId} · ${formatOrderedAt(order, true)} · ${shippingName(order)} · ${units}u`, callback_data: `admin_order_${order.orderId}` },
        isPacked
          ? { text: "🚚 Sent", callback_data: `rp_disp:${order.orderId}:${start}` }
          : { text: "✅ Packed", callback_data: `rp_pack:${order.orderId}:${start}` }
      ];
    });
    const nav = [];
    if (start > 0) nav.push({ text: "◀ Prev", callback_data: `admin_ready_pack:${start - PAGE}` });
    if (start + PAGE < list.length) nav.push({ text: "Next ▶", callback_data: `admin_ready_pack:${start + PAGE}` });
    if (nav.length) buttons.push(nav);
    if (packedCount) buttons.push([{ text: `🚚 Send all packed (${packedCount})`, callback_data: `rp_dispall_ask:${start}` }]);
    buttons.push([{ text: "🔄 Refresh", callback_data: `rp_view:0:${start}` }, { text: "⬅️ Orders", callback_data: "admin_orders_home" }]);

    const lines = shown.map(order => {
      const day = getShippingDay(order);
      const isPacked = order.fulfilmentStatus === "packed";
      return `${isPacked ? "✅" : "⬜"} #${order.orderId} · ${shippingName(order)}\nOrdered ${formatOrderedAt(order)}${order.paidAt ? ` · paid ${formatOrderedAt({ createdAt: order.paidAt }, true)}` : ""}${day ? ` · ships ${formatShippingDay(day).split(" ")[0]}` : ""}`;
    }).join("\n\n");
    const range = list.length > PAGE ? `Showing ${start + 1}–${start + shown.length} of ${list.length}. Use Next ▶ for the newer ones.\n\n` : "";
    return {
      text: `📦 READY TO PACK (${list.length}) · ${packedCount} packed\n\n${range}${lines}\n\nTap ✅ Packed when an order is packed, then 🚚 Sent (or Send all packed) when it goes out. Tap an order to see its details.`,
      reply_markup: { inline_keyboard: buttons }
    };
  }

  // Update the message the button was on; send a new one if that fails.
  async function editOrSend(chatId, messageId, text, replyMarkup) {
    if (messageId) {
      try {
        return await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
      } catch (err) {
        if (/message is not modified/i.test(String(err?.message || err?.response?.body?.description || ""))) return null;
      }
    }
    return safeSendMessage(chatId, text, { reply_markup: replyMarkup });
  }

  // Marks an order dispatched (no tracking yet) and tells the customer.
  async function dispatchOrder(order) {
    order.fulfilmentStatus = "shipped";
    order.shippedAt = new Date().toISOString();
    saveOrder(order);
    if (order.telegramId) {
      await safeSendMessage(
        order.telegramId,
        `📦 Your order has been dispatched\n\nOrder #${order.orderId}\n\nTracking will be added when it is available.\n\nTap below when it arrives.`,
        { reply_markup: { inline_keyboard: [[{ text: "✅ I've received it", callback_data: `received_${order.orderId}` }]] } }
      );
    }
  }

  async function showAdminOrder(chatId, order) {
    const items = (order.items || []).map(formatOrderItem).join("\n") || "No items";
    const units = (order.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    const notes = Array.isArray(order.adminNotes) && order.adminNotes.length
      ? order.adminNotes.map(note => `• ${note.text}`).join("\n")
      : "";
    const day = getShippingDay(order);
    const dayLabel = day ? formatShippingDay(day) : "";

    const packing = [
      `📦 #${order.orderId} · ${units} units`,
      `Ordered: ${formatOrderedAt(order)}`,
      dayLabel ? `Dispatch: ${dayLabel}` : "",
      getOrderStatusText(order),
      "",
      items
    ].filter(Boolean).join("\n");

    await safeSendMessage(chatId, packing);
    await sendLabelParts(chatId, order);

    const extras = [
      order.telegramUsername ? `Telegram: @${normaliseUsername(order.telegramUsername)}` : "",
      order.transactionId ? `Transaction: ${order.transactionId}` : "",
      order.paymentAddress ? `Pay to: ${order.paymentAddress}` : "",
      order.trackingNumber ? `Tracking: ${order.trackingNumber}` : "",
      notes ? `Notes:\n${notes}` : ""
    ].filter(Boolean).join("\n\n");

    if (extras) await safeSendMessage(chatId, extras);

    const buttons = [];
    buttons.push([{ text: "📋 Copy address", callback_data: `copyaddr_${order.orderId}` }]);
    buttons.push([{ text: "📋 Copy order", callback_data: `copyorder_${order.orderId}` }]);
    if (order.paymentStatus === "paid" && order.fulfilmentStatus !== "packed" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered") {
      buttons.push([{ text: "✅ Mark as packed", callback_data: `pack_${order.orderId}` }]);
    }
    if (order.fulfilmentStatus === "packed") {
      buttons.push([{ text: "↩️ Not packed after all", callback_data: `rp_unpack:${order.orderId}:0` }]);
    }
    if (order.fulfilmentStatus === "packed" || (order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped")) {
      buttons.push([{ text: "🚚 Mark dispatched", callback_data: `disp_${order.orderId}` }]);
    }
    buttons.push([{ text: "⬅️ Ready to pack", callback_data: "admin_ready_pack" }]);
    return safeSendMessage(chatId, "Actions", { reply_markup: { inline_keyboard: buttons } });
  }

  // Shows 20 orders per page; pageKey + ":" + offset is the callback for
  // the Prev / Next buttons, so every order can be reached.
  async function showOrderList(
    chatId,
    title,
    list,
    pageKey = null,
    offset = 0
  ) {
    const PAGE = 20;
    offset = Math.max(0, Math.min(Number(offset) || 0, Math.max(0, list.length - 1)));
    offset = offset - (offset % PAGE);
    if (!list.length) {
      return safeSendMessage(
        chatId,
        `${title}\n\nNothing here.`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text:
                    "⬅️ Admin Dashboard",
                  callback_data:
                    "admin_dashboard"
                }
              ]
            ]
          }
        }
      );
    }

    const clearKey = title.toLowerCase().includes("cancel")
      ? "cancelled"
      : title.toLowerCase().includes("dispatch") || title.toLowerCase().includes("to send")
        ? "dispatch"
        : title.toLowerCase().includes("paid")
          ? "paid"
          : "";
    const buttons =
      list
        .slice(offset, offset + PAGE)
        .map(order => [
          {
            text: `#${order.orderId} • ${formatOrderedAt(order, true)} • ${shippingName(order)} • ${money(order.totalPence)}`,
            callback_data: `admin_order_${order.orderId}`
          },
          ...(clearKey ? [{ text: "Clear", callback_data: `clr_${clearKey}_${order.orderId}` }] : [])
        ]);

    const nav = [];
    if (pageKey && offset > 0) nav.push({ text: "◀ Prev", callback_data: `${pageKey}:${offset - PAGE}` });
    if (pageKey && offset + PAGE < list.length) nav.push({ text: "Next ▶", callback_data: `${pageKey}:${offset + PAGE}` });
    if (nav.length) buttons.push(nav);
    if (clearKey) buttons.push([{ text: "🧹 Clear all", callback_data: `clrall_${clearKey}` }]);
    buttons.push([{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]);
    const range = list.length > PAGE
      ? `Showing ${offset + 1}–${Math.min(offset + PAGE, list.length)} of ${list.length}${pageKey ? ". Use Next ▶ for more." : "."}\n\n`
      : "";

    return safeSendMessage(
      chatId,
      `${title}\n\n${range}Tap an order to manage it.`,
      {
        reply_markup: {
          inline_keyboard:
            buttons
        }
      }
    );
  }

  async function sendSalesReport(
    chatId,
    days,
    title
  ) {
    const startTime =
      Date.now() -
      (
        days *
        24 *
        60 *
        60 *
        1000
      );

    const selected =
      [...orders.values()]
        .filter(
          order => {
            const created =
              new Date(
                order.createdAt ||
                0
              ).getTime();

            return (
              Number.isFinite(
                created
              ) &&
              created >= startTime
            );
          }
        );

    const paid =
      selected.filter(
        order =>
          order.paymentStatus ===
          "paid"
      );

    let revenuePence = 0;
    let shippingPence = 0;
    let discountsPence = 0;
    let unitsPaid = 0;

    const sales =
      new Map();

    for (const order of paid) {
      revenuePence +=
        Number(
          order.totalPence ||
          0
        );

      shippingPence +=
        Number(
          order.shippingPence ||
          0
        );

      discountsPence +=
        Number(order.discountPence || 0) +
        Number(order.promotionDiscountPence || 0) +
        Number(order.storewideDiscountPence || 0);

      for (
        const item
        of order.items || []
      ) {
        const qty =
          Number(
            item.quantity ||
            0
          );

        unitsPaid += qty;

        const key =
          Number(item.id);

        if (
          !sales.has(key)
        ) {
          sales.set(
            key,
            {
              name:
                item.name,
              units: 0,
              salesPence: 0
            }
          );
        }

        const stat =
          sales.get(key);

        stat.units += qty;

        stat.salesPence +=
          Number(
            item.lineTotalPence ||
            (
              Number(
                item.pricePence ||
                0
              ) *
              qty
            )
          );
      }
    }

    const average =
      paid.length
        ? Math.round(
            revenuePence /
            paid.length
          )
        : 0;

    const productLines =
      [...sales.values()]
        .sort(
          (
            a,
            b
          ) =>
            b.units -
            a.units
        )
        .map(
          product =>
`• ${product.name}
${product.units} sold • ${money(product.salesPence)}`
        )
        .join("\n\n");

    await sendLongMessage(
      chatId,

`📊 ${title}

Orders created:
${selected.length}

Paid orders:
${paid.length}

Revenue:
${money(revenuePence)}

Average paid order:
${money(average)}

Shipping collected:
${money(shippingPence)}

Discounts:
${money(discountsPence)}

Units sold:
${unitsPaid}

PRODUCT SALES

${productLines || "No paid sales in this period."}`
    );
  }

  async function sendPendingReviews(
    chatId
  ) {
    const pending =
      db.prepare(`
        SELECT *
        FROM reviews
        WHERE approved = 0
        ORDER BY id ASC
        LIMIT 20
      `).all();

    if (!pending.length) {
      return safeSendMessage(
        chatId,
        "⭐ Reviews\n\nNo reviews are waiting for approval.",
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text:
                    "⬅️ Admin Dashboard",
                  callback_data:
                    "admin_dashboard"
                }
              ]
            ]
          }
        }
      );
    }

    for (
      const review
      of pending
    ) {
      await safeSendMessage(
        chatId,

`⭐ REVIEW #${review.id}

Order:
#${review.order_id}

Customer:
${review.display_name}

Rating:
${review.rating}/5

Review:
${review.review_text}`,

        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text:
                    "✅ Approve",
                  callback_data:
                    `review_approve_${review.id}`
                },
                {
                  text:
                    "❌ Reject",
                  callback_data:
                    `review_reject_${review.id}`
                }
              ],
              [
                {
                  text:
                    "⬅️ Admin Dashboard",
                  callback_data:
                    "admin_dashboard"
                }
              ]
            ]
          }
        }
      );
    }
  }

  async function showStockCentre(
    chatId
  ) {
    const live =
      getLiveProducts();

    const low =
      live.filter(
        product => {
          const stock =
            Number(product.stock);

          return (
            Number.isFinite(stock) &&
            stock > 0 &&
            stock <=
              LOW_STOCK_THRESHOLD
          );
        }
      );

    const out =
      live.filter(
        product =>
          Number(product.stock) ===
          0
      );

    return safeSendMessage(
      chatId,

`📦 STOCK CENTRE

Products:
${live.length}

Low stock:
${low.length}

Out of stock:
${out.length}

Choose an option.`,

      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📦 Stock", callback_data: "admin_stock_section" },
              { text: "➕ Products", callback_data: "admin_products_section" }
            ],
            [
              { text: "📝 Bulk change", callback_data: "admin_bulk_change" }
            ],
            [
              { text: "💷 Prices", callback_data: "admin_prices_section" },
              { text: "🚫 Limits", callback_data: "admin_limits_section" }
            ],
            [
              { text: "⬅️ Admin Dashboard", callback_data: "admin_dashboard" }
            ]
          ]
        }
      }
    );
  }

  function sendStockSection(chatId) {
    return safeSendMessage(chatId, "📦 STOCK", {
      reply_markup: {
        inline_keyboard: [
            [
              {
                text:
                  "📋 All Stock",
                callback_data:
                  "admin_stock_all"
              },
              {
                text:
                  "📉 Low Stock",
                callback_data:
                  "admin_stock_low"
              }
            ],
            [
              {
                text:
                  "❌ Out of Stock",
                callback_data:
                  "admin_stock_out"
              },
              {
                text:
                  "✏️ Adjust Stock",
                callback_data:
                  "admin_stock_adjust"
              }
            ],
            [
              {
                text: "📥 Export CSV",
                callback_data: "admin_export_products"
              }
            ],
            [
              {
                text:
                  "📣 Send restock message",
                callback_data:
                  "admin_send_restock"
              },
              {
                text:
                  "🧹 Clear unpaid holds",
                callback_data:
                  "admin_clear_unpaid"
              }
            ],
            [
              {
                text:
                  "📋 Set Stock",
                callback_data:
                  "admin_stock_bulk"
              },
              {
                text:
                  "➕ Add Stock",
                callback_data:
                  "admin_stock_add"
              }
            ],
            [
              { text: "📄 Upload CSV", callback_data: "admin_stock_csv" }
            ],
            [
              { text: "⬅️ Stock Centre", callback_data: "admin_stock" }
            ]
          ]
        }
      }
    );
  }

  // Category buttons for the stock lists, with how many products each has.
  function stockCategoryMenu() {
    const counts = new Map();
    for (const product of products) {
      const category = String(product.category || "Other");
      counts.set(category, (counts.get(category) || 0) + 1);
    }
    const preferred = ["Oils", "Orals", "Peps", "Research Compounds", "Pharma"];
    const categories = [...counts.keys()].sort((a, b) => {
      const ia = preferred.indexOf(a), ib = preferred.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
    });
    const label = category => category === "Research Compounds" ? "Pouches / Research" : category;
    const buttons = [];
    for (let i = 0; i < categories.length; i += 2) {
      buttons.push(categories.slice(i, i + 2).map(category => ({ text: `${label(category)} (${counts.get(category)})`, callback_data: `admin_stock_cat:${category}` })));
    }
    buttons.push([{ text: `📋 Everything (${products.length})`, callback_data: "admin_stock_cat:*" }]);
    buttons.push([{ text: "⚠️ Low stock", callback_data: "admin_stock_low" }, { text: "⬅️ Stock Centre", callback_data: "admin_stock" }]);
    return { reply_markup: { inline_keyboard: buttons } };
  }

  // Search the stock by name, strength or category word ("peps", "oils",
  // "pouches", "tren", "bac", "10mg").
  function searchStock(query) {
    const q = String(query || "").trim().toLowerCase();
    const all = getLiveProducts();
    if (!q) return [];
    if (CATEGORY_WORDS.includes(q)) {
      const ids = new Set(productIdsForCategoryWord(q));
      // Category words for stock include supplies such as BAC water.
      if (["peps", "peptides", "peptide"].includes(q)) for (const p of all) if (p.category === "Peps") ids.add(Number(p.id));
      return all.filter(product => ids.has(Number(product.id)));
    }
    const words = q.split(/\s+/).filter(Boolean);
    return all.filter(product => {
      const haystack = `${product.name} ${product.subtitle || ""} ${product.category || ""} ${product.section || ""}`.toLowerCase();
      return words.every(word => haystack.includes(word));
    });
  }

  async function sendStockList(chatId, title, list, grouped = false) {
    const waiting = [...orders.values()].filter(order => order.paymentStatus === "awaiting_payment");
    const confirming = [...orders.values()].filter(order => order.paymentStatus === "payment_submitted");
    const heldByProduct = new Map();
    const confirmByProduct = new Map();
    const addQty = (map, order) => {
      for (const item of order.items || []) {
        const id = Number(item.id);
        map.set(id, (map.get(id) || 0) + Number(item.quantity || 0));
      }
    };
    waiting.forEach(order => addQty(heldByProduct, order));
    confirming.forEach(order => addQty(confirmByProduct, order));

    const lines = list.map(product => {
      const held = heldByProduct.get(Number(product.id)) || 0;
      const toConfirm = confirmByProduct.get(Number(product.id)) || 0;
      const notes = [
        held ? `${held} held, no payment yet` : "",
        toConfirm ? `${toConfirm} waiting on your confirm` : ""
      ].filter(Boolean).join(", ");
      const label = productVariantLabel(product);
      const strengthPart = label ? ` (${label})` : "";
      const price = product.pricePence ? `£${(product.pricePence / 100).toFixed(2)}` : "";
      const hidden = product.purchasable === false ? " · hidden" : "";
      return { product, text: `#${product.id} • ${product.name}${strengthPart}${price ? ` — ${price}` : ""}: ${product.stock}${hidden}${notes ? ` (${notes})` : ""}` };
    });

    let body;
    if (grouped) {
      const groups = new Map();
      for (const line of lines) {
        const key = `${line.product.category || "Other"} · ${line.product.section || line.product.category || "Other"}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(line);
      }
      body = [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, items]) => `▸ ${key.split(" · ")[1]}\n${items.sort((x, y) => String(x.product.name).localeCompare(String(y.product.name))).map(item => item.text).join("\n")}`)
        .join("\n\n");
    } else {
      body = lines.map(line => line.text).join("\n");
    }

    await sendLongMessage(chatId, `${title}\n\n${body || "Nothing here."}`);
  }

  /* =======================================================
     /START
     ======================================================= */

  
  bot.onText(/^\/exportproducts(?:@\w+)?$/i, async msg => {
    if (!isAdmin(msg.from?.id)) return safeSendMessage(msg.chat.id, "Admin only.");
    const list = getLiveProducts();
    const lines = ["name,stock,price,category,subcategory"];
    for (const x of list) {
      const name = String(x.name || "").replace(/"/g, "\"\"");
      const sub = [x.strength, x.size, x.subtitle].filter(Boolean).join(" · ").replace(/"/g, "\"\"");
      const price = ((x.pricePence || 0) / 100).toFixed(2);
      lines.push(`"${name}",${x.stock ?? ""},${price},"${x.category || ""}","${sub}"`);
    }
    const csv = lines.join("\n");
    await bot.sendDocument(msg.chat.id, Buffer.from(csv), {}, { filename: "products.csv", contentType: "text/csv" }).catch(() =>
      safeSendMessage(msg.chat.id, csv.slice(0, 4000))
    );
  });

  bot.onText(
    /^\/start(?:@\w+)?(?:\s.*)?$/i,

    async msg => {
      if (msg.chat.type !== "private") {
        const startText = getMetaValue("group_start") || "Tap the button to open the bot.";
        return safeSendMessage(
          msg.chat.id,
          startText,
          botLink ? { reply_markup: { inline_keyboard: [[{ text: "🛍 Open the bot", url: botLink }]] } } : undefined
        );
      }

      const buttons = [];

      if (webAppUrl) {
        buttons.push([
          {
            text:
              "🛍 OPEN SHOP — TAP HERE",
            web_app: {
              url:
                webAppUrl
            }
          }
        ]);
      }

      buttons.push([
        { text: "📦 My Orders", callback_data: "orders" },
        { text: "❓ Help & Support", callback_data: "help" }
      ]);

      buttons.push([
        {
          text:
            "💳 Store Credit",
          callback_data:
            "store_credit"
        },
        {
          text:
            "🎁 Refer a friend",
          callback_data:
            "refer_friend"
        }
      ]);
      buttons.push([
        {
          text:
            "🏷 Promotions",
          callback_data:
            "promotions"
        },
        {
          text:
            "⭐ Reviews",
          callback_data:
            "reviews"
        }
      ]);

      const groupLink = process.env.GROUP_LINK || getMetaValue("group_link");
      if (groupLink) {
        buttons.push([
          { text: "👥 Join the group", url: groupLink }
        ]);
      }

      if (
        isAdmin(
          msg.from?.id
        )
      ) {
        buttons.push([
          {
            text:
              "🛠 Admin Dashboard",
            callback_data:
              "admin_dashboard"
          }
        ]);
      }

      await safeSendMessage(
        msg.chat.id,

`${getSeasonalTheme() ? getSeasonalTheme().greeting + "\n\n" : ""}${getMetaValue("welcome_message") || `Welcome to Kage Supps.

Open the shop, check what is on promotion, and see when stock has been added. If you need us, tap Support.`}

🛍 Open Shop
📦 My Orders
❓ Help & Support
💳 Store Credit
🎁 Refer a friend
🏷 Promotions
⭐ Reviews${groupLink ? "\n👥 Join the group" : ""}${
  isAdmin(msg.from?.id)
    ? "\n🛠 Admin Dashboard"
    : ""
}`,

        {
          reply_markup: {
            inline_keyboard:
              buttons
          }
        }
      );

      if (!msg.from?.username && !isAdmin(msg.from?.id)) {
        await safeSendMessage(msg.chat.id, NEEDS_USERNAME_TEXT);
      }
    }
  );

  // The website is on hold, so the bot no longer links to it (/website removed).

  /* =======================================================
     /ADMIN
     ======================================================= */

  bot.onText(
    /^\/admin(?:@\w+)?$/i,

    async msg => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      return sendAdminDashboard(
        msg.chat.id
      );
    }
  );

  /* =======================================================
     /MYID
     ======================================================= */

  bot.onText(
    /^\/myid(?:@\w+)?$/i,

    async msg => {
      await safeSendMessage(
        msg.chat.id,
        `Your Telegram ID: ${msg.from.id}`
      );
    }
  );

  /* =======================================================
     /EARNINGS
     ======================================================= */

  bot.onText(
    /^\/earnings(?:@\w+)?$/i,

    async msg => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      return sendLongMessage(
        msg.chat.id,
        getAffiliateEarningsText()
      );
    }
  );

  bot.onText(
    /^\/toship(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) return;
      const packingChat = getPackingChatId();
      const target = packingChat || msg.chat.id;
      await sendShippingStages(target);
      if (String(target) !== String(msg.chat.id)) {
        await safeSendMessage(msg.chat.id, "✅ Shipping stages sent to the packing chat.");
      }
    }
  );

  
  bot.on("message", async msg => {
    const packingChat = getPackingChatId();
    if (!packingChat || String(msg.chat.id) !== String(packingChat)) return;
    const text = String(msg.text || "").trim();
    // "#1005 AB123456789GB" or "1005 AB123456789GB". The second part must look
    // like a tracking number, so chat such as "1005 is ready" is ignored.
    const match = text.match(/^#?(\d+)\s+([A-Z0-9][A-Z0-9-]{7,39})$/i);
    if (!match || !/\d/.test(match[2])) return;
    const orderId = Number(match[1]);
    const tracking = match[2].trim().toUpperCase();
    const order = orders.get(orderId);
    if (!order) return safeSendMessage(msg.chat.id, "Order not found.");
    if (order.paymentStatus !== "paid") return safeSendMessage(msg.chat.id, `#${orderId} is not paid yet, so no tracking was added.`);
    const dispatchDay = formatShippingDay(getShippingDay(order));
    order.dispatchDay = dispatchDay;
    await setOrderTracking(order, tracking);
    return safeSendMessage(msg.chat.id, `✅ #${orderId} dispatched\nTracking: ${tracking}\nDispatch day: ${dispatchDay}`);
  });

  bot.onText(
    /^\/setpacking(?:@\w+)?(?:\s+(\S+))?$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const arg = (match[1] || "").trim().toLowerCase();
      if (arg === "off") {
        setMetaValue("packing_chat_id", "");
        return safeSendMessage(msg.chat.id, "✅ Packing notes will go back to the admin chat.");
      }
      const id = arg || String(msg.chat.id);
      setMetaValue("packing_chat_id", id);
      return safeSendMessage(msg.chat.id, `✅ Packing notes will go to chat ${id}.\n\nSend /setpacking in the chat you want, or /setpacking off to clear.`);
    }
  );

  /* =======================================================
     /ADJUST — silent commission adjustment (admin only)
     Usage:
       /adjust CODE balance 1500     (set owed to £15.00)
       /adjust CODE paid 3500        (set paid out to £35.00)
       /adjust CODE earned 5000      (set lifetime earned to £50.00)
       /adjust CODE balance -500     (reduce owed by £5.00)
       /adjust CODE paid -35%        (reduce paid out by 35%)
     No message is sent to the affiliate.
     ======================================================= */

  bot.onText(
    /^\/adjust(?:@\w+)?\s+(\S+)\s+(balance|paid|earned)\s+(-?\d+(?:\.\d+)?%?)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const code = normaliseCode(match[1]);
      const field = match[2].toLowerCase();
      const raw = match[3];
      let record = referralEarnings.get(code);
      if (!record) {
        record = { code, owner: "", balancePence: 0, totalEarnedPence: 0, paidOutPence: 0, cashOnly: true };
      }

      const key = field === "balance" ? "balancePence" : field === "paid" ? "paidOutPence" : "totalEarnedPence";
      const current = Number(record[key] || 0);
      let next = current;

      if (raw.endsWith("%")) {
        const pct = Number(raw.slice(0, -1));
        if (!Number.isFinite(pct)) return safeSendMessage(msg.chat.id, "Invalid percentage.");
        next = Math.round(current * (1 + pct / 100));
      } else {
        const pounds = Number(raw);
        if (!Number.isFinite(pounds)) return safeSendMessage(msg.chat.id, "Invalid amount.");
        next = Math.round(pounds * 100);
        if (raw.startsWith("-") || raw.startsWith("+")) next = current + Math.round(pounds * 100);
      }

      if (next < 0) next = 0;
      const diff = next - current;
      record[key] = next;
      // Keep lifetime earned in line when balance changes
      if (field === "balance") {
        record.totalEarnedPence = Math.max(0, Number(record.totalEarnedPence || 0) + diff);
      }
      saveReferralEarnings(code, record);
      const earnedNote = field === "balance" ? `\nLifetime earned is now ${money(record.totalEarnedPence)}.` : "";
      return safeSendMessage(msg.chat.id, `✅ ${code} ${field} set to ${money(next)} (was ${money(current)}).${earnedNote}\nNo one was notified.`);
    }
  );

  // /stock — stock by category menu; /stock WORD — search (e.g. /stock peps).
  bot.onText(/^\/stock(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
    if (!isAdmin(msg.from?.id)) return;
    const query = String(match?.[1] || "").trim();
    if (!query) return safeSendMessage(msg.chat.id, "📋 STOCK\n\nPick a category, or send /stock and a word, e.g. /stock peps, /stock tren, /stock bac.", stockCategoryMenu());
    reconcilePaidStock();
    const found = searchStock(query);
    if (!found.length) return safeSendMessage(msg.chat.id, `No products match "${query}".`, stockCategoryMenu());
    return sendStockList(msg.chat.id, `🔍 STOCK: "${query}" (${found.length})`, found, found.length > 8);
  });

  // /checkcode SC1234ABCD — admin lookup of a store credit code's history.
  bot.onText(/^\/checkcode(?:@\w+)?(?:\s+(\S+))?$/i, async (msg, match) => {
    if (!isAdmin(msg.from?.id)) return;
    const code = normaliseCode(match?.[1] || "");
    if (!code) return safeSendMessage(msg.chat.id, "Send /checkcode followed by the code, e.g. /checkcode SCW11A8N");
    const record = lookupReferralRecord(code);
    if (!record) return safeSendMessage(msg.chat.id, `${code}: not found.`);
    const ownerId = String(record.owner || "").replace(/^@/, "");
    const handle = db.prepare("SELECT username FROM user_handles WHERE telegram_id = ? AND username NOT LIKE 'id:%'").get(ownerId)?.username;
    const status = record.mergedInto ? `merged into ${record.mergedInto}${record.mergedAt ? " on " + record.mergedAt.slice(0, 16).replace("T", " ") : ""}`
      : record.removedAt ? `${record.removedHow || "removed"} (${money(record.removedPence || 0)}) on ${record.removedAt.slice(0, 16).replace("T", " ")}`
      : record.used ? "used / on an order"
      : "active";
    const onOrders = [...orders.values()]
      .filter(order => normaliseCode(order.storeCreditCode) === code)
      .sort((x, y) => new Date(x.createdAt || 0) - new Date(y.createdAt || 0))
      .map(order => `#${order.orderId} ${String(order.createdAt || "").slice(0, 16).replace("T", " ")} · ${order.paymentStatus} · used ${money(order.storeCreditPence)}${order.storeCreditUnusedReturnedPence ? ` · ${money(order.storeCreditUnusedReturnedPence)} back to balance` : ""}${order.storeCreditRestored ? " · credit given back" : ""}`);
    const others = [...referralEarnings.entries()]
      .filter(([other, c]) => other !== code && c?.oneTime && String(c.owner || "").replace(/^@/, "") === ownerId)
      .map(([other, c]) => `${other}: ${money(c.balancePence)}${c.used ? " (used/removed)" : " (active)"}`);
    const lines = [
      `🔎 ${code}`,
      ``,
      `Owner: ${handle ? "@" + handle : "?"} (${ownerId || "?"})`,
      `Value now: ${money(record.balancePence)}`,
      `Status: ${status}`,
      `Created: ${record.createdAt ? record.createdAt.slice(0, 16).replace("T", " ") : "before tracking started"}`,
      record.mergedFrom?.length ? `Made by merging: ${record.mergedFrom.join(", ")}` : "",
      ``,
      `Orders that used it:`,
      onOrders.length ? onOrders.join("\n") : "none",
      ``,
      `Their other codes:`,
      others.length ? others.join("\n") : "none",
      ``,
      `Their balance: ${money(getCustomerCredit(ownerId))}`
    ].filter(line => line !== "");
    return safeSendMessage(msg.chat.id, lines.join("\n").replace(/\n(Orders that used it:|Their other codes:|Their balance:)/g, "\n\n$1"));
  });

  bot.onText(
    /^\/myearnings(?:@\w+)?$/i,
    async msg => {
      const handle = normaliseUsername(msg.from?.username || "");
      const affiliate = affiliateCodes.find(item => normaliseUsername(item.owner) === handle);
      if (!affiliate) return safeSendMessage(msg.chat.id, "No affiliate code is linked to this Telegram account.");
      const record = referralEarnings.get(affiliate.code) || { balancePence: 0, totalEarnedPence: 0, paidOutPence: 0 };
      const isY8 = affiliate.code === "Y8";
      const buttons = [[{ text: "💳 Convert to store credit", callback_data: `earn_credit_${affiliate.code}` }]];
      if (isY8) buttons.push([{ text: "🏦 Request withdrawal", callback_data: `earn_withdraw_${affiliate.code}` }]);
      return safeSendMessage(
        msg.chat.id,
        `💰 ${affiliate.code}\n\nCurrently owed: ${money(record.balancePence)}\nLifetime earned: ${money(record.totalEarnedPence)}\nPaid out: ${money(record.paidOutPence)}`,
        { reply_markup: { inline_keyboard: buttons } }
      );
    }
  );

  bot.onText(
    /^\/zero(?:@\w+)?\s+(\S+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const code = normaliseCode(match[1]);
      const record = referralEarnings.get(code) || { code, owner: "", balancePence: 0, totalEarnedPence: 0, paidOutPence: 0, cashOnly: true };
      record.balancePence = 0;
      record.totalEarnedPence = 0;
      record.paidOutPence = 0;
      saveReferralEarnings(code, record);
      return safeSendMessage(msg.chat.id, `✅ ${code} set to £0 on balance, paid, and earned.\nNo one was notified.`);
    }
  );

  /* =======================================================
     /PAID
     ======================================================= */






  bot.onText(
    /^\/promos(?:@\w+)?$/i,
    async msg => {
      const promos = promotionsApi.loadPromotions().filter(promo => promo.active);
      if (!promos.length) {
        return safeSendMessage(msg.chat.id, "🏷 No promotions are running right now.");
      }
      const lines = promos.map(promo => `${promo.name}`);
      return safeSendMessage(msg.chat.id, `🏷 RUNNING PROMOTIONS\n\n${lines.join("\n")}\n\nOpen the shop to use them.`);
    }
  );


  bot.onText(
    /^\/setreviewsgroup(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }
      if (msg.chat.type === "private") {
        return safeSendMessage(msg.chat.id, "Send /setreviewsgroup in the Reviews topic of the group.");
      }
      setMetaValue("reviews_group_id", String(msg.chat.id));
      if (msg.message_thread_id) setMetaValue("reviews_thread_id", String(msg.message_thread_id));
      return safeSendMessage(msg.chat.id, "✅ Approved reviews will be posted here.");
    }
  );

  bot.onText(
    /^\/setgrouplink(?:@\w+)?\s+(https?:\/\/\S+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }
      setMetaValue("group_link", match[1]);
      return safeSendMessage(msg.chat.id, "✅ Group link saved. It will show on /start.");
    }
  );

  bot.onText(
    /^\/rename(?:@\w+)?\s+(\d+)\s+(.+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const product = productsById.get(Number(match[1]));
      if (!product) return safeSendMessage(msg.chat.id, "Product not found.");
      product.name = match[2].trim();
      saveProductsFile();
      return safeSendMessage(msg.chat.id, `✅ #${product.id} is now ${product.name}`);
    }
  );

  bot.onText(
    /^\/hide(?:@\w+)?\s+(\d+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const product = productsById.get(Number(match[1]));
      if (!product) return safeSendMessage(msg.chat.id, "Product not found.");
      product.purchasable = false;
      setInventoryStmt.run(product.id, 0);
      product.stock = 0;
      saveProductsFile();
      return safeSendMessage(msg.chat.id, `✅ #${product.id} ${product.name} hidden.`);
    }
  );

  bot.onText(
    /^\/subtitle(?:@\w+)?\s+(\d+)\s+(.+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }
      const productId = Number(match[1]);
      const product = productsById.get(productId);
      if (!product) {
        return safeSendMessage(msg.chat.id, `Product #${productId} not found.`);
      }
      product.subtitle = match[2].trim() === "-" ? "" : match[2].trim();
      writeFileSync(
        PRODUCTS_FILE,
        JSON.stringify(products.map(({ priceOverridden, cataloguePricePence, ...item }) => item), null, 2)
      );
      return safeSendMessage(
        msg.chat.id,
        `✅ Description saved\n\n#${productId} ${product.name}\n${product.subtitle || "No description"}`
      );
    }
  );

  let botLink = "";
  bot.getMe().then(me => { botLink = `https://t.me/${me.username}`; }).catch(() => {});

  bot.on("message", async msg => {
    const members = msg.new_chat_members || [];
    if (!members.length) return;
    const groupId = getMetaValue("welcome_group_id");
    if (groupId && String(msg.chat.id) !== String(groupId)) return;
    const welcome = getMetaValue("group_welcome") || "Welcome to Kage Supps. Please read and follow the rules. Tap the button to open the bot.";
    for (const member of members) {
      if (member.is_bot) continue;
      const name = member.username ? `@${member.username}` : member.first_name || "there";
      await safeSendMessage(
        msg.chat.id,
        `👋 ${name}\n\n${welcome}`,
        botLink ? { reply_markup: { inline_keyboard: [[{ text: "🛍 Open the bot", url: botLink }]] } } : undefined
      );
    }
  });

  bot.onText(
    /^\/setgroupstart(?:@\w+)?(?:\s+([\s\S]+))?$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const message = (match?.[1] || "").trim();
      if (!message) return safeSendMessage(msg.chat.id, "Send /setgroupstart then the message.");
      setMetaValue("group_start", message.slice(0, 1000));
      return safeSendMessage(msg.chat.id, "✅ Group /start message saved.");
    }
  );

  bot.onText(
    /^\/setgroupwelcome(?:@\w+)?(?:\s+([\s\S]+))?$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const message = (match?.[1] || "").trim();
      if (!message) return safeSendMessage(msg.chat.id, "Send /setgroupwelcome then the message.");
      setMetaValue("group_welcome", message.slice(0, 1000));
      if (msg.chat.type !== "private") setMetaValue("welcome_group_id", String(msg.chat.id));
      return safeSendMessage(msg.chat.id, "✅ Group welcome saved. It posts here when someone joins.");
    }
  );

  bot.onText(
    /^\/setwelcomegroup(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) return;
      if (msg.chat.type === "private") {
        return safeSendMessage(msg.chat.id, "Send /setwelcomegroup in the group.");
      }
      setMetaValue("welcome_group_id", String(msg.chat.id));
      return safeSendMessage(msg.chat.id, "✅ This group will get the join welcome.");
    }
  );

  bot.onText(
    /^\/setordersgroup(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) return;
      if (msg.chat.type === "private") return safeSendMessage(msg.chat.id, "Send /setordersgroup in the orders chat.");
      setMetaValue("orders_group_id", String(msg.chat.id));
      return safeSendMessage(msg.chat.id, "✅ Orders will be posted in this chat.");
    }
  );

  bot.onText(
    /^\/setstockgroup(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }
      if (msg.chat.type === "private") {
        return safeSendMessage(msg.chat.id, "Send /setstockgroup in the group you want stock updates posted to.");
      }
      setMetaValue("stock_group_id", String(msg.chat.id));
      return safeSendMessage(msg.chat.id, "✅ This group will get a message whenever stock is added.");
    }
  );

  bot.onText(
    /^\/orders(?:@\w+)?$/i,

    async msg => {
      const viewer = {
        telegramId: msg.from?.id,
        telegramUsername: msg.from?.username
      };
      const mine = [...orders.values()]
        .filter(order => isAdmin(msg.from?.id) ? true : orderBelongsToViewer(order, viewer) && order.paymentStatus !== "cancelled")
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, isAdmin(msg.from?.id) ? 15 : 20);

      if (!mine.length) {
        return safeSendMessage(msg.chat.id, "No orders on this account yet.");
      }

      const lines = mine.map(order =>
        `#${order.orderId} • ${money(order.totalPence)} • ${getOrderStatusText(order)}`
      );

      return safeSendMessage(
        msg.chat.id,
        `📦 YOUR ORDERS\n\n${lines.join("\n")}\n\nOpen one with /order 1075`
      );
    }
  );

  bot.onText(
    /^\/cancel(?:@\w+)?(?:\s+#?(\d+))?$/i,

    async (msg, match) => {
      const viewer = {
        telegramId: msg.from?.id,
        telegramUsername: msg.from?.username
      };

      let order = match[1] ? orders.get(Number(match[1])) : null;

      if (!order) {
        order = [...orders.values()]
          .filter(item => orderBelongsToViewer(item, viewer))
          .filter(item => item.paymentStatus === "awaiting_payment")
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0];
      }

      if (!order || (!isAdmin(msg.from?.id) && !orderBelongsToViewer(order, viewer))) {
        return safeSendMessage(
          msg.chat.id,
          "No unpaid order to cancel. Send /cancel 1075 if you know the number."
        );
      }

      if (order.paymentStatus !== "awaiting_payment") {
        return safeSendMessage(
          msg.chat.id,
          `Order #${order.orderId} can no longer be cancelled. If you have paid, send /order ${order.orderId} and your transaction hash.`
        );
      }

      restoreReservedStock(order);
      restoreStoreCreditForOrder(order);
      restorePersonalTenForOrder(order);
      order.paymentStatus = "cancelled";
      order.fulfilmentStatus = "cancelled";
      order.cancelledAt = new Date().toISOString();
      order.cancellationReason = "Cancelled by customer.";
      saveOrder(order);

      await notifyAdmins(
        `❌ Customer cancelled order #${order.orderId}\n\n${order.customerName}\nStock has been released.`
      );

      return safeSendMessage(
        msg.chat.id,
        `❌ Order #${order.orderId} cancelled. The stock is free again.`
      );
    }
  );

  bot.onText(
    /^\/(?:order|oder)(?:@\w+)?(?:\s+#?(\d+))?(?:\s+(paid|0x[a-fA-F0-9]{64}))?$/i,

    async (msg, match) => {
      const orderId = Number(match[1]);

      if (!orderId) {
        if (isAdmin(msg.from?.id)) {
          return safeSendMessage(
            msg.chat.id,
            `🔎 FIND ORDER\n\nSend the order number.\n\nExample:\n/order 1049`
          );
        }

        const viewer = {
          telegramId: msg.from?.id,
          telegramUsername: msg.from?.username
        };
        const mine = [...orders.values()]
          .filter(order => orderBelongsToViewer(order, viewer))
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        const open = mine.find(order => order.paymentStatus === "awaiting_payment" || order.paymentStatus === "payment_submitted");

        if (!open) {
          return safeSendMessage(
            msg.chat.id,
            mine.length
              ? `No open order. Your latest is #${mine[0].orderId} — ${getOrderStatusText(mine[0])}.\n\nOpen the shop again to place a new one.`
              : "No orders on this account yet. Open the shop to start one."
          );
        }

        const left = open.reservationExpiresAt
          ? Math.max(0, Math.ceil((new Date(open.reservationExpiresAt).getTime() - Date.now()) / 60000))
          : null;

        return safeSendMessage(
          msg.chat.id,
          `📦 Open order #${open.orderId}\n\nTotal: ${money(open.totalPence)}\nStatus: ${getOrderStatusText(open)}${left !== null ? `\nTime left: ${left} minutes` : ""}\n\nOpen the shop again. Your basket is saved there. If this one expired, start a new order.`
        );
      }

      const order = orders.get(orderId);

      if (!order) {
        return safeSendMessage(
          msg.chat.id,
          `❌ Order #${orderId} not found.`
        );
      }

      const extra = match[2];

      if (extra && extra.toLowerCase() === "paid") {
        if (!isAdmin(msg.from?.id)) {
          return safeSendMessage(msg.chat.id, "This command is admin-only.");
        }
        const result = await markOrderPaid(order);
        if (!result.ok) {
          return safeSendMessage(msg.chat.id, `❌ Could not mark order paid.\n\n${result.error}`);
        }
        return safeSendMessage(
          msg.chat.id,
          result.alreadyPaid
            ? `ℹ️ Order #${order.orderId} was already paid.`
            : `✅ Order #${order.orderId} marked paid. Stock has been taken.`
        );
      }

      const hash = extra;

      if (hash) {
        const viewer = {
          telegramId: msg.from?.id,
          telegramUsername: msg.from?.username
        };
        if (!isAdmin(msg.from?.id) && !orderBelongsToViewer(order, viewer)) {
          return safeSendMessage(msg.chat.id, "That order was not found on this account.");
        }
        const submitted = await submitTransactionHash(order, hash);
        if (!submitted.ok) {
          return safeSendMessage(msg.chat.id, `❌ ${submitted.error}`);
        }
        return safeSendMessage(
          msg.chat.id,
          submitted.afterExpiry
            ? `✅ Hash received for order #${order.orderId} after the timer. It has been sent for checking.`
            : `✅ Hash received for order #${order.orderId}. It has been sent for checking.`
        );
      }

      if (isAdmin(msg.from?.id)) {
        return showAdminOrder(msg.chat.id, order);
      }

      const viewer = {
        telegramId: msg.from?.id,
        telegramUsername: msg.from?.username
      };

      if (!orderBelongsToViewer(order, viewer)) {
        return safeSendMessage(
          msg.chat.id,
          "That order was not found on this account."
        );
      }

      const items = (order.items || [])
        .map(formatOrderItem)
        .join("\n");

      return safeSendMessage(
        msg.chat.id,
        `📦 Order #${order.orderId}\n\n${items}\n\nTotal: ${money(order.totalPence)}\nStatus: ${getOrderStatusText(order)}${order.trackingNumber ? `\nTracking: ${order.trackingNumber}${trackingLink(order.trackingNumber) ? `\n${trackingLink(order.trackingNumber)}` : ""}` : ""}`
      );
    }
  );

  bot.onText(
    /^\/paid(?:@\w+)?(?:\s+#?(\d+))?$/i,

    async (
      msg,
      match
    ) => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      const orderId =
        Number(match[1]);

      if (!orderId) {
        return safeSendMessage(
          msg.chat.id,
          `✅ MARK PAID\n\nSend the order number.\n\nExample:\n/paid 1049`
        );
      }

      const order =
        orders.get(orderId);

      if (!order) {
        return safeSendMessage(
          msg.chat.id,
          `❌ Order #${orderId} not found.`
        );
      }

      const result =
        await markOrderPaid(
          order
        );

      if (!result.ok) {
        return safeSendMessage(
          msg.chat.id,

`❌ Could not mark order paid.

${result.error}`
        );
      }

      if (
        result.alreadyPaid
      ) {
        return safeSendMessage(
          msg.chat.id,

`ℹ️ Order #${orderId} was already paid.

Stock has NOT been deducted again.`
        );
      }

      return safeSendMessage(
        msg.chat.id,

`✅ Order #${orderId} marked paid.

Reserved stock is now committed to the order.`
      );
    }
  );

  /* =======================================================
     /SETSTOCK
     Usage: /setstock PRODUCT_ID NEW_STOCK
     Example: /setstock 123 0
     ======================================================= */


  bot.onText(
    /^\/setcost(?:@\w+)?\s+(\d+)\s+([\d.]+)$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }
      const productId = Number(match[1]);
      const product = productsById.get(productId);
      if (!product) return safeSendMessage(msg.chat.id, `Product #${productId} not found.`);
      const costPence = Math.round(Number(match[2]) * 100);
      if (!Number.isFinite(costPence) || costPence < 0) {
        return safeSendMessage(msg.chat.id, "Send a cost like 12 or 12.50");
      }
      db.prepare(`
        INSERT INTO product_costs (product_id, cost_pence)
        VALUES (?, ?)
        ON CONFLICT(product_id) DO UPDATE SET cost_pence = excluded.cost_pence
      `).run(productId, costPence);
      return safeSendMessage(msg.chat.id, `✅ Cost saved\n\n${product.name}\n${money(costPence)} each`);
    }
  );

  bot.onText(
    /^\/setstock(?:@\w+)?\s+(\d+)\s+(\d+)$/i,

    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      const productId = Number(match[1]);
      const newStock = Number(match[2]);
      const product = productsById.get(productId);

      if (!product) {
        return safeSendMessage(
          msg.chat.id,
          `❌ Product #${productId} not found.`
        );
      }

      if (!Number.isInteger(newStock) || newStock < 0) {
        return safeSendMessage(
          msg.chat.id,
          "Stock must be a whole number of 0 or more."
        );
      }

      const oldStock = getLiveStock(productId);

      setInventoryStmt.run(
        productId,
        newStock
      );

      await recordStockChange(product, oldStock, newStock);

      return safeSendMessage(
        msg.chat.id,
        `✅ STOCK UPDATED\n\n${product.name}\n\nOld stock: ${oldStock}\nNew stock: ${newStock}`
      );
    }
  );

  /* =======================================================
     /TRACKING
     ======================================================= */

  bot.onText(
    /^\/send10(?:@\w+)?(?:\s+@?(\S+))?$/i,
    async (msg, match) => {
      if (!isAdmin(msg.from?.id)) return;
      const name = String(match[1] || "").replace(/^@/, "").toLowerCase();
      if (!name) return safeSendMessage(msg.chat.id, "Send /send10 username");
      let target = [...liveBaskets.values()].find(basket => String(basket.username || "").replace(/^@/, "").toLowerCase() === name);
      if (!target) {
        target = [...orders.values()].reverse().find(order => String(order.telegramUsername || "").replace(/^@/, "").toLowerCase() === name);
      }
      const telegramId = target?.telegramId;
      if (!telegramId) return safeSendMessage(msg.chat.id, `Could not find @${name}. They need an open basket or a past order.`);
      setMetaValue("personal10:" + telegramId, JSON.stringify({ percent: 10, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }));
      await safeSendMessage(telegramId, "🎁 You have 10% off your next order. It lasts 24 hours and comes off at checkout.");
      return safeSendMessage(msg.chat.id, `✅ 10% sent to @${name}. It shows on /baskets while they have a basket open.`);
    }
  );

  bot.onText(
    /^\/baskets(?:@\w+)?$/i,
    async msg => {
      if (!isAdmin(msg.from?.id)) return;
      if (!liveBaskets.size) return safeSendMessage(msg.chat.id, "No open baskets right now.");
      const lines = [...liveBaskets.values()].map(basket => {
        const items = basket.items.map(item => `${item.quantity} × ${item.name || "#" + item.id}`).join(", ");
        const pending = getPersonalTen(basket.telegramId) ? "\n10% waiting" : "";
        return `${basket.username ? "@" + String(basket.username).replace(/^@/, "") : basket.name || "Someone"}${pending}\n${items}`;
      });
      return safeSendMessage(msg.chat.id, `🛒 OPEN BASKETS\n\n${lines.join("\n\n")}`);
    }
  );

  bot.onText(
    /^\/tracking(?:@\w+)?(?:\s+#?(\d+)(?:\s+(.+))?)?$/i,

    async (
      msg,
      match
    ) => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      const orderId =
        Number(match[1]);

      if (!orderId) {
        return safeSendMessage(
          msg.chat.id,
          `🚚 ADD TRACKING\n\nSend the order number and tracking.\n\nExample:\n/tracking 1049 AB123456789GB`
        );
      }

      const trackingNumber =
        String(
          match[2] || ""
        ).trim();

      if (!trackingNumber) {
        return safeSendMessage(
          msg.chat.id,
          `🚚 ADD TRACKING\n\nOrder #${orderId}\n\nSend the tracking on the same line.\n\nExample:\n/tracking ${orderId} AB123456789GB`
        );
      }

      const order =
        orders.get(orderId);

      if (!order) {
        return safeSendMessage(
          msg.chat.id,
          `❌ Order #${orderId} not found.`
        );
      }

      if (
        order.paymentStatus !==
        "paid"
      ) {
        return safeSendMessage(
          msg.chat.id,
          `❌ Order #${orderId} has not been marked paid.`
        );
      }

      const saved = await setOrderTracking(order, trackingNumber);

      await safeSendMessage(
        msg.chat.id,

`✅ Tracking saved

Order:
#${orderId}

Tracking:
${saved}

The customer has been sent it and can see it in My Orders.`
      );
    }
  );

  /* =======================================================
     /REVIEWS
     ======================================================= */

  bot.onText(
    /^\/lowstock(?:@\w+)?$/i,

    async msg => {
      if (!isAdmin(msg.from?.id)) {
        return safeSendMessage(msg.chat.id, "This command is admin-only.");
      }

      const list = getLiveProducts().filter(product => {
        const stock = Number(product.stock);
        return Number.isFinite(stock) && stock > 0 && stock <= LOW_STOCK_THRESHOLD;
      });

      return sendStockList(msg.chat.id, "📉 LOW STOCK", list);
    }
  );

  bot.onText(
    /^\/reviews(?:@\w+)?$/i,

    async msg => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      return sendPendingReviews(
        msg.chat.id
      );
    }
  );

  /* =======================================================
     /SUMMARY
     ======================================================= */

  bot.onText(
    /^\/summary(?:@\w+)?$/i,

    async msg => {
      if (
        !isAdmin(
          msg.from?.id
        )
      ) {
        return safeSendMessage(
          msg.chat.id,
          "This command is admin-only."
        );
      }

      const sevenDaysAgo =
        Date.now() -
        (
          7 *
          24 *
          60 *
          60 *
          1000
        );

      const sinceIso =
        new Date(
          sevenDaysAgo
        ).toISOString();

      const recentOrders =
        [...orders.values()]
          .filter(
            order => {
              const created =
                new Date(
                  order.createdAt ||
                  0
                ).getTime();

              return (
                Number.isFinite(
                  created
                ) &&
                created >=
                  sevenDaysAgo
              );
            }
          );

      const paidOrders =
        recentOrders.filter(
          order =>
            order.paymentStatus ===
            "paid"
        );

      let revenuePence = 0;
      let shippingPence = 0;
      let discountsPence = 0;
      let storeCreditPence = 0;
      let unitsOrdered = 0;
      let unitsPaid = 0;
      let costPence = 0;

      const productStats =
        new Map();

      function statFor(
        id,
        name
      ) {
        const key =
          Number(id);

        if (
          !productStats.has(key)
        ) {
          productStats.set(
            key,
            {
              name:
                name ||
                `Product ${key}`,
              ordered: 0,
              paid: 0,
              revenuePence: 0,
              basketAdds: 0,
              basketRemoves: 0
            }
          );
        }

        return productStats.get(
          key
        );
      }

      for (
        const order
        of recentOrders
      ) {
        discountsPence +=
          Number(order.discountPence || 0) +
          Number(order.promotionDiscountPence || 0) +
          Number(order.storewideDiscountPence || 0);

        storeCreditPence +=
          Number(
            order.storeCreditPence ||
            0
          );

        for (
          const item
          of order.items || []
        ) {
          const qty =
            Number(
              item.quantity ||
              0
            );

          statFor(
            item.id,
            item.name
          ).ordered += qty;

          unitsOrdered += qty;
        }

        if (
          order.paymentStatus ===
          "paid"
        ) {
          revenuePence +=
            Number(
              order.totalPence ||
              0
            );

          shippingPence +=
            Number(
              order.shippingPence ||
              0
            );

          for (
            const item
            of order.items || []
          ) {
            const qty =
              Number(
                item.quantity ||
                0
              );

            const stat =
              statFor(
                item.id,
                item.name
              );

            stat.paid += qty;

            stat.revenuePence +=
              Number(
                item.lineTotalPence ||
                (
                  Number(
                    item.pricePence ||
                    0
                  ) *
                  qty
                )
              );

            unitsPaid += qty;
            const cost = db.prepare("SELECT cost_pence FROM product_costs WHERE product_id = ?").get(Number(item.id));
            costPence += Number(cost?.cost_pence || 0) * qty;
          }
        }
      }

      const cartRows =
        db.prepare(`
          SELECT
            productId,
            action,
            COUNT(*) AS count
          FROM cart_events
          WHERE createdAt >= ?
          GROUP BY productId, action
        `).all(sinceIso);

      let basketAdds = 0;
      let basketRemoves = 0;

      for (
        const row
        of cartRows
      ) {
        const product =
          productsById.get(
            Number(row.productId)
          );

        const stat =
          statFor(
            row.productId,
            product?.name
          );

        const count =
          Number(
            row.count ||
            0
          );

        if (
          row.action ===
          "add"
        ) {
          stat.basketAdds +=
            count;

          basketAdds +=
            count;
        } else if (
          row.action ===
          "remove"
        ) {
          stat.basketRemoves +=
            count;

          basketRemoves +=
            count;
        }
      }

      const pendingReviews =
        Number(
          db.prepare(`
            SELECT COUNT(*) AS count
            FROM reviews
            WHERE approved = 0
          `).get()?.count ||
          0
        );

      const approvedReviews =
        Number(
          db.prepare(`
            SELECT COUNT(*) AS count
            FROM reviews
            WHERE approved = 1
          `).get()?.count ||
          0
        );

      const productLines =
        [...productStats.values()]
          .filter(
            p =>
              p.ordered ||
              p.paid ||
              p.basketAdds ||
              p.basketRemoves
          )
          .sort(
            (
              a,
              b
            ) =>
              b.paid -
                a.paid ||
              b.ordered -
                a.ordered
          )
          .map(
            p =>
`• ${p.name}
Ordered: ${p.ordered}
Paid: ${p.paid}
Sales: ${money(p.revenuePence)}
Basket +: ${p.basketAdds}
Basket -: ${p.basketRemoves}`
          )
          .join("\n\n");

      return sendLongMessage(
        msg.chat.id,

`📊 7 DAY SUMMARY

Orders created:
${recentOrders.length}

Paid orders:
${paidOrders.length}

Paid revenue:
${money(revenuePence)}

Product cost:
${money(costPence)}

Profit:
${money(revenuePence - shippingPence - costPence)}

Shipping collected:
${money(shippingPence)}

Discounts:
${money(discountsPence)}

Store credit used:
${money(storeCreditPence)}

Units ordered:
${unitsOrdered}

Units paid:
${unitsPaid}

Basket adds:
${basketAdds}

Basket removals:
${basketRemoves}

Reviews waiting:
${pendingReviews}

Reviews approved:
${approvedReviews}

PRODUCTS

${productLines || "No activity in the last 7 days."}`
      );
    }
  );

  /* =======================================================
     CALLBACKS
     ======================================================= */

  bot.on(
    "callback_query",

    async q => {
      const chatId =
        q.message?.chat?.id;

      if (!chatId) {
        return;
      }

      const data =
        String(
          q.data ||
          ""
        );

      if (data.startsWith("earn_credit_") || data.startsWith("earn_withdraw_")) {
        const code = normaliseCode(data.replace(/earn_(credit|withdraw)_/, ""));
        const affiliate = affiliateCodes.find(item => item.code === code);
        const handle = normaliseUsername(q.from?.username || "");
        if (!affiliate || (normaliseUsername(affiliate.owner) !== handle && normaliseUsername(referralEarnings.get(code)?.owner) !== handle)) {
          return safeSendMessage(chatId, "This affiliate code is linked to a different Telegram account. Ask admin to update the owner username.");
        }
        const record = referralEarnings.get(code);
        const balance = Number(record?.balancePence || 0);
        if (!record || balance <= 0) return safeSendMessage(chatId, "Nothing to convert right now.");
        if (data.startsWith("earn_credit_")) {
          addCustomerCredit(q.from?.id, balance);
          record.balancePence = 0;
          record.paidOutPence = Number(record.paidOutPence || 0) + balance;
          saveReferralEarnings(code, record);
          const prev = Number(getMetaValue("converted:" + code) || 0);
          setMetaValue("converted:" + code, String(prev + 1));
          await notifyAdmins(`💳 AFFILIATE CONVERTED TO STORE CREDIT\n\n${code} (@${affiliate.owner})\nAmount: ${money(balance)}\nMoved to their store credit. Earnings balance is now £0.`);
          return safeSendMessage(chatId, `✅ ${money(balance)} moved to your store credit.`);
        }
        await notifyAdmins(`🏦 WITHDRAWAL REQUEST\n\n${code} (${affiliate.owner})\nAmount: ${money(balance)}`);
        return safeSendMessage(chatId, `✅ Withdrawal request sent for ${money(balance)}. We'll be in touch.`);
      }

      if (data.startsWith("copyaddr_")) {
        if (!isAdmin(q.from?.id)) return;
        const order = orders.get(Number(data.replace("copyaddr_", "")));
        if (!order) return;
        return safeSendMessage(chatId, shippingLabel(order));
      }

      if (data.startsWith("copyorder_")) {
        if (!isAdmin(q.from?.id)) return;
        const order = orders.get(Number(data.replace("copyorder_", "")));
        if (!order) return;
        const items = (order.items || []).map(formatOrderItem).join("\n") || "No items";
        const text = `#${order.orderId}\n${shippingName(order)}\n\n${items}\n\n${money(order.totalPence)}`;
        return safeSendMessage(chatId, text);
      }

      if (data.startsWith("pack_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("pack_", ""));
        const order = orders.get(orderId);
        if (!order || order.paymentStatus !== "paid") return safeSendMessage(chatId, "Paid order not found.");
        if (order.fulfilmentStatus === "packed" || order.fulfilmentStatus === "shipped") {
          return safeSendMessage(chatId, `#${orderId} is already ${order.fulfilmentStatus}.`);
        }
        order.fulfilmentStatus = "packed";
        order.packedAt = new Date().toISOString();
        saveOrder(order);
        bot.answerCallbackQuery(q.id, { text: `#${orderId} packed` }).catch(() => {});
        return safeSendMessage(chatId, `✅ #${orderId} packed.`, { reply_markup: { inline_keyboard: [[{ text: "🚚 Sent", callback_data: `disp_${orderId}` }, { text: "⬅️ Ready to pack", callback_data: "admin_ready_pack" }]] } });
      }

      if (data.startsWith("disp_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("disp_", ""));
        const order = orders.get(orderId);
        if (!order || order.paymentStatus !== "paid") {
          return safeSendMessage(chatId, "Paid order not found.");
        }
        if (order.fulfilmentStatus === "shipped") return safeSendMessage(chatId, `#${orderId} was already sent.`);
        try { await bot.answerCallbackQuery(q.id, { text: "Marked dispatched" }); } catch {}
        await dispatchOrder(order);
        return safeSendMessage(chatId, `🚚 Order #${orderId} marked dispatched.`, { reply_markup: { inline_keyboard: [[{ text: "⬅️ Ready to pack", callback_data: "admin_ready_pack" }]] } });
      }

      /* REVIEW APPROVE */

      if (
        data.startsWith(
          "review_approve_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          try {
            await bot.answerCallbackQuery(
              q.id,
              {
                text:
                  "Admin only."
              }
            );
          } catch {}

          return;
        }

        const reviewId =
          Number(
            data.replace(
              "review_approve_",
              ""
            )
          );

        const review =
          db.prepare(
            "SELECT * FROM reviews WHERE id = ?"
          ).get(reviewId);

        if (!review) {
          try {
            await bot.answerCallbackQuery(
              q.id,
              {
                text:
                  "Review not found."
              }
            );
          } catch {}

          return;
        }

        db.prepare(
          "UPDATE reviews SET approved = 1 WHERE id = ?"
        ).run(reviewId);

        const reviewsGroup = getMetaValue("reviews_group_id") || getMetaValue("stock_group_id");
        if (reviewsGroup) {
          const thread = getMetaValue("reviews_thread_id");
          await safeSendMessage(
            reviewsGroup,
            `⭐ NEW REVIEW\n\n${review.display_name}\n${"⭐".repeat(Number(review.rating) || 0)}\n\n${review.review_text}`,
            thread ? { message_thread_id: Number(thread) } : undefined
          );
        }

        try {
          await bot.answerCallbackQuery(
            q.id,
            {
              text:
                "Review approved ✅"
            }
          );
        } catch {}

        try {
          await bot.editMessageText(
`✅ REVIEW APPROVED

Review:
#${review.id}

Order:
#${review.order_id}

Customer:
${review.display_name}

Rating:
${review.rating}/5

${review.review_text}`,
            {
              chat_id:
                chatId,
              message_id:
                q.message.message_id
            }
          );
        } catch {}

        return;
      }

      /* REVIEW REJECT */

      if (
        data.startsWith(
          "review_reject_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          try {
            await bot.answerCallbackQuery(
              q.id,
              {
                text:
                  "Admin only."
              }
            );
          } catch {}

          return;
        }

        const reviewId =
          Number(
            data.replace(
              "review_reject_",
              ""
            )
          );

        const review =
          db.prepare(
            "SELECT * FROM reviews WHERE id = ?"
          ).get(reviewId);

        if (!review) {
          try {
            await bot.answerCallbackQuery(
              q.id,
              {
                text:
                  "Review not found."
              }
            );
          } catch {}

          return;
        }

        db.prepare(
          "DELETE FROM reviews WHERE id = ?"
        ).run(reviewId);

        try {
          await bot.answerCallbackQuery(
            q.id,
            {
              text:
                "Review rejected ❌"
            }
          );
        } catch {}

        try {
          await bot.editMessageText(
`❌ REVIEW REJECTED

Review:
#${review.id}

Order:
#${review.order_id}

Customer:
${review.display_name}

The review has been removed.`,
            {
              chat_id:
                chatId,
              message_id:
                q.message.message_id
            }
          );
        } catch {}

        return;
      }

      try {
        await bot.answerCallbackQuery(
          q.id
        );
      } catch {}

      if (data === "main_menu") {
        return safeSendMessage(chatId, getMetaValue("welcome_message") || "Welcome to Kage Supps.", getMainMenuKeyboard(q.from?.id));
      }

      /* ADMIN DASHBOARD */

      if (
        data ===
        "admin_dashboard"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return safeSendMessage(
            chatId,
            "Admin only."
          );
        }

        return sendAdminDashboard(
          chatId
        );
      }

      if (data === "admin_toggle_shop") {
        if (!canSwitchShop(q.from?.id)) {
          return safeSendMessage(chatId, "Only the shop owner can turn the bot on or off.");
        }
        const closed = getMetaValue("shop_open") === "0";
        setMetaValue("shop_open", closed ? "1" : "0");
        await safeSendMessage(chatId, closed ? "🟢 Shop is open." : "🔴 Shop is closed. Customers can't place orders until you turn it back on.");
        return sendAdminDashboard(chatId);
      }

      /* RECENT ORDERS */

      if (data === "admin_recent_orders" || data.startsWith("admin_recent_orders:")) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return showOrderList(
          chatId,
          "📦 RECENT ORDERS",
          getRecentOrders(200),
          "admin_recent_orders",
          data.split(":")[1]
        );
      }

      if (data.startsWith("admin_all_orders_")) {
        if (!isAdmin(q.from?.id)) return;
        const page = Number(data.replace("admin_all_orders_", "")) || 0;
        const all = [...orders.values()].sort((a, b) =>
          new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
        );
        const pageSize = 15;
        const slice = all.slice(page * pageSize, page * pageSize + pageSize);
        const buttons = slice.map(order => [{
          text: `#${order.orderId} • ${order.customerName} • ${money(order.totalPence)} • ${getOrderStatusText(order)}`,
          callback_data: `admin_order_${order.orderId}`
        }]);
        const nav = [];
        if (page > 0) nav.push({ text: "⬅️ Newer", callback_data: `admin_all_orders_${page - 1}` });
        if ((page + 1) * pageSize < all.length) nav.push({ text: "Older ➡️", callback_data: `admin_all_orders_${page + 1}` });
        if (nav.length) buttons.push(nav);
        buttons.push([{ text: "⬅️ Admin Dashboard", callback_data: "admin_dashboard" }]);
        return safeSendMessage(
          chatId,
          `🗂 ALL ORDERS\n\n${all.length} orders. Page ${page + 1}.`,
          { reply_markup: { inline_keyboard: buttons } }
        );
      }

      /* PAYMENTS */

      if (data === "admin_payments" || data.startsWith("admin_payments:")) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const list = [...orders.values()]
          .filter(order =>
            order.paymentStatus === "payment_submitted" ||
            order.paymentStatus === "awaiting_payment"
          )
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

        return showOrderList(
          chatId,
          `⏳ AWAITING PAYMENT (${list.length})`,
          list,
          "admin_payments",
          data.split(":")[1]
        );
      }

      /* DISPATCH */

      
      if (data === "redeem_credit") {
        const balance = getCustomerCredit(q.from?.id);
        if (balance <= 0) return safeSendMessage(chatId, "No store credit to redeem.", getMainMenuKeyboard(q.from?.id));
        const issued = issueStoreCreditCode(String(q.from.id), balance);
        return sendStoreCreditCode(chatId, issued);
      }

      if (data === "store_credit") {
        const balance = getCustomerCredit(q.from?.id);
        let lastCode = getMetaValue("creditcode:" + q.from?.id) || "";
        const lastRecord = lastCode ? referralEarnings.get(lastCode) : null;
        if (lastCode && (!lastRecord || lastRecord.used || !(Number(lastRecord.balancePence) > 0))) lastCode = "";
        if (!lastCode) {
          const mine = [...referralEarnings.entries()].find(([code, c]) => String(c.owner||"").replace(/^@/,"") === String(q.from?.id) && c.oneTime && !c.used && c.balancePence > 0);
          if (mine) { lastCode = mine[0]; setMetaValue("creditcode:" + q.from.id, lastCode); }
        }
        const codeLine = lastCode ? `\n\nYour unused code (${money(referralEarnings.get(lastCode)?.balancePence)}): <code>${lastCode}</code>\nTap it to copy.` : "";
        return safeSendMessage(
          chatId,
          `💳 STORE CREDIT\n\nYou have ${money(balance)}.${codeLine}\n\nTap Redeem to turn your balance into a one-time code.`,
          { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Redeem code", callback_data: "redeem_credit" }], [{ text: "⬅️ Menu", callback_data: "menu" }]] } }
        );
      }

      if (data === "refer_friend") {
        return safeSendMessage(
          chatId,
          `🎁 REFER A FRIEND\n\nShare your Telegram handle with someone who has never ordered.\n\nThey enter your handle in the shop on their first order.\n\nWhen that order is paid, you get £10 store credit.\n\nThey can only do this once, on their first order.\n\nOnly customers who start using the bot from now on are eligible.`,
          getMainMenuKeyboard(q.from?.id)
        );
      }

      if (data === "admin_sections") {
        pendingSections.set(chatId, true);
        return safeSendMessage(chatId, "🗂 SET SECTIONS\n\nOne per line. Format:\nID Section name\n\nExamples:\n203 Tubs\n424 Strips\n303 Cardiovascular\n420 Antibiotics\n\n/admin to stop.");
      }
      if (data === "admin_stock_section") return sendStockSection(chatId);
      if (data === "admin_products_section") {
        if (!isAdmin(q.from?.id)) return;
        return safeSendMessage(chatId, "➕ PRODUCTS", {
          reply_markup: { inline_keyboard: [
            [{ text: "➕ Add Products", callback_data: "admin_add_products" }],
            [{ text: "📝 Set descriptions", callback_data: "admin_bulk_subtitle" }],
            [{ text: "📋 Product IDs", callback_data: "admin_product_ids" }],
            [{ text: "⬅️ Stock Centre", callback_data: "admin_stock" }]
          ]}
        });
      }
      if (data === "admin_prices_section") {
        if (!isAdmin(q.from?.id)) return;
        return safeSendMessage(chatId, "💷 PRICES", {
          reply_markup: { inline_keyboard: [
            [{ text: "💷 Set Price", callback_data: "admin_price_bulk" }],
            [{ text: "⬅️ Stock Centre", callback_data: "admin_stock" }]
          ]}
        });
      }
      if (data === "admin_limits_section") {
        if (!isAdmin(q.from?.id)) return;
        return safeSendMessage(chatId, "🚫 LIMITS", {
          reply_markup: { inline_keyboard: [
            [{ text: "🚫 Set order limits", callback_data: "admin_order_limit" }],
            [{ text: "⬅️ Stock Centre", callback_data: "admin_stock" }]
          ]}
        });
      }

      if (data === "admin_bulk_change") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkChange.set(chatId, true);
        return safeSendMessage(chatId, "📝 BULK CHANGE\n\nOne product per line.\n\nChange one:\n302 +15 £3 | Rosuvastatin 10mg | 10 tabs per strip\n\nAdd stock only:\n308 +15\n\nNew product:\nPioglitazone 15mg | Pharma | 3 | 10 | 10 tabs per strip\n\n+ adds stock. - takes stock off. £ sets the price. remove hides it. Anything you leave off stays as it is. /admin to cancel.");
      }

      if (data === "admin_bulk_subtitle") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkSubtitle.set(chatId, true);
        return safeSendMessage(chatId, "📝 SET DESCRIPTIONS\n\nOne per line. This is the grey line under the name, not the stock.\n\n408 10 tabs per strip\n411 4 tabs per strip\n\n/admin to cancel.");
      }

      if (data === "admin_order_limit") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingOrderLimit.set(chatId, true);
        return safeSendMessage(chatId, "🚫 ORDER LIMIT\n\nOne per line. A category sets every product in it.\n\nPharma 2\n301 5\n\n0 removes the limit. /admin to cancel.");
      }
      
      if (data === "admin_credit_view") {
        if (!isAdmin(q.from?.id)) return;
        try {
          // One block per customer: balance, every unused code with its value,
          // and the total. Customers with more than one thing to spend get a
          // Merge button.
          const people = new Map();
          const personFor = id => {
            if (!people.has(id)) people.set(id, { id, balance: 0, codes: [] });
            return people.get(id);
          };
          for (const row of db.prepare("SELECT telegram_id, balance_pence FROM customer_credit WHERE balance_pence > 0").all()) {
            personFor(String(row.telegram_id)).balance = Number(row.balance_pence || 0);
          }
          for (const [code, c] of referralEarnings.entries()) {
            if (!c?.oneTime || c.used || !(Number(c.balancePence) > 0)) continue;
            personFor(String(c.owner || "").replace(/^@/, "")).codes.push({ code, pence: Number(c.balancePence) });
          }
          const nameFor = id => {
            const fromOrder = [...orders.values()].find(o => String(o.telegramId) === id && o.telegramUsername);
            const fromHandle = db.prepare("SELECT username FROM user_handles WHERE telegram_id = ? AND username NOT LIKE 'id:%'").get(id);
            return fromOrder?.telegramUsername || (fromHandle?.username ? "@" + fromHandle.username : "") || (/^\d+$/.test(id) ? id : "@" + id);
          };
          const list = [...people.values()]
            .map(person => ({ ...person, name: nameFor(person.id), total: person.balance + person.codes.reduce((sum, c) => sum + c.pence, 0) }))
            .sort((x, y) => y.total - x.total);

          const lines = list.map(person => {
            const parts = [`${person.name}: ${money(person.total)}`];
            if (person.balance > 0) parts.push(`  Balance: ${money(person.balance)}`);
            for (const c of person.codes) parts.push(`  ${c.code}: ${money(c.pence)}`);
            return parts.join("\n");
          });

          const buttons = [];
          for (const person of list) {
            const pieces = person.codes.length + (person.balance > 0 ? 1 : 0);
            if (pieces >= 2 && /^\d+$/.test(person.id)) {
              buttons.push([{ text: `🔗 Merge ${person.name} into one code (${money(person.total)})`, callback_data: `admin_credit_merge:${person.id}` }]);
            }
          }
          for (const person of list) {
            for (const c of person.codes) {
              buttons.push([{ text: `🗑 Remove ${c.code} (${money(c.pence)}, ${person.name})`, callback_data: "admin_credit_remove:" + c.code }]);
            }
          }
          buttons.push([{ text: "⬅️ Store Credit", callback_data: "admin_credit_home" }]);

          let text = "💳 STORE CREDIT\n\n" + (lines.length ? lines.join("\n\n") : "No one has store credit right now.");
          if (text.length > 3900) text = text.slice(0, 3900) + "\n\n…list cut short";
          return safeSendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
        } catch (e) { return safeSendMessage(chatId, "Could not load store credit: " + e.message); }
      }

      if (data.startsWith("admin_credit_merge:")) {
        if (!isAdmin(q.from?.id)) return;
        const ownerId = data.slice("admin_credit_merge:".length).replace(/\D/g, "");
        const balance = getCustomerCredit(ownerId);
        const existing = unusedCreditCodesFor(ownerId);
        if (!ownerId || existing.length + (balance > 0 ? 1 : 0) < 2) {
          return safeSendMessage(chatId, "Nothing to merge for that customer any more.", {
            reply_markup: { inline_keyboard: [[{ text: "👁 View all", callback_data: "admin_credit_view" }]] }
          });
        }
        const issued = issueStoreCreditCode(ownerId, balance);
        await safeSendMessage(ownerId, "💳 We've combined your store credit into one code. Your old codes no longer work; use the new one below.");
        await sendStoreCreditCode(ownerId, issued);
        return safeSendMessage(
          chatId,
          `🔗 Merged into ${issued.code}: ${money(issued.totalPence)}.\n\nIncluded: ${[...issued.merged.map(item => `${item.code} (${money(item.pence)})`), ...(balance > 0 ? [`balance ${money(balance)}`] : [])].join(", ")}.\n\nThe customer has been sent the new code.`,
          { reply_markup: { inline_keyboard: [[{ text: "👁 View all", callback_data: "admin_credit_view" }], [{ text: "⬅️ Store Credit", callback_data: "admin_credit_home" }]] } }
        );
      }

      // Remove asks first: return the value to the customer's balance, or
      // delete it outright (for a duplicate or a code made by mistake).
      if (data.startsWith("admin_credit_remove:")) {
        if (!isAdmin(q.from?.id)) return;
        const code = normaliseCode(data.slice("admin_credit_remove:".length));
        const record = referralEarnings.get(code);
        if (!record || !record.oneTime || record.used) {
          return safeSendMessage(chatId, `${code} is already used or removed.`, {
            reply_markup: { inline_keyboard: [[{ text: "👁 View all", callback_data: "admin_credit_view" }]] }
          });
        }
        const amount = Number(record.balancePence || 0);
        return safeSendMessage(chatId, `🗑 Remove ${code} (${money(amount)})?\n\nReturn: the code stops working and ${money(amount)} goes back on the customer's balance.\nDelete: the code stops working and the ${money(amount)} is gone (use this for a duplicate).`, {
          reply_markup: { inline_keyboard: [
            [{ text: `↩️ Remove and return ${money(amount)}`, callback_data: `admin_credit_refund:${code}` }],
            [{ text: `🗑 Delete, don't return it`, callback_data: `admin_credit_void:${code}` }],
            [{ text: "Cancel", callback_data: "admin_credit_view" }]
          ] }
        });
      }

      if (data.startsWith("admin_credit_refund:") || data.startsWith("admin_credit_void:")) {
        if (!isAdmin(q.from?.id)) return;
        const refund = data.startsWith("admin_credit_refund:");
        const code = normaliseCode(data.slice(data.indexOf(":") + 1));
        const record = referralEarnings.get(code);
        if (!record || !record.oneTime || record.used) {
          return safeSendMessage(chatId, `${code} is already used or removed.`, {
            reply_markup: { inline_keyboard: [[{ text: "👁 View all", callback_data: "admin_credit_view" }]] }
          });
        }
        const ownerId = String(record.owner || "").replace(/^@/, "");
        const amount = Number(record.balancePence || 0);
        const isTelegramId = /^\d+$/.test(ownerId);
        const returned = refund && amount > 0 && isTelegramId;
        if (returned) addCustomerCredit(ownerId, amount);
        record.used = true;
        record.removedAt = new Date().toISOString();
        record.removedBy = String(q.from?.id || "");
        record.removedHow = returned ? "returned to balance" : "deleted";
        record.removedPence = amount;
        record.balancePence = 0;
        saveReferralEarnings(code, record);
        if (isTelegramId && getMetaValue("creditcode:" + ownerId) === code) setMetaValue("creditcode:" + ownerId, "");
        return safeSendMessage(
          chatId,
          returned ? `↩️ ${code} removed. ${money(amount)} is back on the customer's balance.` : `🗑 ${code} deleted. ${money(amount)} removed.`,
          { reply_markup: { inline_keyboard: [[{ text: "👁 View all", callback_data: "admin_credit_view" }], [{ text: "⬅️ Store Credit", callback_data: "admin_credit_home" }]] } }
        );
      }

      if (data === "admin_credit_home") {
        if (!isAdmin(q.from?.id)) return;
        return safeSendMessage(chatId, "💳 STORE CREDIT", {
          reply_markup: {
            inline_keyboard: [
              [{ text: "👁 View all", callback_data: "admin_credit_view" }],
              [{ text: "➕ Add credit", callback_data: "admin_add_credit" }],
              [{ text: "➖ Remove credit", callback_data: "admin_remove_credit" }],
              [{ text: "⬅️ Admin Dashboard", callback_data: "admin_dashboard" }]
            ]
          }
        });
      }

      if (data === "admin_add_credit" || data === "admin_remove_credit") {
        if (!isAdmin(q.from?.id)) return safeSendMessage(chatId, "Not authorised. Your Telegram ID is not in the admin list.");
        clearAdminInputs(chatId);
        pendingAddCredit.set(chatId, { stage: "who", mode: data === "admin_remove_credit" ? "remove" : "add" });
        return safeSendMessage(chatId, `${data === "admin_remove_credit" ? "💳 REMOVE STORE CREDIT" : "💳 ADD STORE CREDIT"}\n\nSend the Telegram ID, or @username.\n\n/admin to cancel.`);
      }

      if (data === "admin_broadcast") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBroadcast.set(chatId, true);
        return safeSendMessage(chatId, "📣 SEND MESSAGE\n\nSend the message to go to everyone who has ordered.\n\n/admin to cancel.");
      }

      if (data === "admin_group_start") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingGroupStart.set(chatId, true);
        return safeSendMessage(chatId, `👋 GROUP /start\n\nShown when someone sends /start in the group.\n\nCurrent:\n${getMetaValue("group_start") || "Tap the button to open the bot."}\n\nSend the new message. /admin to cancel.`);
      }

      if (data === "admin_group_welcome") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingGroupWelcome.set(chatId, true);
        return safeSendMessage(chatId, `👋 GROUP WELCOME\n\nPosted when someone joins the group.\n\nCurrent:\n${getMetaValue("group_welcome") || "Welcome to Kage Supps. Please read and follow the rules. Tap the button to open the bot."}\n\nSend the new message. /admin to cancel.`);
      }

      if (data === "admin_welcome") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingWelcome.set(chatId, true);
        return safeSendMessage(chatId, `👋 WELCOME MESSAGE\n\nCurrent:\n${getMetaValue("welcome_message") || "Welcome to Kage Supps."}\n\nSend the new message. /admin to cancel.`);
      }

      if (data === "admin_customers") {
        if (!isAdmin(q.from?.id)) return;
        return safeSendMessage(chatId, "👥 CUSTOMERS", {
          reply_markup: {
            inline_keyboard: [
              [{ text: "💳 Store Credit", callback_data: "admin_credit_home" }],
              [{ text: "📣 Send Message", callback_data: "admin_broadcast" }],
              [{ text: "⭐ Reviews", callback_data: "admin_reviews" }],
              [{ text: "💰 Affiliate Earnings", callback_data: "admin_earnings" }],
              [{ text: "👋 Welcome message", callback_data: "admin_welcome" }],
              [{ text: "👋 Group welcome", callback_data: "admin_group_welcome" }],
              [{ text: "👋 Group /start", callback_data: "admin_group_start" }],
              [{ text: "⬅️ Admin Dashboard", callback_data: "admin_dashboard" }]
            ]
          }
        });
      }

      if (data === "admin_orders_home") {
        if (!isAdmin(q.from?.id)) return;
        const ready = [...orders.values()].filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "packed" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered" && !order.trackingNumber && !(order.cleared || []).includes("dispatch")).length;
        const needsApproval = [...orders.values()].filter(order => order.paymentStatus === "payment_submitted").length;
        const waiting = [...orders.values()].filter(order => order.paymentStatus === "awaiting_payment").length;
        return safeSendMessage(chatId, `📦 ORDERS\n\nReady to pack: ${ready}\nNeeds approval: ${needsApproval}\nWaiting payment: ${waiting}`, {
          reply_markup: {
            inline_keyboard: [
              [{ text: `📦 Ready to pack (${ready})`, callback_data: "admin_ready_pack" }],
              [{ text: "📅 By shipping day", callback_data: "admin_shipping_stages" }],
              [{ text: `✅ Needs approval (${needsApproval})`, callback_data: "admin_needs_approval" }],
              [{ text: `⏳ Waiting (${waiting})`, callback_data: "admin_payments" }],
              [
                { text: "🚚 Sent", callback_data: "admin_shipped_orders" },
                { text: "🔎 Find", callback_data: "admin_find_order" }
              ],
              [
                { text: "👥 Affiliates", callback_data: "admin_affiliates" },
                { text: "⬅️ Dashboard", callback_data: "admin_dashboard" }
              ]
            ]
          }
        });
      }

      // READY TO PACK — one message that updates in place. Each order has a
      // quick action next to it (✅ Packed, then 🚚 Sent), and packed orders
      // can all be dispatched together.
      if (data === "admin_ready_pack" || data.startsWith("admin_ready_pack:")) {
        if (!isAdmin(q.from?.id)) return;
        bot.answerCallbackQuery(q.id).catch(() => {});
        const view = renderReadyToPack(data.split(":")[1]);
        return safeSendMessage(chatId, view.text, { reply_markup: view.reply_markup });
      }

      if (data.startsWith("rp_")) {
        if (!isAdmin(q.from?.id)) return;
        const [action, idRaw, startRaw] = data.split(":");
        const messageId = q.message?.message_id;
        let toast = "";

        if (action === "rp_pack") {
          const order = orders.get(Number(idRaw));
          if (order && order.paymentStatus === "paid" && !["packed", "shipped", "delivered"].includes(order.fulfilmentStatus)) {
            order.fulfilmentStatus = "packed";
            order.packedAt = new Date().toISOString();
            saveOrder(order);
            toast = `#${order.orderId} packed`;
          }
        }

        if (action === "rp_unpack") {
          const order = orders.get(Number(idRaw));
          if (order && order.fulfilmentStatus === "packed") {
            order.fulfilmentStatus = "not_shipped";
            delete order.packedAt;
            saveOrder(order);
            toast = `#${order.orderId} back to not packed`;
          }
        }

        if (action === "rp_disp") {
          const order = orders.get(Number(idRaw));
          if (order && order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped") {
            await dispatchOrder(order);
            toast = `#${order.orderId} sent`;
          }
        }

        if (action === "rp_dispall_ask") {
          const packed = readyToPackList().filter(order => order.fulfilmentStatus === "packed");
          bot.answerCallbackQuery(q.id).catch(() => {});
          if (!packed.length) {
            const view = renderReadyToPack(idRaw);
            return editOrSend(chatId, messageId, `No packed orders to send yet.\n\n${view.text}`, view.reply_markup);
          }
          return editOrSend(
            chatId,
            messageId,
            `🚚 Send ${packed.length} packed order${packed.length === 1 ? "" : "s"}?\n\n${packed.map(order => `#${order.orderId} · ${shippingName(order)}`).join("\n")}\n\nEach customer gets a "your order has been dispatched" message.`,
            { inline_keyboard: [
              [{ text: `✅ Yes, send ${packed.length}`, callback_data: `rp_dispall:0:${idRaw || 0}` }],
              [{ text: "Cancel", callback_data: `rp_view:0:${idRaw || 0}` }]
            ] }
          );
        }

        if (action === "rp_dispall") {
          const packed = readyToPackList().filter(order => order.fulfilmentStatus === "packed");
          for (const order of packed) await dispatchOrder(order);
          toast = `${packed.length} order${packed.length === 1 ? "" : "s"} sent`;
        }

        bot.answerCallbackQuery(q.id, toast ? { text: toast } : {}).catch(() => {});
        const view = renderReadyToPack(startRaw);
        return editOrSend(chatId, messageId, view.text, view.reply_markup);
      }

      if (data === "admin_affiliates" || data.startsWith("aff_")) {
        if (!isAdmin(q.from?.id)) return;
        const range = data.startsWith("aff_") ? data.replace("aff_", "") : "all";
        const now = new Date();
        let start = 0;
        if (range === "month") start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
        if (range === "last") start = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
        const end = range === "last" ? new Date(now.getFullYear(), now.getMonth(), 1).getTime() : Infinity;

        const firstPaid = new Map();
        for (const order of orders.values()) {
          if (order.paymentStatus !== "paid") continue;
          const key = String(order.telegramId || order.customerName || order.orderId);
          const paid = new Date(order.paidAt || order.createdAt || 0).getTime();
          if (!firstPaid.has(key) || paid < firstPaid.get(key).paid) {
            firstPaid.set(key, { order, paid });
          }
        }

        const counts = new Map();
        for (const { order, paid } of firstPaid.values()) {
          const code = String(order.discountCode || "").toUpperCase();
          if (!code || !affiliateCodes.find(a => a.code === code)) continue;
          if (paid < start || paid >= end) continue;
          counts.set(code, (counts.get(code) || 0) + 1);
        }

        const lines = affiliateCodes.map(a => {
          const earn = referralEarnings.get(a.code) || {};
          const owed = money(earn.balancePence || 0);
          const earned = money(earn.totalEarnedPence || 0);
          const converted = getMetaValue("converted:" + a.code) || "0";
          return `${a.code}${a.owner ? ` (${a.owner})` : ""}\n  New customers: ${counts.get(a.code) || 0}\n  Owed: ${owed} · Lifetime: ${earned}\n  Converted to credit: ${converted}`;
        }).join("\n\n");
        const rangeLabel = range === "month" ? "this month" : range === "last" ? "last month" : "all time";
        return safeSendMessage(chatId, `👥 AFFILIATES\n\nNew customers (${rangeLabel}):\n\n${lines}`, {
          reply_markup: { inline_keyboard: [
            [
              { text: "This month", callback_data: "aff_month" },
              { text: "Last month", callback_data: "aff_last" },
              { text: "All time", callback_data: "aff_all" }
            ],
            [{ text: "⬅️ Dashboard", callback_data: "admin_dashboard" }]
          ]}
        });
      }

      if (data === "admin_cancelled_orders" || data.startsWith("admin_cancelled_orders:")) {
        if (!isAdmin(q.from?.id)) return;
        const list = [...orders.values()]
          .filter(order => order.paymentStatus === "cancelled" && !(order.cleared || []).includes("cancelled"))
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        return showOrderList(chatId, `❌ CANCELLED (${list.length})`, list, "admin_cancelled_orders", data.split(":")[1]);
      }

      if (data.startsWith("clrall_")) {
        if (!isAdmin(q.from?.id)) return;
        const key = data.replace("clrall_", "");
        const match = key === "cancelled"
          ? order => order.paymentStatus === "cancelled"
          : key === "dispatch"
            ? order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped"
            : order => order.paymentStatus === "paid";
        let count = 0;
        for (const order of orders.values()) {
          if (!match(order) || (order.cleared || []).includes(key)) continue;
          order.cleared = [...(order.cleared || []), key];
          saveOrder(order);
          count += 1;
        }
        return safeSendMessage(chatId, `✅ Cleared ${count} from ${key}.`);
      }

      if (data.startsWith("clr_")) {
        if (!isAdmin(q.from?.id)) return;
        const [, key, idRaw] = data.split("_");
        const order = orders.get(Number(idRaw));
        if (!order) return safeSendMessage(chatId, "Order not found.");
        order.cleared = [...new Set([...(order.cleared || []), key])];
        saveOrder(order);
        return safeSendMessage(chatId, `✅ #${order.orderId} cleared from ${key}.`);
      }

      if (data === "admin_paid_orders" || data.startsWith("admin_paid_orders:")) {
        if (!isAdmin(q.from?.id)) return;
        const list = [...orders.values()]
          .filter(order => order.paymentStatus === "paid" && !(order.cleared || []).includes("paid"))
          .sort((a, b) => new Date(b.paidAt || b.createdAt || 0) - new Date(a.paidAt || a.createdAt || 0));
        return showOrderList(chatId, `✅ PAID (${list.length})`, list, "admin_paid_orders", data.split(":")[1]);
      }

      if (data === "admin_shipped_orders" || data.startsWith("admin_shipped_orders:")) {
        if (!isAdmin(q.from?.id)) return;
        const list = [...orders.values()]
          .filter(order => order.fulfilmentStatus === "shipped" || order.trackingNumber)
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        return showOrderList(chatId, `🚚 SHIPPED (${list.length})`, list, "admin_shipped_orders", data.split(":")[1]);
      }

      if (data === "admin_shipping_stages") {
        if (!isAdmin(q.from?.id)) return;
        await bot.answerCallbackQuery(q.id).catch(() => {});
        return sendShippingStages(chatId);
      }

      if (
        data ===
        "admin_dispatch"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const list = [...orders.values()]
          .filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered" && !order.trackingNumber && !(order.cleared || []).includes("dispatch") && !(order.cleared || []).includes("paid"))
          .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

        if (!list.length) return safeSendMessage(chatId, "📤 TO SEND\n\nNothing to pack.", {
          reply_markup: { inline_keyboard: [[{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]] }
        });
        await safeSendMessage(chatId, `📤 TO SEND (${list.length})\n\nOldest first. Tap the name, then the address, to copy for the label.`, {
          reply_markup: { inline_keyboard: [[{ text: "✅ Mark all dispatched", callback_data: "admin_dispatch_all" }]] }
        });
        for (const order of list.slice(0, 12)) {
          const items = (order.items || []).map(formatOrderItem).join("\n") || "No items";
          const when = new Date(order.paidAt || order.createdAt || 0);
          const stamp = Number.isFinite(when.getTime())
            ? when.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
            : "";
          await safeSendMessage(chatId, `#${order.orderId}${stamp ? ` · ${stamp}` : ""} · ${money(order.totalPence)}`);
          await sendLabelParts(chatId, order);
          await safeSendMessage(chatId, items, {
            reply_markup: { inline_keyboard: [[
              { text: "✅ Dispatched", callback_data: `disp_${order.orderId}` },
              { text: "Clear", callback_data: `clr_dispatch_${order.orderId}` }
            ]] }
          });
        }
        if (list.length > 12) {
          await safeSendMessage(chatId, `+ ${list.length - 12} more. Open Find order for the rest.`);
        }
        return;
      }

      if (data === "admin_needs_approval") {
        if (!isAdmin(q.from?.id)) return;
        const list = [...orders.values()]
          .filter(order => order.paymentStatus === "payment_submitted")
          .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
        if (!list.length) return safeSendMessage(chatId, "✅ NEEDS APPROVAL\n\nNothing waiting.", {
          reply_markup: { inline_keyboard: [[{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]] }
        });
        await safeSendMessage(chatId, `✅ NEEDS APPROVAL (${list.length})\n\nOldest first.`);
        for (const order of list.slice(0, 12)) {
          const items = (order.items || []).map(formatOrderItem).join("\n") || "No items";
          const hash = order.transactionId ? `\nHash: ${order.transactionId}` : "";
          await safeSendMessage(chatId, `#${order.orderId} · ${money(order.totalPence)}${hash}\n\n${items}`, {
            reply_markup: { inline_keyboard: [[
              { text: "✅ Approve", callback_data: `admin_paid_${order.orderId}` },
              { text: "Open", callback_data: `admin_order_${order.orderId}` }
            ]] }
          });
        }
        return;
      }

      if (data === "admin_approve_by_name") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingAdminApproveByName.add(chatId);
        return safeSendMessage(chatId, "✅ APPROVE BY NAME\n\nSend the customer name.\n\nExample:\nAdam Rahim\n\nIt approves the oldest matching order that is waiting for payment.\n\n/admin to stop.");
      }

      if (data === "admin_tracking_by_name") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingAdminTrackingByName.add(chatId);
        return safeSendMessage(chatId, "🚚 TRACKING BY NAME\n\nSend one per line.\n\nAdam Rahim AB123456789GB\nSam Jones XY987654321GB\n\nEach one marks the oldest matching To send order as dispatched.\n\n/admin to stop.");
      }

      if (data === "admin_approve_matched") {
        if (!isAdmin(q.from?.id)) return;
        const waiting = [...orders.values()].filter(order => order.paymentStatus === "payment_submitted" && order.transactionId);
        if (!waiting.length) return safeSendMessage(chatId, "No payments waiting to check.");
        let approved = 0;
        const failed = [];
        for (const order of waiting) {
          const check = await verifyUsdtPayment(order.transactionId, order.quotedUsdt || order.usdtQuote, order);
          order.autoCheck = { ok: Boolean(check.ok), reason: check.reason || "", received: check.received, expected: check.expected };
          saveOrder(order);
          if (!check.ok) {
            failed.push(`#${order.orderId} ${order.customerName}: ${check.reason || "not matched"}`);
            continue;
          }
          const result = await markOrderPaid(order);
          if (result.ok) approved += 1;
          else failed.push(`#${order.orderId} ${order.customerName}: ${result.error}`);
        }
        return safeSendMessage(chatId, `✅ APPROVE MATCHED\n\nApproved: ${approved}\n${failed.length ? "\nStill waiting:\n" + failed.slice(0, 12).join("\n") : "All matched."}`);
      }

      if (data === "admin_customer_card") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingAdminCustomer.add(chatId);
        return safeSendMessage(chatId, "👤 CUSTOMER\n\nSend the name or Telegram handle.\n\n/admin to stop.");
      }

      /* FIND ORDER */

      if (
        data ===
        "admin_find_order"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        clearAdminInputs(chatId);

        pendingAdminOrderLookup.add(
          chatId
        );

        return safeSendMessage(
          chatId,

`🔎 SEARCH

Send an order number, a name, or an @username.

Example:
1030`
        );
      }

      /* SALES REPORT MENU */

      if (
        data ===
        "admin_reports"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return safeSendMessage(
          chatId,

`📊 SALES REPORTS

Choose a period.`,

          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "Today",
                    callback_data:
                      "admin_report_1"
                  },
                  {
                    text:
                      "7 Days",
                    callback_data:
                      "admin_report_7"
                  },
                  {
                    text:
                      "30 Days",
                    callback_data:
                      "admin_report_30"
                  }
                ],
                [
                  {
                    text:
                      "⬅️ Admin Dashboard",
                    callback_data:
                      "admin_dashboard"
                  }
                ]
              ]
            }
          }
        );
      }

      if (
        data ===
        "admin_report_1"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendSalesReport(
          chatId,
          1,
          "TODAY / LAST 24 HOURS"
        );
      }

      if (
        data ===
        "admin_report_7"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendSalesReport(
          chatId,
          7,
          "7 DAY REPORT"
        );
      }

      if (
        data ===
        "admin_report_30"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendSalesReport(
          chatId,
          30,
          "30 DAY REPORT"
        );
      }


      function promotionMenu() {
        return {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "➕ Create Promotion", callback_data: "admin_promo_create" },
                { text: "🏷 Active Promotions", callback_data: "admin_promo_list" }
              ],
              [
                { text: "✏️ Edit Promotion", callback_data: "admin_promo_edit" },
                { text: "⏯ Enable / Disable", callback_data: "admin_promo_toggle" }
              ],
              [
                { text: "🗑 Delete Promotion", callback_data: "admin_promo_delete" }
              ],
              [
                { text: "📣 Send promotions", callback_data: "admin_send_promos" },
                { text: "🎉 Storewide promo", callback_data: "admin_storewide_promo" }
              ],
              [
                { text: "💰 Spend Threshold", callback_data: "admin_spend_threshold" }
              ],
              [
                { text: "⬅️ Admin Dashboard", callback_data: "admin_dashboard" }
              ]
            ]
          }
        };
      }

      async function sendPromotionsHome(chatIdToUse) {
        const promos = promotionsApi.loadPromotions();
        const active = promos.filter(promo => promo.active).length;
        return safeSendMessage(
          chatIdToUse,
          `🏷 PROMOTIONS MANAGER\n\nPromotions: ${promos.length}\nActive: ${active}\n\nCreate an offer, pause it, or change a product price. Checkout uses these rules on the server.`,
          promotionMenu()
        );
      }

      if (data === "admin_send_promos") {
        if (!isAdmin(q.from?.id)) return;
        const promos = promotionsApi.loadPromotions().filter(promo => promo.active);
        if (!promos.length) return safeSendMessage(chatId, "No active promotions to send.");
        await sendCustomerBroadcast(`🏷 PROMOTIONS\n\n${promos.map(promoOfferText).join("\n")}\n\nOpen the shop to use them.`);
        return safeSendMessage(chatId, `✅ Promotion message sent for ${promos.length}.`);
      }

      if (data === "admin_promotions") {
        if (!isAdmin(q.from?.id)) return;
        return sendPromotionsHome(chatId);
      }

      if (data === "admin_promo_list") {
        if (!isAdmin(q.from?.id)) return;
        const promos = promotionsApi.loadPromotions();
        const body = promos.length
          ? promos.map(promo => formatPromotion(promo, money)).join("\n\n")
          : "No promotions yet.";
        await sendLongMessage(chatId, `🏷 PROMOTIONS\n\n${body}`);
        return safeSendMessage(chatId, "Promotions Manager", promotionMenu());
      }

      if (data === "admin_promo_create") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingPromotionCreate.set(chatId, { stage: "describe" });
        return safeSendMessage(
          chatId,
          `➕ CREATE PROMOTION\n\nType the deal in your own words, or send a name to build it step by step.\n\nExamples:\n10% off pouches\n2 for £60 on Dihexa\n15% off the second pouch, 20% off 3 or more\nspend £150 get 15% off\nbuy Test and Doomsday get 20% off\nhalf price on oils (buy 2, cheapest half price)`
        );
      }

      if (
        data === "admin_promo_edit" ||
        data === "admin_promo_toggle" ||
        data === "admin_promo_delete"
      ) {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        const mode = data === "admin_promo_edit"
          ? "edit"
          : data === "admin_promo_toggle"
            ? "toggle"
            : "delete";
        pendingPromotionEdit.set(chatId, { stage: "id", mode });
        return safeSendMessage(
          chatId,
          `Send the promotion ID.\n\nFind it under Active Promotions.\n\nExample:\n3`
        );
      }

      if (data.startsWith("admin_promo_type_")) {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || state.stage !== "type") return;
        state.type = data.replace("admin_promo_type_", "");
        if (state.type === "cheapest_half") {
          state.requiredQuantity = 2;
          state.discountPercent = 50;
          state.stage = "stack_deals";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(chatId, "Set: buy 2, the cheapest is half price (4 items = 2 half price).\n\nStack this with other deals on the same products?", {
            reply_markup: {
              inline_keyboard: [[
                { text: "Yes, stack deals", callback_data: "admin_promo_stack_deals_yes" },
                { text: "No, best deal only", callback_data: "admin_promo_stack_deals_no" }
              ]]
            }
          });
        }
        if (state.type === "multibuy") {
          state.requiredQuantity = 2;
          state.discountPercent = 15;
          state.stage = "stack_deals";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(chatId, "Multi-buy set: 15% off the second, 20% off when buying 3 or more of the same item.\n\nStack this with other deals on the same products?", {
            reply_markup: {
              inline_keyboard: [[
                { text: "Yes, stack deals", callback_data: "admin_promo_stack_deals_yes" },
                { text: "No, best deal only", callback_data: "admin_promo_stack_deals_no" }
              ]]
            }
          });
        }
        state.stage = "qty";
        pendingPromotionCreate.set(chatId, state);
        return safeSendMessage(
          chatId,
          state.type === "fixed_bundle"
            ? `How many eligible items are in one bundle?\n\nExample:\n2`
            : `Required quantity.\n\nSend 1 to discount every eligible item.\nSend 2 or more to discount only complete sets.`
        );
      }

      if (data === "admin_promo_quick_yes" || data === "admin_promo_quick_steps" || data === "admin_promo_quick_no") {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || (state.stage !== "quick_confirm" && state.stage !== "quick_spend")) return;
        if (data === "admin_promo_quick_no") {
          pendingPromotionCreate.delete(chatId);
          return safeSendMessage(chatId, "Cancelled. Nothing was saved.", {
            reply_markup: { inline_keyboard: [[{ text: "⬅️ Promotions", callback_data: "admin_promotions" }]] }
          });
        }
        if (state.stage === "quick_spend") {
          setMetaValue("spendThreshold:active", "true");
          setMetaValue("spendThreshold:minPence", String(state.spend.minPence));
          setMetaValue("spendThreshold:percent", String(state.spend.percent));
          pendingPromotionCreate.delete(chatId);
          return safeSendMessage(chatId, `✅ Spend deal set.\n\nSpend ${money(state.spend.minPence)} get ${state.spend.percent}% off.`);
        }
        if (data === "admin_promo_quick_steps") {
          const name = state.name;
          pendingPromotionCreate.set(chatId, { stage: "products", name });
          return safeSendMessage(chatId, `Product IDs for ${name}.\n\nSend IDs, a category, or all.\n\nExamples:\n301, 302\npouches\noils\npharma\nall`);
        }
        state.stage = "stack_deals";
        pendingPromotionCreate.set(chatId, state);
        return safeSendMessage(chatId, "Stack this with other deals on the same products?", {
          reply_markup: {
            inline_keyboard: [[
              { text: "Yes, stack deals", callback_data: "admin_promo_stack_deals_yes" },
              { text: "No, best deal only", callback_data: "admin_promo_stack_deals_no" }
            ]]
          }
        });
      }

      if (data === "admin_promo_stack_deals_yes" || data === "admin_promo_stack_deals_no") {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || state.stage !== "stack_deals") return;
        state.stackWithDeals = data === "admin_promo_stack_deals_yes";
        state.stage = "stack";
        pendingPromotionCreate.set(chatId, state);
        return safeSendMessage(chatId, "Can this stack with an affiliate code?", {
          reply_markup: {
            inline_keyboard: [[
              { text: "Yes, stack", callback_data: "admin_promo_stack_yes" },
              { text: "No", callback_data: "admin_promo_stack_no" }
            ]]
          }
        });
      }

      if (data === "admin_promo_stack_yes" || data === "admin_promo_stack_no") {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || state.stage !== "stack") return;
        state.stackWithAffiliate = data === "admin_promo_stack_yes";
        state.stage = "limit";
        pendingPromotionCreate.set(chatId, state);
        return safeSendMessage(
          chatId,
          `How many in one order get this price?\n\nExample: 2\nA second order can use the deal again.\nSend - for no limit.`
        );
      }

      if (data === "admin_promo_one_yes" || data === "admin_promo_one_no") {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || state.stage !== "onebuyer") return;
        state.oneBuyer = data === "admin_promo_one_yes";
        state.stage = "end";
        pendingPromotionCreate.set(chatId, state);
        return safeSendMessage(chatId, "When does this promotion end?\n\nSend a date like 2026-11-02, or tonight, or - for no end date.");
      }

      if (data === "admin_promo_save" || data === "admin_promo_save_quiet") {
        if (!isAdmin(q.from?.id)) return;
        const state = pendingPromotionCreate.get(chatId);
        if (!state || state.stage !== "confirm") {
          return safeSendMessage(chatId, "Nothing to save. Start again from Promotions Manager.");
        }
        const id = promotionsApi.savePromotion({
          name: state.name,
          type: state.type,
          productIds: state.productIds,
          requiredQuantity: state.requiredQuantity,
          discountPercent: state.discountPercent || 0,
          discountPence: state.discountPence || 0,
          bundlePricePence: state.bundlePricePence || 0,
          stackWithDeals: state.stackWithDeals !== false,
          stackWithAffiliate: state.stackWithAffiliate !== false,
          maxUnits: Number(state.maxUnits || 0),
          oneBuyer: Boolean(state.oneBuyer),
          endsAt: state.endsAt || null,
          active: true,
          createdAt: new Date().toISOString()
        });
        const promo = promotionsApi.getPromotion(id);
        const tell = data === "admin_promo_save";
        if (tell) await sendCustomerBroadcast(`🏷 NEW PROMOTION\n\n${promoOfferText(promo)}\n\nOpen the shop to use it.`);
        pendingPromotionCreate.set(chatId, { stage: "describe" });
        return safeSendMessage(chatId, `✅ Promotion #${id} is live. ${tell ? "Customers have been messaged." : "Customers were not messaged; it shows in the shop."}\n\nType the next deal, or /admin to stop.`);
      }

      if (data === "admin_price_change") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingPriceChange.set(chatId, { stage: "product" });
        return safeSendMessage(
          chatId,
          `💷 CHANGE PRICE\n\nSend the product ID.\n\nThis does not edit products.json. The new price is stored in SQLite and used at checkout.`
        );
      }

      /* PRODUCT ID DIRECTORY — admin-only, read-only */
      if (data === "admin_product_ids") {
        if (!isAdmin(q.from?.id)) return;

        const lines = getLiveProducts()
          .slice()
          .sort((a, b) => Number(a.id) - Number(b.id))
          .map(product => [
            `#${product.id} — ${product.name}`,
            `Category: ${product.category || "Other"}`,
            `Section: ${product.section || "Other"}`,
            `Price: ${money(Number(product.pricePence || 0))}`,
            `Stock: ${product.stock ?? "Not entered"}`
          ].join("\n"));

        await sendLongMessage(
          chatId,
          `📋 PRODUCT ID DIRECTORY\n\n${lines.join("\n\n") || "No products found."}`
        );
        return safeSendMessage(chatId, "Directory complete.", {
          reply_markup: {
            inline_keyboard: [[{
              text: "⬅️ Admin Dashboard",
              callback_data: "admin_dashboard"
            }]]
          }
        });
      }

      /* STOCK */

      if (
        data ===
        "admin_stock"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return showStockCentre(
          chatId
        );
      }

      
      if (data === "admin_export_products") {
        if (!isAdmin(q.from?.id)) return;
        const list = getLiveProducts();
        const lines = ["name,stock,price,category,subcategory,details"];
        for (const x of list) {
          const name = String(x.name || "").replace(/"/g, '""');
          const sub = String(x.section || x.category || "").replace(/"/g, '""');
          const details = String(x.subtitle || "").replace(/"/g, '""');
          const price = ((x.pricePence || 0) / 100).toFixed(2);
          lines.push(`"${name}",${x.stock ?? ""},${price},"${x.category || ""}","${sub}","${details}"`);
        }
        const csv = lines.join("\n");
        await bot.sendDocument(chatId, Buffer.from(csv), {}, { filename: "products.csv", contentType: "text/csv" }).catch(async () => {
          await safeSendMessage(chatId, "Export failed. Try /exportproducts");
        });
        return;
      }

      // All Stock: pick a category (or everything / search) instead of one
      // huge list.
      if (data === "admin_stock_all") {
        if (!isAdmin(q.from?.id)) return;
        await bot.answerCallbackQuery(q.id).catch(() => {});
        return safeSendMessage(chatId, "📋 ALL STOCK\n\nPick a category, or search any product with /stock and a word, e.g.\n/stock peps\n/stock tren\n/stock bac", stockCategoryMenu());
      }

      if (data.startsWith("admin_stock_cat:")) {
        if (!isAdmin(q.from?.id)) return;
        await bot.answerCallbackQuery(q.id).catch(() => {});
        reconcilePaidStock();
        const category = data.slice("admin_stock_cat:".length);
        const all = getLiveProducts();
        const list = category === "*" ? all : all.filter(product => String(product.category || "") === category);
        await sendStockList(chatId, `📋 ${category === "*" ? "ALL STOCK" : category.toUpperCase()} (${list.length})`, list, true);
        return safeSendMessage(chatId, "Another category?", stockCategoryMenu());
      }

      if (
        data ===
        "admin_stock_low"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const list =
          getLiveProducts()
            .filter(
              product => {
                const stock =
                  Number(
                    product.stock
                  );

                return (
                  Number.isFinite(stock) &&
                  stock > 0 &&
                  stock <=
                    LOW_STOCK_THRESHOLD
                );
              }
            );

        return sendStockList(
          chatId,
          "📉 LOW STOCK",
          list
        );
      }

      if (
        data ===
        "admin_stock_out"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const list =
          getLiveProducts()
            .filter(
              product =>
                Number(
                  product.stock
                ) === 0
            );

        return sendStockList(
          chatId,
          "❌ OUT OF STOCK",
          list
        );
      }

      if (
        data ===
        "admin_stock_adjust"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        clearAdminInputs(chatId);

        pendingStockAdjustment.set(
          chatId,
          {
            stage:
              "product"
          }
        );

        return safeSendMessage(
          chatId,

`✏️ ADJUST STOCK

Send the product ID.

You can find IDs in:
Stock Centre → All Stock`
        );
      }

      if (data === "admin_add_products") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkProducts.set(chatId, true);
        return safeSendMessage(
          chatId,
          `➕ ADD PRODUCTS\n\nOne product per line, or just one.\n\nName | Category | Price | Stock | Description\n\nExample:\nTest E 300 | Oils | 32 | 10 | 10ml vial\n\nDescription can be left off. /admin to cancel.`
        );
      }

      if (data === "admin_add_product") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingAddProduct.set(chatId, { stage: "name" });
        return safeSendMessage(
          chatId,
          `➕ ADD PRODUCT\n\nSend the product name.\n\n/admin to cancel.`
        );
      }

      if (data === "admin_send_restock") {
        if (!isAdmin(q.from?.id)) return;
        const rows = db.prepare(`
          SELECT product_id, product_name, MAX(id) AS latest
          FROM stock_updates
          GROUP BY product_id
          ORDER BY latest DESC
          LIMIT 20
        `).all();
        const lines = rows
          .map(row => Number(getLiveStock(row.product_id) || 0) > 0 ? `${row.product_name} is back in stock` : null)
          .filter(Boolean);
        if (!lines.length) return safeSendMessage(chatId, "Nothing recently added is still in stock.");
        await sendRestockNotices(lines);
        return safeSendMessage(chatId, `✅ Restock message sent for ${lines.length} products.`);
      }

      if (data === "admin_clear_unpaid") {
        if (!isAdmin(q.from?.id)) return;
        const holding = [...orders.values()].filter(order => order.paymentStatus === "awaiting_payment");
        if (!holding.length) {
          return safeSendMessage(chatId, "No unpaid orders are holding stock.");
        }
        for (const order of holding) {
          restoreReservedStock(order);
          restoreStoreCreditForOrder(order);
          restorePersonalTenForOrder(order);
          order.paymentStatus = "cancelled";
          order.fulfilmentStatus = "cancelled";
          order.cancelledAt = new Date().toISOString();
          order.cancellationReason = "Cleared by admin. Unpaid order was holding stock.";
          saveOrder(order);
          if (order.telegramId) {
            await safeSendMessage(
              order.telegramId,
              `❌ Order #${order.orderId} was cancelled because it was unpaid and holding stock. Open the shop to place it again if you still want it.`
            );
          }
        }
        return safeSendMessage(
          chatId,
          `✅ Cleared ${holding.length} unpaid order${holding.length === 1 ? "" : "s"}. Held stock is back.`
        );
      }

      if (data === "admin_price_bulk") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkPrice.set(chatId, true);
        return safeSendMessage(
          chatId,
          `💷 SET PRICE\n\nThis is the selling price. One or many lines.\n\n311 3\n415 12.50\n\nID then the price. /admin to cancel.`
        );
      }

      if (data === "admin_cost_bulk") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkCost.set(chatId, true);
        return safeSendMessage(
          chatId,
          `🧾 SET COST\n\nThis is what it costs you, for the profit figure. Not the selling price.\n\n12 8.50\n13 4\n\nID then the cost. /admin to cancel.`
        );
      }

      if (data === "admin_stock_add") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkStock.set(chatId, "add");
        return safeSendMessage(
          chatId,
          `➕ ADD STOCK\n\nSend one product per line. This adds to the current stock.\n\n12 10\n13 5\n\nID then how many to add. /admin to cancel.`
        );
      }

      if (data === "admin_stock_csv") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkStock.set(chatId, "csv");
        return safeSendMessage(chatId, "📄 UPLOAD CSV\n\nSend a .csv file.\n\nColumns:\nid,stock\n\nOr:\nid,name,stock\n\nFirst row can be a header. This sets the new stock total. /admin to cancel.");
      }

      if (data === "admin_stock_bulk") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingBulkStock.set(chatId, true);
        return safeSendMessage(
          chatId,
          `📋 BULK STOCK\n\nThese are the NEW stock totals.\n\n12 20\n13 5\n14 0\n\nID then the new total. /admin to cancel.`
        );
      }

      /* REVIEWS */

      if (
        data ===
        "admin_reviews"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendPendingReviews(
          chatId
        );
      }

      /* EARNINGS */

      if (
        data ===
        "admin_earnings"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendLongMessage(
          chatId,
          getAffiliateEarningsText()
        );
      }

      /* SPEND THRESHOLD PROMO */

      if (data === "admin_spend_threshold") {
        if (!isAdmin(q.from?.id)) return;
        const promo = getSpendThresholdPromo();
        const live = promo.active;
        return safeSendMessage(chatId, `💰 SPEND THRESHOLD PROMO

Status: ${live ? "🟢 ACTIVE" : "🔴 OFF"}
Minimum spend: ${money(promo.minPence)}
Extra discount: ${promo.percent}%

When a basket reaches the minimum, the extra % is taken off the full subtotal automatically.

Customers see “Spend £X more for Y% off” or “Y% off applied!” in the shop.`, {
          reply_markup: {
            inline_keyboard: [
              [{ text: live ? "⏸ Turn Off" : "▶️ Turn On", callback_data: "admin_spend_toggle" }],
              [
                { text: "💷 Set minimum spend", callback_data: "admin_spend_set_min" },
                { text: "📊 Set percentage", callback_data: "admin_spend_set_pct" }
              ],
              [{ text: "⬅️ Promotions", callback_data: "admin_promotions" }]
            ]
          }
        });
      }

      if (data === "admin_spend_toggle") {
        if (!isAdmin(q.from?.id)) return;
        const promo = getSpendThresholdPromo();
        setMetaValue("spendThreshold:active", promo.active ? "false" : "true");
        return safeSendMessage(chatId, `✅ Spend threshold promo is now ${promo.active ? "OFF" : "ON"}.`, {
          reply_markup: { inline_keyboard: [[{ text: "💰 Spend Threshold", callback_data: "admin_spend_threshold" }]] }
        });
      }

      if (data === "admin_spend_set_min") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingSpendThreshold.set(chatId, { stage: "min" });
        return safeSendMessage(chatId, "💷 SET MINIMUM SPEND\n\nSend the amount in pounds.\n\nExample:\n150\n\n/admin to cancel.");
      }

      if (data === "admin_spend_set_pct") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingSpendThreshold.set(chatId, { stage: "pct" });
        return safeSendMessage(chatId, "📊 SET DISCOUNT PERCENT\n\nSend the percentage.\n\nExample:\n15\n\n/admin to cancel.");
      }

      /* STORE-WIDE PROMO */

      if (
        data ===
        "admin_storewide_promo"
      ) {
        if (!isAdmin(q.from?.id)) return;

        const promo = getStorewidePromo();
        const live = isStorewidePromoLive(promo);

        return safeSendMessage(
          chatId,

`🎉 STORE-WIDE PROMO

Code:
${promo.code}

Discount:
${promo.discountPercent}%

Stacks with affiliate codes:
YES

Status:
${live ? "🟢 ACTIVE" : "🔴 OFF"}

${
  live
    ? "Customers can use the promo code now."
    : "The promo code is currently disabled."
}`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: live
                      ? "⏸ Turn Promo Off"
                      : "▶️ Turn Promo On",
                    callback_data:
                      "admin_storewide_toggle"
                  }
                ],
                [
                  {
                    text:
                      "⬅️ Admin Dashboard",
                    callback_data:
                      "admin_dashboard"
                  }
                ]
              ]
            }
          }
        );
      }

      if (
        data ===
        "admin_storewide_toggle"
      ) {
        if (!isAdmin(q.from?.id)) return;

        const promo = getStorewidePromo();
        const newState = !promo.active;

        setMetaValue(
          "storewidePromo:active",
          newState ? "true" : "false"
        );

        const updated = getStorewidePromo();

        return safeSendMessage(
          chatId,
          updated.active
            ? `✅ ${updated.code} is now LIVE.

Customers can now use the code for ${updated.discountPercent}% off.

It will stay active until you manually turn it off.`
            : `⏸ ${updated.code} has been switched OFF.

Customers can no longer use the store-wide promo code.`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "🎉 Promo Settings",
                    callback_data:
                      "admin_storewide_promo"
                  }
                ],
                [
                  {
                    text:
                      "⬅️ Admin Dashboard",
                    callback_data:
                      "admin_dashboard"
                  }
                ]
              ]
            }
          }
        );
      }

      /* OPEN ADMIN ORDER */

      if (
        data.startsWith(
          "admin_order_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_order_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        return showAdminOrder(
          chatId,
          order
        );
      }

      /* PARTIAL REFUND */

      if (data.startsWith("partial_refund_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("partial_refund_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        pendingPartialRefund.set(chatId, { orderId, selected: new Set(), stage: "select" });
        return showPartialRefundSelection(chatId, orderId);
      }

      if (data.startsWith("pr_toggle_")) {
        if (!isAdmin(q.from?.id)) return;
        const parts = data.replace("pr_toggle_", "").split("_");
        const orderId = Number(parts[0]);
        const idx = Number(parts[1]);
        const state = pendingPartialRefund.get(chatId);
        if (!state || state.orderId !== orderId) return;
        if (state.selected.has(idx)) state.selected.delete(idx);
        else state.selected.add(idx);
        pendingPartialRefund.set(chatId, state);
        return showPartialRefundSelection(chatId, orderId);
      }

      if (data.startsWith("pr_confirm_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("pr_confirm_", ""));
        const state = pendingPartialRefund.get(chatId);
        if (!state || state.orderId !== orderId) return;
        if (state.selected.size === 0) return safeSendMessage(chatId, "Select at least one item first.");
        state.stage = "message";
        pendingPartialRefund.set(chatId, state);
        return safeSendMessage(chatId, "Send the message for the customer.\n\nIt will be sent with the refunded items and credit amount.\n\nSend /skip for a default message.");
      }

      if (data.startsWith("pr_cancel_")) {
        if (!isAdmin(q.from?.id)) return;
        pendingPartialRefund.delete(chatId);
        return safeSendMessage(chatId, "Partial refund cancelled.");
      }

      /* ADMIN MARK PAID */

      if (
        data.startsWith(
          "admin_paid_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return safeSendMessage(chatId, "Not authorised. Your Telegram ID is not in the admin list.");
        }

        const orderId =
          Number(
            data.replace(
              "admin_paid_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        const result =
          await markOrderPaid(
            order
          );

        if (!result.ok) {
          return safeSendMessage(
            chatId,
            `❌ ${result.error}`
          );
        }

        await safeSendMessage(
          chatId,
          result.alreadyPaid
            ? `ℹ️ Order #${orderId} was already paid.`
            : `✅ Order #${orderId} marked paid. Reserved stock committed.`
        );

        return;
      }

      if (data === "admin_dispatch_all") {
        if (!isAdmin(q.from?.id)) return;
        const list = [...orders.values()].filter(order => order.paymentStatus === "paid" && order.fulfilmentStatus !== "shipped" && order.fulfilmentStatus !== "delivered" && !order.trackingNumber && !(order.cleared || []).includes("dispatch"));
        for (const order of list) {
          order.fulfilmentStatus = "shipped";
          order.shippedAt = new Date().toISOString();
          saveOrder(order);
          if (order.telegramId) {
            await safeSendMessage(order.telegramId, `📦 Order #${order.orderId} has been dispatched.\n\nTap below when it arrives.`, {
              reply_markup: { inline_keyboard: [[{ text: "✅ Received", callback_data: `received_${order.orderId}` }]] }
            });
          }
        }
        return safeSendMessage(chatId, `✅ Marked ${list.length} dispatched.`, { reply_markup: { inline_keyboard: [[{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]] } });
      }

      if (data.startsWith("admin_dispatch_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("admin_dispatch_", ""));
        const order = orders.get(orderId);
        if (!order || order.paymentStatus !== "paid") {
          return safeSendMessage(chatId, "Paid order not found.");
        }
        order.fulfilmentStatus = "shipped";
        order.shippedAt = new Date().toISOString();
        saveOrder(order);
        if (order.telegramId) {
          await safeSendMessage(
            order.telegramId,
            `📦 Your order has been dispatched\n\nOrder #${orderId}\n\nTracking will be added when it is available.\n\nTap below when it arrives.`,
            { reply_markup: { inline_keyboard: [[{ text: "✅ I've received it", callback_data: `received_${orderId}` }]] } }
          );
        }
        return safeSendMessage(chatId, `✅ Order #${orderId} marked dispatched.`);
      }

      /* OUT OF STOCK OFFER */
      // Admin: pick the item, then how many of it are out of stock (1, 2 …
      // or all). The customer is offered store credit for exactly those
      // units at the price they paid for the item, or a swap.

      const oosUnitPence = item => {
        const qty = Number(item?.quantity || 0);
        const unit = Number(item?.pricePence);
        if (Number.isFinite(unit) && unit >= 0) return unit;
        return qty > 0 ? Math.round(Number(item?.lineTotalPence || 0) / qty) : 0;
      };
      const oosLine = (item, count) => formatOrderItem({ ...item, quantity: count });

      if (data.startsWith("oos_") && !data.startsWith("oos_item_") && !data.startsWith("oos_qty_") && !data.startsWith("oos_credit_") && !data.startsWith("oos_swap_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("oos_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        const buttons = (order.items || []).map((item, index) => {
          const qty = Number(item.quantity || 0);
          return [{ text: `${formatOrderItem(item)} · ${money(oosUnitPence(item) * qty)}`, callback_data: `oos_item_${orderId}_${index}` }];
        });
        buttons.push([{ text: "⬅️ Cancel", callback_data: "admin_orders_home" }]);
        return safeSendMessage(chatId, `🚫 Which item is out of stock on #${orderId}?`, {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      // How many of the item are out of stock?
      const oosSendOffer = async (order, index, count) => {
        const item = order.items[index];
        const qty = Number(item.quantity || 0);
        const n = Math.max(1, Math.min(qty || 1, count));
        const amountPence = oosUnitPence(item) * n;
        const amount = money(amountPence);
        const line = oosLine(item, n);
        order.outOfStock = [
          ...(Array.isArray(order.outOfStock) ? order.outOfStock : []).filter(entry => entry.index !== index),
          { index, count: n, creditPence: amountPence, offeredAt: new Date().toISOString() }
        ];
        saveOrder(order);
        let sent = false;
        if (order.telegramId) {
          sent = Boolean(await safeSendMessage(
            order.telegramId,
            `⚠️ Order #${order.orderId}\n\nSorry — ${n === qty ? "this is" : `${n} of your ${qty} ${n === 1 ? "is" : "are"}`} out of stock:\n\n${line}\n\nStore credit for this would be ${amount}.\n\nWould you like the store credit, or a swap for something similar?`,
            {
              reply_markup: {
                inline_keyboard: [
                  [{ text: `💳 Store credit ${amount}`, callback_data: `oos_credit_${order.orderId}_${index}_${n}` }],
                  [{ text: "🔄 Swap for similar", callback_data: `oos_swap_${order.orderId}_${index}_${n}` }]
                ]
              }
            }
          ));
        }
        const others = (order.items || []).length > 1;
        return safeSendMessage(
          chatId,
          `${sent ? "✅ Sent to customer" : "⚠️ Not sent: no Telegram account on this order. Contact the customer yourself"} on #${order.orderId}.\n\nOut of stock: ${line}\nCredit: ${amount}`,
          {
            reply_markup: {
              inline_keyboard: [
                ...(others ? [[{ text: "🚫 Another item on this order", callback_data: `oos_${order.orderId}` }]] : []),
                [{ text: "⬅️ Orders", callback_data: "admin_orders_home" }]
              ]
            }
          }
        );
      };

      if (data.startsWith("oos_item_")) {
        if (!isAdmin(q.from?.id)) return;
        const parts = data.split("_");
        const orderId = Number(parts[2]);
        const index = Number(parts[3]);
        const order = orders.get(orderId);
        const item = order?.items?.[index];
        if (!order || !item) return safeSendMessage(chatId, "Item not found.");
        const qty = Number(item.quantity || 0);
        if (qty <= 1) return oosSendOffer(order, index, 1);
        const unit = oosUnitPence(item);
        const buttons = [];
        for (let n = 1; n <= qty; n += 1) {
          buttons.push([{ text: `${n === qty ? `All ${qty}` : `${n} of ${qty}`} · ${money(unit * n)}`, callback_data: `oos_qty_${orderId}_${index}_${n}` }]);
        }
        buttons.push([{ text: "⬅️ Back", callback_data: `oos_${orderId}` }]);
        return safeSendMessage(chatId, `🚫 How many are out of stock?\n\n${formatOrderItem(item)} on #${orderId}\n${money(unit)} each`, {
          reply_markup: { inline_keyboard: buttons }
        });
      }

      if (data.startsWith("oos_qty_")) {
        if (!isAdmin(q.from?.id)) return;
        const parts = data.split("_");
        const order = orders.get(Number(parts[2]));
        const index = Number(parts[3]);
        if (!order || !order.items?.[index]) return safeSendMessage(chatId, "Item not found.");
        return oosSendOffer(order, index, Number(parts[4]));
      }

      if (data.startsWith("oos_credit_") || data.startsWith("oos_swap_")) {
        const parts = data.split("_");
        const kind = parts[1];
        const orderId = Number(parts[2]);
        const index = Number(parts[3]);
        const order = orders.get(orderId);
        if (!order) return;
        const item = order.items?.[index];
        // Offers sent before the count was added covered the whole line.
        const count = Number(parts[4]) || Number(item?.quantity || 0);
        const amountPence = item ? oosUnitPence(item) * count : 0;
        const line = item ? oosLine(item, count) : "the item";
        const choice = kind === "credit" ? "store credit" : "a swap for something similar";
        await notifyAdmins(`📦 OUT OF STOCK CHOICE\n\nOrder #${orderId}\n${order.customerName}\nItem: ${line}\nAmount: ${money(amountPence)}\nCustomer chose: ${choice}`);
        return safeSendMessage(chatId, `Thanks — we've noted you want ${choice} for ${line}. We'll sort it shortly.`);
      }

      /* LABEL DONE */

      if (data.startsWith("labeldone_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("labeldone_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        order.labelDone = true;
        order.labelDoneAt = new Date().toISOString();
        saveOrder(order);
        return safeSendMessage(chatId, `🏷 Label marked done for #${orderId}.\n\nSend the tracking number next, or tap Add tracking.`);
      }

      /* ADMIN TRACKING */

      if (
        data.startsWith(
          "admin_tracking_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_tracking_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (
          !order ||
          order.paymentStatus !==
          "paid"
        ) {
          return safeSendMessage(
            chatId,
            "Paid order not found."
          );
        }

        clearAdminInputs(chatId);

        pendingAdminTracking.set(
          chatId,
          orderId
        );

        return safeSendMessage(
          chatId,

`🚚 ADD TRACKING

Order:
#${orderId}

Send the tracking number.`
        );
      }

      /* ADMIN NOTE */

      if (
        data.startsWith(
          "admin_note_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_note_",
              ""
            )
          );

        if (
          !orders.has(orderId)
        ) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        clearAdminInputs(chatId);

        pendingAdminNote.set(
          chatId,
          orderId
        );

        return safeSendMessage(
          chatId,

`📝 ADD ADMIN NOTE

Order:
#${orderId}

Send the note below.`
        );
      }

      /* SEND REVIEW LINK */

      if (
        data.startsWith(
          "admin_review_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_review_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (
          !order ||
          order.paymentStatus !==
          "paid"
        ) {
          return safeSendMessage(
            chatId,
            "Paid order not found."
          );
        }

        if (!order.telegramId) {
          return safeSendMessage(
            chatId,
            "This order has no Telegram ID."
          );
        }

        const reviewUrl =
          getReviewUrl(order);

        if (!reviewUrl) {
          return safeSendMessage(
            chatId,
            "Review link could not be generated."
          );
        }

        await safeSendMessage(
          order.telegramId,

`⭐ We'd love your feedback

Order:
#${orderId}

Tap below to leave your review.`,

          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "⭐ Leave a Review",
                    url:
                      reviewUrl
                  }
                ]
              ]
            }
          }
        );

        return safeSendMessage(
          chatId,
          `✅ Review link sent for order #${orderId}.`
        );
      }

      /* CANCEL ORDER */

      if (
        data.startsWith(
          "admin_cancel_confirm_"
        )
      ) {
        if (!isAdmin(q.from?.id)) return;

        const orderId = Number(
          data.replace("admin_cancel_confirm_", "")
        );
        const order = orders.get(orderId);

        if (!order) {
          return safeSendMessage(chatId, "Order not found.");
        }

        if (order.paymentStatus !== "awaiting_payment") {
          return safeSendMessage(
            chatId,
            "This order can no longer be cancelled from the dashboard."
          );
        }

        restoreReservedStock(order);
        restoreStoreCreditForOrder(order);
        restorePersonalTenForOrder(order);

        order.paymentStatus = "cancelled";
        order.fulfilmentStatus = "cancelled";
        order.cancelledAt = new Date().toISOString();
        saveOrder(order);

        if (order.telegramId) {
          await safeSendMessage(
            order.telegramId,
            `❌ Order cancelled\n\nOrder:\n#${orderId}\n\nIf you believe this was a mistake, please contact support.`
          );
        }

        await safeSendMessage(chatId, `❌ Order #${orderId} cancelled.`);
        return showAdminOrder(chatId, order);
      }

      if (
        data.startsWith(
          "admin_cancel_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_cancel_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        if (
          order.paymentStatus !==
          "awaiting_payment"
        ) {
          return safeSendMessage(
            chatId,
            "Only unpaid orders with no submitted payment can be cancelled here."
          );
        }

        return safeSendMessage(
          chatId,

`⚠️ CANCEL ORDER #${orderId}?

This will mark the order as cancelled.`,

          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "❌ Yes, Cancel",
                    callback_data:
                      `admin_cancel_confirm_${orderId}`
                  },
                  {
                    text:
                      "Keep Order",
                    callback_data:
                      `admin_order_${orderId}`
                  }
                ]
              ]
            }
          }
        );
      }


      /* MY ORDERS */

      if (data === "orders") {
        const viewer = { telegramId: q.from?.id, telegramUsername: q.from?.username };
        const matches = [...orders.values()]
          .filter(order => {
          if (!orderBelongsToViewer(order, viewer)) return false;
          return order.paymentStatus !== "cancelled";
        })
          .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
          .slice(0, 20);

        if (!matches.length) return safeSendMessage(chatId, "📦 My Orders\n\nNo orders found yet.");

        for (const order of matches) {
          const tracking = order.trackingNumber ? `\nTracking: ${order.trackingNumber}${trackingLink(order.trackingNumber) ? `\n${trackingLink(order.trackingNumber)}` : ""}` : "";
          const items = (order.items || []).map(formatOrderItem).join("\n");
          const buttons = order.paymentStatus === "paid" && order.fulfilmentStatus === "shipped" && !order.receivedAt
            ? [[{ text: "✅ I've received it", callback_data: `received_${order.orderId}` }]]
            : [];
          await safeSendMessage(
            chatId,
            `#${order.orderId} — ${money(order.totalPence)} — ${getOrderStatusText(order)}\n${items}${tracking}`,
            buttons.length ? { reply_markup: { inline_keyboard: buttons } } : undefined
          );
        }
        return safeSendMessage(chatId, "⬅️ Back to the menu.", getMainMenuKeyboard(q.from?.id));
      }

      if (data === "help") {
        return safeSendMessage(chatId, `❓ HELP & SUPPORT

How to pay
1. Open the shop and add items.
2. Enter your name and address, then Continue to payment.
3. Send the exact USDT amount to the wallet shown, on Ethereum ERC-20 only.
4. Paste the transaction hash and tap I've paid.
It can take a few minutes to confirm.

If the app closes
Open the shop again. Your unpaid order stays there with the wallet and amount.

Cancel
Tap My Orders, or send /cancel, before the payment window ends. That releases the stock.

Sent a hash after the timer
Open the shop or send /order and your order number, then the hash. We can still approve it.

Where is my order
Tap My Orders. It shows waiting, paid, or sent, and the tracking when it has one.

Info
Minimum basket £25 after discounts. Delivery £5, free on orders of £120 or more.

Need something else? Tap Message support.`, {
          reply_markup: { inline_keyboard: [
            [{ text: "💬 Message support", callback_data: "support" }],
            [{ text: "⬅️ Main menu", callback_data: "main_menu" }]
          ] }
        });
      }

      /* SUPPORT */

      if (
        data ===
        "support"
      ) {
        if (
          !supportTelegramIds.length
        ) {
          return safeSendMessage(
            chatId,

`💬 Support

Support isn't configured yet.`
          );
        }

        pendingSupport.add(chatId);

        return safeSendMessage(
          chatId,

`💬 Support

Send your message below.`,
          getMainMenuKeyboard(q.from?.id)
        );
      }

      if (data.startsWith("stillwant_")) {
        const order = orders.get(Number(data.replace("stillwant_", "")));
        if (!order) return safeSendMessage(chatId, "Order not found.");
        const alreadyUsed = [...orders.values()].some(existing =>
          existing.orderId !== order.orderId &&
          existing.reminderDiscountPence &&
          String(existing.telegramId || "") === String(order.telegramId || "")
        );
        if (!order.reminderDiscountPence && !alreadyUsed) {
          const eligible = (order.items || []).reduce((sum, item) => {
            const product = productsById.get(Number(item.id));
            if (String(product?.category || item.category || "").toLowerCase() === "pharma") return sum;
            return sum + Number(item.lineTotalPence || item.totalPence || (item.pricePence || 0) * (item.quantity || 0) || 0);
          }, 0);
          const off = Math.round(eligible * 0.1);
          if (!off) return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held. The 10% does not apply to Pharma.`);
          order.reminderDiscountPence = off;
          order.discountPence = Number(order.discountPence || 0) + off;
          order.totalPence = Math.max(0, Number(order.totalPence || 0) - off);
          saveOrder(order);
          return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held.\n\n10% off applied. New total: ${money(order.totalPence)}\n\nSend the transaction hash when you have paid.`);
        }
        return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held. Send the transaction hash when you have paid.`);
      }

      if (data.startsWith("nowant_")) {
        const order = orders.get(Number(data.replace("nowant_", "")));
        if (!order || order.paymentStatus === "paid") return safeSendMessage(chatId, "That order can no longer be cancelled here.");
        if (order.telegramId && String(q.from?.id) !== String(order.telegramId) && !isAdmin(q.from?.id)) return;
        if (order.paymentStatus === "cancelled") return safeSendMessage(chatId, `Order #${order.orderId} is already cancelled.`);
        restoreReservedStock(order);
        restoreStoreCreditForOrder(order);
        restorePersonalTenForOrder(order);
        order.paymentStatus = "cancelled";
        order.fulfilmentStatus = "cancelled";
        order.cancellationReason = "Customer said they no longer want the order.";
        saveOrder(order);
        await notifyAdmins(`❌ Order #${order.orderId} cancelled by ${order.customerName}. They do not want it.`);
        return safeSendMessage(chatId, `❌ Order #${order.orderId} is cancelled and the stock is released.`);
      }

      if (data.startsWith("helpcrypto_")) {
        const order = orders.get(Number(data.replace("helpcrypto_", "")));
        if (!order) return safeSendMessage(chatId, "Order not found.");
        await notifyAdmins(`🆘 CRYPTO HELP\n\nOrder #${order.orderId}\n${order.customerName}\n${order.telegramUsername ? "@" + order.telegramUsername : ""}\nThey still want the order but need help paying.`);
        return safeSendMessage(chatId, `✅ We have your order #${order.orderId}. Tap Support and we will help with the crypto.`);
      }

      if (data.startsWith("received_")) {
        const orderId = Number(data.replace("received_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        const viewer = { telegramId: q.from?.id, telegramUsername: q.from?.username };
        if (!orderBelongsToViewer(order, viewer)) {
          return safeSendMessage(chatId, "That order is not on this account.");
        }
        order.fulfilmentStatus = "delivered";
        order.receivedAt = new Date().toISOString();
        saveOrder(order);
        await notifyAdmins(`✅ Order #${orderId} marked received by ${order.customerName}.`);
        return safeSendMessage(chatId, `✅ Thanks. Order #${orderId} is marked as received.`);
      }

      if (data === "promotions") {
        const promos = promotionsApi.loadPromotions().filter(promo => promo.active);
        if (!promos.length) {
          return safeSendMessage(chatId, "🏷 Promotions\n\nNo promotions are running right now.", getMainMenuKeyboard(q.from?.id));
        }
        const lines = promos.map(promo => {
          const rule = promo.type === "fixed_bundle"
            ? `${promo.requiredQuantity} for ${money(promo.bundlePricePence)}`
            : promo.type === "fixed_amount"
              ? `${money(promo.discountPence)} off`
              : `${promo.discountPercent}% off`;
          return `${promo.name}\n${rule}`;
        });
        return safeSendMessage(chatId, `🏷 RUNNING PROMOTIONS\n\n${lines.join("\n\n")}`, getMainMenuKeyboard(q.from?.id));
      }

      /* REVIEWS */

      if (
        data ===
        "admin_reviews"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendPendingReviews(
          chatId
        );
      }

      /* EARNINGS */

      if (
        data ===
        "admin_earnings"
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        return sendLongMessage(
          chatId,
          getAffiliateEarningsText()
        );
      }

      /* SPEND THRESHOLD PROMO */

      if (data === "admin_spend_threshold") {
        if (!isAdmin(q.from?.id)) return;
        const promo = getSpendThresholdPromo();
        const live = promo.active;
        return safeSendMessage(chatId, `💰 SPEND THRESHOLD PROMO

Status: ${live ? "🟢 ACTIVE" : "🔴 OFF"}
Minimum spend: ${money(promo.minPence)}
Extra discount: ${promo.percent}%

When a basket reaches the minimum, the extra % is taken off the full subtotal automatically.

Customers see “Spend £X more for Y% off” or “Y% off applied!” in the shop.`, {
          reply_markup: {
            inline_keyboard: [
              [{ text: live ? "⏸ Turn Off" : "▶️ Turn On", callback_data: "admin_spend_toggle" }],
              [
                { text: "💷 Set minimum spend", callback_data: "admin_spend_set_min" },
                { text: "📊 Set percentage", callback_data: "admin_spend_set_pct" }
              ],
              [{ text: "⬅️ Promotions", callback_data: "admin_promotions" }]
            ]
          }
        });
      }

      if (data === "admin_spend_toggle") {
        if (!isAdmin(q.from?.id)) return;
        const promo = getSpendThresholdPromo();
        setMetaValue("spendThreshold:active", promo.active ? "false" : "true");
        return safeSendMessage(chatId, `✅ Spend threshold promo is now ${promo.active ? "OFF" : "ON"}.`, {
          reply_markup: { inline_keyboard: [[{ text: "💰 Spend Threshold", callback_data: "admin_spend_threshold" }]] }
        });
      }

      if (data === "admin_spend_set_min") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingSpendThreshold.set(chatId, { stage: "min" });
        return safeSendMessage(chatId, "💷 SET MINIMUM SPEND\n\nSend the amount in pounds.\n\nExample:\n150\n\n/admin to cancel.");
      }

      if (data === "admin_spend_set_pct") {
        if (!isAdmin(q.from?.id)) return;
        clearAdminInputs(chatId);
        pendingSpendThreshold.set(chatId, { stage: "pct" });
        return safeSendMessage(chatId, "📊 SET DISCOUNT PERCENT\n\nSend the percentage.\n\nExample:\n15\n\n/admin to cancel.");
      }

      /* STORE-WIDE PROMO */

      if (
        data ===
        "admin_storewide_promo"
      ) {
        if (!isAdmin(q.from?.id)) return;

        const promo = getStorewidePromo();
        const live = isStorewidePromoLive(promo);

        return safeSendMessage(
          chatId,

`🎉 STORE-WIDE PROMO

Code:
${promo.code}

Discount:
${promo.discountPercent}%

Stacks with affiliate codes:
YES

Status:
${live ? "🟢 ACTIVE" : "🔴 OFF"}

${
  live
    ? "Customers can use the promo code now."
    : "The promo code is currently disabled."
}`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: live
                      ? "⏸ Turn Promo Off"
                      : "▶️ Turn Promo On",
                    callback_data:
                      "admin_storewide_toggle"
                  }
                ],
                [
                  {
                    text:
                      "⬅️ Admin Dashboard",
                    callback_data:
                      "admin_dashboard"
                  }
                ]
              ]
            }
          }
        );
      }

      if (
        data ===
        "admin_storewide_toggle"
      ) {
        if (!isAdmin(q.from?.id)) return;

        const promo = getStorewidePromo();
        const newState = !promo.active;

        setMetaValue(
          "storewidePromo:active",
          newState ? "true" : "false"
        );

        const updated = getStorewidePromo();

        return safeSendMessage(
          chatId,
          updated.active
            ? `✅ ${updated.code} is now LIVE.

Customers can now use the code for ${updated.discountPercent}% off.

It will stay active until you manually turn it off.`
            : `⏸ ${updated.code} has been switched OFF.

Customers can no longer use the store-wide promo code.`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "🎉 Promo Settings",
                    callback_data:
                      "admin_storewide_promo"
                  }
                ],
                [
                  {
                    text:
                      "⬅️ Admin Dashboard",
                    callback_data:
                      "admin_dashboard"
                  }
                ]
              ]
            }
          }
        );
      }

      /* OPEN ADMIN ORDER */

      if (
        data.startsWith(
          "admin_order_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_order_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        return showAdminOrder(
          chatId,
          order
        );
      }

      /* PARTIAL REFUND */

      if (data.startsWith("partial_refund_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("partial_refund_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        pendingPartialRefund.set(chatId, { orderId, selected: new Set(), stage: "select" });
        return showPartialRefundSelection(chatId, orderId);
      }

      if (data.startsWith("pr_toggle_")) {
        if (!isAdmin(q.from?.id)) return;
        const parts = data.replace("pr_toggle_", "").split("_");
        const orderId = Number(parts[0]);
        const idx = Number(parts[1]);
        const state = pendingPartialRefund.get(chatId);
        if (!state || state.orderId !== orderId) return;
        if (state.selected.has(idx)) state.selected.delete(idx);
        else state.selected.add(idx);
        pendingPartialRefund.set(chatId, state);
        return showPartialRefundSelection(chatId, orderId);
      }

      if (data.startsWith("pr_confirm_")) {
        if (!isAdmin(q.from?.id)) return;
        const orderId = Number(data.replace("pr_confirm_", ""));
        const state = pendingPartialRefund.get(chatId);
        if (!state || state.orderId !== orderId) return;
        if (state.selected.size === 0) return safeSendMessage(chatId, "Select at least one item first.");
        state.stage = "message";
        pendingPartialRefund.set(chatId, state);
        return safeSendMessage(chatId, "Send the message for the customer.\n\nIt will be sent with the refunded items and credit amount.\n\nSend /skip for a default message.");
      }

      if (data.startsWith("pr_cancel_")) {
        if (!isAdmin(q.from?.id)) return;
        pendingPartialRefund.delete(chatId);
        return safeSendMessage(chatId, "Partial refund cancelled.");
      }

      /* ADMIN MARK PAID */

      if (
        data.startsWith(
          "admin_paid_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_paid_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        const result =
          await markOrderPaid(
            order
          );

        if (!result.ok) {
          return safeSendMessage(
            chatId,
            `❌ ${result.error}`
          );
        }

        await safeSendMessage(
          chatId,
          result.alreadyPaid
            ? `ℹ️ Order #${orderId} was already paid.`
            : `✅ Order #${orderId} marked paid. Reserved stock committed.`
        );

        return;
      }

      /* ADMIN TRACKING */

      if (
        data.startsWith(
          "admin_tracking_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_tracking_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (
          !order ||
          order.paymentStatus !==
          "paid"
        ) {
          return safeSendMessage(
            chatId,
            "Paid order not found."
          );
        }

        clearAdminInputs(chatId);

        pendingAdminTracking.set(
          chatId,
          orderId
        );

        return safeSendMessage(
          chatId,

`🚚 ADD TRACKING

Order:
#${orderId}

Send the tracking number.`
        );
      }

      /* ADMIN NOTE */

      if (
        data.startsWith(
          "admin_note_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_note_",
              ""
            )
          );

        if (
          !orders.has(orderId)
        ) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        clearAdminInputs(chatId);

        pendingAdminNote.set(
          chatId,
          orderId
        );

        return safeSendMessage(
          chatId,

`📝 ADD ADMIN NOTE

Order:
#${orderId}

Send the note below.`
        );
      }

      /* SEND REVIEW LINK */

      if (
        data.startsWith(
          "admin_review_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_review_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (
          !order ||
          order.paymentStatus !==
          "paid"
        ) {
          return safeSendMessage(
            chatId,
            "Paid order not found."
          );
        }

        if (!order.telegramId) {
          return safeSendMessage(
            chatId,
            "This order has no Telegram ID."
          );
        }

        const reviewUrl =
          getReviewUrl(order);

        if (!reviewUrl) {
          return safeSendMessage(
            chatId,
            "Review link could not be generated."
          );
        }

        await safeSendMessage(
          order.telegramId,

`⭐ We'd love your feedback

Order:
#${orderId}

Tap below to leave your review.`,

          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "⭐ Leave a Review",
                    url:
                      reviewUrl
                  }
                ]
              ]
            }
          }
        );

        return safeSendMessage(
          chatId,
          `✅ Review link sent for order #${orderId}.`
        );
      }

      /* CANCEL ORDER */

      if (
        data.startsWith(
          "admin_cancel_confirm_"
        )
      ) {
        if (!isAdmin(q.from?.id)) return;

        const orderId = Number(
          data.replace("admin_cancel_confirm_", "")
        );
        const order = orders.get(orderId);

        if (!order) {
          return safeSendMessage(chatId, "Order not found.");
        }

        if (order.paymentStatus !== "awaiting_payment") {
          return safeSendMessage(
            chatId,
            "This order can no longer be cancelled from the dashboard."
          );
        }

        restoreReservedStock(order);
        restoreStoreCreditForOrder(order);
        restorePersonalTenForOrder(order);

        order.paymentStatus = "cancelled";
        order.fulfilmentStatus = "cancelled";
        order.cancelledAt = new Date().toISOString();
        saveOrder(order);

        if (order.telegramId) {
          await safeSendMessage(
            order.telegramId,
            `❌ Order cancelled\n\nOrder:\n#${orderId}\n\nIf you believe this was a mistake, please contact support.`
          );
        }

        await safeSendMessage(chatId, `❌ Order #${orderId} cancelled.`);
        return showAdminOrder(chatId, order);
      }

      if (
        data.startsWith(
          "admin_cancel_"
        )
      ) {
        if (
          !isAdmin(
            q.from?.id
          )
        ) {
          return;
        }

        const orderId =
          Number(
            data.replace(
              "admin_cancel_",
              ""
            )
          );

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        if (
          order.paymentStatus !==
          "awaiting_payment"
        ) {
          return safeSendMessage(
            chatId,
            "Only unpaid orders with no submitted payment can be cancelled here."
          );
        }

        return safeSendMessage(
          chatId,

`⚠️ CANCEL ORDER #${orderId}?

This will mark the order as cancelled.`,

          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text:
                      "❌ Yes, Cancel",
                    callback_data:
                      `admin_cancel_confirm_${orderId}`
                  },
                  {
                    text:
                      "Keep Order",
                    callback_data:
                      `admin_order_${orderId}`
                  }
                ]
              ]
            }
          }
        );
      }


      /* MY ORDERS */

      if (
        data ===
        "orders"
      ) {
        const viewer = {
          telegramId:
            q.from?.id,
          telegramUsername:
            q.from?.username
        };

        const matches =
          [...orders.values()]
            .filter(
              order =>
                orderBelongsToViewer(
                  order,
                  viewer
                ) &&
                order.paymentStatus !== "cancelled"
            )
            .sort(
              (
                a,
                b
              ) =>
                new Date(
                  b.createdAt ||
                  0
                ) -
                new Date(
                  a.createdAt ||
                  0
                )
            )
            .slice(0, 10);

        if (!matches.length) {
          return safeSendMessage(
            chatId,

`📦 My Orders

No orders found yet.`
          );
        }

        const lines =
          matches.map(
            order => {
              const tracking =
                order.trackingNumber
                  ? `\nTracking: ${order.trackingNumber}${trackingLink(order.trackingNumber) ? `\n${trackingLink(order.trackingNumber)}` : ""}`
                  : "";
              const items = (order.items || [])
                .map(formatOrderItem)
                .join("\n");

              return (
                `#${order.orderId} — ` +
                `${money(order.totalPence)} — ` +
                `${getOrderStatusText(order)}\n` +
                items +
                tracking
              );
            }
          );

        return safeSendMessage(
          chatId,

`📦 My Orders

${lines.join("\n\n")}`
        );
      }

      /* SUPPORT */

      if (
        data ===
        "support"
      ) {
        if (
          !supportTelegramIds.length
        ) {
          return safeSendMessage(
            chatId,

`💬 Support

Support isn't configured yet.`
          );
        }

        pendingSupport.add(chatId);

        return safeSendMessage(
          chatId,

`💬 Support

Send your message below.`
        );
      }

      if (data.startsWith("stillwant_")) {
        const order = orders.get(Number(data.replace("stillwant_", "")));
        if (!order) return safeSendMessage(chatId, "Order not found.");
        const alreadyUsed = [...orders.values()].some(existing =>
          existing.orderId !== order.orderId &&
          existing.reminderDiscountPence &&
          String(existing.telegramId || "") === String(order.telegramId || "")
        );
        if (!order.reminderDiscountPence && !alreadyUsed) {
          const eligible = (order.items || []).reduce((sum, item) => {
            const product = productsById.get(Number(item.id));
            if (String(product?.category || item.category || "").toLowerCase() === "pharma") return sum;
            return sum + Number(item.lineTotalPence || item.totalPence || (item.pricePence || 0) * (item.quantity || 0) || 0);
          }, 0);
          const off = Math.round(eligible * 0.1);
          if (!off) return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held. The 10% does not apply to Pharma.`);
          order.reminderDiscountPence = off;
          order.discountPence = Number(order.discountPence || 0) + off;
          order.totalPence = Math.max(0, Number(order.totalPence || 0) - off);
          saveOrder(order);
          return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held.\n\n10% off applied. New total: ${money(order.totalPence)}\n\nSend the transaction hash when you have paid.`);
        }
        return safeSendMessage(chatId, `✅ Order #${order.orderId} is still held. Send the transaction hash when you have paid.`);
      }

      if (data.startsWith("nowant_")) {
        const order = orders.get(Number(data.replace("nowant_", "")));
        if (!order || order.paymentStatus === "paid") return safeSendMessage(chatId, "That order can no longer be cancelled here.");
        if (order.telegramId && String(q.from?.id) !== String(order.telegramId) && !isAdmin(q.from?.id)) return;
        if (order.paymentStatus === "cancelled") return safeSendMessage(chatId, `Order #${order.orderId} is already cancelled.`);
        restoreReservedStock(order);
        restoreStoreCreditForOrder(order);
        restorePersonalTenForOrder(order);
        order.paymentStatus = "cancelled";
        order.fulfilmentStatus = "cancelled";
        order.cancellationReason = "Customer said they no longer want the order.";
        saveOrder(order);
        await notifyAdmins(`❌ Order #${order.orderId} cancelled by ${order.customerName}. They do not want it.`);
        return safeSendMessage(chatId, `❌ Order #${order.orderId} is cancelled and the stock is released.`);
      }

      if (data.startsWith("helpcrypto_")) {
        const order = orders.get(Number(data.replace("helpcrypto_", "")));
        if (!order) return safeSendMessage(chatId, "Order not found.");
        await notifyAdmins(`🆘 CRYPTO HELP\n\nOrder #${order.orderId}\n${order.customerName}\n${order.telegramUsername ? "@" + order.telegramUsername : ""}\nThey still want the order but need help paying.`);
        return safeSendMessage(chatId, `✅ We have your order #${order.orderId}. Tap Support and we will help with the crypto.`);
      }

      if (data.startsWith("received_")) {
        const orderId = Number(data.replace("received_", ""));
        const order = orders.get(orderId);
        if (!order) return safeSendMessage(chatId, "Order not found.");
        const viewer = { telegramId: q.from?.id, telegramUsername: q.from?.username };
        if (!orderBelongsToViewer(order, viewer)) {
          return safeSendMessage(chatId, "That order is not on this account.");
        }
        order.fulfilmentStatus = "delivered";
        order.receivedAt = new Date().toISOString();
        saveOrder(order);
        await notifyAdmins(`✅ Order #${orderId} marked received by ${order.customerName}.`);
        return safeSendMessage(chatId, `✅ Thanks. Order #${orderId} is marked as received.`);
      }

      if (data === "promotions") {
        const promos = promotionsApi.loadPromotions().filter(promo => promo.active);
        if (!promos.length) {
          return safeSendMessage(chatId, "🏷 Promotions\n\nNo promotions are running right now.");
        }
        const lines = promos.map(promo => {
          const rule = promo.type === "fixed_bundle"
            ? `${promo.requiredQuantity} for ${money(promo.bundlePricePence)}`
            : promo.type === "fixed_amount"
              ? `${money(promo.discountPence)} off`
              : `${promo.discountPercent}% off`;
          return `${promo.name}\n${rule}`;
        });
        return safeSendMessage(chatId, `🏷 RUNNING PROMOTIONS\n\n${lines.join("\n\n")}`);
      }

      if (data === "stock_added") {
        const rows = db.prepare(`
          SELECT product_id, product_name, MAX(id) AS latest
          FROM stock_updates
          GROUP BY product_id
          ORDER BY latest DESC
          LIMIT 30
        `).all();
        const lines = rows
          .map(row => {
            const stock = Number(getLiveStock(row.product_id) || 0);
            return stock > 0 ? `${row.product_name}: ${stock} in stock` : null;
          })
          .filter(Boolean);
        if (!lines.length) {
          return safeSendMessage(chatId, "📦 Stock added\n\nNothing from recent additions is still in stock.");
        }
        return safeSendMessage(chatId, `📦 IN STOCK\n\n${lines.join("\n")}`);
      }

      /* REVIEWS */

      if (data === "reviews") {
        const rows = db.prepare(`
          SELECT display_name, rating, review_text
          FROM reviews
          WHERE approved = 1
          ORDER BY id DESC
          LIMIT 20
        `).all();

        if (!rows.length) {
          return safeSendMessage(
            chatId,
            "⭐ Reviews\n\nNo approved reviews yet.",
            getMainMenuKeyboard(q.from?.id)
          );
        }

        const lines = rows.map(review =>
          `${"⭐".repeat(Math.max(1, Math.min(5, Number(review.rating) || 0)))} ${review.display_name}\n${review.review_text}`
        );

        await sendLongMessage(
          chatId,
          `⭐ REVIEWS\n\n${lines.join("\n\n")}`
        );
        return safeSendMessage(chatId, "⬅️ Back to the menu.", getMainMenuKeyboard(q.from?.id));
      }

      /* INFO */

      if (
        data ===
        "info"
      ) {
        return safeSendMessage(
          chatId,

`ℹ️ Info

Minimum basket:
£50 before discount

Delivery:
£5

Tap Open Shop to launch the Mini App.`,
          getMainMenuKeyboard(q.from?.id)
        );
      }
    }
  );

  bot.on("document", async msg => {
    const chatId = msg.chat?.id;
    if (!chatId || !isAdmin(msg.from?.id) || pendingBulkStock.get(chatId) !== "csv") return;
    const doc = msg.document;
    if (!doc || !/\.csv$/i.test(doc.file_name || "")) {
      return safeSendMessage(chatId, "Send a .csv file.");
    }
    try {
      const file = await bot.getFile(doc.file_id);
      const url = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
      const response = await fetch(url);
      const raw = await response.text();
      const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const updated = [];
      const failed = [];
      for (const line of lines) {
        if (/^id\b/i.test(line)) continue;
        const parts = line.split(",").map(part => part.trim().replace(/^"|"$/g, ""));
        const productId = Number(String(parts[0] || "").replace(/[^0-9]/g, ""));
        const amount = Number(String(parts[parts.length - 1] || "").replace(/[^0-9]/g, ""));
        const product = productsById.get(productId);
        if (!product || !Number.isInteger(amount) || amount < 0) {
          failed.push(line);
          continue;
        }
        const oldStock = Number(getLiveStock(productId) ?? product.stock ?? 0);
        setInventoryStmt.run(productId, amount);
        product.stock = amount;
        await recordStockChange(product, oldStock, amount);
        updated.push(`#${productId} ${product.name}: ${amount}`);
      }
      saveProductsFile();
      pendingBulkStock.delete(chatId);
      return safeSendMessage(chatId, `✅ CSV STOCK SET\n\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}`);
    } catch (error) {
      return safeSendMessage(chatId, `Could not read that file. ${error.message || ""}`);
    }
  });

  /* =======================================================
     MESSAGE INPUTS
     ======================================================= */

  bot.on(
    "message",

    async msg => {
      const chatId =
        msg.chat?.id;

      // Auto-tracking: one or many lines of "NAME TRACKINGNUMBER"
      // Skip if any admin input is waiting
      // The Add tracking screen waits for "the next order number" after each
      // one. Anything that isn't an order number closes it, so the message
      // is handled normally (e.g. "NAME TRACKING").
      const trackState = pendingAdminTracking.get(chatId);
      if (trackState && trackState.stage === "order" && !/^#?\d+$/.test(String(msg.text || "").trim())) {
        pendingAdminTracking.delete(chatId);
      }
      const adminInputPending = pendingBulkChange.has(chatId) || pendingBulkProducts.has(chatId) || pendingBulkStock.has(chatId) || pendingBulkPrice.has(chatId) || pendingAddProduct.has(chatId) || pendingBroadcast.has(chatId) || pendingWelcome.has(chatId) || pendingGroupWelcome.has(chatId) || pendingGroupStart.has(chatId) || pendingPromotionCreate.has(chatId) || pendingPromotionEdit.has(chatId) || pendingSpendThreshold.has(chatId) || pendingAdminTrackingByName.has(chatId) || pendingAdminTracking.has(chatId);
      if (chatId && isAdmin(msg.from?.id) && msg.text && !msg.text.startsWith("/") && !adminInputPending) {
        const lines = String(msg.text).split(/\n+/).map(line => line.trim()).filter(Boolean);
        const done = [];
        const missed = [];
        for (const line of lines) {
          const trackingMatch = line.match(/\b([A-Z]{2}\d{9}[A-Z]{2})\b/i);
          if (!trackingMatch) continue;
          const tracking = trackingMatch[1].toUpperCase();
          // "#1005 TRACKING" names an order directly. In the packing chat the
          // packing-chat handler already deals with it; elsewhere (e.g. the
          // admin's own chat) it is applied to that order here.
          const byOrderId = line.replace(trackingMatch[0], "").trim().match(/^#?(\d+)$/);
          if (byOrderId) {
            if (String(chatId) === String(getPackingChatId())) continue;
            const order = orders.get(Number(byOrderId[1]));
            if (!order || order.paymentStatus !== "paid") {
              missed.push(`${line} — no paid order #${byOrderId[1]}`);
              continue;
            }
            await setOrderTracking(order, tracking);
            done.push(`#${order.orderId} · ${shippingName(order)} · ${tracking}`);
            continue;
          }
          const namePart = line.replace(trackingMatch[0], "").replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim().toLowerCase();
          const nameWords = namePart.split(/\s+/).filter(Boolean);
          if (namePart.length < 2 || !nameWords.length) continue;
          // Whole-word match on the customer name, only orders not yet sent.
          const matches = [...orders.values()]
            .filter(order => order.paymentStatus === "paid" && !order.trackingNumber && !["shipped", "delivered", "cancelled"].includes(order.fulfilmentStatus))
            .filter(order => {
              const words = String(order.customerName || "").toLowerCase().split(/[^\p{L}\p{N}'-]+/u).filter(Boolean);
              return nameWords.every(word => words.includes(word));
            });
          if (matches.length !== 1) {
            missed.push(matches.length > 1
              ? `${line} — matches ${matches.length} orders (${matches.map(o => "#" + o.orderId).join(", ")}). Use "#ORDER TRACKING" instead.`
              : line);
            continue;
          }
          const order = matches[0];
          await setOrderTracking(order, tracking);
          done.push(`#${order.orderId} · ${order.customerName} · ${tracking}`);
        }
        if (done.length || missed.length) {
          return safeSendMessage(
            chatId,
            `✅ Tracking sent (${done.length})\n\n${done.join("\n") || "None"}${missed.length ? `\n\nNot matched:\n${missed.join("\n")}` : ""}`
          );
        }
      }

      // Handle spend threshold setting input
      if (chatId && pendingSpendThreshold.has(chatId) && isAdmin(msg.from?.id) && msg.text && !msg.text.startsWith("/")) {
        const state = pendingSpendThreshold.get(chatId);
        const text = String(msg.text).trim();
        if (state.stage === "min") {
          const pounds = Number(text.replace(/[^0-9.]/g, ""));
          if (!Number.isFinite(pounds) || pounds < 0) {
            return safeSendMessage(chatId, "❌ Send a number like 150");
          }
          setMetaValue("spendThreshold:minPence", String(Math.round(pounds * 100)));
          pendingSpendThreshold.delete(chatId);
          return safeSendMessage(chatId, `✅ Minimum spend set to ${money(Math.round(pounds * 100))}.`, {
            reply_markup: { inline_keyboard: [[{ text: "💰 Spend Threshold", callback_data: "admin_spend_threshold" }]] }
          });
        }
        if (state.stage === "pct") {
          const pct = Number(text.replace(/[^0-9.]/g, ""));
          if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            return safeSendMessage(chatId, "❌ Send a percent from 0 to 100");
          }
          setMetaValue("spendThreshold:percent", String(pct));
          pendingSpendThreshold.delete(chatId);
          return safeSendMessage(chatId, `✅ Discount set to ${pct}%.`, {
            reply_markup: { inline_keyboard: [[{ text: "💰 Spend Threshold", callback_data: "admin_spend_threshold" }]] }
          });
        }
      }

      // Handle partial refund message input (including /skip)
      if (chatId && pendingPartialRefund.has(chatId) && isAdmin(msg.from?.id) && msg.text) {
        const state = pendingPartialRefund.get(chatId);
        if (state.stage === "message") {
          const text = String(msg.text).trim();
          const order = orders.get(state.orderId);
          if (!order) {
            pendingPartialRefund.delete(chatId);
            return safeSendMessage(chatId, "Order not found.");
          }
          const items = order.items || [];
          const selectedItems = [...state.selected].map(idx => items[idx]).filter(Boolean);
          const totalPence = selectedItems.reduce((sum, item) => sum + (item.lineTotalPence || (item.pricePence * item.quantity) || 0), 0);
          const itemList = selectedItems.map(formatOrderItem).join("\n");
          let customerMsg;
          if (text.toLowerCase() === "/skip" || text === "") {
            customerMsg = `We've refunded the following items as store credit:\n\n${itemList}\n\n${money(totalPence)} has been added to your store credit. Sorry for the inconvenience.`;
          } else {
            customerMsg = `${text}\n\nRefunded items:\n${itemList}\nStore credit added: ${money(totalPence)}`;
          }
          if (order.telegramId) {
            addCustomerCredit(String(order.telegramId), totalPence);
            await safeSendMessage(order.telegramId, customerMsg).catch(() => {});
          }
          if (!Array.isArray(order.adminNotes)) order.adminNotes = [];
          order.adminNotes.push({
            text: `Partial refund ${money(totalPence)}: ${selectedItems.map(i => i.name).join(", ")}`,
            at: new Date().toISOString()
          });
          saveOrder(order);
          pendingPartialRefund.delete(chatId);
          return safeSendMessage(chatId, `✅ Partial refund done for #${state.orderId}.\n${money(totalPence)} credit added and message sent.`);
        }
      }

      if (
        !chatId ||
        !msg.text ||
        msg.text.startsWith("/")
      ) {
        return;
      }

      const text =
        String(msg.text).trim();


function parseFreeTextDeal(text) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();
  const name = raw.slice(0, 80);
  const idsFor = word => {
    const w = String(word || "").trim().toLowerCase();
    if (CATEGORY_WORDS.includes(w)) return productIdsForCategoryWord(w);
    return [...productsById.values()]
      .filter(product => String(product.name || "").toLowerCase().includes(w))
      .map(product => Number(product.id));
  };
  const categoryIn = () => CATEGORY_WORDS.find(word => word !== "all" && new RegExp(`\\b${word}\\b`).test(lower)) || "all";

  if (/half\s*price|bogo|buy\s*one\s*get\s*one|b1g1|2nd\s*half|second\s*half/.test(lower)) {
    const target = lower.match(/on\s+([a-z0-9 \-]+)/i)?.[1]?.trim();
    const word = target && !CATEGORY_WORDS.includes(target) && idsFor(target).length ? target : categoryIn();
    return { kind: "cheapest_half", name, productIds: idsFor(word), requiredQuantity: 2, discountPercent: 50 };
  }

  if (/spend\s*£?\s*(\d+)/i.test(lower) && /(\d+)\s*%/.test(lower)) {
    const min = Number(lower.match(/spend\s*£?\s*(\d+)/i)[1]);
    const percent = Number(lower.match(/(\d+)\s*%/)[1]);
    return { kind: "spend", name, minPence: min * 100, percent };
  }

  if (/second|multi.?buy|3 or more|3\+|3rd/.test(lower)) {
    const target = /pouch/.test(lower) ? "pouches" : (lower.match(/on\s+([a-z0-9 \-]+)/i)?.[1]?.trim() || categoryIn());
    return { kind: "multibuy", name, productIds: idsFor(target) };
  }

  // "2 for £65 on SLU-PP-915", "3 for 100 on dihexa", "bundle of 2 for £65 on ..."
  const bundleMatch = lower.match(/(\d+)\s*for\s*£?\s*(\d+(?:\.\d{1,2})?)/);
  if (bundleMatch) {
    const requiredQuantity = Number(bundleMatch[1]);
    const price = Number(bundleMatch[2]);
    const target = lower.match(/\bon\s+([a-z0-9 \-]+)/i)?.[1]?.trim();
    const productIds = target ? idsFor(target) : [];
    // No product named, or nothing matched: build it step by step instead of
    // putting every product in the shop on the deal.
    if (requiredQuantity < 2 || !(price > 0) || !productIds.length) return null;
    return { kind: "bundle", name, productIds, bundlePricePence: Math.round(price * 100), requiredQuantity };
  }

  if (/(\d+)\s*%\s*off/.test(lower)) {
    const percent = Number(lower.match(/(\d+)\s*%\s*off/)[1]);
    const target = lower.replace(/(\d+)\s*%\s*off/, "").replace(/on|get|the|buy/g, "").trim() || "all";
    return { kind: "percent", name, productIds: idsFor(target.split(/\s+/)[0] || "all"), discountPercent: percent };
  }

  return null;
}

      if (pendingPromotionCreate.has(chatId) && isAdmin(msg.from?.id)) {
        const state = pendingPromotionCreate.get(chatId);

        if (state.stage === "describe") {
          const deal = parseFreeTextDeal(text);
          if (!deal) {
            state.stage = "name";
            state.name = text.slice(0, 80);
            pendingPromotionCreate.set(chatId, state);
            return safeSendMessage(chatId, `Product IDs for ${state.name}.\n\nSend IDs, a category, or all.\n\nExamples:\n301, 302\npouches\noils\nall`);
          }
          // Nothing is saved yet: show what was understood and let the admin
          // confirm it, then carry on through the usual questions.
          if (deal.kind === "spend") {
            state.stage = "quick_spend";
            state.spend = { minPence: deal.minPence, percent: deal.percent };
            pendingPromotionCreate.set(chatId, state);
            return safeSendMessage(chatId, `Is this right?\n\nSpend ${money(deal.minPence)}, get ${deal.percent}% off the whole order.`, {
              reply_markup: { inline_keyboard: [[
                { text: "✅ Yes, set it", callback_data: "admin_promo_quick_yes" },
                { text: "❌ Cancel", callback_data: "admin_promo_quick_no" }
              ]] }
            });
          }
          const type = deal.kind === "bundle" ? "fixed_bundle" : deal.kind;
          Object.assign(state, {
            stage: "quick_confirm",
            name: deal.name,
            type,
            productIds: deal.productIds || [],
            requiredQuantity: deal.requiredQuantity || (deal.kind === "multibuy" || deal.kind === "cheapest_half" ? 2 : 1),
            discountPercent: deal.discountPercent || (deal.kind === "multibuy" ? 15 : 0),
            discountPence: 0,
            bundlePricePence: deal.bundlePricePence || 0
          });
          pendingPromotionCreate.set(chatId, state);
          const names = state.productIds.slice(0, 15).map(id => {
            const product = productsById.get(Number(id));
            return product ? `#${id} ${product.name}${product.subtitle ? ` (${String(product.subtitle).split(" • ")[0]})` : ""}` : `#${id}`;
          });
          if (state.productIds.length > 15) names.push(`…and ${state.productIds.length - 15} more`);
          const rule = formatPromotion({ id: "new", ...state, active: true }, money).split("\n").find(line => line.startsWith("Rule:")) || "";
          return safeSendMessage(chatId, `Is this right?\n\n${state.name}\n${rule}\n\nProducts (${state.productIds.length}):\n${names.join("\n")}`, {
            reply_markup: { inline_keyboard: [
              [{ text: "✅ Yes, carry on", callback_data: "admin_promo_quick_yes" }],
              [{ text: "✏️ No, set it up step by step", callback_data: "admin_promo_quick_steps" }],
              [{ text: "❌ Cancel", callback_data: "admin_promo_quick_no" }]
            ] }
          });
        }

        if (state.stage === "name") {
          state.name = text.slice(0, 80);
          state.stage = "products";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(
            chatId,
            `Product IDs for ${state.name}.\n\nSend IDs, a category, or all.\n\nExamples:\n301, 302\npouches\noils\npharma\nall`
          );
        }

        if (state.stage === "products") {
          const raw = text.trim().toLowerCase();
          let productIds = [];
          if (raw === "all") {
            productIds = [...productsById.keys()];
          } else if (CATEGORY_WORDS.includes(raw)) {
            productIds = productIdsForCategoryWord(raw);
          } else {
            productIds = parseProductIds(text);
          }
          const missing = productIds.filter(id => !productsById.has(id) && getLiveStock(id) === null);
          if (!productIds.length || missing.length) {
            return safeSendMessage(
              chatId,
              missing.length
                ? `❌ Unknown product IDs: ${missing.join(", ")}`
                : "❌ Send product IDs, a category (pouches, orals, oils, pharma, peps), or all."
            );
          }
          state.productIds = productIds;
          state.stage = "type";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(chatId, "Promotion type?", {
            reply_markup: {
              inline_keyboard: [
                [{ text: "Percentage off", callback_data: "admin_promo_type_percent" }],
                [{ text: "Multi-buy (2nd 15% / 3+ 20%)", callback_data: "admin_promo_type_multibuy" }],
                [{ text: "Fixed amount off", callback_data: "admin_promo_type_fixed_amount" }],
                [{ text: "Fixed bundle price", callback_data: "admin_promo_type_fixed_bundle" }],
                [{ text: "Buy 2, cheapest half price", callback_data: "admin_promo_type_cheapest_half" }],
                [{ text: "Buy 3 cheapest free", callback_data: "admin_promo_type_cheapest_free" }]
              ]
            }
          });
        }

        if (state.stage === "qty") {
          const requiredQuantity = Number(text);
          if (!Number.isInteger(requiredQuantity) || requiredQuantity < 1) {
            return safeSendMessage(chatId, "❌ Send a whole number of 1 or more.");
          }
          state.requiredQuantity = requiredQuantity;
          state.stage = "value";
          pendingPromotionCreate.set(chatId, state);
          if (state.type === "percent") {
            return safeSendMessage(chatId, "Discount percent.\n\nExample:\n40");
          }
          if (state.type === "fixed_bundle") {
            return safeSendMessage(chatId, "Bundle price for that quantity.\n\nExample:\n80 or 80.00");
          }
          return safeSendMessage(chatId, "Amount off each eligible unit.\n\nExample:\n10");
        }

        if (state.stage === "value") {
          if (state.type === "percent") {
            const discountPercent = Number(text);
            if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100) {
              return safeSendMessage(chatId, "❌ Send a percent from 1 to 100.");
            }
            state.discountPercent = discountPercent;
          } else {
            const pence = parseMoneyToPence(text);
            if (pence === null || pence < 0) {
              return safeSendMessage(chatId, "❌ Send a price like 80 or 12.50");
            }
            if (state.type === "fixed_bundle") state.bundlePricePence = pence;
            else state.discountPence = pence;
          }
          state.stage = "stack_deals";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(chatId, "Stack this with other deals on the same products?", {
            reply_markup: {
              inline_keyboard: [[
                { text: "Yes, stack deals", callback_data: "admin_promo_stack_deals_yes" },
                { text: "No, best deal only", callback_data: "admin_promo_stack_deals_no" }
              ]]
            }
          });
        }

        if (state.stage === "end") {
          const raw = text.trim().toLowerCase();
          if (raw === "-" || raw === "none") state.endsAt = null;
          else if (raw === "tonight") {
            const end = new Date();
            end.setHours(23, 59, 0, 0);
            state.endsAt = end.toISOString();
          } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            state.endsAt = new Date(raw + "T23:59:00").toISOString();
          } else {
            return safeSendMessage(chatId, "Send a date like 2026-11-02, tonight, or -.");
          }
          state.stage = "confirm";
          pendingPromotionCreate.set(chatId, state);
          const draft = {
            id: "new",
            name: state.name,
            type: state.type,
            productIds: state.productIds,
            requiredQuantity: state.requiredQuantity,
            discountPercent: state.discountPercent,
            discountPence: state.discountPence,
            bundlePricePence: state.bundlePricePence,
            stackWithDeals: state.stackWithDeals,
            stackWithAffiliate: state.stackWithAffiliate,
            maxUnits: state.maxUnits,
            oneBuyer: state.oneBuyer,
            endsAt: state.endsAt,
            active: true
          };
          return safeSendMessage(chatId, `Save this promotion?\n\n${formatPromotion(draft, money)}\nEnds: ${state.endsAt ? new Date(state.endsAt).toLocaleString("en-GB") : "no end date"}`, {
            reply_markup: { inline_keyboard: [
              [{ text: "✅ Save and tell customers", callback_data: "admin_promo_save" }],
              [{ text: "✅ Save without telling customers", callback_data: "admin_promo_save_quiet" }],
              [{ text: "Cancel", callback_data: "admin_promotions" }]
            ] }
          });
        }

        if (state.stage === "limit") {
          const raw = text.trim();
          const maxUnits = raw === "-" ? 0 : Number(raw);
          if (raw !== "-" && (!Number.isInteger(maxUnits) || maxUnits < 1)) {
            return safeSendMessage(chatId, "Send a whole number, or - for no limit.");
          }
          state.maxUnits = maxUnits;
          state.stage = "onebuyer";
          pendingPromotionCreate.set(chatId, state);
          return safeSendMessage(chatId, "Only one buyer can use this deal?", {
            reply_markup: {
              inline_keyboard: [[
                { text: "Yes, one buyer", callback_data: "admin_promo_one_yes" },
                { text: "No limit", callback_data: "admin_promo_one_no" }
              ]]
            }
          });
        }

        return;
      }

      if (pendingPromotionEdit.has(chatId) && isAdmin(msg.from?.id)) {
        const state = pendingPromotionEdit.get(chatId);

        if (state.stage === "id") {
          const promo = promotionsApi.getPromotion(Number(String(text).replace(/^#/, "")));
          if (!promo) {
            return safeSendMessage(chatId, "❌ Promotion not found. Send the ID, or /admin to cancel.");
          }

          if (state.mode === "toggle") {
            promo.active = !promo.active;
            promotionsApi.savePromotion(promo);
            pendingPromotionEdit.delete(chatId);
            return safeSendMessage(
              chatId,
              promo.active ? `✅ #${promo.id} is ACTIVE.` : `⏸ #${promo.id} is PAUSED.`
            );
          }

          if (state.mode === "delete") {
            promotionsApi.deletePromotion(promo.id);
            pendingPromotionEdit.delete(chatId);
            return safeSendMessage(chatId, `🗑 Promotion #${promo.id} deleted.`);
          }

          state.stage = "field";
          state.id = promo.id;
          pendingPromotionEdit.set(chatId, state);
          return safeSendMessage(
            chatId,
            `${formatPromotion(promo, money)}\n\nWhat should change?\n\nReply with one of:\nname\nproducts\npercent\nqty\nprice\nstack\ntype`
          );
        }

        if (state.stage === "field") {
          const field = text.toLowerCase();
          if (!["name", "products", "percent", "qty", "price", "stack", "type"].includes(field)) {
            return safeSendMessage(chatId, "Reply with name, products, percent, qty, price, stack, or type.");
          }
          state.stage = "value";
          state.field = field;
          pendingPromotionEdit.set(chatId, state);
          if (field === "type") {
            return safeSendMessage(chatId, "Send the new type:\n\nhalf — buy 2, cheapest half price\nfree — buy 3, cheapest free\nmultibuy — 2nd 15% / 3+ 20%\npercent — % off each item");
          }
          if (field === "products") {
            return safeSendMessage(chatId, "Send product IDs, or a category: pouches, orals, oils, peps, pharma, all.");
          }
          return safeSendMessage(chatId, `Send the new ${field}.`);
        }

        if (state.stage === "value") {
          const promo = promotionsApi.getPromotion(state.id);
          if (!promo) {
            pendingPromotionEdit.delete(chatId);
            return safeSendMessage(chatId, "Promotion not found.");
          }

          if (state.field === "name") promo.name = text.slice(0, 80);

          if (state.field === "type") {
            const word = text.trim().toLowerCase();
            const types = { half: "cheapest_half", free: "cheapest_free", multibuy: "multibuy", percent: "percent" };
            if (!types[word]) return safeSendMessage(chatId, "Reply half, free, multibuy or percent.");
            promo.type = types[word];
            if (promo.type === "cheapest_half") promo.requiredQuantity = Math.max(2, Number(promo.requiredQuantity || 2));
            if (promo.type === "cheapest_free") promo.requiredQuantity = Math.max(2, Number(promo.requiredQuantity || 3));
            if (promo.type === "multibuy") promo.requiredQuantity = 2;
            if (promo.type === "percent" && !(Number(promo.discountPercent) > 0)) {
              promotionsApi.savePromotion(promo);
              pendingPromotionEdit.delete(chatId);
              return safeSendMessage(chatId, `✅ #${promo.id} is now a percent promotion, but it has no percent yet. Edit it again and choose percent.`);
            }
          }

          if (state.field === "products") {
            const word = text.trim().toLowerCase();
            const productIds = CATEGORY_WORDS.includes(word) ? productIdsForCategoryWord(word) : parseProductIds(text);
            const missing = productIds.filter(id => !productsById.has(id));
            if (!productIds.length || missing.length) {
              return safeSendMessage(
                chatId,
                missing.length
                  ? `❌ Unknown product IDs: ${missing.join(", ")}`
                  : "❌ Send at least one product ID."
              );
            }
            promo.productIds = productIds;
          }

          if (state.field === "percent") {
            const discountPercent = Number(text);
            if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100) {
              return safeSendMessage(chatId, "❌ Send a percent from 1 to 100.");
            }
            promo.discountPercent = discountPercent;
            promo.type = "percent";
          }

          if (state.field === "qty") {
            const requiredQuantity = Number(text);
            if (!Number.isInteger(requiredQuantity) || requiredQuantity < 1) {
              return safeSendMessage(chatId, "❌ Send a whole number of 1 or more.");
            }
            promo.requiredQuantity = requiredQuantity;
          }

          if (state.field === "price") {
            const pence = parseMoneyToPence(text);
            if (pence === null || pence < 0) {
              return safeSendMessage(chatId, "❌ Send a price like 80 or 12.50");
            }
            if (promo.type === "fixed_bundle") promo.bundlePricePence = pence;
            else {
              promo.discountPence = pence;
              if (promo.type !== "fixed_amount") promo.type = "fixed_amount";
            }
          }

          if (state.field === "stack") {
            const answer = text.toLowerCase();
            if (!["yes", "no"].includes(answer)) {
              return safeSendMessage(chatId, "Reply yes or no.");
            }
            promo.stackWithAffiliate = answer === "yes";
          }

          promotionsApi.savePromotion(promo);
          pendingPromotionEdit.delete(chatId);
          return safeSendMessage(chatId, `✅ Promotion #${promo.id} updated.\n\n${formatPromotion(promo, money)}`);
        }

        return;
      }

      if (pendingPriceChange.has(chatId) && isAdmin(msg.from?.id)) {
        const state = pendingPriceChange.get(chatId);

        if (state.stage === "product") {
          const productId = Number(String(text).replace(/^#/, ""));
          const product = productsById.get(productId);
          if (!product) {
            return safeSendMessage(chatId, "❌ Product not found.");
          }
          state.stage = "price";
          state.productId = productId;
          pendingPriceChange.set(chatId, state);
          const current = getEffectivePricePence(product, promotionsApi.getPriceOverride);
          return safeSendMessage(
            chatId,
            `${product.name}\n\nCurrent selling price: ${money(current)}\nCatalogue price: ${money(product.pricePence)}\n\nSend the new price, or the word reset to use products.json again.`
          );
        }

        if (state.stage === "price") {
          const product = productsById.get(state.productId);
          if (text.toLowerCase() === "reset") {
            promotionsApi.clearPriceOverride(state.productId);
            pendingPriceChange.delete(chatId);
            return safeSendMessage(
              chatId,
              `✅ ${product?.name || "Product"} is back to the catalogue price ${money(product?.pricePence || 0)}.`
            );
          }
          const pence = parseMoneyToPence(text);
          if (pence === null) {
            return safeSendMessage(chatId, "❌ Send a price like 24.99, or reset.");
          }
          promotionsApi.setPriceOverride(state.productId, pence);
          pendingPriceChange.delete(chatId);
          return safeSendMessage(
            chatId,
            `✅ Price updated\n\n${product?.name}\nNew price: ${money(pence)}\n\nCheckout will use this price. products.json was not edited.`
          );
        }
      }

      /* APPROVE BY NAME */

      if (pendingAdminApproveByName.has(chatId) && isAdmin(msg.from?.id)) {
        const waiting = [...orders.values()].filter(order =>
          order.paymentStatus === "payment_submitted" ||
          order.paymentStatus === "awaiting_payment" ||
          order.paymentStatus === "cancelled"
        );
        const matches = findOrdersByName(text, waiting);
        if (!matches.length) {
          return safeSendMessage(chatId, "No waiting order for that name. Send another name, or /admin to stop.");
        }
        if (matches.length > 1 && matches.filter(order => order.paymentStatus === "payment_submitted").length !== 1) {
          const lines = matches.slice(0, 8).map(order => `#${order.orderId} · ${order.customerName} · ${getOrderStatusText(order)} · ${money(order.totalPence)}`);
          return safeSendMessage(chatId, `More than one match:\n\n${lines.join("\n")}\n\nSend a fuller name, or the order number with /paid.`);
        }
        const order = matches.find(item => item.paymentStatus === "payment_submitted") || matches[0];
        const result = await markOrderPaid(order);
        if (!result.ok) return safeSendMessage(chatId, `❌ ${result.error}`);
        await safeSendMessage(chatId, `✅ Approved\n\n#${order.orderId}\n${order.customerName}\n${money(order.totalPence)}\n\nStock updated. Send the next name, or /admin to stop.`);
        return;
      }

      /* TRACKING BY NAME */

      if (pendingAdminTrackingByName.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const done = [];
        const failed = [];
        for (const line of lines) {
          const parts = line.split(/\s+/);
          if (parts.length < 2) {
            failed.push(`${line}: needs a name and tracking`);
            continue;
          }
          const trackingNumber = parts.at(-1);
          const name = parts.slice(0, -1).join(" ");
          const toSend = [...orders.values()].filter(order =>
            order.paymentStatus === "paid" &&
            order.fulfilmentStatus !== "shipped" &&
            order.fulfilmentStatus !== "delivered"
          );
          const matches = findOrdersByName(name, toSend);
          if (!matches.length) {
            failed.push(`${name}: no To send order`);
            continue;
          }
          if (matches.length > 1) {
            failed.push(`${name}: more than one match`);
            continue;
          }
          const order = matches[0];
          await setOrderTracking(order, trackingNumber);
          done.push(`#${order.orderId} ${order.customerName} · ${trackingNumber}`);
        }
        return safeSendMessage(chatId, `🚚 TRACKING\n\n${done.length ? "Sent:\n" + done.join("\n") : "None sent."}${failed.length ? "\n\nSkipped:\n" + failed.join("\n") : ""}\n\nSend more, or /admin to stop.`);
      }

      if (pendingAdminCustomer.has(chatId) && isAdmin(msg.from?.id)) {
        const matches = findOrdersByName(text, [...orders.values()]).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        if (!matches.length) return safeSendMessage(chatId, "No orders for that name. Send another, or /admin to stop.");
        const latest = matches[0];
        const credit = getCustomerCredit(latest.telegramId);
        const recent = matches.slice(0, 5).map(order => `#${order.orderId} · ${getOrderStatusText(order)} · ${money(order.totalPence)}`);
        await safeSendMessage(chatId, `👤 ${latest.customerName}\n${latest.telegramUsername ? "@" + normaliseUsername(latest.telegramUsername) : "No Telegram handle"}\nStore credit: ${money(credit)}\n\nRecent:\n${recent.join("\n")}`);
        await sendLabelParts(chatId, latest);
        return safeSendMessage(chatId, "Send another name, or /admin to stop.");
      }

      /* ADMIN FIND ORDER */

      if (
        pendingAdminOrderLookup.has(
          chatId
        ) &&
        isAdmin(msg.from?.id)
      ) {
        const query = text.replace(/^[#@]/, "").trim().toLowerCase();
        const orderId = Number(query);
        const matches = [...orders.values()].filter(order =>
          (Number.isInteger(orderId) && order.orderId === orderId) ||
          String(order.customerName || "").toLowerCase().includes(query) ||
          String(order.telegramUsername || "").toLowerCase().includes(query) ||
          String(order.telegramId || "") === query ||
          String(order.phone || "").toLowerCase().includes(query) ||
          String(order.address || "").toLowerCase().includes(query) ||
          String(order.trackingNumber || "").toLowerCase().includes(query) ||
          (order.items || []).some(item => String(item.name || "").toLowerCase().includes(query))
        ).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

        if (!matches.length) {
          return safeSendMessage(chatId, "Nothing found. Send another name or number, or /admin to stop.");
        }
        if (matches.length === 1) {
          await showAdminOrder(chatId, matches[0]);
          return safeSendMessage(chatId, "Send another search, or /admin to stop.");
        }
        await showOrderList(chatId, `🔎 ${matches.length} MATCHES`, matches.slice(0, 20));
        return safeSendMessage(chatId, "Send another search, or /admin to stop.");
      }

      /* ADMIN TRACKING INPUT */

      if (
        pendingAdminTracking.has(
          chatId
        ) &&
        isAdmin(msg.from?.id)
      ) {
        const trackingState = pendingAdminTracking.get(chatId);
        if (trackingState && trackingState.stage === "order") {
          const nextId = Number(String(text).replace(/^#/, ""));
          const nextOrder = orders.get(nextId);
          if (!nextOrder || nextOrder.paymentStatus !== "paid") {
            return safeSendMessage(chatId, "Paid order not found. Send another number, or /admin to stop.");
          }
          pendingAdminTracking.set(chatId, nextId);
          return safeSendMessage(chatId, `🚚 ADD TRACKING\n\nOrder #${nextId}\n\nSend the tracking number.`);
        }

        const orderId = trackingState;

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        const saved = await setOrderTracking(order, text);

        pendingAdminTracking.set(chatId, { stage: "order" });
        await safeSendMessage(
          chatId,
          `✅ Tracking saved\n\nOrder #${orderId}\n${saved}\n\nThe customer has been sent it and can see it in My Orders.\n\nSend the next order number, or /admin to stop.`
        );

        return;
      }

      /* ADMIN NOTE INPUT */

      if (
        pendingAdminNote.has(
          chatId
        ) &&
        isAdmin(msg.from?.id)
      ) {
        const noteState = pendingAdminNote.get(chatId);
        if (noteState && noteState.stage === "order") {
          const nextId = Number(String(text).replace(/^#/, ""));
          const nextOrder = orders.get(nextId);
          if (!nextOrder) return safeSendMessage(chatId, "Order not found. Send another number, or /admin to stop.");
          pendingAdminNote.set(chatId, nextId);
          return safeSendMessage(chatId, `📝 NOTE\n\nOrder #${nextId}\n\nSend the note.`);
        }

        const orderId = noteState;

        const order =
          orders.get(orderId);

        if (!order) {
          return safeSendMessage(
            chatId,
            "Order not found."
          );
        }

        if (
          !Array.isArray(
            order.adminNotes
          )
        ) {
          order.adminNotes = [];
        }

        order.adminNotes.push({
          text:
            text.slice(
              0,
              1000
            ),
          createdAt:
            new Date().toISOString()
        });

        saveOrder(order);

        pendingAdminNote.set(chatId, { stage: "order" });
        return safeSendMessage(
          chatId,
          `✅ Note added to order #${orderId}.\n\nSend the next order number, or /admin to stop.`
        );
      }

      if (pendingBulkProducts.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const added = [];
        const failed = [];
        let nextId = Math.max(0, ...products.map(product => Number(product.id) || 0));

        for (const line of lines) {
          const parts = line.split("|").map(part => part.trim());
          const [name, category, priceRaw, stockRaw, subtitle = ""] = parts;
          const price = Number(String(priceRaw || "").replace("£", ""));
          const stock = Number(stockRaw);
          if (!name || !category || !Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
            failed.push(line);
            continue;
          }
          nextId += 1;
          const section = parts[5] || guessSection(name, category);
          const product = {
            id: nextId,
            name,
            subtitle,
            category,
            section,
            pricePence: Math.round(price * 100),
            stock,
            unit: "items",
            purchasable: true
          };
          products.push(product);
          productsById.set(nextId, product);
          setInventoryStmt.run(nextId, stock);
          added.push(`#${nextId} ${name} — ${money(product.pricePence)} — stock ${stock}`);
        }

        writeFileSync(
          PRODUCTS_FILE,
          JSON.stringify(products.map(({ priceOverridden, cataloguePricePence, ...item }) => item), null, 2)
        );
        return safeSendMessage(
          chatId,
          `✅ PRODUCTS ADDED\n\n${added.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`
        );
      }

      if (pendingAddProduct.has(chatId) && isAdmin(msg.from?.id)) {
        const state = pendingAddProduct.get(chatId);
        if (state.stage === "name") {
          state.name = text.trim();
          state.stage = "description";
          pendingAddProduct.set(chatId, state);
          return safeSendMessage(chatId, "Send the line under the name, for example 50 tablets per tub.\n\nSend - if you do not want one.");
        }
        if (state.stage === "description") {
          state.subtitle = text.trim() === "-" ? "" : text.trim();
          state.stage = "category";
          pendingAddProduct.set(chatId, state);
          return safeSendMessage(chatId, "Send the category: Oils, Orals, Pharma or Peps.");
        }
        if (state.stage === "category") {
          state.category = text.trim();
          state.stage = "price";
          pendingAddProduct.set(chatId, state);
          return safeSendMessage(chatId, "Send the price in pounds, for example 32 or 32.50");
        }
        if (state.stage === "price") {
          const pounds = Number(text.replace("£", ""));
          if (!Number.isFinite(pounds) || pounds < 0) {
            return safeSendMessage(chatId, "Send a price like 32 or 32.50");
          }
          state.pricePence = Math.round(pounds * 100);
          state.stage = "stock";
          pendingAddProduct.set(chatId, state);
          return safeSendMessage(chatId, "Send the starting stock number.");
        }
        if (state.stage === "stock") {
          const stock = Number(text);
          if (!Number.isInteger(stock) || stock < 0) {
            return safeSendMessage(chatId, "Send a whole number of 0 or more.");
          }
          const nextId = Math.max(0, ...products.map(product => Number(product.id) || 0)) + 1;
          const product = {
            id: nextId,
            name: state.name,
            subtitle: state.subtitle || "",
            category: state.category,
            section: guessSection(state.name, state.category),
            pricePence: state.pricePence,
            stock,
            unit: "items",
            purchasable: true
          };
          products.push(product);
          productsById.set(nextId, product);
          setInventoryStmt.run(nextId, stock);
          writeFileSync(
            PRODUCTS_FILE,
            JSON.stringify(products.map(({ priceOverridden, cataloguePricePence, ...item }) => item), null, 2)
          );
          pendingAddProduct.delete(chatId);
          return safeSendMessage(chatId, `✅ Product added\n\n#${nextId} ${product.name}\n${money(product.pricePence)}\nStock: ${stock}`);
        }
      }

      if (pendingGroupStart.has(chatId) && isAdmin(msg.from?.id)) {
        pendingGroupStart.delete(chatId);
        setMetaValue("group_start", text.slice(0, 1000));
        return safeSendMessage(chatId, "✅ Group /start message saved.");
      }

      if (pendingGroupWelcome.has(chatId) && isAdmin(msg.from?.id)) {
        pendingGroupWelcome.delete(chatId);
        setMetaValue("group_welcome", text.slice(0, 1000));
        return safeSendMessage(chatId, "✅ Group welcome saved.");
      }

      if (pendingWelcome.has(chatId) && isAdmin(msg.from?.id)) {
        pendingWelcome.delete(chatId);
        setMetaValue("welcome_message", text.slice(0, 1000));
        return safeSendMessage(chatId, "✅ Welcome message saved. It shows on /start.");
      }

      if (pendingSections.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const done = [];
        const failed = [];
        for (const line of lines) {
          const match = line.match(/^#?(\d+)\s+(.+)$/);
          if (!match) { failed.push(line); continue; }
          const product = productsById.get(Number(match[1]));
          if (!product) { failed.push(line + " (no product)"); continue; }
          product.section = match[2].trim();
          done.push(`#${product.id} ${product.name} → ${product.section}`);
        }
        saveProductsFile();
        return safeSendMessage(chatId, `✅ SECTIONS SET\n\n${done.join("\n") || "None"}${failed.length ? "\n\nSkipped:\n" + failed.join("\n") : ""}\n\nSend another, or /admin to stop.`);
      }

      if (pendingBulkChange.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const done = [];
        const failed = [];
        let nextId = Math.max(0, ...products.map(product => Number(product.id) || 0));
        for (const line of lines) {
          const [main, namePart, subtitlePart, sectionPart, categoryPart] = line.split("|").map(part => part.trim());
          const idMatch = main.match(/^#?(\d+)\b/);
          const isIdLine = idMatch && /^#?\d+(\s+([+-]\d+|£\s*\d+(?:\.\d+)?|remove)\b)*$/i.test(main);
          if (isIdLine) {
            const product = productsById.get(Number(idMatch[1]));
            if (!product) { failed.push(`${line} (no product)`); continue; }
            if (/\bremove\b/i.test(main)) {
              product.purchasable = false;
              setInventoryStmt.run(product.id, 0);
              product.stock = 0;
              done.push(`Removed #${product.id} ${product.name}`);
              continue;
            }
            const change = main.match(/([+-])(\d+)/);
            const price = main.match(/£\s*(\d+(?:\.\d+)?)/);
            if (change) {
              const oldStock = Number(getLiveStock(product.id) ?? product.stock ?? 0);
              const delta = Number(change[2]) * (change[1] === "-" ? -1 : 1);
              const newStock = Math.max(0, oldStock + delta);
              setInventoryStmt.run(product.id, newStock);
              product.stock = newStock;
              notifyRestockIfBack(product.id, oldStock, newStock).catch(() => {});
            }
            if (price) promotionsApi.setPriceOverride(product.id, Math.round(Number(price[1]) * 100));
            if (namePart) product.name = namePart;
            if (subtitlePart) product.subtitle = subtitlePart;
            if (sectionPart) product.section = sectionPart;
            if (categoryPart) product.category = categoryPart;
            done.push(`#${product.id} ${product.name}`);
            continue;
          }
          const parts = line.split("|").map(part => part.trim());
          const [name, category, priceRaw, stockRaw, subtitle = ""] = parts;
          const price = Number(String(priceRaw || "").replace("£", ""));
          const stock = Number(stockRaw);
          if (!name || !category || !Number.isFinite(price) || !Number.isInteger(stock)) {
            failed.push(line);
            continue;
          }
          nextId += 1;
          const section = parts[5] || guessSection(name, category);
          const product = { id: nextId, name, subtitle, category, section, pricePence: Math.round(price * 100), stock, unit: "items", purchasable: true };
          products.push(product);
          productsById.set(nextId, product);
          setInventoryStmt.run(nextId, stock);
          done.push(`Added #${nextId} ${name}`);
        }
        saveProductsFile();
        return safeSendMessage(chatId, `✅ UPDATED\n\n${done.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`);
      }

      if (pendingBulkSubtitle.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const updated = [];
        const failed = [];
        for (const line of lines) {
          const match = line.match(/^#?(\d+)\s+(.+)$/);
          const product = match ? productsById.get(Number(match[1])) : null;
          if (!product) { failed.push(line); continue; }
          product.subtitle = match[2].trim();
          updated.push(`#${product.id} ${product.name}`);
        }
        writeFileSync(PRODUCTS_FILE, JSON.stringify(products, null, 2));
        return safeSendMessage(chatId, `✅ DESCRIPTIONS SET\n\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`);
      }

      if (pendingOrderLimit.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const updated = [];
        const failed = [];
        for (const line of lines) {
          const parts = line.replace(/^#/, "").trim().split(/\s+/);
          const maxQty = Number(parts.pop());
          const label = parts.join(" ");
          if (!Number.isInteger(maxQty) || maxQty < 0 || !label) {
            failed.push(line);
            continue;
          }
          const byId = productsById.get(Number(label));
          const matches = byId
            ? [byId]
            : products.filter(product => String(product.category || product.section || "").toLowerCase() === label.toLowerCase());
          if (!matches.length) {
            failed.push(line);
            continue;
          }
          for (const product of matches) {
            if (maxQty === 0) db.prepare("DELETE FROM product_limits WHERE product_id = ?").run(product.id);
            else db.prepare("INSERT INTO product_limits (product_id, max_qty) VALUES (?, ?) ON CONFLICT(product_id) DO UPDATE SET max_qty = excluded.max_qty").run(product.id, maxQty);
          }
          updated.push(`${label}: ${matches.length} set to ${maxQty === 0 ? "no limit" : maxQty}`);
        }
        return safeSendMessage(chatId, `✅ LIMITS SET\n\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`);
      }

      if (pendingAddCredit.has(chatId) && isAdmin(msg.from?.id)) {
        const state = pendingAddCredit.get(chatId);
        if (state.stage === "who") {
          const raw = text.trim();
          let telegramId = raw.replace(/^@/, "").trim();
          if (!/^\d+$/.test(telegramId)) {
            const wanted = telegramId.toLowerCase();
            const fromOrders = [...orders.values()].find(order =>
              String(order.telegramUsername || "").replace(/^@/, "").toLowerCase() === wanted
            );
            const fromHandles = findUserByHandle(wanted);
            telegramId = fromOrders?.telegramId ? String(fromOrders.telegramId) : (fromHandles?.telegram_id ? String(fromHandles.telegram_id) : "");
          }
          if (!telegramId) return safeSendMessage(chatId, "Could not find that person. Send a Telegram ID, or /admin to stop.");
          state.telegramId = telegramId;
          state.stage = "amount";
          pendingAddCredit.set(chatId, state);
          return safeSendMessage(chatId, `Current credit: ${money(getCustomerCredit(telegramId))}\n\nSend how many pounds to add. Example: 10`);
        }
        const pounds = Number(text.replace("£", ""));
        if (!Number.isFinite(pounds) || pounds <= 0) return safeSendMessage(chatId, "Send an amount like 10, or /admin to stop.");
        const pence = Math.round(pounds * 100);
        const balance = state.mode === "remove"
          ? addCustomerCredit(state.telegramId, -pence)
          : addCustomerCredit(state.telegramId, pence);
        const safeBalance = Math.max(0, balance);
        if (balance < 0) addCustomerCredit(state.telegramId, -balance);
        if (state.mode === "remove") {
          await safeSendMessage(state.telegramId, `💳 ${money(pence)} store credit has been removed. You now have ${money(Math.max(0, getCustomerCredit(state.telegramId)))}.`);
        } else {
          await safeSendMessage(state.telegramId, `💳 ${money(pence)} store credit has been added. You now have ${money(getCustomerCredit(state.telegramId))}. Redeem a code in Store Credit, then enter it in the shop.`);
        }
        pendingAddCredit.set(chatId, { stage: "who", mode: state.mode });
        return safeSendMessage(chatId, `✅ ${state.mode === "remove" ? "Removed" : "Added"} ${money(pence)}. New balance: ${money(getCustomerCredit(state.telegramId))}.\n\nSend another ID, or /admin to stop.`);
      }

      if (pendingBroadcast.has(chatId) && isAdmin(msg.from?.id)) {
        await sendCustomerBroadcast(text.slice(0, 3500));
        return safeSendMessage(chatId, "✅ Message sent.\n\nSend another, or /admin to stop.");
      }

      if (pendingBulkPrice.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const updated = [];
        const failed = [];
        for (const line of lines) {
          const parts = line.replace(/^#/, "").split(/\s+/);
          const productId = Number(parts[0]);
          const pounds = Number(String(parts[1] || "").replace("£", ""));
          const product = productsById.get(productId);
          if (!product || !Number.isFinite(pounds) || pounds < 0) {
            failed.push(line);
            continue;
          }
          promotionsApi.setPriceOverride(productId, Math.round(pounds * 100));
          updated.push(`${product.name}: ${money(Math.round(pounds * 100))}`);
        }
        return safeSendMessage(
          chatId,
          `✅ PRICES SET\n\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`
        );
      }

      if (pendingBulkCost.has(chatId) && isAdmin(msg.from?.id)) {
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const updated = [];
        const failed = [];
        for (const line of lines) {
          const parts = line.replace(/^#/, "").split(/\s+/);
          const productId = Number(parts[0]);
          const costPence = Math.round(Number(parts[1]) * 100);
          const product = productsById.get(productId);
          if (!product || !Number.isFinite(costPence) || costPence < 0) {
            failed.push(line);
            continue;
          }
          db.prepare(`
            INSERT INTO product_costs (product_id, cost_pence)
            VALUES (?, ?)
            ON CONFLICT(product_id) DO UPDATE SET cost_pence = excluded.cost_pence
          `).run(productId, costPence);
          updated.push(`${product.name}: ${money(costPence)}`);
        }
        pendingBulkCost.delete(chatId);
        return safeSendMessage(
          chatId,
          `✅ BULK COST\n\nUpdated ${updated.length}:\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}`
        );
      }

      if (pendingBulkStock.has(chatId) && isAdmin(msg.from?.id)) {
        try {
          const fresh = JSON.parse(readFileSync(PRODUCTS_FILE, "utf8"));
          if (Array.isArray(fresh)) {
            for (const item of fresh) {
              const id = Number(item.id);
              if (!productsById.has(id)) {
                products.push(item);
                productsById.set(id, item);
              }
            }
          }
        } catch {}
        const mode = pendingBulkStock.get(chatId);
        const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
        const updated = [];
        const failed = [];

        for (const line of lines) {
          const parts = line.replace(/^#/, "").trim().split(/\s+/);
          const productId = Number(String(parts[0] || "").replace(/[^0-9]/g, ""));
          const amount = Number(String(parts[1] || "").replace(/[^0-9]/g, ""));
          const product = productsById.get(productId) || products.find(item => Number(item.id) === productId);
          if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(amount) || amount < 0) {
            failed.push(`${line} (bad line)`);
            continue;
          }
          if (!product && getLiveStock(productId) === null) {
            setInventoryStmt.run(productId, amount);
            updated.push(`#${productId}: ${amount}`);
            continue;
          }
          const oldStock = Number(getLiveStock(productId) ?? product?.stock ?? 0);
          const newStock = mode === "add" ? oldStock + amount : amount;
          setInventoryStmt.run(productId, newStock);
          if (product) {
            product.stock = newStock;
            await recordStockChange(product, oldStock, newStock);
          }
          const name = product?.name || `#${productId}`;
          updated.push(mode === "add" ? `${name}: ${oldStock} + ${amount} = ${newStock}` : `${name}: ${newStock}`);
        }

        saveProductsFile();
        const addedLines = updated.filter(line => line.includes("+"));
        if (addedLines.length) await sendRestockNotices(addedLines.map(line => line.split(":")[0] + " is back in stock"));

        return safeSendMessage(
          chatId,
          `✅ STOCK UPDATED\n\n${updated.join("\n") || "None"}${failed.length ? `\n\nSkipped:\n${failed.join("\n")}` : ""}\n\nSend another, or /admin to stop.`
        );
      }

      /* STOCK ADJUSTMENT */

      if (
        pendingStockAdjustment.has(
          chatId
        ) &&
        isAdmin(msg.from?.id)
      ) {
        const state =
          pendingStockAdjustment.get(
            chatId
          );

        if (
          state.stage ===
          "product"
        ) {
          const productId =
            Number(
              text.replace(
                /^#/,
                ""
              )
            );

          const product =
            productsById.get(
              productId
            );

          if (!product) {
            return safeSendMessage(
              chatId,

`❌ Product not found.

Send a valid product ID or use /admin to start again.`
            );
          }

          state.stage =
            "amount";

          state.productId =
            productId;

          pendingStockAdjustment.set(
            chatId,
            state
          );

          return safeSendMessage(
            chatId,

`✏️ ${product.name}

Current stock:
${getLiveStock(productId)}

Send the NEW total stock number.

Example:
25`
          );
        }

        if (
          state.stage ===
          "amount"
        ) {
          const newStock =
            Number(text);

          if (
            !Number.isInteger(
              newStock
            ) ||
            newStock < 0
          ) {
            return safeSendMessage(
              chatId,

`❌ Send a whole number of 0 or more.

Example:
25`
            );
          }

          const product =
            productsById.get(
              state.productId
            );

          const oldStock = getLiveStock(state.productId);
          setInventoryStmt.run(state.productId, newStock);
          await recordStockChange(product, oldStock, newStock);

          const doneName = product?.name || `Product #${state.productId}`;
          state.stage = "product";
          delete state.productId;
          pendingStockAdjustment.set(chatId, state);

          return safeSendMessage(
            chatId,

`✅ STOCK UPDATED

${doneName}

New stock:
${newStock}

Send another product ID, or /admin to stop.`,

            {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text:
                        "📦 Stock Centre",
                      callback_data:
                        "admin_stock"
                    },
                    {
                      text:
                        "⬅️ Dashboard",
                      callback_data:
                        "admin_dashboard"
                    }
                  ]
                ]
              }
            }
          );
        }
      }

      /* SUPPORT */

      if (
        pendingSupport.has(
          chatId
        )
      ) {
        pendingSupport.delete(
          chatId
        );

        const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ");
        const handle = msg.from?.username ? `@${msg.from.username}` : "";
        const from = [name, handle].filter(Boolean).join(" ") || `Telegram ID ${msg.from?.id}`;

        for (
          const supportId
          of supportTelegramIds
        ) {
          await safeSendMessage(
            supportId,

`💬 New Support Message

From:
${from}
ID: ${msg.from?.id || ""}

Message:
${text}`
          );
        }

        return safeSendMessage(
          chatId,
          "Thanks — your message has been sent."
        );
      }
    }
  );
}

/* =========================================================
   ERROR HANDLER
   ========================================================= */

app.use(
  (
    err,
    req,
    res,
    next
  ) => {
    console.error(
      "SERVER ERROR:",
      err
    );

    if (res.headersSent) {
      return next(err);
    }

    return res
      .status(500)
      .json({
        error:
          "Internal server error"
      });
  }
);

/* =========================================================
   START SERVER
   ========================================================= */

app.listen(
  port,
  () => {
    console.log(
      `Storefront running on port ${port}`
    );

    console.log(
      `Products: ${products.length}`
    );

    console.log(
      `Minimum basket: ${money(
        MINIMUM_ORDER_PENCE
      )} before discount`
    );

    console.log(
      `Shipping: ${money(
        SHIPPING_PENCE
      )}`
    );

    console.log(
      `Affiliate discount: ${AFFILIATE_DISCOUNT_PERCENT}%`
    );

    console.log(
      `Affiliate commission: ${AFFILIATE_COMMISSION_PERCENT}%`
    );

    console.log(
      `Affiliate codes: ${affiliateCodes.length}`
    );
  }
);
