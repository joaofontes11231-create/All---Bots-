const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const owner = require('../handlers/owner');

module.exports = {
  data: new SlashCommandBuilder().setName('paineldono').setDescription('Painel do lojista: dias, vitrines, publicação e estrutura'),

  async execute(interaction) {
    const hosting = database.getHostingByGuild(interaction.guildId);
    if (!hosting) {
      return interaction.reply({ embeds: [embeds.warning('Este servidor ainda não tem hospedagem vinculada. Quem alugou deve usar `/hospedar` aqui.')], flags: MessageFlags.Ephemeral });
    }
    if (hosting.user_id !== interaction.user.id) {
      return interaction.reply({ embeds: [embeds.error('Apenas o lojista que hospedou o bot neste servidor pode usar este painel.')], flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({ ...(await owner.mainView(interaction.guild, hosting.user_id)), flags: MessageFlags.Ephemeral });
  },
};
