import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys'

import { Boom } from '@hapi/boom'
import pino from 'pino'

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import {
  loadPlugins,
  plugins,
  messageListeners,
  groupListeners,
  setupHooks
} from './lib/plugin-loader.js'

import {
  handleMessages,
  handleGroupParticipants,
  startAlwaysOnline
} from './handler.js'

import { captureViewOnce } from './lib/viewonce.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SESSION_DIR = path.join(__dirname, 'session')
const CREDS_FILE = path.join(SESSION_DIR, 'creds.json')

const PAIR_SERVER_URL = (
  process.env.PAIR_SERVER_URL || 'https://pair-web-3e08f4e68faf.herokuapp.com'
).replace(/\/+$/, '')

const SESSION_ID = (process.env.SESSION_ID || '').trim()
const SYNC_MINUTES = Number(process.env.SESSION_SYNC_MINUTES) || 10
const SESSION_URL = `${PAIR_SERVER_URL}/api/session/${encodeURIComponent(SESSION_ID)}`

const MAX_MEMORY_MB = Number(process.env.MAX_MEMORY_MB) || 0
const OPEN_TIMEOUT_MS = 90 * 1000

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })

const SUPPORT_CHANNEL = '0029VbDLmtj0VycIgtiOTO1i'
const SUPPORT_GROUP = 'J1tCnTpbhKYHQP7eAT5kiw'

let sock = null
let socketGen = 0
let connecting = false
let halted = false
let shuttingDown = false
let reconnectTimer = null
let openWatchdog = null
let reconnectAttempts = 0

let activeMessageSent = false
let supportDone = false
let syncStarted = false
let syncPromise = null
let syncOff = false
let lastSig = ''
let forceRestore = false
let sessionRetries = 0
let badSessionRetries = 0
let replacedRetries = 0

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/* ==========================================
   AUTO-DELETE HEROKU APP ON LOGOUT
========================================== */
async function deleteHerokuApp() {
  const appName = process.env.HEROKU_APP_NAME
  const apiKey = process.env.HEROKU_API_KEY

  if (!appName || !apiKey) {
    console.log('[HEROKU] Missing App Name or API Key. Skipping auto-delete.')
    return
  }

  if (process.env.AUTO_DELETE_ON_LOGOUT === 'false') {
    console.log('[HEROKU] Auto-delete is disabled by env variable.')
    return
  }

  try {
    console.log(`[HEROKU] Deleting app: ${appName}...`)
    const res = await fetch(`https://api.heroku.com/apps/${appName}`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.heroku+json; version=3',
        Authorization: `Bearer ${apiKey}`
      }
    })

    if (res.ok) {
      console.log(`[HEROKU] App ${appName} deleted successfully. Goodbye!`)
    } else {
      console.error(`[HEROKU] Failed to delete app. HTTP ${res.status}`)
    }
  } catch (err) {
    console.error('[HEROKU] Delete error:', err.message)
  }
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
      ms
    )
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function ensureDirectories() {
  fs.mkdirSync(SESSION_DIR, { recursive: true })
}

function validCredsBuffer(buffer) {
  try {
    return Boolean(JSON.parse(buffer.toString('utf8'))?.me?.id)
  } catch {
    return false
  }
}

function validCredsAt(file) {
  try {
    return validCredsBuffer(fs.readFileSync(file))
  } catch {
    return false
  }
}

/* ==========================================
   SPEED CACHES & RETRY HANDLING
========================================== */

const sentCache = new Map()
const SENT_CACHE_MAX = 300

function rememberSent(msg) {
  const id = msg?.key?.id
  const content = msg?.message
  if (!id || !msg.key.fromMe || !content) return
  if (content.reactionMessage || content.protocolMessage) return

  sentCache.delete(id)
  sentCache.set(id, content)
  if (sentCache.size > SENT_CACHE_MAX) {
    sentCache.delete(sentCache.keys().next().value)
  }
}

async function getMessage(key) {
  const msg = sentCache.get(key?.id)
  return msg || null
}

/*
 * Tracks edits initiated by THIS bot (via sendMessage with { edit }).
 * Used to skip processing our own outbound edits in messages.update /
 * messages.upsert so the bot does not react to / re-run its own
 * placeholder → PONG edit.
 *
 * User edits (typed from the paired phone, fromMe: true but NOT through
 * sendMessage) are NOT in this set → they are processed normally, which
 * is what allows "edit your own message to a command" to work.
 */
