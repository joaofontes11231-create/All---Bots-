const dns = require('dns');
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

const { Client, Events, GatewayIntentBits, ActivityType } = require('discord.js');
const config = require('./config');
const database = require('./database');
const { assertKey } = require('./services/crypto');
const { loadCommands } = require('./loadCommands');
const { createHandler } = require('./handlers/interactions');
const { startWebhookServer } = require('./web/webhook');
const { startRentalWatcher } = require('./services/rentals');
const { startCartWatcher } = require('./services/carts');
const hosting = require('./services/hosting');
const painelProduto = require('./commands/painelproduto');
const sistema = require('./services/sistema');
const backup = require('./services/backup');

assertKey(); // falha cedo se ENCRYPTION_KEY estiver errada

const commands = loadCommands();

// +Sistema lê o texto das mensagens: precisa de "Message Content Intent" ligada no Portal do Discord.
const INTENTS_COMPLETAS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent];
const INTENTS_BASICAS = [GatewayIntentBits.Guilds];
const LOGIN_TIMEOUT_MS = 60000; // margem maior caso o Gateway/rede do Render demore a responder
let client;

function criarCliente(intents) {
  client = new Client({ intents });
  registrar(client);
  return client;
}

function registrar(client) {
  client.once(Events.ClientReady, (c) => {
    console.log(`[bot] ${config.brandName} online como ${c.user.tag} em ${c.guilds.cache.size} servidor(es).`);
    c.user.setActivity('/ajuda • vendas via Pix', { type: ActivityType.Watching });
    for (const guild of c.guilds.cache.values()) database.touchGuild(guild.id);
    startRentalWatcher(c);
    startCartWatcher(c);
    hosting.startHostingWatcher(c);
    backup.start(c);
    console.log(config.systemChannelId ? `[sistema] +Sistema ativo no canal ${config.systemChannelId}.` : '[sistema] +Sistema DESLIGADO: defina SISTEMA_CHANNEL_ID no .env.');
  });

  client.on(Events.GuildCreate, (guild) => {
    console.log(`[bot] Entrei em ${guild.name} (${guild.id}).`);
    hosting.onGuildJoin(client, guild).catch((err) => console.warn(`[hospedagem] ${err.message}`));
  });
  client.on(Events.GuildDelete, (guild) => {
    hosting.onGuildLeave(client, guild).catch((err) => console.warn(`[hospedagem] ${err.message}`));
  });

  client.on(Events.InteractionCreate, createHandler(commands));
  painelProduto.register(client); // botões do /painelproduto (comprar / já paguei)
  client.on(Events.MessageCreate, (message) => sistema.onMessage(client, message).catch((err) => console.error('[+Sistema]', err)));

  client.on(Events.Error, (err) => console.error('[discord]', err));
  client.on(Events.Warn, (m) => console.warn('[discord] aviso:', m));
  client.rest.on('rateLimited', (i) => console.warn(`[discord] limite de requisições em ${i.method} ${i.route}: aguardando ${Math.ceil(i.timeToReset / 1000)}s`));
}

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

async function shutdown() {
  console.log('[bot] Encerrando...');
  try {
    await backup.final(client); // último backup antes de sair (banco ainda aberto)
  } catch {
    /* segue o desligamento */
  }
  try { client?.destroy(); } catch {}
  try { database.db.close(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// O servidor HTTP abre ANTES do login: hospedagens como o Render exigem uma porta aberta logo na subida
// (e o site/health ficam no ar mesmo se o Discord demorar a conectar).
const clienteAtual = new Proxy(
  {},
  {
    get(_, prop) {
      const v = client ? client[prop] : undefined;
      return typeof v === 'function' ? v.bind(client) : v;
    },
  }
);

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function loginComTimeout(token, ms = LOGIN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Timeout (${Math.round(ms / 1000)}s) aguardando conexão com o Discord Gateway`));
      }
    }, ms);

    client.login(token)
      .then((res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
  });
}

async function loginComTentativas() {
  const token = (config.token || '').trim();
  if (!token) {
    throw new Error('Token do bot vazio/ausente (verifique DISCORD_TOKEN / config.token no Render)');
  }

  for (let tentativa = 1; ; tentativa++) {
    try {
      console.log(`[login] Tentativa ${tentativa} conectando ao Discord...`);
      return await loginComTimeout(token);
    } catch (err) {
      const msg = err?.message || String(err);
      if (/disallowed intents/i.test(msg) || err?.code === 'DisallowedIntents') throw err;
      if (/token/i.test(msg) && /invalid/i.test(msg)) throw err; // token errado: não adianta repetir

      const espera = Math.min(15 * tentativa, 120);
      console.error(`[login] Tentativa ${tentativa} falhou: ${msg}. Nova tentativa em ${espera}s...`);
      try { client?.destroy(); } catch {}
      criarCliente(client?.options?.intents || INTENTS_COMPLETAS);
      await esperar(espera * 1000);
    }
  }
}

async function iniciar() {
  console.log('[boot] Iniciando webhook e cliente Discord...');
  startWebhookServer(clienteAtual);
  criarCliente(INTENTS_COMPLETAS);
  try {
    await loginComTentativas();
  } catch (err) {
    if (/disallowed intents/i.test(err.message) || err.code === 'DisallowedIntents') {
      console.error('⚠️  [intents] "Message Content Intent" está DESLIGADA no Portal do Discord → o comando +Sistema não vai funcionar.');
      console.error('    Ligue em https://discord.com/developers/applications → seu app → Bot → Privileged Gateway Intents → MESSAGE CONTENT INTENT → Save.');
      console.error('    Iniciando o bot sem ela (o resto funciona normalmente)...');
      try { client?.destroy(); } catch {}
      criarCliente(INTENTS_BASICAS);
      return loginComTentativas();
    }
    throw err;
  }
}

iniciar().catch((err) => {
  console.error('[login] Falha ao iniciar o bot:', err.message);
  process.exit(1);
});
