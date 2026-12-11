# Phymants Pay 24h GRÁTIS no Render (sem Oracle, sem cartão de CNPJ/CEP)

Bot + site rodam juntos no Render (plano grátis). Como o plano grátis **apaga os arquivos a cada reinício**,
o bot guarda um **backup do banco num canal privado do seu Discord** e **restaura sozinho** ao ligar.
O UptimeRobot (grátis) "bate" no site a cada 5 min para o Render não deixar o serviço dormir.

## 1. GitHub (grátis)
1. Crie conta em github.com → **New repository** → nome `phymants-pay` → **Private** → Create.
2. **uploading an existing file** → arraste TODO o conteúdo desta pasta (não existe `.env` aqui; nunca envie o seu) → Commit.

## 2. Canal de backup no Discord
1. No seu servidor, crie um canal **privado** `#backup-banco` (só você e o bot veem).
2. Dê ao bot, nesse canal: Ver canal, Enviar mensagens, Anexar arquivos, Ler histórico.
3. Botão direito no canal → **Copiar ID do canal**.

## 3. Render
1. render.com → entre com o GitHub → **New → Web Service** → escolha o repositório.
2. Language/Runtime: **Docker**. Instance Type: **Free**. Região: a mais perto (ex.: Ohio/Virginia).
3. **Environment Variables → Add from .env**: cole o conteúdo do seu `.env`,
   **apague a linha `PORT`** e **acrescente** `BACKUP_CHANNEL_ID=ID_DO_CANAL`.
4. **Deploy**. Quando ficar "Live", copie o endereço `https://NOME.onrender.com`.
5. Em Environment, mude `PUBLIC_URL` para esse endereço e salve (reinicia sozinho).

## 4. Manter acordado (UptimeRobot)
uptimerobot.com → conta grátis → **Add New Monitor** → HTTP(s) → URL `https://NOME.onrender.com/health` → intervalo **5 minutos**.

## 5. Depois
- **Desligue o bot no seu PC** (dois bots = respostas em dobro).
- Rode `npm run deploy` uma vez no PC (registra a opção `categoria` do `/painelproduto`).
- Digite `+Sistema`: a linha **Backup no Discord** deve mostrar "último ...". Teste a restauração: Render → **Manual Deploy → Restart**; no log deve aparecer `[restore] ✅ Dados restaurados`.

## Limites (leia)
- Se o Render reiniciar de repente, você pode perder até ~2 min de dados (intervalo do backup). Em reinício normal o bot faz um último backup antes de sair.
- O Render pode reiniciar o serviço quando quiser; leva cerca de 1 min para voltar.
- O plano grátis tem 750 h/mês (dá para 1 serviço ligado o mês todo).
- O backup contém o banco (tokens guardados criptografados com a `ENCRYPTION_KEY`, que fica só nas variáveis do Render). Mantenha o canal privado e **guarde uma cópia da ENCRYPTION_KEY**.
