const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const config = require('../config');
const database = require('../database');
const embeds = require('../utils/embeds');
const { formatBRL, formatPlans, parsePlans, formatRemaining, truncate, isHttpsUrl } = require('../utils/format');
const platform = require('../services/platform');
const rentals = require('../services/rentals');
const hosting = require('../services/hosting');
const mercadopago = require('../services/mercadopago');
const logs = require('../services/logs');

const EPHEMERAL = MessageFlags.Ephemeral;
const unix = (ms) => Math.floor(ms / 1000);
const dayWord = (n) => `${n} dia${n === 1 ? '' : 's'}`;

// ---------- Painel principal ----------

const btn = (id, label, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`pp:adm:${id}`).setLabel(label).setEmoji(emoji).setStyle(style);

function mainView(client) {
  const s = database.globalStats();
  const plans = platform.getPlans();
  const tokenSource = database.getSetting('mp_token_enc') ? 'painel' : config.platformMpToken ? '.env' : null;
  const logChannel = platform.ownerLogChannelId();
  const rentalCategory = platform.getRentalCategory();

  const embed = embeds
    .brand()
    .setTitle('🛠️ Painel do Dono')
    .addFields(
      { name: 'Hospedagens', value: `**${s.hostings}** no total • 🟢 **${s.active}** ativas • 🔗 **${s.bound}** com servidor`, inline: false },
      { name: 'Aluguéis pagos', value: `**${s.rentals}** pedidos • ${formatBRL(s.revenue)}`, inline: true },
      { name: 'Bot em', value: `${client.guilds.cache.size} servidor(es)`, inline: true },
      { name: 'Token Mercado Pago', value: tokenSource ? `🟢 Configurado (${tokenSource})` : '🔴 Não configurado', inline: true },
      { name: 'Planos', value: plans.length ? plans.map((p) => `${dayWord(p.days)} = ${formatBRL(p.cents)}`).join('\n') : '🔴 Nenhum plano', inline: true },
      { name: 'Logs do dono', value: logChannel ? `<#${logChannel}>` : '— (usando DM) • `/admin logs`', inline: true },
      { name: 'Painéis de aluguel', value: String(database.listRentalPanels().length), inline: true },
      { name: 'Categoria dos pedidos', value: rentalCategory ? `<#${rentalCategory}>` : '— (usa a categoria do painel)', inline: true },
      { name: 'Cupons de aluguel', value: `${database.countCoupons('platform')} criado(s)`, inline: true }
    );

  return {
    content: null,
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        btn('add', 'Adicionar dias', '➕', ButtonStyle.Success),
        btn('remove', 'Remover dias', '➖', ButtonStyle.Danger),
        btn('block', 'Bloquear', '🔒', ButtonStyle.Danger),
        btn('unblock', 'Desbloquear', '🔓', ButtonStyle.Success)
      ),
      new ActionRowBuilder().addComponents(
        btn('sync', 'Sincronizar painéis', '🔄', ButtonStyle.Primary),
        btn('list', 'Hospedagens', '📋'),
        btn('plans', 'Planos', '💲'),
        btn('terms', 'Termos', '📜')
      ),
      new ActionRowBuilder().addComponents(
        btn('token', 'Token Mercado Pago', '🔑'),
        btn('image', 'Imagem do painel', '🖼️'),
        new ButtonBuilder().setCustomId('pp:cpn:platform:open').setLabel('Cupons').setEmoji('🎟️').setStyle(ButtonStyle.Primary),
        btn('cat', 'Categoria dos pedidos', '📁'),
        btn('refresh', 'Atualizar', '🔃')
      ),
    ],
  };
}

// ---------- Modais ----------

const input = (id, label, { style = TextInputStyle.Short, required = true, placeholder, value, max } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required);
  if (placeholder) t.setPlaceholder(placeholder);
  if (value) t.setValue(value);
  if (max) t.setMaxLength(max);
  return new ActionRowBuilder().addComponents(t);
};

const targetInput = () => input('target', 'ID do usuário (ou do servidor) do cliente', { placeholder: 'Ex.: 123456789012345678', max: 25 });

