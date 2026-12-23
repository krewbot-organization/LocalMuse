package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

// Screens consume offers supplied by the store. No default price or synthetic receipt ships in the app.
data class Offer(val id: String, val name: String, val price: String, val storage: String, val cpus: Int, val memoryGB: Int, val hours: Int, val freeWeek: Boolean = false)
interface Hosting {
    val offers: List<Offer>
    val currentPlan: String?
    suspend fun authenticate(): Boolean
    suspend fun restore(): String?
    suspend fun purchase(plan: String): String?
    fun legal(privacy: Boolean)
    /** Why a plan can't be bought here now. */
    fun unavailable(plan: String): String? = null
    /** A purchase that leaves the app and shows its own progress. Its server comes with the account, so nothing is restored. */
    val checkout: Checkout? get() = null
}

@Composable
fun HostingScreen(host: Hosting, account: KrewBotAccount?, settings: Boolean, paired: (String) -> Unit, planVisible: (Boolean) -> Unit = {}, closePlans: (() -> Unit)? = null, direct: @Composable (() -> Unit) -> Unit) {
    var screen by remember { mutableStateOf(if (closePlans != null) "plans" else if (settings) "settings" else "welcome") }
    var selected by remember(host, host.offers.map { it.id }) { mutableStateOf(host.offers.firstOrNull()?.id) }
    var pending by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf("") }
    var authorizing by remember { mutableStateOf(false) }
    val action = pending
    if (action != null) {
        Text(if (authorizing) "Signing in" else when (action) {
            "restore" -> "Restoring purchases"
            else -> if (settings) "Updating plan" else "Creating your private server"
        })
        LaunchedEffect(action) {
            try {
                val link = when (action) {
                    "restore" -> host.restore()
                    else -> {
                        if (!settings && !host.authenticate()) return@LaunchedEffect
                        authorizing = false
                        host.purchase(action)
                    }
                }
                if (link != null) paired(link)
                else if (host.checkout != null && closePlans != null) closePlans()
                else screen = if (closePlans != null) "plans" else if (settings) "settings" else "welcome"
            } catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (_: Exception) { error = "Could not finish. Check your account before trying again." }
            finally { pending = null; authorizing = false }
        }
        return
    }
    if (error.isNotBlank()) Text(error)
    if (screen=="plans" && !settings) DisposableEffect(Unit) {
        planVisible(true)
        onDispose { planVisible(false) }
    }
    when (screen) {
        "welcome" -> Welcome(host, account?.notice, { screen = "direct" }, account?.let { { screen = "signIn" } },
            { screen = "plans" }, { pending = "restore" })
        "settings" -> TextButton(onClick = { screen = "plans" }) { Text("Plan") }
        "signIn" -> account?.let { SignInPage(it, { screen="direct" }) { screen="welcome" } }
        "direct" -> direct { screen = "welcome" }
        "plans" -> Column(Modifier.fillMaxWidth().padding(horizontal=if(settings) 0.dp else 4.dp,vertical=10.dp),
            horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(10.dp)) {
            fun back() {
                if (closePlans != null) closePlans() else screen=if(settings) "settings" else "welcome"
            }
            androidx.activity.compose.BackHandler { back() }
            Box(Modifier.fillMaxWidth(),contentAlignment=Alignment.Center) {
                TextButton(onClick=::back,
                    modifier=Modifier.align(Alignment.CenterStart).raised(capsule),contentPadding=PaddingValues(horizontal=16.dp)) {
                    Text("Back",color=scheme.onSurface,fontSize=17.sp)
                }
                Text(if(settings) "Plan" else "Choose your plan",style=MaterialTheme.typography.titleMedium)
            }
            if (!settings) Text("No Mac needed. We run your assistant for you, 24/7. Change plans any time.",
                textAlign=TextAlign.Center, color=scheme.onSurfaceVariant,modifier=Modifier.padding(horizontal=8.dp,vertical=12.dp))
            if (host.offers.isEmpty()) Text("Plans are currently unavailable.")
            for (offer in host.offers) {
                val current = offer.id == host.currentPlan && settings
                val chosen = if(settings) current else selected == offer.id
                val unavailable = host.unavailable(offer.id)
                val radius=RoundedCornerShape(14.dp)
                val card=Modifier.fillMaxWidth().clip(radius).background(scheme.surface)
                    .border(if(chosen) 2.dp else 1.dp,if(chosen) scheme.primary else scheme.outlineVariant,radius)
                Row((if(settings) card else card.selectable(chosen,enabled=unavailable==null,role=Role.RadioButton) { selected=offer.id }
                    .semantics { contentDescription="Select "+offer.name }).padding(14.dp),
                    horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)) {
                        Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                            Text(offer.name,fontWeight=FontWeight.SemiBold)
                            if(current) Text("Current",Modifier.background(scheme.primary,CircleShape).padding(7.dp,2.dp),
                                color=scheme.onPrimary,fontSize=12.sp)
                        }
                        Text("${offer.cpus} CPUs · ${offer.memoryGB} GB memory",color=scheme.onSurfaceVariant,fontSize=17.sp,lineHeight=21.sp,letterSpacing=.05.sp)
                        Text("${offer.storage} · ${offer.hours} hours a month",color=scheme.onSurfaceVariant,fontSize=17.sp,lineHeight=21.sp,letterSpacing=.05.sp)
                        if(unavailable!=null) Text(unavailable,color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
                    }
                    Column(horizontalAlignment=Alignment.End) {
                        if(!settings && offer.freeWeek) Text("1 week free, then",style=MaterialTheme.typography.titleMedium)
                        Text(offer.price,fontSize=17.sp,letterSpacing=0.25.sp,fontWeight=FontWeight.SemiBold)
                        if (settings && !current) TextButton(onClick = { pending=offer.id }) { Text("Upgrade to " + offer.name) }
                    }
                }
            }
            if (!settings) {
                Button(enabled=selected?.let(host::unavailable)==null && selected!=null,modifier=Modifier.padding(top=8.dp).height(44.dp),onClick={ authorizing=true; pending=selected }) {
                    Text(if(host.offers.any { it.id==selected && it.freeWeek }) "Start your free week" else "Subscribe",fontSize=17.sp)
                }
                PlanTerms(host) { pending="restore" }
            }
        }
    }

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
