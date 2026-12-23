package com.krewbot.android

import android.content.ClipData
import android.content.ClipboardManager
import android.text.format.DateUtils
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.delay

// The account's screens, as the iPhone's AccountSignIn.swift, AccountViews.swift and SignInCard.swift, with Google for Apple.

private const val GOOGLE = "Sign in with Google"

/** "Ada and Bo", "Ada, Bo and Cy". */
internal fun joinedNames(names: List<String>) =
    if (names.size < 2) names.firstOrNull().orEmpty() else names.dropLast(1).joinToString() + " and " + names.last()

/** "12 of 100 hours · resets Dec 1". */
internal fun hoursText(hosted: AccountStatus.Hosted, now: Long = System.currentTimeMillis()): String {
    fun number(hours: Double) = if (hours % 1.0 == 0.0) hours.toLong().toString() else "%.1f".format(hours)
    val reset = if (hosted.resetsAt > 0) Date(hosted.resetsAt * 1000) else Calendar.getInstance(TimeZone.getTimeZone("UTC")).run {
        timeInMillis = now
        set(Calendar.DAY_OF_MONTH, 1)
        add(Calendar.MONTH, 1)
        time
    }
    val day = SimpleDateFormat("MMM d", Locale.getDefault()).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(reset)
    return "${number(hosted.hours)} of ${number(hosted.budget)} ${if (hosted.budget == 1.0) "hour" else "hours"} · resets $day"
}

@Composable
private fun Failure(text: String) {
    if (text.isNotBlank()) Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        color = scheme.error, style = MaterialTheme.typography.bodySmall)
}

/** Google's button, in the colors its branding guidelines set for light and dark. */
@Composable
fun GoogleButton(account: KrewBotAccount) {
    val dark = scheme.background.luminance() < .5f
    val shape = RoundedCornerShape(25.dp)
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth().widthIn(max = 320.dp).heightIn(min = 50.dp).clip(shape)
            .background(if (dark) Color(0xFF131314) else Color.White).border(1.dp, if (dark) Color(0xFF8E918F) else Color(0xFF747775), shape)
            .clickable(!account.busy, role = Role.Button) { account.perform { signIn() } }.padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
            Image(painterResource(R.drawable.logo_google), null, Modifier.size(20.dp))
            Spacer(Modifier.width(12.dp))
            Text(if (account.busy) "Signing in" else GOOGLE, color = if (dark) Color(0xFFE3E3E3) else Color(0xFF1F1F1F),
                fontSize = 16.sp, fontWeight = FontWeight.Medium)
        }
        Failure(account.error)
    }
}

/** The soft card at the top of Settings while signed out. */
@Composable
fun SignInCard(account: KrewBotAccount) {
    val shape = RoundedCornerShape(10.dp)
    Row(Modifier.fillMaxWidth().clip(shape).background(scheme.onSurface.copy(alpha = .06f)).border(1.dp, scheme.onSurface.copy(alpha = .12f), shape)
        .clickable(!account.busy, role = Role.Button) { account.perform { signIn() } }.padding(horizontal = 8.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.size(30.dp).background(Color.White, RoundedCornerShape(15.dp)), contentAlignment = Alignment.Center) {
            Image(painterResource(R.drawable.logo_google), null, Modifier.size(18.dp))
        }
        Text(if (account.busy) "Signing in" else GOOGLE, fontWeight = FontWeight.SemiBold)
    }
    Failure(account.error)
}

/** "Already have an account? Sign in". */
@Composable
fun SignInPage(account: KrewBotAccount, pair: () -> Unit, back: () -> Unit) {
    androidx.activity.compose.BackHandler { back() }
    Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp), verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        MuseFace(sizeDp = 72, smiling = true)
        Text("Say hi to your assistant", style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
        GoogleButton(account)
        Text("Sign in with the Google account you use for KrewBot, and your private server appears here. For an assistant on a Mac, pair with the code it shows.",
            textAlign = TextAlign.Center, fontSize = 13.sp, lineHeight = 18.sp, color = scheme.onSurfaceVariant)
        Text("If you signed up on an iPhone or a Mac with Apple, that is a separate account.",
            textAlign = TextAlign.Center, fontSize = 13.sp, lineHeight = 18.sp, color = scheme.onSurfaceVariant)
        TextButton(onClick = pair) { Text("Pair with a code instead", fontSize = 17.sp) }
        TextButton(onClick = back) { Text("Back", color = scheme.onSurfaceVariant, fontSize = 17.sp) }
    }
}