function modalFor(action) {
  const m = (title) => new ModalBuilder().setCustomId(`pp:adm:m:${action}`).setTitle(title);
  switch (action) {
    case 'add':
      return m('Adicionar dias').addComponents(targetInput(), input('days', 'Quantidade de dias', { placeholder: 'Ex.: 30', max: 5 }));
    case 'remove':
      return m('Remover dias').addComponents(targetInput(), input('days', 'Quantidade de dias', { placeholder: 'Ex.: 5', max: 5 }));
    case 'block':
      return m('Bloquear hospedagem').addComponents(targetInput(), input('reason', 'Motivo (opcional)', { required: false, max: 200 }));
    case 'unblock':
      return m('Desbloquear hospedagem').addComponents(targetInput());
    case 'plans':
      return m('Planos de aluguel').addComponents(
        input('plans', 'Um plano por linha: dias:valor', {
          style: TextInputStyle.Paragraph,
          value: formatPlans(platform.getPlans()) || undefined,
          placeholder: '7:19.90\n30:49.90',
          max: 600,
        })
      );
    case 'terms':
      return m('Termos de Uso do aluguel').addComponents(
        input('terms', 'Termos (vazio = padrão)', { style: TextInputStyle.Paragraph, required: false, value: truncate(platform.getTerms(), 3900), max: 3900 })
      );
    case 'image':
      return m('Imagem do painel de aluguel').addComponents(
        input('image', 'URL da imagem/banner https (vazio = remover)', { required: false, value: platform.getRentalImage() || undefined, placeholder: 'https://...', max: 500 })
      );
    case 'token':
      return m('Token do Mercado Pago (dono)').addComponents(
        input('token', 'Access Token de PRODUÇÃO (vazio = remover)', { required: false, placeholder: 'APP_USR-...', max: 300 })
      );
  }
}

// ---------- Resolução de alvo ----------

/** Aceita ID de usuário, ID de servidor ou menção. Retorna { userId, hosting } ou { error }. */
async function resolveTarget(client, raw, { create = false } = {}) {
  const id = String(raw).match(/\d{5,25}/)?.[0];
  if (!id) return { error: 'ID inválido. Informe o ID numérico do usuário (ou do servidor) do cliente.' };

  const byUser = database.getHosting(id);
  if (byUser) return { userId: id, hosting: byUser };
  const byGuild = database.getHostingByGuild(id);
  if (byGuild) return { userId: byGuild.user_id, hosting: byGuild };

  if (!create) return { error: 'Nenhuma hospedagem encontrada para esse ID.' };
  try {
    await client.users.fetch(id);
  } catch {
    return { error: 'Não encontrei nenhum usuário com esse ID.' };
  }
  return { userId: id, hosting: null };
}

