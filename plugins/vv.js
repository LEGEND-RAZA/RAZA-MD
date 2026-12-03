import { downloadMediaMessage, downloadContentFromMessage } from '@whiskeysockets/baileys'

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
   ENGINE: EXTRACT & DOWNLOAD (From Sukuna)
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
  if (direct && direct.mediaMsg.viewOnce === true) return { ...direct, isViewOnce: true, wrapper: 'direct-media-flag' }
  
  for (const key of VIEW_ONCE_WRAPPERS) {
    const content = inner(node, key)
    if (!content) continue
    const found = findMedia(content) || extractViewOnce(content, depth + 1, seen)
    if (found) return { ...found, isViewOnce: true, wrapper: key }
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

async function downloadMessageBuffer(fullMessage, found = null, retries = 2) {
  let lastError = null
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      let buffer
      if (fullMessage && typeof downloadMediaMessage === 'function') {
        // 🚀 FIXED: Using RAZA MD's native downloadMediaMessage
        buffer = await downloadMediaMessage(fullMessage, 'buffer', {}, { logger: console, reuploadRequest: sock.updateMediaMessage })
      } else if (found && hasUsableDescriptor(found.mediaMsg)) {
        // Fallback for stripped messages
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

function mediaPayload(mediaType, buffer, mediaMsg) {
  if (mediaType === 'image') return { image: buffer }
  if (mediaType === 'video') return { video: buffer, mimetype: mediaMsg.mimetype || 'video/mp4' }
  if (mediaType === 'audio') return { audio: buffer, mimetype: mediaMsg.mimetype || 'audio/ogg; codecs=opus', ptt: !!mediaMsg.ptt }
  if (mediaType === 'document') return { document: buffer, mimetype: mediaMsg.mimetype || 'application/octet-stream', fileName: mediaMsg.fileName || 'revealed-file' }
  throw new Error(`Unsupported view-once media type: ${mediaType}`)
}

/* =========================================
   COMMAND
========================================= */
export default {
  command: ['vv', 'viewonce', 'reveal', 'vo'],
  category: 'tools',
  description: 'Reveal a view-once image, video, audio, or document',

  async run(ctx) {
    const { sock, message, quotedMessage } = ctx
    const msg = message || ctx.msg
    if (!sock || !msg) return

    const jid = msg.key.remoteJid
    if (!jid) return

    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg })

    if (!quotedMessage) {
      return reply(`👁️ *${toSmallCaps('view once reveal')}*\n\n❌ ${toSmallCaps('reply directly to a view-once image, video, audio, or document with')} .vv`)
    }

    // 🚀 Use the Sukuna engine to extract the media
    const found = extractViewOnce(quotedMessage) || findMedia(quotedMessage)
    
    if (!found) {
      return reply(`👁️ *${toSmallCaps('view once reveal')}*\n\n❌ ${toSmallCaps('no media was found in the quoted message.')}`)
    }

    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: msg.key } })

      const completeMessage = { key: { remoteJid: jid, id: msg.key.id }, message: quotedMessage }
      
      // 🚀 Download using the robust fallback engine
      const buffer = await downloadMessageBuffer(completeMessage, found, 2)

      const payload = mediaPayload(found.mediaType, buffer, found.mediaMsg)
      
      await sock.sendMessage(jid, payload, { quoted: msg })
      await sock.sendMessage(jid, { react: { text: '✅', key: msg.key } })

    } catch (error) {
      console.error('[VV rebuild] reveal failed:', error.message)
      
      const reason = /404|not found|expired|directpath|url/i.test(error.message)
        ? 'The original whatsapp media descriptor has expired and no local copy is available.'
        : error.message
        
      await sock.sendMessage(jid, { react: { text: '❌', key: msg.key } })
      return reply(`👁️ *${toSmallCaps('view once reveal')}*\n\n❌ ${toSmallCaps('failed to reveal the media.')}\n\n_${reason}_`)
    }
  }
}
