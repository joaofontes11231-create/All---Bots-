// src/commands/painelproduto.js
// Painel de 1 produto + botão Comprar (Pix Mercado Pago). discord.js v14, Node 18+.
// Uso: /painelproduto titulo valor descricao [imagem] [emoji] [cor] [botao] [cargo] [entrega] [categoria]
// Ao clicar em Comprar, cria um canal privado de carrinho na categoria escolhida (Pix dentro do canal).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  ChannelType,
} = require('discord.js');

const platform = require('../services/platform');
const logs = require('../services/logs');
const embedsUtil = require('../utils/embeds');

// Mesma pasta do banco principal (no Railway/Docker: o volume montado em /app/data)
const DB_FILE = path.join(process.env.PHYMANTS_DATA_DIR || path.join(process.cwd(), 'data'), 'painel-produtos.json');
const EPHEMERAL = 64;
const CUSTOM_EMOJI = /^<a?:\w{2,32}:\d{17,20}>$/;
const UNICODE_EMOJI = /^\p{Extended_Pictographic}/u;

// ---------- armazenamento simples em JSON ----------
function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return { produtos: d.produtos || {}, pagamentos: d.pagamentos || {} };
  } catch {
    return { produtos: {}, pagamentos: {} };
  }
}
function saveDb(db) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

// ---------- Mercado Pago ----------
// Token: o do painel (/admin token) vale mais; se não houver, usa o do .env (MP_ACCESS_TOKEN).
function getToken() {
  try {
    const t = platform.platformToken();
    if (t) return String(t).trim();
  } catch {
    /* cai para o .env */
  }
  return String(
    process.env.MP_ACCESS_TOKEN ||
      process.env.MERCADOPAGO_ACCESS_TOKEN ||
      process.env.MERCADO_PAGO_TOKEN ||
      process.env.MP_TOKEN ||
      ''
  ).trim();
}

// Último erro do painel (aparece no comando +Sistema)
const estado = { ultimoErro: null, ultimoErroEm: null, ultimoAviso: 0 };
function registrarErro(err) {
  estado.ultimoErro = err.message || String(err);
  estado.ultimoErroEm = Date.now();
}

/** Texto claro do erro devolvido pelo Mercado Pago. */
function descreverErroMP(status, json) {
  const causas = Array.isArray(json?.cause) ? json.cause.map((c) => `${c.code}: ${c.description}`).join(' | ') : '';
  const base = json?.message || json?.error || '';
  return [base, causas].filter(Boolean).join(' — ') || JSON.stringify(json).slice(0, 300) || `HTTP ${status}`;
}

async function mpRequest(method, url, body, extraHeaders = {}) {
  const token = getToken();
  if (!token) {
    throw new Error('Token do Mercado Pago não encontrado (defina MP_ACCESS_TOKEN no .env ou use /admin token).');
  }
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new Error(`Sem conexão com o Mercado Pago (${e.cause?.code || e.name}: ${e.message}).`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Mercado Pago ${res.status}: ${descreverErroMP(res.status, json)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Sem notification_url de propósito: o pagamento é conferido por consulta (polling).
function criarPix({ valor, descricao, referencia }) {
  const expira = new Date(Date.now() + 30 * 60_000);
  // O Mercado Pago exige data com fuso: usamos o horário de Brasília (-03:00)
  const brt = new Date(expira.getTime() - 3 * 3600_000).toISOString().replace('Z', '-03:00');
  return mpRequest(
    'POST',
    'https://api.mercadopago.com/v1/payments',
    {
      transaction_amount: Number(valor.toFixed(2)),
      description: String(descricao).slice(0, 200),
      payment_method_id: 'pix',
      external_reference: referencia,
      date_of_expiration: brt,
      payer: { email: process.env.PAYER_EMAIL || 'cliente@phymants.com' },
    },
    { 'X-Idempotency-Key': crypto.randomUUID() }
  );
}

function buscarPagamento(id) {
  return mpRequest('GET', `https://api.mercadopago.com/v1/payments/${id}`);
}

// ---------- helpers ----------
const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const urlValida = (u) => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};
const emojiValido = (e) => CUSTOM_EMOJI.test(e) || UNICODE_EMOJI.test(e);

function parseCor(c) {
  if (!c) return 0x5865f2;
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  return m ? parseInt(m[1], 16) : null;
}

// ---------- entrega ----------
let clientRef = null;
const pendentesIx = new Map(); // paymentId -> interaction (para atualizar a resposta do comprador)
const MAX_IDADE = 2 * 3600_000; // para de vigiar Pix com mais de 2h
const EXPIRA_CARRINHO = 35 * 60_000; // carrinho sem pagamento é apagado (o Pix vence em 30 min)
const FECHAR_APOS_ENTREGA = Number(process.env.PP_CLOSE_MINUTES || 5) * 60_000; // canal fica aberto após a entrega

/** Apaga o canal do carrinho e marca como fechado. */
async function fecharCarrinho(id, motivo) {
  const fresh = loadDb();
  const pg = fresh.pagamentos[id];
  if (!pg || pg.fechado) return;
  pg.fechado = true;
  saveDb(fresh);
  if (!pg.canalId || !clientRef) return;
  try {
    const canal = await clientRef.channels.fetch(pg.canalId);
    await canal.delete(motivo || 'Carrinho encerrado');
  } catch {
    /* canal já apagado */
  }
}

/** Cria o canal privado do carrinho na categoria do painel. */
async function criarCanalCarrinho(interaction, prod) {
  const guild = interaction.guild;
  const nome = `carrinho-${interaction.user.username}`.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 90) || 'carrinho';
  const perms = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: interaction.user.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles],
    },
    {
      id: guild.members.me.id,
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
  const base = { name: nome, type: ChannelType.GuildText, topic: `Carrinho de ${interaction.user.tag} • ${prod.titulo}`, permissionOverwrites: perms };
  if (prod.categoriaId) {
    try {
      return await guild.channels.create({ ...base, parent: prod.categoriaId });
    } catch (e) {
      console.warn(`[painelproduto] Categoria ${prod.categoriaId} indisponível (${e.message}); criando fora de categoria.`);
    }
  }
  return guild.channels.create(base);
}

