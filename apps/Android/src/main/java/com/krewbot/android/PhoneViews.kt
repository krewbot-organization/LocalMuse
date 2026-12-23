package com.krewbot.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.*

// LocalMuseUI/AccountSignIn.swift. Only a configured store can supply a price or a purchase.
@Composable
fun Welcome(host: Hosting?, notice: String?, mac: () -> Unit, signIn: (() -> Unit)? = null, cloud: () -> Unit = {}, restore: () -> Unit = {}) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        MuseFace(sizeDp = 72, smiling = true)
        Text("Say hi to your assistant", fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        if (notice != null) Text(notice, textAlign = TextAlign.Center)
        WelcomeChoice("Mac", "Use it with your Mac", "Free. KrewBot runs on your Mac: pair with the code it shows.", action = mac)
        if (host != null) WelcomeChoice("Privacy & Security", "Get a private, secure server",
            "No Mac needed. We run your assistant for you, 24/7.", host.offers.first().let { if(it.freeWeek) "1 week free, then "+it.price else it.price }, cloud)
        if (signIn != null) TextButton(onClick = signIn) { Text("Already have an account? Sign in", fontSize = 13.sp) }
        if (host != null) PlanTerms(host,restore)
    }
}

@Composable
private fun WelcomeChoice(icon: String, title: String, detail: String, price: String? = null, action: () -> Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(scheme.primaryContainer.copy(alpha=.52f))
        .clickable(role=Role.Button, onClick=action).padding(16.dp), verticalAlignment=Alignment.CenterVertically,
        horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        Glyph(icon,if(icon=="Mac") scheme.tertiary else scheme.primary,30)
        Column(Modifier.weight(1f).padding(end=8.dp)) {
            Text(title,style=MaterialTheme.typography.titleMedium)
            Text(detail,color=scheme.onSurfaceVariant,fontSize=13.sp,lineHeight=18.sp)
            if (price != null) Text(price,color=scheme.primary,fontSize=13.sp,fontWeight=FontWeight.Bold)
        }
        Glyph("Forward",scheme.onSurface.copy(alpha=.28f),16)
    }
}

// SettingsPages.swift groups and search terms for the phone.
private val settingGroups = listOf(
    listOf("Account"), listOf("KrewBot","Model","Usage","Connections","Privacy & Security","Devices"),
    listOf("Advanced","Alpha features")
)
private val keywords = mapOf(
    "KrewBot" to "name color colour theme dark light appearance avatar soul memory",
    "Model" to "claude chatgpt gemini provider token api key openrouter opencode",
    "Usage" to "cost tokens budget limits",
    "Connections" to "apps integrations connectors email",
    "Privacy & Security" to "usage analytics passcode permissions lock sharing conversations",
    "Devices" to "pairing assistant switch",
    "Account" to "plan subscription google sign in out delete email",
    "Advanced" to "server version reset erase schedule",
    "Alpha features" to "beta experimental friends voice calls"
)

@Composable
fun ColumnScope.SettingsList(account: KrewBotAccount?, notificationsOff: Boolean, notifications: () -> Unit, assistant:@Composable ()->Unit, forget:@Composable ()->Unit, select: (String) -> Unit) {
    var query by remember { mutableStateOf("") }
    val needle = query.trim()
    val groups = settingGroups.map { group -> group.filter { ("$it " + keywords[it]).contains(needle,true) } }
    Column(Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()),
        verticalArrangement=Arrangement.spacedBy(27.dp)) {
        if (needle.isEmpty() && account != null && !account.signedIn) Column(verticalArrangement=Arrangement.spacedBy(8.dp)) {
            SignInCard(account)
            HelpText("Reach your assistants from all your devices.")
        }
        if (notificationsOff && "notifications alerts".contains(needle,true)) {
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(24.dp)).background(groupedSurface)
                .clickable(onClick=notifications).padding(20.dp), verticalAlignment=Alignment.CenterVertically,
                horizontalArrangement=Arrangement.spacedBy(14.dp)) {
                Glyph("Muted",scheme.error,22)
                Text("Notifications are off — Open Settings",color=scheme.error)
            }
        }
        for (group in groups.filter { it.isNotEmpty() }) {
            Column(verticalArrangement=Arrangement.spacedBy(10.dp)) {
                if(needle.isEmpty() && ("KrewBot" in group || "Account" in group)) {
                    Text(if("KrewBot" in group) "Assistant" else "Account",Modifier.padding(start=18.dp).clearAndSetSemantics { },
                        style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
                }
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(24.dp)).background(groupedSurface)) {
                    if (needle.isEmpty() && "KrewBot" in group) assistant()
                    for ((i,title) in group.withIndex()) {
                        if (i>0) HorizontalDivider(Modifier.padding(start=60.dp,end=18.dp),color=scheme.outlineVariant)
                        Row(Modifier.fillMaxWidth().heightIn(min=54.dp).clickable(role=Role.Button) { select(title) }
                            .padding(horizontal=18.dp,vertical=10.dp),verticalAlignment=Alignment.CenterVertically,
                            horizontalArrangement=Arrangement.spacedBy(16.dp)) {
                            Glyph(title,dp=24)
                            Text(title,Modifier.weight(1f),fontSize=17.5.sp)
                            Glyph("Forward",scheme.onSurface.copy(alpha=.26f),18,true)
                        }
                    }
                    if(needle.isEmpty() && "KrewBot" in group) forget()
                }
            }
        }
        if (groups.all { it.isEmpty() } && !(notificationsOff && "notifications alerts".contains(needle,true))) Text("No results")
    }
    Row(Modifier.fillMaxWidth().raised(capsule).padding(horizontal=14.dp,vertical=10.dp),
        verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
        Glyph("Search")
        BasicTextField(query,{query=it},Modifier.weight(1f).semantics { contentDescription="Search settings" },
            singleLine=true,textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),
            cursorBrush=SolidColor(scheme.primary),decorationBox={ field ->
                Box { if(query.isEmpty()) Text("Search settings",color=scheme.onSurfaceVariant); field() }
            })
        if(query.isNotEmpty()) Box(Modifier.clickable { query="" }.semantics { contentDescription="Clear search" }) { Glyph("Close") }
    }
}

