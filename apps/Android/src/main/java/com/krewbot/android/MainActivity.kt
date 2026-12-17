package com.krewbot.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import java.util.TimeZone

class MainActivity : ComponentActivity() {
    private val vault by lazy { Vault(this) }
    private var connection: Connection? = null
    private var status by mutableStateOf("Connecting")
    private var warning by mutableStateOf("")
    private var page by mutableStateOf(Page.Chats)
    private var rows by mutableStateOf(listOf<JSONObject>())
    private var chat = ""
    private var space by mutableStateOf<JSONObject?>(null)
    private var revision = 0
    private var busy by mutableStateOf(false)
    private var lockVersion = -1
    private var link by mutableStateOf("")
    private val scan = registerForActivityResult(ScanContract()) { result ->
        result.contents?.let { link = it }
    }
    private var draftId = java.util.UUID.randomUUID().toString()
    private var draft by mutableStateOf("")
    private var loading by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = Color(0xff943f30),
                secondaryContainer = Color(0xffffded5), background = Color(0xfffff9f5))) {
                Surface(color = MaterialTheme.colorScheme.background) { Screen() }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        try {
            resumePairing()
        } catch (_: Exception) { status = "Couldn't read saved pairing" }
    }

    private fun resumePairing() {
        val data = runCatching { vault.read() }.getOrElse {
            status = "Couldn't read saved pairing"
            return
        }
        if (data == null) status = "Pair" else connect(data)
    }

    override fun onStop() {
        disconnect()
        super.onStop()
    }

    private fun disconnect() {
        connection?.close()
        connection = null
        space = null
        rows = emptyList()
        busy = false
        warning = ""
        status = "Connecting"
        revision++
    }

    private fun connect(data: JSONObject) {
        disconnect()
        connection = Connection(data, paired = {
            vault.save(it)
            connect(it)
        }, ready = {
            val lock = it.getJSONObject("passcode")
            lockVersion = lock.getInt("version")
            if (lock.getBoolean("set")) status = "Locked" else show(page)
        }, event = { event ->
            val type = event.getString("type")
            if (type == "server.updated" && event.getJSONObject("info").getJSONObject("passcode").getInt("version") != lockVersion) {
                disconnect()
                status = "Passcode changed"
            } else if (status == "Ready") {
                if (type == "alert") alert()
                if (type == "space.deleted" && space?.getJSONObject("space")?.getString("name") == event.optString("name")) {
                    space = null
                } else if (type == "space.upserted") refreshPreview()
                if (type.substringBefore('.') in listOf("message", "chat", "approval", "tracking", "feed", "space")) refresh()
            }
        }, error = {
            busy = false
            loading = false
            if (connection?.closed == true || status == "Connecting") {
                disconnect()
                status = it
            } else warning = it
        })
        connection?.open()
    }

    private fun alert() {
        val manager = getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(NotificationChannel("activity", "Activity", NotificationManager.IMPORTANCE_DEFAULT))
        manager.notify(1, Notification.Builder(this, "activity")
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("New activity in KrewBot").build())
    }

    private fun show(target: Page) {
        if (page == Page.Feed && target != page && rows.isNotEmpty()) connection?.call("feed.markSeen")
        page = target
        status = "Ready"
        warning = ""
        rows = emptyList()
        refresh()
    }

    private fun refreshPreview() {
        val current = space ?: return
        val name = current.getJSONObject("space").getString("name")
        connection?.call("spaces.get", obj("name" to name)) {
            if (space === current) space = it
        }
    }

    private fun refresh() {
        val ticket = ++revision
        val params = when (page) {
            Page.Thread -> obj("chatId" to chat)
            Page.Requests -> obj("status" to "pending")
            else -> obj()
        }
        loading = true
        connection?.call(page.method, params) {
            if (revision == ticket) {
                rows = it.rows(page.key)
                loading = false
            }
        }
    }

    private fun act(method: String, params: JSONObject, done: () -> Unit = {}) {
        if (busy) return
        warning = ""
        busy = true
        connection?.call(method, params) {
            busy = false
            done()
            refresh()
        }
    }

    @Composable
    private fun Screen() {
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("KrewBot", style = MaterialTheme.typography.headlineMedium)
                if (status != "Pair") TextButton(onClick = {
                    disconnect()
                    vault.forget()
                    page = Page.Chats
                    draft = ""
                    status = "Pair"
                }) { Text("Forget device") }
            }
            if (warning.isNotEmpty()) Text(warning, color = MaterialTheme.colorScheme.error)
            when (status) {
                "Pair" -> PairForm()
                "Locked" -> {
                    var code by remember { mutableStateOf("") }
                    OutlinedTextField(code, { code = it.filter(Char::isDigit).take(4) },
                        label = { Text("Passcode") }, visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword))
                    Button(enabled = code.length == 4 && !busy, onClick = {
                        busy = true
                        connection?.call("passcode.verify", obj("code" to code)) {
                            if (it.getBoolean("ok")) show(page) else warning = "Check your passcode"
                            busy = false
                        }
                        code = ""
                    }) { Text("Unlock") }
                }
                "Ready" -> {
                    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
                    Row {
                        TextButton(onClick = { refreshPreview(); refresh() }) { Text("Refresh") }
                        if (android.os.Build.VERSION.SDK_INT >= 33)
                            TextButton(onClick = { permission.launch(android.Manifest.permission.POST_NOTIFICATIONS) }) {
                                Text("Enable alerts")
                            }
                    }
                    val preview = space
                    if (preview != null) {
                        BackHandler { space = null }
                        TextButton(onClick = { space = null }) { Text("‹ All spaces") }
                        Text("Read-only preview · Interactive controls are available on Mac")
                        key(preview) { SpacePreview(preview.getString("html")) }
                        return@Column
                    }
                    if (page == Page.Thread) {
                        BackHandler { show(Page.Chats) }
                        TextButton(onClick = { show(Page.Chats) }) { Text("‹ All chats") }
                    } else {
                        PrimaryScrollableTabRow(selectedTabIndex = page.ordinal, edgePadding = 0.dp) {
                            Page.entries.dropLast(1).forEach { p ->
                                Tab(page == p, { show(p) }, text = { Text(p.label) })
                            }
                        }
                    }
                    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (page == Page.Thread) {
                        val through = rows.takeWhile { it.optString("status") != "streaming" }.lastOrNull()?.getString("id")
                        LaunchedEffect(chat, through) {
                            if (through != null) connection?.call("chats.markRead", obj("chatId" to chat, "through" to through))
                        }
                    }
                    key(page, chat) {
                        LazyColumn(Modifier.weight(1f), reverseLayout = page == Page.Thread,
                            verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (rows.isEmpty() && !loading) item { Text("Nothing here yet") }
                            items(if (page == Page.Thread) rows.asReversed() else rows) { RowCard(it) }
                        }
                    }
                    if (page == Page.Thread) {
                        Row {
                            OutlinedTextField(draft, { draft = it; draftId = java.util.UUID.randomUUID().toString() }, Modifier.weight(1f), enabled = !busy,
                                label = { Text("Message") }, maxLines = 4)
                            Button(enabled = draft.isNotBlank() && !busy, onClick = {
                                act("messages.send", obj("chatId" to chat, "text" to draft, "clientMsgId" to draftId,
                                    "timeZone" to TimeZone.getDefault().id)) { draft = "" }
                            }) { Text("Send") }
                        }
                    }
                }
                else -> {
                    Text(status)
                    if (status != "Connecting") Button(onClick = {
                        resumePairing()
                    }) { Text("Try again") }
                }
            }
        }
    }

    @Composable
    private fun PairForm() {
        Text("Connect your phone", style = MaterialTheme.typography.headlineSmall)
        Text("On your Mac, open Devices → Add device. Use the same Wi-Fi or connect through Tailscale.")
        Button(onClick = { scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false)) }) {
            Text("Scan QR code")
        }
        OutlinedTextField(link, { link = it }, label = { Text("Pairing link") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation())
        val data = remember(link) { runCatching { pairing(link) }.getOrNull() }
        if (data != null) {
            Text("Connect to " + data.optString("name") + " at " + Server.read(data).addresses.first())
            Button(onClick = { link = ""; connect(data) }) { Text("Pair") }
        } else if (link.isNotEmpty()) Text("Use a direct KrewBot pairing link. Relay-only links aren't supported.")
    }

    @Composable
    private fun RowCard(row: JSONObject) {
        Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = Color.White)) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val id = row.optString("id")
                when (page) {
                    Page.Chats -> TextButton(enabled = !busy, onClick = {
                        if (chat != id) draft = ""
                        chat = id
                        show(Page.Thread)
                    }) { Text(row.optString("title").ifBlank { "Main chat" }) }
                    Page.Thread -> {
                        Text(row.getString("author"), color = MaterialTheme.colorScheme.primary)
                        Text(row.summary())
                    }
                    Page.Requests -> {
                        Text(row.optString("kindLabel", row.getString("tool")))
                        Text(row.getString("action"))
                        if (row.has("draft")) Text(row.getString("draft"))
                        Row {
                            for (choice in listOf("reject", "approve")) {
                                TextButton(enabled = !busy, onClick = {
                                    act("approvals.decide", obj("id" to row.getInt("id"), "decision" to choice))
                                }) { Text(if (choice == "reject") "Decline" else "Approve once") }
                            }
                        }
                    }
                    Page.Tasks -> {
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium)
                        Text(row.optString("status"))
                        val done = row.getString("state") == "done"
                        TextButton(enabled = !busy, onClick = { act("tracking.setDone", obj("id" to id, "done" to !done)) }) {
                            Text(if (done) "Reopen" else "Mark done")
                        }
                    }
                    Page.Feed -> {
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium)
                        Text(row.optString("body"))
                        TextButton(enabled = !busy, onClick = { act("feed.track", obj("id" to id)) }) { Text("Add to To-do") }
                    }
                    Page.Spaces -> {
                        TextButton(onClick = {
                            val name = row.getString("name")
                            connection?.call("spaces.get", obj("name" to name)) {
                                if (page == Page.Spaces) space = it
                            }
                        }) { Text(row.optString("title", row.getString("name"))) }
                        val pinned = row.optBoolean("pinned")
                        TextButton(enabled = !busy, onClick = {
                            act("spaces.setPinned", obj("name" to row.getString("name"), "pinned" to !pinned))
                        }) { Text(if (pinned) "Unpin" else "Pin") }
                    }
                }
            }
        }
    }
}