const statusLine = (h) => {
  const state = database.accessState(h);
  const icon = { active: '🟢', blocked: '⛔', expired: '🔴', none: '⚪' }[state];
  const until = h.expires_at >= database.FOREVER ? '♾️' : h.expires_at > 0 ? `<t:${unix(h.expires_at)}:d> (${formatRemaining(h.expires_at - Date.now())})` : '—';
  return `${icon} <@${h.user_id}> — ${until}${h.guild_id ? ` • 🔗 \`${h.guild_id}\`` : ''}`;
};

const adminLog = (client, interaction, title, body) =>
  logs.ownerLog(client, embeds.info(`**Admin:** <@${interaction.user.id}>\n${body}`, title));

// ---------- Roteador ----------

async function onButton(interaction) {
  if (!platform.isOwner(interaction.user.id)) {
    return interaction.reply({ embeds: [embeds.error('Apenas o dono da plataforma pode usar este painel.')], flags: EPHEMERAL });
  }
  const action = interaction.customId.split(':')[2];
  const client = interaction.client;

  if (action === 'refresh') return interaction.update(mainView(client));

  if (action === 'cat') {
    const current = platform.getRentalCategory();
    return interaction.update({
      embeds: [
        embeds
          .brand()
          .setTitle('📁 Categoria dos pedidos de aluguel')
          .setDescription(
            'Escolha a **categoria** onde os canais privados de aluguel (`aluguel-usuario`) vão nascer quando alguém escolher um plano.\n' +
              `**Atual:** ${current ? `<#${current}>` : 'nenhuma — usa a categoria do canal do painel'}\n\n` +
              'O bot precisa de **Gerenciar canais** nessa categoria.'
          ),
      ],
      components: [
        new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('pp:adm:catsel').setPlaceholder('📁 Escolha a categoria').setChannelTypes(ChannelType.GuildCategory)),
        new ActionRowBuilder().addComponents(
          btn('catclear', 'Usar a categoria do painel', '↩️', ButtonStyle.Danger),
          btn('refresh', 'Voltar', '⬅️')
        ),
      ],
    });
  }

  if (action === 'catclear') {
    platform.setRentalCategory(null);
    await adminLog(client, interaction, '📁 Categoria dos pedidos removida', 'Os pedidos voltam a abrir na categoria do painel.');
    return interaction.update(mainView(client));
  }

  if (['add', 'remove', 'block', 'unblock', 'plans', 'terms', 'token', 'image'].includes(action)) {
    return interaction.showModal(modalFor(action));
  }

  if (action === 'list') {
    const all = database.listHostings();
    if (!all.length) return interaction.reply({ embeds: [embeds.info('Nenhuma hospedagem ainda.')], flags: EPHEMERAL });
    const lines = all.slice(0, 30).map(statusLine);
    return interaction.reply({
      embeds: [embeds.brand().setTitle(`📋 Hospedagens (${all.length})`).setDescription(truncate(lines.join('\n'), 4000))],
      flags: EPHEMERAL,
    });
  }

  if (action === 'sync') {
    await interaction.deferReply({ flags: EPHEMERAL });
    const panels = await rentals.refreshPanels(client);
    const showcases = require('../services/showcases');
    let refreshed = 0;
    for (const h of database.listHostings().filter((x) => x.guild_id)) {
      refreshed += await showcases.refreshAllForHosting(client, h.user_id).catch(() => 0);
    }
    await hosting.checkHostings(client).catch(() => {});
    await adminLog(client, interaction, '🔄 Painéis sincronizados', `Painéis de aluguel: **${panels}**\nVitrines atualizadas: **${refreshed}**`);
    return interaction.editReply({ embeds: [embeds.success(`Painéis de aluguel atualizados: **${panels}**\nVitrines de lojistas atualizadas: **${refreshed}**\nPrazos reconferidos.`, '🔄 Sincronizado')] });
  }
}

/** Menu de categoria dos pedidos de aluguel. */
async function onChannelSelect(interaction) {
  if (!platform.isOwner(interaction.user.id)) {
    return interaction.reply({ embeds: [embeds.error('Apenas o dono da plataforma pode usar este painel.')], flags: EPHEMERAL });
  }
  if (interaction.customId !== 'pp:adm:catsel') return;
  const category = interaction.channels.first();
  if (!category || category.type !== ChannelType.GuildCategory) {
    return interaction.reply({ embeds: [embeds.error('Escolha uma **categoria** (não um canal).')], flags: EPHEMERAL });
  }
  const perms = category.permissionsFor(interaction.guild.members.me);
  if (!perms || !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels])) {
    return interaction.reply({ embeds: [embeds.error(`Não tenho **Ver canal** e **Gerenciar canais** em **${category.name}**. Dê essas permissões ao bot nessa categoria e escolha de novo.`)], flags: EPHEMERAL });
  }
  platform.setRentalCategory(category.id);
  await adminLog(interaction.client, interaction, '📁 Categoria dos pedidos alterada', `Novos pedidos de aluguel abrem em <#${category.id}>.`);
  return interaction.update({ ...mainView(interaction.client), content: `📁 Pronto! Os próximos pedidos de aluguel vão abrir em **${category.name}**.` });
}

