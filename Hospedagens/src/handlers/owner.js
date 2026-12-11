const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const config = require('../config');
const database = require('../database');
const embeds = require('../utils/embeds');
const { formatBRL, parseBRL, parseStock, parseEmoji, isHttpsUrl, toLines, truncate, formatRemaining } = require('../utils/format');
const { normalizePixKey } = require('../services/pix');
const { encrypt } = require('../services/crypto');
const mercadopago = require('../services/mercadopago');
const showcases = require('../services/showcases');
const structure = require('../services/structure');
const hostingSvc = require('../services/hosting');

const EPHEMERAL = MessageFlags.Ephemeral;
const unix = (ms) => Math.floor(ms / 1000);

const priceText = (cents) => (cents / 100).toFixed(2).replace('.', ',');

// ---------- Painel principal (/paineldono) ----------

async function mainView(guild, userId) {
  const h = database.getHosting(userId);
  const state = database.accessState(h);
  const list = database.listShowcases(userId);
  const struct = await structure.inspect(guild, h);
  const sales = database.salesStats(userId);

  const statusText = { active: '🟢 Ativa', blocked: '⛔ Bloqueada', expired: '🔴 Expirada', none: '⚪ —' }[state];
  const forever = h.expires_at >= database.FOREVER;
  const embed = embeds
    .brand()
    .setTitle('🏪 Painel do Lojista')
    .addFields(
      { name: 'Status', value: statusText, inline: true },
      { name: 'Dias restantes', value: forever ? '♾️ Sem vencimento' : state === 'expired' ? '0' : formatRemaining(h.expires_at - Date.now()), inline: true },
      { name: 'Vencimento', value: h.expires_at > 0 ? (forever ? '♾️' : `<t:${unix(h.expires_at)}:F>`) : '—', inline: true },
      { name: 'Vitrines', value: `${list.filter((s) => s.step === 2).length}/${config.maxShowcasesPerHosting}`, inline: true },
      { name: 'Vendas', value: `${sales.sales} • ${formatBRL(sales.revenue)}`, inline: true },
      { name: 'Pagamento', value: h.mp_token_enc ? '🟢 Mercado Pago (confirmação automática)' : '🟡 Chave Pix (você confirma no carrinho)', inline: true },
      {
        name: 'Estrutura do servidor',
        value: struct.ok
          ? `✅ ${struct.shop} • ${struct.shopChannel} • ${struct.log} • ${struct.cart}`
          : '⚠️ Incompleta — clique em **Sincronizar** para recriar o que falta',
      }
    );
  if (state === 'blocked' && h.block_reason) embed.addFields({ name: 'Motivo do bloqueio', value: truncate(h.block_reason, 300) });

  const btn = (id, label, emoji, style = ButtonStyle.Secondary, disabled = false) =>
    new ButtonBuilder().setCustomId(`pp:own:${id}`).setLabel(label).setEmoji(emoji).setStyle(style).setDisabled(disabled);
  const off = state !== 'active';
  const rows = [
    new ActionRowBuilder().addComponents(
      btn('create', 'Criar vitrine', '➕', ButtonStyle.Success, off),
      btn('edit', 'Editar', '✏️', ButtonStyle.Secondary, off || !list.length),
      btn('delete', 'Deletar', '🗑️', ButtonStyle.Danger, off || !list.length),
      btn('send', 'Enviar vitrine', '📤', ButtonStyle.Primary, off || !list.some((s) => s.step === 2))
    ),
    new ActionRowBuilder().addComponents(
      btn('sync', 'Sincronizar', '🔄', ButtonStyle.Secondary, off),
      btn('reset', 'Resetar estrutura', '♻️', ButtonStyle.Danger, off),
      btn('mp', 'Mercado Pago', '💳', ButtonStyle.Secondary, off),
      new ButtonBuilder().setCustomId('pp:cpn:hosting:open').setLabel('Cupons').setEmoji('🎟️').setStyle(ButtonStyle.Primary).setDisabled(off),
      btn('refresh', 'Atualizar', '🔃')
    ),
  ];
  if (off) rows.push(...hostingSvc.renewRow());
  return { content: null, embeds: [embed], components: rows };
}

/** Garante que quem clicou é o lojista desta hospedagem neste servidor. Retorna a hospedagem ou null (já respondeu). */
async function guard(interaction, { needActive = true } = {}) {
  const h = database.getHostingByGuild(interaction.guildId);
  if (!h || h.user_id !== interaction.user.id) {
    await interaction.reply({ embeds: [embeds.error('Este painel é só do lojista que hospedou o bot neste servidor.')], flags: EPHEMERAL }).catch(() => {});
    return null;
  }
  if (needActive && !database.isActive(h)) {
    await interaction.reply({ embeds: [embeds.error('Sua hospedagem está **expirada ou bloqueada**. Renove para continuar.', '🔒 Indisponível')], flags: EPHEMERAL }).catch(() => {});
    return null;
  }
  return h;
}