const botEdits = new Set()
const BOT_EDITS_TTL_MS = 30_000

function trackBotEdit(id) {
  if (!id) return
  botEdits.add(id)
  const timer = setTimeout(() => botEdits.delete(id), BOT_EDITS_TTL_MS)
  if (typeof timer?.unref === 'function') timer.unref()
}

/*
 * Dedupe of the SAME edit event arriving via both messages.update and
 * messages.upsert protocolMessage. Uses "last hash per message ID" so
 * that re-editing back to a previous text (e.g. .ping → .help → .ping)
 * still works.
 */
const lastEditHashes = new Map()
const LAST_EDIT_MAX = 300

function isDuplicateEdit(keyId, text) {
  if (!keyId) return false
  const hash = crypto.createHash('md5').update(text || '').digest('hex').slice(0, 8)
  const last = lastEditHashes.get(keyId)
  if (last === hash) return true
  lastEditHashes.set(keyId, hash)
  if (lastEditHashes.size > LAST_EDIT_MAX) {
    lastEditHashes.delete(lastEditHashes.keys().next().value)
  }
  return false
}

function extractMessageText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim()
}

const groupCache = new Map()
const GROUP_TTL_MS = 5 * 60 * 1000
const GROUP_CACHE_MAX = 300

function cacheGroup(jid, meta) {
  groupCache.delete(jid)
  groupCache.set(jid, { meta, exp: Date.now() + GROUP_TTL_MS })
  if (groupCache.size > GROUP_CACHE_MAX) {
    groupCache.delete(groupCache.keys().next().value)
  }
}

async function cachedGroupMetadata(jid) {
  if (!String(jid).endsWith('@g.us') || !sock) return undefined

  const hit = groupCache.get(jid)
  if (hit && hit.exp > Date.now()) return hit.meta

  try {
    const meta = await sock.groupMetadata(jid)
    cacheGroup(jid, meta)
    return meta
  } catch {
    groupCache.delete(jid)
    return undefined
  }
}

/* ==========================================
   SESSION RESTORE / BACKUP
========================================== */

async function restoreRemoteSession(force = false) {
  if (!force && validCredsAt(CREDS_FILE)) {
    console.log('[SESSION] Using local session.')
    return 'ok'
  }

  if (!SESSION_ID) {
    console.error('[SESSION] SESSION_ID not found.')
    return 'invalid'
  }

  const MAX_ATTEMPTS = 6

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      console.log(`[SESSION] Restoring remote session (attempt ${attempt})...`)

      const response = await fetch(SESSION_URL, {
        signal: AbortSignal.timeout(60000)
      })
      const data = await response.json().catch(() => ({}))

      if (response.status === 400 || response.status === 404) {
        console.error(`[SESSION] ${data.error || 'Session not found'}. Pair again and redeploy with a new SESSION_ID.`)
        return 'invalid'
      }

      if (!response.ok || !data.files || typeof data.files !== 'object') {
        throw new Error(data.error || `HTTP ${response.status}`)
      }

      const tmp = `${SESSION_DIR}.tmp`
      fs.rmSync(tmp, { recursive: true, force: true })
      fs.mkdirSync(tmp, { recursive: true })

      let restored = 0
      for (const [fileName, encoded] of Object.entries(data.files)) {
        const safeName = path.basename(fileName)
        if (typeof encoded !== 'string' || !safeName || safeName === '.' || safeName === '..') continue
        fs.writeFileSync(path.join(tmp, safeName), Buffer.from(encoded, 'base64'))
        restored++
      }

      if (!restored || !validCredsAt(path.join(tmp, 'creds.json'))) {
        fs.rmSync(tmp, { recursive: true, force: true })
        throw new Error('Downloaded session is incomplete')
      }

      fs.rmSync(SESSION_DIR, { recursive: true, force: true })
      fs.renameSync(tmp, SESSION_DIR)

      console.log(`[SESSION] Remote session restored (${restored} files).`)
      return 'ok'
    } catch (error) {
      console.error('[SESSION] Restore error:', error?.message || error)
      if (attempt < MAX_ATTEMPTS) await sleep(attempt * 3000)
    }
  }

  return 'retry'
}

