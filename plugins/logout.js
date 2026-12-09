export default {
  command: ['logout', 'logoff'],
  category: 'owner',
  description: 'Logout the bot from the linked device and destroy the session',

  async run({ sock, message, isOwner }) {
    const jid = message.key.remoteJid
    if (!jid) return

    // 🚀 Restrict to owner only
    if (!isOwner) {
      return sock.sendMessage(jid, { 
        text: '❌ *ᴏɴʟʏ ᴛʜᴇ ʙᴏᴛ ᴏᴡɴᴇʀ ᴄᴀɴ ᴜꜱᴇ ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ.*' 
      }, { quoted: message })
    }

    try {
      await sock.sendMessage(jid, { 
        text: '⏳ *ʟᴏɢɢɪɴɢ ᴏᴜᴛ ꜰʀᴏᴍ ᴛʜᴇ ʟɪɴᴋᴇᴅ ᴅᴇᴠɪᴄᴇ...*\n\n_ʏᴏᴜ ᴡɪʟʟ ɴᴇᴇᴅ ᴛᴏ ᴘᴀɪʀ ᴀ ɴᴇᴡ ꜱᴇꜱꜱɪᴏɴ ᴛᴏ ʀᴇꜱᴛᴀʀᴛ ᴛʜᴇ ʙᴏᴛ._' 
      }, { quoted: message })

      // Wait 2 seconds to ensure the message is delivered before the socket drops
      await new Promise(resolve => setTimeout(resolve, 2000))

      // 🚀 Trigger the logout
      await sock.logout()

      // Note: Your index.js will catch the 'loggedOut' event, 
      // delete the session directory, and trigger Heroku auto-delete if enabled.
      
    } catch (error) {
      console.error('[LOGOUT ERROR]:', error)
      // If it fails, it's usually because the socket already closed
    }
  }
}
