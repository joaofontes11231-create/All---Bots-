const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} = require('discord.js');
const config = require('../config');
const database = require('../database');
const embeds = require('../utils/embeds');
const { formatBRL, slug, truncate } = require('../utils/format');
const mercadopago = require('./mercadopago');
const platform = require('./platform');
const logs = require('./logs');
const hosting = require('./hosting');
const couponText = require('./coupons');

const unix = (ms) => Math.floor(ms / 1000);
const dayLabel = (days) => `${days} dia${days === 1 ? '' : 's'}`;
const reference = (order) => `phymants-rent-${order.id}`;

// ---------- Painel fixo de aluguel ----------

function buildPanel() {
  const plans = platform.getPlans();
  const embed = embeds
    .brand()
    .setTitle(`🖥️ ${config.brandName} • Aluguel de hospedagem`)
    .setDescription(
      [
        'Tenha o seu **bot de vendas automáticas** no seu próprio servidor, **24 horas por dia**: vitrines, carrinhos privados, Pix e entrega automática.',
        '',
        '**Como funciona**',
        '1️⃣ Escolha um plano no menu abaixo — abre um **canal privado** só seu',
        '2️⃣ Leia e aceite os termos → o **Pix** é liberado na hora',
        '3️⃣ Pagou? Os dias são creditados **automaticamente** e você recebe o **link de convite** do bot',
        '4️⃣ No seu servidor, use `/hospedar` e a loja é montada sozinha',
        '',
        '**Planos**',
        plans.length ? plans.map((p) => `📅 **${dayLabel(p.days)}** — ${formatBRL(p.cents)}`).join('\n') : '*Nenhum plano disponível no momento.*',
        '',
        '🔁 Renovar soma os dias ao prazo que você já tem. • 🖥️ 1 servidor por hospedagem, vitrines ilimitadas (até 25).',
      ].join('\n')
    );

  const image = platform.getRentalImage();
  if (image) embed.setImage(image);

  const components = [];
  if (plans.length) {
    components.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('pp:rent:plan')
          .setPlaceholder('🛒 Escolha um plano para alugar')
          .addOptions(plans.map((p) => ({ label: dayLabel(p.days), description: formatBRL(p.cents), value: String(p.days), emoji: '📅' })))
      )
    );
  }
  return { embeds: [embed], components };
}

/** Publica o painel fixo e guarda para sincronizar depois. */
async function publishPanel(channel) {
  const message = await channel.send(buildPanel());
  database.saveRentalPanel({ messageId: message.id, channelId: channel.id, guildId: channel.guildId });
  return message;
}

/** Atualiza todos os painéis publicados (planos/preços novos). Retorna quantos foram atualizados. */
async function refreshPanels(client) {
  let updated = 0;
  for (const panel of database.listRentalPanels()) {
    try {
      const channel = await client.channels.fetch(panel.channel_id);
      const message = await channel.messages.fetch(panel.message_id);
      await message.edit(buildPanel());
      updated++;
    } catch (err) {
      if ([10003, 10008, 50001, 50013].includes(err.code)) database.deleteRentalPanel(panel.message_id);
      else console.warn(`[aluguel] Falha ao atualizar painel ${panel.message_id}: ${err.message}`);
    }
  }
  return updated;
}

// ---------- Mensagens do canal de aluguel ----------