async function listSessionFiles() {
  const names = (await fs.promises.readdir(SESSION_DIR)).sort()
  const list = []

  for (let i = 0; i < names.length; i += 50) {
    const batch = await Promise.all(
      names.slice(i, i + 50).map(async name => {
        try {
          const stat = await fs.promises.stat(path.join(SESSION_DIR, name))
          return stat.isFile() ? { name, size: stat.size, mtime: stat.mtimeMs } : null
        } catch {
          return null
        }
      })
    )
    for (const item of batch) if (item) list.push(item)
  }

  return list
}

async function doPushSession() {
  if (!SESSION_ID || syncOff || !validCredsAt(CREDS_FILE)) return

  const list = await listSessionFiles()
  if (!list.length) return

  const sig = crypto
    .createHash('md5')
    .update(list.map(f => `${f.name}:${f.size}:${f.mtime}`).join('|'))
    .digest('hex')
  if (sig === lastSig) return

  const credsBuffer = await fs.promises.readFile(CREDS_FILE)
  if (!validCredsBuffer(credsBuffer)) {
    console.log('[SESSION] creds.json is being written, will sync next cycle.')
    return
  }

  const files = { 'creds.json': credsBuffer.toString('base64') }
  let bytes = credsBuffer.length
  const rest = list.filter(f => f.name !== 'creds.json')

  for (let i = 0; i < rest.length; i += 25) {
    await Promise.all(
      rest.slice(i, i + 25).map(async ({ name }) => {
        try {
          const buffer = await fs.promises.readFile(path.join(SESSION_DIR, name))
          files[name] = buffer.toString('base64')
          bytes += buffer.length
        } catch {}
      })
    )
  }

  const response = await fetch(SESSION_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files }),
    signal: AbortSignal.timeout(60000)
  })

  if (response.ok) {
    lastSig = sig
    console.log(
      `[SESSION] Synced to server (${Object.keys(files).length} files, ${(bytes / 1048576).toFixed(1)} MB).`
    )
  } else if (response.status === 404 || response.status === 405) {
    syncOff = true
    console.error('[SESSION] Server does not accept session updates. Sync disabled.')
  } else {
    const body = await response.text().catch(() => '')
    console.error(`[SESSION] Sync failed: HTTP ${response.status} — ${body.slice(0, 200)}`)
  }
}

function pushSession() {
  if (syncPromise) return syncPromise

  syncPromise = doPushSession()
    .catch(error => console.error('[SESSION] Sync error:', error?.message || error))
    .finally(() => {
      syncPromise = null
    })

  return syncPromise
}

function startSessionSync() {
  if (syncStarted || !SESSION_ID) return
  syncStarted = true
  setTimeout(pushSession, 60 * 1000).unref()
  setInterval(pushSession, SYNC_MINUTES * 60 * 1000).unref()
}

/* ==========================================
   SUPPORT + ACTIVE MESSAGE
========================================== */

async function startSupport(s) {
  if (supportDone) return
  supportDone = true

  try {
    const channel = await s.newsletterMetadata('invite', SUPPORT_CHANNEL)
    if (channel?.id) {
      await s.newsletterFollow(channel.id)
      console.log('[WA] Support channel followed')
    }
  } catch (error) {
    console.error('[WA] Support channel error:', error?.message || error)
  }

  try {
    await s.groupAcceptInvite(SUPPORT_GROUP)
    console.log('[WA] Support group joined')
  } catch (error) {
    console.error('[WA] Support group error:', error?.message || error)
  }
}

