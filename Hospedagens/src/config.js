require('dotenv').config();

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`[config] Variável obrigatória ausente no .env: ${name}`);
    process.exit(1);
  }
  return value;
}

const num = (name, fallback) => {
  const v = process.env[name];
  return v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : fallback;
};

const list = (name) =>
  (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** PUBLIC_URL só vale se for https e público; senão o Mercado Pago recusa o Pix. */
function validPublicUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!value) return null;
  try {
    const u = new URL(value);
    const local = /^(localhost|127\.|10\.|192\.168\.|0\.0\.0\.0)/.test(u.hostname) || !u.hostname.includes('.');
    if (u.protocol === 'https:' && !local) return value;
  } catch {
    /* inválida */
  }
  console.warn(`[config] PUBLIC_URL "${value}" ignorada: precisa ser https e público (ex.: https://bot.seudominio.com). Usando verificação periódica.`);
  return null;
}

module.exports = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  // Opcional: registra os comandos só neste servidor (aparecem na hora, ótimo para testes)
  guildId: process.env.GUILD_ID || null,

  // Criptografia dos tokens do Mercado Pago (o seu e o dos lojistas) — 64 caracteres hex
  encryptionKey: process.env.ENCRYPTION_KEY || '',

  // IDs dos donos da plataforma (únicos que usam /admin)
  ownerIds: list('OWNER_IDS'),

  // ===== Mercado Pago do DONO (recebe os pagamentos dos aluguéis) =====
  // Pode ficar vazio aqui e ser definido depois em /admin painel → "Token Mercado Pago".
  platformMpToken: (process.env.MP_ACCESS_TOKEN || '').trim(),
  // Planos de aluguel "dias:valor", ex.: 7:19.90,30:49.90 (pode ser trocado em /admin painel → "Planos")
  rentPlans: process.env.RENT_PLANS || '',

  // Canal de logs do dono (opcional aqui; também dá para usar /admin logs)
  ownerLogChannelId: process.env.OWNER_LOG_CHANNEL_ID || null,
  // Servidor principal (onde fica o painel de aluguel). O bot nunca sai dele sozinho.
  mainGuildId: process.env.MAIN_GUILD_ID || null,

  // URL pública (https) para o Mercado Pago avisar pagamentos na hora. Sem ela só há verificação periódica.
  publicUrl: validPublicUrl(process.env.PUBLIC_URL),
  port: num('PORT', 3000),

  // Link do servidor de suporte / renovação
  supportInvite: process.env.SUPPORT_INVITE || '',

  // ===== Site de administração do dono =====
  // Senha do site (/ na porta PORT). Sem senha o site fica DESLIGADO.
  webPassword: process.env.WEB_PASSWORD || '',

  // Canal onde o comando +Sistema funciona (ID do canal). Vazio = comando desligado.
  systemChannelId: (process.env.SISTEMA_CHANNEL_ID || '').trim() || null,

  brandName: process.env.STORE_NAME || 'Phymants Pay',
  brandColor: process.env.BRAND_COLOR || '#7C3AED',

  // ===== Aluguel =====
  rentalTermsTimeoutMinutes: num('RENTAL_TERMS_TIMEOUT_MINUTES', 30), // fecha o canal se os termos não forem aceitos
  rentalPixExpirationMinutes: num('RENTAL_PIX_EXPIRATION_MINUTES', 30),
  rentalCloseDelayMinutes: num('RENTAL_CLOSE_DELAY_MINUTES', 15), // canal fica aberto após o pagamento (para copiar o convite)
  unboundGraceMinutes: num('UNBOUND_GRACE_MINUTES', 30), // bot sai de servidor sem hospedagem vinculada após esse tempo

  // ===== Vendas dos lojistas =====
  cartPixExpirationMinutes: num('CART_PIX_EXPIRATION_MINUTES', 20),
  cartCloseDelayMinutes: num('CART_CLOSE_DELAY_MINUTES', 30), // canal fica aberto após a entrega
  paymentCheckInterval: num('PAYMENT_CHECK_INTERVAL', 10) * 1000,
  maxShowcasesPerHosting: 25, // limite do menu de seleção do Discord
};