function termsView(order) {
  const embed = embeds
    .brand()
    .setTitle('📜 Termos de Uso')
    .setDescription(
      truncate(
        [
          `**Plano:** ${dayLabel(order.days)} • **Valor:** ${couponText.priceText(order.amount_cents, order.original_cents, order.coupon_code)}`,
          order.coupon_code ? '' : '🎟️ Tem um **cupom de desconto**? Clique em **Cupom** antes de aceitar os termos.',
          '',
          platform.getTerms(),
          '',
          '🔒 O **Pix só é liberado depois que você aceitar os termos**.',
          order.close_at ? `⏳ Este canal fecha <t:${unix(order.close_at)}:R> se o pedido não for confirmado.` : '',
        ].join('\n'),
        4000
      )
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pp:rent:accept:${order.id}`).setLabel('Aceitar Termos').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`pp:rent:coupon:${order.id}`).setLabel(order.coupon_code ? 'Trocar cupom' : 'Cupom').setEmoji('🎟️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`pp:rent:cancel:${order.id}`).setLabel('Cancelar Pedido').setEmoji('✖️').setStyle(ButtonStyle.Danger)
  );
  return { embeds: [embed], components: [row] };
}

function pixView(order, pixCode, qrBuffer) {
  const embed = embeds
    .brand()
    .setTitle(`💳 Pedido #${order.id} • Pague com Pix`)
    .setDescription(
      `**Plano:** ${dayLabel(order.days)}\n**Total:** ${couponText.priceText(order.amount_cents, order.original_cents, order.coupon_code)}\n\n` +
        `Escaneie o QR Code ou use o **Pix Copia e Cola**:\n\`\`\`\n${pixCode}\n\`\`\`` +
        `⏳ Expira <t:${unix(order.expires_at)}:R>\n✅ Assim que o pagamento for confirmado, os dias são creditados **automaticamente**.`
    );
  const payload = {};
  if (qrBuffer) {
    embed.setImage(`attachment://pix-aluguel-${order.id}.png`);
    payload.files = [new AttachmentBuilder(qrBuffer, { name: `pix-aluguel-${order.id}.png` })];
  }
  payload.embeds = [embed];
  payload.components = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pp:rent:copy:${order.id}`).setLabel('Copiar Pix').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`pp:rent:check:${order.id}`).setLabel('Já paguei').setEmoji('🔄').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pp:rent:cancel:${order.id}`).setLabel('Cancelar Pedido').setEmoji('✖️').setStyle(ButtonStyle.Danger)
    ),
  ];
  return payload;
}

/** Tela final: dias creditados + convite oficial do bot. */
function paidView(order, h, { closeButton = true } = {}) {
  const bound = h.guild_id && h.guild_id.length > 0;
  const embed = embeds
    .success(
      [
        `Pagamento confirmado! **+${dayLabel(order.days)}** creditados na sua hospedagem. 🎉`,
        `**Vencimento:** <t:${unix(h.expires_at)}:F> (<t:${unix(h.expires_at)}:R>)`,
        '',
        bound
          ? `✅ Seu servidor (\`${h.guild_id}\`) já está vinculado: a renovação já está valendo, **não precisa fazer nada**.`
          : '**Próximos passos**\n1️⃣ Clique em **Adicionar bot ao servidor** e escolha o seu servidor\n2️⃣ No servidor, use **`/hospedar`** — a loja é montada sozinha\n3️⃣ Use **`/paineldono`** para criar e publicar suas vitrines',
        '',
        '⚠️ **1 servidor por hospedagem.** Adicione o bot com a **mesma conta** que alugou.',
        order.close_at && closeButton ? `\nEste canal será fechado <t:${unix(order.close_at)}:R>.` : '',
      ].join('\n'),
      `✅ Pedido #${order.id} pago`
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Adicionar bot ao servidor').setEmoji('🤖').setURL(platform.inviteUrl())
  );
  if (closeButton) row.addComponents(new ButtonBuilder().setCustomId(`pp:rent:close:${order.id}`).setLabel('Fechar canal').setEmoji('🗑️').setStyle(ButtonStyle.Secondary));
  return { embeds: [embed], components: [row], files: [] };
}

async function editOrderMessage(client, order, payload) {
  if (!order.channel_id || !order.message_id) return;
  try {
    const channel = await client.channels.fetch(order.channel_id);
    const message = await channel.messages.fetch(order.message_id);
    await message.edit(payload);
  } catch {
    /* canal ou mensagem já apagados */
  }
}

// ---------- Abertura do pedido (canal privado) ----------

/**
 * Cria o canal privado `aluguel-usuario` e o pedido. Retorna { channel, order }.
 * Quem chama já validou plano e token.
 */
