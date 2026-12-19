package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.background
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import org.json.JSONObject

@Composable
fun LocalModels(local: JSONObject, model: JSONObject, choose: (String, JSONObject) -> Unit) {
    if (!local.optBoolean("available")) {
        local.optString("reason").takeIf { it.isNotBlank() }?.let { Text(it) }
        return
    }
    val active = model.optString("provider") == "mac-local"
    val mode = local.optString("mode")
    var expanded by remember(active) { mutableStateOf(active) }
    var advanced by remember(mode, active) { mutableStateOf(!active || mode == "advanced") }
    val models = local.rows("models")
    fun name(id: String) = models.find { it.optString("id") == id }?.optString("name") ?: id
    val current = model.optString("model").ifBlank { local.optString("recommended") }
    TextButton(onClick = { expanded = !expanded }) { Text("Run on this Mac") }
    if (!expanded) return
    Text("Mac memory · " + local.optInt("memoryGB") + " GB")
    if (active) {
        Text("Using " + name(current) + " · " + (local.optInt("context") / 1024) + "K context")
        Text(if (local.optString("state") == "ready") "Loaded" else local.optString("state"))
        if (local.has("error")) Text(local.optString("error"))
    }
    Row(Modifier.fillMaxWidth().background(scheme.surfaceVariant, RoundedCornerShape(12.dp)).padding(3.dp)) {
        for ((value, label) in listOf(false to "Recommended", true to "Advanced")) {
            val chosen = advanced == value
            Box(Modifier.weight(1f).clip(RoundedCornerShape(10.dp))
                .background(if (chosen) scheme.surface else scheme.surfaceVariant)
                .selectable(chosen, role = Role.Tab) { advanced = value }
                .padding(vertical = 9.dp), contentAlignment = Alignment.Center) {
                Text(label, style = MaterialTheme.typography.labelLarge)
            }
        }
    }
    if (!advanced) {
        Text("KrewBot keeps the model up to date. It may download a new one.")
        local.optJSONObject("upgrade")?.let {
            Text("Updating to " + name(it.getString("modelId")) + if (it.optBoolean("downloading")) " · downloading" else " · waiting")
            if (it.has("problem")) Text(it.optString("problem"))
        }
        if (!active || mode == "advanced") TextButton(onClick = {
            choose("settings.setModel", obj("provider" to "mac-local"))
        }) { Text("Use recommended") }
        return
    }
    for (entry in models) {
        val possible = entry.optBoolean("fitsShortest", entry.optBoolean("fits"))
        if (!possible && !entry.optBoolean("downloaded") && !(active && entry.optString("id") == current)) continue
        val id = entry.getString("id")
        TextButton(enabled = entry.optBoolean("fits"), modifier = Modifier.semantics { selected = active && id == current },
            onClick = { choose("settings.setModel", obj("provider" to "mac-local", "model" to id)) }) {
            Text(entry.getString("name"))
        }
        if (!possible) Text("Too big for this Mac’s memory")
        else if (!entry.optBoolean("fits")) Text("Needs a shorter context")
        if (entry.has("note")) Text(entry.optString("note"))
    }
    if (active) {
        Text("Context length")
        if (mode == "advanced") {
            for (context in local.rows("contexts")) {
                val tokens = context.getInt("tokens")
                TextButton(enabled = context.getBoolean("fits") && tokens != local.optInt("context"),
                    onClick = { choose("localModel.setContext", obj("tokens" to tokens)) }) { Text("${tokens / 1024}K") }
            }
        } else Text("Select a model to set its context.")
        val keep = local.optBoolean("keepLoaded")
        TextButton(onClick = { choose("localModel.setKeepLoaded", obj("on" to !keep)) }) {
            Text(if (keep) "Unload after 10 minutes" else "Keep loaded")
        }
    }
}
