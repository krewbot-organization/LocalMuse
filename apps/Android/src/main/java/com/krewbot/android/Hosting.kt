package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

// Screens consume offers supplied by the store. No default price or synthetic receipt ships in the app.
data class Offer(val id: String, val name: String, val price: String, val storage: String)
interface Hosting {
    val offers: List<Offer>
    val currentPlan: String?
    suspend fun signIn(): String?
    suspend fun restore(): String?
    suspend fun purchase(plan: String): String?
    fun legal(privacy: Boolean)
}

@Composable
fun HostingScreen(host: Hosting, settings: Boolean, paired: (String) -> Unit, direct: @Composable () -> Unit) {
    var screen by remember { mutableStateOf(if (settings) "settings" else "welcome") }
    var selected by remember { mutableStateOf(host.offers.first().id) }
    var pending by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf("") }
    val action = pending
    if (action != null) {
        Text(when (action) {
            "restore" -> "Restoring purchases"
            "signIn" -> "Signing in"
            else -> if (settings) "Updating plan" else "Creating your private server"
        })
        LaunchedEffect(action) {
            try {
                val link = when (action) {
                    "restore" -> host.restore()
                    "signIn" -> host.signIn()
                    else -> host.purchase(action)
                }
                if (link != null) paired(link)
                else screen = if (settings) "settings" else "welcome"
            } catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (_: Exception) { error = "Could not finish. Check your account before trying again." }
            finally { pending = null }
        }
        return
    }
    if (error.isNotBlank()) Text(error)
    when (screen) {
        "welcome" -> {
            Button(onClick = { screen = "direct" }) { Text("Use it with your Mac") }
            Button(onClick = { screen = "plans" }) { Text("Get a private, secure server") }
            Text(host.offers.first().price)
            TextButton(onClick = { screen = "signIn" }) { Text("Already have an account?") }
            TextButton(onClick = { pending = "restore" }) { Text("Restore purchases") }
            Row {
                TextButton(onClick = { host.legal(false) }) { Text("Terms") }
                TextButton(onClick = { host.legal(true) }) { Text("Privacy") }
            }
        }
        "settings", "signIn" -> {
            TextButton(onClick = { pending = "signIn" }) { Text("Sign in with Apple") }
            if (settings) TextButton(onClick = { screen = "plans" }) { Text("Plan") }
            else TextButton(onClick = { screen = "direct" }) { Text("Pair with a code instead") }
        }
        "direct" -> direct()
        "plans" -> {
            for (offer in host.offers) {
                Text(offer.name + " · " + offer.price)
                Text(offer.storage)
                if (!settings) {
                    FilterChip(selected = selected == offer.id, onClick = { selected = offer.id },
                        label = { Text("Select " + offer.name) })
                } else if (offer.id != host.currentPlan) {
                    TextButton(onClick = { pending = offer.id }) { Text("Upgrade to " + offer.name) }
                }
            }
            if (!settings) Button(onClick = { pending = selected }) {
                Text("Continue with " + host.offers.first { it.id == selected }.name)
            }
        }
    }
    if (screen != "settings" && screen != "welcome")
        TextButton(onClick = { screen = if (settings) "settings" else "welcome" }) { Text("Back") }
}

@Composable
fun ResetDevice(reset: () -> Unit) {
    var visible by remember { mutableStateOf(false) }
    TextButton(onClick = { visible = true }) { Text("Reset this device") }
    if (visible) {
        var confirmation by remember { mutableStateOf("") }
        AlertDialog(onDismissRequest = { visible = false }, title = { Text("Reset this device?") },
            text = { Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("All local pairings and drafts will be removed. Your subscription and server data are kept.")
                OutlinedTextField(confirmation, { confirmation = it }, label = { Text("Type RESET") })
            } }, confirmButton = {
                Button(enabled = confirmation == "RESET", onClick = { visible = false; reset() }) { Text("Reset") }
            }, dismissButton = { TextButton(onClick = { visible = false }) { Text("Cancel") } })
    }
}
