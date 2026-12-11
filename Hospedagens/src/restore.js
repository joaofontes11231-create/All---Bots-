// Roda ANTES do bot (veja o Dockerfile). Em hospedagem sem disco permanente (ex.: Render grátis),
// o banco some a cada reinício; aqui ele é recuperado do último backup guardado num canal PRIVADO do Discord.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

const dataDir = process.env.PHYMANTS_DATA_DIR || path.join(__dirname, '..', 'data');
const dbName = process.env.PHYMANTS_DB_FILE || 'phymants-v6.db';
const JSON_NAME = 'painel-produtos.json';
// Marca que a restauração FALHOU: o backup.js então pausa os backups, para nunca sobrescrever o último backup bom com um banco vazio.
const MARKER = path.join(dataDir, '.restore-failed');

(async () => {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.rmSync(MARKER, { force: true });
  const channel = process.env.BACKUP_CHANNEL_ID;
  const token = process.env.DISCORD_TOKEN;
  if (!channel || !token) return console.log('[restore] BACKUP_CHANNEL_ID não definido: sem restauração automática.');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(path.join(dataDir, dbName))) return console.log('[restore] Banco já existe; nada a restaurar.');

  // Discord às vezes responde 429 (limite) para IPs compartilhados de hospedagem: tenta de novo, respeitando o tempo pedido
  let res;
  const inicio = Date.now();
  for (let i = 1; i <= 6; i++) {
    res = await fetch(`https://discord.com/api/v10/channels/${channel}/messages?limit=50`, {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok || (res.status !== 429 && res.status < 500)) break;
    const corpo = await res.json().catch(() => ({}));
    const espera = Math.min(Number(res.headers.get('retry-after') || corpo.retry_after || 5), 20);
    if (Date.now() - inicio + espera * 1000 > 60000) break;
    console.log(`[restore] Discord respondeu ${res.status} (limite/instabilidade). Tentativa ${i}; aguardando ${espera}s...`);
    await new Promise((r) => setTimeout(r, espera * 1000));
  }
  if (res.status === 429) throw new Error('Discord limitou as requisições (429) — comum em IP compartilhado de hospedagem grátis; o banco não foi restaurado desta vez.');
  if (!res.ok) throw new Error(`Discord respondeu ${res.status} ao ler o canal de backup (confira BACKUP_CHANNEL_ID e as permissões do bot).`);
  const msgs = await res.json();
  const own = process.env.CLIENT_ID;
  const msg = msgs.find((m) => (!own || m.author?.id === own) && (m.attachments || []).some((a) => a.filename === dbName));
  if (!msg) return console.log('[restore] Nenhum backup encontrado no canal (primeira execução?). Começando com banco novo.');

  for (const att of msg.attachments) {
    if (att.filename !== dbName && att.filename !== JSON_NAME) continue;
    const r = await fetch(att.url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Falha ao baixar ${att.filename} (${r.status}).`);
    fs.writeFileSync(path.join(dataDir, att.filename), Buffer.from(await r.arrayBuffer()));
  }
  console.log(`[restore] ✅ Dados restaurados do backup de ${msg.timestamp}.`);
})().catch((e) => {
  try {
    fs.writeFileSync(MARKER, e.message);
  } catch {
    /* sem permissão de escrita */
  }
  console.error('[restore] ❌ Não consegui restaurar:', e.message, '— iniciando com banco novo e PAUSANDO os backups (para não apagar o último bom). Reinicie o serviço para tentar de novo.');
});
