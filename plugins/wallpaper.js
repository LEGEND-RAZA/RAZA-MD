import { downloadMediaMessage, prepareWAMessageMedia, generateWAMessageFromContent, proto } from '@whiskeysockets/baileys'
import sharp from 'sharp'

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

function unwrap(message) {
  let current = message
  for (let i = 0; i < 8 && current; i += 1) {
    const next = current.ephemeralMessage?.message
      || current.viewOnceMessage?.message
      || current.viewOnceMessageV2?.message
      || current.viewOnceMessageV2Extension?.message
      || current.documentWithCaptionMessage?.message
    if (!next) break
    current = next
  }
  return current
}

function getImageMessage(msg) {
  if (!msg) return null
  const inner = unwrap(msg)
  return inner?.imageMessage || null
}

// Internal function to send the wallpaper theme payload
async function applyWallpaper(sock, jid, buffer) {
  // Upload the image to WhatsApp servers
  const media = await prepareWAMessageMedia(
    { image: buffer },
    { upload: sock.waUploadToServer }
  )

  // Construct the Chat Theme payload
  const payload = {
    messageContextInfo: {
      deviceListMetadata: {},
      deviceListMetadataVersion: 2
    },
    chatThemeSetting: {
      settingTimestampMs: Date.now(),
      colorSchemeId: 'DEFAULT', 
      wallpaper: {
        image: media.imageMessage 
      }
    }
  }

  const protoMsg = proto.Message.fromObject(payload)
  const msg = generateWAMessageFromContent(jid, protoMsg, { userJid: sock.user.id })
  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id })
}

export default {
  command: ['wallpaper', 'setwallpaper', 'wp', 'setwp'],
  category: 'media',
  description: 'Change this group\'s wallpaper for everyone',
  groupOnly: true,

  async run(ctx) {
    const { sock, message, args, isGroup } = ctx
    const msg = message || ctx.msg
    if (!sock || !msg) return

    const jid = msg.key.remoteJid
    if (!jid || !isGroup) return

    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg })
    const react = (emoji) => sock.sendMessage(jid, { react: { text: emoji, key: msg.key } }).catch(() => {})

    const input = String(args.join(' ')).trim()

    // 1. Help Menu
    if (['list', 'presets', 'help'].includes(input.toLowerCase())) {
      return reply(
        `🖼️ *${toSmallCaps('group wallpaper')}*\n\n` +
        `• ${toSmallCaps('reply to a photo with')} .wallpaper\n` +
        `• ${toSmallCaps('or use a direct image url')}:\n` +
        `.wallpaper https://example.com/image.jpg`
      )
    }

    // 2. Find the image source
    let buffer = null

    try {
      if (input && input.startsWith('http')) {
        // Fetch from URL
        await react('⏳')
        const res = await fetch(input, { signal: AbortSignal.timeout(15000) })
        if (!res.ok) throw new Error('Failed to download image from URL')
        buffer = Buffer.from(await res.arrayBuffer())
      } else {
        // Check for replied image
        const quotedMsg = ctx.quotedMessage
        const quotedImage = getImageMessage(quotedMsg)
        const directImage = getImageMessage(msg.message)

        if (quotedImage || directImage) {
          await react('⏳')
          buffer = await downloadMediaMessage(
            { message: quotedImage ? quotedMsg : msg.message },
            'buffer',
            {},
            { logger: console, reuploadRequest: sock.updateMediaMessage }
          )
        }
      }

      if (!buffer) {
        return reply(`🖼️ ${toSmallCaps('send an image url, or reply to a photo with')} .wallpaper`)
      }

      // 3. Apply the wallpaper
      await applyWallpaper(sock, jid, buffer)
      
      await react('✅')
      return reply(`✅ *${toSmallCaps('group wallpaper updated for everyone.')}*`)

    } catch (error) {
      console.error('[wallpaper] failed:', error)
      await react('❌')
      return reply(`❌ ${toSmallCaps('could not update the group wallpaper:')} ${error.message || 'unknown error'}`)
    }
  }
}
