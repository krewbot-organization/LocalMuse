package com.krewbot.android

import java.net.URI
import java.util.Base64
import org.json.JSONObject

fun obj(vararg pairs: Pair<String, Any>) = JSONObject().apply {
    pairs.forEach { (key, value) -> put(key, value) }
}

fun JSONObject.rows(key: String) = getJSONArray(key).let { array ->
    List(array.length()) { array.getJSONObject(it) }
}

data class Server(val id: String, val addresses: List<String>, val pin: String) {
    companion object {
        fun read(data: JSONObject): Server {
            require(data.getInt("v") == 1)
            val addresses = data.getJSONArray("addresses")
            val urls = List(addresses.length()) {
                val url = URI(addresses.getString(it))
                require(url.scheme == "wss" && url.host != null && url.userInfo == null &&
                    url.path in listOf("", "/") && url.query == null && url.fragment == null)
                "https://" + url.rawAuthority
            }
            val pin = data.getString("fingerprint").lowercase()
            require(urls.isNotEmpty() && pin.matches(Regex("[a-f0-9]{64}")))
            return Server(data.getString("serverId"), urls, pin)
        }
    }
}

fun pairing(link: String): JSONObject {
    val uri = URI(link.trim())
    require(uri.scheme == "krewbot" && uri.rawAuthority == "pair")
    val encoded = uri.rawQuery.split("&").single { it.startsWith("d=") }.drop(2)
    return JSONObject(String(Base64.getUrlDecoder().decode(encoded), Charsets.UTF_8)).also {
        Server.read(it)
        require(it.getString("code").isNotBlank())
    }
}

enum class Page(val label: String, val method: String, val key: String) {
    Chats("Chats", "chats.list", "chats"),
    Requests("Requests", "approvals.list", "approvals"),
    Feed("Feed", "feed.list", "posts"),
    Tasks("To-do", "tracking.list", "items"),
    Spaces("Spaces", "spaces.list", "spaces"),
    Search("Search", "search.query", "hits"),
    Library("Library", "library.list", "items"),
    Schedules("Schedules", "schedules.list", "schedules"),
    Ideas("Ideas", "ideas.list", "ideas"),
    Workers("Work", "workers.list", "workers"),
    Browsers("Browser", "browsers.list", "browsers"),
    Settings("Settings", "server.info", "-"),
    Devices("Devices", "devices.list", "devices"),
    Permissions("Permissions", "always.list", "always"),
    Skills("Skills", "skills.list", "skills"),
    Connections("Connections", "connections.list", "connections"),
    Connectors("Connectors", "connectors.list", "connectors"),
    Accounts("Accounts", "accounts.list", "accounts"),
    Memory("Memory", "memory.list", "pages"),
    Friends("Friends", "friends.list", "friends"),
    VaultItems("Vault", "vault.list", "entries"),
    Usage("Usage", "usage.get", "month"),
    Thread("Chat", "messages.list", "messages")
}

fun JSONObject.summary(): String = rows("parts").joinToString("\n") { part ->
    when (part.getString("type")) {
        "text" -> part.getString("text")
        "attachment" -> part.getString("name")
        "card" -> part.optJSONObject("notice")?.optString("text") ?: ""
        "tool" -> part.optString("name") + " · " + part.optString("summary")
        else -> ""
    }
}

fun request(id: Int, method: String, params: JSONObject) =
    obj("jsonrpc" to "2.0", "id" to id, "method" to method, "params" to params)

// Update older pages without inserting unseen messages or changing the transcript order.
internal fun replaceLoadedMessage(loaded: List<JSONObject>, message: JSONObject): List<JSONObject> {
    val index = loaded.indexOfFirst { it.optString("id") == message.getString("id") }
    if (index < 0) return loaded
    return loaded.toMutableList().apply { set(index, message) }
}

// LinkedHashMap replaces overlapping snapshots without moving their transcript positions.
fun mergeMessages(history: List<JSONObject>, recent: List<JSONObject>): List<JSONObject> =
    (history + recent).associateBy { it.getString("id") }.values.toList()

// A card can submit a secret and later be declined. Never add form fields to its shared parameters.
fun formParams(base: JSONObject, input: JSONObject): JSONObject = JSONObject(base.toString()).apply {
    for (key in input.keys()) put(key, input.getString(key))
}

// Mirrors the keyless defaults and Claude engine branch in server/src/runtime/providers.ts.
fun hasModelDefault(provider: String) = provider in setOf("claude-subscription", "anthropic", "opencode-free", "mac-local")

// Preserve blank lines inside Markdown blockquotes and never copy the surrounding reply.
fun quotedDrafts(text: String): List<String> = buildList {
    val lines = mutableListOf<String>()
    fun finish() {
        val quote = lines.joinToString("\n").trim()
        if (quote.isNotEmpty()) add(quote)
        lines.clear()
    }
    var fence: String? = null
    for (line in text.lineSequence()) {
        val trimmed = line.trimStart()
        if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
            val marker = trimmed.take(3)
            if (fence == null) fence = marker else if (fence == marker) fence = null
        }
        if (fence == null && trimmed.startsWith(">")) lines.add(trimmed.drop(1).removePrefix(" "))
        else finish()
    }
    finish()
}
