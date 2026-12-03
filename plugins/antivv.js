import { downloadMediaMessage, downloadContentFromMessage } from '@whiskeysockets/baileys'
import { getDb, saveDb } from '../database/index.js'

const DB_KEY = 'autovv.json'
const DEFAULT_SETTINGS = {
  enabledGroups: [],
  targetJid: '' // If empty, it defaults to the bot's own number
}

function toSmallCaps(text) {
  const map = {
    a: '\u1D00', b: '\u0299', c: '\u1D04', d: '\u1D05', e: '\u1D07',
    f: '\u0493', g: '\u0262', h: '\u029C', i: '\u026A', j: '\u1D0A',
    k: '\u1D0B', l: '\u029F', m: '\u1D0D', n: '\u0274', o: '\u1D0F',
    p: '\u1D18', q: '\u01FA', r: '\u0280', s: 's', t: '\u1D1B',
    u: '\u1D1C', v: '\u1D20', w: '\u1D21', x: 'x', y: '\u028F',
    z: '\u1D22'
  }
  return String(text || '').toLowerCase().split('').map(c => map[c] || c).join('')
}

/* =========================================
   ROBUST EXTRACTION ENGINE
========================================= */
const MEDIA_TYPES = Object.freeze({
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
})

const VIEW_ONCE_WRAPPERS = Object.freeze(['viewOnceMessageV2Extension', 'viewOnceMessageV2', 'viewOnceMessage'])
const TRANSPORT_WRAPPERS = Object.freeze(['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage'])

function isObject(value) { return !!value && typeof value === 'object' && !Buffer.isBuffer(value) }
function inner(node, key) { const value = node?.[key]; return value?.message || value || null }

function directMedia(node) {
  if (!isObject(node)) return null
  for (const [key, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (node[key] && typeof node[key] === 'object') return { mediaType, mediaMsg: node[key] }
  }
  return null
}

function findMedia(node, depth = 0, seen = new Set()) {
  if (!isObject(node) || depth > 16 || seen.has(node)) return null
  seen.add(node)
  const direct = directMedia(node)
  if (direct) return direct
  for (const key of [...VIEW_ONCE_WRAPPERS, ...TRANSPORT_WRAPPERS]) {
    const found = findMedia(inner(node, key), depth + 1, seen)
    if (found) return found
  }
  for (const value of Object.values(node)) {
    if (!isObject(value)) continue
    const found = findMedia(value, depth + 1, seen)
    if (found) return found
  }
  return null
}

function extractViewOnce(node, depth = 0, seen = new Set()) {
  if (!isObject(node) || depth > 16 || seen.has(node)) return null
  seen.add(node)
  const direct = directMedia(node)
  if (direct && direct.mediaMsg.viewOnce === true) return { ...direct, isViewOnce: true }
  
  for (const key of VIEW_ONCE_WRAPPERS) {
    const content = inner(node, key)
    if (!content) continue
    const found = findMedia(content) || extractViewOnce(content, depth + 1, seen)
    if (found) return { ...found, isViewOnce: true }
  }
  for (const key of TRANSPORT_WRAPPERS) {
    const found = extractViewOnce(inner(node, key), depth + 1, seen)
    if (found) return found
  }
  for (const value of Object.values(node)) {
    if (!isObject(value)) continue
    const found = extractViewOnce(value, depth + 1, seen)
    if (found) return found
  }
  return null
}

function hasUsableDescriptor(mediaMsg) {
  return !!(mediaMsg && (mediaMsg.url || mediaMsg.directPath) && mediaMsg.mediaKey)
}

async function streamToBuffer(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function downloadMessageBuffer(sock, fullMessage, found = null, retries = 2) {
  let lastError = null
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      let buffer
      if (fullMessage && typeof downloadMediaMessage === 'function') {
        buffer = await downloadMediaMessage(fullMessage, 'buffer', {}, { logger: console, reuploadRequest: sock.updateMediaMessage })
      } else if (found && hasUsableDescriptor(found.mediaMsg)) {
        buffer = await streamToBuffer(await downloadContentFromMessage(found.mediaMsg, found.mediaType))
      } else {
        throw new Error('The original media descriptor is unavailable')
      }
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Empty media buffer received')
      return buffer
    } catch (error) {
      lastError = error
      if (attempt < retries) await new Promise(resolve => setTimeout(resolve, 600 * attempt))
    }
  }
  throw lastError || new Error('View-once media download failed')
}

