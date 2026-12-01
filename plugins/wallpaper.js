import { downloadMediaMessage, prepareWAMessageMedia, generateWAMessageFromContent, proto } from '@whiskeysockets/baileys'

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

export default {
  command: ['setwallpaper', 'settheme'],
  category: 'tools',
  description: 'Set a custom wallpaper for the chat',

  async run({ sock, message, quotedMessage }) {
    const jid = message.key.remoteJid
    if (!jid) return

    // Check if replying to an image or the command itself has an image
    let targetMessage = null
    if (quotedMessage && quotedMessage.imageMessage) {
      targetMessage = quotedMessage
    } else if (message.message && message.message.imageMessage) {
      targetMessage = message.message
    }

    if (!targetMessage) {
      return sock.sendMessage(jid, {
        text: `⚠️ *${toSmallCaps('reply to an image with')} .setwallpaper*`
      }, { quoted: message })
    }

    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: message.key } })
      await sock.sendMessage(jid, {
        text: `⏳ *${toSmallCaps('setting the wallpaper...')}*`
      }, { quoted: message })

      // Download the image
      const buffer = await downloadMediaMessage(
        { message: targetMessage },
        'buffer',
        {},
        { logger: console, reuploadRequest: sock.updateMediaMessage }
      )

      // Upload the image to WhatsApp servers
      const media = await prepareWAMessageMedia(
        { image: buffer },
        { upload: sock.waUploadToServer }
      )

      // Construct the Chat Theme payload
      const themePayload = {
        messageContextInfo: {
          deviceListMetadata: {},
          deviceListMetadataVersion: 2
        },
        chatThemeSetting: {
          settingTimestampMs: Date.now(),
          colorSchemeId: 'RAZA_MD_THEME',
          wallpaper: {
            image: media.imageMessage 
          }
        }
      }

      const protoMsg = proto.Message.fromObject(themePayload)

      // Send the theme payload to the chat
      const msg = generateWAMessageFromContent(jid, protoMsg, { userJid: sock.user.id })
      await sock.relayMessage(jid, msg.message, { messageId: msg.key.id })

      await sock.sendMessage(jid, { react: { text: '✅', key: message.key } })

      // 🚀 SIMPLE REPLY
      return sock.sendMessage(jid, { 
        text: `✅ *${toSmallCaps('wallpaper set for this chat.')}*` 
      }, { quoted: message })

    } catch (error) {
      console.error('[SETWALLPAPER ERROR]:', error)
      await sock.sendMessage(jid, { react: { text: '❌', key: message.key } })
      return sock.sendMessage(jid, {
        text: `❌ *${toSmallCaps('failed to set wallpaper.')}*\n\n_${error.message}_`
      }, { quoted: message })
    }
  }
}