async function openOrder({ guild, parentId, fallbackParentId, user, plan }) {
  const me = guild.members.me;
  const makeChannel = (parent) => guild.channels.create({
    name: `aluguel-${slug(user.username)}`,
    type: ChannelType.GuildText,
    parent: parent || undefined,
    topic: `Pedido de aluguel de ${user.tag} • ${dayLabel(plan.days)}`,
    permissionOverwrites: [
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
    ],
    reason: `Aluguel de ${user.tag}`,
  });

  // Categoria configurada pelo dono; se falhar (sem permissão, categoria cheia...), cai na categoria do painel
  let channel;
  try {
    channel = await makeChannel(parentId);
  } catch (err) {
    if (!parentId || parentId === fallbackParentId) throw err;
    console.warn(`[aluguel] Categoria ${parentId} indisponível (${err.message}); usando a categoria do painel.`);
    await logs.ownerLog(
      guild.client,
      embeds.warning(
        `Não consegui criar o canal de aluguel na categoria configurada (<#${parentId}>): \`${String(err.message).slice(0, 200)}\`\nO pedido foi aberto na categoria do painel. Confira se o bot tem **Gerenciar canais** nela e se ela não está cheia (limite de 50 canais).`,
        '⚠️ Categoria dos pedidos indisponível'
      )
    );
    channel = await makeChannel(fallbackParentId);
  }

  let order;
  try {
    order = database.createRental({
      userId: user.id,
      guildId: guild.id,
      days: plan.days,
      amountCents: plan.cents,
      closeAt: Date.now() + config.rentalTermsTimeoutMinutes * 60 * 1000,
    });
    database.updateRental(order.id, { channelId: channel.id });
    order = database.getRental(order.id);
    const message = await channel.send({ content: `<@${user.id}>`, ...termsView(order) });
    database.updateRental(order.id, { messageId: message.id });
  } catch (err) {
    if (order) database.endRental(order.id, 'cancelled', Date.now());
    if (order) database.updateRental(order.id, { closed: 1 });
    await channel.delete('Falha ao montar o pedido').catch(() => {});
    throw err;
  }

  await logs.ownerLog(
    guild.client,
    embeds.info(`**Cliente:** <@${user.id}> (\`${user.id}\`)\n**Plano:** ${dayLabel(plan.days)} — ${formatBRL(plan.cents)}\n**Canal:** ${channel}`, '🧾 Pedido de aluguel aberto')
  );
  return { channel, order: database.getRental(order.id) };
}

// ---------- Pix (token do DONO) ----------

/** Termos aceitos → gera o Pix com o token do dono. Retorna o payload da mensagem. Lança erro se o Pix falhar. */
async function generatePix(order) {
  const token = platform.platformToken();
  if (!token) throw Object.assign(new Error('Token do Mercado Pago do dono não configurado.'), { code: 'NO_TOKEN' });

  const pix = await mercadopago.createPixPayment(token, {
    reference: reference(order),
    amountCents: order.amount_cents,
    description: `Aluguel ${dayLabel(order.days)} (pedido #${order.id})`,
    expiresInMinutes: config.rentalPixExpirationMinutes,
    notificationUrl: config.publicUrl ? `${config.publicUrl}/webhook/mercadopago/platform` : undefined,
    metadata: { type: 'rental', order_id: order.id, user_id: order.user_id },
  });
  database.updateRental(order.id, { mpPaymentId: pix.id, pixCode: pix.qrCode, expiresAt: new Date(pix.expiresAt).getTime() });
  const fresh = database.getRental(order.id);
  return pixView(fresh, pix.qrCode, Buffer.from(pix.qrCodeBase64, 'base64'));
}

// ---------- Pagamento confirmado / expirado ----------

/** Credita os dias, envia o convite e registra tudo. Idempotente. */
async function completeRental(client, order) {
  if (!database.markRentalPaid(order.id)) return;

  const before = database.getHosting(order.user_id);
  const after = database.creditDays(order.user_id, order.days);
  const closeAt = Date.now() + config.rentalCloseDelayMinutes * 60 * 1000;
  database.updateRental(order.id, { closeAt });
  const fresh = database.getRental(order.id);

  await editOrderMessage(client, fresh, paidView(fresh, after));

  // Cópia por DM (o canal fecha sozinho)
  const dmView = paidView(fresh, after, { closeButton: false });
  await logs.dm(client, order.user_id, dmView);

  // Acesso voltou? Reativa vitrines na hora e avisa o lojista
  await hosting.applyChange(client, before || { expires_at: 0, blocked: 0 }, after);

  await logs.ownerLog(
    client,
    embeds.success(
      `**Cliente:** <@${order.user_id}> (\`${order.user_id}\`)\n**Pedido:** #${order.id}\n**Plano:** ${dayLabel(order.days)} — ${formatBRL(order.amount_cents)}\n` +
        `**Novo vencimento:** <t:${unix(after.expires_at)}:F>\n**Servidor vinculado:** ${after.guild_id || 'ainda não'}`,
      '💰 Aluguel pago • dias creditados'
    )
  );
  console.log(`[aluguel] Pedido #${order.id} pago: +${order.days} dias para ${order.user_id}.`);
}