// ---------- Modais ----------

const field = (id, label, { style = TextInputStyle.Short, required = true, placeholder, value, max = 100 } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label.slice(0, 45)).setStyle(style).setRequired(required).setMaxLength(max);
  if (placeholder) t.setPlaceholder(placeholder.slice(0, 100));
  if (value) t.setValue(String(value).slice(0, max));
  return new ActionRowBuilder().addComponents(t);
};

/** Etapa 1: loja, produto, valor, estoque, descrição. `s` = vitrine existente (edição) ou null. */
function modalStep1(s) {
  return new ModalBuilder()
    .setCustomId(`pp:own:m1:${s ? s.id : 'new'}`)
    .setTitle(s ? 'Editar vitrine • Etapa 1/2' : 'Nova vitrine • Etapa 1/2')
    .addComponents(
      field('shop', 'Nome da loja/vitrine', { value: s?.shop_name, max: 100, placeholder: 'Ex.: Loja do João' }),
      field('product', 'Nome do produto', { value: s?.product_name, max: 100 }),
      field('price', 'Valor (R$)', { value: s ? priceText(s.price_cents) : undefined, placeholder: 'Ex.: 19,90', max: 15 }),
      field('stock', 'Estoque (vazio = infinito)', { required: false, value: s && s.stock_qty !== null ? s.stock_qty : undefined, placeholder: 'Número inteiro ou deixe vazio', max: 6 }),
      field('desc', 'Descrição da vitrine', { style: TextInputStyle.Paragraph, required: false, value: s?.description, max: 1500 })
    );
}

/** Etapa 2: Pix, imagem, botão e conteúdo de entrega. */
function modalStep2(s) {
  const limited = s.stock_qty !== null;
  const queue = limited ? database.queueLines(s.id).join('\n') : '';
  const prefill = limited ? (queue.length <= 3900 ? queue : '') : s.delivery_content;
  const hasQueue = limited && database.queueCounts(s.id).available > 0;
  return new ModalBuilder()
    .setCustomId(`pp:own:m2:${s.id}`)
    .setTitle('Vitrine • Etapa 2/2')
    .addComponents(
      field('pix', 'Sua chave Pix', { required: false, value: s.pix_key, placeholder: 'CPF, e-mail, +55... ou chave aleatória', max: 100 }),
      field('image', 'URL da imagem/banner (https)', { required: false, value: s.image_url, max: 500 }),
      field('label', 'Texto do botão de compra', { required: false, value: s.button_label, placeholder: 'Comprar', max: 80 }),
      field('emoji', 'Emoji do botão', { required: false, value: s.button_emoji, placeholder: '🛒', max: 40 }),
      field('delivery', limited ? 'Itens de entrega (1 por linha)' : 'Conteúdo entregue ao comprador', {
        style: TextInputStyle.Paragraph,
        required: !hasQueue,
        value: prefill,
        placeholder: hasQueue && !prefill ? 'Deixe vazio para manter a fila atual; preencher substitui a fila' : undefined,
        max: 4000,
      })
    );
}

// ---------- Seletores ----------

function showcaseSelect(customId, placeholder, list) {
  return new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(placeholder)
    .addOptions(
      list.slice(0, 25).map((s) => ({
        label: truncate(`#${s.id} • ${s.shop_name}`, 100),
        description: truncate(`${s.product_name} • ${formatBRL(s.price_cents)}${s.step === 1 ? ' • rascunho' : ''}`, 100),
        value: String(s.id),
      }))
    );
}

const backRow = () => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('pp:own:refresh').setLabel('Voltar').setEmoji('↩️').setStyle(ButtonStyle.Secondary));

// ---------- Botões ----------

