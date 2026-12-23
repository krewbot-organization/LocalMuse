package com.krewbot.android

import android.app.Activity
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential

/** Google's own account sheet. `clientId` is KrewBot's web client ID, the audience the accounts service expects. */
fun googleSheet(activity: Activity, clientId: String): GoogleSignIn = { nonce ->
    val option = GetSignInWithGoogleOption.Builder(clientId).setNonce(nonce).build()
    val answer = try {
        CredentialManager.create(activity).getCredential(activity, GetCredentialRequest.Builder().addCredentialOption(option).build())
    } catch (e: GetCredentialCancellationException) {
        // Google also reports an app it doesn't know (a wrong package or signing certificate) as a cancellation, "[16] …".
        throw AccountError(if (e.message.orEmpty().startsWith("[16]")) "bad_token" else "cancelled")
    } catch (_: GetCredentialException) { throw AccountError("no_google") }
    val credential = answer.credential
    if (credential !is CustomCredential || credential.type !in setOf(GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL,
            GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_SIWG_CREDENTIAL)) throw AccountError("bad_token")
    GoogleIdTokenCredential.createFrom(credential.data).idToken
}
