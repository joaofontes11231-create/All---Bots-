const { ActionRowBuilder, ButtonBuilder, ButtonStyle, AuditLogEvent } = require('discord.js');
const config = require('../config');
const database = require('../database');
const embeds = require('../utils/embeds');
const { DAY, formatRemaining } = require('../utils/format');
const platform = require('./platform');
const logs = require('./logs');

// showcases.js usa este módulo; carregamos sob demanda para evitar import circular
const showcases = () => require('./showcases');

const CHECK_EVERY_MS = 60 * 1000;
const unix = (ms) => Math.floor(ms / 1000);
const expiryText = (h) => (h.expires_at >= database.FOREVER ? '♾️ Sem vencimento' : `<t:${unix(h.expires_at)}:F>`);

/** Botão para renovar: o servidor de suporte (onde fica o painel de aluguel). */
function renewRow() {
  if (!config.supportInvite) return [];
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Renovar hospedagem').setURL(config.supportInvite))];
}

const renewHint = () => (config.supportInvite ? `\n\nPara renovar, abra um pedido no painel de aluguel: ${config.supportInvite}` : '\n\nPara renovar, use o painel de aluguel.');

function notice(kind, h) {
  switch (kind) {
    case 'warn1':
      return {
        embeds: [
          embeds.warning(
            `Sua hospedagem vence <t:${unix(h.expires_at)}:R> (${expiryText(h)}).\nDepois disso o acesso é **bloqueado automaticamente** e volta **na hora** que você renovar.${renewHint()}`,
            '⏰ Falta 1 dia para o vencimento'
          ),
        ],
        components: renewRow(),
      };
    case 'expired':
      return {
        embeds: [
          embeds.error(
            `O prazo da sua hospedagem **expirou**.\nAs vitrines foram **bloqueadas** e novas compras estão desativadas. Seus dados continuam guardados.${renewHint()}`,
            '🔒 Hospedagem expirada'
          ),
        ],
        components: renewRow(),
      };
    case 'blocked':
      return {
        embeds: [embeds.error(`Sua hospedagem foi **bloqueada** pela administração.${h.block_reason ? `\n**Motivo:** ${h.block_reason}` : ''}\nFale com o suporte para regularizar.`, '⛔ Hospedagem bloqueada')],
        components: renewRow(),
      };
    case 'reactivated':
      return {
        embeds: [
          embeds.success(
            `Sua hospedagem está **ativa** de novo! 🎉\n**Vencimento:** ${expiryText(h)} (<t:${unix(h.expires_at)}:R>)\nAs vitrines já foram reativadas.`,
            '✅ Hospedagem reativada'
          ),
        ],
        components: [],
      };
  }
}

/**
 * Chame depois de QUALQUER mudança de dias/bloqueio. Se o acesso mudou (ativo ↔ inativo),
 * sincroniza as vitrines publicadas na hora e avisa o lojista.
 */
async function applyChange(client, before, after) {
  const wasActive = database.isActive(before);
  const isActive = database.isActive(after);
  if (wasActive === isActive) return;
  await showcases().refreshAllForHosting(client, after.user_id).catch((err) => console.warn(`[hospedagem] ${err.message}`));
  if (isActive) {
    await logs.notifyHosting(client, after, notice('reactivated', after));
  } else {
    await logs.notifyHosting(client, after, notice(after.blocked ? 'blocked' : 'expired', after));
  }
}

/** Monitor contínuo: aviso 1 dia antes e bloqueio automático no vencimento. */
async function checkHostings(client) {
  for (const h of database.hostingsToWatch()) {
    if (h.blocked) continue;
    const remaining = h.expires_at - Date.now();

    if (remaining <= 0) {
      if (h.warn_level === 0) continue; // expiração já tratada
      database.updateHosting(h.user_id, { warnLevel: 0 });
      await showcases().refreshAllForHosting(client, h.user_id).catch(() => {});
      await logs.notifyHosting(client, h, notice('expired', h));
      await logs.ownerLog(
        client,
        embeds.warning(`**Cliente:** <@${h.user_id}>\n**Servidor:** ${h.guild_id || '—'}\nPrazo expirado: acesso bloqueado automaticamente.`, '🔒 Hospedagem expirada')
      );
      console.log(`[hospedagem] ${h.user_id} expirou — acesso bloqueado.`);
      continue;
    }

    if (remaining <= DAY && (h.warn_level === null || h.warn_level === undefined)) {
      database.updateHosting(h.user_id, { warnLevel: 1 });
      await logs.notifyHosting(client, h, notice('warn1', h));
      await logs.ownerLog(
        client,
        embeds.info(`**Cliente:** <@${h.user_id}>\nVence em ${formatRemaining(remaining)}. Aviso de 1 dia enviado.`, '⏰ Aviso de vencimento enviado')
      );
      console.log(`[hospedagem] Aviso de 1 dia enviado para ${h.user_id}.`);
    }
  }
}

