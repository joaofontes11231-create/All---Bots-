const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const config = require('../config');
const database = require('../database');
const embeds = require('../utils/embeds');
const { formatBRL, slug, truncate, normalizeCouponCode } = require('../utils/format');
const mercadopago = require('./mercadopago');
const { decrypt } = require('./crypto');
const { buildStaticPix, normalizePixKey, qrPng } = require('./pix');
const logs = require('./logs');
const showcases = require('./showcases');
const couponText = require('./coupons');

const unix = (ms) => Math.floor(ms / 1000);
const reference = (cart) => `phymants-cart-${cart.id}`;

/** Access Token do Mercado Pago do LOJISTA (descriptografado) ou null. */
function merchantToken(hosting) {
  if (!hosting || !hosting.mp_token_enc) return null;
  try {
    return decrypt(hosting.mp_token_enc);
  } catch (err) {
    console.error(`[cripto] Não foi possível ler o token do lojista ${hosting.user_id}: ${err.message}`);
    return null;
  }
}

// ---------- Log em tempo real (canal privado do lojista) ----------

const STATUS_TEXT = {
  awaiting_payment: '🕐 Aguardando pagamento',
  paid: '✅ Pago e entregue',
  cancelled: '✖️ Cancelado',
  expired: '⌛ Expirado',
};

function stockRemaining(cart) {
  const showcase = cart.showcase_id ? database.getShowcase(cart.showcase_id) : null;
  if (!showcase) return '—';
  const a = database.availability(showcase);
  return a.infinite ? '♾️ Ilimitado' : `${a.left} (de ${a.qty} no total)`;
}

function logEmbed(cart) {
  const events = database.cartEvents(cart.id, 12);
  const color = { paid: embeds.success, cancelled: embeds.warning, expired: embeds.warning }[cart.status] || embeds.info;
  const embed = color('', `🧾 Carrinho #${cart.id} • ${STATUS_TEXT[cart.status] || cart.status}`)
    .setDescription(events.map((e) => `<t:${unix(e.at)}:T> ${e.text}`).join('\n') || '—')
    .addFields(
      { name: 'Comprador', value: `<@${cart.buyer_id}>`, inline: true },
      { name: 'Produto', value: truncate(`${cart.product_name}\n(${cart.shop_name})`, 200), inline: true },
      { name: 'Valor', value: couponText.priceText(cart.price_cents, cart.original_price_cents, cart.coupon_code), inline: true },
      { name: 'Pagamento', value: cart.mode === 'mp' ? 'Mercado Pago (automático)' : 'Chave Pix (confirmação do lojista)', inline: true },
      { name: 'Estoque restante', value: stockRemaining(cart), inline: true }
    );
  if (cart.channel_id && !cart.closed) embed.addFields({ name: 'Canal', value: `<#${cart.channel_id}>`, inline: true });
  return embed;
}

/** Registra um evento no histórico do carrinho e atualiza (ou cria) a mensagem de log do lojista. */
async function track(client, cartId, text) {
  if (text) database.addCartEvent(cartId, text);
  const cart = database.getCart(cartId);
  const hosting = database.getHosting(cart.hosting_user_id);
  if (!hosting || !hosting.log_channel) return;
  try {
    const channel = await client.channels.fetch(hosting.log_channel);
    if (cart.log_message_id) {
      try {
        const message = await channel.messages.fetch(cart.log_message_id);
        await message.edit({ embeds: [logEmbed(cart)] });
        return;
      } catch (err) {
        if (![10008].includes(err.code)) throw err; // mensagem apagada → cria outra
      }
    }
    const message = await channel.send({ embeds: [logEmbed(cart)] });
    database.updateCart(cart.id, { logMessageId: message.id });
  } catch (err) {
    console.warn(`[logs] Falha ao atualizar log do carrinho #${cartId}: ${err.message}`);
  }
}

// ---------- Mensagens do carrinho ----------

function cartRows(cart) {
  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pp:cart:copy:${cart.id}`).setLabel('Copiar Pix').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`pp:cart:check:${cart.id}`).setLabel('Já paguei').setEmoji('🔄').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pp:cart:close:${cart.id}`).setLabel('Fechar carrinho').setEmoji('✖️').setStyle(ButtonStyle.Danger)
    ),
  ];
  if (cart.status === 'awaiting_payment' && !cart.coupon_code && database.hasUsableCoupons(cart.hosting_user_id)) {
    rows[0].addComponents(new ButtonBuilder().setCustomId(`pp:cart:coupon:${cart.id}`).setLabel('Cupom').setEmoji('🎟️').setStyle(ButtonStyle.Primary));
  }
  if (cart.mode === 'static') {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`pp:cart:confirm:${cart.id}`).setLabel('Confirmar pagamento (lojista)').setEmoji('✅').setStyle(ButtonStyle.Primary)
      )
    );
  }
  return rows;
}