/* =========================================
   COMMAND HANDLER
========================================= */
export const autovvCommand = {
  command: ['autovv', 'antivv'],
  category: 'moderation',
  description: 'Auto-forward view once media to a specific JID',

  async run({ sock, message, args, isGroup, isOwner }) {
    const jid = message.key.remoteJid
    if (!jid) return

    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: message })
    const prefix = '.' // Hardcoded for usage examples

    if (!isGroup && !isOwner) return
    if (isGroup) {
      const metadata = await sock.groupMetadata(jid).catch(() => null)
      const sender = message.key.participant || message.key.remoteJid
      const isAdmin = metadata?.participants.find(p => p.id === sender)?.admin
      if (!isAdmin && !isOwner) return
    }

    const action = String(args[0] || '').toLowerCase()
    const value = String(args[1] || '').trim()

    const settings = await getDb(DB_KEY, DEFAULT_SETTINGS)
    if (!Array.isArray(settings.enabledGroups)) settings.enabledGroups = []

    if (action === 'on') {
      if (!settings.enabledGroups.includes(jid)) {
        settings.enabledGroups.push(jid)
        await saveDb(DB_KEY, settings)
      }
      return reply(`✅ *${toSmallCaps('auto-vv enabled for this chat')}*`)
    }

    if (action === 'off') {
      settings.enabledGroups = settings.enabledGroups.filter(id => id !== jid)
      await saveDb(DB_KEY, settings)
      return reply(`❌ *${toSmallCaps('auto-vv disabled for this chat')}*`)
    }

    if (action === 'target') {
      if (!value || !value.includes('@')) return reply(`⚠️ ${toSmallCaps('usage')}: ${prefix}autovv target 923001234567@s.whatsapp.net`)
      settings.targetJid = value
      await saveDb(DB_KEY, settings)
      return reply(`✅ *${toSmallCaps('auto-vv target set to')}* ${value}`)
    }

    // Status Menu
    const isEnabled = settings.enabledGroups.includes(jid)
    const target = settings.targetJid || 'Bot Inbox'

    return reply(
      `👁️ *${toSmallCaps('auto view once settings')}*\n\n` +
      `• *${toSmallCaps('status for this chat')}:* ${isEnabled ? '🟢 ᴏɴ' : '🔴 ᴏꜰꜰ'}\n` +
      `• *${toSmallCaps('destination')}:* ${target}\n\n` +
      `*${toSmallCaps('commands')}:*\n` +
      `▸ ${prefix}autovv on\n` +
      `▸ ${prefix}autovv off\n` +
      `▸ ${prefix}autovv target <jid>`
    )
  }
}

/* =========================================
   LISTENER HANDLER
========================================= */
// Prevent duplicate processing
const processedMsgs = new Set()

export const autovvListener = {
  command: '__autovv_listener',

  async run({ sock, message, isGroup }) {
    try {
      const jid = message.key.remoteJid
      if (!jid || !isGroup || message.key.fromMe) return
      
      // 1. Check if this group is enabled
      const settings = await getDb(DB_KEY, DEFAULT_SETTINGS)
      if (!settings.enabledGroups || !settings.enabledGroups.includes(jid)) return

      // 2. Prevent duplicate processing for the same message
      if (processedMsgs.has(message.key.id)) return
      
      // 3. Try to extract View Once media
      const found = extractViewOnce(message.message) || findMedia(message.message)
      if (!found || !found.isViewOnce) return

      // Mark as processed immediately
      processedMsgs.add(message.key.id)
      setTimeout(() => processedMsgs.delete(message.key.id), 60000)

      console.log(`[AUTOVV] Detected view once media in ${jid} from ${message.key.participant}`)

      // 4. Determine target
      let targetJid = settings.targetJid
      if (!targetJid) {
        // Default to bot's own inbox
        targetJid = sock.user.id.split(':')[0] + '@s.whatsapp.net'
      }

      // 5. Download the media
      const completeMessage = { key: message.key, message: message.message }
      const buffer = await downloadMessageBuffer(sock, completeMessage, found, 3)

      // 6. Format the payload
      const sender = message.key.participant || message.key.remoteJid
      const caption = `👁️ *${toSmallCaps('auto view-once recovered')}*\n\n` +
                      `👤 *${toSmallCaps('sender')}:* @${sender.split('@')[0]}\n` +
                      `👥 *${toSmallCaps('group')}:* ${jid}\n\n` +
                      `> ʀᴀᴢᴀ ᴍᴅ`

      const payload = { caption, mentions: [sender] }
      if (found.mediaType === 'image') payload.image = buffer
      else if (found.mediaType === 'video') { payload.video = buffer; payload.mimetype = found.mediaMsg.mimetype || 'video/mp4' }
      else if (found.mediaType === 'audio') { payload.audio = buffer; payload.mimetype = found.mediaMsg.mimetype || 'audio/mp4'; payload.ptt = true }
      else if (found.mediaType === 'document') { payload.document = buffer; payload.mimetype = found.mediaMsg.mimetype || 'application/octet-stream'; payload.fileName = found.mediaMsg.fileName || 'revealed-file' }
      else return

      // 7. Send to target
      await sock.sendMessage(targetJid, payload)
      
      console.log(`[AUTOVV] Successfully forwarded to ${targetJid}`)

    } catch (err) {
      console.error('[AUTOVV] Failed to recover media:', err.message)
    }
  }
}
