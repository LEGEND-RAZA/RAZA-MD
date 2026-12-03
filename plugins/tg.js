import sharp from 'sharp'
import ffmpegStatic from 'ffmpeg-static'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn, execSync } from 'node:child_process'

const FFMPEG = ffmpegStatic && fs.existsSync(ffmpegStatic) ? ffmpegStatic : 'ffmpeg'

const TG_TOKEN = process.env.TG_BOT_TOKEN || '8773919497:AAEyyZocx4HSIRGFeJnJE19XvJZjDfJ2hU4'
const TG_API = TG_TOKEN ? `https://api.telegram.org/bot${TG_TOKEN}` : ''
const TG_FILE = TG_TOKEN ? `https://api.telegram.org/file/bot${TG_TOKEN}` : ''

const MAX_SEND = 60

// 🚀 CUSTOM PACK NAME AND PUBLISHER SET HERE
const PACK_NAME = '𓆩֓⤹ 𝙏𝙃ع 𝙍𝘼𝙕𝘼 ⤸֓𓆪'
const PACK_PUBLISHER = 'ʟᴇɢᴇɴᴅ ʀᴀᴢᴀ'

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

function tmpFile(ext) { return path.join(os.tmpdir(), `tgs-${crypto.randomBytes(6).toString('hex')}${ext}`) }
function tmpDir() {
  const d = path.join(os.tmpdir(), `tgs-${crypto.randomBytes(6).toString('hex')}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}
function cleanUp(...paths) {
  for (const p of paths) {
    if (!p) continue
    try {
      if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true })
      else fs.unlinkSync(p)
    } catch {}
  }
}

async function dl(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(40000) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}

async function staticToWebp(buf) {
  return sharp(buf).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp({ quality: 90, lossless: false, effort: 4 }).toBuffer()
}

function normalizeWebpContainer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null
  const expectedSize = buf.length - 8
  if (buf.readUInt32LE(4) === expectedSize) return buf
  const normalized = Buffer.from(buf)
  normalized.writeUInt32LE(expectedSize >>> 0, 4)
  return normalized
}

function hasAnimationChunks(buf) {
  let offset = 12
  while (offset + 8 <= buf.length) {
    const chunk = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (chunk === 'ANIM' || chunk === 'ANMF') return true
    if (size > buf.length - offset - 8) return false
    offset += 8 + size + (size % 2)
  }
  return false
}

function validateAnimatedWebp(buf) {
  const out = normalizeWebpContainer(buf)
  if (!out || out.length < 1024 || !hasAnimationChunks(out)) return null
  return sharp(out, { animated: true }).metadata().then(meta => meta.width && meta.height && (!meta.pages || meta.pages >= 2) ? out : null).catch(() => null)
}

function runFfmpegToAnimatedWebp(args, inputBuf = null) {
  return new Promise((resolve) => {
    if (!FFMPEG) return resolve(null)
    let settled = false
    const finish = val => { if (!settled) { settled = true; resolve(val) } }
    const ff = spawn(FFMPEG, args)
    const chunks = []
    const timer = setTimeout(() => { try { ff.kill('SIGKILL') } catch {} finish(null) }, 30000)
    ff.stdout.on('data', c => chunks.push(c))
    ff.stderr.on('data', () => {})
    ff.on('error', () => { clearTimeout(timer); finish(null) })
    ff.on('close', async code => {
      clearTimeout(timer)
      if (code !== 0 || !chunks.length) return finish(null)
      finish(await validateAnimatedWebp(Buffer.concat(chunks)))
    })
    ff.stdin.on('error', () => {})
    if (inputBuf) ff.stdin.end(inputBuf)
    else ff.stdin.end()
  })
}

function ffmpegToAnimatedWebp(inputBuf, inputFps = 15) {
  return runFfmpegToAnimatedWebp([
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-vf', `scale=512:512:force_original_aspect_ratio=decrease,fps=${inputFps}`,
    '-vcodec', 'libwebp_anim', '-lossless', '0', '-compression_level', '6', '-q:v', '75',
    '-loop', '0', '-preset', 'default', '-an', '-vsync', '0', '-f', 'webp', 'pipe:1',
  ], inputBuf)
}

function ffmpegFramesToAnimatedWebp(framesDir, inputFps = 30) {
  return runFfmpegToAnimatedWebp([
    '-hide_banner', '-loglevel', 'error', '-framerate', String(inputFps),
    '-i', path.join(framesDir, 'frame_%04d.png'),
    '-vf', 'scale=512:512:force_original_aspect_ratio=decrease',
    '-vcodec', 'libwebp_anim', '-lossless', '0', '-compression_level', '6', '-q:v', '75',
    '-loop', '0', '-preset', 'default', '-an', '-vsync', '0', '-f', 'webp', 'pipe:1',
  ])
}

async function tgsToAnimatedWebp(buf) {
  const jsonPath = tmpFile('.json')
  const framesDir = tmpDir()
  try {
    const jsonBuf = zlib.gunzipSync(buf)
    fs.writeFileSync(jsonPath, jsonBuf)
    let fps = 30
    try {
      const lottie = JSON.parse(jsonBuf.toString('utf8'))
      fps = Math.min(Math.max(lottie.fr || 30, 1), 30)
    } catch {}

    const pyScript = `
import sys, os
try:
    import rlottie_python as rl
    from PIL import Image
    anim = rl.LottieAnimation.from_file(sys.argv[1])
    total = anim.lottie_animation_get_totalframe()
    out = sys.argv[2]
    os.makedirs(out, exist_ok=True)
    for i in range(total):
        raw = anim.lottie_animation_render(i, width=512, height=512)
        Image.frombuffer('RGBA', (512, 512), bytes(raw), 'raw', 'BGRA').save(os.path.join(out, f'frame_{i:04d}.png'))
    print(total)
except ImportError:
    print('MISSING_RLOTTIE', file=sys.stderr)
    sys.exit(2)
except Exception as e:
    print(f'ERR:{e}', file=sys.stderr)
    sys.exit(1)
`
    const pyPath = tmpFile('.py')
    fs.writeFileSync(pyPath, pyScript)
    let frameCount = 0
    try {
      const out = execSync(`python3 "${pyPath}" "${jsonPath}" "${framesDir}"`, { timeout: 60000, encoding: 'utf8' }).trim()
      frameCount = parseInt(out, 10) || 0
    } catch (e) {
      if ((e.stderr || '').toString().includes('MISSING_RLOTTIE')) return null
      return null
    } finally { cleanUp(pyPath) }

    if (frameCount === 0) return null
    return await ffmpegFramesToAnimatedWebp(framesDir, fps)
  } catch {
    return null
  } finally {
    cleanUp(jsonPath, framesDir)
  }
}

export default {
  command: ['tgsticker', 'tgstickers', 'tg'],
  category: 'media',
  description: 'Convert a Telegram sticker pack into WhatsApp stickers',

  async run(ctx) {
    const { sock, message } = ctx
    const msg = message || ctx.msg
    if (!sock || !msg) return

    const jid = msg.key?.remoteJid
    if (!jid) return

    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg })
    const react = (emoji) => sock.sendMessage(jid, { react: { text: emoji, key: msg.key } }).catch(() => {})

    const prefix = ctx.prefix || '.'
    const text = String(ctx.text || '').trim()

    if (!text || !text.includes('t.me/addstickers/')) {
      return reply(`❌ ᴜsᴀɢᴇ: ${prefix}ᴛɢsᴛɪᴄᴋᴇʀ ʜᴛᴛᴘs://ᴛ.ᴍᴇ/ᴀᴅᴅsᴛɪᴄᴋᴇʀs/ᴘᴀᴄᴋɴᴀᴍᴇ`)
    }

    await react('⏳')
    await reply(`⏳ _${toSmallCaps('importing the sticker pack. please wait...')}_`)

    const packName = text.split('/addstickers/')[1].split(/[/?#]/)[0]

    try {
      const res = await fetch(`${TG_API}/getStickerSet?name=${encodeURIComponent(packName)}`, { signal: AbortSignal.timeout(20000) })
      const data = await res.json()
      
      if (!data.ok) return reply(`❌ ${toSmallCaps('could not find that sticker pack. check the link.')}`)

      const allStickers = data.result.stickers || []
      const total = allStickers.length
      if (!total) return reply(`❌ ${toSmallCaps('this pack has no stickers.')}`)

      const toConvert = allStickers.slice(0, MAX_SEND)
      const capped = total > MAX_SEND
      const hasVideo = toConvert.some(s => s.is_video)
      const hasAnimated = toConvert.some(s => s.is_animated)
      const packType = hasVideo ? '🎬 ᴠɪᴅᴇᴏ' : hasAnimated ? '✨ ᴀɴɪᴍᴀᴛᴇᴅ' : '🖼️ sᴛᴀᴛɪᴄ'
      
      let failed = 0
      let skipped = 0
      let sent = 0

      for (const sticker of toConvert) {
        try {
          const fileRes = await fetch(`${TG_API}/getFile?file_id=${encodeURIComponent(sticker.file_id)}`, { signal: AbortSignal.timeout(20000) })
          const fileData = await fileRes.json()
          const filePath = fileData?.result?.file_path
          if (!filePath) { failed++; continue }
          
          const rawBuf = await dl(`${TG_FILE}/${filePath}`)
          if (!rawBuf || rawBuf.length < 32) { failed++; continue }

          let webpBuf
          if (sticker.is_video || filePath.endsWith('.webm')) {
            webpBuf = await ffmpegToAnimatedWebp(rawBuf)
            if (!webpBuf) { failed++; continue }
          } else if (sticker.is_animated || filePath.endsWith('.tgs')) {
            webpBuf = await tgsToAnimatedWebp(rawBuf)
            if (!webpBuf) { skipped++; continue }
          } else {
            webpBuf = await staticToWebp(rawBuf)
            if (!webpBuf) { failed++; continue }
          }
          
          if (webpBuf.length < 1024 || webpBuf.length > 1024 * 1024) {
            failed++
            continue
          }

          // 🚀 Send each sticker individually with the custom pack name
          await sock.sendMessage(jid, { 
            sticker: webpBuf,
            packname: PACK_NAME,
            author: PACK_PUBLISHER
          }, { quoted: msg })
          
          sent++
          await new Promise(r => setTimeout(r, 800)) // Small delay to avoid rate limit
          
        } catch (err) {
          console.error('[TG Sticker] conversion error:', err.message)
          failed++
        }
      }

      if (sent === 0) {
        await react('❌')
        return reply(`❌ ${toSmallCaps('no stickers could be converted from')} *${data.result.title || packName}*.`)
      }

      let summary = `✅ *${PACK_NAME}*\n` +
        `👤 ᴘᴜʙʟɪsʜᴇʀ: ${PACK_PUBLISHER}\n` +
        `📦 sᴏᴜʀᴄᴇ: *${data.result.title || packName}*\n` +
        `📁 ᴛʏᴘᴇ: ${packType}\n` +
        `📊 ᴘᴀᴄᴋᴇᴅ: ${sent}/${toConvert.length} sᴛɪᴄᴋᴇʀs`
      
      if (failed) summary += `\n❌ ꜰᴀɪʟᴇᴅ: ${failed}`
      if (skipped) summary += `\n⚠️ sᴋɪᴘᴘᴇᴅ ${skipped} ʟᴏᴛᴛɪᴇ (.ᴛɢs) sᴛɪᴄᴋᴇʀs`
      if (capped) summary += `\n\n_ᴘᴀᴄᴋ ʜᴀs ${total} ᴛᴏᴛᴀʟ — ʟɪᴍɪᴛ ɪs ${MAX_SEND}_`
      
      await react('✅')
      return reply(summary)

    } catch (err) {
      console.error('[TG Sticker] fatal error:', err.message)
      await react('❌')
      return reply(`❌ ${toSmallCaps('sticker-pack import failed.')}`)
    }
  }
}
