const { MessageFlags } = require('discord.js');
const config = require('../config');
const embeds = require('../utils/embeds');
const rental = require('./rental');
const adminPanel = require('./admin');
const owner = require('./owner');
const shop = require('./shop');
const coupons = require('./coupons');

const EPHEMERAL = MessageFlags.Ephemeral;

async function safeReply(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) await interaction.followUp({ ...payload, flags: EPHEMERAL });
    else await interaction.reply({ ...payload, flags: EPHEMERAL });
  } catch {
    /* interação expirada */
  }
}

/**
 * Roteia pelo prefixo do customId:
 *  pp:rent:*  aluguel (canal do cliente)     pp:adm:*  painel do DONO
 *  pp:own:*   painel do lojista              pp:buy:* / pp:cart:*  compra
 *  pp:cpn:*   cupons (dono e lojista)
 */
async function route(interaction) {
  const id = interaction.customId || '';
  if (!id.startsWith('pp:')) return;
  const area = id.split(':')[1];

  if (area === 'cpn') return coupons.route(interaction); // painel de cupons (dono e lojista)

  if (interaction.isStringSelectMenu()) {
    if (area === 'rent') return rental.onPlanSelect(interaction);
    if (area === 'own') return owner.onSelect(interaction);
  }
  if (interaction.isChannelSelectMenu() && area === 'own') return owner.onChannelSelect(interaction);
  if (interaction.isChannelSelectMenu() && area === 'adm') return adminPanel.onChannelSelect(interaction);

  if (interaction.isButton()) {
    if (area === 'rent') return rental.onButton(interaction);
    if (area === 'adm') return adminPanel.onButton(interaction);
    if (area === 'own') return owner.onButton(interaction);
    if (area === 'buy') return shop.onBuy(interaction);
    if (area === 'cart') return shop.onCartButton(interaction);
  }

  if (interaction.isModalSubmit()) {
    if (area === 'rent') return rental.onModal(interaction);
    if (area === 'cart') return shop.onCartModal(interaction);
    if (area === 'adm') return adminPanel.onModal(interaction);
    if (area === 'own') return owner.onModal(interaction);
  }
}

function createHandler(commands) {
  return async function handleInteraction(interaction) {
    try {
      // Tudo acontece dentro de servidores
      if (!interaction.inGuild()) {
        if (interaction.isRepliable()) {
          return interaction.reply({ embeds: [embeds.warning('Use o bot dentro de um servidor.')], flags: EPHEMERAL });
        }
        return;
      }

      if (interaction.isChatInputCommand()) {
        const command = commands.get(interaction.commandName);
        if (!command) return;

        // Comandos do DONO só funcionam no servidor principal e para os donos (mesmo se vazarem para outro servidor)
        if (command.ownerOnly) {
          const mainGuild = config.mainGuildId || config.guildId;
          const wrongGuild = mainGuild && interaction.guildId !== mainGuild;
          if (wrongGuild || !config.ownerIds.includes(interaction.user.id)) {
            return interaction.reply({ embeds: [embeds.error('Comando indisponível.')], flags: EPHEMERAL });
          }
        }
        return await command.execute(interaction);
      }

      return await route(interaction);
    } catch (err) {
      console.error(`[interação] Erro em ${interaction.commandName || interaction.customId}:`, err);
      if (interaction.isRepliable()) {
        await safeReply(interaction, { embeds: [embeds.error('Ocorreu um erro inesperado. Tente novamente.')] });
      }
    }
  };
}

module.exports = { createHandler };
