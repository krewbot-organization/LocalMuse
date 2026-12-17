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
    Thread("Chat", "messages.list", "messages")
}

fun JSONObject.summary(): String = rows("parts").joinToString("\n") { part ->
    when (part.getString("type")) {
        "text" -> part.getString("text")
        "attachment" -> part.getString("name")
        "card" -> part.optJSONObject("notice")?.optString("text") ?: "Card · Open on Mac"
        else -> "Open on Mac"
    }
}

fun request(id: Int, method: String, params: JSONObject) =
    obj("jsonrpc" to "2.0", "id" to id, "method" to method, "params" to params)
