package com.krewbot.android

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.io.ByteArrayOutputStream

/** A real Chromium document confined to the test APK. The server sees only its JPEG and edits. */
class Renderer(private val activity: Activity, port: Int) : AutoCloseable {
    private val socket = Socket("127.0.0.1", port)
    private lateinit var page: WebView
    init {
        val loaded = CountDownLatch(1)
        activity.runOnUiThread {
            page = WebView(activity)
            page.settings.javaScriptEnabled = true
            page.settings.blockNetworkLoads = true
            page.settings.allowFileAccess = false
            page.setLayerType(android.view.View.LAYER_TYPE_SOFTWARE, null)
            page.measure(1073741824 + 800,1073741824 + 500)
            page.layout(0,0,800,500)
            page.webViewClient = object: WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) { loaded.countDown() }
            }
            page.loadDataWithBaseURL(null, """<body style="margin:0;height:3000px"><p style="height:25vh;margin:0;font:32px sans-serif">Copyme</p>
              <input style="width:100%;height:50vh;font-size:30px" id="box">
              <script>
                let copied="", focused=false;
                function act(op,v,x,y) {
                  const input=document.getElementById("box"), word=document.querySelector("p");
                  switch(op){
                    case 'tap': focused=document.elementFromPoint(x*innerWidth/800,y*innerHeight/500)===input; break;
                    case 'typing': return String(focused);
                    case 'word':
                      const r=document.createRange();r.selectNodeContents(word);
                      const rect=r.getBoundingClientRect(), px=x*innerWidth/800, py=y*innerHeight/500;
                      if(px<rect.left||px>rect.right||py<rect.top||py>rect.bottom) return "false";
                      getSelection().removeAllRanges();getSelection().addRange(r);return "true";
                    case 'copy': copied=getSelection().toString();break;
                    case 'copied': const c=copied;copied="";return c;
                    case 'type': if(focused) input.value+=v;break;
                    case 'wheel': scrollBy(0,Number(v)); break;
                    case 'title': return input.value || 'Browser test';
                  }
                  return "";
                }
              </script></body>""","text/html","UTF-8",null)
        }
        check(loaded.await(10,TimeUnit.SECONDS))
        kotlin.concurrent.thread(isDaemon = true) {
            val writer = socket.getOutputStream().bufferedWriter()
            try {
                socket.getInputStream().bufferedReader().forEachLine { line ->
                    val msg = JSONObject(line)
                    val wait = CountDownLatch(1)
                    var result = ""
                    activity.runOnUiThread {
                        if (msg.getString("op") == "image") {
                            val bmp=Bitmap.createBitmap(800,500,Bitmap.Config.ARGB_8888)
                            page.draw(Canvas(bmp))
                            val bytes=ByteArrayOutputStream()
                            bmp.compress(Bitmap.CompressFormat.JPEG,75,bytes)
                            bmp.recycle()
                            result=Base64.encodeToString(bytes.toByteArray(),Base64.NO_WRAP)
                            wait.countDown()
                        } else {
                            val op=JSONObject.quote(msg.getString("op"))
                            val value=JSONObject.quote(msg.getString("value"))
                            page.evaluateJavascript("act($op,$value,"+msg.getDouble("x")+","+msg.getDouble("y")+")") {
                                result=org.json.JSONArray("[$it]").getString(0)
                                wait.countDown()
                            }
                        }
                    }
                    check(wait.await(4,TimeUnit.SECONDS))
                    writer.write(obj("id" to msg.getInt("id"),"value" to result).toString()+"\n")
                    writer.flush()
                }
            } catch (_: java.io.IOException) { /* Test ended. */ }
        }
    }
    override fun close() {
        socket.close()
        activity.runOnUiThread { page.destroy() }
    }
}
