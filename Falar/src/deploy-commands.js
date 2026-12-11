require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { REST, Routes } = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('❌ Defina DISCORD_TOKEN e CLIENT_ID no .env');
  process.exit(1);
}

const dir = path.join(__dirname, 'commands');
const body = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.js'))
  .map((f) => require(path.join(dir, f)))
  .filter((c) => c.data)
  .map((c) => c.data.toJSON());

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
(async () => {
  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body });
      console.log(`✅ ${body.length} comando(s) registrados no servidor ${GUILD_ID}.`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body });
      console.log(`✅ ${body.length} comando(s) globais registrados (até 1h para aparecer).`);
    }
  } catch (e) {
    console.error('❌ Falha ao registrar comandos:', e);
    process.exit(1);
  }
})();
