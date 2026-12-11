// Mini servidor HTTP para hospedagens "Web Service" (Render): abre a porta exigida
// e faz auto-ping para o serviço não dormir por inatividade.
const http = require('http');

function iniciar() {
  const port = Number(process.env.PORT) || 3000;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bot online ✅');
  });
  server.on('error', (e) => console.error('[web] erro:', e.message));
  server.listen(port, '0.0.0.0', () => console.log(`[web] HTTP na porta ${port}`));

  const url = process.env.RENDER_EXTERNAL_URL || process.env.KEEPALIVE_URL;
  if (url) {
    setInterval(() => fetch(url).catch(() => {}), 10 * 60 * 1000);
    console.log(`[web] Auto-ping a cada 10 min em ${url}`);
  }
}

module.exports = { iniciar };