async function finalizar(paymentId) {
  const db = loadDb();
  const pg = db.pagamentos[paymentId];
  if (!pg || pg.entregue) return false;

  const p = await buscarPagamento(paymentId);
  if (p.status !== 'approved') return false;

  // marca antes de entregar para evitar entrega dupla
  pg.entregue = true;
  pg.entregueEm = Date.now();
  if (pg.canalId) pg.fecharEm = Date.now() + FECHAR_APOS_ENTREGA;
  saveDb(db);

  const prod = db.produtos[pg.produtoId];
  const erros = [];

  if (prod?.cargoId && pg.guildId && clientRef) {
    try {
      const guild = await clientRef.guilds.fetch(pg.guildId);
      const member = await guild.members.fetch(pg.userId);
      await member.roles.add(prod.cargoId);
    } catch {
      erros.push('Não consegui dar o cargo (verifique se o cargo do bot está acima dele).');
    }
  }

  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle('✅ Pagamento aprovado!')
    .setDescription(
      [
        `Produto: **${prod?.titulo || 'Produto'}**`,
        prod?.entrega ? `\n${prod.entrega}` : '',
        erros.length ? `\n⚠️ ${erros.join(' ')} Chame o suporte.` : '',
      ].join('')
    );

  let avisou = false;
  if (pg.canalId && clientRef) {
    try {
      const canal = await clientRef.channels.fetch(pg.canalId);
      if (pg.mensagemId) {
        const msg = await canal.messages.fetch(pg.mensagemId).catch(() => null);
        if (msg) await msg.edit({ components: [] }).catch(() => {});
      }
      const fechar = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`pp_close:${paymentId}`).setLabel('Fechar carrinho').setEmoji('🔒').setStyle(ButtonStyle.Secondary)
      );
      await canal.send({
        content: `<@${pg.userId}>`,
        embeds: [embed],
        components: [fechar],
      });
      await canal.send(`🔒 Este canal será apagado automaticamente em ${Math.round(FECHAR_APOS_ENTREGA / 60000)} minuto(s). Copie sua entrega antes!`);
      avisou = true;
    } catch (e) {
      console.warn(`[painelproduto] Não consegui entregar no canal do carrinho: ${e.message}`);
    }
  }
  const ix = pendentesIx.get(String(paymentId));
  if (ix) {
    try {
      await ix.editReply({ embeds: [embed], components: [], files: [] });
      avisou = true;
    } catch {
      /* token da interação pode ter expirado */
    }
  }
  try {
    const user = await clientRef.users.fetch(pg.userId);
    await user.send({ embeds: [embed] });
    avisou = true;
  } catch {
    /* DM fechada */
  }
  if (!avisou) console.warn(`[painelproduto] Pagamento ${paymentId} aprovado mas não consegui avisar o comprador ${pg.userId}.`);
  pendentesIx.delete(String(paymentId));
  return true;
}

