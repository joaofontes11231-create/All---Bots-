require('dotenv').config();
const { Client, GatewayIntentBits, Collection } = require('discord.js');
const fs = require('fs');
const path = require('path');

function criarBot(nome, token) {
  if (!token || !token.trim()) {
    console.warn(`[${nome}] Token não definido, pulando inicialização.`);
    return null;
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
    ],
  });

  client.commands = new Collection();

  client.once('ready', () => {
    console.log(`[${nome}] Online como ${client.user.tag}`);
  });

  client.on('error', (err) => {
    console.error(`[${nome}] Erro:`, err.message);
  });

  client.login(token.trim()).catch((err) => {
    console.error(`[${nome}] Falha no login:`, err.message);
  });

  return client;
}

function carregarModulos(client, pastaRelativa) {
  if (!client) return;
  const dir = path.join(__dirname, pastaRelativa);
  if (!fs.existsSync(dir)) return;

  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const mod = require(path.join(dir, file));
    if (typeof mod === 'function') {
      mod(client);
    } else if (mod && mod.name && typeof mod.execute === 'function') {
      client.commands.set(mod.name, mod);
    }
  }
}

// Modo 1: .env único com os 5 bots
const bots = {
  hospedagem: criarBot('HOSPEDAGEM', process.env.HOSPEDAGEM_TOKEN),
  vendas: criarBot('VENDAS', process.env.VENDAS_TOKEN),
  drops: criarBot('DROPS', process.env.DROPS_TOKEN),
  entrada: criarBot('ENTRADA', process.env.ENTRADA_TOKEN),
  falar: criarBot('FALAR', process.env.FALAR_TOKEN),
};

// Modo 2: .env individual (DISCORD_TOKEN ou TOKEN)
const tokenIndividual = process.env.DISCORD_TOKEN || process.env.TOKEN;
if (!Object.values(bots).some(Boolean) && tokenIndividual) {
  bots.unico = criarBot(process.env.STORE_NAME || 'BOT_UNICO', tokenIndividual);
  carregarModulos(bots.unico, './commands');
  carregarModulos(bots.unico, './events');
} else {
  carregarModulos(bots.hospedagem, './bots/hospedagem');
  carregarModulos(bots.vendas, './bots/vendas');
  carregarModulos(bots.drops, './bots/drops');
  carregarModulos(bots.entrada, './bots/entrada');
  carregarModulos(bots.falar, './bots/falar');
}

module.exports = { bots, criarBot, carregarModulos };
