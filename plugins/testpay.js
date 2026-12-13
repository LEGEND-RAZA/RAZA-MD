import {
  generateWAMessageFromContent,
  generateMessageID,
  proto,
  prepareWAMessageMedia,
  downloadMediaMessage
} from '@whiskeysockets/baileys'

// 🚀 YOUR CUSTOM BACKGROUND IMAGE URL
const DEFAULT_BG_URL = 'https://files.catbox.moe/7wimlh.jpeg'

function unwrap(m) {
  let cur = m
  for (let i = 0; i < 8; i++) {
    const next =
      cur?.ephemeralMessage?.message ||
      cur?.viewOnceMessage?.message ||
      cur?.viewOnceMessageV2?.message ||
      cur?.viewOnceMessageV2Extension?.message ||
      cur?.documentWithCaptionMessage?.message
    if (!next || typeof next !== 'object') break
    cur = next
  }
  return cur
}

function getQuotedText(quotedMessage) {
  if (!quotedMessage) return null
  const inner = unwrap(quotedMessage)
  if (!inner) return null

  const ext = inner.extendedTextMessage
  const img = inner.imageMessage
  const vid = inner.videoMessage

  return ext?.text || img?.caption || vid?.caption || inner.conversation || null
}

export default {
  command: ['tpay'],
  category: 'owner',
  description: 'Send a fake payment request with a custom background',

  async run({ sock, message, args, isOwner, quotedMessage }) {
    const jid = message?.key?.remoteJid
    if (!jid) return

    try {
      if (!isOwner) {
        return sock.sendMessage(jid, { text: '❌ ᴏɴʟʏ ᴛʜᴇ ʙᴏᴛ ᴏᴡɴᴇʀ ᴄᴀɴ ᴜꜱᴇ ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ.' }, { quoted: message })
      }

      let targetJid = null
      let count = 1
      let textArgs = []

      if (args[0] && args[0].endsWith('@g.us')) {
        targetJid = args[0]
        if (args[1] && !isNaN(Number(args[1]))) {
          count = Math.min(Number(args[1]), 500)
          textArgs = args.slice(2)
        } else {
          textArgs = args.slice(1)
        }
      } else {
        textArgs = args
      }

      const customText = textArgs.join(' ').trim()
      const quotedText = getQuotedText(quotedMessage)

      let finalText = customText || quotedText
      if (!finalText) {
        return sock.sendMessage(jid, { text: 'ᴜꜱᴀɢᴇ:\n\n• *.ᴘᴀʏ <ᴛᴇxᴛ>* → ꜱᴇɴᴅ ᴛᴏ ᴀʟʟ ɢʀᴏᴜᴘꜱ\n• *.ᴘᴀʏ <ɢʀᴏᴜᴘ_ᴊɪᴅ> <ᴄᴏᴜɴᴛ>* → ꜱᴇɴᴅ ᴛᴏ ꜱᴘᴇᴄɪꜰɪᴄ ɢʀᴏᴜᴘ\n• *ʀᴇᴘʟʏ ᴛᴏ ᴀɴ ɪᴍᴀɢᴇ ᴡɪᴛʜ .ᴘᴀʏ* → ᴜꜱᴇ ɪᴛ ᴀꜱ ʙᴀᴄᴋɢʀᴏᴜɴᴅ' }, { quoted: message })
      }

      let targets = []
      if (targetJid) {
        targets = [{ id: targetJid, participants: [] }]
        const meta = await sock.groupMetadata(targetJid).catch(() => null)
        if (meta) targets[0].participants = meta.participants.map(p => p.id)
      } else {
        const groupsObj = await sock.groupFetchAllParticipating()
        targets = Object.values(groupsObj)
      }

      if (!targets.length) {
        return sock.sendMessage(jid, { text: '❌ ɴᴏ ɢʀᴏᴜᴘꜱ ꜰᴏᴜɴᴅ.' }, { quoted: message })
      }

      // 🚀 PREPARE BACKGROUND IMAGE
      let bgMedia = null
      await sock.sendMessage(jid, { text: '⏳ ᴜᴘʟᴏᴀᴅɪɴɢ ʙᴀᴄᴋɢʀᴏᴜɴᴅ...' }, { quoted: message })

      try {
        let buffer = null
        
        // Check if user replied to an image
        const inner = unwrap(quotedMessage)
        if (inner?.imageMessage) {
          buffer = await downloadMediaMessage(
            { message: quotedMessage },
            'buffer',
            {},
            { logger: console, reuploadRequest: sock.updateMediaMessage }
          )
        } else {
          // 🚀 Use the Default URL
          const res = await fetch(DEFAULT_BG_URL, { signal: AbortSignal.timeout(15000) })
          if (!res.ok) throw new Error('Failed to fetch default background')
          buffer = Buffer.from(await res.arrayBuffer())
        }

        if (buffer) {
          const uploaded = await prepareWAMessageMedia(
            { image: buffer },
            { upload: sock.waUploadToServer }
          )
          bgMedia = uploaded.imageMessage
        }
      } catch (err) {
        console.error('[PAY] Background upload failed:', err.message)
      }

      const totalMessages = targets.length * count
      await sock.sendMessage(jid, { text: `📢 ꜱᴇɴᴅɪɴɢ ᴘᴀʏᴍᴇɴᴛ (${totalMessages} ᴛᴏᴛᴀʟ)...` }, { quoted: message })

      let success = 0
      let failed = 0
      const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net'

      const buildPayProto = (participants, backgroundImage) => {
        let bgObject = { id: 'DEFAULT' }

        // 🚀 INJECT CUSTOM IMAGE INTO BACKGROUND
        if (backgroundImage) {
          bgObject = {
            id: 'custom_bg_' + Date.now(),
            type: 2, // 2 = CUSTOM
            fileLength: Number(backgroundImage.fileLength) || 0,
            width: backgroundImage.width || 512,
            height: backgroundImage.height || 512,
            mimetype: backgroundImage.mimetype || 'image/jpeg',
            mediaData: {
              fileSha256: backgroundImage.fileSha256,
              mediaKey: backgroundImage.mediaKey,
              fileEncSha256: backgroundImage.fileEncSha256,
              directPath: backgroundImage.directPath,
              mediaKeyTimestamp: backgroundImage.mediaKeyTimestamp,
              url: backgroundImage.url
            }
          }
        }

        return {
          requestPaymentMessage: {
            currencyCodeIso4217: 'USD',
            amount1000: '5000000',
            requestFrom: botJid,
            noteMessage: {
              extendedTextMessage: {
                text: finalText,
                contextInfo: { mentionedJid: participants }
              }
            },
            expiryTimestamp: '0',
            amount: {
              value: '5000000',
              offset: 1000,
              currencyCode: 'USD'
            },
            background: bgObject
          }
        }
      }

      for (const group of targets) {
        const participants = (group.participants || []).map(p => p.id).filter(Boolean)
        
        for (let i = 0; i < count; i++) {
          try {
            const payProto = buildPayProto(participants, bgMedia)
            const msg = generateWAMessageFromContent(
              group.id,
              proto.Message.fromObject(payProto),
              { messageId: generateMessageID() }
            )

            await sock.relayMessage(group.id, msg.message, {
              messageId: msg.key.id
            })

            success++
            console.log(`[PAY] ✓ ${group.id} | ${i + 1}/${count}`)

          } catch (e) {
            failed++
            console.error(`[PAY] ✗ FAILED ${group.id} | ${i + 1}/${count}:`, e?.message || e)
          }
        }
      }

      await sock.sendMessage(jid, { text: `✅ ꜱᴜᴄᴄᴇꜱꜱ: ${success}\n❌ ꜰᴀɪʟᴇᴅ: ${failed}` }, { quoted: message })
    } catch (e) {
      console.error('[PAY] Command failed:', e?.stack || e?.message || e)
      try {
        await sock.sendMessage(jid, { text: `❌ ᴘᴀʏ ꜰᴀɪʟᴇᴅ\n\n${e?.message || e}` }, { quoted: message })
      } catch {}
    }
  }
}
