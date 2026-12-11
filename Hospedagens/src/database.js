const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite'); // SQLite embutido no Node (sem compilar nada)
const { DAY, calcDiscount, MIN_FINAL_CENTS } = require('./utils/format');

/** Adaptador fino para manter a API simples (prepare/run/get/all/transaction/pragma). */
class Database {
  constructor(file) {
    this.conn = new DatabaseSync(file);
  }
  pragma(text) {
    this.conn.exec(`PRAGMA ${text}`);
  }
  exec(sql) {
    this.conn.exec(sql);
  }
  prepare(sql) {
    const st = this.conn.prepare(sql);
    const clean = (args) => args.map((a) => (a === undefined ? null : a));
    return {
      run: (...args) => {
        const r = st.run(...clean(args));
        return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
      },
      get: (...args) => st.get(...clean(args)),
      all: (...args) => st.all(...clean(args)),
    };
  }
  transaction(fn) {
    return (...args) => {
      this.conn.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(...args);
        this.conn.exec('COMMIT');
        return result;
      } catch (err) {
        this.conn.exec('ROLLBACK');
        throw err;
      }
    };
  }
  close() {
    this.conn.close();
  }
}

const dataDir = process.env.PHYMANTS_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, process.env.PHYMANTS_DB_FILE || 'phymants-v6.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  -- Configurações da plataforma (token do dono criptografado, planos, termos, canal de logs...)
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  -- Servidores em que o bot está (controle do prazo de carência para vincular)
  CREATE TABLE IF NOT EXISTS guilds (
    guild_id TEXT PRIMARY KEY,
    joined_at INTEGER NOT NULL
  );

  -- Hospedagem = o que o cliente aluga. Os dias ficam no USUÁRIO (valem antes mesmo de o bot entrar no servidor).
  CREATE TABLE IF NOT EXISTS hostings (
    user_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL DEFAULT 0,
    blocked INTEGER NOT NULL DEFAULT 0,
    block_reason TEXT,
    warn_level INTEGER,            -- NULL = nenhum aviso | 1 = aviso de 1 dia enviado | 0 = expiração já notificada
    guild_id TEXT,                 -- único servidor vinculado a esta hospedagem
    shop_category TEXT,
    shop_channel TEXT,
    log_channel TEXT,
    cart_category TEXT,
    mp_token_enc TEXT,             -- Mercado Pago do lojista (confirmação automática das vendas)
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_hostings_guild ON hostings(guild_id);

  -- Pedidos de aluguel (cliente → dono da plataforma)
  CREATE TABLE IF NOT EXISTS rental_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    guild_id TEXT NOT NULL,
    channel_id TEXT,
    days INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'awaiting_terms', -- awaiting_terms | awaiting_payment | paid | cancelled | expired
    mp_payment_id TEXT,
    pix_code TEXT,
    message_id TEXT,
    created_at INTEGER NOT NULL,
    terms_accepted_at INTEGER,
    expires_at INTEGER,            -- validade do Pix
    paid_at INTEGER,
    close_at INTEGER,              -- quando apagar o canal
    closed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_rental_user ON rental_orders(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_rental_payment ON rental_orders(mp_payment_id);

  CREATE TABLE IF NOT EXISTS rental_panels (
    message_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    guild_id TEXT NOT NULL
  );

  -- Vitrines dos lojistas
  CREATE TABLE IF NOT EXISTS showcases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hosting_user_id TEXT NOT NULL,
    shop_name TEXT NOT NULL,
    product_name TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    stock_qty INTEGER,             -- NULL = estoque infinito
    description TEXT NOT NULL DEFAULT '',
    pix_key TEXT,
    image_url TEXT,
    button_label TEXT,
    button_emoji TEXT,
    delivery_content TEXT,         -- infinito: texto entregue a todos | limitado: texto original da fila
    step INTEGER NOT NULL DEFAULT 1, -- 1 = só a etapa 1 (rascunho) | 2 = completa
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_showcases_user ON showcases(hosting_user_id);

  -- Fila de entrega (estoque limitado): um item por linha
  CREATE TABLE IF NOT EXISTS showcase_stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    showcase_id INTEGER NOT NULL REFERENCES showcases(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'available', -- available | reserved | sold
    cart_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_stock_showcase ON showcase_stock(showcase_id, status, id);

  -- Mensagens de vitrine publicadas (atualizadas em tempo real)
  CREATE TABLE IF NOT EXISTS published (
    message_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    guild_id TEXT NOT NULL,
    showcase_id INTEGER NOT NULL REFERENCES showcases(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_published_showcase ON published(showcase_id);

  -- Carrinhos de compra (um canal privado por compra)
  CREATE TABLE IF NOT EXISTS carts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    hosting_user_id TEXT NOT NULL,
    showcase_id INTEGER,
    buyer_id TEXT NOT NULL,
    channel_id TEXT,
    shop_name TEXT NOT NULL,
    product_name TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    mode TEXT NOT NULL DEFAULT 'static',         -- mp (confirmação automática) | static (chave Pix, lojista confirma)
    mp_payment_id TEXT,
    pix_code TEXT,
    stock_item_id INTEGER,
    delivery_snapshot TEXT,                      -- o que será entregue (item reservado ou produto padrão)
    status TEXT NOT NULL DEFAULT 'awaiting_payment', -- awaiting_payment | paid | cancelled | expired
    message_id TEXT,
    log_message_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    paid_at INTEGER,
    close_at INTEGER,
    closed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_carts_guild_buyer ON carts(guild_id, buyer_id, status);
  CREATE INDEX IF NOT EXISTS idx_carts_payment ON carts(mp_payment_id);
  CREATE INDEX IF NOT EXISTS idx_carts_hosting ON carts(hosting_user_id, status);

  -- Histórico de cada carrinho (alimenta o log em tempo real do lojista)
  CREATE TABLE IF NOT EXISTS cart_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cart_id INTEGER NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cart_events ON cart_events(cart_id);

  -- Cupons de desconto. scope 'platform' = do DONO (valem no aluguel); 'hosting' = do lojista (valem nas vitrines dele)
  CREATE TABLE IF NOT EXISTS coupons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    owner_id TEXT NOT NULL DEFAULT '',   -- '' no cupom do dono; id do lojista nos demais
    code TEXT NOT NULL,
    kind TEXT NOT NULL,                  -- percent | fixed
    value INTEGER NOT NULL,              -- % (1-95) ou centavos
    max_uses INTEGER,                    -- NULL = ilimitado
    expires_at INTEGER,                  -- NULL = sem validade
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    UNIQUE (scope, owner_id, code)
  );

  -- Uso de cupom: 'reserved' enquanto o pedido/carrinho está aberto, 'used' quando pago; cancelou/expirou = linha apagada
  CREATE TABLE IF NOT EXISTS coupon_redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,                  -- rental | cart
    ref_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'reserved',
    discount_cents INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, ref_id)
  );
  CREATE INDEX IF NOT EXISTS idx_redemptions_coupon ON coupon_redemptions(coupon_id, user_id);
`);

/** Migração aditiva: adiciona a coluna só se ainda não existir (bancos antigos continuam funcionando). */
function addColumn(table, column, definition) {
  const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn('rental_orders', 'original_cents', 'INTEGER');
addColumn('rental_orders', 'coupon_code', 'TEXT');
addColumn('carts', 'original_price_cents', 'INTEGER');
addColumn('carts', 'coupon_code', 'TEXT');

const now = () => Date.now();
const FOREVER = 253402300799000; // 31/12/9999

/** UPDATE genérico a partir de um mapa campo→coluna. */
function updateRow(table, keyColumn, keyValue, allowed, fields) {
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(allowed)) {
    if (fields[key] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(fields[key]);
    }
  }
  if (!sets.length) return false;
  values.push(keyValue);
  return db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${keyColumn} = ?`).run(...values).changes > 0;
}

