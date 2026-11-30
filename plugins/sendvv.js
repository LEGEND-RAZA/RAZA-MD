import { 
  downloadMediaMessage, 
  generateWAMessageFromContent, 
  proto, 
  prepareWAMessageMedia 
} from '@whiskeysockets/baileys'

const delay = ms => new Promise(r => setTimeout(r, ms))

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

function unwrapMessage(message) {
  let m = message
  for (let i = 0; i < 5; i++) {
    const next = m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message || m?.documentWithCaptionMessage?.message
    if (!next) break
    m = next
  }
  return m
}

export default {
  command: ['sendvv', 'vvall', 'broadcastvv'],
  category: 'owner',
  description: 'Send a View Once message to all groups or a specific target',

  async run({ sock, message, args, isOwner, quotedMessage }) {
    const jid = message.key.remoteJid
    if (!jid) return

    if (!isOwner) {
      return sock.sendMessage(jid, { text: `❌ *${toSmallCaps('only the bot owner can use this command')}*` }, { quoted: message })
    }

    let targetArg = String(args[0] || '').trim()
    let textArg = args.slice(1).join(' ').trim()

    if (!targetArg) {
      if (quotedMessage) {
        targetArg = 'all'
      } else {
        return sock.sendMessage(jid, {
          text: `╭─❒ *${toSmallCaps('view once broadcast')}* ❒\n` +
                `│\n` +
                `│ *${toSmallCaps('reply to text/media with')}:*\n` +
                `│ .sendvv (sends to all groups)\n` +
                `│ .sendvv 923001234567\n` +
                `│ .sendvv 120363xxx@g.us\n` +
                `│ .sendvv https://chat.whatsapp.com/xxx\n` +
                `│\n` +
                `│ *${toSmallCaps('or send plain text')}:*\n` +
                `│ .sendvv all Hello World\n` +
                `╰────────────`
        }, { quoted: message })
      }
    }

    // 1. Prepare the Content
    let innerContent = null

    if (quotedMessage) {
      const unwrapped = unwrapMessage(quotedMessage)
      const mediaType = Object.keys(unwrapped || {})[0]

      if (['imageMessage', 'videoMessage', 'audioMessage'].includes(mediaType)) {
        await sock.sendMessage(jid, { text: `⏳ *${toSmallCaps('downloading and re-uploading media...')}*` }, { quoted: message })
        try {
          // 1. Download the buffer
          const buffer = await downloadMediaMessage(
            { message: quotedMessage },
            'buffer',
            {},
            { logger: console, reuploadRequest: sock.updateMediaMessage }
          )
          
          // 2. Prepare media for upload (this fixes the ViewOnce issue)
          const mediaKey = mediaType.replace('Message', '') // image, video, audio
          const mediaMsg = await prepareWAMessageMedia(
            { [mediaKey]: buffer }, 
            { upload: sock.waUploadToServer }
          )

          // 3. Add viewOnce and caption to the newly uploaded media
          const finalMedia = mediaMsg[mediaType]
          finalMedia.viewOnce = true
          finalMedia.caption = textArg || unwrapped[mediaType].caption || ''

          innerContent = { [mediaType]: finalMedia }
        } catch (err) {
          console.error('[SENDVV] Upload failed:', err)
          return sock.sendMessage(jid, { text: `❌ *${toSmallCaps('failed to prepare media.')}*` }, { quoted: message })
        }
      } else {
        // It's a text message
        const quotedText = unwrapped.conversation || unwrapped.extendedTextMessage?.text || ''
        innerContent = { extendedTextMessage: { text: textArg || quotedText } }
      }
    } else {
      if (!textArg) {
        return sock.sendMessage(jid, { text: `⚠️ *${toSmallCaps('reply to a message or type text after the command')}*` }, { quoted: message })
      }
      innerContent = { extendedTextMessage: { text: textArg } }
    }

    if (!innerContent) return

    // 2. Resolve Targets
    let targets = []

    if (targetArg.toLowerCase() === 'all') {
      await sock.sendMessage(jid, { text: `⏳ *${toSmallCaps('fetching all groups...')}*` }, { quoted: message })
      const groups = await sock.groupFetchAllParticipating()
      targets = Object.keys(groups)
    } else if (targetArg.includes('chat.whatsapp.com/')) {
      const code = targetArg.split('chat.whatsapp.com/')[1]?.split(/[\s?]/)[0]
      if (!code) return sock.sendMessage(jid, { text: `❌ *${toSmallCaps('invalid invite link')}*` }, { quoted: message })
      try {
        await sock.sendMessage(jid, { text: `⏳ *${toSmallCaps('joining group from link...')}*` }, { quoted: message })
        const groupJid = await sock.groupAcceptInvite(code)
        if (!groupJid) throw new Error('Invalid link')
        targets = [groupJid]
      } catch (e) {
        return sock.sendMessage(jid, { text: `❌ *${toSmallCaps('failed to join group')}*` }, { quoted: message })
      }
    } else {
      if (targetArg.includes('@')) {
        targets = [targetArg]
      } else {
        targets = [`${targetArg.replace(/\D/g, '')}@s.whatsapp.net`]
      }
    }

    if (!targets.length) {
      return sock.sendMessage(jid, { text: `❌ *${toSmallCaps('no targets found')}*` }, { quoted: message })
    }

    await sock.sendMessage(jid, { text: `📢 *${toSmallCaps(`sending view once to ${targets.length} target(s)...`)}*` }, { quoted: message })

    // 3. Construct ViewOnce Payload
    const viewOncePayload = {
      viewOnceMessageV2: {
        message: {
          messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2
          },
          ...innerContent
        }
      }
    }

    const protoMsg = proto.Message.fromObject(viewOncePayload)
    let success = 0
    let failed = 0

    // 4. Send Loop (With 1-second delay)
    for (const target of targets) {
      try {
        const msg = generateWAMessageFromContent(target, protoMsg, { userJid: sock.user.id })
        await sock.relayMessage(target, msg.message, { messageId: msg.key.id })
        success++
      } catch (e) {
        console.error(`[SENDVV] Failed to send to ${target}:`, e.message)
        failed++
      }
      
      await delay(1000)
    }

    return sock.sendMessage(jid, {
      text: `✅ *${toSmallCaps('view once broadcast completed')}*\n\n` +
            `├ *${toSmallCaps('success')}:* ${success}\n` +
            `├ *${toSmallCaps('failed')}:* ${failed}`
    }, { quoted: message })
  }
}
