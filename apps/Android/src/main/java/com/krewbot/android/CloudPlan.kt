package com.krewbot.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.delay

private fun day(seconds: Long) = SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(seconds * 1000))

/** "140 GB", "4.2 GB". */
private fun gigabytes(bytes: Long): String {
    val size = bytes / 1_073_741_824.0
    return if (size >= 10) "${Math.round(size)} GB" else "%.1f GB".format(maxOf(.1, size))
}

/** What the plan screen says and offers for one private server, as PlanFacts in CloudTiers.swift. */
class PlanFacts(private val status: AccountStatus, val assistant: AccountStatus.Assistant) {
    sealed interface Action {
        data object Current : Action
        data object Upgrade : Action
        data object Downgrade : Action
        data object NotSold : Action
        data class Scheduled(val words: String) : Action
        data object None : Action
    }

    private val sub = assistant.subscription
    val tier = Tier.of(sub?.tier) ?: Tier.Base
    /** The server still runs its old size until its next sleep. */
    val waitsForSleep = assistant.size != null && assistant.size != tier && !assistant.ended

    fun action(plan: Tier): Action = when {
        plan == tier -> Action.Current
        sub == null || sub.ended || !sub.stripe -> Action.None
        sub.pendingTier == plan.id -> Action.Scheduled(if (sub.pendingAt > 0) "Starts ${day(sub.pendingAt)}" else "Starts at renewal")
        status.sellable?.contains(plan.id) == false -> Action.NotSold
        plan > tier -> Action.Upgrade
        else -> Action.Downgrade
    }

    /** "Renews Dec 4", "Ends Dec 4" once cancelled. */
    val summary = when {
        sub == null -> null
        sub.ended -> "Ended"
        sub.grace -> "Payment didn't go through"
        sub.endsAt == 0L -> "Active"
        else -> (if (sub.renews) "Renews " else "Ends ") + day(sub.endsAt)
    }
    val storage = assistant.storage?.let { (used, quota) -> "${gigabytes(used)} of ${gigabytes(quota)}" }
    val pending = Tier.of(sub?.pendingTier)?.takeIf { it != tier }?.let {
        "Changes to ${it.title} " + if (sub!!.pendingAt > 0) "on ${day(sub.pendingAt)}" else "at the end of this period"
    }

    /** More is stored than the smaller plan holds. */
    fun warning(plan: Tier): String? {
        val used = assistant.storage?.first ?: return null
        val holds = plan.storageGB * 1_073_741_824L
        if (used <= holds) return null
        val from = if (sub != null && sub.endsAt > 0) "from ${day(sub.endsAt)}" else "from the end of this period"
        return "You store ${gigabytes(used)}; ${plan.title} holds ${plan.storageGB} GB: $from the storage folder is read-only " +
            "until you delete ${gigabytes(used - holds)}. Your assistant can help."
    }

    val footer = when {
        sub == null -> "This assistant came with an invite and has no subscription, so its plan can't be changed."
        sub.ended -> "Your subscription has ended. Resubscribe to use this assistant again. Its data is kept."
        !sub.stripe -> "Change the plan where you subscribed."
        else -> "Upgrades start now, prorated; downgrades at the end of the period. Either reaches your assistant at its next sleep."
    }
}

