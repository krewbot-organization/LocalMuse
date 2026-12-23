package com.krewbot.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/** One atomic encrypted record, its key in the Android Keystore. */
class EncryptedFile(context: Context, name: String) : AccountStore {
    private val file = AtomicFile(context.noBackupFilesDir.resolve(name))
    private val alias = "krewbot-$name"
    private val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun write(data: JSONObject) {
        val key = store.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val bytes = cipher.iv + cipher.doFinal(data.toString().toByteArray())
        val output = file.startWrite()
        try {
            output.write(bytes)
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }

    override fun read(): JSONObject? {
        if (!file.baseFile.exists()) return null
        val bytes = file.readFully()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, store.getKey(alias, null) as SecretKey, GCMParameterSpec(128, bytes, 0, 12))
        return JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
    }

    override fun delete() {
        file.delete()
        store.deleteEntry(alias)
    }
}

/** The paired assistants. Previous single-assistant installs migrate on the first write. */
class Vault(context: Context) {
    private val file = EncryptedFile(context, "connection")

    private fun write(data: JSONObject) = file.write(data)

    private fun all(): JSONObject {
        val data = file.read() ?: return obj("servers" to obj())
        if (data.has("servers")) return data
        val id = data.getString("serverId")
        return obj("active" to id, "servers" to obj(id to data))
    }

    fun read(): JSONObject? {
        val data = all()
        return data.getJSONObject("servers").optJSONObject(data.optString("active"))
    }

    fun accepts(data: JSONObject): Boolean {
        val existing = all().getJSONObject("servers").optJSONObject(data.getString("serverId")) ?: return true
        return existing.getString("fingerprint").equals(data.getString("fingerprint"), ignoreCase = true)
    }

    /** `activate`: open it. Otherwise it only joins the list. */
    fun save(credentials: JSONObject, activate: Boolean = true) {
        val data = all()
        val id = credentials.getString("serverId")
        val previous = data.getJSONObject("servers").optJSONObject(id)
        if (previous != null) {
            require(previous.getString("fingerprint") == credentials.getString("fingerprint")) {
                "Forget the previous pairing before replacing its certificate."
            }
            previous.optJSONObject("drafts")?.let { credentials.put("drafts", it) }
        }
        data.getJSONObject("servers").put(id, credentials)
        write(if (activate) data.put("active", id) else data)
    }

    /** The assistant's new pass, which each connection brings. */
    fun renew(id: String, pass: String) {
        val data = all()
        val relay = data.getJSONObject("servers").optJSONObject(id)?.optJSONObject("relay") ?: return
        if (relay.optString("pass") == pass) return
        relay.put("pass", pass)
        write(data)
    }

    /** The private servers on this phone: each one's key ID and its server ID. */
    fun privateServers(): Map<String, String> {
        val servers = all().getJSONObject("servers")
        return servers.keys().asSequence().mapNotNull { id -> servers.getJSONObject(id).optJSONObject("relay")?.let { it.getString("aid") to id } }.toMap()
    }

    /** Forgets the assistants reached through this account, and returns their IDs. */
    fun leaveAccount(oh: String): Set<String> {
        val data = all()
        val servers = data.getJSONObject("servers")
        val gone = servers.keys().asSequence().filter { servers.getJSONObject(it).optString("joinedAccount") == oh }.toSet()
        if (gone.isEmpty()) return gone
        gone.forEach(servers::remove)
        if (servers.length() == 0) file.delete() else {
            if (data.optString("active") in gone) data.put("active", "")
            write(data.put("order", org.json.JSONArray(assistantOrder(data))))
        }
        return gone
    }

    fun drafts(id: String, drafts: Map<String, Pair<String, String>>) {
        val data = all()
        val current = data.getJSONObject("servers").optJSONObject(id) ?: return
        val saved = obj()
        for ((chat, draft) in drafts) if (chat.isNotBlank() && draft.first.isNotBlank())
            saved.put(chat, obj("text" to draft.first, "id" to draft.second))
        current.put("drafts", saved)
        write(data)
    }

    fun names(): Map<String, String> {
        val data = all()
        val servers = data.getJSONObject("servers")
        return assistantOrder(data).associateWith { servers.getJSONObject(it).optString("name", "KrewBot") }
    }

    fun reorder(ids: List<String>) {
        val data = all()
        val known = assistantOrder(data)
        require(ids.size == known.size && ids.toSet() == known.toSet())
        write(data.put("order", org.json.JSONArray(ids)))
    }

    fun colors(): Map<String, String> {
        val servers = all().getJSONObject("servers")
        return servers.keys().asSequence().associateWith { servers.getJSONObject(it).optString("avatarColor") }
    }

    fun updateAppearance(id: String, name: String, color: String) {
        val data = all()
        val current = data.getJSONObject("servers").optJSONObject(id) ?: return
        if (current.optString("name") == name && current.optString("avatarColor") == color) return
        current.put("name", name).put("avatarColor", color)
        write(data)
    }

    fun select(id: String?) {
        val data = all()
        require(id == null || data.getJSONObject("servers").has(id))
        write(data.put("active", id ?: ""))
    }

    fun setBrowserAlert(server: String, nonce: String) {
        val data = all()
        val entry = data.getJSONObject("servers").optJSONObject(server) ?: return
        entry.put("browserAlert", nonce)
        write(data)
    }

    fun reset() = file.delete()

    fun forget() {
        val data = runCatching { all() }.getOrNull()
        val servers = data?.getJSONObject("servers")
        servers?.remove(data?.optString("active").orEmpty())
        if (data != null && servers != null && servers.length() > 0)
            write(data.put("active", "").put("order", org.json.JSONArray(assistantOrder(data))))
        else file.delete()
    }
}

// Older records have no order. Only live server IDs may appear, exactly once.
internal fun assistantOrder(data: JSONObject): List<String> {
    val servers = data.getJSONObject("servers")
    val result = linkedSetOf<String>()
    data.optJSONArray("order")?.let { saved ->
        for (i in 0 until saved.length()) {
            val id = saved.optString(i)
            if (servers.has(id)) result.add(id)
        }
    }
    result.addAll(servers.keys().asSequence())
    return result.toList()
}
