const fs = require('fs'), path = require('path'), express = require('express');
const { Client, GatewayIntentBits: I, EmbedBuilder } = require('discord.js');
const { DISCORD_TOKEN, GUILD_ID, PANEL_PASSWORD, PORT = 3000 } = process.env;

// ---------- Banco (JSON) ----------
const FILE = path.join(__dirname, 'data.json');
const def = {
  cfg: {
    welcomeChannel: '', rewardChannel: '', autoRole: '',
    title: '👋 Bem-vindo(a), {user}!',
    text: '{user} entrou no servidor!\n📨 Convidado por **{inviter}**\n👥 Agora somos **{count}** membros.',
    color: '#7c5cff', image: '', useAvatar: true,
    goal: 10,
    dmTitle: '🎁 Você bateu a meta!',
    dmText: 'Parabéns! Você convidou **{goal}** pessoas em **{server}**.\nResgate seu prêmio em {reward}.',
  },
  invites: {},   // inviterId -> contagem atual
  members: {},   // memberId -> inviterId
  rewarded: {},  // inviterId -> true
};
let db = def, mongo = null;
const apply = (x) => { db = { ...def, ...x, cfg: { ...def.cfg, ...(x.cfg || {}) } }; };
async function initDb() {
  if (process.env.MONGODB_URI) {
    try {
      const { MongoClient } = require('mongodb');
      const c = new MongoClient(process.env.MONGODB_URI);
      await c.connect();
      mongo = c.db('convites').collection('state');
      const d = await mongo.findOne({ _id: 'main' });
      if (d) { delete d._id; apply(d); }
      console.log('Banco MongoDB conectado — dados persistentes.');
      return;
    } catch (e) { console.log('Falha no MongoDB, usando arquivo local:', e.message); }
  } else console.log('MONGODB_URI não definida: usando data.json (apaga a cada deploy no Render grátis).');
  try { apply(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
}
let timer;
const save = () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (mongo) mongo.replaceOne({ _id: 'main' }, { _id: 'main', ...db }, { upsert: true }).catch(e => console.log('Erro ao salvar no Mongo:', e.message));
    else fs.writeFile(FILE, JSON.stringify(db), () => {});
  }, 1500);
};

// ---------- Bot ----------
const client = new Client({ intents: [I.Guilds, I.GuildMembers, I.GuildInvites] });
const cache = new Map(); // code -> uses
const events = [];       // últimos eventos (painel)
const sse = new Set();
const push = (e) => { if (e) { events.unshift({ ...e, at: Date.now() }); events.length = Math.min(events.length, 30); } sse.forEach(r => r.write('data: {}\n\n')); };

const fmt = (s, v) => String(s || '').replace(/\{(\w+)\}/g, (_, k) => v[k] ?? `{${k}}`);
const guild = () => client.guilds.cache.get(GUILD_ID);

