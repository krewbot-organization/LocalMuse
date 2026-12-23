package com.krewbot.android

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject

/** The accounts service's refusal (its `error`), or `unreachable` and `cancelled`, which are this app's own. */
class AccountError(val code: String) : Exception(accountMessage(code))

// AccountError.errorDescription in KrewBotAccount.swift, with Google's name for Apple's.
private fun accountMessage(code: String) = when (code) {
    "unreachable" -> "Couldn't reach KrewBot. Check your connection and try again."
    "cancelled" -> "Sign in with Google was cancelled."
    "no_google" -> "Sign in with Google isn't available on this phone. Check that Google Play services is on and up to date."
    "bad_token", "not_fresh", "bad_proof" -> "Sign in with Google didn't go through. Try again."
    "not_enabled" -> "Sign in with Google isn't available yet. Try again later."
    "wrong_account" -> "That's a different Google account. Choose the one you use for KrewBot."
    "not_approved" -> "This device isn't approved on your account yet."
    "denied" -> "Your other device didn't allow this one. You can ask again in an hour."
    "expired" -> "That approval request ran out after an hour. Ask again."
    "answered" -> "One of your devices already answered that request."
    "bad_approval" -> "That approval didn't go through. Try again."
    "approved" -> "This device lost its approval. On one of your other devices, remove it under Settings → Account → Devices, then sign in here again."
    "not_on_account" -> "That isn't on your KrewBot account any more."
    "rate_limited" -> "Too many tries for now. Wait a few minutes and try again."
    "signed_out", "retired" -> "You're signed out of KrewBot."
    "deleted" -> "That KrewBot account was deleted."
    "suspended" -> "Your KrewBot account is suspended."
    "move_running" -> "A move to the cloud is running. Wait for it to finish."
    "subscription_active" -> "Your KrewBot Cloud subscription still renews. Cancel it first, then delete your account."
    "one_per_account" -> "At the moment you can only have one hosted server."
    "no_subscription" -> "There's no KrewBot Cloud subscription paid by card on this account."
    "other_account" -> "That payment belongs to a different KrewBot account. Sign in to the one you used when you subscribed."
    "unknown_tier" -> "That plan isn't available yet."
    "not_owner" -> "Only the account that pays for this assistant can change its plan."
    "no_change" -> "Your assistant already runs on this plan."
    "no_browser" -> "Paying needs a web browser. Install or turn one on, then try again."
    "try_later" -> "KrewBot didn't answer in time. Try again in a minute."
    else -> "Couldn't do that right now. Try again later."
}

/** One POST to the accounts service: its HTTP status and JSON body. Throws IOException when it isn't reached. */
fun interface AccountPost {
    suspend fun send(path: String, body: JSONObject): Pair<Int, JSONObject>
}

class HttpsAccountPost(private val base: String) : AccountPost {
    // An answer can take 20 seconds (a request waits for it there).
    private val http = OkHttpClient.Builder().followRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(40, TimeUnit.SECONDS).build()

    override suspend fun send(path: String, body: JSONObject): Pair<Int, JSONObject> = suspendCancellableCoroutine { waiting ->
        val request = Request.Builder().url("$base/$path")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
        val call = http.newCall(request)
        waiting.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
            override fun onResponse(call: Call, response: Response) {
                val answer = runCatching {
                    response.use { reply ->
                        val source = checkNotNull(reply.body).source()
                        if (source.request(MAX_ANSWER + 1)) throw IOException("The answer is too long")
                        reply.code to (runCatching { JSONObject(source.readUtf8()) }.getOrNull() ?: obj())
                    }
                }
                answer.fold({ waiting.resume(it) }, { waiting.resumeWithException(it) })
            }
        })
    }

    private companion object { const val MAX_ANSWER = 1024L * 1024 }
}

/** The accounts service's routes, each waiting out a 202 by asking for the result. */
internal class AccountService(private val post: AccountPost, private val now: () -> Long = System::currentTimeMillis) {
    class Answer(val request: String, val body: JSONObject) {
        /** The result as an object: empty for a secret one, which is a string. */
        val result: JSONObject get() = body.optJSONObject("result") ?: obj()
    }

    /** `seconds`: how long to keep asking for a pending request (a deletion and an approval take longer). */
    suspend fun call(path: String, body: JSONObject, seconds: Long = 120): Answer {
        val until = now() + seconds * 1000
        var (status, answer) = send(path, body)
        while (status == 202 && now() < until) {
            val next = send("v1/account/result", obj("request" to answer.getString("request"), "secret" to answer.getString("secret")))
            status = next.first
            answer = next.second
        }
        if (status == 202) throw AccountError("try_later")
        if (status != 200 || !answer.has("result")) throw AccountError(answer.optString("error").ifBlank { "http_$status" })
        return Answer(answer.getString("request"), answer)
    }

    /** A secret result, opened with a key made for this one call. */
    suspend fun secret(path: String, body: JSONObject): JSONObject {
        val key = withContext(Dispatchers.Default) { OneTimeKey() }
        val answer = call(path, body.put("key", key.jwk))
        return withContext(Dispatchers.Default) {
            runCatching { JSONObject(String(key.open(answer.body.getString("result"), answer.request), Charsets.UTF_8)) }
                .getOrElse { throw AccountError("bad_answer") }
        }
    }

    private suspend fun send(path: String, body: JSONObject) =
        try { post.send(path, body) } catch (_: IOException) { throw AccountError("unreachable") }
}
