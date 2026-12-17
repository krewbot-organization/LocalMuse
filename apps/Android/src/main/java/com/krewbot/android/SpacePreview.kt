package com.krewbot.android

import android.util.Base64
import android.webkit.*
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.viewinterop.AndroidView

// An opaque data origin, no storage, native object or navigation. The only bridge operation
// accepts bounded JSON for this particular Space. Prefix policy and bridge before page scripts.
@Composable
fun SpacePreview(html: String, state: String, save: (String, (Boolean) -> Unit) -> Unit) {
    val dark = scheme.background.luminance()<.5f
    AndroidView(modifier = Modifier.fillMaxSize().clipToBounds(), factory = { context ->
        val theme=if(dark) android.R.style.Theme_Material_NoActionBar else android.R.style.Theme_Material_Light_NoActionBar
        WebView(android.view.ContextThemeWrapper(context,theme)).apply {
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.blockNetworkLoads = true
            settings.domStorageEnabled = false
            settings.javaScriptEnabled = true
            settings.setSupportMultipleWindows(true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    if (request.url.scheme == "data") null else WebResourceResponse("text/plain", "utf-8", null)
            }
            webChromeClient = object : WebChromeClient() {
                override fun onJsPrompt(view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean {
                    if (message == "save" && defaultValue != null && defaultValue.toByteArray().size <= 262144 &&
                        runCatching { org.json.JSONTokener(defaultValue).nextValue() }.isSuccess) {
                        save(defaultValue) { ok ->
                            if (ok) result.confirm("saved") else result.cancel()
                        }
                    } else result.cancel()
                    return true
                }
                override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
                    result.cancel()
                    return true
                }
            }
            val initial = Base64.encodeToString(state.toByteArray(), Base64.NO_WRAP)
            val prefix = """
                <!doctype html><meta charset="utf-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'none'">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <script>
                (() => {
                  for (const key of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceCandidate','RTCSessionDescription','RTCRtpSender','RTCRtpReceiver','RTCRtpTransceiver']) {
                    Object.defineProperty(window,key,{value:undefined,writable:false,configurable:false});
                  }
                  let current = new TextDecoder().decode(Uint8Array.from(atob('$initial'), c=>c.charCodeAt(0)));
                  Object.defineProperty(window,'krewbot',{value:Object.freeze({
                    load: async () => JSON.parse(current),
                    save: async value => {
                      const next = JSON.stringify(value ?? null);
                      if (prompt('save',next) !== 'saved') throw Error('Could not save');
                      current = next;
                    }
                  })});
                })();
                </script>
            """.trimIndent()
            loadData(Base64.encodeToString((prefix + html).toByteArray(), Base64.NO_WRAP), "text/html", "base64")
        }
    }, onRelease = { it.destroy() })
}
