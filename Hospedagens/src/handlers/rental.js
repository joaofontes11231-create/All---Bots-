const { ActionRowBuilder, ChannelType, MessageFlags, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle } = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const platform = require('../services/platform');
const rentals = require('../services/rentals');
const logs = require('../services/logs');
const couponText = require('../services/coupons');
const { normalizeCouponCode, formatBRL } = require('../utils/format');

const EPHEMERAL = MessageFlags.Ephemeral;

/** Menu do painel fixo: escolheu um plano → abre o canal privado de aluguel. */
async function onPlanSelect(interaction) {
  await interaction.deferReply({ flags: EPHEMERAL });
  // Reinicia o menu do painel (senão o plano escolhido fica marcado e não dá para escolher o mesmo de novo)
  interaction.message.edit(rentals.buildPanel()).catch(() => {});

  const days = Number(interaction.values[0]);
  const plan = platform.getPlans().find((p) => p.days === days);
  if (!plan) return interaction.editReply({ embeds: [embeds.error('Este plano não está mais disponível. Escolha outro no painel.')] });

  if (!platform.platformToken()) {
    await logs.ownerLog(interaction.client, embeds.error('Alguém tentou alugar, mas **não há token do Mercado Pago configurado**. Use `/admin painel` → Token Mercado Pago.', '⚠️ Aluguel sem token'));
    return interaction.editReply({ embeds: [embeds.error('Os pagamentos estão temporariamente indisponíveis. Avise a administração.')] });
  }

  const guild = interaction.guild;
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    return interaction.editReply({ embeds: [embeds.error('Eu preciso da permissão **Gerenciar canais** neste servidor para abrir o seu pedido. Avise a administração.')] });
  }

  // Um pedido por vez: se já existe canal aberto, leva o cliente até ele
  const existing = database.openRentalForUser(interaction.user.id);
  if (existing) {
    const alive = existing.channel_id ? await guild.channels.fetch(existing.channel_id).catch(() => null) : null;
    if (alive) {
      return interaction.editReply({ embeds: [embeds.info(`Você já tem um pedido aberto: ${alive}.\nFinalize ou cancele lá antes de abrir outro.`, '🧾 Pedido em andamento')] });
    }
    database.endRental(existing.id, 'cancelled', Date.now());
    database.updateRental(existing.id, { closed: 1 }); // o canal foi apagado à mão
  }

  // Categoria dos pedidos configurada pelo dono (/admin painel → Categoria dos pedidos); senão, a do painel
  const panelParent = interaction.channel.parentId;
  let parentId = panelParent;
  const configured = platform.getRentalCategory();
  if (configured) {
    const category = await guild.channels.fetch(configured).catch(() => null);
    if (category && category.type === ChannelType.GuildCategory) parentId = category.id;
    else console.warn(`[aluguel] A categoria configurada (${configured}) não existe mais; usando a do painel.`);
  }

  try {
    const { channel } = await rentals.openOrder({ guild, parentId, fallbackParentId: panelParent, user: interaction.user, plan });
    return interaction.editReply({
      embeds: [embeds.success(`Seu canal privado foi criado: ${channel}\nLeia e aceite os termos lá para liberar o Pix.`, '🧾 Pedido aberto')],
    });
  } catch (err) {
    console.error(`[aluguel] Falha ao abrir pedido: ${err.message}`);
    return interaction.editReply({ embeds: [embeds.error('Não consegui abrir o seu canal agora. Tente novamente em instantes.')] });
  }
}