// aceita ID, <#ID>, #nome ou nome
function resolveChannel(g, val) {
  if (!g || !val) return null;
  const v = String(val).trim(), id = (v.match(/\d{15,}/) || [])[0];
  const name = v.replace(/^#/, '').toLowerCase();
  return g.channels.cache.get(id) || g.channels.cache.find(c => c.isTextBased() && c.name.toLowerCase() === name) || null;
}
function resolveRole(g, val) {
  if (!g || !val) return null;
  const v = String(val).trim(), id = (v.match(/\d{15,}/) || [])[0];
  const name = v.replace(/^@/, '').toLowerCase();
  return g.roles.cache.get(id) || g.roles.cache.find(r => r.name.toLowerCase() === name) || null;
}
const NEED = { ViewChannel: 'Ver Canal', SendMessages: 'Enviar Mensagens', EmbedLinks: 'Inserir Links' };
async function safeSend(ch, payload) {
  const p = ch.permissionsFor(ch.guild.members.me);
  const miss = Object.keys(NEED).filter(k => !p?.has(k)).map(k => NEED[k]);
  if (miss.length) { const msg = `Sem permissão em #${ch.name}: falta ${miss.join(', ')}`; console.log(msg); push({ type: 'error', msg }); return msg; }
  try { await ch.send(payload); return null; }
  catch (e) { console.log('Erro ao enviar:', e.message); push({ type: 'error', msg: e.message }); return e.message; }
}

function buildEmbed(v, user) {
  const c = db.cfg;
  const e = new EmbedBuilder().setColor(c.color || '#7c5cff').setTitle(fmt(c.title, v).slice(0, 256)).setDescription(fmt(c.text, v).slice(0, 4000));
  if (c.useAvatar && user) e.setThumbnail(user.displayAvatarURL({ size: 256 }));
  if (c.image) e.setImage(c.image);
  return e;
}

async function loadInvites(g) {
  try { (await g.invites.fetch()).forEach(i => cache.set(i.code, i.uses || 0)); } catch (e) { console.log('Sem permissão de Gerenciar Servidor:', e.message); }
}

async function findInviter(g) {
  try {
    const now = await g.invites.fetch();
    let used = now.find(i => i.uses > (cache.get(i.code) || 0));
    if (!used) { // convite que acabou (usos máximos) some da lista
      const gone = [...cache.keys()].find(code => !now.has(code));
      if (gone) cache.delete(gone);
    }
    cache.clear(); now.forEach(i => cache.set(i.code, i.uses || 0));
    return used?.inviter || null;
  } catch { return null; }
}

client.once('ready', async () => { console.log(`Bot online: ${client.user.tag}`); const g = guild(); if (!g) console.log('GUILD_ID inválido ou o bot não está nesse servidor!'); if (g) { await g.members.fetch().catch(() => {}); await loadInvites(g); } });
client.on('inviteCreate', i => cache.set(i.code, i.uses || 0));
client.on('inviteDelete', i => cache.delete(i.code));

client.on('guildMemberAdd', async (m) => {
  console.log(`Entrou: ${m.user.tag} (servidor ${m.guild.id})`);
  if (m.guild.id !== GUILD_ID) return console.log('GUILD_ID diferente do servidor onde o membro entrou — confira a variável.');
  if (m.user.bot) return;
  // cargo automático (configurado no site)
  const role = resolveRole(m.guild, db.cfg.autoRole);
  if (role) m.roles.add(role, 'Cargo automático ao entrar').catch(e => { console.log('Não consegui dar o cargo:', e.message); push({ type: 'error', msg: 'Cargo automático: ' + e.message + ' (o cargo do bot precisa ficar acima dele)' }); });
  const inviter = await findInviter(m.guild);
  const iid = inviter?.id;
  if (iid && iid !== m.id) {
    db.members[m.id] = iid;
    db.invites[iid] = (db.invites[iid] || 0) + 1;
    save();
  }
  const count = iid ? db.invites[iid] || 0 : 0;
  const v = { user: `<@${m.id}>`, inviter: iid ? `<@${iid}>` : 'link desconhecido', count: m.guild.memberCount, invites: count, server: m.guild.name, goal: db.cfg.goal };
  const ch = resolveChannel(m.guild, db.cfg.welcomeChannel);
  if (ch) await safeSend(ch, { embeds: [buildEmbed(v, m.user)] });
  else push({ type: 'error', msg: 'Canal de boas-vindas não encontrado. Escolha no painel e clique em Salvar.' });
  push({ type: 'join', user: m.user.username, inviter: inviter?.username || null });

  // meta batida -> DM (1 vez por pessoa)
  if (iid && count >= db.cfg.goal && !db.rewarded[iid]) {
    db.rewarded[iid] = true; save();
    const reward = db.cfg.rewardChannel ? `<#${db.cfg.rewardChannel}>` : 'o canal de resgate';
    const dm = new EmbedBuilder().setColor(db.cfg.color).setTitle(fmt(db.cfg.dmTitle, v)).setDescription(fmt(db.cfg.dmText, { ...v, reward }));
    try { await inviter.send({ embeds: [dm] }); }
    catch { ch?.send({ content: `<@${iid}>`, embeds: [dm] }).catch(() => {}); } // DM fechada
    push({ type: 'goal', user: inviter.username });
  }
});

// Saiu -> só diminui o contador (nenhuma mensagem enviada, sem risco de rate limit)
client.on('guildMemberRemove', (m) => {
  if (m.guild.id !== GUILD_ID) return;
  const iid = db.members[m.id];
  if (iid) {
    db.invites[iid] = Math.max(0, (db.invites[iid] || 0) - 1);
    delete db.members[m.id]; save();
  }
  push({ type: 'leave', user: m.user?.username || m.id });
});

initDb().then(() => client.login(DISCORD_TOKEN));
client.on('error', e => console.log('Erro do client:', e.message));
client.on('shardDisconnect', () => console.log('Bot desconectado do Discord, reconectando…'));

// ---------- Painel ----------
const app = express();
app.use(express.json());
app.get('/health', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));
const PASS = String(PANEL_PASSWORD || '').trim();
if (!PASS) console.log('ATENÇÃO: PANEL_PASSWORD não está definida nas variáveis de ambiente!');
app.get('/api/ping', (req, res) => res.json({ setup: !!PASS }));
const auth = (req, res, next) => PASS && String(req.headers['x-pass'] || req.query.p || '').trim() === PASS ? next() : res.status(401).json({ error: 'senha' });

