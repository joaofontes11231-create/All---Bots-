// Comando de texto "+Sistema": mostra o estado do bot, do token e dos erros.
// Só responde ao(s) dono(s) (OWNER_IDS) e só no canal SISTEMA_CHANNEL_ID.
const config = require('../config');
const database = require('../database');
const platform = require('./platform');
const crypto = require('./crypto');
const embeds = require('../utils/embeds');
const painel = require('../commands/painelproduto');
const backup = require('./backup');

const OK = '✅';
const WARN = '⚠️';
const BAD = '❌';

const mask = (t) => (t && t.length > 12 ? `${t.slice(0, 8)}…${t.slice(-4)}` : t ? '****' : '—');
const cut = (t, n = 300) => (String(t).length > n ? `${String(t).slice(0, n)}…` : String(t));

async function http(url, token) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, status: 0, json: {}, ms: Date.now() - t0, error: `${e.cause?.code || e.name}: ${e.message}` };
  }
}

/** Testa UM token no Mercado Pago sem criar nenhum pagamento. */
async function testarToken(rotulo, token, problemas) {
  if (!token) return `${rotulo}: ${WARN} não definido`;
  const linhas = [`**${rotulo}:** \`${mask(token)}\` (${token.startsWith('TEST-') ? 'TESTE' : token.startsWith('APP_USR-') ? 'produção' : 'formato desconhecido'})`];
  if (token.startsWith('TEST-')) {
    problemas.push(`${WARN} Token de TESTE: os Pix gerados não são pagamentos reais.`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(token)) problemas.push(`${BAD} ${rotulo}: o token tem espaços, aspas ou caracteres inválidos.`);

  const me = await http('https://api.mercadopago.com/users/me', token);
  if (me.ok) {
    linhas.push(`${OK} Token válido — conta **${me.json.nickname || me.json.first_name || me.json.id}** (id ${me.json.id}, ${me.json.site_id || '?'}) · ${me.ms}ms`);
  } else if (me.status === 0) {
    linhas.push(`${BAD} Sem conexão com o Mercado Pago: ${me.error}`);
    problemas.push(`${BAD} ${rotulo}: sem conexão com o Mercado Pago (${me.error}).`);
    return linhas.join('\n');
  } else {
    const msg = painel.descreverErroMP(me.status, me.json);
    linhas.push(`${BAD} Token recusado (HTTP ${me.status}): ${cut(msg)}`);
    problemas.push(`${BAD} ${rotulo}: token recusado pelo Mercado Pago (HTTP ${me.status}) — ${cut(msg, 150)}`);
    return linhas.join('\n');
  }

  const pm = await http('https://api.mercadopago.com/v1/payment_methods', token);
  if (pm.ok && Array.isArray(pm.json)) {
    const pix = pm.json.find((m) => m.id === 'pix');
    if (pix && pix.status === 'active') linhas.push(`${OK} Pix disponível na conta`);
    else {
      linhas.push(`${BAD} Pix **não** está ativo nesta conta (ative uma chave Pix no app do Mercado Pago).`);
      problemas.push(`${BAD} ${rotulo}: Pix não está ativo na conta do Mercado Pago.`);
    }
  } else {
    const msg = painel.descreverErroMP(pm.status, pm.json);
    linhas.push(`${WARN} Não consegui consultar os meios de pagamento (HTTP ${pm.status || 'rede'}): ${cut(pm.error || msg, 200)}`);
  }
  return linhas.join('\n');
}

async function montarRelatorio(client) {
  const problemas = [];
  const secoes = [];

  // ---- Bot ----
  const up = Math.floor(process.uptime());
  const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60);
  secoes.push({
    name: '🤖 Bot',
    value: [
      `${OK} Online como **${client.user.tag}**`,
      `Ping: ${client.ws.ping}ms · Servidores: ${client.guilds.cache.size}`,
      `Ligado há ${h}h ${m}min · Node ${process.version} · RAM ${Math.round(process.memoryUsage().rss / 1048576)}MB`,
    ].join('\n'),
  });

  // ---- Banco + criptografia ----
  const infra = [];
  try {
    database.db.prepare('SELECT 1 AS ok').get();
    infra.push(`${OK} Banco de dados respondendo`);
  } catch (e) {
    infra.push(`${BAD} Banco de dados: ${e.message}`);
    problemas.push(`${BAD} Banco de dados: ${e.message}`);
  }
  try {
    const r = crypto.decrypt(crypto.encrypt('teste'));
    if (r !== 'teste') throw new Error('o resultado da criptografia não confere');
    infra.push(`${OK} Criptografia (ENCRYPTION_KEY) ok`);
  } catch (e) {
    infra.push(`${BAD} Criptografia: ${e.message}`);
    problemas.push(`${BAD} ENCRYPTION_KEY: ${e.message}`);
  }
  const bk = backup.status();
  if (!bk.enabled) infra.push(`${WARN} Backup no Discord desligado (BACKUP_CHANNEL_ID vazio)`);
  else if (bk.lastError) {
    infra.push(`${BAD} Backup no Discord falhou: ${cut(bk.lastError, 200)}`);
    problemas.push(`${BAD} Backup no Discord: ${cut(bk.lastError, 150)}`);
  } else infra.push(`${bk.lastOk ? OK : WARN} Backup no Discord: ${bk.lastOk ? `último <t:${Math.floor(bk.lastOk / 1000)}:R>` : 'ainda não executado'}`);
  secoes.push({ name: '🗄️ Banco e segurança', value: infra.join('\n') });

  // ---- Configuração (.env) ----
  const cfg = [];
  const checa = (nome, ok, dica) => {
    cfg.push(`${ok ? OK : BAD} ${nome}`);
    if (!ok) problemas.push(`${BAD} .env: ${nome} — ${dica}`);
  };
  checa('DISCORD_TOKEN', !!config.token, 'falta o token do bot');
  checa('CLIENT_ID', /^\d{17,20}$/.test(config.clientId || ''), 'deve ser o ID numérico da aplicação');
  checa('OWNER_IDS', config.ownerIds.length > 0, 'defina seu ID de usuário');
  checa('MAIN_GUILD_ID', /^\d{17,20}$/.test(config.mainGuildId || ''), 'defina o ID do seu servidor');
  if (config.guildId) cfg.push(`${WARN} GUILD_ID preenchido (${config.guildId}): comandos só nesse servidor (modo teste)`);
  secoes.push({ name: '⚙️ Configuração', value: cfg.join('\n') });

  // ---- Mercado Pago ----
  let painelTok = null;
  try {
    painelTok = platform.platformToken();
  } catch {
    /* tratado abaixo */
  }
  const envTok = config.platformMpToken || '';
  const usado = painel.getToken();
  const fonte = !usado ? 'nenhum' : usado === envTok ? '.env' : 'painel (/admin token)';
  const mp = [`Token em uso pelo painel produto: **${fonte}**`];
  if (!usado) {
    problemas.push(`${BAD} Mercado Pago: nenhum token configurado (MP_ACCESS_TOKEN no .env).`);
  } else {
    mp.push(await testarToken('Token em uso', usado, problemas));
    if (envTok && envTok !== usado) mp.push(await testarToken('Token do .env (não usado)', envTok, problemas));
  }
  secoes.push({ name: '💳 Mercado Pago', value: cut(mp.join('\n\n'), 1020) });

  // ---- Painel produto ----
  const r = painel.resumo();
  const pp = [
    `${r.produtos ? OK : WARN} Produtos cadastrados: **${r.produtos}** · Pix pendentes: **${r.pendentes}** · Entregas feitas: **${r.entregues}**`,
  ];
  if (r.ultimoErro) {
    pp.push(`${BAD} Último erro (<t:${Math.floor(r.ultimoErroEm / 1000)}:R>):\n\`\`\`${cut(r.ultimoErro, 400)}\`\`\``);
    problemas.push(`${WARN} Painel produto — último erro: ${cut(r.ultimoErro, 200)}`);
  } else pp.push(`${OK} Nenhum erro registrado desde que o bot ligou`);
  secoes.push({ name: '🛒 Painel produto', value: cut(pp.join('\n'), 1020) });

  // ---- Servidor web / webhook ----
  const web = [];
  const local = await http(`http://127.0.0.1:${config.port}/health`);
  if (local.ok) web.push(`${OK} Servidor interno na porta ${config.port}`);
  else {
    web.push(`${BAD} Servidor interno (porta ${config.port}): ${local.error || 'HTTP ' + local.status}`);
    problemas.push(`${BAD} Servidor web interno não respondeu na porta ${config.port}.`);
  }
  if (config.publicUrl) {
    const pub = await http(`${config.publicUrl}/health`);
    if (pub.ok) web.push(`${OK} PUBLIC_URL acessível (${config.publicUrl})`);
    else
      web.push(
        `${WARN} PUBLIC_URL (${config.publicUrl}) não respondeu: ${pub.error || 'HTTP ' + pub.status}. ` +
          `Sem isso o Mercado Pago não avisa na hora — o bot confere a cada ${config.paymentCheckInterval / 1000}s e entrega do mesmo jeito.`
      );
  } else web.push(`${WARN} PUBLIC_URL vazio: pagamentos são conferidos a cada ${config.paymentCheckInterval / 1000}s (funciona normalmente).`);
  secoes.push({ name: '🌐 Web / Webhook', value: cut(web.join('\n'), 1020) });

  const temErro = problemas.some((p) => p.startsWith(BAD));
  const embed = (temErro ? embeds.error : problemas.length ? embeds.warning : embeds.success)(
    temErro ? `Encontrei **${problemas.filter((p) => p.startsWith(BAD)).length}** problema(s) que precisam de correção.` : problemas.length ? 'Funcionando, com avisos.' : 'Tudo funcionando.',
    temErro ? '🔴 Sistema com erro' : problemas.length ? '🟡 Sistema com avisos' : '🟢 Sistema OK'
  );
  embed.addFields(secoes);
  if (problemas.length) embed.addFields({ name: '🧾 Resumo dos problemas', value: cut(problemas.map((p) => `• ${p}`).join('\n'), 1020) });
  return embed;
}

/** Ligue em Events.MessageCreate. */
async function onMessage(client, message) {
  if (message.author.bot || !message.guild) return;
  if (!/^\+sistema\b/i.test(message.content.trim())) return;
  if (!config.systemChannelId || message.channelId !== config.systemChannelId) return;
  if (!config.ownerIds.includes(message.author.id)) return;

  const espera = await message.reply({ content: '🔎 Verificando o sistema…', allowedMentions: { repliedUser: false } }).catch(() => null);
  let payload;
  try {
    payload = { content: '', embeds: [await montarRelatorio(client)], allowedMentions: { repliedUser: false } };
  } catch (e) {
    console.error('[+Sistema]', e);
    payload = { content: '', embeds: [embeds.error(`Falha ao montar o relatório:\n\`\`\`${cut(e.stack || e.message, 900)}\`\`\``)] };
  }
  if (espera) await espera.edit(payload).catch(() => message.channel.send(payload).catch(() => {}));
  else await message.channel.send(payload).catch(() => {});
}

module.exports = { onMessage, montarRelatorio };
