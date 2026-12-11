require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, Collection, Events } = require('discord.js');

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ DISCORD_TOKEN ausente no .env');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.commands = new Collection();

const dir = path.join(__dirname, 'commands');
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
  const cmd = require(path.join(dir, file));
  if (cmd.data && cmd.execute) client.commands.set(cmd.data.name, cmd);
  if (typeof cmd.register === 'function') cmd.register(client); // botões, menus e formulários (suporte)
}

client.once(Events.ClientReady, (c) => console.log(`[bot] Online como ${c.user.tag}.`));

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const cmd = client.commands.get(interaction.commandName);
  if (!cmd) return;
  try {
    await cmd.execute(interaction);
  } catch (e) {
    console.error(`[cmd ${interaction.commandName}]`, e);
    const msg = { content: '❌ Erro ao executar o comando.', flags: 64 };
    if (interaction.deferred || interaction.replied) await interaction.editReply(msg).catch(() => {});
    else await interaction.reply(msg).catch(() => {});
  }
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
require('./keepalive').iniciar();
client.login(process.env.DISCORD_TOKEN);
