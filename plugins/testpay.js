import {
  generateWAMessageFromContent,
  generateMessageID,
  proto
} from '@whiskeysockets/baileys'

// Helper to unwrap nested messages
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

// Extract raw text from a quoted message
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
  description: 'Send a fake payment request',

  async run({ sock, message, args, isOwner, quotedMessage }) {
    const jid = message?.key?.remoteJid
    if (!jid) return

    try {
      if (!isOwner) {
        return sock.sendMessage(
          jid,
          { text: '❌ ᴏɴʟʏ ᴛʜᴇ ʙᴏᴛ ᴏᴡɴᴇʀ ᴄᴀɴ ᴜꜱᴇ ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ.' },
          { quoted: message }
        )
      }

      let targetJid = null
      let count = 1
      let textArgs = []

      // Parse Arguments (Target JID & Count)
      if (args[0] && args[0].endsWith('@g.us')) {
        targetJid = args[0]
        if (args[1] && !isNaN(Number(args[1]))) {
          count = Math.min(Number(args[1]), 500) // Max 500 to prevent extreme spam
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
        return sock.sendMessage(
          jid,
          {
            text:
              'ᴜꜱᴀɢᴇ:\n\n' +
              '• *.ᴘᴀʏ <ᴛᴇxᴛ>* → ꜱᴇɴᴅ ᴛᴏ ᴀʟʟ ɢʀᴏᴜᴘꜱ\n' +
              '• *.ᴘᴀʏ <ɢʀᴏᴜᴘ_ᴊɪᴅ> <ᴄᴏᴜɴᴛ>* → ꜱᴇɴᴅ ᴛᴏ ꜱᴘᴇᴄɪꜰɪᴄ ɢʀᴏᴜᴘ\n' +
              '• *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴍᴇꜱꜱᴀɢᴇ ᴡɪᴛʜ .ᴘᴀʏ* → ꜱᴇɴᴅ ᴛʜᴇ ʀᴇᴘʟɪᴇᴅ ᴛᴇxᴛ'
          },
          { quoted: message }
        )
      }

      // Determine Targets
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

      const totalMessages = targets.length * count
      await sock.sendMessage(
        jid,
        { text: `📢 ꜱᴇɴᴅɪɴɢ ᴘᴀʏᴍᴇɴᴛ (${totalMessages} ᴛᴏᴛᴀʟ)...` },
        { quoted: message }
      )

      let success = 0
      let failed = 0
      const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net'

      // 🚀 FIXED: Added requestFrom and proper background object
      const buildPayProto = (participants) => ({
        requestPaymentMessage: {
          currencyCodeIso4217: 'BRL',
          amount1000: 5000000, // 5000.00 BRL
          requestFrom: botJid, // The sender requesting the money
          noteMessage: {
            extendedTextMessage: {
              text: finalText,
              contextInfo: { mentionedJid: participants }
            }
          },
          expiryTimestamp: 0,
          amount: {
            value: 5000000,
            offset: 1000,
            currencyCode: 'BRL'
          },
          background: { 
            id: 'DEFAULT', 
            placeholderArgb: 0xFFF0F0F0 
          }
        }
      })

      // Execution Loop
      for (const group of targets) {
        const participants = (group.participants || []).map(p => p.id).filter(Boolean)
        
        for (let i = 0; i < count; i++) {
          try {
            const payProto = buildPayProto(participants)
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
            // 🚀 FIXED: This will now print the exact error to your Heroku logs
            console.error(`[PAY] ✗ FAILED ${group.id} | ${i + 1}/${count}:`, e?.message || e)
          }
        }
      }

      await sock.sendMessage(
        jid,
        {
          text:
            `✅ ꜱᴜᴄᴄᴇꜱꜱ: ${success}\n` +
            `❌ ꜰᴀɪʟᴇᴅ: ${failed}`
        },
        { quoted: message }
      )
    } catch (e) {
      console.error('[PAY] Command failed:', e?.stack || e?.message || e)
      try {
        await sock.sendMessage(
          jid,
          { text: `❌ ᴘᴀʏ ꜰᴀɪʟᴇᴅ\n\n${e?.message || e}` },
          { quoted: message }
        )
      } catch {}
    }
  }
}
