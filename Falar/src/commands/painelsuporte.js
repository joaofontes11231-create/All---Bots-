// /painelsuporte — painel de tickets personalizável (crie quantos quiser).
// Fluxo: botão → escolhe o motivo → preenche nome + descrição → canal criado na categoria.
// 100% sem banco de dados: a configuração vai dentro dos botões/painel e do tópico do canal,
// então continua funcionando mesmo se a hospedagem apagar a pasta data/.
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  Events,
} = require('discord.js');

const EPHEMERAL = 64;
const FIELD = '📌 Motivos de atendimento';
const PADRAO = 'Hospedagem, Premiação, Dúvidas, Erro, Outros';
const CUSTOM = /^<(a?):(\w{2,32}):(\d{17,20})>$/;
const UNI = /^\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*\uFE0F?/u;
const ESTILOS = { primary: ButtonStyle.Primary, success: ButtonStyle.Success, secondary: ButtonStyle.Secondary, danger: ButtonStyle.Danger };

// ---------- helpers ----------
function parseEmoji(s) {
  if (!s) return null;
  s = s.trim();
  let m = CUSTOM.exec(s);
  if (m) return { animated: m[1] === 'a', name: m[2], id: m[3] };
  m = UNI.exec(s);
  if (m && m[0] === s) return { name: s };
  return null;
}
const fmtEmoji = (e) => (!e ? '' : e.id ? `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>` : e.name);

function parseMotivos(txt) {
  const out = [];
  const vistos = new Set();
  for (const raw of String(txt || '').split(/[,;\n]/)) {
    let t = raw.trim();
    if (!t) continue;
    let emoji = null;
    const mc = /^(<a?:\w{2,32}:\d{17,20}>)\s*/.exec(t);
    if (mc) {
      emoji = parseEmoji(mc[1]);
      t = t.slice(mc[0].length);
    } else {
      const mu = UNI.exec(t);
      if (mu) {
        emoji = { name: mu[0] };
        t = t.slice(mu[0].length);
      }
    }
    const label = t.replace(/[:|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 25);
    if (!label || vistos.has(label.toLowerCase())) continue;
    vistos.add(label.toLowerCase());
    out.push({ label, emoji });
    if (out.length >= 25) break;
  }
  return out;
}
const motivosParaCampo = (ms) => ms.map((m) => `${fmtEmoji(m.emoji)} ${m.label}`.trim()).join('\n');

const slug = (s) =>
  String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

const urlValida = (u) => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};

function parseCor(c) {
  if (!c) return 0x5865f2;
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  return m ? parseInt(m[1], 16) : null;
}

const PERMS_TICKET = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
];

