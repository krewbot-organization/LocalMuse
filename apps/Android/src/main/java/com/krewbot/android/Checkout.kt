package com.krewbot.android

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.net.URI
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** KrewBot Cloud's plans, as CloudTiers.swift. The prices are Stripe's, which Checkout shows again. */
enum class Tier(val title: String, val price: String, val cpus: Int, val memoryGB: Int, val storageGB: Int, val hours: Int) {
    Base("Base", "$9.99", 2, 2, 10, 232),
    Plus("Plus", "$19.99", 4, 4, 100, 256),
    Pro("Pro", "$39.99", 8, 8, 250, 275);

    val id = name.lowercase()

    companion object { fun of(id: String?) = entries.find { it.id == id } }
}

/** How Stripe's page came back: the accounts service sends it on to `krewbot://stripe`. */
sealed interface StripeReturn {
    data class Paid(val session: String) : StripeReturn
    data object Cancelled : StripeReturn
    /** From the Customer Portal. */
    data object Back : StripeReturn

    companion object {
        private val SESSION = Regex("cs_(live|test)_[A-Za-z0-9]{1,200}")

        /** Null for any other link. Anything malformed counts as cancelled. */
        fun read(link: String?): StripeReturn? {
            val uri = runCatching { URI(link.orEmpty()) }.getOrNull() ?: return null
            if (uri.scheme != "krewbot" || uri.host != "stripe") return null
            val query = uri.rawQuery ?: return Back
            val session = query.split("&").firstOrNull { it.startsWith("session=") }?.removePrefix("session=")
            return if (session != null && SESSION.matches(session)) Paid(session) else Cancelled
        }
    }
}

/**
 * Buying a private server, as MacCheckout on the Mac: Google first, then Stripe's Checkout in the browser, then the
 * server, asked for until it's there. It outlives the screens, because the browser stops the activity. Use it on one
 * thread (the main one).
 */
class Checkout(
    private val account: KrewBotAccount,
    private val scope: CoroutineScope,
    /** The purchase begun on this phone, so that Try again, or Android ending the app meanwhile, never means paying twice. */
    private val store: AccountStore,
    private val open: (url: String) -> Unit,
    private val now: () -> Long = System::currentTimeMillis,
    private val wait: suspend (Long) -> Unit = { delay(it) }
) {
    sealed interface Phase {
        data object Idle : Phase
        data object Opening : Phase
        /** Stripe's page is in front. */
        data object Paying : Phase
        data object Approving : Phase
        data object Creating : Phase
        data class Ready(val aid: String) : Phase
        data class Failed(val words: String) : Phase
        data object AlreadyHave : Phase
    }

    var phase by mutableStateOf<Phase>(Phase.Idle)
        private set
    /** Closed while the server is being made: it carries on, and shows again once it's ready. */
    var hidden by mutableStateOf(false)
        private set
    /** The portal is being opened, and why it wasn't. */
    var managing by mutableStateOf(false)
        private set
    var portalError by mutableStateOf("")
        private set
    private var tier = Tier.Base
    private var job: Job? = null
    private var reading: Job? = null
    /** The app went behind Stripe's page. */
    private var left = false
    private var portal = false

    private class Begun(val oh: String, val at: Long, val session: String?)

    private fun begun(): Begun? = runCatching { store.read() }.getOrNull()?.let {
        Begun(it.getString("oh"), it.getLong("at"), it.optString("session").ifBlank { null })
    }?.takeIf { it.oh == account.accountHash && now() - it.at < KEPT_MS }

    private fun keep(session: String?) {
        val oh = account.accountHash ?: return
        store.write(obj("oh" to oh, "at" to now(), "session" to session.orEmpty()))
    }

    /** The account's private server that isn't paused. */
    private fun server() = account.status?.assistants?.firstOrNull { !it.ended }?.aid

    /** Checkout for `tier`. Paid already, only the server is asked for. */
    fun buy(tier: Tier) {
        if (job?.isActive == true) return
        this.tier = tier
        run {
            begun()?.session?.let { return@run create(it) }
            phase = Phase.Opening
            if (!account.signedIn) account.signIn()
            if (server() != null) { phase = Phase.AlreadyHave; return@run }
            if (!account.approved) approve()
            val url = try { account.checkoutUrl(tier) } catch (e: AccountError) {
                if (e.code != "not_approved") throw e
                approve()
                account.checkoutUrl(tier)
            }
            keep(null)
            left = false
            phase = Phase.Paying
            open(url)
        }
    }

    private suspend fun approve() {
        phase = Phase.Approving
        account.waitForApproval()
        phase = Phase.Opening
    }

    /** Try again after a failure. */
    fun again() = buy(tier)

    private fun run(work: suspend () -> Unit) {
        hidden = false
        job = scope.launch {
            try { work() } catch (e: CancellationException) { throw e } catch (e: Exception) {
                val failure = e as? AccountError ?: AccountError("failed")
                phase = when (failure.code) {
                    "cancelled" -> Phase.Idle
                    "one_per_account" -> {
                        quietly { account.refresh() }
                        Phase.AlreadyHave
                    }
                    else -> Phase.Failed(failure.message.orEmpty())
                }
            }
        }
    }

    /** Stripe's page sent the person back. A link for a purchase this phone didn't begin does nothing. */
    fun returned(link: String?): Boolean {
        when (val back = StripeReturn.read(link) ?: return false) {
            is StripeReturn.Paid -> if (begun() != null && phase != Phase.Creating) {
                job?.cancel()
                run { create(back.session) }
            }
            StripeReturn.Cancelled -> if (phase == Phase.Paying) phase = Phase.Idle
            StripeReturn.Back -> readAgain()
        }
        return true
    }

    fun wentBehind() { left = true }

    /** The app is in front again. Without a word from Stripe the page was closed, paid or not: the account says which. */
    fun cameBack() {
        if (!left) return
        left = false
        if (portal) readAgain()
        if (phase != Phase.Paying) return
        job = scope.launch {
            quietly { account.refresh() }
            // Its answer may have come meanwhile.
            if (phase == Phase.Paying) phase = server()?.let { done(it) } ?: Phase.Idle
        }
    }

    private suspend fun create(session: String) {
        keep(session)
        phase = Phase.Creating
        val started = now()
        while (now() - started < GIVE_UP_MS) {
            val nudging = now() - started < NUDGE_MS
            try {
                val aid = if (nudging) account.checkoutDone(session) else { account.refresh(); server() }
                if (aid != null) {
                    if (nudging) quietly { account.refresh() }
                    phase = done(aid)
                    return
                }
            } catch (e: AccountError) {
                if (e.code !in AGAIN && !e.code.startsWith("http_5")) {
                    // An answer: asking again with this payment wouldn't change it.
                    store.delete()
                    throw e
                }
            }
            wait(if (nudging) 2_000 else 5_000)
        }
        phase = Phase.Failed("Your payment went through, but your server isn't ready yet. Try again in a minute.")
    }

    private fun done(aid: String): Phase {
        store.delete()
        hidden = false
        return Phase.Ready(aid)
    }

    /** Not now, or done with it. A payment under way carries on. */
    fun leave() {
        when (phase) {
            Phase.Creating -> hidden = true
            else -> {
                job?.cancel()
                phase = Phase.Idle
            }
        }
    }

    /** Signed out: what was under way was the account's. */
    fun reset() {
        job?.cancel()
        reading?.cancel()
        store.delete()
        phase = Phase.Idle
        hidden = false
        portal = false
        portalError = ""
    }

    /** Stripe's Customer Portal: the plan, the card, invoices, cancelling. */
    fun manage() {
        if (managing) return
        managing = true
        portalError = ""
        scope.launch {
            try {
                val url = account.portalUrl()
                left = false
                portal = true
                open(url)
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                portal = false
                portalError = (e as? AccountError ?: AccountError("failed")).message.orEmpty()
            } finally { managing = false }
        }
    }

    /** The cloud hears of a change from Stripe a little later. */
    private fun readAgain() {
        portal = false
        reading?.cancel()
        reading = scope.launch {
            for (pause in listOf(0L, 2_000L, 4_000L, 8_000L, 16_000L)) {
                wait(pause)
                quietly { account.refresh() }
            }
        }
    }

    private suspend fun quietly(work: suspend () -> Unit) =
        try { work() } catch (e: CancellationException) { throw e } catch (_: Exception) { }

    private companion object {
        /** Stripe ends an open Checkout after a day. */
        const val KEPT_MS = 24 * 3600_000L
        const val NUDGE_MS = 20_000L
        const val GIVE_UP_MS = 120_000L
        /** Not answers, only bad moments. */
        val AGAIN = setOf("try_later", "unreachable", "rate_limited")
    }
}

