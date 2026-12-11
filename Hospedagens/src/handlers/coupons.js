const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const database = require('../database');
const embeds = require('../utils/embeds');
const { DAY, normalizeCouponCode, parseDiscount, describeDiscount, truncate } = require('../utils/format');
const platform = require('../services/platform');

/**
 * Painel de cupons usado pelo DONO (scope "platform": valem no aluguel) e pelo LOJISTA (scope "hosting": valem nas vitrines dele).
 * customIds: pp:cpn:<scope>:<ação>[:...]
 */

const EPHEMERAL = MessageFlags.Ephemeral;
const unix = (ms) => Math.floor(ms / 1000);
const MAX_COUPONS = 25; // limite do menu de seleção do Discord

const COPY = {
  platform: {
    title: '🎟️ Cupons de aluguel (dono)',
    help: 'Valem no **aluguel de hospedagem**. O cliente digita o código no canal do pedido (botão **Cupom**), antes de aceitar os termos.',
    back: 'pp:adm:refresh',
  },
  hosting: {
    title: '🎟️ Cupons da sua loja',
    help: 'Valem nas **compras das suas vitrines**. O comprador usa o botão **🎟️ Cupom** dentro do carrinho e o Pix é refeito com o novo valor.',
    back: 'pp:own:refresh',
  },
};

// ---------- Visões ----------

function couponLine(c) {
  const state = !c.active ? '⏸️' : c.expires_at && c.expires_at <= Date.now() ? '⌛' : c.max_uses !== null && c.uses >= c.max_uses ? '🚫' : '🟢';
  const uses = c.max_uses !== null ? `${c.uses}/${c.max_uses} usos` : `${c.uses} uso${c.uses === 1 ? '' : 's'}`;
  const until = c.expires_at ? ` • até <t:${unix(c.expires_at)}:d>` : '';
  return `${state} \`${c.code}\` — **${describeDiscount(c.kind, c.value)}** • ${uses}${until}`;
}

function listView(scope, ownerId, note) {
  const list = database.listCoupons(scope, ownerId);
  const embed = embeds
    .brand()
    .setTitle(COPY[scope].title)
    .setDescription(
      [
        COPY[scope].help,
        '',
        list.length ? truncate(list.map(couponLine).join('\n'), 3000) : '*Nenhum cupom criado ainda. Clique em **Criar cupom**.*',
        '',
        '🟢 ativo • ⏸️ pausado • ⌛ vencido • 🚫 esgotado\nCada pessoa só pode usar cada cupom **uma vez**. O valor final nunca fica abaixo de **R$ 1,00**.',
      ].join('\n')
    );
  const btn = (action, label, emoji, style, disabled = false) =>
    new ButtonBuilder().setCustomId(`pp:cpn:${scope}:${action}`).setLabel(label).setEmoji(emoji).setStyle(style).setDisabled(disabled);
  return {
    content: note || null,
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        btn('create', 'Criar cupom', '➕', ButtonStyle.Success, list.length >= MAX_COUPONS),
        btn('toggle', 'Ativar/Pausar', '⏯️', ButtonStyle.Primary, !list.length),
        btn('delete', 'Excluir', '🗑️', ButtonStyle.Danger, !list.length),
        new ButtonBuilder().setCustomId(COPY[scope].back).setLabel('Voltar').setEmoji('↩️').setStyle(ButtonStyle.Secondary)
      ),
    ],
  };
}

function pickView(scope, ownerId, action) {
  const list = database.listCoupons(scope, ownerId).slice(0, MAX_COUPONS);
  const label = action === 'toggle' ? '⏯️ Qual cupom ativar/pausar?' : '🗑️ Qual cupom excluir?';
  return {
    content: null,
    embeds: [embeds.brand().setTitle(label).setDescription(action === 'delete' ? 'O cupom será apagado. Pedidos que já o usaram continuam com o desconto.' : 'Escolha no menu abaixo.')],
    components: [
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`pp:cpn:${scope}:pick:${action}`)
          .setPlaceholder(label)
          .addOptions(
            list.map((c) => ({
              label: c.code,
              description: truncate(`${describeDiscount(c.kind, c.value)} • ${c.active ? 'ativo' : 'pausado'}`, 100),
              value: String(c.id),
            }))
          )
      ),
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`pp:cpn:${scope}:open`).setLabel('Voltar').setEmoji('↩️').setStyle(ButtonStyle.Secondary)),
    ],
  };
}

const field = (id, label, { required = true, placeholder, max = 30 } = {}) => {
  const t = new TextInputBuilder().setCustomId(id).setLabel(label.slice(0, 45)).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(max);
  if (placeholder) t.setPlaceholder(placeholder.slice(0, 100));
  return new ActionRowBuilder().addComponents(t);
};

function createModal(scope) {
  return new ModalBuilder()
    .setCustomId(`pp:cpn:${scope}:m:create`)
    .setTitle('Criar cupom de desconto')
    .addComponents(
      field('code', 'Código (letras e números)', { placeholder: 'Ex.: PROMO10', max: 20 }),
      field('discount', 'Desconto: 10% ou valor em R$', { placeholder: 'Ex.: 10% ou 5,00', max: 15 }),
      field('uses', 'Limite de usos (vazio = ilimitado)', { required: false, placeholder: 'Ex.: 50', max: 6 }),
      field('days', 'Validade em dias (vazio = sem validade)', { required: false, placeholder: 'Ex.: 7', max: 4 })
    );
}