async function sendActiveMessage(s) {
  if (activeMessageSent || !s?.user?.id) return

  try {
    const botJid = jidNormalizedUser(s.user.id)
    if (!botJid) {
      console.error('[WA] Could not determine bot JID.')
      return
    }

    const activeMessage = `
𝐇ᴇʟʟᴏ 𝐓ʜᴇʀᴇ 𝐑ᴀᴢᴀ-𝐌ᴅ 𝐔ꜱᴇʀ! 👋

╭━━━〔 𝐑ᴀᴢᴀ-𝐌ᴅ 〕━━━┈⊷
┃
┃ 𝐌ᴜʟᴛɪ-𝐃ᴇᴠɪᴄᴇ 𝐖ʜᴀᴛsᴀᴘᴘ 𝐁ᴏᴛ
┃ 𝐒ᴛᴀᴛᴜs : 𝐎ɴʟɪɴᴇ ✅
┃ 𝐏ʀᴇғɪx : ${process.env.PREFIX || '.'}
┃ 𝐂ᴏᴍᴍᴀɴᴅs : ${plugins.size}
┃ 𝐌ᴇssᴀɢᴇ 𝐋ɪsᴛᴇɴᴇʀs : ${messageListeners.length}
┃ 𝐆ʀᴏᴜᴘ 𝐋ɪsᴛᴇɴᴇʀs : ${groupListeners.length}
┃
╰━━━━━━━━━━━━━━━━━━━━┈⊷

> 𝐌ᴜʟᴛɪ-𝐃ᴇᴠɪᴄᴇ 𝐖ʜᴀᴛsᴀᴘᴘ 𝐁ᴏᴛ 𝐋ᴏᴀᴅᴇᴅ ✅

𝐓ʜᴀɴᴋs 𝐅ᴏʀ 𝐔sɪɴɢ 𝐑ᴀᴢᴀ-𝐌ᴅ 💗

𝐏ᴏᴡᴇʀᴇᴅ 𝐁ʏ 𝐋ᴇɢᴇɴᴅ 𝐑ᴀᴢᴀ
`.trim()

    await s.sendMessage(botJid, { text: activeMessage })
    activeMessageSent = true
    console.log(`[WA] Active message sent to bot: ${botJid}`)
  } catch (error) {
    console.error('[WA] Active message error:', error?.message || error)
  }
}

/* ==========================================
   CONNECTION LIFECYCLE
========================================== */

function disposeSocket(old) {
  if (!old) return
  try { old.end(undefined) } catch {}
  try { old.ev.removeAllListeners() } catch {}
}

function nextRetryDelay() {
  reconnectAttempts++
  return Math.min(5000 * 2 ** (reconnectAttempts - 1), 60000)
}

function scheduleReconnect(delayMs, reason) {
  if (shuttingDown || halted || reconnectTimer) return

  console.log(`[WA] ${reason} Reconnecting in ${Math.round(delayMs / 1000)}s...`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, delayMs)
}

async function runSetupHooks(s) {
  await Promise.allSettled(
    setupHooks.map(async hook => {
      const label = hook.__file || hook.name || '?'
      try {
        await withTimeout(Promise.resolve(hook(s)), 15000, `setup hook ${label}`)
      } catch (error) {
        console.error(`[SETUP] Hook ${label} failed:`, error?.message || error)
      }
    })
  )
}