async function expireRental(client, order, status = 'expired') {
  const token = platform.platformToken();
  if (order.mp_payment_id && token) await mercadopago.cancelPayment(token, order.mp_payment_id);
  if (!database.endRental(order.id, status, Date.now() + 60 * 1000)) return false;

  const fresh = database.getRental(order.id);
  await editOrderMessage(client, fresh, {
    embeds: [
      embeds.warning(
        status === 'cancelled'
          ? `O pedido **#${order.id}** foi cancelado.\nEste canal será fechado <t:${unix(fresh.close_at)}:R>.`
          : `O Pix do pedido **#${order.id}** expirou.\nPara tentar de novo, escolha um plano no painel de aluguel. Este canal será fechado <t:${unix(fresh.close_at)}:R>.`,
        status === 'cancelled' ? '✖️ Pedido cancelado' : '⌛ Pix expirado'
      ),
    ],
    components: [],
    files: [],
  });
  await logs.ownerLog(
    client,
    embeds.warning(`**Cliente:** <@${order.user_id}>\n**Pedido:** #${order.id} • ${dayLabel(order.days)} — ${formatBRL(order.amount_cents)}`, status === 'cancelled' ? '✖️ Pedido de aluguel cancelado' : '⌛ Pix de aluguel expirado')
  );
  return true;
}

/** Confere o pagamento na API do Mercado Pago (nunca confia no webhook). Retorna o status do pedido. */
async function syncRental(client, order) {
  if (order.status !== 'awaiting_payment' || !order.mp_payment_id) return order.status;
  const token = platform.platformToken();
  if (!token) return order.status;

  const payment = await mercadopago.getPayment(token, order.mp_payment_id);
  if (payment.status === 'approved') {
    const paidCents = Math.round(Number(payment.transaction_amount) * 100);
    if (paidCents !== order.amount_cents || payment.external_reference !== reference(order)) {
      console.error(`[aluguel] Pagamento ${payment.id} NÃO confere com o pedido #${order.id}; ignorado.`);
      await logs.ownerLog(client, embeds.error(`Pagamento \`${payment.id}\` aprovado, mas **valor/referência não conferem** com o pedido #${order.id}. Nada foi creditado.`, '⚠️ Pagamento divergente'));
      return order.status;
    }
    await completeRental(client, order);
    return 'paid';
  }
  if (payment.status === 'cancelled' || payment.status === 'rejected') {
    await expireRental(client, order, 'cancelled');
    return 'cancelled';
  }
  return 'awaiting_payment';
}

// ---------- Vigias ----------

let polling = false;
async function checkPendingRentals(client) {
  if (polling) return;
  polling = true;
  try {
    for (const order of database.pendingRentalPayments()) {
      try {
        if (order.expires_at && Date.now() > order.expires_at) {
          const status = await syncRental(client, order).catch(() => 'awaiting_payment'); // última conferência
          if (status === 'awaiting_payment') await expireRental(client, order, 'expired');
          continue;
        }
        await syncRental(client, order);
      } catch (err) {
        console.warn(`[aluguel] Erro ao checar pedido #${order.id}: ${err.message}`);
      }
    }
  } finally {
    polling = false;
  }
}

let closing = false;
/** Apaga os canais de aluguel que cumpriram o prazo (termos não aceitos, pago, cancelado, expirado). */
async function closeDueRentals(client) {
  if (closing) return;
  closing = true;
  try {
    for (const order of database.dueRentals()) {
      if (order.status === 'awaiting_terms') {
        database.endRental(order.id, 'expired', Date.now());
        await logs.ownerLog(client, embeds.warning(`**Cliente:** <@${order.user_id}>\nOs termos não foram aceitos a tempo; o canal foi fechado.`, '⌛ Pedido de aluguel expirado'));
      } else if (order.status === 'awaiting_payment') {
        continue; // o vigia de pagamentos cuida
      }
      database.updateRental(order.id, { closed: 1 });
      try {
        const channel = await client.channels.fetch(order.channel_id);
        await channel.delete('Pedido de aluguel encerrado');
      } catch {
        /* já apagado */
      }
    }
  } finally {
    closing = false;
  }
}

function startRentalWatcher(client) {
  setInterval(() => checkPendingRentals(client), config.paymentCheckInterval).unref?.();
  setInterval(() => closeDueRentals(client).catch((err) => console.warn(`[aluguel] ${err.message}`)), 20 * 1000).unref?.();
  console.log(`[aluguel] Vigia de pagamentos iniciado (a cada ${config.paymentCheckInterval / 1000}s).`);
}

module.exports = {
  buildPanel,
  publishPanel,
  refreshPanels,
  termsView,
  pixView,
  paidView,
  openOrder,
  generatePix,
  completeRental,
  expireRental,
  syncRental,
  editOrderMessage,
  closeDueRentals,
  startRentalWatcher,
  dayLabel,
};
