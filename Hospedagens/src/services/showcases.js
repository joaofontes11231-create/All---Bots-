const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const { formatBRL, truncate } = require('../utils/format');

/** Texto de estoque para a vitrine pública. */
function stockText(avail) {
  if (avail.infinite) return '♾️ Ilimitado';
  if (avail.soldOut) return '❌ Esgotado';
  return `📦 ${avail.left} disponíve${avail.left === 1 ? 'l' : 'is'}`;
}

/** Vitrine do lojista pronta para publicar/atualizar (embed + botão de compra). */
function buildMessage(showcase) {
  const h = database.getHosting(showcase.hosting_user_id);
  const online = database.isActive(h) && Boolean(h.guild_id && h.cart_category);
  const avail = database.availability(showcase);

  const embed = embeds
    .brand()
    .setTitle(truncate(showcase.shop_name, 250))
    .setDescription(truncate(showcase.description || ' ', 4000))
    .addFields(
      { name: '📦 Produto', value: truncate(showcase.product_name, 1000), inline: true },
      { name: '💰 Valor', value: formatBRL(showcase.price_cents), inline: true },
      { name: '📊 Estoque', value: online ? stockText(avail) : '🔒 Loja indisponível', inline: true }
    );
  if (showcase.image_url) embed.setImage(showcase.image_url);

  const button = new ButtonBuilder().setCustomId(`pp:buy:${showcase.id}`);
  if (!online) {
    button.setLabel('Indisponível').setEmoji('🔒').setStyle(ButtonStyle.Secondary).setDisabled(true);
  } else if (avail.soldOut) {
    button.setLabel('Esgotado').setEmoji('❌').setStyle(ButtonStyle.Secondary).setDisabled(true);
  } else {
    button.setLabel(truncate(showcase.button_label || 'Comprar', 80)).setEmoji(showcase.button_emoji || '🛒').setStyle(ButtonStyle.Success);
  }
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(button)] };
}

/** Atualiza TODAS as mensagens publicadas da vitrine. Retorna quantas foram editadas. */
async function refreshShowcase(client, showcaseId) {
  const showcase = database.getShowcase(showcaseId);
  if (!showcase) return 0;
  let updated = 0;
  for (const pub of database.listPublished(showcaseId)) {
    try {
      const channel = await client.channels.fetch(pub.channel_id);
      const message = await channel.messages.fetch(pub.message_id);
      await message.edit(buildMessage(showcase));
      updated++;
    } catch (err) {
      // 10003/10008 = canal ou mensagem apagados; 50001/50013 = sem acesso
      if ([10003, 10008, 50001, 50013].includes(err.code)) database.deletePublished(pub.message_id);
      else console.warn(`[vitrine] Falha ao atualizar ${pub.message_id}: ${err.message}`);
    }
  }
  return updated;
}

async function refreshAllForHosting(client, userId) {
  let total = 0;
  for (const s of database.listShowcases(userId, { onlyComplete: true })) total += await refreshShowcase(client, s.id);
  return total;
}

/** Publica a vitrine em um canal. Retorna a mensagem. */
async function publish(showcase, channel) {
  const message = await channel.send(buildMessage(showcase));
  database.savePublished({ messageId: message.id, channelId: channel.id, guildId: channel.guildId, showcaseId: showcase.id });
  return message;
}

/** Apaga as mensagens publicadas (usado ao deletar a vitrine). */
async function unpublishAll(client, showcaseId) {
  for (const pub of database.listPublished(showcaseId)) {
    try {
      const channel = await client.channels.fetch(pub.channel_id);
      const message = await channel.messages.fetch(pub.message_id);
      await message.delete();
    } catch {
      /* já apagada */
    }
  }
}

module.exports = { buildMessage, refreshShowcase, refreshAllForHosting, publish, unpublishAll, stockText };