/** Botões do canal de aluguel: aceitar, cancelar, copiar Pix, verificar pagamento, fechar. */
async function onButton(interaction) {
  const [, , action, idStr] = interaction.customId.split(':');
  const order = database.getRental(Number(idStr));

  if (!order) return interaction.reply({ embeds: [embeds.error('Pedido não encontrado.')], flags: EPHEMERAL });
  if (order.user_id !== interaction.user.id && !platform.isOwner(interaction.user.id)) {
    return interaction.reply({ embeds: [embeds.error('Este pedido pertence a outra pessoa.')], flags: EPHEMERAL });
  }
  const client = interaction.client;

  if (action === 'copy') {
    if (order.status !== 'awaiting_payment' || !order.pix_code) {
      return interaction.reply({ embeds: [embeds.info('Este pedido não está aguardando pagamento.')], flags: EPHEMERAL });
    }
    return interaction.reply({ content: order.pix_code, flags: EPHEMERAL });
  }

  if (action === 'check') {
    await interaction.deferReply({ flags: EPHEMERAL });
    if (order.status === 'paid') return interaction.editReply({ embeds: [embeds.success('Pagamento já confirmado e dias creditados! 🎉')] });
    if (order.status !== 'awaiting_payment') return interaction.editReply({ embeds: [embeds.warning('Este pedido foi cancelado ou expirou.')] });
    try {
      const status = await rentals.syncRental(client, order);
      if (status === 'paid') return interaction.editReply({ embeds: [embeds.success('Pagamento confirmado! Seus dias já foram creditados. 🎉')] });
      return interaction.editReply({ embeds: [embeds.info('Ainda não identificamos o pagamento. Assim que cair, tudo é automático.', '⏳ Aguardando')] });
    } catch (err) {
      console.warn(`[aluguel] Verificação manual falhou (#${order.id}): ${err.message}`);
      return interaction.editReply({ embeds: [embeds.error('Não consegui consultar o pagamento agora. Tente de novo em instantes.')] });
    }
  }

  if (action === 'coupon') {
    if (order.status !== 'awaiting_terms') {
      return interaction.reply({ embeds: [embeds.info('O cupom só pode ser aplicado **antes de aceitar os termos** (depois disso o Pix já foi gerado com o valor final).')], flags: EPHEMERAL });
    }
    return interaction.showModal(
      new ModalBuilder()
        .setCustomId(`pp:rent:m:coupon:${order.id}`)
        .setTitle('Cupom de desconto')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('code').setLabel('Código do cupom').setStyle(TextInputStyle.Short).setRequired(true).setMinLength(3).setMaxLength(30).setPlaceholder('Ex.: PROMO10')
          )
        )
    );
  }

  if (action === 'close') {
    if (order.status === 'awaiting_terms' || order.status === 'awaiting_payment') {
      return interaction.reply({ embeds: [embeds.info('Cancele o pedido para fechar este canal.')], flags: EPHEMERAL });
    }
    await interaction.deferUpdate().catch(() => {});
    database.updateRental(order.id, { closed: 1 });
    return interaction.channel.delete('Fechado pelo cliente').catch(() => {});
  }

  if (action === 'cancel') {
    if (order.status !== 'awaiting_terms' && order.status !== 'awaiting_payment') {
      return interaction.reply({ embeds: [embeds.info('Este pedido já foi finalizado.')], flags: EPHEMERAL });
    }
    await interaction.deferUpdate().catch(() => {});
    // Última conferência: o cliente pode ter pago no mesmo instante
    if (order.status === 'awaiting_payment') {
      const status = await rentals.syncRental(client, order).catch(() => null);
      if (status === 'paid') return;
    }
    await rentals.expireRental(client, order, 'cancelled');
    database.updateRental(order.id, { closed: 1 });
    return interaction.channel.delete('Pedido cancelado pelo cliente').catch(() => {});
  }

  if (action === 'accept') {
    if (order.status !== 'awaiting_terms') {
      return interaction.reply({ embeds: [embeds.info('Este pedido já foi processado.')], flags: EPHEMERAL });
    }
    // Atômico: só o primeiro clique segue (clique duplo não gera dois Pix)
    if (!database.claimRentalTerms(order.id)) {
      return interaction.reply({ embeds: [embeds.info('Já estou gerando o seu Pix...')], flags: EPHEMERAL });
    }
    await interaction.deferUpdate();

    try {
      const payload = await rentals.generatePix(database.getRental(order.id));
      await interaction.editReply(payload);
      database.updateRental(order.id, { messageId: interaction.message.id });
      await logs.ownerLog(
        client,
        embeds.info(`**Cliente:** <@${order.user_id}>\n**Pedido:** #${order.id}\n**Valor:** ${embeds.formatBRL(order.amount_cents)}\nTermos aceitos e Pix liberado.`, '📜 Termos aceitos • Pix liberado')
      );
    } catch (err) {
      console.error(`[aluguel] Falha ao gerar Pix do pedido #${order.id}: ${err.message}`);
      database.revertRentalTerms(order.id, Date.now() + 30 * 60 * 1000);
      const view = rentals.termsView(database.getRental(order.id));
      const authProblem = err.code === 'NO_TOKEN' || err.status === 401 || err.status === 403;
      await logs.ownerLog(
        client,
        embeds.error(
          `**Pedido:** #${order.id}\n**Resposta do Mercado Pago:**\n\`\`\`${String(err.message).slice(0, 900)}\`\`\`` +
            (authProblem ? '\nConfira o token em `/admin painel` → Token Mercado Pago.' : ''),
          '⚠️ Falha ao gerar Pix do aluguel'
        )
      );
      await interaction.editReply({
        embeds: [
          embeds.error(
            authProblem ? 'Os pagamentos estão temporariamente indisponíveis. A administração já foi avisada.' : 'Não consegui gerar o Pix agora. Clique em **Aceitar Termos** para tentar de novo.'
          ),
          ...view.embeds,
        ],
        components: view.components,
      });
    }
  }
}

/** Modal do cupom no canal de aluguel. */
async function onModal(interaction) {
  const parts = interaction.customId.split(':'); // pp:rent:m:coupon:<id>
  if (parts[3] !== 'coupon') return;
  const order = database.getRental(Number(parts[4]));
  if (!order || order.user_id !== interaction.user.id) {
    return interaction.reply({ embeds: [embeds.error('Pedido não encontrado.')], flags: EPHEMERAL });
  }
  const code = normalizeCouponCode(interaction.fields.getTextInputValue('code'));
  if (!code) return interaction.reply({ embeds: [embeds.error(couponText.explain('invalid'))], flags: EPHEMERAL });

  const result = database.applyRentalCoupon({ orderId: order.id, userId: interaction.user.id, code });
  if (!result.ok) return interaction.reply({ embeds: [embeds.error(couponText.explain(result.reason), '🎟️ Cupom não aplicado')], flags: EPHEMERAL });

  await rentals.editOrderMessage(interaction.client, result.order, rentals.termsView(result.order));
  await logs.ownerLog(
    interaction.client,
    embeds.info(`**Cliente:** <@${order.user_id}>\n**Pedido:** #${order.id}\n**Cupom:** \`${result.coupon.code}\` (-${formatBRL(result.discountCents)})\n**Valor final:** ${formatBRL(result.finalCents)}`, '🎟️ Cupom aplicado no aluguel')
  );
  return interaction.reply({
    embeds: [embeds.success(`Cupom \`${result.coupon.code}\` aplicado! Desconto de **${formatBRL(result.discountCents)}** — novo valor: **${formatBRL(result.finalCents)}**.\nAgora é só **aceitar os termos** para liberar o Pix.`, '🎟️ Cupom aplicado')],
    flags: EPHEMERAL,
  });
}

module.exports = { onPlanSelect, onButton, onModal };
