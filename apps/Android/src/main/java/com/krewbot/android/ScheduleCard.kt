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
private fun scheduleTime(millis: Long): String {
    val date = Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault())
    val day = when (ChronoUnit.DAYS.between(LocalDate.now(date.zone), date.toLocalDate())) {
        0L -> "Today"
        1L -> "Tomorrow"
        in 2L..6L -> date.format(DateTimeFormatter.ofPattern("EEE"))
        else -> date.format(DateTimeFormatter.ofPattern("MMM d,"))
    }
    return day + " " + date.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT))
}

@Composable
fun ScheduleCard(row: JSONObject, busy: Boolean, toggle: () -> Unit, run: () -> Unit,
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
            val next = when {
                paused -> "Paused"
                row.has("nextRunAt") -> scheduleTime(row.getLong("nextRunAt"))
                else -> "Done"
            }
            FlowRow(horizontalArrangement=Arrangement.spacedBy(6.dp),verticalArrangement=Arrangement.spacedBy(4.dp)) {
                Row(Modifier.background(scheme.primary.copy(alpha=.1f),capsule).padding(8.dp,3.dp),
                    verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(4.dp)) {
                    Glyph(if (paused) "Pause" else "Calendar",scheme.primary,12)
                    Text(next,color=scheme.primary,style=MaterialTheme.typography.bodySmall)
                }
                if (row.optJSONObject("when")?.has("cron")==true)
                    Text("Repeats",Modifier.padding(top=3.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
            }
            if (row.optString("lastResult").isNotBlank())
                Text(row.getString("lastResult"),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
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
            DropdownMenu(menu,{menu=false}) {
                if (!reminder) DropdownMenuItem({ Text("Run now") },{menu=false;run()},enabled=!busy)
                DropdownMenuItem({ Text(action) },{menu=false;toggle()},enabled=!busy)
                DropdownMenuItem({ Text("Open chat") },{menu=false;open()},enabled=!busy)
                HorizontalDivider()
                DropdownMenuItem({ Text("Delete…",color=scheme.error) },{menu=false;delete()},enabled=!busy)
            }
        }
    }
}
