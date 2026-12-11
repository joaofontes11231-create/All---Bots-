// Vértice Store - Invite Tracker (discord.js v14 + Turso/SQLite)
// npm i discord.js @libsql/client dotenv
// .env: TOKEN, GUILD_ID, CARGO_DROPS_ID, LOG_CHANNEL_ID, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN
require('dotenv').config();
const {
  Client, GatewayIntentBits, Events, EmbedBuilder, SlashCommandBuilder,
  PermissionFlagsBits, MessageFlags, ChannelType,
} = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, VoiceConnectionStatus, entersState } = require('@discordjs/voice');
const { createClient } = require('@libsql/client');

const {
  TOKEN, GUILD_ID, CARGO_DROPS_ID, LOG_CHANNEL_ID,
  TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, OWNER_ID,
} = process.env;

const META = 2;
const MIN_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COR = 0xE5B84B;

const db = createClient({
  url: TURSO_DATABASE_URL || 'file:local.db',
  authToken: TURSO_AUTH_TOKEN,
});

// ---------- SCHEMA ----------
async function initDb() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS convites (
      guild_id     TEXT NOT NULL,
      convidado_id TEXT NOT NULL,
      convidador_id TEXT NOT NULL,
      codigo       TEXT,
      status       TEXT NOT NULL DEFAULT 'ativo', -- 'ativo' | 'saiu'
      entrou_em    INTEGER NOT NULL,
      saiu_em      INTEGER,
      PRIMARY KEY (guild_id, convidado_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_convidador ON convites (guild_id, convidador_id, status)`,
    // Anti-alt: quem já entrou alguma vez (não conta de novo se sair e voltar)
    `CREATE TABLE IF NOT EXISTS voz (
      guild_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ja_entrou (
      guild_id TEXT NOT NULL,
      user_id  TEXT NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    )`,
  ], 'write');
}

const q = (sql, args = []) => db.execute({ sql, args });

async function contar(guildId, userId, status) {
  const r = await q(
    'SELECT COUNT(*) c FROM convites WHERE guild_id=? AND convidador_id=? AND status=?',
    [guildId, userId, status],
  );
  return Number(r.rows[0].c);
}

// ---------- CLIENT ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildInvites, GatewayIntentBits.GuildVoiceStates],
});

// cache: guildId -> Map(code -> {uses, inviterId, maxUses})
const cache = new Map();

async function cacheGuild(guild) {
  try {
    const invites = await guild.invites.fetch();
    cache.set(guild.id, new Map(invites.map(i => [i.code, {
      uses: i.uses ?? 0, inviterId: i.inviter?.id ?? null, maxUses: i.maxUses ?? 0,
    }])));
  } catch (e) {
    console.error(`Sem permissão de ver convites em ${guild.name} (precisa de Gerenciar Servidor).`);
  }
}

async function log(guild, embed) {
  const ch = guild.channels.cache.get(LOG_CHANNEL_ID) || await guild.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
  if (ch) ch.send({ embeds: [embed] }).catch(() => {});
}

const logEmbed = (desc) => new EmbedBuilder().setColor(COR).setDescription(desc).setTimestamp();

// ---------- COMANDOS ----------
const commands = [
  new SlashCommandBuilder().setName('convites')
    .setDescription('Mostra seus convites ativos e progresso para o cargo de Drops')
    .addUserOption(o => o.setName('usuario').setDescription('Usuário a consultar')),
  new SlashCommandBuilder().setName('painel-drops')
    .setDescription('Envia o painel oficial de Drops')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('voz-entrar')
    .setDescription('Faz o bot entrar e ficar em um canal de voz (24/7)')
    .addChannelOption(o => o.setName('canal').setDescription('Canal de voz')
      .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('voz-sair')
    .setDescription('Tira o bot do canal de voz')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map(c => c.toJSON());

// ---------- VOZ 24/7 ----------
function conectarVoz(guild, channelId) {
  const antiga = getVoiceConnection(guild.id);
  if (antiga) { antiga._manual = true; antiga.destroy(); }

  const conn = joinVoiceChannel({
    channelId, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true, selfMute: false,
  });

  conn.on(VoiceConnectionStatus.Disconnected, async () => {
    try { // reconexão automática se foi só queda/movimento temporário
      await Promise.race([
        entersState(conn, VoiceConnectionStatus.Signalling, 5000),
        entersState(conn, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch { if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy(); }
  });

  conn.on(VoiceConnectionStatus.Destroyed, async () => {
    if (conn._manual) return; // saída pedida por comando
    const r = await q('SELECT channel_id FROM voz WHERE guild_id=?', [guild.id]).catch(() => null);
    if (r?.rows.length) setTimeout(() => conectarVoz(guild, String(r.rows[0].channel_id)), 5000);
  });
  return conn;
}

const isOwner = (i) => i.user.id === (OWNER_ID || i.guild.ownerId);

client.once(Events.ClientReady, async () => {
  try {
  await initDb();
  const guild = await client.guilds.fetch(GUILD_ID);
  await guild.commands.set(commands);
  for (const g of client.guilds.cache.values()) await cacheGuild(g);
  // volta para os canais de voz salvos (após reinício/deploy)
  const salvos = await q('SELECT guild_id, channel_id FROM voz');
  for (const row of salvos.rows) {
    const g = client.guilds.cache.get(String(row.guild_id));
    if (g) conectarVoz(g, String(row.channel_id));
  }
  console.log(`Online como ${client.user.tag}`);
  } catch (e) { console.error('❌ Erro no ClientReady (banco/comandos):', e); }
});

client.on(Events.InviteCreate, (invite) => {
  const c = cache.get(invite.guild.id) ?? new Map();
  c.set(invite.code, { uses: invite.uses ?? 0, inviterId: invite.inviter?.id ?? null, maxUses: invite.maxUses ?? 0 });
  cache.set(invite.guild.id, c);
});

client.on(Events.InviteDelete, (invite) => {
  // atraso: convites de uso máximo são deletados no mesmo instante do join
  setTimeout(() => cache.get(invite.guild.id)?.delete(invite.code), 5000);
});

// ---------- ENTRADA ----------
client.on(Events.GuildMemberAdd, async (member) => {
  if (member.user.bot) return;
  const { guild } = member;
  const old = cache.get(guild.id) ?? new Map();

  let fresh;
  try { fresh = await guild.invites.fetch(); } catch { return; }

  // Descobre o convite usado
  let used = fresh.find(i => (i.uses ?? 0) > (old.get(i.code)?.uses ?? 0));
  let inviterId = used?.inviter?.id;
  let code = used?.code;
  if (!used) { // convite deletado ao atingir maxUses
    for (const [c, d] of old) {
      if (!fresh.has(c) && d.maxUses > 0 && d.uses + 1 >= d.maxUses) { code = c; inviterId = d.inviterId; break; }
    }
  }
  cache.set(guild.id, new Map(fresh.map(i => [i.code, {
    uses: i.uses ?? 0, inviterId: i.inviter?.id ?? null, maxUses: i.maxUses ?? 0,
  }])));

  // Anti-alt: já entrou antes?
  const visto = await q('SELECT 1 FROM ja_entrou WHERE guild_id=? AND user_id=?', [guild.id, member.id]);
  await q('INSERT OR IGNORE INTO ja_entrou (guild_id,user_id) VALUES (?,?)', [guild.id, member.id]);
  if (visto.rows.length) return log(guild, logEmbed(`🔁 <@${member.id}> já havia entrado antes. Convite **não contabilizado**.`));

  // Anti-fake: conta nova
  if (Date.now() - member.user.createdTimestamp < MIN_ACCOUNT_AGE_MS)
    return log(guild, logEmbed(`🚫 <@${member.id}> tem conta com menos de 7 dias. Convite **ignorado**.`));

  if (!inviterId || inviterId === member.id) return;

  await q(
    `INSERT OR REPLACE INTO convites (guild_id,convidado_id,convidador_id,codigo,status,entrou_em)
     VALUES (?,?,?,?, 'ativo', ?)`,
    [guild.id, member.id, inviterId, code ?? null, Date.now()],
  );

  const ativos = await contar(guild.id, inviterId, 'ativo');
  await log(guild, logEmbed(`📥 <@${member.id}> entrou via <@${inviterId}> — convites ativos: **${ativos}/${META}**`));

  if (ativos >= META) {
    const inviter = await guild.members.fetch(inviterId).catch(() => null);
    if (inviter && !inviter.roles.cache.has(CARGO_DROPS_ID)) {
      await inviter.roles.add(CARGO_DROPS_ID).catch(console.error);
      await log(guild, logEmbed(`✅ <@${inviterId}> atingiu **${ativos}** convites ativos e **ganhou o cargo de Drops** <@&${CARGO_DROPS_ID}>.`));
    }
  }
});

// ---------- SAÍDA ----------
client.on(Events.GuildMemberRemove, async (member) => {
  const { guild } = member;
  const r = await q(
    `SELECT convidador_id FROM convites WHERE guild_id=? AND convidado_id=? AND status='ativo'`,
    [guild.id, member.id],
  );
  if (!r.rows.length) return;
  const inviterId = String(r.rows[0].convidador_id);

  await q(
    `UPDATE convites SET status='saiu', saiu_em=? WHERE guild_id=? AND convidado_id=?`,
    [Date.now(), guild.id, member.id],
  );

  const ativos = await contar(guild.id, inviterId, 'ativo');
  await log(guild, logEmbed(`📤 <@${member.id}> (${member.user.tag}) saiu. Convites ativos de <@${inviterId}>: **${ativos}/${META}**`));

  if (ativos < META) {
    const inviter = await guild.members.fetch(inviterId).catch(() => null);
    if (inviter?.roles.cache.has(CARGO_DROPS_ID)) {
      await inviter.roles.remove(CARGO_DROPS_ID).catch(console.error);
      await log(guild, logEmbed(`❌ <@${inviterId}> caiu para **${ativos}** convite(s) ativo(s). **Cargo de Drops removido** e acesso aos canais bloqueado.`));
    }
  }
});

// ---------- INTERAÇÕES ----------
client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;

  if (i.commandName === 'voz-entrar' || i.commandName === 'voz-sair') {
    if (!isOwner(i)) return i.reply({ content: '❌ Sem permissão.', flags: MessageFlags.Ephemeral });

    if (i.commandName === 'voz-entrar') {
      const canal = i.options.getChannel('canal');
      if (!canal.joinable) return i.reply({ content: '❌ Não tenho permissão de **Conectar** nesse canal.', flags: MessageFlags.Ephemeral });
      await q('INSERT OR REPLACE INTO voz (guild_id, channel_id) VALUES (?,?)', [i.guildId, canal.id]);
      conectarVoz(i.guild, canal.id);
      return i.reply({ content: `🔊 Entrei em <#${canal.id}> e vou ficar até você usar \`/voz-sair\`.`, flags: MessageFlags.Ephemeral });
    }

    await q('DELETE FROM voz WHERE guild_id=?', [i.guildId]);
    const conn = getVoiceConnection(i.guildId);
    if (conn) { conn._manual = true; conn.destroy(); }
    return i.reply({ content: '👋 Saí do canal de voz.', flags: MessageFlags.Ephemeral });
  }

  if (i.commandName === 'convites') {
    const user = i.options.getUser('usuario') ?? i.user;
    const ativos = await contar(i.guildId, user.id, 'ativo');
    const saiu = await contar(i.guildId, user.id, 'saiu');
    const faltam = Math.max(0, META - ativos);
    const embed = new EmbedBuilder()
      .setColor(COR)
      .setTitle('📨 Convites — Vértice Store')
      .setDescription(`Estatísticas de <@${user.id}>`)
      .addFields(
        { name: '✅ Convites ativos', value: `**${ativos}**`, inline: true },
        { name: '🚪 Convidados que saíram', value: `**${saiu}**`, inline: true },
        { name: '🎯 Faltam', value: faltam > 0 ? `**${faltam}** para liberar o cargo de Drops` : '**0** — cargo de Drops liberado! (mantenha os convidados no servidor)', inline: false },
      )
      .setThumbnail(user.displayAvatarURL())
      .setFooter({ text: 'Vértice Store' }).setTimestamp();
    return i.reply({ embeds: [embed] });
  }

  if (i.commandName === 'painel-drops') {
    const embed = new EmbedBuilder()
      .setColor(COR)
      .setTitle('💎 Acesso aos Drops — Vértice Store')
      .setDescription('Convide **2 amigos** e desbloqueie os canais de Drops!')
      .addFields(
        { name: '📋 Como funciona', value:
          '1️⃣ Crie seu convite do servidor (Convidar Pessoas).\n' +
          '2️⃣ Envie para **2 amigos** que ainda **não** estão no servidor.\n' +
          '3️⃣ Quando os 2 entrarem, o cargo de Drops é liberado **automaticamente**.\n' +
          '4️⃣ Use `/convites` para acompanhar seu progresso.' },
        { name: '⚠️ ATENÇÃO', value:
          '**Se algum convidado sair do servidor, seu cargo e o acesso aos canais de Drops são removidos automaticamente!**\n' +
          'Contas com menos de 7 dias e quem já entrou/saiu antes **não contam**.' },
      )
      .setFooter({ text: 'Vértice Store • Sistema de Recompensa por Convites' });
    await i.channel.send({ embeds: [embed] });
    return i.reply({ content: '✅ Painel enviado.', flags: MessageFlags.Ephemeral });
  }
});

// ---------- Diagnóstico ----------
for (const k of ['TOKEN','GUILD_ID','CARGO_DROPS_ID','LOG_CHANNEL_ID'])
  if (!process.env[k]) console.error(`❌ Variável de ambiente faltando: ${k}`);
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
client.on(Events.Error, (e) => console.error('client error:', e));
client.on(Events.Warn, (m) => console.warn('warn:', m));
console.log('Tentando logar no Discord...');
client.login(TOKEN)
  .then(() => console.log('✅ Login aceito, aguardando ready...'))
  .catch((e) => console.error('❌ Falha no login:', e.message));

// ---------- Keep-alive HTTP (Render Web Service) ----------
require('http').createServer((req, res) => { res.writeHead(200); res.end('Vertice Invite Bot online'); })
  .listen(process.env.PORT || 3000);
