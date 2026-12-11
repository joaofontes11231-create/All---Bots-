# Robô Falar — o bot fala em seu nome

## Instalação
1. Node.js 18+.
2. Copie `.env.example` para `.env` e preencha `DISCORD_TOKEN` e `CLIENT_ID`.
   - `CANAL_COMANDO` (opcional): ID do canal onde você usa o comando; em outros canais ele recusa.
   - `USUARIOS_PERMITIDOS` (opcional): IDs separados por vírgula. Vazio = só administradores.
3. `npm install` → `npm run deploy` → `npm start`
4. Convide o bot com os escopos `bot` e `applications.commands`
   e permissões: Ver canais, Enviar mensagens, Inserir links, Anexar arquivos.

## Uso
`/falar canal:#geral mensagem:Olá pessoal!\nBem-vindos`

- `embed:true` envia dentro de um embed
- `anexo` envia imagem/arquivo junto
- `responder` = ID de uma mensagem para o bot responder
- Use `\n` para pular linha
- A confirmação é privada (efêmera): ninguém vê que foi você que usou o comando.

> Dica: ative o Modo Desenvolvedor do Discord (Configurações > Avançado) e clique com o botão direito no canal/mensagem > Copiar ID.
