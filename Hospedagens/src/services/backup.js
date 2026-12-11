// Backup automático do banco para um canal PRIVADO do Discord (BACKUP_CHANNEL_ID).
// Pensado para hospedagem grátis sem disco permanente. Veja src/restore.js (restaura na inicialização).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const database = require('../database');

const dataDir = process.env.PHYMANTS_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const dbName = process.env.PHYMANTS_DB_FILE || 'phymants-v6.db';
const channelId = (process.env.BACKUP_CHANNEL_ID || '').trim();
const INTERVAL = Math.max(1, Number(process.env.BACKUP_INTERVAL_MINUTES || 2)) * 60_000;
const KEEP = 5;

const state = { enabled: !!channelId, lastOk: null, lastError: null, lastHash: null, running: false };

function snapshot() {
  const tmp = path.join(dataDir, '.backup-tmp.db');
  fs.rmSync(tmp, { force: true });
  database.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); // cópia consistente, mesmo com o bot em uso
  const buf = fs.readFileSync(tmp);
  fs.rmSync(tmp, { force: true });
  return buf;
}

async function run(client, force = false) {
  if (!state.enabled || state.running) return;
  if (fs.existsSync(path.join(dataDir, '.restore-failed'))) {
    state.lastError = 'A restauração do último backup falhou ao ligar; backups PAUSADOS para não sobrescrever o backup bom. Reinicie o serviço no Render.';
    return;
  }
  state.running = true;
  try {
    const db = snapshot();
    const jsonFile = path.join(dataDir, 'painel-produtos.json');
    const json = fs.existsSync(jsonFile) ? fs.readFileSync(jsonFile) : null;
    const hash = crypto.createHash('sha256').update(db).update(json || '').digest('hex');
    if (!force && hash === state.lastHash) return;

    const channel = await client.channels.fetch(channelId);
    const files = [{ attachment: db, name: dbName }];
    if (json) files.push({ attachment: json, name: 'painel-produtos.json' });
    await channel.send({ content: `💾 Backup automático • ${new Date().toISOString()}`, files });
    state.lastHash = hash;
    state.lastOk = Date.now();
    state.lastError = null;

    // mantém só os últimos backups
    const msgs = await channel.messages.fetch({ limit: 50 });
    const mine = [...msgs.values()].filter((m) => m.author.id === client.user.id && m.attachments.size > 0);
    for (const old of mine.slice(KEEP)) await old.delete().catch(() => {});
  } catch (e) {
    state.lastError = e.message;
    console.error('[backup]', e.message);
  } finally {
    state.running = false;
  }
}

function start(client) {
  if (!state.enabled) return console.log('[backup] DESLIGADO: defina BACKUP_CHANNEL_ID para não perder dados em hospedagem sem disco permanente.');
  console.log(`[backup] Ativo: a cada ${INTERVAL / 60000} min no canal ${channelId}.`);
  run(client, true);
  setInterval(() => run(client), INTERVAL);
}

/** Backup final ao desligar (SIGTERM), com limite de tempo. */
async function final(client) {
  if (!state.enabled) return;
  state.running = false;
  await Promise.race([run(client), new Promise((r) => setTimeout(r, 12_000))]);
}

module.exports = { start, final, status: () => ({ ...state }) };