// ---------- comando ----------
const data = new SlashCommandBuilder()
  .setName('painelsuporte')
  .setDescription('Cria um painel de suporte (tickets) personalizado')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setDMPermission(false)
  .addChannelOption((o) =>
    o.setName('categoria').setDescription('Categoria onde os tickets serão criados').addChannelTypes(ChannelType.GuildCategory).setRequired(true)
  )
  .addRoleOption((o) => o.setName('cargo').setDescription('Cargo da equipe que atende os tickets').setRequired(true))
  .addStringOption((o) => o.setName('titulo').setDescription('Título do painel').setMaxLength(200))
  .addStringOption((o) => o.setName('descricao').setDescription('Texto do painel (use \\n para pular linha)').setMaxLength(2000))
  .addStringOption((o) => o.setName('motivos').setDescription('Motivos separados por vírgula. Ex: 🖥️ Hospedagem, 🏆 Premiação, ❓ Dúvidas, Erro'))
  .addStringOption((o) => o.setName('imagem').setDescription('URL da imagem grande do painel'))
  .addStringOption((o) => o.setName('miniatura').setDescription('URL da imagem pequena (canto do painel)'))
  .addStringOption((o) => o.setName('cor').setDescription('Cor do painel em HEX (ex: #00ff88)'))
  .addStringOption((o) => o.setName('botao').setDescription('Texto do botão (padrão: Abrir suporte)').setMaxLength(80))
  .addStringOption((o) => o.setName('emoji').setDescription('Emoji do botão (ex: 🎫 ou <:nome:id>)'))
  .addStringOption((o) =>
    o
      .setName('botao_cor')
      .setDescription('Cor do botão')
      .addChoices(
        { name: 'Azul', value: 'primary' },
        { name: 'Verde', value: 'success' },
        { name: 'Cinza', value: 'secondary' },
        { name: 'Vermelho', value: 'danger' }
      )
  )
  .addStringOption((o) => o.setName('rodape').setDescription('Texto do rodapé do painel').setMaxLength(200))
  .addChannelOption((o) =>
    o.setName('canal').setDescription('Canal onde o painel será postado (padrão: o atual)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
  );

async function execute(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: '❌ Apenas administradores.', flags: EPHEMERAL });
  }
  const g = (n) => interaction.options.getString(n);
  const categoria = interaction.options.getChannel('categoria', true);
  const cargo = interaction.options.getRole('cargo', true);
  const imagem = g('imagem');
  const miniatura = g('miniatura');
  const emojiTxt = g('emoji');
  const cor = parseCor(g('cor'));

  if (imagem && !urlValida(imagem)) return interaction.reply({ content: '❌ URL da imagem inválida (http/https).', flags: EPHEMERAL });
  if (miniatura && !urlValida(miniatura)) return interaction.reply({ content: '❌ URL da miniatura inválida (http/https).', flags: EPHEMERAL });
  if (cor === null) return interaction.reply({ content: '❌ Cor inválida. Use HEX, ex: `#00ff88`.', flags: EPHEMERAL });
  const emojiBtn = emojiTxt ? parseEmoji(emojiTxt) : null;
  if (emojiTxt && !emojiBtn) return interaction.reply({ content: '❌ Emoji do botão inválido. Use um emoji padrão ou `<:nome:id>`.', flags: EPHEMERAL });

  const motivos = parseMotivos(g('motivos') || PADRAO);
  if (!motivos.length) return interaction.reply({ content: '❌ Informe ao menos 1 motivo.', flags: EPHEMERAL });
  const campo = motivosParaCampo(motivos);
  if (campo.length > 1024) return interaction.reply({ content: '❌ Motivos demais/longos. Reduza a lista.', flags: EPHEMERAL });

  await interaction.deferReply({ flags: EPHEMERAL });

  const destino = interaction.options.getChannel('canal') || interaction.channel;
  const me = interaction.guild.members.me || (await interaction.guild.members.fetchMe());
  const faltaCat = [];
  const pc = categoria.permissionsFor?.(me) ?? interaction.guild.channels.cache.get(categoria.id)?.permissionsFor(me);
  if (!pc?.has(PermissionFlagsBits.ViewChannel)) faltaCat.push('Ver canal');
  if (!pc?.has(PermissionFlagsBits.ManageChannels)) faltaCat.push('Gerenciar canais');
  if (faltaCat.length) return interaction.editReply(`❌ O bot precisa de **${faltaCat.join(', ')}** na categoria ${categoria}.`);

  const pd = destino.permissionsFor?.(me);
  if (pd && !(pd.has(PermissionFlagsBits.ViewChannel) && pd.has(PermissionFlagsBits.SendMessages) && pd.has(PermissionFlagsBits.EmbedLinks))) {
    return interaction.editReply(`❌ O bot precisa de **Ver canal, Enviar mensagens e Inserir links** em ${destino}.`);
  }

  const embed = new EmbedBuilder()
    .setColor(cor)
    .setTitle(g('titulo') || '🎫 Central de Suporte')
    .setDescription((g('descricao') || 'Precisa de ajuda? Clique no botão abaixo, escolha o motivo e nossa equipe vai te atender.').replace(/\\n/g, '\n'))
    .addFields({ name: FIELD, value: campo });
  if (imagem) embed.setImage(imagem);
  if (miniatura) embed.setThumbnail(miniatura);
  if (g('rodape')) embed.setFooter({ text: g('rodape') });

  const btn = new ButtonBuilder()
    .setCustomId(`sp_open:${categoria.id}:${cargo.id}`)
    .setLabel(g('botao') || 'Abrir suporte')
    .setStyle(ESTILOS[g('botao_cor')] || ButtonStyle.Primary);
  if (emojiBtn) btn.setEmoji(emojiBtn);

  try {
    await destino.send({ embeds: [embed], components: [new ActionRowBuilder().addComponents(btn)] });
  } catch (e) {
    return interaction.editReply(`❌ Não consegui enviar o painel: ${e.message}`);
  }
  return interaction.editReply(`✅ Painel criado em ${destino}. Rode o comando de novo para criar outros painéis.`);
}

