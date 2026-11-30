/*
 * sendvv.js: broadcast View Once messages and tag every group member
 *
 *   .sendvv                       (reply to text/media) -> all groups
 *   .sendvv all Hello everyone    -> text to all groups
 *   .sendvv 120363xxx@g.us        (reply to media/text) -> one group
 *   .sendvv https://chat.whatsapp.com/xxx   -> group from invite link
 *   .sendvv 923001234567          -> one number (no tagging in private chats)
 *
 * WHY TEXT WAS NOT VIEW ONCE: WhatsApp itself only supports View Once for
 * photos, videos and voice notes. A text message wrapped in "view once" is just
 * shown as normal text. So text is drawn onto an image and that image is sent
 * as View Once. This needs the "sharp" package:   npm i sharp
 *
 * TAGGING: every group member is added to the message's mention list, so
 * everyone gets notified (the @names are not typed out, like "hidetag").
 */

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
    const next =
      m?.ephemeralMessage?.message ||
      m?.viewOnceMessage?.message ||
      m?.viewOnceMessageV2?.message ||
      m?.viewOnceMessageV2Extension?.message ||
      m?.documentWithCaptionMessage?.message
    if (!next) break
    m = next
  }
  return m
}

/* ---------- text -> image (needed because text cannot be View Once) ---------- */

const escapeXml = s =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function wrapText(text, maxChars) {
  const lines = []

  for (const paragraph of String(text).split(/\r?\n/)) {
    if (!paragraph.trim()) {
      lines.push('')
      continue
    }

    let line = ''
    for (const word of paragraph.split(/\s+/)) {
      // a single very long word (or a language without spaces) is cut by length
      for (let i = 0; i < word.length; i += maxChars) {
        const piece = word.slice(i, i + maxChars)
        if (!line) line = piece
        else if ((line + ' ' + piece).length <= maxChars) line += ' ' + piece
        else {
          lines.push(line)
          line = piece
        }
      }
    }
    if (line) lines.push(line)
  }

  return lines
}

export function buildTextSvg(text) {
  const WIDTH = 1080
  const PAD = 80
  const clean = String(text).trim()

  const fontSize = clean.length < 120 ? 64 : clean.length < 400 ? 46 : clean.length < 900 ? 34 : 26
  const maxChars = Math.floor((WIDTH - PAD * 2) / (fontSize * 0.55))
  const lineHeight = Math.round(fontSize * 1.45)

  const lines = wrapText(clean, maxChars).slice(0, 120)
  const height = Math.min(4000, Math.max(1080, lines.length * lineHeight + PAD * 2))
  const startY = Math.max(PAD + fontSize, (height - lines.length * lineHeight) / 2 + fontSize)

  const tspans = lines
    .map((l, i) => `<text x="${WIDTH / 2}" y="${Math.round(startY + i * lineHeight)}">${escapeXml(l) || ' '}</text>`)
    .join('')

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}">` +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#0f2027"/><stop offset="0.5" stop-color="#203a43"/><stop offset="1" stop-color="#2c5364"/>' +
    '</linearGradient></defs>' +
    `<rect width="100%" height="100%" fill="url(#g)"/>` +
    `<g fill="#ffffff" font-family="Noto Sans, DejaVu Sans, Arial, sans-serif" font-size="${fontSize}" text-anchor="middle">` +
    tspans +
    '</g></svg>'
  )
}

let sharpModule
async function loadSharp() {
  if (sharpModule !== undefined) return sharpModule
  try {
    sharpModule = (await import('sharp')).default
  } catch {
    sharpModule = null
  }
  return sharpModule
}

async function renderTextImage(text, sharp) {
  return sharp(Buffer.from(buildTextSvg(text))).jpeg({ quality: 90 }).toBuffer()
}

/* ---------- the command ---------- */

const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage']

