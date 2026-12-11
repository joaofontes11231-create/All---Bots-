const config = require('../config');
const database = require('../database');
const platform = require('./platform');

/** DM segura: retorna true se entregue. */
async function dm(client, userId, payload) {
  try {
    const user = await client.users.fetch(userId);
    await user.send(payload);
    return true;
  } catch {
    return false;
  }
}

/** Log do DONO da plataforma: canal configurado; sem canal, vai por DM para os donos. */
async function ownerLog(client, embed) {
  const channelId = platform.ownerLogChannelId();
  if (channelId) {
    try {
      const channel = await client.channels.fetch(channelId);
      await channel.send({ embeds: [embed] });
      return;
    } catch (err) {
      console.warn(`[logs] Canal de logs do dono indisponível: ${err.message}`);
    }
  }
  for (const id of config.ownerIds) await dm(client, id, { embeds: [embed] });
}

/** Canal privado de logs do lojista (se a estrutura já foi criada). Retorna a mensagem enviada ou null. */
async function merchantLog(client, hosting, payload) {
  if (!hosting || !hosting.log_channel) return null;
  try {
    const channel = await client.channels.fetch(hosting.log_channel);
    return await channel.send(payload);
  } catch (err) {
    console.warn(`[logs] Canal de logs do lojista ${hosting.user_id} indisponível: ${err.message}`);
    return null;
  }
}

/** Avisa o lojista por DM e também no canal privado de logs. */
async function notifyHosting(client, hosting, payload) {
  const [sentDm] = await Promise.all([dm(client, hosting.user_id, payload), merchantLog(client, hosting, payload)]);
  return sentDm;
}

module.exports = { dm, ownerLog, merchantLog, notifyHosting };