/** Settings → Account: a private server's subscription and plans. Stripe's own page changes, pays and cancels. */
@Composable
fun CloudPlan(account: KrewBotAccount, status: AccountStatus, assistant: AccountStatus.Assistant, checkout: Checkout?, resubscribe: (() -> Unit)?) {
    val facts = PlanFacts(status, assistant)
    val sub = assistant.subscription
    var asked by remember { mutableStateOf<Tier?>(null) }
    // Apply now restarts the server, which the account's status shows a little later.
    var restarting by remember(facts.tier) { mutableStateOf(false) }
    if (restarting && facts.waitsForSleep) LaunchedEffect(facts.tier) {
        repeat(12) { delay(10_000); account.resume(maxAge = 5_000) }
        restarting = false
    }
    GroupTitle("Your plan")
    FormGroup {
        SettingLine("Plan", facts.tier.title)
        facts.summary?.let { SettingLine("KrewBot Cloud", it) }
        facts.storage?.let { SettingLine("Storage used", it) }
        facts.pending?.let { Text(it, color = scheme.onSurfaceVariant) }
        if (facts.waitsForSleep) {
            Text("Takes effect at the next sleep.")
            TextButton(enabled = !account.busy && !restarting, onClick = {
                account.perform { applyTier(assistant.aid); restarting = true }
            }) { Text(if (restarting) "Restarting…" else "Apply now") }
            Text("Restarts your assistant now, in about 10 seconds. Anything it's working on stops.",
                color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
        }
        if (sub?.ended == true && resubscribe != null) TextButton(onClick = resubscribe) { Text("Resubscribe") }
        if (sub?.stripe == true && checkout != null) {
            TextButton(enabled = !checkout.managing, onClick = checkout::manage) { Text(if (checkout.managing) "Opening…" else "Manage subscription") }
            if (checkout.portalError.isNotBlank()) Text(checkout.portalError, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = scheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }
    if (sub?.stripe == true) HelpText("Paid by card. Change the card, see your invoices or cancel in Manage subscription.")
    GroupTitle("Plans")
    FormGroup {
        for (plan in Tier.entries) Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val action = facts.action(plan)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(plan.title + if (action == PlanFacts.Action.Current) " · Current" else "", fontWeight = FontWeight.SemiBold)
                Text("${plan.cpus} CPUs · ${plan.memoryGB} GB memory", color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                Text("${plan.storageGB} GB storage · ${plan.hours} hours a month", color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
            }
            Column(horizontalAlignment = Alignment.End) {
                Text("${plan.price}/month", fontWeight = FontWeight.SemiBold)
                val changes = checkout != null
                when {
                    action is PlanFacts.Action.Scheduled -> Text(action.words, color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                    action == PlanFacts.Action.NotSold -> Text("Not available right now", color = scheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                    action == PlanFacts.Action.Upgrade && changes -> TextButton(enabled = !checkout.managing, onClick = checkout::manage) { Text("Upgrade to ${plan.title}") }
                    action == PlanFacts.Action.Downgrade && changes -> TextButton(enabled = !checkout.managing, onClick = {
                        if (facts.warning(plan) != null) asked = plan else checkout.manage()
                    }) { Text("Downgrade to ${plan.title}") }
                }
            }
        }
    }
    HelpText(facts.footer)
    asked?.let { plan ->
        AlertDialog(onDismissRequest = { asked = null }, title = { Text("Change to ${plan.title}?") }, text = { Text(facts.warning(plan).orEmpty()) },
            confirmButton = { TextButton(onClick = { asked = null; checkout?.manage() }) { Text("Continue") } },
            dismissButton = { TextButton(onClick = { asked = null }) { Text("Cancel") } })
    }
}

/** A purchase under way, and how it ended. `here`: opens the server once it is on this phone. */
@Composable
fun CheckoutPage(checkout: Checkout, account: KrewBotAccount, join: AccountJoin?, here: (aid: String) -> (() -> Unit)?) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp).semantics { liveRegion = LiveRegionMode.Polite },
        verticalArrangement = Arrangement.spacedBy(14.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        val phase = checkout.phase
        val happy = phase is Checkout.Phase.Ready || phase == Checkout.Phase.AlreadyHave
        MuseFace(sizeDp = 72, thinking = !happy && phase !is Checkout.Phase.Failed, smiling = happy)
        @Composable fun say(title: String, detail: String) {
            Text(title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            if (detail.isNotEmpty()) Text(detail, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center)
        }
        @Composable fun leave(words: String) = TextButton(onClick = checkout::leave) { Text(words) }
        /** The server, once it is on this phone. Until then how far it is. */
        @Composable fun server(aid: String?) {
            val open = aid?.let(here)
            val assistant = account.status?.assistants?.find { it.aid == aid }
            if (open != null) Button(onClick = { checkout.leave(); open() }) { Text("Open it") }
            else if (assistant != null) JoinRow(join, assistant)
            leave(if (open == null) "OK" else "Not now")
        }
        when (phase) {
            Checkout.Phase.Idle -> {}
            Checkout.Phase.Opening -> { say("Opening checkout", ""); CircularProgressIndicator(); leave("Not now") }
            Checkout.Phase.Paying -> { say("Finish in your browser", "Stripe takes the payment. Your server is made as soon as it's done."); CircularProgressIndicator(); leave("Not now") }
            Checkout.Phase.Approving -> {
                say("Waiting for approval on your other devices",
                    "Allow this phone on ${joinedNames(account.otherDevices).ifBlank { "another device signed in to KrewBot" }}. Checkout opens once it's allowed.")
                CircularProgressIndicator()
                leave("Not now")
            }
            Checkout.Phase.Creating -> { say("Creating your private server…", "This takes about a minute."); CircularProgressIndicator() }
            is Checkout.Phase.Ready -> {
                if (here(phase.aid) == null) say("Your private server is ready", "Your other devices signed in to KrewBot find it on their own.")
                else say("Your private server is ready", "It has its own memory and chats, and keeps working when this phone is off.")
                server(phase.aid)
            }
            is Checkout.Phase.Failed -> {
                say("Something went wrong", phase.words)
                Button(onClick = checkout::again) { Text("Try again") }
                leave("Not now")
            }
            Checkout.Phase.AlreadyHave -> {
                say("You have a private server", "At the moment you can only have one hosted server.")
                server(account.status?.assistants?.firstOrNull { !it.ended }?.aid)
            }
        }
    }
}
