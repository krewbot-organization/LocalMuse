package com.krewbot.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import java.time.*
import java.time.format.*
import java.time.temporal.ChronoUnit
import org.json.JSONObject

// See LocalMuseUI/SchedulesView.swift. Compare calendar days in the viewer's zone.
private fun scheduleTime(millis: Long, past: Boolean = false): String {
    val date = Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault())
    val days = ChronoUnit.DAYS.between(LocalDate.now(date.zone), date.toLocalDate())
    val clock = date.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT))
    if (past && days == 0L) return clock
    val day = when (days) {
        -1L -> "Yesterday"
        in -6L..-2L -> date.format(DateTimeFormatter.ofPattern("EEE"))
        0L -> "Today"
        1L -> "Tomorrow"
        in 2L..6L -> date.format(DateTimeFormatter.ofPattern("EEE"))
        else -> date.format(DateTimeFormatter.ofPattern("MMM d,"))
    }
    return "$day $clock"
}

internal fun scheduleStatus(row: JSONObject, running: Boolean) = when {
    row.optBoolean("paused") -> "Paused"
    row.has("nextRunAt") -> scheduleTime(row.getLong("nextRunAt"))
    row.optString("kind") == "task" -> if (running) "Running" else "Queued"
    else -> "Done"
}

internal fun scheduleRepeat(row: JSONObject, deviceZone: String): String {
    val zone = row.optString("timeZone")
    val repeat = if (row.optJSONObject("when")?.has("cron")==true) "Repeats" else "Once"
    return if (zone.isBlank() || zone == deviceZone) repeat else "$repeat · $zone"
}

@Composable
fun ScheduleCard(row: JSONObject, busy: Boolean, worker: JSONObject?, viewRun: (String) -> Unit,
                  toggle: () -> Unit, run: () -> Unit,
                 open: () -> Unit, delete: () -> Unit, seen: () -> Unit) {
    val paused = row.optBoolean("paused")
    val reminder = row.optString("kind") == "reminder"
    val change = row.optString("agentChange")
    val tint = if (reminder) Color(0xfff5b562) else scheme.primary
    val action = if (paused) "Resume" else "Pause"
    var menu by remember { mutableStateOf(false) }
    var details by remember(change) { mutableStateOf(change.isNotEmpty()) }
    val changed = if (change.isEmpty()) Modifier else Modifier.border(2.dp,scheme.primary,
        RoundedCornerShape(20.dp)).clickable(enabled = !busy, onClick = seen)
    Row(Modifier.fillMaxWidth().alpha(if (paused) .7f else 1f).raised().then(changed).padding(14.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.size(36.dp).background(tint.copy(alpha=.14f),RoundedCornerShape(10.dp)),
            contentAlignment=Alignment.Center) { Glyph(if (reminder) "Bell" else "Sparkle",tint,18) }
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(5.dp)) {
            if (change.isNotEmpty()) Text(if (change=="created") "New" else "Changed",color=scheme.primary)
            Text(row.getString("title"), style=MaterialTheme.typography.titleMedium)
            val running = worker?.optString("state") == "running"
            val next = scheduleStatus(row,running)
            FlowRow(horizontalArrangement=Arrangement.spacedBy(6.dp),verticalArrangement=Arrangement.spacedBy(4.dp)) {
                Row(Modifier.background(scheme.primary.copy(alpha=.1f),capsule).padding(8.dp,3.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(4.dp)) {
                    Glyph(if (paused) "Pause" else "Calendar",scheme.primary,12)
                    Text(next,color=scheme.primary,style=MaterialTheme.typography.bodySmall)
                }
                Text(scheduleRepeat(row,ZoneId.systemDefault().id),Modifier.padding(top=3.dp),
                    color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
            }
            val result = when {
                running -> "Running now"
                row.has("lastRunAt") && row.optString("lastResult").isNotBlank() ->
                    scheduleTime(row.getLong("lastRunAt"),past=true) + ", " + row.getString("lastResult")
                else -> ""
            }
            if (result.isNotEmpty()) {
                val link = if (worker==null) Modifier else Modifier.clickable { viewRun(worker.getString("id")) }
                Text(result,link,style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
            }
            if (row.optString("prompt").isNotBlank()) {
                Row(Modifier.clickable { details = !details }.padding(vertical=6.dp),verticalAlignment=Alignment.CenterVertically) {
                    Glyph(if(details) "Down" else "Forward",scheme.onSurfaceVariant,14)
                    Text("What I'll do",style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                }
                if (details) Text(row.getString("prompt"),style=MaterialTheme.typography.bodyMedium)
            }
        }
        IconButton(onClick=toggle, enabled=!busy,modifier=Modifier.size(40.dp).semantics { contentDescription=action }) {
            Box(Modifier.size(28.dp).background(scheme.primary.copy(alpha=.1f),capsule),contentAlignment=Alignment.Center) {
                Glyph(action,scheme.primary,14)
            }
        }
        Box {
            IconAction("More","Schedule actions for " + row.getString("title")) { menu=true }
            DropdownMenu(menu,{menu=false},modifier=Modifier.width(246.dp),
                shape=RoundedCornerShape(28.dp),containerColor=scheme.surfaceContainerHigh,
                offset=androidx.compose.ui.unit.DpOffset((-15).dp,(-108).dp)) {
                if (!reminder) DropdownMenuItem({ Text("Run now") },{menu=false;run()},enabled=!busy,leadingIcon={Glyph("Run now",scheme.primary,20)})
                DropdownMenuItem({ Text(action) },{menu=false;toggle()},enabled=!busy,leadingIcon={Glyph(action,scheme.primary,18)})
                DropdownMenuItem({ Text("Open chat") },{menu=false;open()},enabled=!busy,leadingIcon={Glyph("Chat",scheme.primary,20)})
                HorizontalDivider()
                DropdownMenuItem({ Text("Delete…",color=scheme.error) },{menu=false;delete()},enabled=!busy,leadingIcon={Glyph("Trash",scheme.error,20)})
            }
        }
    }
}
