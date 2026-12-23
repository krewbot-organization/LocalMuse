package com.krewbot.android

import android.content.Context
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.MainScope
import okhttp3.OkHttpClient

/** This app's way to private servers: the relay client, and the joins of the signed-in account. */
class PrivateServers(val client: RelayClient, val join: AccountJoin?) {
    companion object {
        private var shared: PrivateServers? = null

        fun shared(context: Context, account: KrewBotAccount?) = shared ?: create(context, account).also { shared = it }

        fun create(context: Context, account: KrewBotAccount?): PrivateServers {
            val app = context.applicationContext
            val scope = MainScope()
            val vault = Vault(app)
            val project = BuildConfig.PLAY_INTEGRITY_PROJECT.toLongOrNull()
            val google = if (project == null) null else PlayIntegrity(app, project)
            val attestation = Attestation(EncryptedFile(app, "attest"),
                { hash -> google?.token(hash) ?: throw RelayError("attest_unsupported") },
                { origin -> HttpsAccountPost(origin.toString().trimEnd('/')) },
                { origin -> BuildConfig.DEBUG || (origin.isHttps && origin.host in Attestation.RELAYS) })
            val sockets = OkHttpClient.Builder().followRedirects(false).connectTimeout(10, TimeUnit.SECONDS).build()
            // WebRTC is a large library, loaded only when a private server is opened.
            val client = RelayClient(sockets, { servers, events ->
                try { WebRtc.shared(app).create(servers, events) }
                catch (e: LinkageError) { throw IllegalStateException("WebRTC has no build for this processor", e) }
            }, DeviceKey::load, attestation, scope)
            val name = android.os.Build.MODEL.take(64)
            return PrivateServers(client, account?.let {
                AccountJoin(it, scope, { vault.privateServers().keys }, { saved -> vault.save(saved, activate = false) }) { assistant, proof, oh, tokenId, patient ->
                    client.join(assistant, proof, oh, tokenId, patient, name)
                }
            })
        }
    }
}
