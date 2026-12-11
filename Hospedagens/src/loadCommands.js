const fs = require('node:fs');
const path = require('node:path');

/** Carrega todos os comandos de src/commands em um Map<nome, módulo>. */
function loadCommands() {
  const dir = path.join(__dirname, 'commands');
  const commands = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const command = require(path.join(dir, file));
    if (!command.data || !command.execute) {
      console.warn(`[comandos] ${file} ignorado (faltam "data" ou "execute").`);
      continue;
    }
    commands.set(command.data.name, command);
  }
  return commands;
}

module.exports = { loadCommands };