function cartDescription(cart) {
  return truncate(
    [
      `🛍️ **${cart.shop_name}**`,
      `📦 **Produto:** ${cart.product_name}`,
      `💰 **Valor:** ${couponText.priceText(cart.price_cents, cart.original_price_cents, cart.coupon_code)}`,
      '',
      'Pague com o **Pix Copia e Cola** abaixo (ou pelo QR Code):',
      '```\n' + cart.pix_code + '\n```',
      `⏳ Este carrinho expira <t:${unix(cart.expires_at)}:R>.`,
      cart.mode === 'mp'
        ? '✅ A confirmação é **automática**: assim que o Pix cair, o produto aparece aqui.'
        : '⚠️ O pagamento vai **direto para o lojista**. Depois de pagar, clique em **Já paguei**: o lojista confirma e o produto é liberado aqui.',
    ].join('\n'),
    4000
  );
}

function cartPayload(cart, qrBuffer) {
  const embed = embeds.brand().setTitle('🛒 Seu carrinho').setDescription(cartDescription(cart));
  const payload = { embeds: [embed], components: cartRows(cart), files: [] };
  if (qrBuffer) {
    const name = `pix-carrinho-${cart.id}${cart.coupon_code ? '-cupom' : ''}.png`; // nome novo quando o Pix é refeito com cupom
    embed.setImage(`attachment://${name}`);
    payload.files = [new AttachmentBuilder(qrBuffer, { name })];
  }
  return payload;
}

/** Reescreve o texto do carrinho (novo prazo etc.) mantendo o QR Code já anexado. */
async function refreshCartMessage(client, cart) {
  try {
    const channel = await client.channels.fetch(cart.channel_id);
    const message = await channel.messages.fetch(cart.message_id);
    const embed = EmbedBuilder.from(message.embeds[0]).setDescription(cartDescription(cart));
    await message.edit({ embeds: [embed], components: cartRows(cart) });
  } catch {
    /* canal ou mensagem já apagados */
  }
}

