const { REST, Routes } = require('discord.js');
const config = require('./config');
const { loadCommands } = require('./loadCommands');

/**
 * Comandos do DONO (ownerOnly: /admin) são registrados SÓ no seu servidor (MAIN_GUILD_ID ou GUILD_ID),
 * então não aparecem para os clientes. Os demais (/hospedar, /paineldono, /ajuda) são globais.
 * Rodar de novo apaga comandos antigos que não existem mais (/setup, /aluguel, /config...).
 */
(async () => {
  const all = [...loadCommands().values()];
  const ownerBody = all.filter((c) => c.ownerOnly).map((c) => c.data.toJSON());
  const publicBody = all.filter((c) => !c.ownerOnly).map((c) => c.data.toJSON());
  const rest = new REST({ version: '10' }).setToken(config.token);
  const mainGuild = config.mainGuildId || config.guildId;

  if (!mainGuild) {
    console.error('Defina MAIN_GUILD_ID (ID do SEU servidor) no .env: é onde os comandos do dono aparecem.');
    process.exit(1);
  }

  if (config.guildId && !config.mainGuildId) {
    // Modo teste: tudo no mesmo servidor, instantâneo
    await rest.put(Routes.applicationGuildCommands(config.clientId, config.guildId), { body: [...ownerBody, ...publicBody] });
    await rest.put(Routes.applicationCommands(config.clientId), { body: [] });
    console.log(`✅ ${ownerBody.length + publicBody.length} comandos registrados só no servidor ${config.guildId} (modo teste).`);
    return;
  }

  await rest.put(Routes.applicationGuildCommands(config.clientId, mainGuild), { body: ownerBody });
  await rest.put(Routes.applicationCommands(config.clientId), { body: publicBody });
  console.log(`✅ Dono (${ownerBody.map((c) => '/' + c.name).join(', ')}): só no servidor ${mainGuild}`);
  console.log(`✅ Clientes (${publicBody.map((c) => '/' + c.name).join(', ')}): globais (até 1h para aparecer).`);
})().catch((err) => {
  console.error('Falha ao registrar comandos:', err);
  process.exit(1);
});