export default {
  command: ['sendvv', 'vvall', 'broadcastvv'],
  category: 'owner',
  description: 'Send a View Once message (tagging everyone) to all groups or a specific target',

  async run({ sock, message, args, isOwner, quotedMessage }) {
    const jid = message.key.remoteJid
    if (!jid) return

    const say = text => sock.sendMessage(jid, { text }, { quoted: message })

    if (!isOwner) {
      return say(`❌ *${toSmallCaps('only the bot owner can use this command')}*`)
    }

    let targetArg = String(args[0] || '').trim()
    let textArg = args.slice(1).join(' ').trim()

    if (!targetArg) {
      if (quotedMessage) {
        targetArg = 'all'
      } else {
        return say(
          `╭─❒ *${toSmallCaps('view once broadcast')}* ❒\n` +
            `│\n` +
            `│ *${toSmallCaps('reply to text/media with')}:*\n` +
            `│ .sendvv (all groups)\n` +
            `│ .sendvv 923001234567\n` +
            `│ .sendvv 120363xxx@g.us\n` +
            `│ .sendvv https://chat.whatsapp.com/xxx\n` +
            `│\n` +
            `│ *${toSmallCaps('or send plain text')}:*\n` +
            `│ .sendvv all Hello World\n` +
            `│\n` +
            `│ ${toSmallCaps('text is sent as a view once image')}\n` +
            `│ ${toSmallCaps('everyone in the group is tagged')}\n` +
            `╰────────────`
        )
      }
    }

    /* 1. Build the media that will be sent (uploaded ONCE, reused for every target) */

    let mediaType // imageMessage | videoMessage | audioMessage
    let media // the uploaded media object from WhatsApp

    const quoted = quotedMessage ? unwrapMessage(quotedMessage) : null
    const quotedMediaType = quoted ? MEDIA_TYPES.find(t => quoted[t]) : null

    try {
      if (quotedMediaType) {
        await say(`⏳ *${toSmallCaps('downloading and re-uploading media...')}*`)

        const original = quoted[quotedMediaType]
        const buffer = await downloadMediaMessage(
          { message: quotedMessage },
          'buffer',
          {},
          { logger: console, reuploadRequest: sock.updateMediaMessage }
        )

        const kind = quotedMediaType.replace('Message', '') // image | video | audio
        const prepared = await prepareWAMessageMedia(
          { [kind]: buffer, mimetype: original.mimetype },
          { upload: sock.waUploadToServer }
        )

        mediaType = quotedMediaType
        media = prepared[quotedMediaType]
        media.viewOnce = true
        if (mediaType !== 'audioMessage') {
          media.caption = textArg || original.caption || ''
        } else if (original.ptt) {
          media.ptt = true
        }
      } else {
        // plain text: from the command or from the replied text message
        const text = textArg || quoted?.conversation || quoted?.extendedTextMessage?.text || ''
        if (!text) {
          return say(`⚠️ *${toSmallCaps('reply to a message or type text after the command')}*`)
        }

        const sharp = await loadSharp()
        if (!sharp) {
          return say(
            `❌ *${toSmallCaps('view once text needs the sharp package')}*\n\n` +
              'WhatsApp cannot make plain text View Once, so the text is drawn on an image first.\n' +
              'Install it once with:  *npm i sharp*  and restart the bot.'
          )
        }

        await say(`⏳ *${toSmallCaps('creating view once image from text...')}*`)
        const image = await renderTextImage(text, sharp)
        const prepared = await prepareWAMessageMedia(
          { image, mimetype: 'image/jpeg' },
          { upload: sock.waUploadToServer }
        )

        mediaType = 'imageMessage'
        media = prepared.imageMessage
        media.viewOnce = true
        media.caption = ''
      }
    } catch (err) {
      console.error('[SENDVV] Prepare failed:', err)
      return say(`❌ *${toSmallCaps('failed to prepare media.')}*`)
    }

    /* 2. Work out the targets */

    let targets = []
    let groupsById = {} // jid -> metadata (has the member list for tagging)

    if (targetArg.toLowerCase() === 'all') {
      await say(`⏳ *${toSmallCaps('fetching all groups...')}*`)
      groupsById = await sock.groupFetchAllParticipating()
      targets = Object.keys(groupsById)
    } else if (targetArg.includes('chat.whatsapp.com/')) {
      const code = targetArg.split('chat.whatsapp.com/')[1]?.split(/[\s?]/)[0]
      if (!code) return say(`❌ *${toSmallCaps('invalid invite link')}*`)

      try {
        let groupJid
        try {
          groupJid = await sock.groupAcceptInvite(code)
        } catch (e) {
          // already a member: just look the group up
          groupJid = (await sock.groupGetInviteInfo(code))?.id
        }
        if (!groupJid) throw new Error('Invalid link')
        targets = [groupJid]
      } catch (e) {
        return say(`❌ *${toSmallCaps('failed to find or join that group')}*`)
      }
    } else if (targetArg.includes('@')) {
      targets = [targetArg]
    } else {
      targets = [`${targetArg.replace(/\D/g, '')}@s.whatsapp.net`]
    }

    if (!targets.length) return say(`❌ *${toSmallCaps('no targets found')}*`)

    await say(`📢 *${toSmallCaps(`sending view once to ${targets.length} target(s)...`)}*`)

    /* 3. Send, tagging every member of each group */

    let success = 0
    let failed = 0

    for (const target of targets) {
      try {
        let mentions = []
        if (target.endsWith('@g.us') && mediaType !== 'audioMessage') {
          const meta = groupsById[target] || (await sock.groupMetadata(target))
          mentions = (meta?.participants || []).map(p => p.id).filter(Boolean)
        }

        const inner = {
          [mediaType]: {
            ...media,
            contextInfo: { ...(media.contextInfo || {}), mentionedJid: mentions }
          }
        }

        const payload = proto.Message.fromObject({
          viewOnceMessageV2: {
            message: {
              messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
              ...inner
            }
          }
        })

        const msg = generateWAMessageFromContent(target, payload, { userJid: sock.user.id })
        await sock.relayMessage(target, msg.message, { messageId: msg.key.id })
        success++
      } catch (e) {
        console.error(`[SENDVV] Failed to send to ${target}:`, e.message)
        failed++
      }

      await delay(1000)
    }

    return say(
      `✅ *${toSmallCaps('view once broadcast completed')}*\n\n` +
        `├ *${toSmallCaps('success')}:* ${success}\n` +
        `├ *${toSmallCaps('failed')}:* ${failed}`
    )
  }
}
