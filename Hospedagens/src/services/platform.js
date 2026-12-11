const config = require('../config');
const database = require('../database');
const { encrypt, decrypt } = require('./crypto');
const { parsePlans, formatPlans } = require('../utils/format');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');

/** Token do Mercado Pago do DONO (recebe os aluguéis). Painel/.env: o do painel vale mais. */
function platformToken() {
  const enc = database.getSetting('mp_token_enc');
  if (enc) {
    try {
      return decrypt(enc);
    } catch (err) {
      console.error(`[cripto] Não foi possível ler o token do dono: ${err.message}`);
    }
  }
  return config.platformMpToken || null;
}

function setPlatformToken(token) {
  database.setSetting('mp_token_enc', token ? encrypt(token) : null);
}

function getPlans() {
  const stored = database.getSetting('plans');
  if (stored !== null) return parsePlans(stored);
  return parsePlans(config.rentPlans);
}

function setPlans(plans) {
  database.setSetting('plans', formatPlans(plans));
}

const DEFAULT_TERMS = [
  '• O aluguel é **pré-pago** e dá direito a usar o bot em **1 (um) servidor** durante os dias contratados.',
  '• Os dias são **somados** ao prazo atual quando você renova; nada é perdido.',
  '• O pagamento é feito por **Pix** e a liberação é **automática** após a confirmação.',
  '• Quando o prazo acabar, o acesso é **bloqueado** automaticamente e volta na hora em que você renovar. Seus dados ficam guardados.',
  '• Você é responsável pelos produtos que vende e por cumprir as regras do Discord e da lei.',
  '• Pagamentos já confirmados não são reembolsáveis, exceto por falha comprovada do serviço.',
  '• Ao clicar em **Aceitar Termos**, você declara que leu e concorda.',
].join('\n');

const getTerms = () => database.getSetting('rental_terms') || DEFAULT_TERMS;
const setTerms = (text) => database.setSetting('rental_terms', text || null);

function ownerLogChannelId() {
  return database.getSetting('owner_log_channel') || config.ownerLogChannelId;
}

const getRentalImage = () => database.getSetting('rental_image');
const setRentalImage = (url) => database.setSetting('rental_image', url || null);

/** Categoria onde nascem os canais privados de aluguel (hospedagem). Vazio = a categoria do painel. */
const getRentalCategory = () => database.getSetting('rental_category');
const setRentalCategory = (id) => database.setSetting('rental_category', id || null);

const isOwner = (userId) => config.ownerIds.includes(userId);

const INVITE_PERMISSIONS = new PermissionsBitField([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.ManageChannels, // criar/apagar as categorias e canais da loja
  PermissionFlagsBits.ManageRoles, // necessário para definir permissões de canais privados
  PermissionFlagsBits.ViewAuditLog, // identifica quem adicionou o bot (vínculo 1 servidor por hospedagem)
]).bitfield.toString();

/** Link OFICIAL de convite do bot. */
const inviteUrl = () =>
  `https://discord.com/oauth2/authorize?client_id=${config.clientId}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}`;

module.exports = {
  platformToken,
  setPlatformToken,
  getPlans,
  setPlans,
  getTerms,
  getRentalImage,
  setRentalImage,
  getRentalCategory,
  setRentalCategory,
  setTerms,
  DEFAULT_TERMS,
  ownerLogChannelId,
  isOwner,
  inviteUrl,
};