/** Signed in with no assistant open: waiting for approval, or what the account has. `open`: opens one that is on this phone. */
@Composable
fun SignedInPage(account: KrewBotAccount, join: AccountJoin?, open: (aid: String) -> (() -> Unit)?, buy: (() -> Unit)? = null, pair: () -> Unit) {
    // Keeps watching the account for an approval or a new private server.
    LaunchedEffect(account) { while (true) { account.resume(maxAge = 14_000); delay(15_000) } }
    Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp), verticalArrangement = Arrangement.spacedBy(14.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        MuseFace(sizeDp = 72, thinking = account.waitingForApproval, smiling = !account.waitingForApproval)
        val status = account.status
        val refusal = account.refusal
        if (!account.approved && refusal != null) {
            Heading(refusal.message.orEmpty())
            OutlinedButton(enabled = !account.busy, onClick = { account.perform { askAgain() } }) { Text("Ask again") }
        } else if (!account.approved && (account.waitingForApproval || status != null)) {
            CircularProgressIndicator()
            Heading("Waiting for approval on your other devices")
            if (account.otherDevices.isNotEmpty()) Detail("On your ${joinedNames(account.otherDevices)}.")
            OutlinedButton(enabled = !account.busy, onClick = { account.perform { askAgain() } }) { Text("Check again") }
        } else if (status == null) {
            CircularProgressIndicator()
            Heading("Checking your account")
        } else if (status.assistants.isEmpty()) {
            Heading("No assistant yet")
            Detail("Your private server appears here once it's on your account. For an assistant on a Mac, pair with the code it shows.")
            if (buy != null) {
                Button(onClick = buy) { Text("Get a private server") }
                Detail("From ${Tier.Base.price}/month")
            }
        } else {
            Heading(joinedNames(status.assistants.map { it.name }))
            for (assistant in status.assistants) {
                val here = open(assistant.aid)
                if (here == null) JoinRow(join, assistant, buy) else Button(onClick = here) { Text("Open ${assistant.name}") }
            }
        }
        account.email?.let { Detail("Signed in as $it") }
        ApprovalCards(account)
        Button(onClick = pair) { Text("Pair with a code") }
        SignOut(account)
        if (status?.approvals.isNullOrEmpty()) Failure(account.error)
    }
}

/** Brings the account's private servers here while the app is in front, and again those that were asleep. */
@Composable
fun JoinAssistants(account: KrewBotAccount?, join: AccountJoin, joined: () -> Unit) {
    val owner = LocalLifecycleOwner.current
    LaunchedEffect(join, account?.approved, account?.status) {
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { while (true) { join.start(); delay(30_000) } }
    }
    LaunchedEffect(join.joined) { if (join.joined > 0) joined() }
}

/** How far this phone is with one of the account's assistants. */
@Composable
internal fun JoinRow(join: AccountJoin?, assistant: AccountStatus.Assistant, resubscribe: (() -> Unit)? = null) {
    val row = join?.row(assistant.aid)
    if (row == null || row.state == AccountJoin.State.Joining || row.state == AccountJoin.State.Waking) CircularProgressIndicator()
    Text(row?.text ?: "Connecting…", Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center)
    if (row?.tappable == true) {
        OutlinedButton(enabled = !join.busy, onClick = { join.add(assistant) }) {
            Text(if (row.state == AccountJoin.State.NeedsGoogle) GOOGLE else "Try again")
        }
        Failure(join.error)
    }
    if (row?.state == AccountJoin.State.Paused && resubscribe != null) Button(onClick = resubscribe) { Text("Resubscribe") }
}

@Composable
private fun Heading(text: String) = Text(text, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)

@Composable
private fun Detail(text: String) = Text(text, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center)

/** Sign out, asked first. */
@Composable
private fun SignOut(account: KrewBotAccount) {
    var asked by remember { mutableStateOf(false) }
    TextButton(enabled = !account.busy, onClick = { asked = true }) { Text("Sign out") }
    if (asked) Confirm("Sign out of KrewBot?", "Assistants paired with a code stay on this phone.", "Sign out", { asked = false }) {
        account.perform { signOut() }
    }
}

@Composable
private fun Confirm(title: String, detail: String, action: String, close: () -> Unit, confirmed: () -> Unit) {
    AlertDialog(onDismissRequest = close, title = { Text(title) }, text = { Text(detail) },
        confirmButton = { TextButton(onClick = { close(); confirmed() }) { Text(action, color = scheme.error) } },
        dismissButton = { TextButton(onClick = close) { Text("Cancel") } })
}

/** The card on an approved device: another one signed in and waits. Shown wherever the person is. */
@Composable
fun ApprovalCards(account: KrewBotAccount) {
    val status = account.status ?: return
    if (!account.approved) return
    for (waiting in status.approvals) key(waiting.id) {
        FormGroup {
            val names = joinedNames(status.assistants.map { it.name }).ifBlank { "your account" }
            Text("${waiting.name} signed in with your Google account and wants to join $names. Allow?")
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(enabled = !account.busy, onClick = { account.perform { answer(waiting, true) } }) { Text("Allow") }
                OutlinedButton(enabled = !account.busy, onClick = { account.perform { answer(waiting, false) } }) { Text("Deny") }
            }
            Failure(account.error)
        }
    }
}

/** The cards over the main screen, read again every two minutes while signed in. */
@Composable
fun ApprovalBanner(account: KrewBotAccount) {
    LaunchedEffect(account, account.signedIn) {
        while (account.signedIn) { account.resume(maxAge = 120_000); delay(120_000) }
    }
    ApprovalCards(account)
}

