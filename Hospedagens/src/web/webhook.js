const http = require('node:http');
const config = require('../config');
const database = require('../database');
const rentals = require('../services/rentals');
const carts = require('../services/carts');
const site = require('./site');

/**
 * Servidor HTTP único:
 *  - GET  /health                          → verificação de saúde (Docker/uptime)
 *  - POST /webhook/mercadopago/platform    → pagamentos de ALUGUEL (token do dono)
 *  - POST /webhook/mercadopago/:guildId    → pagamentos de VENDAS (token do lojista)
 *  - /  e /api/*                           → site do dono
 * O corpo do webhook NÃO é confiável: só serve de gatilho para consultar a API do Mercado Pago.
 */
function startWebhookServer(client) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ready: client.isReady() }));
    }

    const match = url.pathname.match(/^\/webhook\/mercadopago\/(platform|\d{5,25})$/);
    if (req.method === 'POST' && match) {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 20000) req.destroy();
      });
      req.on('end', () => {
        res.writeHead(200).end('ok'); // responde logo; o MP reenvia se demorarmos
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          /* corpo inválido */
        }
        const type = body.type || url.searchParams.get('type') || url.searchParams.get('topic');
        const paymentId = (body.data && body.data.id) || url.searchParams.get('data.id') || url.searchParams.get('id');
        if (type !== 'payment' || !paymentId) return;
        handlePaymentNotification(client, match[1], String(paymentId)).catch((err) => console.warn(`[webhook] ${err.message}`));
      });
      return;
    }

    try {
      if (await site.handle(client, req, res)) return;
    } catch (err) {
      console.warn(`[site] ${err.message}`);
      if (!res.headersSent) res.writeHead(500).end();
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(config.port, () => {
    console.log(`[web] HTTP na porta ${config.port}${config.webPassword ? ' (site do dono ligado)' : ' (site do dono DESLIGADO: defina WEB_PASSWORD)'}.`);
  });
  return server;
}

async function handlePaymentNotification(client, target, paymentId) {
  if (target === 'platform') {
    const order = database.rentalByPayment(paymentId);
    if (order) await rentals.syncRental(client, order);
    return;
  }
  const cart = database.cartByPayment(target, paymentId);
  if (cart) await carts.syncCart(client, cart);
}

module.exports = { startWebhookServer };
