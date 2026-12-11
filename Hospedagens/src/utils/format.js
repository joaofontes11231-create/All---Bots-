/** Funções puras de formatação/validação (sem Discord, fáceis de testar). */

const DAY = 86400000;
const HOUR = 3600000;

function formatBRL(cents) {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/**
 * Converte "R$ 19,90", "19.90", "1.299,90", "1299" em centavos.
 * Retorna null se inválido.
 */
function parseBRL(input) {
  if (input === undefined || input === null) return null;
  let s = String(input).replace(/R\$/gi, '').replace(/\s/g, '');
  if (!s || !/^[\d.,]+$/.test(s)) return null;

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    // O separador que aparece por último é o decimal
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma !== -1) {
    if (s.split(',').length > 2) return null;
    s = s.replace(',', '.');
  } else if (lastDot !== -1) {
    const parts = s.split('.');
    const last = parts[parts.length - 1];
    // "1.299" / "12.345.678" → milhar; "19.9" / "19.90" → decimal
    if (parts.length > 2 || last.length === 3) s = parts.join('');
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * Campo de estoque: vazio = infinito (retorna { infinite: true }); inteiro >= 0 = limitado.
 * Retorna null se inválido.
 */
function parseStock(input) {
  const s = String(input ?? '').trim();
  if (s === '') return { infinite: true, qty: null };
  if (!/^\d{1,6}$/.test(s)) return null;
  return { infinite: false, qty: Number(s) };
}

/** Emoji unicode ou personalizado (<:nome:id>). Devolve o texto válido ou null. */
function parseEmoji(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (/^<a?:\w{2,32}:\d{15,25}>$/.test(s)) return s;
  // um (ou poucos, com ZWJ/seletores) emoji unicode e nada além disso
  if (/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{1F3FB}-\u{1F3FF}‍️⃣]|[0-9#*](?=️?⃣))+$/u.test(s) && s.length <= 16) return s;
  return null;
}

function isHttpsUrl(input) {
  try {
    const u = new URL(String(input).trim());
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Linhas não vazias, já sem espaços nas pontas. */
function toLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + '…';
}

/** Nome seguro para canal do Discord. */
function slug(text, fallback = 'cliente') {
  const s = String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

/** "3 dias e 4 horas" */
function formatRemaining(ms) {
  if (ms <= 0) return '0 dia';
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.floor((ms % HOUR) / 60000);
  const parts = [];
  if (days) parts.push(`${days} dia${days === 1 ? '' : 's'}`);
  if (hours) parts.push(`${hours} hora${hours === 1 ? '' : 's'}`);
  if (!days && !hours) parts.push(`${Math.max(1, minutes)} minuto${minutes === 1 ? '' : 's'}`);
  return parts.join(' e ');
}

/** "7:19.90, 30=49,90" (vírgula, ";" ou quebra de linha) → [{ days, cents }] ordenado. Ignora entradas inválidas. */
function parsePlans(text) {
  const plans = [];
  const re = /(\d{1,4})\s*[:=]\s*(?:R\$\s*)?([\d.,]+?)\s*(?=[;\r\n]|,\s*\d{1,4}\s*[:=]|$)/g;
  for (const m of String(text ?? '').matchAll(re)) {
    const days = Number(m[1]);
    const cents = parseBRL(m[2]);
    if (days >= 1 && cents && cents >= 100 && !plans.some((p) => p.days === days)) plans.push({ days, cents });
  }
  return plans.sort((a, b) => a.days - b.days).slice(0, 25);
}

const formatPlans = (plans) => plans.map((p) => `${p.days}:${(p.cents / 100).toFixed(2)}`).join('\n');

// ---------- Cupons ----------

/** Menor valor que ainda pode ser cobrado após o desconto (R$ 1,00). */
const MIN_FINAL_CENTS = 100;

/** Código do cupom: A-Z, 0-9, "_" e "-" (3 a 20), sempre maiúsculo. Retorna null se inválido. */
function normalizeCouponCode(input) {
  const code = String(input ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return /^[A-Z0-9_-]{3,20}$/.test(code) ? code : null;
}

/** "10%" → { kind: 'percent', value: 10 } | "5,00" / "R$ 5" → { kind: 'fixed', value: 500 } | null. */
function parseDiscount(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const n = Number(s.slice(0, -1).replace(',', '.').trim());
    return Number.isInteger(n) && n >= 1 && n <= 95 ? { kind: 'percent', value: n } : null;
  }
  const cents = parseBRL(s);
  return cents && cents >= 1 && cents <= 10000000 ? { kind: 'fixed', value: cents } : null;
}

/** Aplica o desconto sobre um valor em centavos. O total nunca fica abaixo de MIN_FINAL_CENTS. */
function calcDiscount(kind, value, baseCents) {
  const raw = kind === 'percent' ? Math.floor((baseCents * value) / 100) : value;
  const finalCents = Math.min(baseCents, Math.max(MIN_FINAL_CENTS, baseCents - raw));
  return { finalCents, discountCents: baseCents - finalCents };
}

const describeDiscount = (kind, value) => (kind === 'percent' ? `${value}%` : formatBRL(value));

module.exports = {
  MIN_FINAL_CENTS,
  normalizeCouponCode,
  parseDiscount,
  calcDiscount,
  describeDiscount,
  DAY,
  HOUR,
  formatBRL,
  parseBRL,
  parseStock,
  parseEmoji,
  isHttpsUrl,
  toLines,
  truncate,
  slug,
  formatRemaining,
  parsePlans,
  formatPlans,
};