// ---------- Vínculo: 1 servidor por hospedagem ----------

function protectedGuild(client, guildId) {
  if (guildId === config.mainGuildId || guildId === config.guildId) return true;
  if (database.listRentalPanels().some((p) => p.guild_id === guildId)) return true;
  const guild = client.guilds.cache.get(guildId);
  return Boolean(guild && platform.isOwner(guild.ownerId));
}

/** Resultado de tentar vincular `guildId` à hospedagem de `userId`. */
function checkBind(client, userId, guildId) {
  const hosting = database.getHosting(userId);
  if (!hosting) return { ok: false, reason: 'no_hosting' };
  if (hosting.blocked) return { ok: false, reason: 'blocked', hosting };
  if (hosting.expires_at <= Date.now()) return { ok: false, reason: 'expired', hosting };

  const other = database.getHostingByGuild(guildId);
  if (other && other.user_id !== userId) return { ok: false, reason: 'guild_taken', hosting };

  if (hosting.guild_id && hosting.guild_id !== guildId && client.guilds.cache.has(hosting.guild_id)) {
    return { ok: false, reason: 'limit', hosting };
  }
  return { ok: true, hosting };
}

const BIND_MESSAGES = {
  no_hosting: 'Você não tem uma hospedagem ativa.',
  blocked: 'Sua hospedagem está bloqueada. Fale com o suporte.',
  expired: 'Sua hospedagem expirou. Renove para continuar.',
  guild_taken: 'Este servidor já pertence a outra hospedagem.',
  limit: 'Sua hospedagem já está vinculada a **outro servidor** (limite de 1 servidor por hospedagem). Remova o bot de lá para trocar.',
};

async function onGuildJoin(client, guild) {
  database.touchGuild(guild.id);
  if (protectedGuild(client, guild.id)) return;

  // Quem adicionou o bot? (precisa da permissão "Ver registro de auditoria", incluída no convite oficial)
  let executorId = null;
  try {
    const entries = await guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 5 });
    const entry = entries.entries.find((e) => e.target && e.target.id === client.user.id);
    executorId = entry && entry.executor ? entry.executor.id : null;
  } catch {
    /* sem permissão: o vínculo acontece no /hospedar */
  }
  if (!executorId) return;
  if (platform.isOwner(executorId)) return;

  const check = checkBind(client, executorId, guild.id);
  if (check.ok) {
    database.bindGuild(executorId, guild.id);
    await logs.dm(client, executorId, {
      embeds: [embeds.success(`Bot adicionado em **${guild.name}** e vinculado à sua hospedagem.\nAgora, **dentro do servidor**, use \`/hospedar\` para montar a loja automaticamente.`, '🤖 Bot adicionado')],
    });
    await logs.ownerLog(client, embeds.info(`**Cliente:** <@${executorId}>\n**Servidor:** ${guild.name} (\`${guild.id}\`)`, '🔗 Servidor vinculado'));
    return;
  }

  // Convite sem hospedagem válida / segundo servidor: o bot sai
  await logs.dm(client, executorId, {
    embeds: [embeds.error(`Não foi possível manter o bot em **${guild.name}**.\n${BIND_MESSAGES[check.reason]}${check.reason === 'expired' || check.reason === 'no_hosting' ? renewHint() : ''}`, '🚫 Bot removido')],
    components: renewRow(),
  });
  await logs.ownerLog(client, embeds.warning(`**Quem adicionou:** <@${executorId}>\n**Servidor:** ${guild.name} (\`${guild.id}\`)\n**Motivo:** ${BIND_MESSAGES[check.reason]}`, '🚫 Bot saiu de um servidor'));
  await guild.leave().catch(() => {});
  database.removeGuild(guild.id);
}

async function onGuildLeave(client, guild) {
  if (guild.available === false) return; // queda do Discord, não remoção
  database.removeGuild(guild.id);
  const hosting = database.getHostingByGuild(guild.id);
  if (!hosting) return;
  database.unbindGuild(hosting.user_id);
  await logs.dm(client, hosting.user_id, {
    embeds: [embeds.warning(`O bot saiu do servidor **${guild.name}**. Seus dias continuam valendo e você pode vincular **um** servidor de novo: adicione o bot e use \`/hospedar\`.`, '👋 Bot removido do servidor')],
  });
  await logs.ownerLog(client, embeds.info(`**Cliente:** <@${hosting.user_id}>\n**Servidor:** ${guild.name} (\`${guild.id}\`)`, '👋 Servidor desvinculado'));
}

