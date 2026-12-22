package com.krewbot.android

import android.text.format.DateUtils
import androidx.compose.foundation.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.*
import java.text.DateFormat
import java.util.Date
import org.json.JSONObject

// LocalMuseUI/MemoryCards.swift. Keep each sheet tied to the revision the user opened.
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MemoryCards(connection: Connection) {
    val pages = remember(connection) { mutableStateMapOf<String, JSONObject>() }
    val keys = listOf("soul", "memory")
    var selected by remember(connection) { mutableStateOf<String?>(null) }
    var failure by remember { mutableStateOf("") }
    var opening by remember(connection) { mutableStateOf(false) }
    var loading by remember { mutableIntStateOf(0) }
    LaunchedEffect(connection, loading) {
        failure = ""
        for (key in keys) {
            if (key in pages) continue
            connection.call("memory.get", obj("page" to key), failure = { failure = it }) {
                pages[key] = it
            }
        }
    }
    fun title(key: String) = key.uppercase() + ".md"
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        for (key in keys) {
            val info = pages[key]
            val detail = when {
                info == null -> if (failure.isEmpty()) "Loading…" else "Unavailable"
                !info.has("changedAt") -> "Not changed yet"
                else -> "Changed " + DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(info.optLong("changedAt")))
            }
            Column(Modifier.weight(1f).raised().clickable(enabled = info != null && !opening) {
                opening = true
                failure = ""
                connection.call("memory.get", obj("page" to key), failure = { pages.remove(key); failure = it; opening = false }) {
                    pages[key] = it
                    opening = false
                    selected = key
                }
            }.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.size(40.dp).background(scheme.primary.copy(alpha = .14f), CircleShape), contentAlignment = Alignment.Center) {
                    if (key == "soul") Glyph("Heart", scheme.primary, 24)
                    else Glyph("Chat", scheme.primary)
                }
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(title(key), style = MaterialTheme.typography.titleMedium)
                    Text("ACCESS WITH CARE", color = scheme.tertiary, fontSize = 11.sp, letterSpacing = .8.sp)
                }
                Text(detail, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            }
        }
    }
    if (failure.isNotBlank()) {
        Text(failure, color = scheme.error)
        TextButton(onClick = { loading++ }) { Text("Retry") }
    }
    val key = selected ?: return
    val info = pages[key] ?: return
    val text = info.getString("text")
    var editing by remember(key) { mutableStateOf(false) }
    var draft by remember(key) { mutableStateOf("") }
    var saving by remember(key) { mutableStateOf(false) }
    var problem by remember(key) { mutableStateOf("") }
    fun update(method: String, data: JSONObject, snapshot: JSONObject) {
        if (saving) return
        saving = true
        problem = ""
        data.put("page", key)
        if (snapshot.has("revision")) data.put("revision", snapshot.getString("revision"))
        connection.call(method, data, failure = { problem = it; saving = false }) {
            pages[key] = it
            saving = false
            editing = false
        }
    }
    ModalBottomSheet(onDismissRequest = { if (!editing && !saving) selected = null },
        sheetGesturesEnabled = !editing && !saving,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != SheetValue.Hidden || (!editing && !saving) }),
        dragHandle={ Box(Modifier.padding(top=7.dp,bottom=10.dp).size(54.dp,5.dp)
            .background(scheme.onSurface.copy(alpha=.20f),CircleShape)) },
        containerColor = scheme.background) {
        Column(Modifier.fillMaxHeight(.925f).padding(horizontal = 22.dp).imePadding(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (key == "soul") Glyph("Heart", dp = 26) else Text("▤", fontSize = 26.sp)
                Spacer(Modifier.width(8.dp))
                Text(title(key), style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                if (editing) {
                    TextButton(enabled = !saving, onClick = { editing = false; problem = "" }) { Text("Cancel") }
                    Button(enabled = !saving && text != draft, onClick = { update("memory.set", obj("text" to draft), info) }) { Text("Save") }
                } else {
                    FilledTonalButton(modifier = Modifier.defaultMinSize(minWidth = 56.dp, minHeight = 46.dp), colors = ButtonDefaults.filledTonalButtonColors(contentColor = scheme.primary), contentPadding = PaddingValues(horizontal = 12.dp), onClick = { draft = text; editing = true }, enabled = !saving) { Text("Edit") }
                    TextButton(contentPadding = PaddingValues(start = 12.dp), enabled = !saving, onClick = { selected = null }) { Text("Done") }
                }
            }
            Text(if (key == "soul") "Who your assistant is. It can grow into it, and tells you when it changes it."
                else "What else your assistant knows about you, and what you want in your Feed.", color = scheme.onSurfaceVariant)
            if (problem.isNotEmpty()) Text(problem, color = scheme.error)
            if (editing) {
                OutlinedTextField(draft, { draft = it }, Modifier.fillMaxSize()
                    .semantics { contentDescription = title(key) }, enabled = !saving,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace))
            } else {
                info.optJSONObject("lastAgentChange")?.let { change ->
                    val at = change.getLong("at")
                    val age by produceState<CharSequence>("", at) {
                        while (true) {
                            value = DateUtils.getRelativeTimeSpanString(at, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS)
                            kotlinx.coroutines.delay(DateUtils.MINUTE_IN_MILLIS)
                        }
                    }
                    Row(Modifier.fillMaxWidth().background(scheme.primaryContainer.copy(alpha = .55f),
                        RoundedCornerShape(12.dp)).padding(10.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Glyph("Sparkle", scheme.onSurfaceVariant, 16)
                        Text("Your assistant: ${change.optString("summary")} · $age", Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        FilledTonalButton(enabled = !saving, contentPadding = PaddingValues(horizontal = 12.dp),
                            onClick = { update("memory.undo", obj(), change) }) {
                            Text("Undo", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                val bulletColor = scheme.primary.copy(alpha = .7f)
                val paragraphs = remember(text, bulletColor) { memoryParagraphs(text, bulletColor) }
                SelectionContainer {
                    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(9.dp)) {
                        for (paragraph in paragraphs) Text(paragraph, fontSize = 17.25.sp, lineHeight = 22.sp)
                    }
                }
            }
        }
    }
}
