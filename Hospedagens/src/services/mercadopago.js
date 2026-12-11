const crypto = require('node:crypto');

const API = 'https://api.mercadopago.com';

async function mpRequest(token, method, endpoint, body, extraHeaders = {}) {
  const res = await fetch(`${API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.message || data.error || JSON.stringify(data);
    const err = new Error(`Mercado Pago ${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Valida um token e devolve a conta dona dele. */
async function validateToken(token) {
  const data = await mpRequest(token, 'GET', '/users/me');
  return { id: data.id, nickname: data.nickname || data.first_name || String(data.id) };
}

/**
 * Cria um pagamento PIX.
 * @param {string} token Access Token de quem RECEBE (o dono da plataforma nos aluguéis, o lojista nas vendas)
 * @param {{ reference: string, amountCents: number, description: string, expiresInMinutes: number, notificationUrl?: string, metadata?: object }} p
 * @returns {{ id: string, qrCode: string, qrCodeBase64: string, expiresAt: string }}
 */
async function createPixPayment(token, { reference, amountCents, description, expiresInMinutes, notificationUrl, metadata }) {
  const expiration = new Date(Date.now() + expiresInMinutes * 60 * 1000);

  const body = {
    transaction_amount: Number((amountCents / 100).toFixed(2)),
    description: String(description).slice(0, 200),
    payment_method_id: 'pix',
    external_reference: reference,
    date_of_expiration: expiration.toISOString().replace('Z', '+00:00'),
    payer: { email: `${reference.replace(/[^a-z0-9]/gi, '')}@phymantspay.com` },
    metadata: metadata || {},
  };
  if (notificationUrl) body.notification_url = notificationUrl;

  const data = await mpRequest(token, 'POST', '/v1/payments', body, { 'X-Idempotency-Key': crypto.randomUUID() });

  const tx = data.point_of_interaction && data.point_of_interaction.transaction_data;
  if (!tx || !tx.qr_code) throw new Error('Mercado Pago não retornou o código PIX.');

  return { id: String(data.id), qrCode: tx.qr_code, qrCodeBase64: tx.qr_code_base64, expiresAt: expiration.toISOString() };
}

/** Pagamento completo (status, valor, referência...). */
function getPayment(token, paymentId) {
  return mpRequest(token, 'GET', `/v1/payments/${paymentId}`);
}

async function cancelPayment(token, paymentId) {
  try {
    await mpRequest(token, 'PUT', `/v1/payments/${paymentId}`, { status: 'cancelled' });
  } catch (err) {
    console.warn(`[mercadopago] Não foi possível cancelar ${paymentId}: ${err.message}`);
  }
}

module.exports = { validateToken, createPixPayment, getPayment, cancelPayment };