// ---------- interações (botões, menu, modal) ----------
function ticketAberto(guild, catId, userId) {
  return guild.channels.cache.find((c) => c.parentId === catId && typeof c.topic === 'string' && c.topic.startsWith(`sp|${userId}|`));
}

function motivosDoPainel(message) {
  const f = message?.embeds?.[0]?.fields?.find((x) => x.name === FIELD);
  return f ? parseMotivos(f.value) : [];
}

async function abrirBotao(i) {
  const [, catId] = i.customId.split(':');
  const existente = ticketAberto(i.guild, catId, i.user.id);
  if (existente) return i.reply({ content: `⚠️ Você já tem um ticket aberto: ${existente}`, flags: EPHEMERAL });

  const motivos = motivosDoPainel(i.message);
  if (!motivos.length) return i.reply({ content: '❌ Painel inválido. Peça a um administrador para recriá-lo.', flags: EPHEMERAL });

  const menu = new StringSelectMenuBuilder()
    .setCustomId(i.customId.replace('sp_open:', 'sp_sel:'))
    .setPlaceholder('Selecione o motivo do suporte...')
    .addOptions(motivos.map((m) => ({ label: m.label, value: m.label, ...(m.emoji ? { emoji: m.emoji } : {}) })));
  return i.reply({ content: '**Qual o motivo do seu contato?**', components: [new ActionRowBuilder().addComponents(menu)], flags: EPHEMERAL });
}

async function selecionarMotivo(i) {
  const [, catId, roleId] = i.customId.split(':');
  const label = i.values[0];
  const modal = new ModalBuilder().setCustomId(`sp_m:${catId}:${roleId}:${label}`).setTitle(`Suporte — ${label}`.slice(0, 45));
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('nome').setLabel('Seu nome').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(50).setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('descricao')
        .setLabel('Descreva o motivo')
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(10)
        .setMaxLength(1000)
        .setPlaceholder('Explique com detalhes o que você precisa...')
        .setRequired(true)
    )
  );
  return i.showModal(modal);
}