/** Settings → Account. */
@Composable
fun AccountSection(account: KrewBotAccount, join: AccountJoin?, checkout: Checkout? = null, buy: (() -> Unit)? = null) {
    if (account.signedIn) SignedInAccount(account, join, checkout, buy) else {
        if (account.deleted) FormGroup { Text(account.notice.orEmpty(), color = scheme.error) }
        GroupTitle("KrewBot account")
        FormGroup { GoogleButton(account) }
        HelpText(if (account.signedOutElsewhere) account.notice.orEmpty() else "Sign in with Google to get your private server (KrewBot Cloud) on this phone. An account made with Apple on an iPhone or a Mac is a separate one.")
    }
}

@Composable
private fun SignedInAccount(account: KrewBotAccount, join: AccountJoin?, checkout: Checkout?, buy: (() -> Unit)?) {
    val context = LocalContext.current
    val status = account.status
    LaunchedEffect(account) { account.perform { refresh() } }
    ApprovalCards(account)
    GroupTitle("KrewBot account")
    FormGroup {
        account.email?.let { SettingLine("Email", it) }
        account.code?.let { code ->
            Row(Modifier.fillMaxWidth().heightIn(min = 42.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Account code", Modifier.weight(1f))
                Text(code, fontFamily = FontFamily.Monospace)
                TextButton(onClick = {
                    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Account code", code))
                }) { Text("Copy") }
            }
        }
        if (status == null) Text(if (account.busy) "Checking your account" else "Couldn't read your account.", color = scheme.onSurfaceVariant)
        else {
            if (!account.approved) {
                Text(account.refusal?.message ?: "This phone is waiting for approval on your other devices.", color = scheme.onSurfaceVariant)
                TextButton(enabled = !account.busy, onClick = { account.perform { askAgain() } }) {
                    Text(if (account.refusal == null) "Check again" else "Ask again")
                }
            }
            if (status.suspended) Text("Your account is suspended: cloud features are off.", color = scheme.error)
            for (hosted in status.hosted) {
                val name = status.assistants.find { it.aid == hosted.aid }?.name ?: "Your assistant"
                SettingLine("$name, this month", hoursText(hosted))
            }
        }
    }
    // Another action on this page can fail too, so it is said here and not under one button.
    if (status?.approvals.isNullOrEmpty()) Box(Modifier.padding(horizontal = 20.dp)) { Failure(account.error) }
    if (status != null && account.approved) {
        if (status.devices.isNotEmpty()) {
            GroupTitle("Devices")
            FormGroup { for (device in status.devices) key(device.did) { DeviceRow(account, device) } }
        }
        if (status.assistants.isNotEmpty()) {
            GroupTitle("Assistants")
            FormGroup {
                for (assistant in status.assistants) Column {
                    Text(assistant.name)
                    Text(if (assistant.ended) "Hosted by KrewBot · subscription ended" else "Hosted by KrewBot",
                        color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                    if (join?.row(assistant.aid) != null) JoinRow(join, assistant)
                }
            }
            for (assistant in status.assistants) key(assistant.aid) { CloudPlan(account, status, assistant, checkout, buy) }
        }
        FormGroup {
            Row(Modifier.fillMaxWidth().toggleable(status.autoJoin, !account.busy, Role.Switch) { on -> account.perform { setAutoJoin(on) } },
                verticalAlignment = Alignment.CenterVertically) {
                Text("New devices on my Google account join automatically", Modifier.weight(1f).padding(end = 12.dp))
                Switch(status.autoJoin, null)
            }
        }
        HelpText(if (status.autoJoin) "A device that signs in with your Google account joins your assistants without asking. A device you removed still waits until you allow it."
            else "A device that signs in with your Google account waits until you allow it on one of your devices.")
    }
    FormGroup {
        SignOut(account)
        var asked by remember { mutableStateOf(false) }
        TextButton(enabled = !account.busy, onClick = { asked = true }) { Text("Delete account…", color = scheme.error) }
        if (asked) Confirm("Delete your KrewBot account?", deleteMessage(status), "Sign in with Google to delete", { asked = false }) {
            account.perform { delete() }
        }
    }
}

private fun deleteMessage(status: AccountStatus?): String {
    val words = "Your KrewBot account and your private server are deleted, with its guests. An assistant on your Mac keeps running, and this phone stays connected to it."
    return if (status?.assistants?.any { it.stripe } != true) words
        else "$words Deleting your account cancels your KrewBot Cloud subscription now. The unused days are refunded to your card."
}

@Composable
private fun DeviceRow(account: KrewBotAccount, device: AccountStatus.Device) {
    var asked by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().heightIn(min = 42.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(if (device.did == account.did) "${device.name} · This phone" else device.name)
            if (device.lastUsedAt > 0) Text("Last used " + DateUtils.getRelativeTimeSpanString(device.lastUsedAt * 1000,
                System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS), color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
        }
        if (device.did != account.did) TextButton(enabled = !account.busy, onClick = { asked = true },
            modifier = Modifier.semantics { contentDescription = "Remove ${device.name}" }) { Text("Remove", color = scheme.error) }
    }
    if (asked) Confirm("Remove ${device.name}?", "It leaves every assistant on your account and is signed out of KrewBot.", "Remove",
        { asked = false }) { account.perform { removeDevice(device.did) } }
}
