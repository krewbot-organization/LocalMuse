package com.krewbot.android

import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.core.net.toUri
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
private fun frameImage(frame: JSONObject?) = remember(frame) {
    frame?.let {
        val bytes = Base64.decode(it.getString("data"), Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    }
}

@Composable
fun BrowserPreview(row: JSONObject, frame: JSONObject?, open: () -> Unit) {
    val mine = row.optBoolean("takenOver")
    val domain = row.optString("url").toUri().host.orEmpty().removePrefix("www.")
    val title = row.optString("title")
    val summary = listOf(if (mine) "Yours now" else "", title, domain).filter { it.isNotBlank() }
        .distinct().joinToString(" · ").ifEmpty { "Open" }
    Column(Modifier.fillMaxWidth().raised().clickable(onClick = open)
        .semantics { contentDescription = "Open browser, $summary" }.testTag("browser.open").padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Glyph(if (mine) "Approval" else "Browser", scheme.primary)
            Column {
                Text("Browser", style = MaterialTheme.typography.titleMedium)
                Text(summary, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        frameImage(frame)?.let { image ->
            Image(image, "Browser preview", Modifier.fillMaxWidth().aspectRatio(image.width.toFloat()/image.height)
                .clip(RoundedCornerShape(12.dp)))
        }
    }
}

@Composable
fun LiveBrowser(row: JSONObject, frame: JSONObject?, connection: Connection, busy: Boolean,
                done: () -> Unit, close: () -> Unit, toggle: () -> Unit) {
    val id = row.getString("id")
    val controlled = row.optBoolean("takenOver")
    val clipboard = LocalContext.current.getSystemService(ClipboardManager::class.java)
    val manager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = remember { FocusRequester() }
    var editing by remember(id, controlled) { mutableStateOf(false) }
    var selection by remember(id, controlled) { mutableStateOf(false) }
    var issue by remember(id, controlled) { mutableStateOf("") }
    val active = remember(id, controlled) { mutableStateOf(true) }
    DisposableEffect(active) { onDispose { active.value = false } }
    var cursor by remember(id, controlled) { mutableStateOf<Offset?>(null) }
    var menu by remember(id, controlled) { mutableStateOf(false) }
    fun input(kind: String, data: JSONObject = obj()) {
        if (!controlled || !active.value) return
        issue = ""
        connection.call("browser.input", data.put("id",id).put("kind",kind), failure = { issue = it }) { result ->
            if (!active.value) return@call
            if (kind == "word" || kind == "click") {
                selection = result.optBoolean("selected")
            }
            if (result.has("typing")) {
                editing = result.getBoolean("typing")
                if (editing) { focus.requestFocus(); keyboard?.show() } else manager.clearFocus()
            }
            if (kind == "copy" && result.has("copied")) {
                val clip = ClipData.newPlainText("Browser", result.getString("copied"))
                clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE",true) }
                clipboard.setPrimaryClip(clip)
                selection = false
            }
        }
    }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = done) { Text("Done") }
            Text(row.optString("title").ifBlank { row.optString("url").toUri().host ?: "Browser" },
                Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            IconAction("Close","Close browser",action=close)
        }
        val bitmap = frameImage(frame)
        Box(Modifier.weight(1f).fillMaxWidth(),contentAlignment = Alignment.Center) {
            if (frame == null || bitmap == null) CircularProgressIndicator()
            else Box(Modifier.aspectRatio(bitmap.width.toFloat()/bitmap.height)) {
                Image(bitmap,"Live browser",Modifier.matchParentSize()
                .pointerInput(id,controlled,frame.getInt("height")) {
                    if (controlled) detectVerticalDragGestures { change, dy ->
                        change.consume()
                        menu = false
                        input("scroll",obj("deltaY" to -dy * frame.getInt("height") / size.height))
                    }
                }
                .pointerInput(id,controlled,frame.getInt("width"),frame.getInt("height")) {
                    fun send(kind:String,p:androidx.compose.ui.geometry.Offset) = input(kind,obj(
                        "x" to p.x*frame.getInt("width")/size.width, "y" to p.y*frame.getInt("height")/size.height))
                    if (controlled) detectTapGestures(onLongPress={
                        cursor=it
                        menu=true
                        send("word",it)
                    },onTap={
                        menu=editing && (cursor?.minus(it)?.getDistance() ?: Float.MAX_VALUE) < 32.dp.toPx()
                        cursor=it
                        send("click",it)
                    })
                })
                if (menu && (editing || selection)) {
                    val point = cursor ?: Offset.Zero
                    Surface(Modifier.align(Alignment.TopCenter).offset {
                        IntOffset(0, (point.y.toInt() - 60.dp.roundToPx()).coerceAtLeast(0))
                    },shape=RoundedCornerShape(16.dp),shadowElevation=6.dp,color=scheme.surfaceContainerHigh) {
                        Row {
                            if (selection) TextButton(onClick={menu=false;input("copy")}) { Text("Copy") }
                            if (editing) TextButton(onClick={
                                menu=false
                                val value=clipboard.primaryClip?.getItemAt(0)?.text?.toString().orEmpty()
                                if(value.length in 1..5000) input("paste",obj("text" to value))
                                else issue="Paste up to 5,000 characters of text."
                            }) { Text("Paste") }
                        }
                    }
                }
            }
        }
        if (controlled) {
            // Keep a single sentinel for Backspace. No page text or passwords are stored on the phone.
            val sentinel = TextFieldValue(" ",TextRange(1))
            BasicTextField(sentinel, { next ->
                when {
                    next.text.isEmpty() -> input("key",obj("key" to "Backspace"))
                    next.text.length > 5001 -> issue = "Paste up to 5,000 characters of text."
                    else -> next.text.removePrefix(" ").takeIf { it.isNotEmpty() }?.let { input("text",obj("text" to it)) }
                }
            }, Modifier.size(1.dp).focusRequester(focus).semantics { contentDescription="Browser input" },
                singleLine=true,visualTransformation=PasswordVisualTransformation(),
                keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Password,imeAction=ImeAction.Go),
                keyboardActions=KeyboardActions(onGo={input("key",obj("key" to "Enter"))}))
        }
        HorizontalDivider()
        Button(onClick=toggle,enabled=!busy,modifier=Modifier.fillMaxWidth().height(48.dp),
            colors=if(controlled) ButtonDefaults.buttonColors() else ButtonDefaults.buttonColors(
                containerColor=scheme.primaryContainer,contentColor=scheme.primary)) {
            Text(if(controlled) "Hand back to KrewBot" else "Take over")
        }
        Text(issue.ifBlank { if(controlled) "You're in control. The assistant waits until you hand it back or send it a message."
            else "The assistant is using this browser. Take over to click and type." },
            modifier=Modifier.fillMaxWidth(),textAlign=TextAlign.Center,color=if(issue.isBlank()) scheme.onSurfaceVariant else scheme.error,style=MaterialTheme.typography.bodySmall,minLines=2)
    }
}