/** KrewBot Cloud sold through Stripe, in builds made for it. */
class StripeStore(private val account: KrewBotAccount, override val checkout: Checkout, private val browse: (String) -> Unit) : Hosting {
    override val offers get() = Tier.entries.map {
        Offer(it.id, it.title, "${it.price}/month", "${it.storageGB} GB storage", it.cpus, it.memoryGB, it.hours,
            // One free week per account.
            freeWeek = account.status?.subscribed != true)
    }
    override val currentPlan: String? = null
    override fun unavailable(plan: String) =
        if (account.status?.sellable?.contains(plan) == false) "Not available right now" else null
    // Checkout signs in first, and shows its own progress.
    override suspend fun authenticate() = true
    override suspend fun restore(): String? = null
    override suspend fun purchase(plan: String): String? {
        checkout.buy(checkNotNull(Tier.of(plan)))
        return null
    }
    override fun legal(privacy: Boolean) = browse(if (privacy) "https://krewbot.com/privacy" else "https://krewbot.com/terms")

    companion object {
        private var shared: StripeStore? = null

        /** Null in a build that doesn't sell through Stripe, or without an account to buy for. */
        fun shared(context: Context, account: KrewBotAccount?): StripeStore? {
            if (BuildConfig.STORE != "stripe" || account == null) return null
            return shared ?: create(context, account, "checkout").also { shared = it }
        }

        fun create(context: Context, account: KrewBotAccount, record: String): StripeStore {
            val app = context.applicationContext
            val open = { url: String -> browse(app, url) }
            return StripeStore(account, Checkout(account, MainScope(), EncryptedFile(app, record), open), open)
        }
    }
}

/** A page in the person's own browser, over the app where the browser can. */
internal fun browse(app: Context, url: String) {
    val page = Uri.parse(url)
    if (page.scheme != "https" && !BuildConfig.DEBUG) throw AccountError("bad_answer")
    val tab = CustomTabsIntent.Builder().setShowTitle(true).build()
    // The application context starts it, since the purchase outlives the activity.
    tab.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try { tab.launchUrl(app, page) } catch (_: ActivityNotFoundException) { throw AccountError("no_browser") }
}