async function criarTicket(i) {
  const [, catId, roleId, ...resto] = i.customId.split(':');
  const label = resto.join(':');
  const nome = i.fields.getTextInputValue('nome').trim();
  const descricao = i.fields.getTextInputValue('descricao').trim();

  await i.deferReply({ flags: EPHEMERAL });

  const existente = ticketAberto(i.guild, catId, i.user.id);
  if (existente) return i.editReply(`⚠️ Você já tem um ticket aberto: ${existente}`);

  const categoria = i.guild.channels.cache.get(catId) || (await i.guild.channels.fetch(catId).catch(() => null));
  if (!categoria) return i.editReply('❌ A categoria de suporte não existe mais. Avise um administrador.');
  const me = i.guild.members.me || (await i.guild.members.fetchMe());
  const temCargo = roleId && roleId !== '0' && i.guild.roles.cache.has(roleId);

  const overwrites = [
    { id: i.guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: i.user.id, allow: PERMS_TICKET },
    { id: me.id, allow: [...PERMS_TICKET, PermissionFlagsBits.ManageChannels] },
  ];
  if (temCargo) overwrites.push({ id: roleId, allow: PERMS_TICKET });

  let canal;
  try {
    canal = await i.guild.channels.create({
      name: `${slug(label)}-${slug(i.user.username)}`.slice(0, 90),
      type: ChannelType.GuildText,
      parent: categoria.id,
      topic: `sp|${i.user.id}|${temCargo ? roleId : '0'}|${label}`,
      permissionOverwrites: overwrites,
    });
  } catch (e) {
    console.error('[suporte] criar canal:', e);
    return i.editReply(`❌ Não consegui criar o ticket: ${e.message}`);
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`🎫 Ticket — ${label}`)
    .setDescription('Nossa equipe já foi avisada e vai te atender em breve. Enquanto isso, envie aqui mais detalhes ou prints.')
    .addFields(
      { name: '👤 Nome', value: nome.slice(0, 1024), inline: true },
      { name: '📌 Motivo', value: label, inline: true },
      { name: '🙋 Usuário', value: `<@${i.user.id}>`, inline: true },
      { name: '📝 Descrição', value: descricao.slice(0, 1024) }
    )
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('sp_close').setLabel('Fechar ticket').setEmoji({ name: '🔒' }).setStyle(ButtonStyle.Danger)
  );
  await canal
    .send({
      content: `<@${i.user.id}>${temCargo ? ` <@&${roleId}>` : ''}`,
      embeds: [embed],
      components: [row],
      allowedMentions: { users: [i.user.id], roles: temCargo ? [roleId] : [] },
    })
    .catch((e) => console.error('[suporte] msg inicial:', e.message));

  return i.editReply(`✅ Seu ticket foi criado: ${canal}`);
}

function podeFechar(i, topic) {
  const [, ownerId, roleId] = String(topic).split('|');
  const m = i.memberPermissions;
  return (
    i.user.id === ownerId ||
    (roleId && roleId !== '0' && i.member?.roles?.cache?.has(roleId)) ||
    m?.has(PermissionFlagsBits.Administrator) ||
    m?.has(PermissionFlagsBits.ManageChannels)
  );
}

async function fecharPedir(i) {
  if (!String(i.channel?.topic || '').startsWith('sp|')) return i.reply({ content: '❌ Isto não é um ticket.', flags: EPHEMERAL });
  if (!podeFechar(i, i.channel.topic)) return i.reply({ content: '❌ Você não pode fechar este ticket.', flags: EPHEMERAL });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('sp_closeok').setLabel('Confirmar fechamento').setStyle(ButtonStyle.Danger)
  );
  return i.reply({ content: 'Tem certeza? O canal será **apagado**.', components: [row], flags: EPHEMERAL });
}

async function fecharConfirmar(i) {
  if (!String(i.channel?.topic || '').startsWith('sp|') || !podeFechar(i, i.channel.topic)) {
    return i.reply({ content: '❌ Você não pode fechar este ticket.', flags: EPHEMERAL });
  }
  await i.update({ content: '🔒 Fechando em 5 segundos...', components: [] });
  const canal = i.channel;
  setTimeout(() => canal.delete(`Ticket fechado por ${i.user.tag}`).catch((e) => console.error('[suporte] apagar:', e.message)), 5000);
}

let registrado = false;
function register(client) {
  if (registrado) return;
  registrado = true;
  client.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isButton()) {
        if (i.customId.startsWith('sp_open:')) return await abrirBotao(i);
        if (i.customId === 'sp_close') return await fecharPedir(i);
        if (i.customId === 'sp_closeok') return await fecharConfirmar(i);
      } else if (i.isStringSelectMenu()) {
        if (i.customId.startsWith('sp_sel:')) return await selecionarMotivo(i);
      } else if (i.isModalSubmit()) {
        if (i.customId.startsWith('sp_m:')) return await criarTicket(i);
      }
    } catch (e) {
      console.error('[suporte] erro:', e);
      const msg = { content: '❌ Ocorreu um erro. Tente novamente.', flags: EPHEMERAL };
      if (i.deferred || i.replied) await i.editReply(msg).catch(() => {});
      else await i.reply(msg).catch(() => {});
    }
  });
}

module.exports = { data, execute, register, _t: { parseMotivos, parseEmoji, slug, motivosParaCampo } };
