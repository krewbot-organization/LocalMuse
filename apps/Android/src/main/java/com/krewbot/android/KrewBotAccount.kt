package com.krewbot.android

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** Shows Google's sheet and returns its identity token, which carries `nonce`. */
typealias GoogleSignIn = suspend (nonce: String) -> String

/** Where the sign-in is kept: one encrypted record, on this phone only. */
interface AccountStore {
    fun read(): JSONObject?
    fun write(data: JSONObject)
    fun delete()
}

/** What the accounts service says about the account (the cloud's PROTOCOL.md, "Status"). */
class AccountStatus(data: JSONObject) {
    class Device(data: JSONObject) {
        val did: String = data.getString("did")
        val name: String = data.getString("name")
        val approved = data.optLong("approvedAt") > 0
        val lastUsedAt = data.optLong("lastUsedAt")
    }
    class Approval(data: JSONObject) {
        val id: String = data.getString("id")
        val did: String = data.getString("did")
        val name: String = data.getString("name")
        val platform: String = data.getString("platform")
    }
    /** KrewBot Cloud's subscription paying for a private server. */
    class Subscription(data: JSONObject) {
        val stripe = data.optString("store") == "stripe"
        val tier = data.text("tier")
        val ended = data.optString("state") == "ended"
        /** The last payment failed, and the store tries again. */
        val grace = data.optString("state") == "grace"
        val renews = data.optBoolean("autoRenew")
        val endsAt = data.optLong("endsAt")
        /** The smaller plan it changes to when the period ends. */
        val pendingTier = data.text("pendingTier")
        val pendingAt = data.optLong("pendingAt")
    }
    class Assistant(data: JSONObject) {
        val aid: String = data.getString("aid")
        val name: String = data.text("name") ?: "Your assistant"
        /** Null for one that came with an invite. */
        val subscription = data.optJSONObject("subscription")?.let(::Subscription)
        val ended = subscription?.ended == true
        val stripe = subscription?.stripe == true && !ended
        /** The plan its server runs now. */
        val size = Tier.of(data.text("size"))
        /** Bytes used, and the plan's quota. */
        val storage = data.optJSONObject("storage")?.let { it.optLong("usedBytes") to it.optLong("quotaBytes") }
        val lastUsedAt = data.optLong("lastUsedAt")
        /** How to reach it, or null when the answer has no key for it. */
        val route = data.optJSONObject("publicJwk")?.let { key -> data.text("relayUrl")?.let { RelayRoute(it, aid, key) } }
    }
    class Hosted(data: JSONObject) {
        val aid: String = data.getString("aid")
        val hours = data.optDouble("uptimeHours", 0.0)
        val budget = data.optDouble("uptimeBudgetHours", 0.0)
        val resetsAt = data.optLong("uptimeResetsAt")
    }

    /** Empty while this phone waits for approval: the cloud hides the account's details until then. */
    val code: String = data.optString("code")
    val email = data.text("email")
    var autoJoin = data.optBoolean("autoJoin", true)
    val suspended = data.optString("status") == "suspended"
    val devices = data.rows("devices").map(::Device)
    val approvals = data.rows("approvals").map(::Approval)
    // Only a hosted assistant is on an account. An older cloud may still list others.
    val assistants = data.rows("assistants").filter { it.optString("place") == "hosted" }.map(::Assistant)
    val hosted = data.rows("hosted").map(::Hosted)
    /** The plans Stripe sells here, or null from a cloud that doesn't say. */
    val sellable = data.optJSONObject("sellable")?.optJSONArray("stripe")?.strings()
    /** It had a subscription before, so there is no second free week. */
    val subscribed = assistants.any { it.subscription != null }
}

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else optString(key).ifBlank { null }
private fun JSONArray.strings() = List(length()) { getString(it) }

