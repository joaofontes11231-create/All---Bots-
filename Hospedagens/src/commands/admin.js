const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } = require('discord.js');
const platform = require('../services/platform');
const rentals = require('../services/rentals');
const database = require('../database');
const embeds = require('../utils/embeds');
const adminPanel = require('../handlers/admin');

const EPHEMERAL = MessageFlags.Ephemeral;

/** Comandos exclusivos do DONO da plataforma. */
module.exports = {
  ownerOnly: true, // só aparece/funciona no SEU servidor
  data: new SlashCommandBuilder()
    .setName('admin')
    .setDescription('[Dono] Gestão da plataforma de aluguel')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((s) => s.setName('painel').setDescription('Abre o painel administrativo (dias, bloqueios, planos, token...)'))
    .addSubcommand((s) =>
      s
        .setName('publicar')
        .setDescription('Publica o painel FIXO de aluguel em um canal')
        .addChannelOption((o) =>
          o.setName('canal').setDescription('Canal do painel (padrão: o atual)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
    )
    .addSubcommand((s) =>
      s
        .setName('logs')
        .setDescription('Define o canal de logs do dono (aluguéis, vencimentos, ações administrativas)')
        .addChannelOption((o) => o.setName('canal').setDescription('Canal de logs').addChannelTypes(ChannelType.GuildText).setRequired(true))
    ),

  async execute(interaction) {
    if (!platform.isOwner(interaction.user.id)) {
      return interaction.reply({ embeds: [embeds.error('Apenas o dono da plataforma pode usar este comando.')], flags: EPHEMERAL });
    }
    const sub = interaction.options.getSubcommand();

    if (sub === 'painel') return interaction.reply({ ...adminPanel.mainView(interaction.client), flags: EPHEMERAL });

    if (sub === 'logs') {
      const channel = interaction.options.getChannel('canal');
      const perms = channel.permissionsFor(interaction.guild.members.me);
      if (!perms || !perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return interaction.reply({ embeds: [embeds.error(`Preciso das permissões **Ver canal**, **Enviar mensagens** e **Inserir links** em ${channel}.`)], flags: EPHEMERAL });
      }
      database.setSetting('owner_log_channel', channel.id);
      await channel.send({ embeds: [embeds.success('Este canal recebe os **logs do dono**: aluguéis, pagamentos, vencimentos e ações administrativas.', '📋 Logs do dono ativados')] }).catch(() => {});
      return interaction.reply({ embeds: [embeds.success(`Logs do dono serão enviados em ${channel}.`)], flags: EPHEMERAL });
    }

    if (sub === 'publicar') {
      const channel = interaction.options.getChannel('canal') || interaction.channel;
      const perms = channel.permissionsFor(interaction.guild.members.me);
      if (!perms || !perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return interaction.reply({ embeds: [embeds.error(`Preciso das permissões **Ver canal**, **Enviar mensagens** e **Inserir links** em ${channel}.`)], flags: EPHEMERAL });
      }
      if (!platform.getPlans().length) {
        return interaction.reply({ embeds: [embeds.warning('Defina os planos antes: `/admin painel` → **Planos** (ex.: `7:19.90` e `30:49.90`).', 'Sem planos')], flags: EPHEMERAL });
      }
      await interaction.deferReply({ flags: EPHEMERAL });
      await rentals.publishPanel(channel);
      const warnings = [];
      if (!platform.platformToken()) warnings.push('⚠️ **Token do Mercado Pago ainda não configurado** — sem ele o Pix não é gerado (`/admin painel` → Token Mercado Pago).');
      if (!platform.ownerLogChannelId()) warnings.push('ℹ️ Sem canal de logs: os avisos vão por DM. Use `/admin logs`.');
      return interaction.editReply({
        embeds: [embeds.success([`Painel de aluguel publicado em ${channel}. Ele é **fixo** e se atualiza com \`/admin painel\` → Sincronizar.`, ...warnings].join('\n\n'))],
      });
    }
  },
};
