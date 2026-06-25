// SaleSync 2.0 — Backend Node.js
// Versão limpa com Evolution API (WhatsApp), Estoque, e login interno único
'use strict';

const express = require('express');
const { Pool }  = require('pg');
const axios     = require('axios');
const crypto    = require('crypto');
const cors      = require('cors');
const jwt       = require('jsonwebtoken');
const cron      = require('node-cron');
require('dotenv').config();

let PDFDocument = null;
let bwipjs      = null;
try { PDFDocument = require('pdfkit'); } catch {}
try { bwipjs      = require('bwip-js'); } catch {}

const app = express();
app.use(cors({
  origin: process.env.FRONTEND_URL || '*',
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));

const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

db.connect()
  .then(async () => {
    console.log('✅ Banco conectado!');
    await ensureSchemas();
  })
  .catch(e => console.error('❌ Erro DB:', e.message));

// ─────────────────────────────────────────────
//  HELPERS
// ─────────────────────────────────────────────
const CACHE     = {};
const CACHE_TTL = 15 * 60 * 1000;
const MAGALU_TEST_DOCS = ['39743407006','00000000000','12345678909'];

function normPlatform(v) { return String(v || 'geral').trim().toLowerCase(); }
function normSku(v)      { return String(v || '').trim(); }
function ssNum2(v)       { const n = Number(v || 0); return Number.isFinite(n) ? n : 0; }
function ssIso(v)        { const d = new Date(v || Date.now()); return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString(); }
function brl(v)          { return 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 }); }

function cacheKey(uid, suffix) { return `${uid}:${suffix}`; }
function cacheGet(key) {
  const c = CACHE[key];
  if (c && Date.now() - c.ts < CACHE_TTL) return c.data;
  return null;
}
function cacheSet(key, data) { CACHE[key] = { ts: Date.now(), data }; }
function cacheClear(uid) { Object.keys(CACHE).forEach(k => { if (k.startsWith(uid)) delete CACHE[k]; }); }

