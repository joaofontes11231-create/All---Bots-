const { formatBRL } = require('../utils/format');

const REASONS = {
  invalid: 'Cupom inválido ou inexistente. Confira o código.',
  expired: 'Este cupom **expirou**.',
  exhausted: 'Este cupom atingiu o **limite de usos**.',
  already_used: 'Você **já usou** este cupom.',
  no_discount: 'Este cupom não gera desconto neste valor.',
  has_coupon: 'Este carrinho já tem um cupom aplicado.',
  closed: 'Este pedido não aceita mais cupom (já foi pago, cancelado ou expirou).',
  paid: 'O pagamento deste carrinho já foi confirmado. 🎉',
  inactive: 'Esta loja está temporariamente indisponível.',
};

/** Mensagem amigável para o motivo de recusa de um cupom. */
const explain = (reason) => REASONS[reason] || 'Não foi possível aplicar o cupom agora. Tente novamente.';

/** "~~R$ 49,90~~ **R$ 44,91** 🎟️ `CODIGO`" quando há cupom; senão só o valor. */
function priceText(currentCents, originalCents, code) {
  if (code && originalCents && originalCents !== currentCents) return `~~${formatBRL(originalCents)}~~ **${formatBRL(currentCents)}** 🎟️ \`${code}\``;
  return `**${formatBRL(currentCents)}**`;
}

module.exports = { explain, priceText };