const HOSTING_FIELDS = {
  expiresAt: 'expires_at',
  blocked: 'blocked',
  blockReason: 'block_reason',
  warnLevel: 'warn_level',
  guildId: 'guild_id',
  shopCategory: 'shop_category',
  shopChannel: 'shop_channel',
  logChannel: 'log_channel',
  cartCategory: 'cart_category',
  mpTokenEnc: 'mp_token_enc',
};
const RENTAL_FIELDS = {
  channelId: 'channel_id',
  status: 'status',
  mpPaymentId: 'mp_payment_id',
  pixCode: 'pix_code',
  messageId: 'message_id',
  expiresAt: 'expires_at',
  closeAt: 'close_at',
  closed: 'closed',
};
const SHOWCASE_FIELDS = {
  shopName: 'shop_name',
  productName: 'product_name',
  priceCents: 'price_cents',
  stockQty: 'stock_qty',
  description: 'description',
  pixKey: 'pix_key',
  imageUrl: 'image_url',
  buttonLabel: 'button_label',
  buttonEmoji: 'button_emoji',
  deliveryContent: 'delivery_content',
  step: 'step',
};
const CART_FIELDS = {
  channelId: 'channel_id',
  mode: 'mode',
  mpPaymentId: 'mp_payment_id',
  pixCode: 'pix_code',
  messageId: 'message_id',
  logMessageId: 'log_message_id',
  expiresAt: 'expires_at',
  closeAt: 'close_at',
  closed: 'closed',
  status: 'status',
};