/** Vigia global: confere a cada 10s todos os Pix pendentes (sobrevive a reinício do bot). */
function iniciarVigia() {
  let rodando = false;
  setInterval(async () => {
    if (rodando) return;
    rodando = true;
    try {
      const agora = Date.now();
      // fecha carrinhos entregues (após o prazo) e carrinhos sem pagamento que expiraram
      for (const [id, pg] of Object.entries(loadDb().pagamentos)) {
        if (!pg.canalId || pg.fechado) continue;
        if (pg.entregue ? pg.fecharEm && agora >= pg.fecharEm : pg.criadoEm && agora - pg.criadoEm > EXPIRA_CARRINHO) {
          await fecharCarrinho(id, pg.entregue ? 'Carrinho entregue' : 'Carrinho expirado (sem pagamento)');
        }
      }
      for (const [id, pg] of Object.entries(loadDb().pagamentos)) {
        if (pg.entregue || pg.fechado) continue;
        if (pg.criadoEm && agora - pg.criadoEm > MAX_IDADE) continue;
        if (!pg.criadoEm) {
          // pagamentos antigos sem data: começa a contar agora (grava antes, sem sobrescrever o resto)
          const fresh = loadDb();
          if (fresh.pagamentos[id]) fresh.pagamentos[id].criadoEm = agora;
          saveDb(fresh);
        }
        try {
          await finalizar(id);
        } catch (e) {
          registrarErro(e);
          console.error(`[painelproduto] vigia ${id}:`, e.message);
        }
      }
    } catch (e) {
      console.error('[painelproduto] vigia:', e.message);
    } finally {
      rodando = false;
    }
  }, 10_000);
}

/** Avisa o dono (canal de logs/DM) no máximo 1x a cada 10 min quando algo falha ao gerar Pix. */
async function avisarDono(texto) {
  registrarErro(new Error(texto));
  if (!clientRef || Date.now() - estado.ultimoAviso < 10 * 60_000) return;
  estado.ultimoAviso = Date.now();
  try {
    await logs.ownerLog(clientRef, embedsUtil.error(texto, '❌ Painel produto: falha ao gerar Pix'));
  } catch {
    /* sem canal/DM */
  }
}

function resumo() {
  const db = loadDb();
  const pend = Object.values(db.pagamentos).filter((p) => !p.entregue && (!p.criadoEm || Date.now() - p.criadoEm <= MAX_IDADE)).length;
  const entregues = Object.values(db.pagamentos).filter((p) => p.entregue).length;
  return { produtos: Object.keys(db.produtos).length, pendentes: pend, entregues, ...estado };
}

// ---------- comando ----------
const data = new SlashCommandBuilder()
  .setName('painelproduto')
  .setDescription('Cria um painel de venda de 1 produto com botão Comprar')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setDMPermission(false)
  .addStringOption((o) => o.setName('titulo').setDescription('Nome do produto').setMaxLength(100).setRequired(true))
  .addNumberOption((o) => o.setName('valor').setDescription('Valor em R$ (ex: 29.90)').setMinValue(0.01).setRequired(true))
  .addStringOption((o) => o.setName('descricao').setDescription('Descrição do produto').setMaxLength(2000).setRequired(true))
  .addStringOption((o) => o.setName('imagem').setDescription('URL da imagem que aparece no painel'))
  .addStringOption((o) => o.setName('emoji').setDescription('Emoji do painel e do botão (ex: 🛒 ou <:nome:id>)'))
  .addStringOption((o) => o.setName('cor').setDescription('Cor em HEX (ex: #00ff88)'))
  .addStringOption((o) => o.setName('botao').setDescription('Texto do botão (padrão: Comprar)').setMaxLength(80))
  .addRoleOption((o) => o.setName('cargo').setDescription('Cargo entregue após o pagamento'))
  .addStringOption((o) => o.setName('entrega').setDescription('Mensagem/link enviado ao comprador após pagar').setMaxLength(1500))
  .addChannelOption((o) =>
    o
      .setName('categoria')
      .setDescription('Categoria onde os carrinhos serão criados (padrão: a categoria deste canal)')
      .addChannelTypes(ChannelType.GuildCategory)
  );

