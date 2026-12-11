const { ChannelType, PermissionFlagsBits } = require('discord.js');
const database = require('../database');

const BOT_ALLOW = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.ManageChannels,
];

// carts.js usa este módulo; carregamos sob demanda para evitar import circular
const carts = () => require('./carts');
const showcases = () => require('./showcases');

const aliveChannel = (guild, id) => (id ? guild.channels.fetch(id).catch(() => null) : Promise.resolve(null));

/**
 * Cria o que estiver faltando: categoria da loja (+ canal de vitrines), canal privado de logs do lojista
 * e categoria dedicada aos carrinhos. Idempotente: o que já existe é mantido.
 * Retorna a lista do que foi criado.
 */
async function ensureStructure(guild, userId, { reason = 'Estrutura da hospedagem' } = {}) {
  const me = guild.members.me;
  const everyone = guild.roles.everyone.id;
  const merchant = await guild.members.fetch(userId).catch(() => null);
  const created = [];
  const botAccess = { id: me.id, allow: BOT_ALLOW };
  const save = (fields) => database.updateHosting(userId, fields);
  const current = () => database.getHosting(userId);

  // 🏪 Categoria da loja
  let shopCategory = await aliveChannel(guild, current().shop_category);
  if (!shopCategory) {
    shopCategory = await guild.channels.create({
      name: '🏪 LOJA',
      type: ChannelType.GuildCategory,
      permissionOverwrites: [{ id: everyone, allow: [PermissionFlagsBits.ViewChannel] }, botAccess],
      reason,
    });
    save({ shopCategory: shopCategory.id });
    created.push(`categoria ${shopCategory.name}`);
  }

  // 🛍️ Canal público para publicar as vitrines (somente leitura)
  const shopChannel = await aliveChannel(guild, current().shop_channel);
  if (!shopChannel) {
    const channel = await guild.channels.create({
      name: '🛍️-vitrines',
      type: ChannelType.GuildText,
      parent: shopCategory.id,
      topic: 'Vitrines da loja. Clique no botão para abrir o seu carrinho privado.',
      permissionOverwrites: [
        { id: everyone, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
        botAccess,
      ],
      reason,
    });
    save({ shopChannel: channel.id });
    created.push(`canal ${channel.name}`);
  }

  // 📋 Canal privado de logs (só o lojista e o bot)
  const logChannel = await aliveChannel(guild, current().log_channel);
  if (!logChannel) {
    const overwrites = [{ id: everyone, deny: [PermissionFlagsBits.ViewChannel] }, botAccess];
    if (merchant) {
      overwrites.push({
        id: merchant.id,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
        deny: [PermissionFlagsBits.SendMessages],
      });
    }
    const channel = await guild.channels.create({
      name: '📋-logs-lojista',
      type: ChannelType.GuildText,
      parent: shopCategory.id,
      topic: 'Logs privados da sua loja em tempo real: carrinhos, Pix, pagamentos e estoque.',
      permissionOverwrites: overwrites,
      reason,
    });
    save({ logChannel: channel.id });
    created.push(`canal ${channel.name}`);
  }

  // 🛒 Categoria dedicada aos carrinhos (privada)
  const cartCategory = await aliveChannel(guild, current().cart_category);
  if (!cartCategory) {
    const category = await guild.channels.create({
      name: '🛒 CARRINHOS',
      type: ChannelType.GuildCategory,
      permissionOverwrites: [{ id: everyone, deny: [PermissionFlagsBits.ViewChannel] }, botAccess],
      reason,
    });
    save({ cartCategory: category.id });
    created.push(`categoria ${category.name}`);
  }

  return { created, hosting: current() };
}

/** Situação da estrutura (para o painel do lojista). */
async function inspect(guild, hosting) {
  const [shop, shopChannel, log, cart] = await Promise.all([
    aliveChannel(guild, hosting.shop_category),
    aliveChannel(guild, hosting.shop_channel),
    aliveChannel(guild, hosting.log_channel),
    aliveChannel(guild, hosting.cart_category),
  ]);
  return { shop, shopChannel, log, cart, ok: Boolean(shop && shopChannel && log && cart) };
}

/**
 * Apaga SOMENTE o que o bot criou (categorias, canal de vitrines, logs e carrinhos) e reconstrói.
 * Vitrines, estoque, token e dias permanecem.
 */
async function resetStructure(client, guild, userId) {
  let hosting = database.getHosting(userId);
  const deleted = [];
  const del = async (channel, label) => {
    if (!channel) return;
    try {
      await channel.delete('Reconstrução da estrutura pelo lojista');
      deleted.push(label);
    } catch {
      /* já apagado */
    }
  };

  // 1) Carrinhos abertos: libera estoque, cancela Pix pendente e apaga o canal
  for (const cart of database.openCartsOfHosting(userId).filter((c) => c.guild_id === guild.id)) {
    if (cart.status === 'awaiting_payment') await carts().cancelCart(client, cart, 'cancelled', { deleteNow: true, reason: 'Estrutura reconstruída pelo lojista' }).catch(() => {});
    else {
      database.updateCart(cart.id, { closed: 1 });
      await del(await aliveChannel(guild, cart.channel_id), 'carrinho');
    }
  }

  // 2) Vitrines publicadas no canal que será apagado deixam de existir
  const doomed = new Set([hosting.shop_channel].filter(Boolean));
  for (const s of database.listShowcases(userId)) {
    for (const pub of database.listPublished(s.id)) if (doomed.has(pub.channel_id)) database.deletePublished(pub.message_id);
  }

  // 3) Canais e categorias criados pelo bot
  await del(await aliveChannel(guild, hosting.shop_channel), 'canal de vitrines');
  await del(await aliveChannel(guild, hosting.log_channel), 'canal de logs');
  const cartCategory = await aliveChannel(guild, hosting.cart_category);
  if (cartCategory) {
    for (const child of cartCategory.children.cache.values()) await child.delete('Reconstrução da estrutura').catch(() => {});
  }
  await del(cartCategory, 'categoria de carrinhos');
  await del(await aliveChannel(guild, hosting.shop_category), 'categoria da loja');

  database.updateHosting(userId, { shopCategory: null, shopChannel: null, logChannel: null, cartCategory: null });

  // 4) Reconstrói e atualiza as vitrines que continuam publicadas em outros canais
  const result = await ensureStructure(guild, userId, { reason: 'Estrutura reconstruída pelo lojista' });
  await showcases().refreshAllForHosting(client, userId).catch(() => {});
  hosting = result.hosting;
  return { deleted, created: result.created, hosting };
}

module.exports = { ensureStructure, inspect, resetStructure };
