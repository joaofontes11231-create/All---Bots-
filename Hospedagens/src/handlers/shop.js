const { ActionRowBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const carts = require('../services/carts');
const couponText = require('../services/coupons');
const { formatBRL } = require('../utils/format');

const EPHEMERAL = MessageFlags.Ephemeral;

const OPEN_ERRORS = {
  no_payment: 'Esta loja ainda não configurou o pagamento. Avise o lojista.',
  no_structure: 'Esta loja ainda não finalizou a configuração dos carrinhos. Avise o lojista.',
  sold_out: 'Este produto está **esgotado** no momento.',
  gone: 'Vitrine indisponível.',
};

/** Botão da vitrine: valida hospedagem e estoque e abre o carrinho privado com o Pix já visível. */
async function onBuy(interaction) {
  await interaction.deferReply({ flags: EPHEMERAL });
  const showcase = database.getShowcase(Number(interaction.customId.split(':')[2]));
  const hosting = showcase ? database.getHosting(showcase.hosting_user_id) : null;

  if (!showcase || showcase.step !== 2 || !hosting || hosting.guild_id !== interaction.guildId) {
    return interaction.editReply({ embeds: [embeds.error('Vitrine indisponível.')] });
  }
  if (!database.isActive(hosting)) {
    return interaction.editReply({ embeds: [embeds.error('Esta loja está **temporariamente indisponível**.', '🔒 Indisponível')] });
  }

  const args = { guild: interaction.guild, hosting, showcase, user: interaction.user };
  try {
    let result = await carts.openCart(args);

    // Já tinha carrinho: se o canal sumiu, limpa e tenta de novo; senão leva o comprador até ele
    if (!result.ok && result.reason === 'has_cart') {
      const alive = result.cart.channel_id ? await interaction.guild.channels.fetch(result.cart.channel_id).catch(() => null) : null;
      if (alive) {
        return interaction.editReply({ embeds: [embeds.info(`Você já tem um carrinho aberto: ${alive}.\nFinalize ou feche-o antes de abrir outro.`, '🛒 Carrinho em andamento')] });
      }
      await carts.cancelCart(interaction.client, result.cart, 'cancelled', { deleteNow: true, reason: 'Canal apagado manualmente' });
      result = await carts.openCart(args);
    }

    if (!result.ok) return interaction.editReply({ embeds: [embeds.error(OPEN_ERRORS[result.reason] || 'Não foi possível abrir o carrinho.')] });
    return interaction.editReply({ embeds: [embeds.success(`Seu carrinho foi criado: ${result.channel}\nO Pix já está lá.`, '🛒 Carrinho criado')] });
  } catch (err) {
    console.error(`[carrinho] Falha ao abrir carrinho (servidor ${interaction.guildId}): ${err.message}`);
    return interaction.editReply({ embeds: [embeds.error('Não foi possível abrir o seu carrinho agora. Tente novamente em instantes ou avise o lojista.')] });
  }
}

/** Botões do carrinho: copiar Pix, já paguei, confirmar (lojista) e fechar. */
async function onCartButton(interaction) {
  const [, , action, idStr] = interaction.customId.split(':');
  const cart = database.getCart(Number(idStr));
  const client = interaction.client;

  if (!cart || cart.guild_id !== interaction.guildId) {
    return interaction.reply({ embeds: [embeds.error('Carrinho não encontrado.')], flags: EPHEMERAL });
  }
  const isBuyer = cart.buyer_id === interaction.user.id;
  const isMerchant = cart.hosting_user_id === interaction.user.id;
  if (!isBuyer && !isMerchant) {
    return interaction.reply({ embeds: [embeds.error('Este carrinho pertence a outra pessoa.')], flags: EPHEMERAL });
  }

  if (action === 'coupon') {
    if (!isBuyer) return interaction.reply({ embeds: [embeds.info('Só o comprador pode aplicar cupom neste carrinho.')], flags: EPHEMERAL });
    if (cart.status !== 'awaiting_payment') return interaction.reply({ embeds: [embeds.info(couponText.explain('closed'))], flags: EPHEMERAL });
    if (cart.coupon_code) return interaction.reply({ embeds: [embeds.info(couponText.explain('has_coupon'))], flags: EPHEMERAL });
    return interaction.showModal(
      new ModalBuilder()
        .setCustomId(`pp:cart:m:coupon:${cart.id}`)
        .setTitle('Cupom de desconto')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('code').setLabel('Código do cupom').setStyle(TextInputStyle.Short).setRequired(true).setMinLength(3).setMaxLength(30).setPlaceholder('Ex.: PROMO10')
          )
        )
    );
  }

  if (action === 'copy') {
    if (cart.status !== 'awaiting_payment') return interaction.reply({ embeds: [embeds.info('Este carrinho não está aguardando pagamento.')], flags: EPHEMERAL });
    return interaction.reply({ content: cart.pix_code, flags: EPHEMERAL });
  }

  if (action === 'close') {
    await interaction.deferUpdate().catch(() => {});
    if (cart.status === 'awaiting_payment') {
      // Última conferência: o comprador pode ter pago no mesmo instante
      if (cart.mode === 'mp') {
        const status = await carts.syncCart(client, cart).catch(() => null);
        if (status === 'paid') return;
      }
      await carts.cancelCart(client, cart, 'cancelled', { deleteNow: true, reason: `Carrinho fechado por <@${interaction.user.id}>` });
      return;
    }
    database.updateCart(cart.id, { closed: 1 });
    await carts.track(client, cart.id, `🗑️ Carrinho fechado por <@${interaction.user.id}>`);
    return interaction.channel.delete('Carrinho fechado').catch(() => {});
  }

  if (action === 'check') {
    if (cart.status === 'paid') return interaction.reply({ embeds: [embeds.success('Pagamento já confirmado e produto entregue! 🎉')], flags: EPHEMERAL });
    if (cart.status !== 'awaiting_payment') return interaction.reply({ embeds: [embeds.warning('Este carrinho foi cancelado ou expirou.')], flags: EPHEMERAL });

    if (cart.mode === 'mp') {
      await interaction.deferReply({ flags: EPHEMERAL });
      try {
        const status = await carts.syncCart(client, cart);
        if (status === 'paid') return interaction.editReply({ embeds: [embeds.success('Pagamento confirmado! O produto foi entregue no carrinho. 🎉')] });
        return interaction.editReply({ embeds: [embeds.info('Ainda não identificamos o pagamento. Assim que cair, a entrega é automática.', '⏳ Aguardando')] });
      } catch (err) {
        console.warn(`[carrinho] Verificação manual falhou (#${cart.id}): ${err.message}`);
        return interaction.editReply({ embeds: [embeds.error('Não consegui consultar o pagamento agora. Tente de novo.')] });
      }
    }

    // Chave Pix do lojista: não há API → avisa o lojista e segura o carrinho por 24h
    if (!isBuyer) return interaction.reply({ embeds: [embeds.info('Use o botão **Confirmar pagamento (lojista)** quando o Pix cair na sua conta.')], flags: EPHEMERAL });
    const recent = database.cartEvents(cart.id, 20).some((e) => e.text.startsWith('🔔') && Date.now() - e.at < 2 * 60 * 1000);
    database.updateCart(cart.id, { expiresAt: Date.now() + 24 * 3600 * 1000 });
    const fresh = database.getCart(cart.id);
    await carts.refreshCartMessage(client, fresh);
    if (!recent) {
      await carts.track(client, cart.id, '🔔 Comprador informou o pagamento — aguardando confirmação do lojista');
      await interaction.channel.send({ content: `<@${cart.hosting_user_id}> o comprador informou que pagou. Confira o Pix e clique em **Confirmar pagamento (lojista)**.` }).catch(() => {});
    }
    return interaction.reply({ embeds: [embeds.info('Avisei o lojista. Assim que ele confirmar, o produto aparece aqui.', '⏳ Aguardando o lojista')], flags: EPHEMERAL });
  }

  if (action === 'confirm') {
    if (!isMerchant) return interaction.reply({ embeds: [embeds.error('Só o lojista pode confirmar o pagamento.')], flags: EPHEMERAL });
    if (cart.mode !== 'static') return interaction.reply({ embeds: [embeds.info('Este carrinho é confirmado automaticamente.')], flags: EPHEMERAL });
    if (cart.status !== 'awaiting_payment') return interaction.reply({ embeds: [embeds.info('Este carrinho já foi processado.')], flags: EPHEMERAL });
    await interaction.deferReply({ flags: EPHEMERAL });
    await carts.track(client, cart.id, `🧑‍💼 Pagamento confirmado manualmente por <@${interaction.user.id}>`);
    await carts.completeCart(client, cart);
    return interaction.editReply({ embeds: [embeds.success('Pagamento confirmado e produto entregue.')] });
  }
}