function closeRow(cart) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pp:cart:close:${cart.id}`).setLabel('Fechar carrinho').setEmoji('🗑️').setStyle(ButtonStyle.Secondary)
  );
}

async function editCartMessage(client, cart, payload) {
  if (!cart.channel_id || !cart.message_id) return;
  try {
    const channel = await client.channels.fetch(cart.channel_id);
    const message = await channel.messages.fetch(cart.message_id);
    await message.edit(payload);
  } catch {
    /* canal ou mensagem já apagados */
  }
}

// ---------- Abertura ----------

/**
 * Abre o carrinho: reserva o estoque, cria o canal privado e já mostra produto, valor e Pix.
 * Retorna { ok: true, cart, channel } ou { ok: false, reason, cart? }. Erros inesperados são lançados.
 */
async function openCart({ guild, hosting, showcase, user }) {
  const pixKey = normalizePixKey(showcase.pix_key);
  const token = merchantToken(hosting);
  if (!token && !pixKey) return { ok: false, reason: 'no_payment' };

  const category = hosting.cart_category ? await guild.channels.fetch(hosting.cart_category).catch(() => null) : null;
  if (!category || category.type !== ChannelType.GuildCategory) return { ok: false, reason: 'no_structure' };

  const reservation = database.openCartWithReservation({
    showcase,
    buyerId: user.id,
    guildId: guild.id,
    expiresAt: Date.now() + config.cartPixExpirationMinutes * 60 * 1000,
  });
  if (!reservation.ok) return reservation;
  let cart = reservation.cart;

  let channel;
  try {
    const me = guild.members.me;
    const merchantMember = await guild.members.fetch(hosting.user_id).catch(() => null);
    const overwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
      {
        id: me.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.ManageChannels,
        ],
      },
    ];
    if (merchantMember && merchantMember.id !== user.id) {
      overwrites.push({ id: merchantMember.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
    }

    channel = await guild.channels.create({
      name: `carrinho-${slug(user.username, 'comprador')}`,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: `Carrinho de ${user.tag} • ${showcase.product_name}`,
      permissionOverwrites: overwrites,
      reason: `Carrinho de ${user.tag}`,
    });
    database.updateCart(cart.id, { channelId: channel.id });
    await track(guild.client, cart.id, `🛒 Carrinho aberto por <@${user.id}> (<#${channel.id}>)`);

    // Pix: Mercado Pago do lojista (automático); sem token (ou se falhar) usa a chave Pix dele
    let qr = null;
    let mode = 'static';
    let pixCode = null;
    let paymentId = null;
    if (token) {
      try {
        const pix = await mercadopago.createPixPayment(token, {
          reference: reference(cart),
          amountCents: cart.price_cents,
          description: `${cart.product_name} (carrinho #${cart.id})`,
          expiresInMinutes: config.cartPixExpirationMinutes,
          notificationUrl: config.publicUrl ? `${config.publicUrl}/webhook/mercadopago/${guild.id}` : undefined,
          metadata: { type: 'cart', cart_id: cart.id, guild_id: guild.id },
        });
        mode = 'mp';
        pixCode = pix.qrCode;
        paymentId = pix.id;
        qr = Buffer.from(pix.qrCodeBase64, 'base64');
      } catch (err) {
        console.warn(`[pix] Mercado Pago do lojista ${hosting.user_id} falhou: ${err.message}`);
        if (!pixKey) throw err;
        await track(guild.client, cart.id, '⚠️ Mercado Pago indisponível — usando a chave Pix do lojista (confirmação manual)');
      }
    }
    if (mode === 'static') {
      pixCode = buildStaticPix({ key: pixKey, name: cart.shop_name, amountCents: cart.price_cents, txid: `PP${cart.id}` });
      qr = await qrPng(pixCode);
    }

    database.updateCart(cart.id, { mode, mpPaymentId: paymentId, pixCode });
    cart = database.getCart(cart.id);

    const message = await channel.send({ content: `<@${user.id}> <@${hosting.user_id}>`, ...cartPayload(cart, qr) });
    database.updateCart(cart.id, { messageId: message.id });
    cart = database.getCart(cart.id);
    await track(guild.client, cart.id, `💳 Pix exibido (${mode === 'mp' ? 'Mercado Pago automático' : 'chave Pix do lojista'}) • ${formatBRL(cart.price_cents)}`);
    showcases.refreshShowcase(guild.client, showcase.id).catch(() => {});
    return { ok: true, cart, channel };
  } catch (err) {
    // Desfaz tudo: libera o item reservado e apaga o canal
    database.releaseCart(cart.id, 'cancelled');
    database.updateCart(cart.id, { closed: 1 });
    if (channel) await channel.delete('Falha ao montar o carrinho').catch(() => {});
    await track(guild.client, cart.id, `❌ Falha ao abrir o carrinho: ${truncate(err.message, 150)}`);
    showcases.refreshShowcase(guild.client, showcase.id).catch(() => {});
    throw err;
  }
}

// ---------- Pagamento confirmado ----------

/** Entrega o produto dentro do carrinho. Idempotente (só o primeiro chamador entrega). */
async function completeCart(client, cart) {
  if (!database.markCartPaid(cart.id)) return false;
  const closeAt = Date.now() + config.cartCloseDelayMinutes * 60 * 1000;
  database.updateCart(cart.id, { closeAt });
  const fresh = database.getCart(cart.id);

  const content = (fresh.delivery_snapshot || '').trim() || '(O lojista não cadastrou o conteúdo de entrega. Fale com ele neste canal.)';
  const safe = content.replace(/```/g, "'''");
  const delivery = embeds.success(
    `Pagamento confirmado! Aqui está o seu produto:\n\n**${fresh.product_name}**`,
    '📦 Entrega'
  );
  const payload = { content: `<@${fresh.buyer_id}>`, embeds: [delivery] };
  if (safe.length <= 3500) delivery.setDescription(`Pagamento confirmado! Aqui está o seu produto:\n\n**${truncate(fresh.product_name, 200)}**\n\`\`\`\n${safe}\n\`\`\``);
  else payload.files = [new AttachmentBuilder(Buffer.from(content, 'utf8'), { name: `produto-${fresh.id}.txt` })];

  try {
    const channel = await client.channels.fetch(fresh.channel_id);
    await channel.send(payload);
    await editCartMessage(client, fresh, {
      embeds: [embeds.success(`Pedido pago e entregue. 🎉\nEste canal será fechado <t:${unix(closeAt)}:R> — ou feche agora pelo botão.`, '✅ Pagamento confirmado')],
      components: [closeRow(fresh)],
      files: [],
    });
  } catch (err) {
    console.warn(`[carrinho] Entrega no canal falhou (#${fresh.id}): ${err.message}`);
  }

  await track(client, fresh.id, '✅ Pagamento confirmado');
  const stock = stockRemaining(database.getCart(fresh.id));
  await track(client, fresh.id, `📦 Produto entregue no carrinho • estoque restante: ${stock}`);
  if (fresh.showcase_id) showcases.refreshShowcase(client, fresh.showcase_id).catch(() => {});
  console.log(`[carrinho] #${fresh.id} pago e entregue.`);
  return true;
}