async function execute(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: '❌ Apenas administradores.', flags: EPHEMERAL });
  }

  const titulo = interaction.options.getString('titulo', true);
  const valor = interaction.options.getNumber('valor', true);
  const descricao = interaction.options.getString('descricao', true);
  const imagem = interaction.options.getString('imagem');
  const emoji = interaction.options.getString('emoji')?.trim() || null;
  const corTxt = interaction.options.getString('cor');
  const botao = interaction.options.getString('botao') || 'Comprar';
  const cargo = interaction.options.getRole('cargo');
  const entrega = interaction.options.getString('entrega');
  const categoria = interaction.options.getChannel('categoria');

  if (imagem && !urlValida(imagem)) {
    return interaction.reply({ content: '❌ URL da imagem inválida (use http/https).', flags: EPHEMERAL });
  }
  if (emoji && !emojiValido(emoji)) {
    return interaction.reply({ content: '❌ Emoji inválido. Use um emoji normal ou `<:nome:id>`.', flags: EPHEMERAL });
  }
  const cor = parseCor(corTxt);
  if (cor === null) {
    return interaction.reply({ content: '❌ Cor inválida. Use HEX, ex: `#00ff88`.', flags: EPHEMERAL });
  }

  const embed = new EmbedBuilder()
    .setColor(cor)
    .setTitle(`${emoji ? emoji + ' ' : ''}${titulo}`)
    .setDescription(descricao)
    .addFields({ name: '💰 Valor', value: `**${brl(valor)}**`, inline: true })
    .setFooter({ text: 'Pagamento via Pix • Entrega automática' });
  if (imagem) embed.setImage(imagem);

  const id = crypto.randomBytes(6).toString('hex');
  const btn = new ButtonBuilder().setCustomId(`pp_buy:${id}`).setLabel(botao).setStyle(ButtonStyle.Success);
  if (emoji) btn.setEmoji(emoji);

  await interaction.deferReply({ flags: EPHEMERAL });
  try {
    await interaction.channel.send({ embeds: [embed], components: [new ActionRowBuilder().addComponents(btn)] });
  } catch (e) {
    return interaction.editReply(`❌ Não consegui enviar o painel neste canal: ${e.message}`);
  }

  const db = loadDb();
  db.produtos[id] = {
    titulo,
    valor,
    cargoId: cargo?.id || null,
    entrega: entrega || null,
    categoriaId: categoria?.id || interaction.channel?.parentId || null,
  };
  saveDb(db);

  const onde = categoria ? `os carrinhos serão criados em **${categoria.name}**` : interaction.channel?.parent ? `os carrinhos serão criados em **${interaction.channel.parent.name}**` : 'os carrinhos serão criados sem categoria';
  return interaction.editReply(`✅ Painel criado! ${onde.charAt(0).toUpperCase() + onde.slice(1)}.\n⚠️ O bot precisa da permissão **Gerenciar Canais** nessa categoria.`);
}