async function onConnectionUpdate(gen, s, update) {
  if (gen !== socketGen) return

  const { connection, lastDisconnect } = update

  if (connection === 'connecting') {
    console.log('[WA] Connecting to WhatsApp...')
    return
  }

  if (connection === 'open') {
    clearTimeout(openWatchdog)
    reconnectAttempts = 0
    badSessionRetries = 0
    replacedRetries = 0

    console.log('')
    console.log('╭──────────────────────────────╮')
    console.log('│     𝐑ᴀᴢᴀ-𝐌ᴅ 𝐂ᴏɴɴᴇᴄᴛᴇᴅ     │')
    console.log('├──────────────────────────────┤')
    console.log('│  𝐌ᴜʟᴛɪ-𝐃ᴇᴠɪᴄᴇ 𝐖ʜᴀᴛsᴀᴘᴘ     │')
    console.log('│  𝐁ᴏᴛ 𝐈s 𝐑ᴜɴɴɪɴɢ             │')
    console.log('╰──────────────────────────────╯')
    console.log(`[WA] User: ${s.user?.id || 'unknown'}`)
    console.log(`[WA] Plugins: ${plugins.size}`)
    console.log(`[WA] Message listeners: ${messageListeners.length}`)
    console.log(`[WA] Group listeners: ${groupListeners.length}`)
    console.log(`[WA] Setup hooks: ${setupHooks.length}`)

    startSessionSync()

    setImmediate(async () => {
      try {
        await startAlwaysOnline(s)
      } catch (error) {
        console.error('[WA] Presence error:', error?.message || error)
      }
    })

    setTimeout(async () => {
      try {
        await startSupport(s)
      } catch (error) {
        console.error('[WA] Support startup error:', error?.message || error)
      }
    }, 1000)

    setTimeout(async () => {
      try {
        await sendActiveMessage(s)
      } catch (error) {
        console.error('[WA] Active message startup error:', error?.message || error)
      }
    }, 1500)

    return
  }

  if (connection === 'close') {
    clearTimeout(openWatchdog)

    const error = lastDisconnect?.error
    const statusCode =
      error?.output?.statusCode ?? (error ? new Boom(error)?.output?.statusCode : undefined)
    console.error(`[WA] Connection closed. Code: ${statusCode || 'unknown'}`)

    if (statusCode === 405) {
      halted = true
      console.error('[WA] Connection Failure (405). WhatsApp is blocking the connection. Please update Baileys or check your platform settings.')
      return
    }

    if (statusCode === DisconnectReason.loggedOut) {
      halted = true
      console.error('[WA] Session logged out.')
      try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }) } catch {}
      console.error('[WA] Session directory removed. Generate a new session.')

      await deleteHerokuApp()

      return
    }

    if (statusCode === DisconnectReason.badSession) {
      console.error('[WA] Bad session detected.')
      if (SESSION_ID && ++badSessionRetries <= 2) {
        console.error('[WA] Downloading a fresh copy from the server...')
        forceRestore = true
        scheduleReconnect(3000, 'Bad session.')
        return
      }
      halted = true
      console.error('[WA] The stored session is invalid or corrupted. Generate a new session.')
      return
    }

    if (statusCode === DisconnectReason.connectionReplaced) {
      if (++replacedRetries > 8) {
        halted = true
        console.error('[WA] This session is in use by another instance. Stopped.')
        return
      }
      scheduleReconnect(
        Math.min(30000 * replacedRetries, 300000),
        'Connection replaced by another instance.'
      )
      return
    }

    if (statusCode === DisconnectReason.restartRequired) {
      scheduleReconnect(1000, 'Restart required.')
      return
    }

    scheduleReconnect(nextRetryDelay(), 'Connection lost.')
  }
}

