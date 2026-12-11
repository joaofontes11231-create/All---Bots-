const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const database = require('../database');
const platform = require('../services/platform');
const hostingSvc = require('../services/hosting');
const rentals = require('../services/rentals');
const showcasesSvc = require('../services/showcases');
const logs = require('../services/logs');
const embeds = require('../utils/embeds');
const { parsePlans, isHttpsUrl } = require('../utils/format');

/**
 * Site do DONO (mesmo processo do bot → o que muda aqui muda no Discord na hora).
 * Protegido por senha (WEB_PASSWORD). Sem senha, o site fica desligado.
 */

const SESSION_MS = 12 * 3600 * 1000;
const sessions = new Map(); // token → expira em
const failures = new Map(); // ip → { count, until }
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const passwordOk = (given) => config.webPassword && crypto.timingSafeEqual(sha(given), sha(config.webPassword));

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  const token = parseCookies(req).pp_session;
  const exp = token && sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 20000) {
        req.destroy();
        reject(new Error('Corpo grande demais'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Estado (atualizado pelo site a cada 1s) ----------

const userCache = new Map(); // id → { tag, avatar }
const fetching = new Set();
function lookupUser(client, id) {
  const cached = client.users.cache.get(id);
  if (cached) userCache.set(id, { tag: cached.username, avatar: cached.displayAvatarURL({ size: 64 }) });
  else if (!userCache.has(id) && !fetching.has(id)) {
    fetching.add(id);
    client.users
      .fetch(id)
      .then((u) => userCache.set(id, { tag: u.username, avatar: u.displayAvatarURL({ size: 64 }) }))
      .catch(() => userCache.set(id, { tag: null, avatar: null }))
      .finally(() => fetching.delete(id));
  }
  return userCache.get(id) || { tag: null, avatar: null };
}

function buildState(client) {
  const now = Date.now();
  const hostings = database.listHostings().map((h) => {
    const user = lookupUser(client, h.user_id);
    const state = database.accessState(h);
    const guild = h.guild_id ? client.guilds.cache.get(h.guild_id) : null;
    const sales = database.salesStats(h.user_id);
    const shops = database.listShowcases(h.user_id).map((s) => {
      const a = database.availability(s);
      return {
        id: s.id,
        shopName: s.shop_name,
        product: s.product_name,
        priceCents: s.price_cents,
        stock: a.infinite ? null : a.left,
        draft: s.step !== 2,
        published: database.listPublished(s.id).length,
      };
    });
    return {
      userId: h.user_id,
      username: user.tag,
      avatar: user.avatar,
      state,
      systemOn: state === 'active' && Boolean(h.guild_id),
      blocked: Boolean(h.blocked),
      blockReason: h.block_reason,
      expiresAt: h.expires_at,
      forever: h.expires_at >= database.FOREVER,
      guildId: h.guild_id,
      guildName: guild ? guild.name : null,
      botInGuild: Boolean(guild),
      mp: Boolean(h.mp_token_enc),
      shops,
      sales: sales.sales,
      revenue: sales.revenue,
      openCarts: database.openCartsOfHosting(h.user_id).filter((c) => c.status === 'awaiting_payment').length,
      createdAt: h.created_at,
    };
  });
  const stats = database.globalStats();
  return {
    now,
    bot: { ready: client.isReady(), tag: client.user ? client.user.tag : null, ping: client.ws.ping, guilds: client.guilds.cache.size, uptimeMs: Math.round(process.uptime() * 1000) },
    stats,
    plans: platform.getPlans(),
    image: platform.getRentalImage() || '',
    tokenSet: Boolean(platform.platformToken()),
    hostings,
  };
}

// ---------- Rotas ----------

async function handle(client, req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const isApi = p.startsWith('/api/');
  if (!isApi && p !== '/') return false;

  if (!config.webPassword) {
    send(res, 503, '<h1 style="font-family:sans-serif">Site desligado</h1><p style="font-family:sans-serif">Defina <code>WEB_PASSWORD</code> no .env e reinicie o bot.</p>');
    return true;
  }

  if (req.method === 'GET' && p === '/') {
    send(res, 200, HTML);
    return true;
  }

  // Proteção CSRF: POST só com Origin igual ao Host e JSON
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'Origem não permitida' }), true;
  }

  try {
    if (req.method === 'POST' && p === '/api/login') {
      const ip = req.socket.remoteAddress || '?';
      const f = failures.get(ip);
      if (f && f.until > Date.now()) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' }), true;
      const body = await readBody(req);
      if (!passwordOk(body.password || '')) {
        const count = (f ? f.count : 0) + 1;
        failures.set(ip, { count, until: count >= 5 ? Date.now() + 10 * 60 * 1000 : 0 });
        return send(res, 401, { error: 'Senha incorreta' }), true;
      }
      failures.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, Date.now() + SESSION_MS);
      const secure = config.publicUrl && config.publicUrl.startsWith('https') ? '; Secure' : '';
      send(res, 200, { ok: true }, { 'Set-Cookie': `pp_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}` });
      return true;
    }

    if (!isAuthed(req)) return send(res, 401, { error: 'Não autenticado' }), true;

    if (req.method === 'POST' && p === '/api/logout') {
      sessions.delete(parseCookies(req).pp_session);
      send(res, 200, { ok: true }, { 'Set-Cookie': 'pp_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      return true;
    }

    if (req.method === 'GET' && p === '/api/state') return send(res, 200, buildState(client)), true;

    if (req.method !== 'POST') return send(res, 404, { error: 'Não encontrado' }), true;
    const body = await readBody(req);
    const actor = 'site (painel web)';

    if (p === '/api/days') {
      const userId = String(body.userId || '');
      const days = Number(body.days);
      if (!/^\d{5,25}$/.test(userId) || !database.getHosting(userId)) return send(res, 404, { error: 'Hospedagem não encontrada' }), true;
      if (!Number.isInteger(days) || days === 0 || Math.abs(days) > 3650) return send(res, 400, { error: 'Dias inválidos (1 a 3650, negativo remove)' }), true;
      const after = await hostingSvc.adjustDays(client, userId, days, actor);
      return send(res, 200, { ok: true, expiresAt: after.expires_at }), true;
    }

    if (p === '/api/block') {
      const userId = String(body.userId || '');
      if (!/^\d{5,25}$/.test(userId) || !database.getHosting(userId)) return send(res, 404, { error: 'Hospedagem não encontrada' }), true;
      await hostingSvc.setBlocked(client, userId, Boolean(body.blocked), body.reason ? String(body.reason).slice(0, 200) : null, actor);
      return send(res, 200, { ok: true }), true;
    }

    if (p === '/api/plans') {
      const plans = parsePlans(body.text);
      if (!plans.length) return send(res, 400, { error: 'Nenhum plano válido. Use "dias:valor" por linha (ex.: 30:49.90).' }), true;
      platform.setPlans(plans);
      await rentals.refreshPanels(client);
      return send(res, 200, { ok: true, plans }), true;
    }

    if (p === '/api/image') {
      const imageUrl = String(body.url || '').trim();
      if (imageUrl && !isHttpsUrl(imageUrl)) return send(res, 400, { error: 'A imagem precisa ser uma URL https://' }), true;
      platform.setRentalImage(imageUrl || null);
      await rentals.refreshPanels(client);
      return send(res, 200, { ok: true }), true;
    }

    if (p === '/api/sync') {
      const panels = await rentals.refreshPanels(client);
      let refreshed = 0;
      for (const h of database.listHostings().filter((x) => x.guild_id)) refreshed += await showcasesSvc.refreshAllForHosting(client, h.user_id).catch(() => 0);
      await hostingSvc.checkHostings(client).catch(() => {});
      return send(res, 200, { ok: true, panels, refreshed }), true;
    }

    send(res, 404, { error: 'Não encontrado' });
    return true;
  } catch (err) {
    console.warn(`[site] ${err.message}`);
    send(res, 500, { error: 'Erro interno' });
    return true;
  }
}

module.exports = { handle };
