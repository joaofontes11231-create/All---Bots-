/**
 * Pix "Copia e Cola" estático (BR Code / EMV) gerado a partir da chave Pix do lojista.
 * Serve quando o lojista NÃO conectou o Mercado Pago: o cliente paga direto na chave dele.
 * (Sem API de pagamento não existe confirmação automática: o lojista confirma no carrinho.)
 */

const KEY_PATTERNS = {
  email: /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  phone: /^\+\d{10,15}$/,
  cpf: /^\d{11}$/,
  cnpj: /^\d{14}$/,
};

/** Normaliza e valida a chave Pix. Retorna a chave pronta ou null. */
function normalizePixKey(input) {
  let key = String(input ?? '').trim();
  if (!key) return null;
  if (KEY_PATTERNS.email.test(key)) return key.toLowerCase();
  if (KEY_PATTERNS.uuid.test(key)) return key.toLowerCase();
  if (key.startsWith('+')) {
    key = '+' + key.slice(1).replace(/[\s().-]/g, '');
    return KEY_PATTERNS.phone.test(key) ? key : null;
  }
  const digits = key.replace(/[\s.\-/]/g, '');
  if (KEY_PATTERNS.cpf.test(digits) || KEY_PATTERNS.cnpj.test(digits)) return digits;
  return null;
}

const tlv = (id, value) => id + String(value.length).padStart(2, '0') + value;

/** CRC16/CCITT-FALSE exigido pelo BR Code. */
function crc16(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

const ascii = (text, max, fallback) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .trim()
    .slice(0, max)
    .toUpperCase() || fallback;

/**
 * @param {{ key: string, name: string, city?: string, amountCents: number, txid?: string }} p
 * @returns {string} código Pix Copia e Cola
 */
function buildStaticPix({ key, name, city = 'BRASIL', amountCents, txid = '***' }) {
  const pixKey = normalizePixKey(key);
  if (!pixKey) throw new Error('Chave Pix inválida.');
  if (!Number.isInteger(amountCents) || amountCents < 1) throw new Error('Valor inválido.');

  const merchantAccount = tlv('00', 'br.gov.bcb.pix') + tlv('01', pixKey);
  const reference = txid === '***' ? '***' : String(txid).replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***';

  const body =
    tlv('00', '01') +
    tlv('26', merchantAccount) +
    tlv('52', '0000') +
    tlv('53', '986') +
    tlv('54', (amountCents / 100).toFixed(2)) +
    tlv('58', 'BR') +
    tlv('59', ascii(name, 25, 'LOJISTA')) +
    tlv('60', ascii(city, 15, 'BRASIL')) +
    tlv('62', tlv('05', reference)) +
    '6304';
  return body + crc16(body);
}

/** QR Code PNG (Buffer) do código. Usa o pacote opcional "qrcode"; sem ele devolve null (o Copia e Cola continua funcionando). */
async function qrPng(code) {
  try {
    const QRCode = require('qrcode');
    return await QRCode.toBuffer(code, { margin: 1, width: 360 });
  } catch {
    return null;
  }
}

module.exports = { normalizePixKey, buildStaticPix, crc16, qrPng };