async function onButton(interaction) {
  const parts = interaction.customId.split(':');
  const action = parts[2];

  if (action === 'refresh') {
    const h = await guard(interaction, { needActive: false });
    if (!h) return;
    return interaction.update(await mainView(interaction.guild, h.user_id));
  }

  const h = await guard(interaction);
  if (!h) return;
  const userId = h.user_id;
  const client = interaction.client;

  if (action === 'create') {
    if (database.countShowcases(userId) >= config.maxShowcasesPerHosting) {
      return interaction.reply({ embeds: [embeds.error(`Limite de ${config.maxShowcasesPerHosting} vitrines atingido.`)], flags: EPHEMERAL });
    }
    return interaction.showModal(modalStep1(null));
  }

  if (action === 'edit' || action === 'delete' || action === 'send') {
    const list = database.listShowcases(userId, { onlyComplete: action === 'send' });
    if (!list.length) return interaction.reply({ embeds: [embeds.info('Você ainda não tem vitrines.')], flags: EPHEMERAL });
    const placeholder = { edit: '✏️ Qual vitrine editar?', delete: '🗑️ Qual vitrine deletar?', send: '📤 Qual vitrine enviar?' }[action];
    return interaction.update({
      embeds: [embeds.brand().setTitle(placeholder).setDescription('Escolha no menu abaixo.')],
      components: [new ActionRowBuilder().addComponents(showcaseSelect(`pp:own:sel:${action}`, placeholder, list)), backRow()],
    });
  }

  if (action === 'next') {
    const s = database.getShowcase(Number(parts[3]));
    if (!s || s.hosting_user_id !== userId) return interaction.reply({ embeds: [embeds.error('Vitrine não encontrada.')], flags: EPHEMERAL });
    return interaction.showModal(modalStep2(s));
  }

  if (action === 'delok') {
    const s = database.getShowcase(Number(parts[3]));
    if (!s || s.hosting_user_id !== userId) return interaction.update({ embeds: [embeds.error('Vitrine não encontrada.')], components: [] });
    await interaction.update({ embeds: [embeds.info('Deletando...', '⏳')], components: [] });
    await showcases.unpublishAll(client, s.id);
    database.deleteShowcase(s.id);
    return interaction.editReply({ ...(await mainView(interaction.guild, userId)), content: `🗑️ Vitrine **${s.shop_name}** deletada.` });
  }

  if (action === 'sync') {
    await interaction.deferUpdate();
    const result = await structure.ensureStructure(interaction.guild, userId, { reason: 'Sincronização pelo lojista' }).catch((err) => ({ error: err }));
    const updated = await showcases.refreshAllForHosting(client, userId).catch(() => 0);
    const note = result.error
      ? `⚠️ Não consegui recriar a estrutura (${truncate(result.error.message, 120)}). Confira se tenho **Gerenciar canais**.`
      : result.created.length
        ? `✅ Recriado: ${result.created.join(', ')}.`
        : '✅ Estrutura completa.';
    return interaction.editReply({ ...(await mainView(interaction.guild, userId)), content: `🔄 ${note}\nVitrines atualizadas: **${updated}**.` });
  }

  if (action === 'reset') {
    return interaction.update({
      embeds: [
        embeds.error(
          '**Tem certeza?** Isso apaga **somente o que o bot criou**: categoria da loja, canal de vitrines, canal de logs, categoria e canais de carrinhos — e recria tudo do zero.\n\n' +
            '• Carrinhos abertos são cancelados (estoque liberado)\n• Vitrines publicadas no canal de vitrines precisam ser enviadas de novo\n• **Mantém:** suas vitrines, estoque, Mercado Pago e dias',
          '♻️ Resetar estrutura'
        ),
      ],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('pp:own:resetok').setLabel('Sim, reconstruir').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('pp:own:refresh').setLabel('Cancelar').setStyle(ButtonStyle.Secondary)
        ),
      ],
    });
  }

  if (action === 'resetok') {
    await interaction.update({ embeds: [embeds.info('Reconstruindo a estrutura...', '⏳ Resetando')], components: [] });
    try {
      const r = await structure.resetStructure(client, interaction.guild, userId);
      return interaction.editReply({ ...(await mainView(interaction.guild, userId)), content: `♻️ Estrutura reconstruída. Apagado: ${r.deleted.length} item(ns) • Criado: ${r.created.join(', ') || '—'}.` });
    } catch (err) {
      console.error(`[estrutura] Falha no reset (${interaction.guildId}):`, err);
      return interaction.editReply({ ...(await mainView(interaction.guild, userId)), content: '❌ Algo falhou durante o reset. Clique em **Sincronizar** para recriar o que faltar.' });
    }
  }

  if (action === 'mp') {
    return interaction.showModal(
      new ModalBuilder()
        .setCustomId('pp:own:mpm')
        .setTitle('Mercado Pago do lojista')
        .addComponents(field('token', 'Access Token de PRODUÇÃO (vazio = remover)', { required: false, placeholder: 'APP_USR-...', max: 300 }))
    );
  }
}

// ---------- Selects ----------