/**
 * The signed-in account on this phone, as KrewBotAccount.swift on the iPhone. Its only way in is Sign in with Google.
 * Use it on one thread (the main one). Work outlives the screen that began it, because Google's sheet can stop
 * the activity.
 */
class KrewBotAccount(
    private val service: AccountPost,
    private val store: AccountStore,
    private val scope: CoroutineScope,
    private val loadKey: () -> DeviceKey,
    private val deviceName: String,
    var google: GoogleSignIn,
    private val now: () -> Long = System::currentTimeMillis
) {
    private data class Saved(
        val token: String,
        val oh: String,
        val code: String,
        val email: String?,
        /** The approvals from the account's first device down to this one: empty for the first, null when not approved. */
        val chain: List<String>?,
        val autoJoin: Boolean
    ) {
        fun json() = obj("token" to token, "oh" to oh, "code" to code, "email" to (email ?: JSONObject.NULL),
            "chain" to (chain?.let { JSONArray(it) } ?: JSONObject.NULL), "autoJoin" to autoJoin)

        companion object {
            fun read(data: JSONObject) = Saved(data.getString("token"), data.getString("oh"), data.getString("code"),
                data.text("email"), data.optJSONArray("chain")?.strings(), data.getBoolean("autoJoin"))
        }
    }

    private val accounts = AccountService(service, now)
    private var saved by mutableStateOf(runCatching { store.read()?.let(Saved::read) }.getOrNull())
    var status by mutableStateOf<AccountStatus?>(null)
        private set
    /** The account was deleted, on this phone or another. */
    var deleted by mutableStateOf(false)
        private set
    /** Signed out by another device's Remove, or the token ran out. */
    var signedOutElsewhere by mutableStateOf(false)
        private set
    /** Why this phone left the account, for the first screen. */
    val notice get() = when {
        deleted -> "Your KrewBot account was deleted."
        signedOutElsewhere -> "This device was signed out of KrewBot. Sign in again to get your assistants back."
        else -> null
    }
    /** An approved device hasn't answered this phone's request yet. */
    var waitingForApproval by mutableStateOf(false)
        private set
    /** Why the last request wasn't approved. Nothing asks again by itself after that, only the person does. */
    var refusal by mutableStateOf<AccountError?>(null)
        private set
    /** An action the person began is under way, and what the last one failed with. */
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf("")
        private set

    // An answer belongs to the sign-in that asked for it, even after signing back in to the same account.
    private var generation = 0
    private var asking: Job? = null
    private var lastRead = 0L
    private var key: DeviceKey? = null

    /** Told the account's hash when this phone leaves it. */
    var onLeft: (oh: String) -> Unit = {}
    private val joinTokens = mutableMapOf<String, Pair<String, Long>>()

    val signedIn get() = saved != null
    val accountHash get() = saved?.oh
    /** This phone's approvals. Empty for the account's first device, and for one that isn't approved. */
    val chain get() = saved?.chain.orEmpty()
    /** The account token's ID, which lets no one in by itself. */
    val tokenId get() = saved?.let { runCatching { unverifiedClaims(it.token).text("jti") }.getOrNull() }
    val approved get() = saved?.chain != null
    val email get() = status?.email ?: saved?.email
    val code get() = status?.code?.ifBlank { null } ?: saved?.code?.ifBlank { null }
    var did by mutableStateOf<String?>(null)
        private set
    val otherDevices get() = status?.devices.orEmpty().filter { it.did != did }.map { it.name }.distinct()

    /** Runs what a button asks for. One at a time, and closing Google's sheet says nothing. */
    fun perform(work: suspend KrewBotAccount.() -> Unit) {
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            try { work() } catch (e: CancellationException) { throw e } catch (e: Exception) {
                val failure = e as? AccountError ?: AccountError("failed")
                if (failure.code != "cancelled") error = failure.message.orEmpty()
            } finally { busy = false }
        }
    }

    private suspend fun key(): DeviceKey = key ?: withContext(Dispatchers.IO) { loadKey() }.also {
        key = it
        did = it.did
    }

    private suspend fun sign(kind: String, claims: JSONObject) = key().let { withContext(Dispatchers.IO) { it.sign(kind, claims) } }

    private fun seconds() = now() / 1000

    /** For work nobody asked for by hand: a failure is left for the next status read. */
    private suspend fun quietly(work: suspend () -> Unit) =
        try { work() } catch (e: CancellationException) { throw e } catch (_: Exception) { }

    private fun save(next: Saved) {
        store.write(next.json())
        saved = next
    }

    private fun signedInOrThrow() = saved ?: throw AccountError("signed_out")

    // Signing in

    suspend fun signIn() {
        val key = key()
        val started = generation
        val token = google(key.joinNonce)
        if (started != generation) throw AccountError("cancelled")
        val answer = accounts.secret("v1/account/google", obj("identityToken" to token, "deviceProof" to proof("sign-in", token),
            "device" to obj("jwk" to key.jwk, "name" to deviceName, "platform" to "android")))
        if (started != generation) throw AccountError("cancelled")
        val oh = googleAccountHash(unverifiedClaims(token).getString("sub"))
        val before = saved?.takeIf { it.oh == oh }
        if (saved != null && before == null) leave()
        val chain = when {
            answer.getString("root") == key.did -> emptyList()
            // An approved phone signing in again keeps the approvals it has.
            answer.getJSONObject("device").getBoolean("approved") -> before?.chain
            else -> null
        }
        save(Saved(answer.getString("token"), oh, answer.getString("code"), answer.text("email"), chain, answer.getBoolean("autoJoin")))
        generation++
        stopAsking()
        deleted = false
        signedOutElsewhere = false
        refusal = null
        // Signed in either way. The status is read again when the app comes back to the front.
        quietly { refresh() }
    }

    /** A new Google sign-in made for one assistant. It takes one for 10 minutes. */
    suspend fun joinToken(aid: String): String {
        joinTokens[aid]?.let { (token, made) -> if (now() - made < 540_000) return token }
        val started = generation
        val token = google(key().assistantNonce(aid))
        if (started != generation) throw AccountError("cancelled")
        if (googleAccountHash(unverifiedClaims(token).getString("sub")) != accountHash) throw AccountError("wrong_account")
        joinTokens[aid] = token to now()
        return token
    }

    /** The device key's proof over a token, so that someone who only saw the token can't use it. */
    private suspend fun proof(purpose: String, token: String) =
        sign("lm-devproof", obj("purpose" to purpose, "token" to sha256(token.toByteArray()).base64url(), "iat" to seconds()))

    // Status

    /** Reads the account's status. Signed out, removed or deleted elsewhere, this phone leaves the account. */
    suspend fun refresh() {
        val asked = saved ?: return
        val started = generation
        key()
        val answer = try { accounts.secret("v1/account/status", obj("token" to asked.token)) } catch (e: AccountError) {
            if (e.code !in setOf("signed_out", "deleted", "retired")) throw e
            if (started != generation) return
            leave()
            deleted = e.code == "deleted"
            signedOutElsewhere = !deleted
            return
        }
        val current = saved
        if (started != generation || current == null) return
        val read = try { AccountStatus(answer) } catch (_: org.json.JSONException) { throw AccountError("bad_answer") }
        status = read
        lastRead = now()
        var next = current.copy(autoJoin = read.autoJoin)
        // Near its end the token comes back renewed.
        answer.text("token")?.let { next = next.copy(token = it) }
        if (read.code.isNotEmpty()) next = next.copy(code = read.code, email = read.email)
        if (next != current) save(next)
        // The cloud approves the request at once when new devices join automatically.
        if (next.chain == null && refusal == null) ask()
    }

    /** The app came to the front. A waiting phone always reads, since its request may have died in the background. */
    fun resume(maxAge: Long = 3600_000) {
        if (!signedIn || (approved && now() - lastRead <= maxAge)) return
        lastRead = now()
        scope.launch { quietly { refresh() } }
    }

    // Approvals

    private fun ask() {
        if (asking?.isActive == true) return
        waitingForApproval = true
        val job = scope.launch {
            quietly {
                try { requestApproval() } catch (e: AccountError) {
                    // Only these are an answer. Anything else is asked again at the next status read.
                    if (e.code in setOf("denied", "expired", "answered", "bad_approval", "approved")) refusal = e
                }
            }
        }
        asking = job
        job.invokeOnCompletion { if (asking === job) waitingForApproval = false }
        // It can finish before `asking` is set.
        if (job.isCompleted) waitingForApproval = false
    }

    private fun stopAsking() {
        asking?.cancel()
        asking = null
        waitingForApproval = false
    }

    private suspend fun requestApproval() {
        val asked = saved ?: return
        val started = generation
        val device = obj("did" to key().did, "name" to deviceName, "platform" to "android")
        var answer = accounts.call("v1/account/approvals/ask", obj("token" to asked.token, "device" to device)).result
        if (!answer.has("approval")) {
            if (!answer.has("id")) throw AccountError("bad_answer")
            // The cloud keeps a request open for an hour.
            answer = accounts.call("v1/account/approvals/wait",
                obj("token" to asked.token, "id" to answer.getString("id")), seconds = 3700).result
        }
        if (answer.optBoolean("denied")) throw AccountError("denied")
        val links = answer.optJSONArray("chain")?.strings()
        val approval = answer.text("approval")
        if (links == null || approval == null) throw AccountError("bad_answer")
        val current = saved
        if (started != generation || current == null) return
        save(current.copy(chain = links + approval))
        // The status read while waiting had no details.
        quietly { refresh() }
    }

    /** The person asks again after a refusal, or checks again while waiting. */
    suspend fun askAgain() {
        stopAsking()
        refusal = null
        refresh()
    }

    /** Allows or denies a device that waits. Allowing signs its approval, with this phone's own chain. */
    suspend fun answer(waiting: AccountStatus.Approval, allow: Boolean) {
        val mine = signedInOrThrow()
        val body = obj("token" to mine.token, "id" to waiting.id)
        if (allow) {
            val chain = mine.chain ?: throw AccountError("not_approved")
            body.put("approval", sign("lm-approve", obj("oh" to mine.oh, "did" to waiting.did, "name" to waiting.name,
                "platform" to waiting.platform, "by" to key().did, "iat" to seconds(), "jti" to UUID.randomUUID().toString())))
            body.put("chain", JSONArray(chain))
        } else body.put("deny", true)
        try { accounts.call("v1/account/approvals/answer", body) } catch (e: AccountError) {
            // Answered on another device, or its hour is over: the card goes, and says why.
            if (e.code in setOf("answered", "expired")) quietly { refresh() }
            throw e
        }
        refresh()
    }

    // The account log

    /** An entry in the account's log, signed by this phone with its approvals. */
    private suspend fun entry(op: String, extra: JSONObject, mine: Saved = signedInOrThrow()): String {
        return sign("lm-acctlog", obj("oh" to mine.oh, "op" to op, "iat" to seconds(), "jti" to UUID.randomUUID().toString(),
            "chain" to JSONArray(mine.chain.orEmpty())).apply { for (name in extra.keys()) put(name, extra.get(name)) })
    }

    suspend fun removeDevice(did: String) {
        val filed = entry("remove", obj("did" to did))
        accounts.call("v1/account/devices/remove", obj("token" to signedInOrThrow().token, "entry" to filed))
        refresh()
    }

    suspend fun setAutoJoin(on: Boolean) {
        val filed = entry("setting", obj("value" to obj("autoJoin" to on)))
        accounts.call("v1/account/settings", obj("token" to signedInOrThrow().token, "entry" to filed))
        refresh()
    }

    // KrewBot Cloud through Stripe

    /** Stripe's page to pay for `tier`. Its link lets anyone in, so it comes encrypted to this phone. */
    suspend fun checkoutUrl(tier: Tier) =
        accounts.secret("v1/account/cloud/checkout", obj("token" to signedInOrThrow().token, "tier" to tier.id)).getString("url")

    /** The new server's key ID once it is there, or null while it isn't. */
    suspend fun checkoutDone(session: String) =
        accounts.call("v1/account/cloud/checkout/done", obj("token" to signedInOrThrow().token, "session" to session)).result.text("aid")

    /** Stripe's Customer Portal. */
    suspend fun portalUrl() = accounts.secret("v1/account/cloud/portal", obj("token" to signedInOrThrow().token)).getString("url")

    /** Restarts a private server at its new plan now, instead of at its next sleep. */
    suspend fun applyTier(aid: String) {
        accounts.call("v1/account/cloud/apply-tier", obj("token" to signedInOrThrow().token, "aid" to aid))
        refresh()
    }

    /** Asks the account's other devices for approval, and returns once one gave it. */
    suspend fun waitForApproval() {
        if (!waitingForApproval) askAgain()
        var waited = 0
        while (!approved) {
            signedInOrThrow()
            refusal?.let { throw it }
            delay(500)
            // A request can end unanswered. The next read asks again.
            if (++waited % 30 == 0) quietly { refresh() }
        }
    }

    // Leaving

    /** Ends this phone's session. Not reached, it stays signed in and says so. */
    suspend fun signOut() {
        val mine = saved ?: return
        val started = generation
        try { endSession(mine) } catch (e: AccountError) {
            if (e.code !in setOf("signed_out", "deleted", "retired")) throw e
        }
        if (started == generation) leave()
    }

    private suspend fun endSession(mine: Saved) {
        val filed = entry("remove", obj("did" to key().did), mine)
        accounts.call("v1/account/sign-out", obj("token" to mine.token, "entry" to filed))
    }

    /** Reset this device: signed out here even when the cloud can't be told. */
    fun signOutHere() {
        val mine = saved ?: return
        scope.launch { quietly { endSession(mine) } }
        leave()
    }

    /** Deletes the account, confirmed with a new Google sign-in. The hosted assistants say goodbye first, so it can take minutes. */
    suspend fun delete() {
        val mine = signedInOrThrow()
        val started = generation
        val token = google(key().joinNonce)
        if (started != generation) throw AccountError("cancelled")
        val oneTime = withContext(Dispatchers.Default) { OneTimeKey() }
        try {
            accounts.call("v1/account/delete", obj("token" to mine.token, "identityToken" to token,
                "deviceProof" to proof("delete", token), "key" to oneTime.jwk), seconds = 900)
        } catch (e: AccountError) { if (e.code != "deleted") throw e }
        if (started == generation) leave()
        deleted = true
    }

    private fun leave() {
        val left = saved?.oh
        generation++
        joinTokens.clear()
        stopAsking()
        store.delete()
        saved = null
        status = null
        refusal = null
        lastRead = 0
        left?.let(onLeft)
    }

    companion object {
        private var shared: KrewBotAccount? = null

        /** This app's account, or null in a build made without KrewBot's Google client ID. */
        fun shared(context: Context, google: GoogleSignIn): KrewBotAccount? {
            if (BuildConfig.GOOGLE_WEB_CLIENT_ID.isBlank()) return null
            val app = context.applicationContext
            return (shared ?: KrewBotAccount(HttpsAccountPost(BuildConfig.ACCOUNTS_URL), EncryptedFile(app, "account"), MainScope(),
                DeviceKey::load, android.os.Build.MODEL.take(64), google).also { shared = it }).also { it.google = google }
        }
    }
}
