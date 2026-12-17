package com.krewbot.android

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.json.JSONObject

// The session handle survives switching to a browser. Codes stay in the visible form only.
class Subscription(val id: String, val provider: String, initial: JSONObject) {
    var state by mutableStateOf(initial)

    fun update(result: JSONObject) { state = result.getJSONObject("state") }
}

fun signInPage(provider: String, url: String): Uri? {
    val uri = Uri.parse(url)
    val hosts = when (provider) {
        "claude-subscription" -> setOf("claude.com", "claude.ai")
        "chatgpt-subscription" -> setOf("auth.openai.com", "chatgpt.com")
        else -> return null
    }
    return uri.takeIf { it.scheme == "https" && it.host in hosts && it.userInfo == null && it.port in listOf(-1, 443) }
}

@Composable
fun SignInDialog(session: Subscription, connection: Connection, close: () -> Unit) {
    val state = session.state
    val phase = state.getString("phase")
    val context = LocalContext.current
    var code by remember(session) { mutableStateOf("") }
    var error by remember(session) { mutableStateOf("") }
    var sending by remember(session) { mutableStateOf(false) }
    var polling by remember(session, connection) { mutableStateOf(false) }
    val params = obj("id" to session.id)
    fun cancel() {
        if (phase == "waiting") connection.call("settings.signIn.cancel", params)
        close()
    }
    LaunchedEffect(session, phase, connection, sending) {
        if (phase == "waiting" && !sending) {
            while (true) {
                delay(1800)
                if (polling) continue
                polling = true
                connection.call("settings.signIn.status", params, failure = {
                    polling = false
                    session.state = obj("phase" to "failed", "error" to it)
                }) {
                    polling = false
                    if (session.state.optString("phase") == "waiting") session.update(it)
                }
            }
        }
    }
    AlertDialog(onDismissRequest = { cancel() }, title = {
        Text(if (session.provider == "claude-subscription") "Claude sign-in" else "ChatGPT sign-in")
    }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (phase) {
                "done" -> Text("Subscription connected")
                "failed" -> Text(state.getString("error"))
                else -> {
                    val page = signInPage(session.provider, state.optString("url"))
                    if (page == null) Text("Unrecognized sign-in address. Cancel and try again.")
                    else {
                        Text("Connect this subscription to your assistant. Finish on " + page.host + " and return here.")
                        if (state.has("userCode")) Text("Enter this code on the site · " + state.getString("userCode"))
                        TextButton(onClick = {
                            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, page)) }
                                .onFailure { error = "No browser available" }
                        }) { Text("Open sign-in page") }
                        if (state.optBoolean("canPasteCode")) {
                            OutlinedTextField(code, { code = it.take(4000) }, singleLine = true,
                                visualTransformation = PasswordVisualTransformation(), label = { Text("Sign-in code") })
                            Button(enabled = !sending && !polling && code.trim().length >= 4, onClick = {
                                sending = true
                                connection.call("settings.signIn.code", obj("id" to session.id, "code" to code.trim()),
                                    failure = { sending = false; error = it }) {
                                    sending = false
                                    session.update(it)
                                }
                                code = ""
                            }) { Text("Submit code") }
                        }
                    }
                    if (error.isNotBlank()) Text(error)
                }
            }
        }
    }, confirmButton = {
        TextButton(onClick = { cancel() }) { Text(if (phase == "waiting") "Cancel" else "Done") }
    })
}