async function onSelect(interaction) {
  const action = interaction.customId.split(':')[3];
  const h = await guard(interaction);
  if (!h) return;
  const s = database.getShowcase(Number(interaction.values[0]));
  if (!s || s.hosting_user_id !== h.user_id) return interaction.reply({ embeds: [embeds.error('Vitrine não encontrada.')], flags: EPHEMERAL });

  if (action === 'edit') return interaction.showModal(modalStep1(s));

  if (action === 'delete') {
    return interaction.update({
      embeds: [embeds.error(`Deletar **${s.shop_name}** (${s.product_name})? As mensagens publicadas serão apagadas e o estoque perdido.`, '🗑️ Deletar vitrine')],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`pp:own:delok:${s.id}`).setLabel('Sim, deletar').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('pp:own:refresh').setLabel('Cancelar').setStyle(ButtonStyle.Secondary)
        ),
      ],
    });
  }

  if (action === 'send') {
    return interaction.update({
      embeds: [embeds.brand().setTitle('📤 Em qual canal enviar?').setDescription(`Vitrine: **${s.shop_name}**\nEscolha o canal no menu abaixo. A mensagem se atualiza sozinha.`)],
      components: [
        new ActionRowBuilder().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(`pp:own:ch:${s.id}`)
            .setPlaceholder('#canal')
            .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        ),
        backRow(),
      ],
    });
  }
}

async function onChannelSelect(interaction) {
  const h = await guard(interaction);
  if (!h) return;
  const s = database.getShowcase(Number(interaction.customId.split(':')[3]));
  if (!s || s.hosting_user_id !== h.user_id || s.step !== 2) return interaction.reply({ embeds: [embeds.error('Vitrine não encontrada.')], flags: EPHEMERAL });

  const channel = interaction.channels.first();
  const perms = channel.permissionsFor(interaction.guild.members.me);
  if (!perms || !perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
    return interaction.reply({ embeds: [embeds.error(`Preciso das permissões **Ver canal**, **Enviar mensagens** e **Inserir links** em ${channel}.`)], flags: EPHEMERAL });
  }
  await interaction.deferUpdate();
  await showcases.publish(s, channel);
  return interaction.editReply({ ...(await mainView(interaction.guild, h.user_id)), content: `📤 Vitrine **${s.shop_name}** publicada em ${channel}.` });
}

// ---------- Modais ----------

