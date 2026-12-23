package com.krewbot.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/** One join: the record to keep for the assistant. `patient`: keep knocking while it wakes. */
typealias JoinAssistant = suspend (AccountStatus.Assistant, proof: JSONObject, oh: String, tokenId: String?, patient: Boolean) -> JSONObject

/**
 * Brings the account's private servers to this phone, as AccountJoin.swift on the iPhone. An approved phone joins with
 * its key and its approvals. Only an assistant that asks for a new sign-in waits for a tap, which opens Google's sheet.
 * Use it on one thread (the main one).
 */
class AccountJoin(
    private val account: KrewBotAccount,
    private val scope: CoroutineScope,
    private val have: () -> Set<String>,
    private val keep: (JSONObject) -> Unit,
    private val join: JoinAssistant
) {
    enum class State { Joining, Approval, Waking, NeedsGoogle, Paused, Refused, Gone }
    class Row(val assistant: AccountStatus.Assistant, val state: State, private val words: String) {
        /** A tap tries it again. */
        val tappable get() = state == State.NeedsGoogle || state == State.Refused
        val text get() = when (state) {
            State.Joining -> "Connecting…"
            State.Approval -> "Waiting for approval on your other devices"
            State.Waking -> "Waking your assistant…"
            State.NeedsGoogle -> "Sign in with Google again to add ${assistant.name}"
            State.Paused -> "Your subscription ended, so ${assistant.name} is paused. Its data is kept."
            State.Refused, State.Gone -> words
        }
    }

    private val rows = mutableStateMapOf<String, Row>()
    /** Assistants whose last failure is worth trying again by itself. */
    private val again = mutableSetOf<String>()
    var busy by mutableStateOf(false)
        private set
    /** Goes up when an assistant came to this phone. */
    var joined by mutableStateOf(0)
        private set
    /** Why a tap didn't work. */
    var error by mutableStateOf("")
        private set
    private var generation = 0

    fun row(aid: String): Row? = rows[aid]

    private fun missing(): List<AccountStatus.Assistant> {
        val here = have()
        return account.status?.assistants.orEmpty().filter { it.aid !in here }
    }

    /** Joins what isn't here yet: each new one, and again those that were asleep or out of reach. */
    fun start() {
        if (busy || !account.approved) return
        val due = missing().filter { rows[it.aid] == null || it.aid in again }
        if (due.isEmpty()) return
        busy = true
        scope.launch { try { run(due, emptyMap()) } finally { busy = false } }
    }

    /** A row's tap: Google's sheet when that is what it waits for. */
    fun add(assistant: AccountStatus.Assistant) {
        if (busy) return
        val asks = rows[assistant.aid]?.state == State.NeedsGoogle
        busy = true
        error = ""
        scope.launch {
            try {
                val tokens = if (asks) mapOf(assistant.aid to account.joinToken(assistant.aid)) else emptyMap()
                run(listOf(assistant), tokens)
            } catch (e: AccountError) {
                if (e.code != "cancelled") error = e.message.orEmpty()
            } finally { busy = false }
        }
    }

    /** Signed out: nothing waits any more. */
    fun reset() {
        generation++
        rows.clear()
        again.clear()
        error = ""
    }

    private suspend fun run(assistants: List<AccountStatus.Assistant>, tokens: Map<String, String>) = coroutineScope {
        val started = generation
        val oh = account.accountHash ?: return@coroutineScope
        val before = assistants.associate { it.aid to (rows[it.aid] == null) }
        for (assistant in assistants) set(assistant, State.Joining)
        assistants.map { assistant -> async {
            val result = try {
                Result.success(join(assistant, joinProof(tokens[assistant.aid], account.chain), oh, account.tokenId, before.getValue(assistant.aid)))
            } catch (e: CancellationException) { throw e } catch (e: Exception) { Result.failure(e) }
            if (started != generation || account.accountHash != oh) return@async
            again.remove(assistant.aid)
            result.mapCatching { keep(it.put("joinedAccount", oh)) }.fold({
                rows.remove(assistant.aid)
                joined++
            }) { failed(assistant, it) }
        } }.awaitAll()
    }

    private fun set(assistant: AccountStatus.Assistant, state: State, words: String = "") { rows[assistant.aid] = Row(assistant, state, words) }

    private fun failed(assistant: AccountStatus.Assistant, failure: Throwable) {
        val e = failure as? RelayError ?: RelayError("closed")
        val state = when (e.code) {
            "approval_needed" -> State.Approval
            "not_fresh", "bad_token", "removed_key" -> State.NeedsGoogle
            "account_off", "wrong_account", "unknown_assistant", "unknown_device", "bad_pass" -> State.Gone
            "subscription_ended" -> State.Paused
            "not_starting", "monthly_limit", "no_turn" -> State.Refused
            else -> when {
                e.terminal -> State.Refused
                assistant.ended -> State.Paused
                else -> State.Waking
            }
        }
        set(assistant, state, e.message.orEmpty())
        // The assistant reads the account's log on its own time, so an approval can reach it a little later.
        if (state == State.Waking || state == State.Approval || e.code == "not_starting") again.add(assistant.aid)
    }
}

private const val WAKING_MS = 90_000L
private const val KNOCK_MS = 2_000L

/** Joins one assistant through the relay and asks who it is. */
internal suspend fun RelayClient.join(assistant: AccountStatus.Assistant, proof: JSONObject, oh: String, tokenId: String?, patient: Boolean,
                                      deviceName: String, now: () -> Long = System::currentTimeMillis): JSONObject {
    val route = assistant.route ?: throw RelayError("bad_relay")
    val until = now() + if (patient) WAKING_MS else 0
    while (true) try {
        val answer = CompletableDeferred<JSONObject>()
        val session = connect(route, { Admission.join(it, route.aid, oh, tokenId, now() / 1000) }, relayHello(deviceName, proof),
            message = { text -> JSONObject(text).let { if (it.optInt("id") == 1) answer.complete(it) } },
            ended = { answer.completeExceptionally(it) })
        try {
            session.send(request(1, "server.info", obj()).toString())
            val info = withTimeoutOrNull(30_000) { answer.await() }?.optJSONObject("result") ?: throw RelayError("timed_out")
            // The assistant's own key stands where a paired server's certificate does.
            return obj("v" to 1, "serverId" to info.getString("serverId"), "name" to info.optString("assistantName", "KrewBot"),
                "fingerprint" to route.aid, "deviceId" to session.deviceId, "relay" to route.json(session.pass))
        } finally { session.end() }
    } catch (e: RelayError) {
        if (e.code != "asleep" || now() + KNOCK_MS > until) throw e
        delay(KNOCK_MS)
    }
}
