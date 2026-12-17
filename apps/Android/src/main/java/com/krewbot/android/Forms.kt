package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.*
import androidx.compose.ui.unit.dp
import org.json.JSONObject

// Never save sensitive form values in the activity state or use them as message text.
@Composable
fun InputDialog(title: String, fields: List<Pair<String, String>>, cancel: () -> Unit, submit: (JSONObject) -> Unit) {
    val values = remember { mutableStateMapOf<String, String>() }
    val pins = setOf("code", "current", "passcode", "repeat")
    fun valid(key: String): Boolean {
        val value = values[key].orEmpty()
        if (key == "key" || key == "token") return value.trim().length >= 10
        if (key == "confirmPassword") return value == values["newPassword"]
        if (key == "repeat") return value == values["code"]
        return if (key in pins) value.matches(Regex("[0-9]{4}")) else value.isNotBlank()
    }
    AlertDialog(onDismissRequest = cancel, title = { Text(title) }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((key, label) in fields) {
                val secret = key in pins || key in setOf("value", "key", "token", "password", "newPassword", "confirmPassword")
                OutlinedTextField(values[key].orEmpty(), { values[key] = if (key in pins) it.take(4) else it },
                    singleLine = true, label = { Text(label) },
                    visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                    keyboardOptions = KeyboardOptions(keyboardType = when {
                        key in pins -> KeyboardType.NumberPassword
                        secret -> KeyboardType.Password
                        else -> KeyboardType.Text
                    }))
            }
        }
    }, confirmButton = {
        TextButton(enabled = fields.all { valid(it.first) }, onClick = {
            val result = obj()
            for ((key, value) in values) if (key != "repeat" && key != "confirmPassword") result.put(key, value)
            values.clear()
            submit(result)
        }) { Text("Confirm") }
    }, dismissButton = { TextButton(onClick = cancel) { Text("Cancel") } })
}