@Composable
fun AssistantNames(assistant: String?, user: String?, busy: Boolean, save: (String, String) -> Unit) {
    Column(Modifier.fillMaxWidth().background(scheme.surface,RoundedCornerShape(24.dp)).padding(18.dp),
        verticalArrangement=Arrangement.spacedBy(12.dp)) {
        for ((key,initial) in listOf("Assistant" to assistant, "User" to user)) {
            if (initial == null) continue
            if (key == "Assistant" && user == null) {
                var entry by remember(initial) { mutableStateOf(initial) }
                Text("Name",color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
                Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                    BasicTextField(entry,{entry=it},Modifier.weight(1f).border(1.dp,scheme.outlineVariant,RoundedCornerShape(10.dp))
                        .padding(10.dp).semantics { contentDescription="Assistant name" },singleLine=true,
                        textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface))
                    val trimmed=entry.trim()
                    Button(enabled=!busy && trimmed!=initial && trimmed.length in 1..60,
                        onClick={save("settings.setAssistantName",trimmed)},colors=ButtonDefaults.buttonColors(
                            disabledContainerColor=scheme.primary.copy(alpha=.35f),disabledContentColor=scheme.onPrimary)) { Text("Save") }
                }
                continue
            }
            if (key == "User" && assistant != null) HorizontalDivider(color=scheme.outlineVariant)
            var draft by remember(key,initial) { mutableStateOf(initial) }
            val label = if (key=="Assistant") "Assistant name" else "What should I call you?"
            BasicTextField(draft,{draft=it},Modifier.fillMaxWidth().border(1.dp,scheme.outlineVariant,RoundedCornerShape(10.dp))
                .padding(12.dp).semantics { contentDescription=label },singleLine=true,
                textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),cursorBrush=SolidColor(scheme.primary),
                decorationBox={field -> Box { if(draft.isEmpty()) Text(label,color=scheme.onSurfaceVariant);field() } })
            HorizontalDivider(color=scheme.outlineVariant)
            val name=draft.trim()
            Button(enabled=!busy && name!=initial && name.length<=60 && (key=="User" || name.isNotEmpty()),
                onClick={save("settings.set"+key+"Name",name)},colors=ButtonDefaults.buttonColors(
                    disabledContainerColor=scheme.primary.copy(alpha=.35f),disabledContentColor=scheme.onPrimary)) {
                Text(if(key=="User") "Save your name" else "Save name")
            }
        }
    }
}

