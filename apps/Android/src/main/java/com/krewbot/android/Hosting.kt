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
    suspend fun signIn(): String?
    suspend fun restore(): String?
    suspend fun purchase(plan: String): String?
    fun legal(privacy: Boolean)
}

@Composable
fun AccountSignIn(host: Hosting, primary:Boolean=false) {
    var pending by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    if (pending) LaunchedEffect(host) {
        try {
            result = if (host.authenticate()) "Signed in" else ""
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { result="Could not sign in. Try again." }
        finally { pending=false }
    }
    val shape=RoundedCornerShape(10.dp)
    val ink=scheme.onSurface
    val dark=scheme.background.red<.5f
    Row(Modifier.fillMaxWidth().clip(shape).background(if(primary) (if(dark) Color.White else Color.Black) else ink.copy(alpha=.06f))
        .border(1.dp,ink.copy(alpha=.12f),shape).clickable(!pending,role=Role.Button) { pending=true }
        .padding(horizontal=8.dp,vertical=9.dp),verticalAlignment=Alignment.CenterVertically,
        horizontalArrangement=if(primary) Arrangement.Center else Arrangement.spacedBy(10.dp)) {
        AppleMark()
        Text(if(pending) "Signing in" else "Sign in with Apple",color=if(primary) (if(dark) Color.Black else Color.White) else ink,fontWeight=FontWeight.SemiBold)
    }
    if(result.isNotBlank()) Text(result)
}

@Composable
fun HostingScreen(host: Hosting, settings: Boolean, paired: (String) -> Unit, planVisible: (Boolean) -> Unit = {}, closePlans: (() -> Unit)? = null, direct: @Composable (() -> Unit) -> Unit) {
    var screen by remember { mutableStateOf(if (closePlans != null) "plans" else if (settings) "settings" else "welcome") }
    var selected by remember(host, host.offers.map { it.id }) { mutableStateOf(host.offers.firstOrNull()?.id) }
    var pending by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf("") }
    var authorizing by remember { mutableStateOf(false) }
    val action = pending
    if (action != null) {
        Text(if (authorizing) "Signing in" else when (action) {
            "restore" -> "Restoring purchases"
            "signIn" -> "Signing in"
            else -> if (settings) "Updating plan" else "Creating your private server"
        })
        LaunchedEffect(action) {
            try {
                val link = when (action) {
                    "restore" -> host.restore()
                    "signIn" -> host.signIn()
                    else -> {
                        if (!settings && !host.authenticate()) return@LaunchedEffect
                        authorizing = false
                        host.purchase(action)
                    }
                }
                if (link != null) paired(link)
                else screen = if (closePlans != null) "plans" else if (settings) "settings" else "welcome"
            } catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (_: Exception) { error = "Could not finish. Check your account before trying again." }
            finally { pending = null; authorizing = false }
        }
        return
    }
    if (error.isNotBlank()) Text(error)
    if (screen=="signIn") androidx.activity.compose.BackHandler { screen="welcome" }
    if (screen=="plans" && !settings) DisposableEffect(Unit) {
        planVisible(true)
        onDispose { planVisible(false) }
    }
    when (screen) {
        "welcome" -> Welcome(host, { screen = "direct" }, { screen = "plans" },
            { screen = "signIn" }, { pending = "restore" })
        "settings" -> TextButton(onClick = { screen = "plans" }) { Text("Plan") }
        "signIn" -> Column(Modifier.fillMaxWidth().padding(horizontal=24.dp),
            verticalArrangement=Arrangement.spacedBy(16.dp),horizontalAlignment=Alignment.CenterHorizontally) {
            MuseFace(sizeDp=72,smiling=true)
            Text("Say hi to your assistant",style=MaterialTheme.typography.headlineMedium,textAlign=TextAlign.Center)
            val dark=isSystemInDarkTheme()
            Button(onClick={ pending="signIn" },modifier=Modifier.fillMaxWidth().height(50.dp),
                shape=RoundedCornerShape(7.dp),colors=ButtonDefaults.buttonColors(
                    containerColor=if(dark) Color.White else Color.Black,contentColor=if(dark) Color.Black else Color.White)) {
                AppleMark()
                Text("Sign in with Apple",fontSize=19.sp)
            }
            Text("Sign in with the Apple ID you use for KrewBot, and your private server appears here. For an assistant on a Mac, pair with the code it shows.",
                textAlign=TextAlign.Center,fontSize=13.sp,lineHeight=18.sp,color=scheme.onSurfaceVariant)
            TextButton(onClick={screen="direct"}) { Text("Pair with a code instead",fontSize=17.sp) }
            TextButton(onClick={screen="welcome"}) { Text("Back",color=scheme.onSurfaceVariant,fontSize=17.sp) }
        }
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
                val radius=RoundedCornerShape(14.dp)
                val card=Modifier.fillMaxWidth().clip(radius).background(scheme.surface)
                    .border(if(chosen) 2.dp else 1.dp,if(chosen) scheme.primary else scheme.outlineVariant,radius)
                Row((if(settings) card else card.selectable(chosen,role=Role.RadioButton) { selected=offer.id }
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
                    }
                    Column(horizontalAlignment=Alignment.End) {
                        if(!settings && offer.freeWeek) Text("1 week free, then",style=MaterialTheme.typography.titleMedium)
                        Text(offer.price,fontSize=17.sp,letterSpacing=0.25.sp,fontWeight=FontWeight.SemiBold)
                        if (settings && !current) TextButton(onClick = { pending=offer.id }) { Text("Upgrade to " + offer.name) }
                    }
                }
            }
            if (!settings) {
                Button(enabled=selected!=null,modifier=Modifier.padding(top=8.dp).height(44.dp),onClick={ authorizing=true; pending=selected }) {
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

@Composable
private fun AppleMark() {
    val dark = scheme.background.red < .5f
    Canvas(Modifier.size(30.dp).background(if(dark) Color.White else Color.Black,CircleShape)) {
        val path = Path().apply {
            moveTo(15f,11f); cubicTo(8f,7f,6f,16f,11f,21f)
            cubicTo(13f,24f,14f,20f,17f,22f)
            cubicTo(19f,23f,21f,20f,22f,18f)
            cubicTo(18f,16f,19f,13f,21f,12f)
            cubicTo(19f,9f,17f,10f,15f,11f)
            moveTo(15f,10f); cubicTo(15f,8f,16f,6f,19f,6f)
            cubicTo(19f,8f,17f,10f,15f,10f)
        }
        scale(size.width/30f,size.height/30f,androidx.compose.ui.geometry.Offset.Zero) {
            drawPath(path,if(dark) Color.Black else Color.White)
        }
    }
}