async function onModal(interaction) {
  const parts = interaction.customId.split(':');
  const action = parts[2];
  const h = await guard(interaction);
  if (!h) return;
  const userId = h.user_id;
  const client = interaction.client;
  const fail = (text) => interaction.reply({ embeds: [embeds.error(text)], flags: EPHEMERAL });

  // ----- Mercado Pago -----
  if (action === 'mpm') {
    const token = interaction.fields.getTextInputValue('token').trim();
    if (!token) {
      database.updateHosting(userId, { mpTokenEnc: null });
      return interaction.reply({ embeds: [embeds.warning('Mercado Pago desconectado. As vendas passam a usar a **chave Pix** das vitrines (você confirma no carrinho).')], flags: EPHEMERAL });
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    try {
      const account = await mercadopago.validateToken(token);
      database.updateHosting(userId, { mpTokenEnc: encrypt(token) });
      return interaction.editReply({ embeds: [embeds.success(`Conectado à conta **${account.nickname}**. O dinheiro cai direto nela e a entrega é **automática**. Token guardado criptografado.`, '💳 Mercado Pago conectado')] });
    } catch {
      return interaction.editReply({ embeds: [embeds.error('Token inválido. Use o **Access Token de produção** (começa com `APP_USR-`).')] });
    }
  }

  // ----- Etapa 1 -----
  if (action === 'm1') {
    const isNew = parts[3] === 'new';
    const shopName = interaction.fields.getTextInputValue('shop').trim();
    const productName = interaction.fields.getTextInputValue('product').trim();
    const priceCents = parseBRL(interaction.fields.getTextInputValue('price'));
    const stock = parseStock(interaction.fields.getTextInputValue('stock'));
    const description = interaction.fields.getTextInputValue('desc').trim();

    if (!shopName || !productName) return fail('Informe o nome da loja e do produto.');
    if (!priceCents || priceCents < 1 || priceCents > 10000000) return fail('Valor inválido. Use o formato `19,90` (entre R$ 0,01 e R$ 100.000,00).');
    if (!stock) return fail('Estoque inválido: use um número inteiro ou deixe **vazio** para estoque infinito.');

    let s;
    if (isNew) {
      if (database.countShowcases(userId) >= config.maxShowcasesPerHosting) return fail(`Limite de ${config.maxShowcasesPerHosting} vitrines atingido.`);
      s = database.createShowcase(userId, { shopName, productName, priceCents, stockQty: stock.qty, description });
    } else {
      s = database.getShowcase(Number(parts[3]));
      if (!s || s.hosting_user_id !== userId) return fail('Vitrine não encontrada.');
      database.updateShowcase(s.id, { shopName, productName, priceCents, stockQty: stock.qty, description });
      // Passou de infinito para limitado e ainda não há fila: monta a fila com o texto de entrega atual
      const c = database.queueCounts(s.id);
      if (stock.qty !== null && c.available + c.reserved + c.sold === 0 && s.delivery_content) database.replaceQueue(s.id, toLines(s.delivery_content));
      s = database.getShowcase(s.id);
      await showcases.refreshShowcase(client, s.id).catch(() => {});
    }

    const next = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`pp:own:next:${s.id}`).setLabel(s.step === 1 ? 'Continuar → Etapa 2' : 'Editar etapa 2 (Pix, imagem, botão, entrega)').setEmoji('➡️').setStyle(ButtonStyle.Primary)
    );
    return interaction.reply({
      embeds: [embeds.success(`**${s.shop_name}** • ${s.product_name} • ${formatBRL(s.price_cents)} • estoque ${s.stock_qty === null ? '♾️ infinito' : s.stock_qty}\n${s.step === 1 ? 'Etapa 1 salva. Clique para concluir a **etapa 2**.' : 'Alterações salvas e vitrines publicadas já atualizadas.'}`, s.step === 1 ? '✅ Etapa 1/2' : '✅ Vitrine atualizada')],
      components: [next],
      flags: EPHEMERAL,
    });
  }

  // ----- Etapa 2 -----
  if (action === 'm2') {
    const s = database.getShowcase(Number(parts[3]));
    if (!s || s.hosting_user_id !== userId) return fail('Vitrine não encontrada.');

    const pixRaw = interaction.fields.getTextInputValue('pix').trim();
    const image = interaction.fields.getTextInputValue('image').trim();
    const label = interaction.fields.getTextInputValue('label').trim();
    const emojiRaw = interaction.fields.getTextInputValue('emoji').trim();
    const delivery = interaction.fields.getTextInputValue('delivery').trim();

    const pixKey = pixRaw ? normalizePixKey(pixRaw) : null;
    if (pixRaw && !pixKey) return fail('Chave Pix inválida. Use CPF/CNPJ (só números), e-mail, telefone com `+55...` ou chave aleatória.');
    if (!pixKey && !h.mp_token_enc) return fail('Informe sua **chave Pix** (ou conecte o Mercado Pago em **💳 Mercado Pago** no painel).');
    if (image && !isHttpsUrl(image)) return fail('A imagem precisa ser uma URL `https://`.');
    const emoji = emojiRaw ? parseEmoji(emojiRaw) : null;
    if (emojiRaw && !emoji) return fail('Emoji inválido. Use um único emoji (ex.: 🛒) ou um emoji personalizado do servidor.');

    const limited = s.stock_qty !== null;
    const hasQueue = limited && database.queueCounts(s.id).available > 0;
    if (!delivery && !hasQueue) return fail('Informe o conteúdo de entrega.');

    database.updateShowcase(s.id, {
      pixKey,
      imageUrl: image || null,
      buttonLabel: label || null,
      buttonEmoji: emoji,
      ...(delivery ? { deliveryContent: delivery } : {}),
      step: 2,
    });
    let queueNote = '';
    if (limited && delivery) {
      const lines = toLines(delivery);
      database.replaceQueue(s.id, lines);
      if (lines.length !== s.stock_qty) {
        queueNote = `\n⚠️ Estoque definido: **${s.stock_qty}** • itens na fila: **${lines.length}**. Vende-se o **menor** dos dois. Ajuste um deles para igualar.`;
      }
    }
    await showcases.refreshShowcase(client, s.id).catch(() => {});
    const fresh = database.getShowcase(s.id);
    const avail = database.availability(fresh);
    return interaction.reply({
      embeds: [embeds.success(`Vitrine **${fresh.shop_name}** pronta! Estoque à venda: ${avail.infinite ? '♾️ infinito' : avail.left}.${queueNote}\nUse **📤 Enviar vitrine** no \`/paineldono\` para publicar.`, '✅ Etapa 2/2 • Vitrine salva')],
      flags: EPHEMERAL,
    });
  }
}

module.exports = { mainView, onButton, onSelect, onChannelSelect, onModal };
