const http = require("http");

// Servidor HTTP único para o Railway / UptimeRobot
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Vertice Bots Online");
}).listen(PORT, () => console.log("HTTP ativo na porta " + PORT));

// Inicia os bots
require("./vendas/index.js"); // confira se o arquivo dentro da pasta chama index.js mesmo
require("./drops/index.js");
require("./entradas/index.js");
require("./falar/index.js");
require("./hospedagens/index.js");