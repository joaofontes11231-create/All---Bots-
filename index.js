const http = require("http");

// Servidor HTTP único para o Railway / UptimeRobot
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Vertice Bots Online");
}).listen(PORT, () => console.log("HTTP ativo na porta " + PORT));

function iniciarBot(caminho) {
  try {
    require(caminho);
    console.log("Carregado:", caminho);
  } catch (err) {
    console.error("Erro ao carregar", caminho, ":", err.message);
  }
}

// Caminhos reais dentro das pastas do repositório
iniciarBot("./Vendas/Vertice Store - Oficial/index.js");
iniciarBot("./Drops/vertice-invite-bot/index.js");
iniciarBot("./Entradas/convites-bot/index.js");
iniciarBot("./Falar/src/index.js");
iniciarBot("./Hospedagens/src/index.js");