@Composable
fun AppearanceChoices(palette: String, theme: String, enabled: Boolean, update: (String,String) -> Unit) {
    Column(Modifier.background(scheme.surface,RoundedCornerShape(24.dp)).padding(14.dp),
        verticalArrangement=Arrangement.spacedBy(16.dp)) {
        Row(Modifier.fillMaxWidth()) {
            for (color in listOf("coral","ocean","forest","sunset","lilac","mono")) {
                Column(Modifier.weight(1f).semantics { selected=color==palette }
                    .clickable(enabled=enabled) { update("avatarColor",color) },horizontalAlignment=Alignment.CenterHorizontally) {
                    Box(Modifier.border(2.dp,if(color==palette) scheme.primary else Color.Transparent,capsule).padding(4.dp)) {
                        MuseFace(color,34)
                    }
                    Text(color.replaceFirstChar { it.uppercase() },style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                }
            }
        }
        HorizontalDivider(color=scheme.outlineVariant)
        Row(Modifier.background(scheme.surfaceVariant,capsule).padding(3.dp)) {
            for (mode in listOf("system","light","dark")) {
                Box(Modifier.weight(1f).background(if(mode==theme) scheme.surface else Color.Transparent,capsule)
                    .semantics { selected=mode==theme }.clickable(enabled=enabled) { update("theme",mode) }
                    .padding(vertical=8.dp),contentAlignment=Alignment.Center) {
                    Text(mode.replaceFirstChar { it.uppercase() },fontSize=14.sp)
                }
            }
        }
    }
}

val panelPages = linkedMapOf(Page.Schedules to "Schedules", Page.Requests to "Approvals",
    Page.Browsers to "Browser", Page.Memory to "Identity")

@Composable
fun AssistantHeader(name: String, palette: String, active: Page, waiting: Int, close: () -> Unit, select: (Page) -> Unit) {
    Column(Modifier.fillMaxWidth(),horizontalAlignment=Alignment.CenterHorizontally,
        verticalArrangement=Arrangement.spacedBy(8.dp)) {
        Box(Modifier.align(Alignment.Start).size(40.dp).clip(capsule).background(scheme.surface)
            .border(1.dp,scheme.outlineVariant,capsule).clickable(onClick=close)
            .semantics { contentDescription="Close assistant" },contentAlignment=Alignment.Center) {
            Glyph("Close",scheme.onSurfaceVariant,15,true)
        }
        Box(Modifier.shadow(8.dp,capsule).background(scheme.surface,capsule).padding(6.dp)) { MuseFace(palette,90,smiling=true) }
        Text(name,style=MaterialTheme.typography.titleLarge)
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)) {
            Box(Modifier.size(8.dp).background(Color(0xff4f8a6b),capsule))
            Text("Connected",color=scheme.onSurfaceVariant)
        }
        Row(Modifier.padding(vertical=10.dp).background(scheme.surfaceVariant,capsule).padding(4.dp)) {
            for ((index,entry) in panelPages.entries.withIndex()) {
                val (target,label)=entry
                if(index>0) {
                    val adjacent=active==target || active==panelPages.keys.elementAt(index-1)
                    Box(Modifier.align(Alignment.CenterVertically).width(1.dp).height(18.dp).background(if(adjacent) Color.Transparent else scheme.outlineVariant))
                }
                Box(Modifier.weight(1f).height(34.dp)
                    .then(if(active==target) Modifier.shadow(3.dp,capsule).background(scheme.surface,capsule) else Modifier)
                    .clickable(role=Role.Tab) { if(target!=active) select(target) }
                    .semantics { contentDescription=label; selected=active==target },contentAlignment=Alignment.Center) {
                    Glyph(label,if(active==target) scheme.onSurface else scheme.onSurfaceVariant,15,active==target)
                    if(target==Page.Requests) BadgeNumber(waiting,Modifier.offset(11.dp,(-9).dp))
                }
            }
        }
    }
}

@Composable
fun PlanTerms(host: Hosting, restore: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        val titles = listOf("Restore purchases","Terms","Privacy").drop(if (host.checkout == null) 0 else 1)
        for (title in titles) {
            if (title != titles.first()) Text("·", color = scheme.onSurfaceVariant)
            Text(title, Modifier.clickable {
                if (title == "Restore purchases") restore() else host.legal(title == "Privacy")
            }.padding(vertical = 14.dp), style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        }
    }
}

@Composable
fun ChatNotice(text: String, warning: Boolean) {
    val tint=if(warning) scheme.error else scheme.primary
    val shape=RoundedCornerShape(16.dp)
    Row(Modifier.fillMaxWidth().background(tint.copy(alpha=.09f),shape)
        .border(1.dp,tint.copy(alpha=.20f),shape).padding(14.dp,10.dp),
        horizontalArrangement=Arrangement.spacedBy(10.dp)) {
        Box(Modifier.padding(top=2.dp).size(17.dp).background(tint,capsule),contentAlignment=Alignment.Center) {
            Text(if(warning) "!" else "i",color=scheme.surface,fontSize=12.sp,lineHeight=14.sp,fontWeight=FontWeight.Bold)
        }
        Text(text,style=MaterialTheme.typography.bodyMedium)
    }
}

internal fun approvalRemaining(millis: Long): String {
    val minutes = (millis / 60_000L).coerceAtLeast(1)
    val hours = minutes / 60
    val days = hours / 24
    fun unit(value: Long, name: String) = "$value $name" + if(value==1L) "" else "s"
    return when {
        days > 0 -> unit(days,"day") + if(hours % 24 == 0L) "" else ", " + unit(hours % 24,"hr")
        hours > 0 -> unit(hours,"hr") + if(minutes % 60 == 0L) "" else ", " + unit(minutes % 60,"min")
        else -> unit(minutes,"min")
    }
}

@Composable
fun ApprovalExpiry(deadline: Long) {
    val now by produceState(System.currentTimeMillis(),deadline) {
        while(value<deadline) {
            kotlinx.coroutines.delay((deadline-value).coerceIn(1000L,60_000L))
            value=System.currentTimeMillis()
        }
    }
    val label=if(deadline<=now) "Expired" else {
        "Expires " + approvalRemaining(deadline-now)
    }
    Text(label,Modifier.fillMaxWidth(),textAlign=TextAlign.End,style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
}