/** Cancela/expira: libera o item e a unidade; apaga o canal (agora ou em instantes). */
async function cancelCart(client, cart, status = 'cancelled', { deleteNow = false, reason } = {}) {
  const hosting = database.getHosting(cart.hosting_user_id);
  const token = merchantToken(hosting);
  if (cart.mode === 'mp' && cart.mp_payment_id && token) await mercadopago.cancelPayment(token, cart.mp_payment_id);
  if (!database.releaseCart(cart.id, status)) return false;

  const text = reason || (status === 'expired' ? 'Carrinho expirado (Pix não pago)' : 'Carrinho cancelado');
  await track(client, cart.id, `${status === 'expired' ? '⌛' : '✖️'} ${text} • estoque liberado`);
  if (cart.showcase_id) showcases.refreshShowcase(client, cart.showcase_id).catch(() => {});

  if (deleteNow) {
    database.updateCart(cart.id, { closed: 1 });
    try {
      const channel = await client.channels.fetch(cart.channel_id);
      await channel.delete('Carrinho encerrado');
    } catch {
      /* já apagado */
    }
  } else {
    const closeAt = Date.now() + 30 * 1000;
    database.updateCart(cart.id, { closeAt });
    await editCartMessage(client, database.getCart(cart.id), {
      embeds: [embeds.warning(`${text}. O estoque foi liberado.\nEste canal será fechado <t:${unix(closeAt)}:R>.`, status === 'expired' ? '⌛ Carrinho expirado' : '✖️ Carrinho cancelado')],
      components: [],
      files: [],
    });
  }
  return true;
}

/** Confere o pagamento na API do lojista (nunca confia no webhook). Retorna o status do carrinho. */
async function syncCart(client, cart) {
  if (cart.status !== 'awaiting_payment' || cart.mode !== 'mp' || !cart.mp_payment_id) return cart.status;
  const token = merchantToken(database.getHosting(cart.hosting_user_id));
  if (!token) return cart.status;

  const payment = await mercadopago.getPayment(token, cart.mp_payment_id);
  if (payment.status === 'approved') {
    const paidCents = Math.round(Number(payment.transaction_amount) * 100);
    if (paidCents !== cart.price_cents || payment.external_reference !== reference(cart)) {
      console.error(`[carrinho] Pagamento ${payment.id} NÃO confere com o carrinho #${cart.id}; ignorado.`);
      await track(client, cart.id, '⚠️ Pagamento aprovado, mas valor/referência não conferem — ignorado');
      return cart.status;
    }
    await completeCart(client, cart);
    return 'paid';
  }
  if (payment.status === 'cancelled' || payment.status === 'rejected') {
    await cancelCart(client, cart, 'cancelled', { reason: 'Pix cancelado/recusado' });
    return 'cancelled';
  }
  return 'awaiting_payment';
}

// ---------- Cupom no carrinho ----------

/**
 * Aplica um cupom do lojista no carrinho aberto: gera um NOVO Pix com o valor com desconto,
 * grava o cupom e o Pix numa transação única e só então cancela o Pix antigo.
 * Retorna { ok: true, cart, discountCents } ou { ok: false, reason }.
 */