// ---------- botões (chame register(client) uma vez no index.js) ----------
let registrado = null;
let vigiaLigada = false;
function register(client) {
  if (registrado === client) return;
  registrado = client;
  clientRef = client;
  if (!vigiaLigada) {
    vigiaLigada = true;
    iniciarVigia(client);
  }

  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isButton()) return;
    const [acao, ref] = interaction.customId.split(':');
    if (!['pp_buy', 'pp_check', 'pp_cancel', 'pp_close'].includes(acao)) return;

    try {
      await interaction.deferReply({ flags: EPHEMERAL });
      const db = loadDb();

      if (acao === 'pp_buy') {
        const prod = db.produtos[ref];
        if (!prod) return interaction.editReply('❌ Produto não encontrado. Peça ao dono para recriar o painel.');

        // 1 carrinho aberto por comprador/produto
        for (const [pid, g] of Object.entries(db.pagamentos)) {
          if (g.entregue || g.fechado || g.userId !== interaction.user.id || g.produtoId !== ref || !g.canalId) continue;
          const existe = await interaction.guild.channels.fetch(g.canalId).catch(() => null);
          if (existe) return interaction.editReply(`🛒 Você já tem um carrinho aberto: <#${g.canalId}>`);
          g.fechado = true;
          saveDb(db);
        }

        const pix = await criarPix({
          valor: prod.valor,
          descricao: prod.titulo,
          referencia: `pp-${ref}-${interaction.user.id}-${Date.now()}`,
        });
        const td = pix.point_of_interaction?.transaction_data;
        if (!td?.qr_code) throw new Error('Mercado Pago não retornou o código Pix.');

        db.pagamentos[pix.id] = {
          userId: interaction.user.id,
          guildId: interaction.guildId,
          produtoId: ref,
          entregue: false,
          criadoEm: Date.now(),
        };
        saveDb(db);

        const files = [];
        const embed = new EmbedBuilder()
          .setColor(0xfee75c)
          .setTitle('💳 Pague com Pix')
          .setDescription(
            `**${prod.titulo}** — ${brl(prod.valor)}\n\nEscaneie o QR Code ou use o **Pix Copia e Cola** abaixo.\nA liberação é automática após o pagamento.`
          )
          .addFields({ name: 'Pix Copia e Cola', value: '```' + td.qr_code + '```' });
        if (td.qr_code_base64) {
          files.push(new AttachmentBuilder(Buffer.from(td.qr_code_base64, 'base64'), { name: 'pix.png' }));
          embed.setImage('attachment://pix.png');
        }
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`pp_check:${pix.id}`).setLabel('Já paguei').setEmoji('✅').setStyle(ButtonStyle.Primary)
        );

        // cria o canal privado do carrinho; se falhar, mostra o Pix aqui mesmo (só para o comprador)
        let canal = null;
        try {
          canal = await criarCanalCarrinho(interaction, prod);
        } catch (e) {
          await avisarDono(`Não consegui criar o canal do carrinho: ${e.message}. Dê ao bot a permissão "Gerenciar Canais" (na categoria escolhida).`);
        }

        if (canal) {
          const cancelar = new ButtonBuilder().setCustomId(`pp_cancel:${pix.id}`).setLabel('Cancelar').setEmoji('✖️').setStyle(ButtonStyle.Danger);
          row.addComponents(cancelar);
          const msg = await canal.send({
            content: `<@${interaction.user.id}> seu carrinho está pronto! Pague o Pix abaixo — a entrega é automática. ⏳ Expira em 30 minutos.`,
            embeds: [embed],
            components: [row],
            files,
          });
          const f = loadDb();
          if (f.pagamentos[pix.id]) Object.assign(f.pagamentos[pix.id], { canalId: canal.id, mensagemId: msg.id });
          saveDb(f);
          await interaction.editReply(`✅ Carrinho criado: <#${canal.id}>`);
          return;
        }

        pendentesIx.set(String(pix.id), interaction);
        await interaction.editReply({ embeds: [embed], components: [row], files });
        return;
      }

      if (acao === 'pp_cancel' || acao === 'pp_close') {
        const g = db.pagamentos[ref];
        if (!g) return interaction.editReply('❌ Carrinho não encontrado.');
        const admin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
        if (g.userId !== interaction.user.id && !admin) return interaction.editReply('❌ Só quem abriu o carrinho pode fechá-lo.');
        if (acao === 'pp_cancel' && g.entregue) return interaction.editReply('✅ Este pedido já foi entregue.');
        if (acao === 'pp_cancel') {
          // se o Pix foi pago bem agora, entrega em vez de cancelar
          if (await finalizar(ref).catch(() => false)) return interaction.editReply('✅ Pagamento identificado! Veja a entrega no carrinho.');
          mpRequest('PUT', `https://api.mercadopago.com/v1/payments/${ref}`, { status: 'cancelled' }).catch(() => {});
        }
        await interaction.editReply('🔒 Fechando o carrinho...');
        await fecharCarrinho(ref, acao === 'pp_cancel' ? 'Carrinho cancelado' : 'Carrinho fechado pelo comprador');
        return;
      }

      // pp_check
      const pg = db.pagamentos[ref];
      if (!pg || pg.userId !== interaction.user.id) {
        return interaction.editReply('❌ Pagamento não encontrado.');
      }
      if (pg.entregue) return interaction.editReply('✅ Este pedido já foi entregue.');
      const ok = await finalizar(ref);
      if (!ok) await interaction.editReply('⏳ Pagamento ainda não identificado. Tente novamente em alguns segundos.');
    } catch (e) {
      console.error('[painelproduto] erro:', e.message);
      let msg = '❌ Não consegui concluir agora. Tente novamente em instantes.';
      if (e.status === 401 || e.status === 403 || /Token do Mercado Pago/.test(e.message)) {
        msg = '❌ Esta loja está com o pagamento em manutenção. O dono já foi avisado — tente novamente mais tarde.';
      }
      await avisarDono(e.message);
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content: msg, embeds: [], components: [], files: [] }).catch(() => {});
      else await interaction.reply({ content: msg, flags: EPHEMERAL }).catch(() => {});
    }
  });
}

module.exports = { data, execute, register, resumo, getToken, descreverErroMP };
