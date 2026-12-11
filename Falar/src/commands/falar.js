// /falar canal mensagem [embed] [anexo] [responder]
// O bot envia a mensagem no canal escolhido; a confirmação é privada (só você vê).
require('dotenv').config();
const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder } = require('discord.js');

const EPHEMERAL = 64;
const ids = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const PERMITIDOS = ids(process.env.USUARIOS_PERMITIDOS);
const CANAL_CMD = String(process.env.CANAL_COMANDO || '').trim();

const builder = new SlashCommandBuilder()
  .setName('falar')
  .setDescription('Faz o bot enviar uma mensagem em um canal')
  .setDMPermission(false)
  .addChannelOption((o) =>
    o
      .setName('canal')
      .setDescription('Canal onde o bot vai falar')
      .addChannelTypes(
        ChannelType.GuildText,
        ChannelType.GuildAnnouncement,
        ChannelType.PublicThread,
        ChannelType.PrivateThread,
        ChannelType.AnnouncementThread
      )
      .setRequired(true)
  )
  .addStringOption((o) =>
    o.setName('mensagem').setDescription('Texto (use \\n para pular linha)').setMaxLength(2000).setRequired(true)
  )
  .addBooleanOption((o) => o.setName('embed').setDescription('Enviar dentro de um embed?'))
  .addAttachmentOption((o) => o.setName('anexo').setDescription('Imagem/arquivo para enviar junto'))
  .addStringOption((o) => o.setName('responder').setDescription('ID de uma mensagem para responder'));

// Se houver lista de usuários permitidos, o comando fica visível a todos e a checagem é feita no execute.
if (!PERMITIDOS.length) builder.setDefaultMemberPermissions(PermissionFlagsBits.Administrator);
const data = builder;

async function execute(interaction) {
  if (CANAL_CMD && interaction.channelId !== CANAL_CMD) {
    return interaction.reply({ content: `❌ Use este comando em <#${CANAL_CMD}>.`, flags: EPHEMERAL });
  }
  const autorizado = PERMITIDOS.length
    ? PERMITIDOS.includes(interaction.user.id)
    : interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
  if (!autorizado) return interaction.reply({ content: '❌ Você não tem permissão.', flags: EPHEMERAL });

  await interaction.deferReply({ flags: EPHEMERAL });

  const alvo = interaction.options.getChannel('canal', true);
  const texto = interaction.options.getString('mensagem', true).replace(/\\n/g, '\n');
  const usarEmbed = interaction.options.getBoolean('embed') || false;
  const anexo = interaction.options.getAttachment('anexo');
  const responder = interaction.options.getString('responder')?.trim();

  let canal;
  try {
    canal = await interaction.guild.channels.fetch(alvo.id);
  } catch {
    canal = null;
  }
  if (!canal) return interaction.editReply('❌ Não consegui acessar esse canal.');

  const me = interaction.guild.members.me || (await interaction.guild.members.fetchMe());
  const perms = canal.permissionsFor(me);
  const falta = [];
  if (!perms?.has(PermissionFlagsBits.ViewChannel)) falta.push('Ver canal');
  if (!perms?.has(canal.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages)) falta.push('Enviar mensagens');
  if (usarEmbed && !perms?.has(PermissionFlagsBits.EmbedLinks)) falta.push('Inserir links');
  if (anexo && !perms?.has(PermissionFlagsBits.AttachFiles)) falta.push('Anexar arquivos');
  if (falta.length) return interaction.editReply(`❌ O bot não tem permissão em ${canal}: **${falta.join(', ')}**.`);

  const parse = ['users', 'roles'];
  if (interaction.memberPermissions?.has(PermissionFlagsBits.MentionEveryone)) parse.push('everyone');

  const payload = { allowedMentions: { parse } };
  if (usarEmbed) payload.embeds = [new EmbedBuilder().setColor(0x5865f2).setDescription(texto)];
  else payload.content = texto;
  if (anexo) payload.files = [{ attachment: anexo.url, name: anexo.name }];
  if (responder) payload.reply = { messageReference: responder, failIfNotExists: false };

  try {
    const enviada = await canal.send(payload);
    console.log(`[falar] ${interaction.user.tag} -> #${canal.name}: ${texto.slice(0, 80)}`);
    return interaction.editReply(`✅ Enviado em ${canal}. [Ver mensagem](${enviada.url})`);
  } catch (e) {
    console.error('[falar]', e);
    return interaction.editReply(`❌ Falha ao enviar: ${e.message}`);
  }
}

module.exports = { data, execute };