/** Servidores onde ninguém vinculou uma hospedagem dentro da carência: o bot sai. */
async function sweepUnbound(client) {
  const cutoff = Date.now() - config.unboundGraceMinutes * 60 * 1000;
  for (const guildId of database.unboundGuilds(cutoff)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      database.removeGuild(guildId);
      continue;
    }
    if (protectedGuild(client, guildId)) continue;
    await logs.dm(client, guild.ownerId, {
      embeds: [embeds.warning(`Saí de **${guild.name}** porque nenhuma hospedagem ativa foi vinculada em ${config.unboundGraceMinutes} minutos.\nPara usar o bot, alugue no nosso painel, adicione o bot de novo e use \`/hospedar\`.${renewHint()}`, '👋 Bot removido')],
      components: renewRow(),
    });
    await logs.ownerLog(client, embeds.info(`**Servidor:** ${guild.name} (\`${guildId}\`)\nSem hospedagem vinculada após a carência.`, '👋 Bot saiu de servidor sem vínculo'));
    await guild.leave().catch(() => {});
    database.removeGuild(guildId);
  }
}

function startHostingWatcher(client) {
  const run = () => {
    checkHostings(client).catch((err) => console.warn(`[hospedagem] ${err.message}`));
    sweepUnbound(client).catch((err) => console.warn(`[hospedagem] ${err.message}`));
    database.purgeDrafts(Date.now() - DAY);
  };
  setTimeout(run, 15 * 1000).unref?.();
  setInterval(run, CHECK_EVERY_MS).unref?.();
  console.log('[hospedagem] Monitor de prazo iniciado (a cada 1 min).');
}

const unixSec = (ms) => Math.floor(ms / 1000);
const dayWord = (n) => `${n} dia${n === 1 ? '' : 's'}`;

/**
 * Dono ajustou dias (positivo soma, negativo remove): grava, sincroniza vitrines NA HORA,
 * avisa o lojista por DM + logs dele e registra no log do dono.
 */
async function adjustDays(client, userId, days, actor = 'dono') {
  const before = database.getHosting(userId) || { expires_at: 0, blocked: 0 };
  const after = days > 0 ? database.creditDays(userId, days) : database.removeDays(userId, -days);
  await applyChange(client, before, after);

  const abs = Math.abs(days);
  const until = after.expires_at > Date.now() ? `<t:${unixSec(after.expires_at)}:F> (<t:${unixSec(after.expires_at)}:R>)` : 'expirado';
  await logs.notifyHosting(client, after, {
    embeds: [
      (days > 0 ? embeds.success : embeds.warning)(
        `O dono da plataforma ${days > 0 ? 'adicionou' : 'removeu'} **${dayWord(abs)}** ${days > 0 ? 'à' : 'da'} sua hospedagem.\n**Novo vencimento:** ${until}`,
        days > 0 ? '➕ Dias adicionados' : '➖ Dias removidos'
      ),
    ],
  });
  await logs.ownerLog(
    client,
    embeds.info(`**Por:** ${actor}\n**Cliente:** <@${userId}> (\`${userId}\`)\n**Ação:** ${days > 0 ? '+' : '-'}${dayWord(abs)}\n**Vencimento:** ${until}`, days > 0 ? '➕ Dias adicionados' : '➖ Dias removidos')
  );
  return after;
}

/** Bloqueia/desbloqueia (efeito imediato nas vitrines + aviso por DM). */
async function setBlocked(client, userId, blocked, reason = null, actor = 'dono') {
  const before = database.getHosting(userId) || { expires_at: 0, blocked: 0 };
  const after = database.setBlocked(userId, blocked, reason);
  await applyChange(client, before, after);
  await logs.ownerLog(client, embeds.info(`**Por:** ${actor}\n**Cliente:** <@${userId}> (\`${userId}\`)${reason ? `\n**Motivo:** ${reason}` : ''}`, blocked ? '🔒 Hospedagem bloqueada' : '🔓 Hospedagem desbloqueada'));
  return after;
}

module.exports = {
  adjustDays,
  setBlocked,
  notice,
  renewRow,
  renewHint,
  expiryText,
  applyChange,
  checkHostings,
  checkBind,
  BIND_MESSAGES,
  onGuildJoin,
  onGuildLeave,
  sweepUnbound,
  startHostingWatcher,
};