const store = {
  db,
  FOREVER,
  now,

  // ---------- Configurações ----------
  getSetting(key) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : null;
  },
  setSetting(key, value) {
    if (value === null || value === undefined) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  },

  // ---------- Servidores onde o bot está ----------
  touchGuild(guildId) {
    db.prepare('INSERT OR IGNORE INTO guilds (guild_id, joined_at) VALUES (?, ?)').run(guildId, now());
  },
  removeGuild(guildId) {
    db.prepare('DELETE FROM guilds WHERE guild_id = ?').run(guildId);
  },
  /** Servidores sem hospedagem vinculada que passaram do prazo de carência. */
  unboundGuilds(olderThanMs) {
    return db
      .prepare('SELECT guild_id FROM guilds g WHERE g.joined_at <= ? AND NOT EXISTS (SELECT 1 FROM hostings h WHERE h.guild_id = g.guild_id)')
      .all(olderThanMs)
      .map((r) => r.guild_id);
  },

  // ---------- Hospedagens ----------
  getHosting(userId) {
    return db.prepare('SELECT * FROM hostings WHERE user_id = ?').get(userId);
  },
  getHostingByGuild(guildId) {
    return db.prepare('SELECT * FROM hostings WHERE guild_id = ?').get(guildId);
  },
  ensureHosting(userId) {
    const t = now();
    db.prepare('INSERT OR IGNORE INTO hostings (user_id, created_at, updated_at) VALUES (?, ?, ?)').run(userId, t, t);
    return store.getHosting(userId);
  },
  listHostings() {
    return db.prepare('SELECT * FROM hostings ORDER BY expires_at DESC').all();
  },
  updateHosting(userId, fields) {
    const ok = updateRow('hostings', 'user_id', userId, HOSTING_FIELDS, fields);
    if (ok) db.prepare('UPDATE hostings SET updated_at = ? WHERE user_id = ?').run(now(), userId);
    return ok;
  },
  /** Ativa = não bloqueada e com prazo vigente. */
  isActive(hosting) {
    return Boolean(hosting && !hosting.blocked && hosting.expires_at > now());
  },
  /** 'active' | 'blocked' | 'expired' | 'none' */
  accessState(hosting) {
    if (!hosting) return 'none';
    if (hosting.blocked) return 'blocked';
    if (hosting.expires_at <= now()) return 'expired';
    return 'active';
  },
  /** Soma dias ao prazo existente (se ainda ativo) ou a partir de agora (se vencido). */
  creditDays(userId, days) {
    return db.transaction(() => {
      const h = store.ensureHosting(userId);
      const base = Math.max(h.expires_at, now());
      const until = Math.min(base + days * DAY, FOREVER);
      // Renovou: os avisos recomeçam (se já restar ≤ 1 dia, não manda aviso na hora)
      store.updateHosting(userId, { expiresAt: until, warnLevel: until - now() <= DAY ? 1 : null });
      return store.getHosting(userId);
    })();
  },
  removeDays(userId, days) {
    return db.transaction(() => {
      const h = store.ensureHosting(userId);
      const until = Math.max(0, h.expires_at - days * DAY);
      let warnLevel;
      if (h.expires_at <= now()) warnLevel = h.warn_level; // já estava vencida: nada muda nos avisos
      else if (until <= now()) warnLevel = null; // acabou de vencer: o monitor envia o aviso de expiração
      else warnLevel = until - now() <= DAY ? 1 : null;
      store.updateHosting(userId, { expiresAt: until, warnLevel });
      return store.getHosting(userId);
    })();
  },
  setBlocked(userId, blocked, reason = null) {
    store.ensureHosting(userId);
    store.updateHosting(userId, { blocked: blocked ? 1 : 0, blockReason: blocked ? reason : null });
    return store.getHosting(userId);
  },
  /** Vincula o servidor (e zera a estrutura antiga, que pertencia a outro servidor). */
  bindGuild(userId, guildId) {
    const h = store.getHosting(userId);
    if (h && h.guild_id === guildId) return h;
    store.updateHosting(userId, { guildId, shopCategory: null, shopChannel: null, logChannel: null, cartCategory: null });
    return store.getHosting(userId);
  },
  unbindGuild(userId) {
    store.updateHosting(userId, { guildId: null, shopCategory: null, shopChannel: null, logChannel: null, cartCategory: null });
  },
  /** Hospedagens com prazo a monitorar (exclui as que nunca tiveram dias e as vitalícias). */
  hostingsToWatch() {
    return db.prepare('SELECT * FROM hostings WHERE expires_at > 0 AND expires_at < ?').all(FOREVER);
  },

  // ---------- Aluguéis ----------
  createRental({ userId, guildId, days, amountCents, closeAt }) {
    const info = db
      .prepare('INSERT INTO rental_orders (user_id, guild_id, days, amount_cents, created_at, close_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, guildId, days, amountCents, now(), closeAt);
    return store.getRental(info.lastInsertRowid);
  },
  getRental(id) {
    return db.prepare('SELECT * FROM rental_orders WHERE id = ?').get(id);
  },
  rentalByChannel(channelId) {
    return db.prepare('SELECT * FROM rental_orders WHERE channel_id = ? ORDER BY id DESC').get(channelId);
  },
  rentalByPayment(paymentId) {
    return db.prepare('SELECT * FROM rental_orders WHERE mp_payment_id = ?').get(String(paymentId));
  },
  /** Pedido em andamento do usuário (um canal de aluguel por vez). */
  openRentalForUser(userId) {
    return db
      .prepare("SELECT * FROM rental_orders WHERE user_id = ? AND closed = 0 AND status IN ('awaiting_terms','awaiting_payment') ORDER BY id DESC LIMIT 1")
      .get(userId);
  },
  updateRental(id, fields) {
    return updateRow('rental_orders', 'id', id, RENTAL_FIELDS, fields);
  },
  /** Aceite dos termos: atômico, só o primeiro clique vence (evita dois Pix). */
  claimRentalTerms(id) {
    return (
      db
        .prepare("UPDATE rental_orders SET status = 'awaiting_payment', terms_accepted_at = ?, close_at = NULL WHERE id = ? AND status = 'awaiting_terms'")
        .run(now(), id).changes > 0
    );
  },
  /** Falha ao gerar o Pix: volta para o passo dos termos. */
  revertRentalTerms(id, closeAt) {
    db.prepare("UPDATE rental_orders SET status = 'awaiting_terms', terms_accepted_at = NULL, close_at = ? WHERE id = ? AND status = 'awaiting_payment'").run(closeAt, id);
  },
  /** Marca como pago. Idempotente: só o primeiro chamador recebe true. */
  markRentalPaid(id) {
    const paid = db.prepare("UPDATE rental_orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'awaiting_payment'").run(now(), id).changes > 0;
    if (paid) store.confirmRedemption('rental', id);
    return paid;
  },
  /** cancelled | expired — vale para quem ainda não pagou. */
  endRental(id, status, closeAt) {
    const ended =
      db
        .prepare("UPDATE rental_orders SET status = ?, close_at = ? WHERE id = ? AND status IN ('awaiting_terms','awaiting_payment')")
        .run(status, closeAt, id).changes > 0;
    if (ended) store.releaseRedemption('rental', id); // cancelou/expirou: o cupom volta a ficar disponível
    return ended;
  },
  pendingRentalPayments() {
    return db.prepare("SELECT * FROM rental_orders WHERE status = 'awaiting_payment' AND mp_payment_id IS NOT NULL").all();
  },
  dueRentals() {
    return db.prepare('SELECT * FROM rental_orders WHERE closed = 0 AND close_at IS NOT NULL AND close_at <= ?').all(now());
  },
  rentalStats() {
    return db.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(amount_cents), 0) AS revenue FROM rental_orders WHERE status = 'paid'").get();
  },

  saveRentalPanel({ messageId, channelId, guildId }) {
    db.prepare('INSERT OR REPLACE INTO rental_panels (message_id, channel_id, guild_id) VALUES (?, ?, ?)').run(messageId, channelId, guildId);
  },
  listRentalPanels() {
    return db.prepare('SELECT * FROM rental_panels').all();
  },
  deleteRentalPanel(messageId) {
    db.prepare('DELETE FROM rental_panels WHERE message_id = ?').run(messageId);
  },

  // ---------- Vitrines ----------
  countShowcases(userId) {
    return db.prepare('SELECT COUNT(*) AS c FROM showcases WHERE hosting_user_id = ?').get(userId).c;
  },
  createShowcase(userId, f) {
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO showcases (hosting_user_id, shop_name, product_name, price_cents, stock_qty, description, step, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(userId, f.shopName, f.productName, f.priceCents, f.stockQty, f.description || '', t, t);
    return store.getShowcase(info.lastInsertRowid);
  },
  getShowcase(id) {
    return db.prepare('SELECT * FROM showcases WHERE id = ?').get(id);
  },
  listShowcases(userId, { onlyComplete = false } = {}) {
    return db
      .prepare(`SELECT * FROM showcases WHERE hosting_user_id = ? ${onlyComplete ? 'AND step = 2' : ''} ORDER BY id`)
      .all(userId);
  },
  updateShowcase(id, fields) {
    const ok = updateRow('showcases', 'id', id, SHOWCASE_FIELDS, fields);
    if (ok) db.prepare('UPDATE showcases SET updated_at = ? WHERE id = ?').run(now(), id);
    return ok;
  },
  deleteShowcase(id) {
    return db.prepare('DELETE FROM showcases WHERE id = ?').run(id).changes > 0;
  },
  /** Rascunhos (etapa 2 nunca concluída) antigos. */
  purgeDrafts(olderThanMs) {
    return db.prepare('DELETE FROM showcases WHERE step = 1 AND created_at <= ?').run(olderThanMs).changes;
  },

  // ---------- Estoque / fila ----------
  /** Troca a fila disponível pelas novas linhas (reservados e vendidos não são tocados). */
  replaceQueue(showcaseId, lines) {
    return db.transaction(() => {
      db.prepare("DELETE FROM showcase_stock WHERE showcase_id = ? AND status = 'available'").run(showcaseId);
      const insert = db.prepare('INSERT INTO showcase_stock (showcase_id, content) VALUES (?, ?)');
      for (const line of lines) insert.run(showcaseId, line);
      return lines.length;
    })();
  },
  queueLines(showcaseId) {
    return db
      .prepare("SELECT content FROM showcase_stock WHERE showcase_id = ? AND status = 'available' ORDER BY id")
      .all(showcaseId)
      .map((r) => r.content);
  },
  queueCounts(showcaseId) {
    const rows = db.prepare('SELECT status, COUNT(*) AS c FROM showcase_stock WHERE showcase_id = ? GROUP BY status').all(showcaseId);
    const counts = { available: 0, reserved: 0, sold: 0 };
    for (const r of rows) counts[r.status] = r.c;
    return counts;
  },
  /**
   * Situação do estoque para exibir/vender.
   * Infinito: sempre disponível. Limitado: vende o MENOR entre "unidades restantes" e "itens na fila",
   * descontando o que está reservado em carrinhos abertos.
   */
  availability(showcase) {
    if (showcase.stock_qty === null || showcase.stock_qty === undefined) {
      return { infinite: true, left: null, soldOut: false, queue: null, qty: null, reserved: 0 };
    }
    const c = store.queueCounts(showcase.id);
    const left = Math.max(0, Math.min(showcase.stock_qty - c.reserved, c.available));
    return { infinite: false, left, soldOut: left <= 0, queue: c.available, qty: showcase.stock_qty, reserved: c.reserved };
  },

  // ---------- Carrinhos ----------
  /**
   * Abre o carrinho reservando, de forma atômica, o PRIMEIRO item da fila (estoque limitado).
   * Retorna { ok: true, cart } | { ok: false, reason: 'sold_out' | 'has_cart', cart? }.
   */
  openCartWithReservation({ showcase, buyerId, guildId, pixKey, expiresAt }) {
    return db.transaction(() => {
      const fresh = store.getShowcase(showcase.id);
      if (!fresh) return { ok: false, reason: 'gone' };

      const existing = db
        .prepare("SELECT * FROM carts WHERE guild_id = ? AND buyer_id = ? AND status = 'awaiting_payment' AND closed = 0 ORDER BY id DESC LIMIT 1")
        .get(guildId, buyerId);
      if (existing) return { ok: false, reason: 'has_cart', cart: existing };

      let item = null;
      const avail = store.availability(fresh);
      if (!avail.infinite) {
        if (avail.soldOut) return { ok: false, reason: 'sold_out' };
        item = db.prepare("SELECT id, content FROM showcase_stock WHERE showcase_id = ? AND status = 'available' ORDER BY id LIMIT 1").get(fresh.id);
        if (!item) return { ok: false, reason: 'sold_out' };
      }

      const info = db
        .prepare(
          `INSERT INTO carts (guild_id, hosting_user_id, showcase_id, buyer_id, shop_name, product_name, price_cents,
             stock_item_id, delivery_snapshot, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          guildId,
          fresh.hosting_user_id,
          fresh.id,
          buyerId,
          fresh.shop_name,
          fresh.product_name,
          fresh.price_cents,
          item ? item.id : null,
          item ? item.content : fresh.delivery_content || '',
          now(),
          expiresAt
        );
      const cartId = Number(info.lastInsertRowid);
      if (item) db.prepare("UPDATE showcase_stock SET status = 'reserved', cart_id = ? WHERE id = ?").run(cartId, item.id);
      return { ok: true, cart: store.getCart(cartId) };
    })();
  },
  getCart(id) {
    return db.prepare('SELECT * FROM carts WHERE id = ?').get(id);
  },
  cartByChannel(channelId) {
    return db.prepare('SELECT * FROM carts WHERE channel_id = ? ORDER BY id DESC').get(channelId);
  },
  cartByPayment(guildId, paymentId) {
    return db.prepare('SELECT * FROM carts WHERE guild_id = ? AND mp_payment_id = ?').get(guildId, String(paymentId));
  },
  updateCart(id, fields) {
    return updateRow('carts', 'id', id, CART_FIELDS, fields);
  },
  pendingCartPayments() {
    return db.prepare("SELECT * FROM carts WHERE status = 'awaiting_payment' AND mode = 'mp' AND mp_payment_id IS NOT NULL").all();
  },
  /** Carrinhos "estáticos" (sem API) que passaram do prazo, e os que não chegaram a gerar o pagamento. */
  expiredUnpaidCarts() {
    return db.prepare("SELECT * FROM carts WHERE status = 'awaiting_payment' AND expires_at <= ?").all(now());
  },
  dueCarts() {
    return db.prepare('SELECT * FROM carts WHERE closed = 0 AND close_at IS NOT NULL AND close_at <= ?').all(now());
  },
  openCartsOfHosting(userId) {
    return db.prepare("SELECT * FROM carts WHERE hosting_user_id = ? AND closed = 0").all(userId);
  },
  /** Pago: o item reservado vira "vendido" e 1 unidade sai do estoque. Idempotente. */
  markCartPaid(id) {
    return db.transaction(() => {
      const cart = store.getCart(id);
      const res = db.prepare("UPDATE carts SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'awaiting_payment'").run(now(), id);
      if (res.changes === 0) return false;
      store.confirmRedemption('cart', id);
      if (cart.stock_item_id) db.prepare("UPDATE showcase_stock SET status = 'sold' WHERE id = ?").run(cart.stock_item_id);
      if (cart.showcase_id) db.prepare('UPDATE showcases SET stock_qty = MAX(stock_qty - 1, 0) WHERE id = ? AND stock_qty IS NOT NULL').run(cart.showcase_id);
      return true;
    })();
  },
  /** Cancelado/expirado: o item volta ao INÍCIO da fila (mesmo id) e a unidade é liberada. */
  releaseCart(id, status) {
    return db.transaction(() => {
      const cart = store.getCart(id);
      const res = db.prepare("UPDATE carts SET status = ? WHERE id = ? AND status = 'awaiting_payment'").run(status, id);
      if (res.changes === 0) return false;
      store.releaseRedemption('cart', id);
      if (cart.stock_item_id) db.prepare("UPDATE showcase_stock SET status = 'available', cart_id = NULL WHERE id = ? AND status = 'reserved'").run(cart.stock_item_id);
      return true;
    })();
  },
  addCartEvent(cartId, text) {
    db.prepare('INSERT INTO cart_events (cart_id, at, text) VALUES (?, ?, ?)').run(cartId, now(), text);
  },
  cartEvents(cartId, limit = 12) {
    return db.prepare('SELECT * FROM (SELECT * FROM cart_events WHERE cart_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id').all(cartId, limit);
  },

  // ---------- Cupons ----------
  createCoupon({ scope, ownerId = '', code, kind, value, maxUses = null, expiresAt = null }) {
    try {
      const info = db
        .prepare('INSERT INTO coupons (scope, owner_id, code, kind, value, max_uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(scope, ownerId, code, kind, value, maxUses, expiresAt, now());
      return { ok: true, coupon: store.getCoupon(info.lastInsertRowid) };
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) return { ok: false, reason: 'exists' };
      throw err;
    }
  },
  getCoupon(id) {
    return db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
  },
  findCoupon(scope, ownerId, code) {
    return db.prepare('SELECT * FROM coupons WHERE scope = ? AND owner_id = ? AND code = ?').get(scope, ownerId || '', code);
  },
  /** Cupons com a contagem de usos (reservados + pagos). */
  listCoupons(scope, ownerId = '') {
    return db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM coupon_redemptions r WHERE r.coupon_id = c.id) AS uses
         FROM coupons c WHERE c.scope = ? AND c.owner_id = ? ORDER BY c.id`
      )
      .all(scope, ownerId || '');
  },
  countCoupons(scope, ownerId = '') {
    return db.prepare('SELECT COUNT(*) AS c FROM coupons WHERE scope = ? AND owner_id = ?').get(scope, ownerId || '').c;
  },
  /** Há algum cupom ativo e válido para este lojista? (decide se o botão 🎟️ aparece no carrinho) */
  hasUsableCoupons(ownerId) {
    return Boolean(
      db.prepare("SELECT 1 AS x FROM coupons WHERE scope = 'hosting' AND owner_id = ? AND active = 1 AND (expires_at IS NULL OR expires_at > ?) LIMIT 1").get(ownerId, now())
    );
  },
  setCouponActive(id, active) {
    return db.prepare('UPDATE coupons SET active = ? WHERE id = ?').run(active ? 1 : 0, id).changes > 0;
  },
  deleteCoupon(id) {
    return db.prepare('DELETE FROM coupons WHERE id = ?').run(id).changes > 0;
  },
  /**
   * Confere se o cupom pode ser usado por esta pessoa. Retorna o motivo da recusa ou null se está liberado.
   * `except` ignora a reserva do próprio pedido (trocar de cupom / digitar o mesmo de novo).
   */
  couponProblem(coupon, userId, except = null) {
    if (!coupon || !coupon.active) return 'invalid';
    if (coupon.expires_at && coupon.expires_at <= now()) return 'expired';
    const skip = except ? "AND NOT (kind = ? AND ref_id = ?)" : '';
    const args = except ? [except.kind, except.refId] : [];
    if (coupon.max_uses !== null) {
      const used = db.prepare(`SELECT COUNT(*) AS c FROM coupon_redemptions WHERE coupon_id = ? ${skip}`).get(coupon.id, ...args).c;
      if (used >= coupon.max_uses) return 'exhausted';
    }
    const mine = db.prepare(`SELECT 1 AS x FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ? ${skip} LIMIT 1`).get(coupon.id, userId, ...args);
    if (mine) return 'already_used';
    return null;
  },
  /** Simula o cupom sem gravar nada: { ok, coupon, finalCents, discountCents } | { ok: false, reason }. */
  previewCoupon({ scope, ownerId = '', code, userId, baseCents, except = null }) {
    const coupon = store.findCoupon(scope, ownerId, code);
    const problem = store.couponProblem(coupon, userId, except);
    if (problem) return { ok: false, reason: problem };
    const { finalCents, discountCents } = calcDiscount(coupon.kind, coupon.value, baseCents);
    if (discountCents <= 0) return { ok: false, reason: 'no_discount' };
    return { ok: true, coupon, finalCents, discountCents };
  },
  /** Aluguel: aplica (ou troca) o cupom no pedido ainda sem Pix. Atômico. */
  applyRentalCoupon({ orderId, userId, code }) {
    return db.transaction(() => {
      const order = store.getRental(orderId);
      if (!order || order.status !== 'awaiting_terms') return { ok: false, reason: 'closed' };
      const base = order.original_cents ?? order.amount_cents;
      const pre = store.previewCoupon({ scope: 'platform', code, userId, baseCents: base, except: { kind: 'rental', refId: orderId } });
      if (!pre.ok) return pre;
      store.releaseRedemption('rental', orderId);
      db.prepare("INSERT INTO coupon_redemptions (coupon_id, user_id, kind, ref_id, discount_cents, created_at) VALUES (?, ?, 'rental', ?, ?, ?)").run(
        pre.coupon.id,
        userId,
        orderId,
        pre.discountCents,
        now()
      );
      db.prepare('UPDATE rental_orders SET original_cents = ?, amount_cents = ?, coupon_code = ? WHERE id = ?').run(base, pre.finalCents, pre.coupon.code, orderId);
      return { ok: true, coupon: pre.coupon, finalCents: pre.finalCents, discountCents: pre.discountCents, order: store.getRental(orderId) };
    })();
  },
  /** Carrinho: grava o cupom junto com o NOVO Pix (já criado). Revalida tudo na transação. */
  commitCartCoupon({ cartId, userId, code, mpPaymentId, pixCode, expiresAt }) {
    return db.transaction(() => {
      const cart = store.getCart(cartId);
      if (!cart || cart.status !== 'awaiting_payment') return { ok: false, reason: 'closed' };
      if (cart.coupon_code) return { ok: false, reason: 'has_coupon' };
      const pre = store.previewCoupon({ scope: 'hosting', ownerId: cart.hosting_user_id, code, userId, baseCents: cart.price_cents });
      if (!pre.ok) return pre;
      db.prepare("INSERT INTO coupon_redemptions (coupon_id, user_id, kind, ref_id, discount_cents, created_at) VALUES (?, ?, 'cart', ?, ?, ?)").run(
        pre.coupon.id,
        userId,
        cartId,
        pre.discountCents,
        now()
      );
      db.prepare('UPDATE carts SET original_price_cents = price_cents, price_cents = ?, coupon_code = ?, mp_payment_id = ?, pix_code = ?, expires_at = ? WHERE id = ?').run(
        pre.finalCents,
        pre.coupon.code,
        mpPaymentId,
        pixCode,
        expiresAt,
        cartId
      );
      return { ok: true, coupon: pre.coupon, finalCents: pre.finalCents, discountCents: pre.discountCents, cart: store.getCart(cartId) };
    })();
  },
  releaseRedemption(kind, refId) {
    db.prepare("DELETE FROM coupon_redemptions WHERE kind = ? AND ref_id = ? AND status = 'reserved'").run(kind, refId);
  },
  confirmRedemption(kind, refId) {
    db.prepare("UPDATE coupon_redemptions SET status = 'used' WHERE kind = ? AND ref_id = ?").run(kind, refId);
  },

  // ---------- Published (vitrines publicadas) ----------
  savePublished({ messageId, channelId, guildId, showcaseId }) {
    db.prepare('INSERT OR REPLACE INTO published (message_id, channel_id, guild_id, showcase_id) VALUES (?, ?, ?, ?)').run(messageId, channelId, guildId, showcaseId);
  },
  listPublished(showcaseId) {
    return db.prepare('SELECT * FROM published WHERE showcase_id = ?').all(showcaseId);
  },
  deletePublished(messageId) {
    db.prepare('DELETE FROM published WHERE message_id = ?').run(messageId);
  },

  // ---------- Estatísticas ----------
  globalStats() {
    const h = db.prepare('SELECT COUNT(*) AS total FROM hostings').get();
    const active = db.prepare('SELECT COUNT(*) AS c FROM hostings WHERE blocked = 0 AND expires_at > ?').get(now());
    const bound = db.prepare('SELECT COUNT(*) AS c FROM hostings WHERE guild_id IS NOT NULL').get();
    const r = store.rentalStats();
    return { hostings: h.total, active: active.c, bound: bound.c, rentals: r.orders, revenue: r.revenue };
  },
  salesStats(userId) {
    return db
      .prepare("SELECT COUNT(*) AS sales, COALESCE(SUM(price_cents), 0) AS revenue FROM carts WHERE hosting_user_id = ? AND status = 'paid'")
      .get(userId);
  },
};

module.exports = store;