/** Modal do cupom no carrinho: refaz o Pix com o valor com desconto. */
async function onCartModal(interaction) {
  const parts = interaction.customId.split(':'); // pp:cart:m:coupon:<id>
  if (parts[3] !== 'coupon') return;
  const cart = database.getCart(Number(parts[4]));
  if (!cart || cart.guild_id !== interaction.guildId || cart.buyer_id !== interaction.user.id) {
    return interaction.reply({ embeds: [embeds.error('Carrinho não encontrado.')], flags: EPHEMERAL });
  }
  await interaction.deferReply({ flags: EPHEMERAL });
  try {
    const result = await carts.applyCoupon(interaction.client, cart.id, interaction.user.id, interaction.fields.getTextInputValue('code'));
    if (!result.ok) return interaction.editReply({ embeds: [embeds.error(couponText.explain(result.reason), '🎟️ Cupom não aplicado')] });
    return interaction.editReply({
      embeds: [embeds.success(`Cupom \`${result.coupon.code}\` aplicado! Desconto de **${formatBRL(result.discountCents)}** — novo valor: **${formatBRL(result.cart.price_cents)}**.\n⚠️ Foi gerado um **novo Pix** no carrinho: pague por ele (o anterior foi cancelado).`, '🎟️ Cupom aplicado')],
    });
  } catch (err) {
    console.error(`[carrinho] Falha ao aplicar cupom (#${cart.id}): ${err.message}`);
    return interaction.editReply({ embeds: [embeds.error('Não consegui aplicar o cupom agora. O seu Pix anterior continua valendo. Tente de novo em instantes.')] });
  }
}

module.exports = { onBuy, onCartButton, onCartModal };