async function applyCoupon(client, cartId, userId, rawCode) {
  let cart = database.getCart(cartId);
  if (!cart || cart.status !== 'awaiting_payment') return { ok: false, reason: 'closed' };
  if (cart.coupon_code) return { ok: false, reason: 'has_coupon' };
  const code = normalizeCouponCode(rawCode);
  if (!code) return { ok: false, reason: 'invalid' };

  const hosting = database.getHosting(cart.hosting_user_id);
  if (!database.isActive(hosting)) return { ok: false, reason: 'inactive' };
  const token = merchantToken(hosting);

  // Última conferência: se o Pix atual já foi pago, não mexe em nada
  if (cart.mode === 'mp') {
    const status = await syncCart(client, cart).catch(() => null);
    if (status === 'paid') return { ok: false, reason: 'paid' };
    if (status && status !== 'awaiting_payment') return { ok: false, reason: 'closed' };
    cart = database.getCart(cartId);
    if (cart.status !== 'awaiting_payment') return { ok: false, reason: 'closed' };
  }

  const pre = database.previewCoupon({ scope: 'hosting', ownerId: cart.hosting_user_id, code, userId, baseCents: cart.price_cents });
  if (!pre.ok) return pre;

  // Novo Pix com o valor final (mesmo modo do carrinho: Mercado Pago do lojista ou chave Pix dele)
  const minutes = config.cartPixExpirationMinutes;
  let pixCode;
  let paymentId = null;
  let qr = null;
  if (cart.mode === 'mp') {
    const pix = await mercadopago.createPixPayment(token, {
      reference: reference(cart),
      amountCents: pre.finalCents,
      description: `${cart.product_name} (carrinho #${cart.id}) • cupom ${pre.coupon.code}`,
      expiresInMinutes: minutes,
      notificationUrl: config.publicUrl ? `${config.publicUrl}/webhook/mercadopago/${cart.guild_id}` : undefined,
      metadata: { type: 'cart', cart_id: cart.id, guild_id: cart.guild_id, coupon: pre.coupon.code },
    });
    pixCode = pix.qrCode;
    paymentId = pix.id;
    qr = Buffer.from(pix.qrCodeBase64, 'base64');
  } else {
    const showcase = cart.showcase_id ? database.getShowcase(cart.showcase_id) : null;
    const pixKey = normalizePixKey(showcase && showcase.pix_key);
    if (!pixKey) return { ok: false, reason: 'closed' };
    pixCode = buildStaticPix({ key: pixKey, name: cart.shop_name, amountCents: pre.finalCents, txid: `PP${cart.id}` });
    qr = await qrPng(pixCode);
  }

  const committed = database.commitCartCoupon({
    cartId: cart.id,
    userId,
    code,
    mpPaymentId: paymentId,
    pixCode,
    expiresAt: Date.now() + minutes * 60 * 1000,
  });
  if (!committed.ok) {
    if (paymentId && token) await mercadopago.cancelPayment(token, paymentId); // alguém foi mais rápido: descarta o Pix novo
    return committed;
  }

  // Só agora o Pix antigo (valor cheio) deixa de valer
  if (cart.mode === 'mp' && cart.mp_payment_id && token) await mercadopago.cancelPayment(token, cart.mp_payment_id);

  const fresh = committed.cart;
  const payload = cartPayload(fresh, qr);
  await editCartMessage(client, fresh, { ...payload, attachments: [] });
  await track(client, fresh.id, `🎟️ Cupom \`${committed.coupon.code}\` aplicado por <@${userId}>: -${formatBRL(committed.discountCents)} • novo valor ${formatBRL(fresh.price_cents)} (novo Pix gerado)`);
  return { ok: true, cart: fresh, coupon: committed.coupon, discountCents: committed.discountCents };
}

// ---------- Vigias ----------

let polling = false;
async function checkPendingCarts(client) {
  if (polling) return;
  polling = true;
  try {
    for (const cart of database.pendingCartPayments()) {
      if (Date.now() > cart.expires_at) continue; // a expiração abaixo faz a última conferência
      await syncCart(client, cart).catch((err) => console.warn(`[carrinho] Erro ao checar #${cart.id}: ${err.message}`));
    }
    for (const cart of database.expiredUnpaidCarts()) {
      try {
        if (cart.mode === 'mp') {
          const status = await syncCart(client, cart).catch(() => 'awaiting_payment'); // última conferência
          if (status !== 'awaiting_payment') continue;
        }
        await cancelCart(client, cart, 'expired');
      } catch (err) {
        console.warn(`[carrinho] Erro ao expirar #${cart.id}: ${err.message}`);
      }
    }
  } finally {
    polling = false;
  }
}

let closing = false;
async function closeDueCarts(client) {
  if (closing) return;
  closing = true;
  try {
    for (const cart of database.dueCarts()) {
      if (cart.status === 'awaiting_payment') continue;
      database.updateCart(cart.id, { closed: 1 });
      try {
        const channel = await client.channels.fetch(cart.channel_id);
        await channel.delete('Carrinho encerrado');
      } catch {
        /* já apagado */
      }
      await track(client, cart.id, '🗑️ Canal do carrinho encerrado');
    }
  } finally {
    closing = false;
  }
}

function startCartWatcher(client) {
  setInterval(() => checkPendingCarts(client), config.paymentCheckInterval).unref?.();
  setInterval(() => closeDueCarts(client).catch((err) => console.warn(`[carrinho] ${err.message}`)), 20 * 1000).unref?.();
  console.log(`[carrinho] Vigia de carrinhos iniciado (pagamentos a cada ${config.paymentCheckInterval / 1000}s).`);
}

module.exports = {
  merchantToken,
  openCart,
  completeCart,
  cancelCart,
  applyCoupon,
  syncCart,
  refreshCartMessage,
  track,
  startCartWatcher,
  closeDueCarts,
  checkPendingCarts,
};