// ---------- Permissão ----------

/** Dono (scope platform) ou lojista ativo deste servidor (scope hosting). Retorna { ownerId } ou null (já respondeu). */
async function authorize(interaction, scope) {
  if (scope === 'platform') {
    if (platform.isOwner(interaction.user.id)) return { ownerId: '' };
    await interaction.reply({ embeds: [embeds.error('Apenas o dono da plataforma pode usar este painel.')], flags: EPHEMERAL }).catch(() => {});
    return null;
  }
  if (scope === 'hosting') {
    const h = database.getHostingByGuild(interaction.guildId);
    if (!h || h.user_id !== interaction.user.id) {
      await interaction.reply({ embeds: [embeds.error('Este painel é só do lojista que hospedou o bot neste servidor.')], flags: EPHEMERAL }).catch(() => {});
      return null;
    }
    if (!database.isActive(h)) {
      await interaction.reply({ embeds: [embeds.error('Sua hospedagem está **expirada ou bloqueada**. Renove para continuar.', '🔒 Indisponível')], flags: EPHEMERAL }).catch(() => {});
      return null;
    }
    return { ownerId: h.user_id };
  }
  return null;
}

/** Atualiza a mensagem do painel (botão/menu/modal-de-botão) ou responde, se não houver mensagem para atualizar. */
const show = (interaction, view) => (interaction.isFromMessage?.() || interaction.isMessageComponent?.() ? interaction.update(view) : interaction.reply({ ...view, flags: EPHEMERAL }));

// ---------- Roteador ----------

async function route(interaction) {
  const [, , scope, action, extra] = interaction.customId.split(':');
  if (!COPY[scope]) return;
  const auth = await authorize(interaction, scope);
  if (!auth) return;
  const { ownerId } = auth;

  if (interaction.isButton()) {
    if (action === 'open') return interaction.update(listView(scope, ownerId));
    if (action === 'create') {
      if (database.countCoupons(scope, ownerId) >= MAX_COUPONS) {
        return interaction.reply({ embeds: [embeds.error(`Limite de ${MAX_COUPONS} cupons atingido. Exclua algum para criar outro.`)], flags: EPHEMERAL });
      }
      return interaction.showModal(createModal(scope));
    }
    if (action === 'toggle' || action === 'delete') return interaction.update(pickView(scope, ownerId, action));
    return;
  }

  if (interaction.isStringSelectMenu() && action === 'pick') {
    const coupon = database.getCoupon(Number(interaction.values[0]));
    if (!coupon || coupon.scope !== scope || coupon.owner_id !== ownerId) {
      return interaction.update({ ...listView(scope, ownerId), content: '❌ Cupom não encontrado.' });
    }
    if (extra === 'delete') {
      database.deleteCoupon(coupon.id);
      return interaction.update(listView(scope, ownerId, `🗑️ Cupom \`${coupon.code}\` excluído.`));
    }
    database.setCouponActive(coupon.id, !coupon.active);
    return interaction.update(listView(scope, ownerId, coupon.active ? `⏸️ Cupom \`${coupon.code}\` **pausado**.` : `🟢 Cupom \`${coupon.code}\` **ativado**.`));
  }

  if (interaction.isModalSubmit() && action === 'm' && extra === 'create') {
    const fail = (text) => interaction.reply({ embeds: [embeds.error(text, '🎟️ Cupom não criado')], flags: EPHEMERAL });
    const code = normalizeCouponCode(interaction.fields.getTextInputValue('code'));
    const discount = parseDiscount(interaction.fields.getTextInputValue('discount'));
    const usesRaw = interaction.fields.getTextInputValue('uses').trim();
    const daysRaw = interaction.fields.getTextInputValue('days').trim();

    if (!code) return fail('Código inválido. Use de 3 a 20 caracteres: letras, números, `_` ou `-` (sem espaços).');
    if (!discount) return fail('Desconto inválido. Use uma porcentagem de **1% a 95%** (ex.: `10%`) ou um valor em reais (ex.: `5,00`).');
    let maxUses = null;
    if (usesRaw) {
      maxUses = Number(usesRaw);
      if (!/^\d{1,6}$/.test(usesRaw) || maxUses < 1) return fail('Limite de usos inválido. Informe um número inteiro maior que zero ou deixe **vazio**.');
    }
    let expiresAt = null;
    if (daysRaw) {
      const days = Number(daysRaw);
      if (!/^\d{1,4}$/.test(daysRaw) || days < 1 || days > 3650) return fail('Validade inválida. Informe os dias (1 a 3650) ou deixe **vazio**.');
      expiresAt = Date.now() + days * DAY;
    }
    if (database.countCoupons(scope, ownerId) >= MAX_COUPONS) return fail(`Limite de ${MAX_COUPONS} cupons atingido.`);

    const created = database.createCoupon({ scope, ownerId, code, kind: discount.kind, value: discount.value, maxUses, expiresAt });
    if (!created.ok) return fail(`Já existe um cupom com o código \`${code}\`.`);
    return show(interaction, listView(scope, ownerId, `✅ Cupom \`${code}\` criado: **${describeDiscount(discount.kind, discount.value)}** de desconto.`));
  }
}

module.exports = { route, listView };
