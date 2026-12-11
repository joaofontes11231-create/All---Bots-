const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const hosting = require('../services/hosting');
const structure = require('../services/structure');
const platform = require('../services/platform');

const EPHEMERAL = MessageFlags.Ephemeral;

module.exports = {
  data: new SlashCommandBuilder()
    .setName('hospedar')
    .setDescription('Monta sozinho a estrutura da sua loja neste servidor (categoria, logs privados e carrinhos)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  async execute(interaction) {
    const guild = interaction.guild;
    const client = interaction.client;
    const check = hosting.checkBind(client, interaction.user.id, guild.id);

    if (!check.ok) {
      const text = hosting.BIND_MESSAGES[check.reason] + (['no_hosting', 'expired'].includes(check.reason) ? hosting.renewHint() : '');
      return interaction.reply({ embeds: [embeds.error(text, '🚫 Não foi possível hospedar')], components: hosting.renewRow(), flags: EPHEMERAL });
    }
    if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ embeds: [embeds.error(`Eu preciso da permissão **Gerenciar canais**.\nUse o convite oficial (não precisa remover o bot):\n${platform.inviteUrl()}`)], flags: EPHEMERAL });
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    const wasBound = check.hosting.guild_id === guild.id;
    database.bindGuild(interaction.user.id, guild.id);
    database.touchGuild(guild.id);

    try {
      const { created, hosting: h } = await structure.ensureStructure(guild, interaction.user.id, { reason: `/hospedar por ${interaction.user.tag}` });
      return interaction.editReply({
        embeds: [
          embeds.success(
            (created.length ? `Criado: ${created.map((c) => `**${c}**`).join(', ')}.\n` : 'Tudo já estava montado. ✅\n') +
              `\n🏪 Vitrines: <#${h.shop_channel}>\n📋 Logs privados: <#${h.log_channel}>\n🛒 Carrinhos: categoria dedicada\n\n` +
              '**Agora use `/paineldono`** para criar vitrines, conectar o Mercado Pago e publicar.',
            wasBound ? '🔧 Estrutura verificada' : '🚀 Hospedagem ativada'
          ),
        ],
      });
    } catch (err) {
      console.error(`[hospedar] Falha em ${guild.id}:`, err);
      return interaction.editReply({ embeds: [embeds.error('Não consegui criar os canais. Confira se tenho **Gerenciar canais** e **Gerenciar cargos** e rode `/hospedar` de novo.')] });
    }
  },
};