app.get('/api/state', auth, (req, res) => {
  const g = guild();
  const name = id => client.users.cache.get(id)?.username || id;
  const top = Object.entries(db.invites).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([id, n]) => ({ id, name: name(id), count: n, won: !!db.rewarded[id] }));
  const channels = g ? g.channels.cache.filter(c => c.isTextBased() && !c.isThread() && !c.isVoiceBased()).map(c => ({ id: c.id, name: c.name })) : [];
  const roles = g ? g.roles.cache.filter(r => r.id !== g.id && !r.managed).sort((a, b) => b.position - a.position).map(r => ({ id: r.id, name: r.name })) : [];
  res.json({ cfg: db.cfg, roles, top, events, channels, server: g?.name || 'Servidor', members: g?.memberCount || 0, tracked: Object.keys(db.members).length, winners: Object.keys(db.rewarded).length, bot: client.user?.tag || null });
});

app.post('/api/cfg', auth, (req, res) => {
  const b = req.body || {}, c = db.cfg;
  for (const k of ['welcomeChannel', 'rewardChannel', 'autoRole', 'title', 'text', 'color', 'image', 'dmTitle', 'dmText']) if (typeof b[k] === 'string') c[k] = b[k].trim();
  if (b.goal != null) c.goal = Math.max(1, parseInt(b.goal) || 1);
  if (b.useAvatar != null) c.useAvatar = !!b.useAvatar;
  const g = guild();
  for (const k of ['welcomeChannel', 'rewardChannel']) if (c[k]) c[k] = resolveChannel(g, c[k])?.id || c[k];
  if (c.autoRole) c.autoRole = resolveRole(g, c.autoRole)?.id || c.autoRole;
  save(); push(); res.json({ ok: true });
});

app.post('/api/test', auth, async (req, res) => {
  const g = guild();
  if (!g) return res.status(400).json({ error: 'GUILD_ID inválido ou o bot não está nesse servidor.' });
  const ch = resolveChannel(g, db.cfg.welcomeChannel);
  if (!ch) return res.status(400).json({ error: 'Canal de boas-vindas não encontrado. Escolha um da lista.' });
  const me = client.user;
  const v = { user: `<@${me.id}>`, inviter: '**Fulano**', count: g.memberCount, invites: 1, server: g.name, goal: db.cfg.goal };
  const err = await safeSend(ch, { embeds: [buildEmbed(v, me)] });
  err ? res.status(400).json({ error: err }) : res.json({ ok: true });
});

app.post('/api/reset', auth, (req, res) => { db.invites = {}; db.rewarded = {}; db.members = {}; save(); push(); res.json({ ok: true }); });

app.get('/api/stream', auth, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 3000\n\n'); sse.add(res);
  req.on('close', () => sse.delete(res));
});

app.listen(PORT, () => console.log(`Painel: http://localhost:${PORT}`));

// evita o Render grátis dormir (ele conta acessos na URL pública)
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60 * 1000);
