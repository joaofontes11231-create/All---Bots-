const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const config = require('../config');
const embeds = require('../utils/embeds');

module.exports = {
  data: new SlashCommandBuilder().setName('ajuda').setDescription('Como usar o bot de vendas'),

  async execute(interaction) {
    const embed = embeds
      .brand()
      .setTitle(`🛍️ ${config.brandName} — Guia rápido`)
      .setDescription('Vendas automáticas por **Pix** com carrinho privado e entrega no próprio carrinho.')
      .addFields(
        {
          name: '🚀 Começando (lojista)',
          value:
            '1. Alugue a hospedagem no painel de aluguel e adicione o bot ao **seu** servidor\n' +
            '2. `/hospedar` — monta categoria da loja, logs privados e carrinhos\n' +
            '3. `/paineldono` — crie vitrines (2 etapas), conecte o Mercado Pago e publique',
        },
        {
          name: '💳 Pagamento',
          value: 'Com o **Mercado Pago** conectado, a confirmação e a entrega são 100% automáticas. Só com a chave Pix, você confirma o pagamento no carrinho.',
        },
        { name: '⏳ Prazo', value: 'Você recebe aviso 1 dia antes do vencimento. Vencido, o acesso é bloqueado e volta na hora quando renovar.' }
      );
    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