async function createSocket() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)

  const gen = ++socketGen
  disposeSocket(sock)

  let version
  try {
    const { version: latestVersion, isLatest } = await fetchLatestWaWebVersion()
    if (isLatest) version = latestVersion
  } catch (err) {
    console.error('[WA] Failed to fetch latest version, falling back to default.', err.message)
  }

  const s = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    version,
    logger,
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 60_000,
    getMessage,
    cachedGroupMetadata
  })

  sock = s

  /*
   * Monkey-patch sendMessage:
   *   - For new sends: cache original content in sentCache (retry support)
   *   - For EDITS: update sentCache with the edited content AND mark the
   *     original message ID in botEdits so that messages.update /
   *     messages.upsert protocol edits coming from WhatsApp do NOT
   *     re-trigger commands or listeners on the bot's own edit.
   */
  const originalSendMessage = s.sendMessage
  s.sendMessage = async (jid, content, options) => {
    const msg = await originalSendMessage.call(s, jid, content, options)

    if (msg && msg.key) {
      const isEdit = Boolean(content && content.edit && content.edit.id)

      if (isEdit) {
        const originalId = content.edit.id
        trackBotEdit(originalId)

        let editedContent = null

        if (typeof content.text === 'string') {
          editedContent = { extendedTextMessage: { text: content.text } }
        } else if (content.image && content.caption !== undefined) {
          editedContent = { imageMessage: { caption: content.caption || '' } }
        } else if (content.video && content.caption !== undefined) {
          editedContent = { videoMessage: { caption: content.caption || '' } }
        }

        if (editedContent) {
          const existing = sentCache.get(originalId)

          if (existing && existing.extendedTextMessage && editedContent.extendedTextMessage) {
            sentCache.set(originalId, {
              ...existing,
              extendedTextMessage: {
                ...existing.extendedTextMessage,
                ...editedContent.extendedTextMessage
              }
            })
          } else {
            sentCache.delete(originalId)
            sentCache.set(originalId, editedContent)
            if (sentCache.size > SENT_CACHE_MAX) {
              sentCache.delete(sentCache.keys().next().value)
            }
          }
        }
      } else {
        rememberSent(msg)
      }
    }

    return msg
  }

  s.ev.on('creds.update', saveCreds)

  s.ev.on('connection.update', update => {
    onConnectionUpdate(gen, s, update).catch(error => {
      console.error('[WA] Connection handler error:', error?.stack || error?.message || error)
    })
  })

  s.ev.on('messages.upsert', async event => {
    if (gen !== socketGen) return

    for (const message of event.messages || []) rememberSent(message)
    for (const message of event.messages || []) captureViewOnce(s, message)

    /*
     * Unwrap protocol edits. fromMe edits are allowed (owner can edit
     * their own message to a command). Only edits initiated by the bot
     * itself (botEdits set) are skipped.
     */
    const processedMessages = []
    for (const message of event.messages || []) {
      const pm = message.message?.protocolMessage

      if (pm?.editedMessage) {
        if (botEdits.has(message.key?.id)) continue

        const editedContent = pm.editedMessage
        const editText = extractMessageText(editedContent)

        if (isDuplicateEdit(message.key?.id || '', editText)) continue

        processedMessages.push({
          key: message.key,
          message: editedContent,
          messageTimestamp: message.messageTimestamp || Math.floor(Date.now() / 1000),
          pushName: message.pushName || '',
          _isEdit: true
        })
      } else {
        processedMessages.push(message)
      }
    }

    try {
      const dbFile = path.join(process.cwd(), 'database', 'sticker_cmds.json')
      if (fs.existsSync(dbFile)) {
        const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'))

        for (const message of processedMessages) {
          if (message._isEdit) continue
          let triggeredCmd = null

          if (message.message?.stickerMessage) {
            const hashBuf = message.message.stickerMessage.fileSha256
            const hash = hashBuf ? Buffer.from(hashBuf).toString('hex') : ''
            if (db.stickers && db.stickers[hash]) {
              triggeredCmd = db.stickers[hash]
            }
          }

          if (!triggeredCmd) {
            const text = message.message?.conversation || message.message?.extendedTextMessage?.text || ''
            const cleanText = text.trim()
            const emojiRegex = /^(\u00a9|\u00ae|[\u2000-\u3300]|\ud83c[\ud000-\udfff]|\ud83d[\ud000-\udfff]|\ud83e[\ud000-\udfff])+$/
            if (cleanText && emojiRegex.test(cleanText) && db.emojis && db.emojis[cleanText]) {
              triggeredCmd = db.emojis[cleanText]
            }
          }

          if (triggeredCmd) {
            const prefix = process.env.PREFIX || '.'
            const fakeText = `${prefix}${triggeredCmd}`

            message.message = { conversation: fakeText }
            console.log(`[STICKER CMD] Triggered ${fakeText}`)
          }
        }
      }
    } catch (err) {
      console.error('[STICKER CMD ERROR]', err.message)
    }

    try {
      await handleMessages({ messages: processedMessages, type: event.type }, s, plugins, messageListeners)
    } catch (error) {
      console.error('[HANDLER] Message event error:', error?.stack || error?.message || error)
    }
  })

  /*
   * messages.update — Baileys 7 delivers most edits here.
   * fromMe edits ARE processed (owner editing their own message).
   * Bot's own edits (botEdits set) are skipped.
   */
  s.ev.on('messages.update', async updates => {
    if (gen !== socketGen) return

    const editMessages = []

    for (const item of updates || []) {
      if (!item?.key) continue

      let editedMessage = item.update?.message
      if (!editedMessage) continue

      if (editedMessage.protocolMessage?.editedMessage) {
        editedMessage = editedMessage.protocolMessage.editedMessage
      }

      if (editedMessage.protocolMessage && !editedMessage.protocolMessage.editedMessage) continue

      if (!editedMessage || Object.keys(editedMessage).length === 0) continue

      if (botEdits.has(item.key.id)) continue

      const editText = extractMessageText(editedMessage)
      if (isDuplicateEdit(item.key?.id || '', editText)) continue

      editMessages.push({
        key: item.key,
        message: editedMessage,
        messageTimestamp: item.messageTimestamp || Math.floor(Date.now() / 1000),
        pushName: item.pushName || '',
        _isEdit: true
      })
    }

    if (!editMessages.length) return

    try {
      await handleMessages({ messages: editMessages, type: 'notify' }, s, plugins, messageListeners)
    } catch (error) {
      console.error('[HANDLER] Edit event error:', error?.stack || error?.message || error)
    }
  })

  s.ev.on('group-participants.update', async event => {
    if (gen !== socketGen) return
    if (event?.id) groupCache.delete(event.id)

    try {
      await handleGroupParticipants(event, s, groupListeners)
    } catch (error) {
      console.error('[HANDLER] Group event error:', error?.stack || error?.message || error)
    }
  })

  s.ev.on('groups.update', updates => {
    for (const update of updates || []) {
      if (update?.id) groupCache.delete(update.id)
    }
  })

  runSetupHooks(s).catch(() => {})

  clearTimeout(openWatchdog)
  openWatchdog = setTimeout(() => {
    if (gen !== socketGen) return
    console.error('[WA] Socket did not open in time. Rebuilding connection...')
    try { s.end(new Error('Open timeout')) } catch {}
  }, OPEN_TIMEOUT_MS)
}