// ─────────────────────────────────────────────
//  SCHEMAS
// ─────────────────────────────────────────────
async function ensureSchemas() {
  try {
    // Produtos / Custos
    await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS platform TEXT DEFAULT 'geral'`);
    await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_pct NUMERIC(10,4)`);
    await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS fee_pct NUMERIC(10,4)`);
    await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS shipping_fee NUMERIC(12,2)`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS products_user_platform_sku_uidx ON products(user_id, platform, sku)`);
    await db.query(`UPDATE products SET platform='geral' WHERE platform IS NULL OR platform=''`);

    // Histórico de custos
    await db.query(`CREATE TABLE IF NOT EXISTS product_cost_history (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'geral',
      sku TEXT NOT NULL,
      cost NUMERIC(12,4) NOT NULL,
      effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      effective_to TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS pch_user_plat_sku ON product_cost_history(user_id, platform, sku)`);

    // Metas
    await db.query(`CREATE TABLE IF NOT EXISTS user_goals (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL UNIQUE,
      revenue_goal_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      monthly_revenue_goal NUMERIC(14,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`);

    // Snapshots mensais
    await db.query(`CREATE TABLE IF NOT EXISTS monthly_snapshots (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      snapshot_month DATE NOT NULL,
      gross_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
      net_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
      orders_count INTEGER NOT NULL DEFAULT 0,
      avg_ticket NUMERIC(14,2) NOT NULL DEFAULT 0,
      best_seller_product TEXT,
      most_profitable_product TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, snapshot_month)
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_monthly_snap_user ON monthly_snapshots(user_id)`);

    // Snapshots por plataforma
    await db.query(`CREATE TABLE IF NOT EXISTS platform_monthly_snapshots (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      platform TEXT NOT NULL,
      snapshot_month DATE NOT NULL,
      gross_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
      orders_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, platform, snapshot_month)
    )`);

    // Rendimentos extras
    await db.query(`CREATE TABLE IF NOT EXISTS additional_revenues (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      name TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      recurring BOOLEAN NOT NULL DEFAULT FALSE,
      starts_at DATE NOT NULL DEFAULT CURRENT_DATE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`);

    // Pedidos (marketplace_orders)
    await db.query(`CREATE TABLE IF NOT EXISTS marketplace_orders (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      platform TEXT NOT NULL,
      account_id UUID,
      platform_order_id TEXT NOT NULL,
      shop_name TEXT,
      status TEXT,
      fulfillment_type TEXT DEFAULT 'normal',
      buyer_name TEXT,
      total_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      paid_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      platform_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      shipping_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1,
      order_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      item_title TEXT,
      item_image TEXT,
      item_sku TEXT,
      raw_json JSONB,
      manual_shipping_fee NUMERIC(14,2),
      shipping_fee_source TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, platform, platform_order_id)
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_orders_user_date ON marketplace_orders(user_id, order_date DESC)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_orders_platform ON marketplace_orders(user_id, platform)`);

    // Devoluções
    await db.query(`CREATE TABLE IF NOT EXISTS marketplace_returns (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      platform TEXT NOT NULL,
      platform_order_id TEXT,
      external_return_id TEXT NOT NULL,
      status TEXT,
      reason TEXT,
      buyer_message TEXT,
      return_shipping_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
      return_fee NUMERIC(14,2) NOT NULL DEFAULT 0,
      refund_adjustment NUMERIC(14,2) NOT NULL DEFAULT 0,
      lost_product_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
      return_total_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
      raw_json JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, platform, external_return_id)
    )`);

    // ESTOQUE
    await db.query(`CREATE TABLE IF NOT EXISTS stock_items (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      sku TEXT NOT NULL,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'geral',
      quantity INTEGER NOT NULL DEFAULT 0,
      min_quantity INTEGER NOT NULL DEFAULT 0,
      unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
      location TEXT,
      notes TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, platform, sku)
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_stock_user ON stock_items(user_id)`);

    await db.query(`CREATE TABLE IF NOT EXISTS stock_movements (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL,
      stock_item_id BIGINT NOT NULL,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      reason TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_stock_mov_item ON stock_movements(stock_item_id)`);

    // EVOLUTION CONFIG
    await db.query(`CREATE TABLE IF NOT EXISTS evolution_config (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID NOT NULL UNIQUE,
      server_url TEXT,
      api_key TEXT,
      instance_name TEXT,
      phone_number TEXT,
      is_active BOOLEAN NOT NULL DEFAULT FALSE,
      send_at_midnight BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`);

    console.log('✅ Schemas OK');
  } catch (e) { console.error('[Schema]', e.message); }
}

// ─────────────────────────────────────────────
//  MIDDLEWARE AUTH
// ─────────────────────────────────────────────
function auth(req, res, next) {
  const headerToken = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.split(' ')[1] : null;
  const token = headerToken || req.query?.token;
  if (!token) return res.status(401).json({ error: 'Token não fornecido' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch { res.status(401).json({ error: 'Token inválido' }); }
}

// ─────────────────────────────────────────────
//  AUTH ROUTES
// ─────────────────────────────────────────────
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password, cnpj } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'name, email e password são obrigatórios' });
  try {
    const { rows } = await db.query(
      `INSERT INTO users (name,email,password_hash,cnpj) VALUES ($1,$2,crypt($3,gen_salt('bf')),$4) RETURNING id,name,email,plan`,
      [name, email, password, cnpj || null]
    );
    const token = jwt.sign({ id: rows[0].id, email }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'E-mail já cadastrado' });
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const { rows } = await db.query(
      `SELECT id,name,email,plan FROM users WHERE email=$1 AND password_hash=crypt($2,password_hash) AND is_active=true`,
      [email, password]
    );
    if (!rows.length) return res.status(401).json({ error: 'E-mail ou senha incorretos' });
    const token = jwt.sign({ id: rows[0].id, email }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Login interno — acesso por chave secreta (apenas 1 usuário)
app.post('/api/internal/login', async (req, res) => {
  try {
    const { key } = req.body;
    const INTERNAL_KEY = process.env.INTERNAL_KEY;
    if (!INTERNAL_KEY) return res.status(503).json({ error: 'Login interno não configurado' });
    if (!key || key !== INTERNAL_KEY) {
      console.warn('[Internal Login] Chave inválida — IP:', req.ip);
      return res.status(401).json({ error: 'Chave inválida' });
    }
    const INTERNAL_EMAIL = process.env.INTERNAL_EMAIL || 'holdinglevelup@gmail.com';
    const { rows } = await db.query(
      `SELECT id, name, email, plan FROM users WHERE email=$1 AND is_active=true LIMIT 1`,
      [INTERNAL_EMAIL]
    );
    if (!rows.length) return res.status(404).json({ error: 'Usuário interno não encontrado' });
    const user = rows[0];
    const token = jwt.sign({ id: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '90d' });
    console.log('[Internal Login] ✅', user.name);
    res.json({ success: true, token, user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/me', auth, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT id,name,email,plan FROM users WHERE id=$1`, [req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Usuário não encontrado' });
    res.json({ user: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  CONTAS MARKETPLACE
// ─────────────────────────────────────────────
app.get('/api/accounts', auth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id,platform,shop_name,seller_email,platform_shop_id,mode,is_active,last_sync_at,
              (access_token IS NOT NULL) AS is_connected
       FROM marketplace_accounts WHERE user_id=$1 AND is_active=true ORDER BY platform`,
      [req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/accounts/by-id/:id/disconnect', auth, async (req, res) => {
  try {
    await db.query(
      `UPDATE marketplace_accounts SET access_token=NULL,refresh_token=NULL,token_expires_at=NULL,is_active=false,updated_at=NOW() WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.user.id]
    );
    cacheClear(req.user.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/accounts/:platform/disconnect', auth, async (req, res) => {
  try {
    await db.query(
      `UPDATE marketplace_accounts SET access_token=NULL,refresh_token=NULL,token_expires_at=NULL,is_active=false,updated_at=NOW() WHERE user_id=$1 AND platform=$2`,
      [req.user.id, req.params.platform]
    );
    cacheClear(req.user.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  PRODUTOS / CUSTOS
// ─────────────────────────────────────────────
app.get('/api/products', auth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT id, sku, name, cost, COALESCE(platform,'geral') AS platform, tax_pct, fee_pct, shipping_fee, description, updated_at
       FROM products WHERE user_id=$1 AND is_active=true ORDER BY platform, sku`,
      [req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/products', auth, async (req, res) => {
  const sku      = normSku(req.body.sku);
  const platform = normPlatform(req.body.platform);
  const { name, description } = req.body;
  const cost        = Number(req.body.cost || 0);
  const taxPct      = req.body.tax_pct      == null ? null : Number(req.body.tax_pct);
  const feePct      = req.body.fee_pct      == null ? null : Number(req.body.fee_pct);
  const shippingFee = req.body.shipping_fee == null ? null : Number(req.body.shipping_fee);
  if (!sku || !name) return res.status(400).json({ error: 'SKU e nome são obrigatórios' });
  try {
    const { rows } = await db.query(
      `INSERT INTO products (user_id, platform, sku, name, cost, tax_pct, fee_pct, shipping_fee, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (user_id, platform, sku) DO UPDATE SET
         name=EXCLUDED.name, cost=EXCLUDED.cost, tax_pct=EXCLUDED.tax_pct,
         fee_pct=EXCLUDED.fee_pct, shipping_fee=EXCLUDED.shipping_fee,
         description=EXCLUDED.description, is_active=true, updated_at=NOW()
       RETURNING *`,
      [req.user.id, platform, sku, name, cost, taxPct, feePct, shippingFee, description || null]
    );
    cacheClear(req.user.id);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/products/:sku/cost', auth, async (req, res) => {
  const sku      = normSku(req.params.sku);
  const platform = normPlatform(req.body.platform || req.query.platform);
  const cost        = Number(req.body.cost || 0);
  const taxPct      = req.body.tax_pct      == null ? null : Number(req.body.tax_pct);
  const feePct      = req.body.fee_pct      == null ? null : Number(req.body.fee_pct);
  const shippingFee = req.body.shipping_fee == null ? null : Number(req.body.shipping_fee);
  try {
    const prev = await db.query(
      `SELECT cost, updated_at FROM products WHERE user_id=$1 AND platform=$2 AND sku=$3`,
      [req.user.id, platform, sku]
    );
    if (prev.rows.length && Number(prev.rows[0].cost) !== cost) {
      await db.query(
        `UPDATE product_cost_history SET effective_to=NOW()
         WHERE user_id=$1 AND platform=$2 AND sku=$3 AND effective_to IS NULL`,
        [req.user.id, platform, sku]
      );
      await db.query(
        `INSERT INTO product_cost_history (user_id, platform, sku, cost, effective_from)
         VALUES ($1,$2,$3,$4,NOW())`,
        [req.user.id, platform, sku, cost]
      );
    }
    const { rows } = await db.query(
      `INSERT INTO products (user_id, platform, sku, name, cost, tax_pct, fee_pct, shipping_fee)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id, platform, sku) DO UPDATE SET
         cost=EXCLUDED.cost, tax_pct=EXCLUDED.tax_pct, fee_pct=EXCLUDED.fee_pct,
         shipping_fee=EXCLUDED.shipping_fee, is_active=true, updated_at=NOW()
       RETURNING *`,
      [req.user.id, platform, sku, sku, cost, taxPct, feePct, shippingFee]
    );
    cacheClear(req.user.id);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/products/:id', auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'ID inválido' });
  try {
    const { rowCount } = await db.query(`DELETE FROM products WHERE id=$1 AND user_id=$2`, [id, req.user.id]);
    cacheClear(req.user.id);
    res.json({ success: true, deleted: rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/products', auth, async (req, res) => {
  try {
    const { rowCount } = await db.query(`DELETE FROM products WHERE user_id=$1`, [req.user.id]);
    cacheClear(req.user.id);
    res.json({ success: true, deleted: rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  PEDIDOS
// ─────────────────────────────────────────────
app.get('/api/orders', auth, async (req, res) => {
  try {
    const { platform, status, from, to, limit = 100, offset = 0 } = req.query;
    let where = `WHERE user_id=$1`;
    const params = [req.user.id];
    let idx = 2;
    if (platform && platform !== 'all') { where += ` AND platform=$${idx++}`; params.push(platform); }
    if (status)   { where += ` AND status=$${idx++}`; params.push(status); }
    if (from)     { where += ` AND order_date >= $${idx++}`; params.push(from); }
    if (to)       { where += ` AND order_date <= $${idx++}`; params.push(to + 'T23:59:59Z'); }

    const { rows: data } = await db.query(
      `SELECT id, platform, platform_order_id, shop_name, status, fulfillment_type, buyer_name,
              total_amount, paid_amount, platform_fee, shipping_fee, tax_amount, quantity,
              order_date, item_title, item_image, item_sku, manual_shipping_fee, shipping_fee_source
       FROM marketplace_orders
       ${where}
       ORDER BY order_date DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, Number(limit), Number(offset)]
    );
    const { rows: cnt } = await db.query(`SELECT COUNT(*) FROM marketplace_orders ${where}`, params);
    res.json({ success: true, data, total: Number(cnt[0].count) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/orders/:id/shipping-fee', auth, async (req, res) => {
  const fee = Number(req.body.fee);
  if (!Number.isFinite(fee)) return res.status(400).json({ error: 'fee inválido' });
  try {
    await db.query(
      `UPDATE marketplace_orders SET manual_shipping_fee=$1, shipping_fee_source='manual', updated_at=NOW()
       WHERE id=$2 AND user_id=$3`,
      [fee, req.params.id, req.user.id]
    );
    cacheClear(req.user.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  ANALYTICS / SUMMARY
// ─────────────────────────────────────────────
app.get('/api/analytics/summary', auth, async (req, res) => {
  try {
    const { from, to, platform } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from e to são obrigatórios' });

    const cKey = cacheKey(req.user.id, `summary:${from}:${to}:${platform||'all'}`);
    const cached = cacheGet(cKey);
    if (cached) return res.json(cached);

    let where = `WHERE user_id=$1 AND order_date BETWEEN $2 AND $3 AND status NOT IN ('cancelled','canceled','returned','refunded')`;
    const params = [req.user.id, from, to + 'T23:59:59Z'];
    let idx = 4;
    if (platform && platform !== 'all') { where += ` AND platform=$${idx++}`; params.push(platform); }

    const { rows: orders } = await db.query(
      `SELECT platform, total_amount, paid_amount, platform_fee, shipping_fee, tax_amount, quantity, item_sku, item_title, order_date
       FROM marketplace_orders ${where}`,
      params
    );

    const { rows: products } = await db.query(
      `SELECT sku, platform, cost FROM products WHERE user_id=$1 AND is_active=true`, [req.user.id]
    );
    const costMap = {};
    products.forEach(p => { costMap[`${p.platform}:${p.sku}`] = Number(p.cost || 0); });

    let grossSales = 0, platformFees = 0, shippingFees = 0, taxes = 0, cogs = 0;
    const skuMap = {};
    const dailyMap = {};

    for (const o of orders) {
      const amt = ssNum2(o.total_amount);
      const fee = ssNum2(o.platform_fee);
      const ship = ssNum2(o.shipping_fee);
      const tax = ssNum2(o.tax_amount);
      const qty = ssNum2(o.quantity) || 1;
      const sku = o.item_sku || '';
      const cost = costMap[`${o.platform}:${sku}`] || costMap[`geral:${sku}`] || 0;

      grossSales += amt;
      platformFees += fee;
      shippingFees += ship;
      taxes += tax;
      cogs += cost * qty;

      const day = String(o.order_date).slice(0, 10);
      if (!dailyMap[day]) dailyMap[day] = { date: day, revenue: 0, orders: 0 };
      dailyMap[day].revenue += amt;
      dailyMap[day].orders++;

      if (sku) {
        if (!skuMap[sku]) skuMap[sku] = { sku, title: o.item_title || sku, revenue: 0, qty: 0, profit: 0 };
        skuMap[sku].revenue += amt;
        skuMap[sku].qty += qty;
        skuMap[sku].profit += amt - fee - ship - tax - cost * qty;
      }
    }

    const netProfit = grossSales - platformFees - shippingFees - taxes - cogs;

    const result = {
      success: true,
      gross_sales: grossSales,
      net_profit: netProfit,
      platform_fees: platformFees,
      shipping_fees: shippingFees,
      taxes,
      cogs,
      orders_count: orders.length,
      avg_ticket: orders.length ? grossSales / orders.length : 0,
      profit_margin: grossSales > 0 ? (netProfit / grossSales) * 100 : 0,
      daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
      top_products: Object.values(skuMap).sort((a, b) => b.revenue - a.revenue).slice(0, 10)
    };

    cacheSet(cKey, result);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/analytics/monthly-revenue', auth, async (req, res) => {
  try {
    const months = Math.min(parseInt(req.query.months || '6'), 12);
    const dates = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i);
      dates.push(d.toISOString().slice(0, 7));
    }

    const from = dates[0] + '-01';
    const to   = new Date().toISOString().slice(0, 10);

    const { rows } = await db.query(
      `SELECT TO_CHAR(order_date, 'YYYY-MM') AS month,
              SUM(total_amount) AS gross_sales,
              COUNT(*) AS orders_count
       FROM marketplace_orders
       WHERE user_id=$1 AND order_date BETWEEN $2 AND $3
         AND status NOT IN ('cancelled','canceled','returned','refunded')
       GROUP BY month ORDER BY month`,
      [req.user.id, from, to + 'T23:59:59Z']
    );

    const map = {};
    rows.forEach(r => { map[r.month] = { month: r.month, gross_sales: Number(r.gross_sales || 0), orders_count: Number(r.orders_count || 0) }; });
    const result = dates.map(m => map[m] || { month: m, gross_sales: 0, orders_count: 0 });

    res.json({ success: true, data: result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  METAS
// ─────────────────────────────────────────────
app.get('/api/goals', auth, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM user_goals WHERE user_id=$1`, [req.user.id]);
    res.json({ success: true, data: rows[0] || { monthly_revenue_goal: 0, revenue_goal_enabled: false } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/goals', auth, async (req, res) => {
  const { monthly_revenue_goal, revenue_goal_enabled } = req.body;
  try {
    await db.query(
      `INSERT INTO user_goals (user_id, monthly_revenue_goal, revenue_goal_enabled, updated_at)
       VALUES ($1,$2,$3,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         monthly_revenue_goal=$2, revenue_goal_enabled=$3, updated_at=NOW()`,
      [req.user.id, Number(monthly_revenue_goal || 0), Boolean(revenue_goal_enabled)]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  RENDIMENTOS EXTRAS
// ─────────────────────────────────────────────
app.get('/api/revenues', auth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM additional_revenues WHERE user_id=$1 AND is_active=true ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/revenues', auth, async (req, res) => {
  const { name, amount, recurring, starts_at } = req.body;
  if (!name || amount == null) return res.status(400).json({ error: 'name e amount obrigatórios' });
  try {
    const { rows } = await db.query(
      `INSERT INTO additional_revenues (user_id, name, amount, recurring, starts_at)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.user.id, name, Number(amount), Boolean(recurring), starts_at || new Date().toISOString().slice(0, 10)]
    );
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/revenues/:id', auth, async (req, res) => {
  try {
    await db.query(
      `UPDATE additional_revenues SET is_active=false WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.user.id]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  ESTOQUE
// ─────────────────────────────────────────────
app.get('/api/stock', auth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT s.*,
              CASE WHEN s.quantity <= 0 THEN 'critico'
                   WHEN s.quantity <= s.min_quantity THEN 'baixo'
                   ELSE 'ok' END AS stock_status,
              (s.quantity * s.unit_cost) AS total_value
       FROM stock_items s
       WHERE s.user_id=$1
       ORDER BY stock_status, s.name`,
      [req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/stock', auth, async (req, res) => {
  const { sku, name, platform, quantity, min_quantity, unit_cost, location, notes } = req.body;
  if (!sku || !name) return res.status(400).json({ error: 'SKU e nome são obrigatórios' });
  try {
    const { rows } = await db.query(
      `INSERT INTO stock_items (user_id, sku, name, platform, quantity, min_quantity, unit_cost, location, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (user_id, platform, sku) DO UPDATE SET
         name=EXCLUDED.name, min_quantity=EXCLUDED.min_quantity,
         unit_cost=EXCLUDED.unit_cost, location=EXCLUDED.location,
         notes=EXCLUDED.notes, updated_at=NOW()
       RETURNING *`,
      [req.user.id, normSku(sku), name, normPlatform(platform), Number(quantity || 0),
       Number(min_quantity || 0), Number(unit_cost || 0), location || null, notes || null]
    );
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/stock/:id', auth, async (req, res) => {
  const { sku, name, platform, quantity, min_quantity, unit_cost, location, notes } = req.body;
  try {
    const { rows } = await db.query(
      `UPDATE stock_items SET
         sku=$1, name=$2, platform=$3, quantity=$4, min_quantity=$5,
         unit_cost=$6, location=$7, notes=$8, updated_at=NOW()
       WHERE id=$9 AND user_id=$10 RETURNING *`,
      [normSku(sku), name, normPlatform(platform), Number(quantity || 0),
       Number(min_quantity || 0), Number(unit_cost || 0), location || null, notes || null,
       req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Item não encontrado' });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/stock/:id', auth, async (req, res) => {
  try {
    await db.query(`DELETE FROM stock_items WHERE id=$1 AND user_id=$2`, [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Movimentação de estoque (entrada / saída / ajuste)
app.post('/api/stock/:id/movement', auth, async (req, res) => {
  const { type, quantity, reason } = req.body;
  if (!['in','out','adjustment'].includes(type)) return res.status(400).json({ error: 'type inválido' });
  const qty = Number(quantity);
  if (!qty || !Number.isFinite(qty)) return res.status(400).json({ error: 'quantity inválido' });
  try {
    const { rows: item } = await db.query(
      `SELECT id, quantity FROM stock_items WHERE id=$1 AND user_id=$2`, [req.params.id, req.user.id]
    );
    if (!item.length) return res.status(404).json({ error: 'Item não encontrado' });

    let newQty;
    if (type === 'in')         newQty = item[0].quantity + qty;
    else if (type === 'out')   newQty = Math.max(0, item[0].quantity - qty);
    else                       newQty = qty;

    await db.query(`UPDATE stock_items SET quantity=$1, updated_at=NOW() WHERE id=$2`, [newQty, req.params.id]);
    await db.query(
      `INSERT INTO stock_movements (user_id, stock_item_id, type, quantity, reason) VALUES ($1,$2,$3,$4,$5)`,
      [req.user.id, req.params.id, type, qty, reason || null]
    );
    res.json({ success: true, new_quantity: newQty });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stock/:id/movements', auth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM stock_movements WHERE stock_item_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 50`,
      [req.params.id, req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  EVOLUTION API (WhatsApp)
// ─────────────────────────────────────────────
app.get('/api/evolution/config', auth, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM evolution_config WHERE user_id=$1`, [req.user.id]);
    const cfg = rows[0] || {};
    res.json({
      success: true,
      data: {
        server_url: cfg.server_url || '',
        api_key: cfg.api_key ? '••••••••' : '',
        instance_name: cfg.instance_name || '',
        phone_number: cfg.phone_number || '',
        is_active: cfg.is_active || false,
        send_at_midnight: cfg.send_at_midnight !== false
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/evolution/config', auth, async (req, res) => {
  const { server_url, api_key, instance_name, phone_number, is_active, send_at_midnight } = req.body;
  try {
    const existing = await db.query(`SELECT api_key FROM evolution_config WHERE user_id=$1`, [req.user.id]);
    const finalKey = (api_key && api_key !== '••••••••') ? api_key : (existing.rows[0]?.api_key || '');

    await db.query(
      `INSERT INTO evolution_config (user_id, server_url, api_key, instance_name, phone_number, is_active, send_at_midnight, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         server_url=$2, api_key=$3, instance_name=$4, phone_number=$5,
         is_active=$6, send_at_midnight=$7, updated_at=NOW()`,
      [req.user.id, server_url || '', finalKey, instance_name || '', phone_number || '',
       Boolean(is_active), send_at_midnight !== false]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function buildDailyReport(userId) {
  const today = new Date().toISOString().slice(0, 10);
  const { rows: orders } = await db.query(
    `SELECT total_amount, platform_fee, shipping_fee, tax_amount, quantity, item_sku, platform
     FROM marketplace_orders
     WHERE user_id=$1 AND DATE(order_date)=$2
       AND status NOT IN ('cancelled','canceled','returned','refunded')`,
    [userId, today]
  );

  const { rows: products } = await db.query(
    `SELECT sku, platform, cost FROM products WHERE user_id=$1 AND is_active=true`, [userId]
  );
  const costMap = {};
  products.forEach(p => { costMap[`${p.platform}:${p.sku}`] = Number(p.cost || 0); });

  let gross = 0, fees = 0, shipping = 0, cogs = 0;
  const platforms = {};
  for (const o of orders) {
    const amt  = ssNum2(o.total_amount);
    const fee  = ssNum2(o.platform_fee);
    const ship = ssNum2(o.shipping_fee);
    const qty  = ssNum2(o.quantity) || 1;
    const cost = costMap[`${o.platform}:${o.item_sku}`] || costMap[`geral:${o.item_sku}`] || 0;
    gross    += amt;
    fees     += fee;
    shipping += ship;
    cogs     += cost * qty;
    platforms[o.platform] = (platforms[o.platform] || 0) + amt;
  }
  const profit = gross - fees - shipping - cogs;

  const dateStr = new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const platLines = Object.entries(platforms)
    .sort((a, b) => b[1] - a[1])
    .map(([p, v]) => `  • ${p.charAt(0).toUpperCase() + p.slice(1)}: ${brl(v)}`)
    .join('\n');

  return `📊 *Relatório Diário — SaleSync 2.0*\n📅 ${dateStr}\n\n` +
    `💰 *Faturamento:* ${brl(gross)}\n` +
    `🏆 *Lucro Líquido:* ${brl(profit)}\n` +
    `📦 *Pedidos:* ${orders.length}\n` +
    `🎟 *Ticket Médio:* ${brl(orders.length ? gross / orders.length : 0)}\n\n` +
    (platLines ? `*Por Plataforma:*\n${platLines}\n\n` : '') +
    `_Gerado automaticamente pelo SaleSync 2.0_`;
}

async function sendEvolutionMessage(userId, message) {
  const { rows } = await db.query(`SELECT * FROM evolution_config WHERE user_id=$1`, [userId]);
  if (!rows.length || !rows[0].is_active) throw new Error('Evolution não configurado ou inativo');
  const cfg = rows[0];

  const url = `${cfg.server_url.replace(/\/$/, '')}/message/sendText/${cfg.instance_name}`;
  const response = await axios.post(url, {
    number: cfg.phone_number,
    text: message
  }, {
    headers: { apikey: cfg.api_key, 'Content-Type': 'application/json' },
    timeout: 15000
  });
  return response.data;
}

app.post('/api/evolution/test', auth, async (req, res) => {
  try {
    const msg = `✅ *Conexão testada com sucesso!*\n\nSaleSync 2.0 está conectado ao seu WhatsApp.\n_${new Date().toLocaleString('pt-BR')}_`;
    const result = await sendEvolutionMessage(req.user.id, msg);
    res.json({ success: true, result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/evolution/report', auth, async (req, res) => {
  try {
    const message = await buildDailyReport(req.user.id);
    const result  = await sendEvolutionMessage(req.user.id, message);
    res.json({ success: true, result, message });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  CRON — Relatório diário às 00:00
// ─────────────────────────────────────────────
cron.schedule('0 0 * * *', async () => {
  console.log('[CRON] Enviando relatórios diários via Evolution...');
  try {
    const { rows: configs } = await db.query(
      `SELECT ec.user_id FROM evolution_config ec WHERE ec.is_active=true AND ec.send_at_midnight=true`
    );
    for (const cfg of configs) {
      try {
        const message = await buildDailyReport(cfg.user_id);
        await sendEvolutionMessage(cfg.user_id, message);
        console.log(`[CRON] ✅ Relatório enviado para user ${cfg.user_id}`);
      } catch (e) {
        console.error(`[CRON] ❌ Erro user ${cfg.user_id}:`, e.message);
      }
    }
  } catch (e) { console.error('[CRON]', e.message); }
}, { timezone: 'America/Sao_Paulo' });

// ─────────────────────────────────────────────
//  MARKETPLACE OAUTH — Mercado Livre
// ─────────────────────────────────────────────
const ML_APP_ID  = () => process.env.ML_APP_ID  || '';
const ML_SECRET  = () => process.env.ML_SECRET  || '';
const ML_REDIRECT = () => process.env.ML_REDIRECT_URI || `${process.env.BACKEND_URL || 'http://localhost:3000'}/api/ml/callback`;

app.get('/api/ml/auth-url', auth, async (req, res) => {
  const url = `https://auth.mercadolibre.com.br/authorization?response_type=code&client_id=${ML_APP_ID()}&redirect_uri=${encodeURIComponent(ML_REDIRECT())}`;
  res.json({ success: true, url });
});

app.get('/api/ml/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.send('<script>window.close()</script>');
  try {
    const token = req.query.token_header || req.query.t;
    let userId = null;
    if (token) {
      try { userId = jwt.verify(token, process.env.JWT_SECRET).id; } catch {}
    }
    if (!userId) {
      const { rows } = await db.query(`SELECT id FROM users WHERE email=$1 LIMIT 1`, [process.env.INTERNAL_EMAIL || 'holdinglevelup@gmail.com']);
      if (rows.length) userId = rows[0].id;
    }
    if (!userId) return res.status(400).send('Usuário não identificado');

    const { data } = await axios.post('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'authorization_code',
      client_id: ML_APP_ID(),
      client_secret: ML_SECRET(),
      code,
      redirect_uri: ML_REDIRECT()
    });

    const { access_token, refresh_token, expires_in, user_id: mlUserId } = data;
    const userInfo = await axios.get(`https://api.mercadolibre.com/users/${mlUserId}`, {
      headers: { Authorization: `Bearer ${access_token}` }
    });
    const shopName = userInfo.data?.nickname || `ML ${mlUserId}`;

    await db.query(
      `INSERT INTO marketplace_accounts (user_id, platform, platform_shop_id, shop_name, access_token, refresh_token, token_expires_at, is_active, updated_at)
       VALUES ($1,'mercadolivre',$2,$3,$4,$5,NOW() + ($6 || ' seconds')::interval,true,NOW())
       ON CONFLICT (user_id, platform, platform_shop_id) DO UPDATE SET
         access_token=$4, refresh_token=$5, token_expires_at=NOW() + ($6 || ' seconds')::interval,
         shop_name=$3, is_active=true, updated_at=NOW()`,
      [userId, String(mlUserId), shopName, access_token, refresh_token || null, expires_in || 21600]
    );
    cacheClear(userId);
    res.send('<script>window.opener&&window.opener.postMessage("ml-connected","*");window.close();</script>');
  } catch (e) {
    console.error('[ML callback]', e.response?.data || e.message);
    res.send('<script>window.opener&&window.opener.postMessage("ml-error","*");window.close();</script>');
  }
});

async function refreshMLToken(acc) {
  try {
    const { data } = await axios.post('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'refresh_token',
      client_id: ML_APP_ID(),
      client_secret: ML_SECRET(),
      refresh_token: acc.refresh_token
    });
    await db.query(
      `UPDATE marketplace_accounts SET access_token=$1, refresh_token=$2,
       token_expires_at=NOW() + '6 hours'::interval, updated_at=NOW() WHERE id=$3`,
      [data.access_token, data.refresh_token || acc.refresh_token, acc.id]
    );
    return data.access_token;
  } catch (e) {
    console.error('[ML refresh]', e.message);
    return acc.access_token;
  }
}

async function fetchMLOrders(acc, fromDate, toDate) {
  let token = acc.access_token;
  if (acc.token_expires_at && new Date(acc.token_expires_at) < new Date()) {
    token = await refreshMLToken(acc);
  }
  const sellerId = acc.platform_shop_id;
  const since = new Date(fromDate).toISOString();
  const headers = { Authorization: `Bearer ${token}` };
  const orders = [];
  let offset = 0;
  const limit = 50;

  while (true) {
    const { data } = await axios.get(`https://api.mercadolibre.com/orders/search`, {
      params: { seller: sellerId, 'order.date_created.from': since, limit, offset, sort: 'date_desc' },
      headers
    });
    const results = data?.results || [];
    if (!results.length) break;

    for (const o of results) {
      const item = o.order_items?.[0] || {};
      const shipment = o.shipping || {};
      const payment = o.payments?.[0] || {};
      const sku  = item.item?.seller_sku || item.item?.id || '';
      const title = item.item?.title || '';
      const qty   = item.quantity || 1;
      const total = o.total_amount || 0;
      const fee   = o.marketplace_fee || 0;
      const ship  = shipment.cost || 0;
      const status = o.status === 'paid' ? 'paid' :
                     o.status === 'cancelled' ? 'cancelled' :
                     o.status === 'pending' ? 'pending' : o.status;

      orders.push({
        platform: 'mercadolivre',
        platform_order_id: String(o.id),
        shop_name: acc.shop_name,
        fulfillment_type: o.fulfillment ? 'full' : 'normal',
        status,
        buyer_name: o.buyer?.nickname || o.buyer?.first_name || '',
        total_amount: total,
        paid_amount: total,
        platform_fee: fee,
        shipping_fee: ship,
        tax_amount: 0,
        quantity: qty,
        order_date: o.date_created || new Date().toISOString(),
        item_title: title,
        item_sku: sku
      });
    }

    offset += results.length;
    if (offset >= (data?.paging?.total || 0) || results.length < limit) break;
  }
  return orders;
}

// ML App Token para pesquisa de concorrentes
app.get('/api/ml/token', auth, async (req, res) => {
  try {
    const { data } = await axios.post('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'client_credentials',
      client_id: ML_APP_ID(),
      client_secret: ML_SECRET()
    });
    res.json({ success: true, access_token: data.access_token });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  SHOPEE OAUTH
// ─────────────────────────────────────────────
const SHOPEE_BASE = process.env.SHOPEE_ENV === 'test' ? 'https://partner.test-stable.shopeemobile.com' : 'https://partner.shopeemobile.com';
const SHOPEE_PID  = () => process.env.SHOPEE_PARTNER_ID || '';
const SHOPEE_KEY  = () => process.env.SHOPEE_PARTNER_KEY || '';

function shopeeSign(pid, path, ts, key, token, shopId) {
  const base = shopId
    ? `${pid}${path}${ts}${token}${shopId}`
    : `${pid}${path}${ts}`;
  return crypto.createHmac('sha256', key).update(base).digest('hex');
}

app.get('/api/shopee/auth-url', auth, async (req, res) => {
  const ts = Math.floor(Date.now() / 1000);
  const pid = SHOPEE_PID();
  const key = SHOPEE_KEY();
  const path = '/api/v2/shop/auth_partner';
  const sign = crypto.createHmac('sha256', key).update(`${pid}${path}${ts}`).digest('hex');
  const redirect = encodeURIComponent(process.env.SHOPEE_REDIRECT_URI || `${process.env.BACKEND_URL || 'http://localhost:3000'}/api/shopee/callback`);
  const url = `${SHOPEE_BASE}${path}?partner_id=${pid}&timestamp=${ts}&sign=${sign}&redirect=${redirect}`;
  res.json({ success: true, url });
});

app.get('/api/shopee/callback', async (req, res) => {
  const { code, shop_id } = req.query;
  if (!code || !shop_id) return res.send('<script>window.close()</script>');
  try {
    const { rows: users } = await db.query(`SELECT id FROM users WHERE email=$1 LIMIT 1`, [process.env.INTERNAL_EMAIL || 'holdinglevelup@gmail.com']);
    const userId = users[0]?.id;
    if (!userId) return res.status(400).send('Usuário não encontrado');

    const ts   = Math.floor(Date.now() / 1000);
    const pid  = SHOPEE_PID();
    const key  = SHOPEE_KEY();
    const path = '/api/v2/auth/token/get';
    const sign = crypto.createHmac('sha256', key).update(`${pid}${path}${ts}`).digest('hex');

    const { data } = await axios.post(`${SHOPEE_BASE}${path}`, { code, shop_id: Number(shop_id), partner_id: Number(pid) }, {
      params: { partner_id: pid, timestamp: ts, sign }
    });
    const { access_token, refresh_token, expire_in } = data;
    await db.query(
      `INSERT INTO marketplace_accounts (user_id, platform, platform_shop_id, shop_name, access_token, refresh_token, token_expires_at, is_active, updated_at)
       VALUES ($1,'shopee',$2,$3,$4,$5,NOW() + ($6 || ' seconds')::interval,true,NOW())
       ON CONFLICT (user_id, platform, platform_shop_id) DO UPDATE SET
         access_token=$4, refresh_token=$5, token_expires_at=NOW() + ($6 || ' seconds')::interval,
         is_active=true, updated_at=NOW()`,
      [userId, String(shop_id), `Shopee Loja ${shop_id}`, access_token, refresh_token || null, expire_in || 86400]
    );
    cacheClear(userId);
    res.send('<script>window.opener&&window.opener.postMessage("shopee-connected","*");window.close();</script>');
  } catch (e) {
    console.error('[Shopee callback]', e.response?.data || e.message);
    res.send('<script>window.opener&&window.opener.postMessage("shopee-error","*");window.close();</script>');
  }
});

async function fetchShopeeOrders(acc, fromDate, toDate) {
  const pid    = SHOPEE_PID();
  const key    = SHOPEE_KEY();
  const shopId = String(acc.platform_shop_id);
  const token  = acc.access_token;
  const tsFrom = Math.floor(new Date(fromDate).getTime() / 1000);
  const tsTo   = Math.floor(new Date(toDate).getTime() / 1000);
  const orders = [];
  let cursor   = '';

  while (true) {
    const ts   = Math.floor(Date.now() / 1000);
    const path = '/api/v2/order/get_order_list';
    const sign = shopeeSign(pid, path, ts, key, token, shopId);
    const params = {
      partner_id: pid, shop_id: shopId, access_token: token,
      timestamp: ts, sign,
      time_range_field: 'create_time', time_from: tsFrom, time_to: tsTo,
      page_size: 50, cursor
    };
    const { data } = await axios.get(`${SHOPEE_BASE}${path}`, { params });
    const list = data?.response?.order_list || [];
    if (!list.length) break;

    const sns = list.map(x => x.order_sn).join(',');
    const ts2  = Math.floor(Date.now() / 1000);
    const s2   = shopeeSign(pid, '/api/v2/order/get_order_detail', ts2, key, token, shopId);
    const detail = await axios.get(`${SHOPEE_BASE}/api/v2/order/get_order_detail`, {
      params: {
        partner_id: pid, shop_id: shopId, access_token: token,
        timestamp: ts2, sign: s2, order_sn_list: sns,
        response_optional_fields: 'item_list,actual_shipping_fee,commission_fee,service_fee,escrow_amount,buyer_total_amount'
      }
    });
    const detailed = detail.data?.response?.order_list || [];

    for (const o of detailed) {
      const item = o.item_list?.[0] || {};
      const total   = (o.buyer_total_amount || 0) / 100;
      const fee     = ((o.commission_fee || 0) + (o.service_fee || 0)) / 100;
      const ship    = (o.actual_shipping_fee || 0) / 100;
      const status  = o.order_status === 'COMPLETED' ? 'delivered' :
                      o.order_status === 'CANCELLED' ? 'cancelled' :
                      o.order_status === 'SHIPPED'   ? 'shipped' : 'paid';
      orders.push({
        platform: 'shopee',
        platform_order_id: o.order_sn,
        shop_name: acc.shop_name,
        fulfillment_type: 'normal',
        status,
        buyer_name: o.buyer_username || '',
        total_amount: total,
        paid_amount: total,
        platform_fee: fee,
        shipping_fee: ship,
        tax_amount: 0,
        quantity: item.model_quantity_purchased || 1,
        order_date: new Date((o.create_time || Date.now() / 1000) * 1000).toISOString(),
        item_title: item.item_name || '',
        item_sku: item.model_sku || item.item_sku || ''
      });
    }

    cursor = data?.response?.next_cursor || '';
    if (!data?.response?.more || !cursor) break;
  }
  return orders;
}

// ─────────────────────────────────────────────
//  MAGALU OAUTH
// ─────────────────────────────────────────────
const ML_MAGALU_CLIENT_ID     = () => process.env.MAGALU_CLIENT_ID     || '';
const ML_MAGALU_CLIENT_SECRET = () => process.env.MAGALU_CLIENT_SECRET || '';
const MAGALU_REDIRECT         = () => process.env.MAGALU_REDIRECT_URI  || `${process.env.BACKEND_URL || 'http://localhost:3000'}/api/magalu/callback`;

app.get('/api/magalu/auth-url', auth, async (req, res) => {
  const url = `https://id.magalu.com/oauth/authorize?client_id=${ML_MAGALU_CLIENT_ID()}&response_type=code&redirect_uri=${encodeURIComponent(MAGALU_REDIRECT())}&scope=offline_access+openid`;
  res.json({ success: true, url });
});

app.get('/api/magalu/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('<script>window.close()</script>');
  try {
    const { rows } = await db.query(`SELECT id FROM users WHERE email=$1 LIMIT 1`, [process.env.INTERNAL_EMAIL || 'holdinglevelup@gmail.com']);
    const userId = rows[0]?.id;
    if (!userId) return res.status(400).send('Usuário não encontrado');

    const creds = Buffer.from(`${ML_MAGALU_CLIENT_ID()}:${ML_MAGALU_CLIENT_SECRET()}`).toString('base64');
    const { data } = await axios.post('https://id.magalu.com/oauth/token', new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: MAGALU_REDIRECT()
    }), { headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' } });

    const { access_token, refresh_token, expires_in } = data;
    const payload = JSON.parse(Buffer.from(access_token.split('.')[1], 'base64').toString());
    const sellerId = payload.sub || payload.seller_id || 'magalu';

    await db.query(
      `INSERT INTO marketplace_accounts (user_id, platform, platform_shop_id, shop_name, access_token, refresh_token, token_expires_at, is_active, updated_at)
       VALUES ($1,'magalu',$2,$3,$4,$5,NOW() + ($6 || ' seconds')::interval,true,NOW())
       ON CONFLICT (user_id, platform, platform_shop_id) DO UPDATE SET
         access_token=$4, refresh_token=$5, token_expires_at=NOW() + ($6 || ' seconds')::interval,
         is_active=true, updated_at=NOW()`,
      [userId, String(sellerId), `Magalu ${sellerId}`, access_token, refresh_token || null, expires_in || 3600]
    );
    cacheClear(userId);
    res.send('<script>window.opener&&window.opener.postMessage("magalu-connected","*");window.close();</script>');
  } catch (e) {
    console.error('[Magalu callback]', e.response?.data || e.message);
    res.send('<script>window.opener&&window.opener.postMessage("magalu-error","*");window.close();</script>');
  }
});

async function refreshMagaluToken(acc) {
  try {
    const creds = Buffer.from(`${ML_MAGALU_CLIENT_ID()}:${ML_MAGALU_CLIENT_SECRET()}`).toString('base64');
    const { data } = await axios.post('https://id.magalu.com/oauth/token', new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: acc.refresh_token
    }), { headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' } });
    await db.query(
      `UPDATE marketplace_accounts SET access_token=$1, refresh_token=$2,
       token_expires_at=NOW() + '1 hour'::interval, updated_at=NOW() WHERE id=$3`,
      [data.access_token, data.refresh_token || acc.refresh_token, acc.id]
    );
    return data.access_token;
  } catch { return acc.access_token; }
}

async function fetchMagaluOrders(acc, fromDate, toDate) {
  let token = acc.access_token;
  if (acc.token_expires_at && new Date(acc.token_expires_at) < new Date()) {
    token = await refreshMagaluToken(acc);
  }
  const headers  = { Authorization: `Bearer ${token}` };
  const since    = new Date(fromDate).toISOString();
  const orders   = [];
  let nextUrl    = `https://api.magalu.com/seller/v1/orders?created_at__gte=${since}&_limit=100&_sort=created_at:desc`;

  while (nextUrl) {
    const { data } = await axios.get(nextUrl, { headers });
    const results = data?.results || [];

    for (const o of results) {
      const d    = o.deliveries?.[0] || {};
      const item = d.items?.[0] || {};
      const info = item.info || {};
      const norm = o.amounts?.normalizer || 100;
      if (MAGALU_TEST_DOCS.includes(o.customer?.document_number)) continue;
      const total  = (o.amounts?.total || 0) / norm;
      const fee    = (o.amounts?.commission?.total || 0) / norm;
      const ship   = (o.amounts?.freight?.seller || 0) / norm;
      const status = d.status === 'delivered' ? 'delivered' :
                     ['cancelled','canceled'].includes(d.status) ? 'cancelled' :
                     d.status === 'shipped' ? 'shipped' : 'paid';
      orders.push({
        platform: 'magalu',
        platform_order_id: String(o.code || o.id),
        shop_name: acc.shop_name,
        fulfillment_type: (o.channel || '').toLowerCase().includes('full') ? 'full' : 'normal',
        status,
        buyer_name: o.customer?.name || '',
        total_amount: total,
        paid_amount: total,
        platform_fee: fee,
        shipping_fee: ship,
        tax_amount: 0,
        quantity: item.quantity || 1,
        order_date: o.created_at || new Date().toISOString(),
        item_title: info.name || info.description || '',
        item_sku: info.sku || ''
      });
    }

    nextUrl = data?.meta?.links?.next || null;
    if (!results.length) break;
  }
  return orders;
}

// ─────────────────────────────────────────────
//  SYNC ORDERS
// ─────────────────────────────────────────────
app.post('/api/sync/:platform', auth, async (req, res) => {
  const platform = req.params.platform;
  const days     = Math.min(parseInt(req.query.days || '30'), 90);
  const fromDate = new Date(Date.now() - days * 86400000).toISOString();
  const toDate   = new Date().toISOString();

  try {
    const { rows: accounts } = await db.query(
      `SELECT * FROM marketplace_accounts WHERE user_id=$1 AND platform=$2 AND is_active=true AND access_token IS NOT NULL`,
      [req.user.id, platform]
    );
    if (!accounts.length) return res.status(404).json({ error: `${platform} não conectado` });

    let totalSynced = 0;
    for (const acc of accounts) {
      let orders = [];
      if (platform === 'mercadolivre') orders = await fetchMLOrders(acc, fromDate, toDate);
      else if (platform === 'shopee')  orders = await fetchShopeeOrders(acc, fromDate, toDate);
      else if (platform === 'magalu')  orders = await fetchMagaluOrders(acc, fromDate, toDate);

      for (const o of orders) {
        await db.query(`INSERT INTO marketplace_orders
          (user_id, platform, account_id, platform_order_id, shop_name, status, fulfillment_type, buyer_name,
           total_amount, paid_amount, platform_fee, shipping_fee, tax_amount, quantity, order_date,
           item_title, item_sku, raw_json, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW())
          ON CONFLICT (user_id, platform, platform_order_id) DO UPDATE SET
            status=EXCLUDED.status, total_amount=EXCLUDED.total_amount, paid_amount=EXCLUDED.paid_amount,
            platform_fee=EXCLUDED.platform_fee, shipping_fee=EXCLUDED.shipping_fee,
            buyer_name=EXCLUDED.buyer_name, updated_at=NOW()`,
          [req.user.id, o.platform, acc.id, o.platform_order_id, o.shop_name,
           o.status, o.fulfillment_type, o.buyer_name,
           ssNum2(o.total_amount), ssNum2(o.paid_amount), ssNum2(o.platform_fee),
           ssNum2(o.shipping_fee), ssNum2(o.tax_amount), ssNum2(o.quantity || 1),
           ssIso(o.order_date), o.item_title || null, o.item_sku || null, JSON.stringify(o)]);
        totalSynced++;
      }

      await db.query(`UPDATE marketplace_accounts SET last_sync_at=NOW() WHERE id=$1`, [acc.id]);
    }

    cacheClear(req.user.id);
    res.json({ success: true, synced: totalSynced, platform, days });
  } catch (e) {
    console.error(`[Sync ${platform}]`, e.response?.data || e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────
//  DRE
// ─────────────────────────────────────────────
app.get('/api/dre', auth, async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from e to obrigatórios' });

    const { rows: orders } = await db.query(
      `SELECT total_amount, platform_fee, shipping_fee, tax_amount, quantity, item_sku, platform
       FROM marketplace_orders
       WHERE user_id=$1 AND order_date BETWEEN $2 AND $3
         AND status NOT IN ('cancelled','canceled','returned','refunded')`,
      [req.user.id, from, to + 'T23:59:59Z']
    );

    const { rows: products } = await db.query(
      `SELECT sku, platform, cost FROM products WHERE user_id=$1 AND is_active=true`, [req.user.id]
    );
    const costMap = {};
    products.forEach(p => { costMap[`${p.platform}:${p.sku}`] = Number(p.cost || 0); });

    const { rows: revenues } = await db.query(
      `SELECT amount, recurring, starts_at FROM additional_revenues WHERE user_id=$1 AND is_active=true`, [req.user.id]
    );
    const fromD = new Date(from);
    let extraRevenue = 0;
    revenues.forEach(r => {
      const sd = new Date(r.starts_at);
      if (r.recurring || (sd.getFullYear() === fromD.getFullYear() && sd.getMonth() === fromD.getMonth())) {
        extraRevenue += Number(r.amount || 0);
      }
    });

    let gross = 0, fees = 0, shipping = 0, taxes = 0, cogs = 0;
    for (const o of orders) {
      const qty  = ssNum2(o.quantity) || 1;
      const sku  = o.item_sku || '';
      const cost = costMap[`${o.platform}:${sku}`] || costMap[`geral:${sku}`] || 0;
      gross    += ssNum2(o.total_amount);
      fees     += ssNum2(o.platform_fee);
      shipping += ssNum2(o.shipping_fee);
      taxes    += ssNum2(o.tax_amount);
      cogs     += cost * qty;
    }

    const grossWithExtra = gross + extraRevenue;
    const netProfit = grossWithExtra - fees - shipping - taxes - cogs;

    res.json({
      success: true,
      period: { from, to },
      revenues: {
        marketplace: gross,
        extra: extraRevenue,
        gross_total: grossWithExtra
      },
      deductions: {
        platform_fees: fees,
        shipping_fees: shipping,
        taxes,
        cogs
      },
      net_profit: netProfit,
      profit_margin: grossWithExtra > 0 ? (netProfit / grossWithExtra) * 100 : 0,
      orders_count: orders.length
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────
//  CALCULADORA
// ─────────────────────────────────────────────
app.post('/api/calc', auth, async (req, res) => {
  const { sale_price, cost, platform_fee_pct, shipping_fee, tax_pct, quantity = 1 } = req.body;
  const sp  = Number(sale_price || 0);
  const c   = Number(cost || 0) * Number(quantity);
  const fee = sp * (Number(platform_fee_pct || 0) / 100);
  const tx  = sp * (Number(tax_pct || 0) / 100);
  const sh  = Number(shipping_fee || 0);
  const net = sp - fee - tx - sh - c;
  const margin = sp > 0 ? (net / sp) * 100 : 0;
  res.json({ success: true, gross: sp, platform_fee: fee, tax: tx, shipping: sh, cogs: c, net_profit: net, margin });
});

// ─────────────────────────────────────────────
//  HEALTH CHECK
// ─────────────────────────────────────────────
app.get('/health', (_, res) => res.json({ ok: true, version: '2.0.0', ts: new Date().toISOString() }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`⚡ SaleSync 2.0 rodando na porta ${PORT}`));
