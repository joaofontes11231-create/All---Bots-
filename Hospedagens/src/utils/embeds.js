const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const { formatBRL } = require('./format');

const COLORS = {
  brand: config.brandColor,
  success: '#22C55E',
  error: '#EF4444',
  warning: '#F59E0B',
  info: '#3B82F6',
};

function base(color) {
  return new EmbedBuilder().setColor(color).setFooter({ text: `${config.brandName} • Automático 24/7` }).setTimestamp();
}

const isHex = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

const embeds = {
  formatBRL,
  isHex,
  brand: (color) => base(isHex(color) ? color : COLORS.brand),
  success: (description, title = '✅ Sucesso') => base(COLORS.success).setTitle(title).setDescription(description || null),
  error: (description, title = '❌ Erro') => base(COLORS.error).setTitle(title).setDescription(description || null),
  warning: (description, title = '⚠️ Atenção') => base(COLORS.warning).setTitle(title).setDescription(description || null),
  info: (description, title = 'ℹ️ Informação') => base(COLORS.info).setTitle(title).setDescription(description || null),
};

module.exports = embeds;