async function onModal(interaction) {
  if (!platform.isOwner(interaction.user.id)) {
    return interaction.reply({ embeds: [embeds.error('Apenas o dono da plataforma pode usar este painel.')], flags: EPHEMERAL });
  }
  const action = interaction.customId.split(':')[3];
  const client = interaction.client;
  const reply = (embed) => interaction.reply({ embeds: [embed], flags: EPHEMERAL });

  if (action === 'plans') {
    const plans = parsePlans(interaction.fields.getTextInputValue('plans'));
    if (!plans.length) return reply(embeds.error('Nenhum plano válido. Use uma linha por plano no formato `dias:valor` (ex.: `30:49.90`; mínimo R$ 1,00).'));
    platform.setPlans(plans);
    const updated = await rentals.refreshPanels(client);
    await adminLog(client, interaction, '💲 Planos alterados', plans.map((p) => `${dayWord(p.days)} = ${formatBRL(p.cents)}`).join('\n'));
    return reply(embeds.success(`${plans.map((p) => `• ${dayWord(p.days)} = **${formatBRL(p.cents)}**`).join('\n')}\n\nPainéis atualizados: ${updated}.`, '💲 Planos salvos'));
  }

  if (action === 'image') {
    const url = interaction.fields.getTextInputValue('image').trim();
    if (url && !isHttpsUrl(url)) return reply(embeds.error('A imagem precisa ser uma URL `https://`.'));
    platform.setRentalImage(url || null);
    const updated = await rentals.refreshPanels(client);
    await adminLog(client, interaction, '🖼️ Imagem do painel alterada', url || 'Removida');
    return reply(embeds.success(url ? `Imagem definida. Painéis atualizados: ${updated}.` : `Imagem removida. Painéis atualizados: ${updated}.`, '🖼️ Imagem'));
  }

  if (action === 'terms') {
    const text = interaction.fields.getTextInputValue('terms').trim();
    platform.setTerms(text || null);
    await adminLog(client, interaction, '📜 Termos do aluguel alterados', text ? 'Termos personalizados.' : 'Voltaram ao padrão.');
    return reply(embeds.success(text ? 'Termos personalizados salvos. Valem para os próximos pedidos.' : 'Termos voltaram ao **padrão**.', '📜 Termos'));
  }

  if (action === 'token') {
    const token = interaction.fields.getTextInputValue('token').trim();
    if (!token) {
      platform.setPlatformToken(null);
      await adminLog(client, interaction, '🔑 Token removido', 'Token do painel removido' + (config.platformMpToken ? ' (volta a valer o do .env).' : '.'));
      return reply(embeds.warning(config.platformMpToken ? 'Token do painel removido; volta a valer o do `.env`.' : 'Token removido. **Os aluguéis ficam sem Pix** até configurar outro.', '🔑 Token'));
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    try {
      const account = await mercadopago.validateToken(token);
      platform.setPlatformToken(token);
      await adminLog(client, interaction, '🔑 Token do Mercado Pago atualizado', `Conta: **${account.nickname}**`);
      return interaction.editReply({
        embeds: [embeds.success(`Conectado à conta **${account.nickname}**. Os aluguéis agora caem direto nela e a liberação é automática.\nO token fica guardado **criptografado**.`, '🔑 Mercado Pago conectado')],
      });
    } catch {
      return interaction.editReply({ embeds: [embeds.error('Token inválido. Use o **Access Token de produção** (começa com `APP_USR-`) em Credenciais no painel do Mercado Pago.')] });
    }
  }

  // ----- ações sobre uma hospedagem -----
  const resolved = await resolveTarget(client, interaction.fields.getTextInputValue('target'), { create: action === 'add' });
  if (resolved.error) return reply(embeds.error(resolved.error));
  const userId = resolved.userId;

  if (action === 'add' || action === 'remove') {
    const days = parseInt(interaction.fields.getTextInputValue('days'), 10);
    if (!Number.isInteger(days) || days < 1 || days > 3650) return reply(embeds.error('Informe uma quantidade de dias entre 1 e 3650.'));
    const after = await hosting.adjustDays(client, userId, action === 'add' ? days : -days, `<@${interaction.user.id}>`);
    return reply(embeds.success(`${action === 'add' ? '+' : '-'}${dayWord(days)} para <@${userId}>. O lojista foi avisado por DM.\n${statusLine(after)}`, action === 'add' ? '➕ Dias adicionados' : '➖ Dias removidos'));
  }

  if (action === 'block') {
    const reason = interaction.fields.getTextInputValue('reason').trim() || null;
    const after = await hosting.setBlocked(client, userId, true, reason, `<@${interaction.user.id}>`);
    return reply(embeds.success(`<@${userId}> **bloqueado**. Vitrines e compras desativadas na hora.\n${statusLine(after)}`, '🔒 Bloqueado'));
  }

  if (action === 'unblock') {
    if (!resolved.hosting) return reply(embeds.error('Nenhuma hospedagem encontrada para esse ID.'));
    const after = await hosting.setBlocked(client, userId, false, null, `<@${interaction.user.id}>`);
    return reply(embeds.success(`<@${userId}> **desbloqueado**.\n${statusLine(after)}`, '🔓 Desbloqueado'));
  }
}

module.exports = { mainView, onButton, onChannelSelect, onModal };