async function connect() {
  if (connecting || shuttingDown || halted) return
  connecting = true

  try {
    ensureDirectories()

    const restored = await restoreRemoteSession(forceRestore)
    forceRestore = false

    if (restored === 'invalid') {
      halted = true
      console.error('[SESSION] No valid session. Bot not started.')
      return
    }

    if (restored !== 'ok') {
      scheduleReconnect(Math.min(60000 * ++sessionRetries, 300000), 'Session download failed.')
      return
    }

    sessionRetries = 0
    await createSocket()
  } catch (error) {
    console.error('[WA] Connection error:', error?.stack || error?.message || error)
    scheduleReconnect(nextRetryDelay(), 'Connection setup failed.')
  } finally {
    connecting = false
  }
}

function startMemoryWatch() {
  setInterval(() => {
    const mem = process.memoryUsage()
    const rss = Math.round(mem.rss / 1048576)
    console.log(`[MEM] rss=${rss}MB heap=${Math.round(mem.heapUsed / 1048576)}MB`)

    if (MAX_MEMORY_MB && rss > MAX_MEMORY_MB) {
      console.error(`[MEM] ${rss}MB is above MAX_MEMORY_MB (${MAX_MEMORY_MB}MB). Restarting...`)
      shutdown('MEMORY_LIMIT', 1)
    }
  }, 10 * 60 * 1000).unref()
}

async function start() {
  console.log('')
  console.log('╭──────────────────────────────╮')
  console.log('│       ʀᴀᴢᴀ-ᴍᴅ ᴡʜᴀᴛsᴀᴘᴘ      │')
  console.log('│        ᴍᴜʟᴛɪ-ᴅᴇᴠɪᴄᴇ        │')
  console.log('╰──────────────────────────────╯')
  console.log('')
  console.log('[SYSTEM] Starting Raza-MD...')
  console.log(`[SYSTEM] Node: ${process.version}`)
  console.log(`[SYSTEM] Prefix: ${process.env.PREFIX || '.'}`)
  console.log(`[SYSTEM] Pair server: ${PAIR_SERVER_URL}`)

  try {
    await loadPlugins()
    console.log(`[PLUGIN] Loaded ${plugins.size} command(s).`)
    console.log(`[PLUGIN] Loaded ${messageListeners.length} message listener(s).`)
    console.log(`[PLUGIN] Loaded ${groupListeners.length} group listener(s).`)
    console.log(`[PLUGIN] Loaded ${setupHooks.length} setup hook(s).`)
  } catch (error) {
    console.error('[PLUGIN] Loader error:', error?.stack || error?.message || error)
  }

  startMemoryWatch()
  await connect()
}

process.on('uncaughtException', error => {
  console.error('[PROCESS] Uncaught exception:', error?.stack || error?.message || error)
})

process.on('unhandledRejection', error => {
  console.error('[PROCESS] Unhandled rejection:', error?.stack || error?.message || error)
})

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true

  console.log(`[PROCESS] ${signal} received.`)
  clearTimeout(reconnectTimer)
  clearTimeout(openWatchdog)

  try {
    await Promise.race([
      (async () => {
        if (syncPromise) await syncPromise
        await pushSession()
      })(),
      sleep(8000)
    ])
  } catch {}

  try { sock?.end(new Error('Process terminated')) } catch {}
  process.exit(exitCode)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

start()
