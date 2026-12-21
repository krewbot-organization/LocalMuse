package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.net.URI
import org.json.JSONObject

// Match the server's HTTPS rule. Loopback is relative to the paired server.
internal fun validConnectorAddress(value: String): Boolean {
    if (value.length !in 8..2000) return false
    val uri = runCatching { URI(value) }.getOrNull() ?: return false
    val host = uri.host ?: return false
    if (uri.rawUserInfo != null || uri.rawFragment != null || uri.port == 0 || uri.port > 65535) return false
    return uri.scheme.equals("https", ignoreCase = true) || (uri.scheme.equals("http", ignoreCase = true) && host.lowercase() in setOf("127.0.0.1", "localhost", "[::1]"))
}

@Composable
internal fun AddConnector(
    client: Connection,
    initialUrl: String,
    initialName: String,
    cancel: () -> Unit,
    changed: () -> Unit,
    close: () -> Unit,
) {
    var url by remember { mutableStateOf(initialUrl) }
    var name by remember { mutableStateOf(initialName.take(40)) }
    var reviewing by remember { mutableStateOf(false) }
    var pending by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    val address = url.trim()
    fun back() {
        when {
            pending -> return
            result != null -> close()
            reviewing -> reviewing = false
            else -> cancel()
        }
    }
    fun finish(message: String) {
        result = message
        pending = false
        changed()
    }
    AlertDialog(
        onDismissRequest = ::back,
        title = { Text(when {
            result != null -> "Connection status"
            reviewing -> "Add this server?"
            else -> "Add by URL"
        }) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when {
                    result != null -> Text(result.orEmpty())
                    reviewing -> {
                        if (name.isNotBlank()) Text(name.trim(), style = MaterialTheme.typography.titleMedium)
                        Text(address)
                        Text("Your assistant will contact this address. Every tool starts at Ask. Only add a server you trust.")
                        if (pending) LinearProgressIndicator()
                    }
                    else -> {
                        OutlinedTextField(url, { url = it }, singleLine = true, label = { Text("Server URL") })
                        OutlinedTextField(name, { name = it.take(40) }, singleLine = true, label = { Text("Name (optional)") })
                        Text("Enter an HTTPS address or a local address on the computer running KrewBot. Finish any required sign-in on that computer.",
                            style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        },
        confirmButton = {
            when {
                result != null -> TextButton(onClick = close) { Text("Done") }
                !reviewing -> TextButton(enabled = validConnectorAddress(address), onClick = { reviewing = true }) { Text("Review") }
                else -> TextButton(enabled = !pending, onClick = {
                    if (!pending && result == null && reviewing) {
                        pending = true
                        val params = obj("url" to address, "untested" to true)
                        if (name.isNotBlank()) params.put("name", name.trim())
                        client.call("connectors.add", params, failure = {
                            finish("Couldn’t confirm the result. Check Connections before trying again.")
                        }) { reply: JSONObject ->
                            val connector = reply.getJSONObject("connector")
                            finish(when (connector.optString("status")) {
                                "ok" -> "Connected to " + connector.getString("name")
                                "needs_signin" -> "Added. Sign in on the computer running KrewBot."
                                else -> "Added, but the server isn’t connected. Check Connections for details."
                            })
                        }
                    }
                }) { Text("Add server") }
            }
        },
        dismissButton = {
            if (result == null) TextButton(enabled = !pending, onClick = ::back) { Text(if (reviewing) "Back" else "Cancel") }
        }
    )
}
