# 🛍️ Phymants Pay v2

Plataforma 100% automática: você **aluga** o seu bot de vendas por Pix (token Mercado Pago **seu**), o cliente instala em **1 servidor**, e a loja dele roda com vitrines, carrinhos privados e entrega automática. Você controla tudo pelo **Discord (`/admin`)** e pelo **site**.

## Instalação
```bash
cp .env.example .env      # preencha DISCORD_TOKEN, CLIENT_ID, MAIN_GUILD_ID, ENCRYPTION_KEY, OWNER_IDS, WEB_PASSWORD
npm install
npm run deploy            # registra comandos (/admin só no SEU servidor; clientes recebem /hospedar /paineldono /ajuda)
npm start
```
Node ≥ 22.13. Convite do bot: gerado pelo próprio sistema (inclui "Ver registro de auditoria" para vincular 1 servidor por hospedagem).

## Para você (dono) — só no seu servidor
- `/admin painel`: **adicionar/remover dias**, **bloquear/desbloquear**, **sincronizar painéis**, lista de hospedagens, **planos** (7/15/30… e valores), **termos**, **imagem (URL) do painel**, **token Mercado Pago**.
- `/admin publicar`: publica o painel FIXO de aluguel. `/admin logs`: canal de logs.
- Toda ação avisa o cliente por **DM** e vale **na hora** (vitrines publicadas reativam/bloqueiam instantaneamente).

## Site do dono (24h, atualiza a cada 1s)
Abra `http://SEU_IP:3000` e entre com `WEB_PASSWORD` (use HTTPS por proxy reverso: Caddy/Nginx/Cloudflare Tunnel).
Lista de clientes com **ATIVO/DESLIGADO**, vencimento em contagem regressiva; botão **Perfil** mostra ID de quem hospedou, ID/nome do servidor, lojas (vitrines, estoque, publicadas), pagamento, vendas, carrinhos abertos; **+7/+15/+30/−dias, bloquear/desbloquear**, edição de planos e imagem do painel. Roda no mesmo processo do bot, por isso o que muda ali muda no Discord na hora.

## Fluxo do cliente
1. Painel de aluguel → escolhe o plano (menu) → canal privado `aluguel-usuario`.
2. **Aceitar Termos** → Pix Copia e Cola liberado na hora (sem aprovação sua).
3. Pagou → dias **somados** ao prazo, convite oficial enviado (canal + DM). **1 servidor por hospedagem** (outros servidores: o bot sai sozinho).
4. No servidor dele: `/hospedar` (categoria da loja, logs privados, categoria de carrinhos) e `/paineldono` (dias, vitrines em 2 etapas, enviar, sincronizar, resetar só o que o bot criou, Mercado Pago).
- Aviso 1 dia antes do vencimento; vencido = bloqueio automático; renovou = volta na hora.
- O cliente **não** tem acesso a nenhum comando de dono/aluguel.

## Vendas do lojista
Botão da vitrine → carrinho privado `carrinho-comprador` (comprador + lojista) já com produto, valor e **Pix Copia e Cola** → entrega no próprio carrinho → log em tempo real no canal privado do lojista → **Fechar carrinho** apaga o canal.
- Estoque limitado: 1 item por linha, o primeiro da fila é reservado ao abrir o carrinho e entregue ao pagar; vitrine atualiza sozinha e vira **Esgotado**. Infinito: entrega o conteúdo padrão sempre.
- **Mercado Pago do lojista conectado** (`/paineldono` → 💳): confirmação **100% automática**.
- **Só chave Pix**: o código Copia e Cola é gerado, mas o Pix cai direto na conta do lojista e **nenhum bot consegue ver isso**; o lojista confirma no botão do carrinho.

## Segurança
Tokens Mercado Pago criptografados (AES-256-GCM); pagamentos sempre conferidos na API (valor + referência); webhook nunca é confiado; entregas idempotentes; site com senha, cookie HttpOnly/SameSite, proteção CSRF e bloqueio por tentativas.

## Comando +Sistema
Digite `+Sistema` no canal cujo ID está em `SISTEMA_CHANNEL_ID` (só donos em `OWNER_IDS`). O bot responde com o estado do bot, banco, criptografia, `.env`, teste do token do Mercado Pago (sem cobrar nada), webhook e o **último erro** do painel produto. Requer **Message Content Intent** ligada no Portal do Discord.
