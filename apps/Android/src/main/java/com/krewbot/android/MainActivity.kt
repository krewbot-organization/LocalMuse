package com.krewbot.android

import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import android.app.Notification
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.isSystemInDarkTheme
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
    private var worker = false
    private var space by mutableStateOf<JSONObject?>(null)
    private var revision = 0
    private var busy by mutableStateOf(false)
    private val retry = android.os.Handler(android.os.Looper.getMainLooper())
    private var retrySeconds = 1
    private var backgrounded: Long? = null
    private var unlocked = false
    private var lockVersion = -1
    private val speech by lazy { Speech(this) { warning = it } }
    private var callChat by mutableStateOf("")
    private var speakAfter = ""
    private var sharedText by mutableStateOf("")
    private fun dictate() {
        val target = chat
        speech.listen { text ->
            if (target == chat && status == "Ready" && page == Page.Thread && !busy) {
                draft = (draft + " " + text).trim()
                draftId = java.util.UUID.randomUUID().toString()
            }
        }
    }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed && status == "Ready" && page == Page.Thread) dictate()
        else if (!allowed) warning = "Microphone permission denied"
    }
    private fun feature(name: String) = info.has("alpha") && info.rows("alpha").any {
        it.optString("id") == name && it.optBoolean("enabled")
    }
    private fun endSpeech() {
        speech.close()
        callChat = ""
        speakAfter = ""
    }
    private var link by mutableStateOf("")
    private val scan = registerForActivityResult(ScanContract()) { result ->
        result.contents?.let { link = it }
    }
    private var draftId = java.util.UUID.randomUUID().toString()
    private var draft by mutableStateOf("")
    private var setupStep by mutableStateOf(0)
    private var subscription by mutableStateOf<Subscription?>(null)
    private var activeServer = ""
    private var assistants by mutableStateOf<Map<String,String>>(emptyMap())
    private val drafts = mutableMapOf<String, Pair<String,String>>()
    private var search by mutableStateOf("")
    private var archived by mutableStateOf(false)
    private var older by mutableStateOf(false)
    private var activeWork by mutableStateOf(emptyList<JSONObject>())
    private val questions = mutableStateMapOf<String, JSONObject>()
    private var requests by mutableStateOf(emptyList<JSONObject>())
    private var history = emptyList<JSONObject>()
    private var info by mutableStateOf(obj())
    private var popup by mutableStateOf<(@Composable () -> Unit)?>(null)
    private var loading by mutableStateOf(false)

    // Only opaque identifiers cross recreation. Fetch the state after server verification and unlock.
    private var resumeSubscription: Bundle? = null

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val pending = subscription?.let {
            Bundle().apply {
                putString("server", activeServer)
                putString("provider", it.provider)
                putString("id", it.id)
            }
        } ?: resumeSubscription
        if (pending != null) outState.putBundle("subscription", pending)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        resumeSubscription = savedInstanceState?.getBundle("subscription")
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setContent {
            val dark = when (info.optJSONObject("appearance")?.optString("theme")) {
                "dark" -> true
                "light" -> false
                else -> isSystemInDarkTheme()
            }
            MaterialTheme(colorScheme = if (dark) darkColorScheme() else lightColorScheme(primary = Color(0xff943f30),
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
        assistants = vault.names()
        if (data == null) status = "Pair" else connect(data)
    }

    private fun persistDrafts() {
        if (activeServer.isBlank()) return
        drafts[chat] = draft to draftId
        runCatching { vault.drafts(activeServer, drafts) }.onFailure { warning = "Couldn't save drafts" }
    }

    override fun onStop() {
        persistDrafts()
        if (unlocked && backgrounded == null) backgrounded = android.os.SystemClock.elapsedRealtime()
        disconnect()
        confirmForget = false
        super.onStop()
    }

    private fun disconnect() {
        retry.removeCallbacksAndMessages(null)
        connection?.close()
        endSpeech()
        connection = null
        frame = null
        watched = ""
        popup = null
        activeWork = emptyList()
        questions.clear()
        requests = emptyList()
        history = emptyList()
        info = obj()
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
            it.put("name", data.optString("name", "KrewBot"))
            vault.save(it)
            assistants = vault.names()
            connect(it)
        }, ready = {
            info = it
            if (activeServer.isBlank()) {
                activeServer = it.getString("serverId")
                if (resumeSubscription?.getString("server") != activeServer) resumeSubscription = null
                setupStep = if (!it.optBoolean("setupDone") && !it.optBoolean("hosted") &&
                    it.getJSONObject("model").optString("status") == "not_configured") 1 else 0
                data.optJSONObject("drafts")?.let { saved ->
                    for (id in saved.keys()) {
                        val item = saved.getJSONObject(id)
                        drafts[id] = item.getString("text") to item.getString("id")
                    }
                }
            }
            val lock = it.getJSONObject("passcode")
            retrySeconds = 1
            val version = lock.getInt("version")
            val elapsed = backgrounded?.let { time -> android.os.SystemClock.elapsedRealtime() - time }
            val timeout = it.optJSONObject("appLock")?.optLong("afterMinutes", 0) ?: 0L
            val resume = unlocked && lockVersion == version && elapsed != null && elapsed < timeout * 60000L
            backgrounded = null
            lockVersion = version
            unlocked = !lock.getBoolean("set") || resume
            if (unlocked) show(page) else status = "Locked"
        }, event = { event ->
            val type = event.getString("type")
            if (type == "server.updated" && event.getJSONObject("info").getJSONObject("passcode").getInt("version") != lockVersion) {
                disconnect()
                unlocked = false
                status = "Passcode changed"
            } else if (status == "Ready") {
                if (type == "browser.frame" && event.optString("browserId") == watched) frame = event
                if (type == "alert") alert(event)
                if (type == "server.updated") {
                    info = event.getJSONObject("info")
                    if (callChat.isNotEmpty() && !feature("voiceCalls")) endSpeech()
                    if (page == Page.Friends && !feature("friends")) show(Page.Chats)
                }
                if (type == "part.delta" && page == Page.Thread && event.optString("chatId") == chat) {
                    val message = rows.firstOrNull { it.optString("id") == event.optString("messageId") }
                    val part = message?.optJSONArray("parts")?.optJSONObject(event.optInt("partIndex"))
                    if (part != null && part.optString("text").length == event.optInt("offset")) {
                        val updated = JSONObject(message.toString())
                        updated.getJSONArray("parts").getJSONObject(event.getInt("partIndex"))
                            .put("text", part.optString("text") + event.getString("text"))
                        rows = rows.map { if (it === message) updated else it }
                    } else if (!loading) refresh()
                }
                if (type == "space.deleted" && space?.getJSONObject("space")?.getString("name") == event.optString("name")) {
                    space = null
                } else if (type == "space.upserted" && !event.optBoolean("stateOnly")) refreshPreview()
                if (type != "browser.frame" && type.substringBefore('.') in listOf("message", "chat", "approval", "tracking", "feed", "space", "idea", "device", "schedule", "worker", "browser", "library", "connection", "connector", "vault", "friend")) refresh()
            }
        }, error = {
            busy = false
            loading = false
            if (connection?.closed == true || status == "Connecting") {
                disconnect()
                status = it
                if (data.has("token") && it in listOf("Can't reach KrewBot. Check Wi-Fi or Tailscale.",
                    "Disconnected. Check recent actions before retrying.", "Server closed the connection.", "Connection lost.")) {
                    if (unlocked && backgrounded == null) backgrounded = android.os.SystemClock.elapsedRealtime()
                    retry.postDelayed({ resumePairing() }, retrySeconds * 1000L)
                    retrySeconds = minOf(retrySeconds * 2, 30)
                }
            } else warning = it
        })
        connection?.open()
    }

    private fun alert(event: JSONObject) {
        val manager = getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(NotificationChannel("activity", "Activity", NotificationManager.IMPORTANCE_DEFAULT))
        val target = android.content.Intent(this, MainActivity::class.java)
            .setFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra("activityChat", event.optString("chatId"))
            .putExtra("activityBrowser", event.optString("browserId"))
            .putExtra("activityTask", event.optString("trackingItemId"))
            .putExtra("activityFriend", event.optString("friendId"))
            .putExtra("activityServer", info.optString("serverId"))
        val intent = android.app.PendingIntent.getActivity(this, 1, target,
            android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT)
        manager.notify(1, Notification.Builder(this, "activity")
            .setContentIntent(intent).setAutoCancel(true).setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("New activity in KrewBot").build())
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        incoming = intent
        if (status == "Ready") route()
    }

    private var incoming: android.content.Intent? = null

    private fun route() {
        val intent = incoming ?: this.intent
        incoming = null
        if (intent.action == android.content.Intent.ACTION_SEND && intent.type == "text/plain") {
            sharedText = intent.getCharSequenceExtra(android.content.Intent.EXTRA_TEXT)?.toString()?.take(100000).orEmpty()
            intent.action = null
            intent.removeExtra(android.content.Intent.EXTRA_TEXT)
        }
        val id = intent.getStringExtra("activityChat") ?: return
        intent.removeExtra("activityChat")
        if (info.optString("serverId") != intent.getStringExtra("activityServer")) return
        // The launcher is exported. An intent can navigate but never take control or send.
        when {
            !intent.getStringExtra("activityBrowser").isNullOrBlank() -> show(Page.Browsers)
            !intent.getStringExtra("activityTask").isNullOrBlank() -> show(Page.Tasks)
            !intent.getStringExtra("activityFriend").isNullOrBlank() && feature("friends") -> show(Page.Friends)
            id.isNotBlank() -> {
                val origin = page
                connection?.call("workers.list") { result ->
                    if (page != origin) return@call
                    val parent = result.rows("workers").find { it.getString("id") == id }?.getString("chatId")
                    connection?.call("chats.list", obj("includeArchived" to true)) { list ->
                        if (page == origin && list.rows("chats").any { it.getString("id") == (parent ?: id) })
                            openChat(parent ?: id)
                    }
                }
            }
        }
    }

    private fun show(target: Page) {
        if (page == Page.Feed && target != page && rows.isNotEmpty()) connection?.call("feed.markSeen")
        activeWork = emptyList()
        questions.clear()
        requests = emptyList()
        history = emptyList()
        older = false
        if (page == Page.Browsers && watched.isNotEmpty()) {
            connection?.call("browser.unwatch", obj("id" to watched))
            watched = ""
            frame = null
        }
        if (page == Page.Thread) {
            endSpeech()
            connection?.call("workers.watch", obj())
        }
        if (target == Page.Thread && worker) connection?.call("workers.watch", obj("id" to chat))
        val pending = resumeSubscription
        if (pending != null && pending.getString("server") == activeServer) {
            setupStep = 0
            page = Page.Settings
            val id = pending.getString("id").orEmpty()
            val provider = pending.getString("provider").orEmpty()
            busy = true
            connection?.call("settings.signIn.status", obj("id" to id), failure = {
                busy = false
                resumeSubscription = null
                warning = "Sign-in expired. Start again in Settings."
            }) { response ->
                busy = false
                resumeSubscription = null
                subscription = Subscription(id, provider, response.getJSONObject("state"))
            }
        } else page = target
        status = "Ready"
        download()
        route()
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
            Page.Chats -> obj("includeArchived" to archived)
            Page.Search -> {
                if (search.isBlank()) { rows = emptyList(); loading = false; return }
                obj("q" to search.trim())
            }
            Page.Requests -> obj("status" to "pending")
            else -> obj()
        }
        loading = true
        if (page == Page.Thread && !worker) {
            connection?.call("workers.list", obj()) { result ->
                if (ticket != revision) return@call
                activeWork = result.rows("workers").filter {
                    it.optString("chatId") == chat && it.optString("state") in listOf("running", "waiting")
                }
                val pending = activeWork.mapNotNull { it.optJSONObject("question")?.optString("id") }.toSet()
                for (id in questions.keys.toList()) if (id !in pending) questions.remove(id)
                for (work in activeWork) {
                    val question = work.optJSONObject("question") ?: continue
                    val id = question.getString("id")
                    if (question.optString("kind") != "card") continue
                    connection?.call("messages.list", obj("chatId" to work.getString("id"))) { log ->
                        if (ticket == revision) log.rows("messages").find { it.optString("id") == id }
                            ?.rows("parts")?.find { it.optString("type") == "card" && !it.optBoolean("done") }
                            ?.let { questions[id] = it }
                    }
                }
            }
            connection?.call("approvals.list", obj("status" to "pending")) { result ->
                if (ticket == revision) requests = result.rows("approvals").filter {
                    it.optString("chatId") == chat || it.optString("parentChatId") == chat
                }
            }
        }
        connection?.call(page.method, params) {
            if (revision == ticket) {
                rows = when (page) {
                    Page.Settings -> listOf(it)
                    Page.Thread -> {
                        if (history.isEmpty()) older = it.getBoolean("hasMore")
                        val recent = it.rows(page.key)
                        if (callChat == chat && speakAfter.isNotBlank()) {
                            recent.firstOrNull { message ->
                                message.getString("id") > speakAfter && message.getString("author") == "agent" &&
                                    message.getString("status") == "complete" && message.summary().isNotBlank()
                            }?.let { reply ->
                                speakAfter = ""
                                speech.read(reply.summary())
                            }
                        }
                        mergeMessages(history, recent)
                    }
                    Page.Memory -> listOf("soul", "memory", "user", "now").map { key ->
                        obj("page" to key, "title" to key.replaceFirstChar { c -> c.uppercase() })
                    } + it.rows(page.key)
                    else -> it.rows(page.key)
                }
                loading = false
            }
        }
    }

    private fun act(method: String, params: JSONObject, done: (JSONObject) -> Unit = {}) {
        if (busy) return
        warning = ""
        busy = true
        connection?.call(method, params) {
            busy = false
            done(it)
            refresh()
        }
    }

    private fun olderMessages() {
        val first = rows.firstOrNull()?.getString("id") ?: return
        val ticket = ++revision
        loading = true
        connection?.call("messages.list", obj("chatId" to chat, "before" to first)) {
            if (ticket == revision) {
                history = it.rows("messages") + rows
                rows = history
                older = it.getBoolean("hasMore")
                loading = false
            }
        }
    }

    private fun openChat(id: String, readOnly: Boolean = false) {
        worker = readOnly
        drafts[chat] = draft to draftId
        chat = id
        draft = drafts[id]?.first ?: ""
        draftId = drafts[id]?.second ?: java.util.UUID.randomUUID().toString()
        show(Page.Thread)
    }

    private fun prompt(title: String, initial: String? = null, action: (String) -> Unit) {
        popup = {
            var value by remember { mutableStateOf(initial.orEmpty()) }
            AlertDialog(onDismissRequest = { popup = null }, title = { Text(title) },
                text = { if (initial != null) OutlinedTextField(value, { value = it }, label = { Text("Value") }) },
                confirmButton = { TextButton(enabled = initial == null || value.isNotBlank(), onClick = {
                    popup = null
                    action(value.trim())
                }) { Text(if (initial == null) "Confirm" else "Save") } },
                dismissButton = { TextButton(onClick = { popup = null }) { Text("Cancel") } })
        }
    }

    private var confirmForget by mutableStateOf(false)

    private fun switch(id: String?, forget: Boolean = false) {
        subscription?.let { connection?.call("settings.signIn.cancel", obj("id" to it.id)) }
        subscription = null
        resumeSubscription = null
        if (!forget) persistDrafts()
        disconnect()
        unlocked = false
        backgrounded = null
        getSystemService(NotificationManager::class.java).cancelAll()
        activeServer = ""
        worker = false
        archived = false
        link = ""
        if (forget) vault.forget() else vault.select(id)
        sharedText = ""
        drafts.clear()
        attachments.clear()
        pickerChat = ""
        destination = null
        downloadId = ""
        search = ""
        chat = ""
        page = Page.Chats
        draft = ""
        resumePairing()
    }

    @Composable
    private fun Screen() {
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("KrewBot", style = MaterialTheme.typography.headlineMedium)
                if (status != "Pair") TextButton(onClick = {
                    confirmForget = true
                }) { Text("Forget device") }
            }
            if (confirmForget) AlertDialog(
                onDismissRequest = { confirmForget = false },
                title = { Text("Forget this assistant?") },
                text = { Text("This removes its pairing and drafts from this phone. Revoke the phone separately in Devices.") },
                confirmButton = { TextButton(onClick = { confirmForget = false; switch(null, true) }) { Text("Forget") } },
                dismissButton = { TextButton(onClick = { confirmForget = false }) { Text("Cancel") } })
            if (warning.isNotEmpty()) Text(warning, color = MaterialTheme.colorScheme.error)
            when (status) {
                "Pair" -> Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) { PairForm() }
                "Locked" -> {
                    var code by remember { mutableStateOf("") }
                    OutlinedTextField(code, { code = it.filter(Char::isDigit).take(4) },
                        label = { Text("Passcode") }, visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword))
                    Button(enabled = code.length == 4 && !busy, onClick = {
                        busy = true
                        connection?.call("passcode.verify", obj("code" to code)) {
                            if (it.getBoolean("ok")) { unlocked = true; show(page) } else warning = "Check your passcode"
                            busy = false
                        }
                        code = ""
                    }) { Text("Unlock") }
                }
                "Ready" -> {
                    popup?.invoke()
                    subscription?.let { session ->
                        connection?.let { SignInDialog(session, it) { subscription = null; refresh() } }
                    }
                    if (setupStep != 0 && !info.optBoolean("setupDone")) {
                        Setup()
                        return@Column
                    }
                    val focus = androidx.compose.ui.platform.LocalFocusManager.current
                    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
                    Row {
                        var menu by remember { mutableStateOf(false) }
                        Box {
                            TextButton(onClick = { focus.clearFocus(); menu = true }) { Text("Menu") }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                Page.entries.dropLast(1).filter { p ->
                                    p != Page.Friends || (info.has("alpha") && info.rows("alpha").any {
                                        it.optString("id") == "friends" && it.optBoolean("enabled")
                                    })
                                }.forEach { p ->
                                    DropdownMenuItem(text = { Text(p.label) }, onClick = {
                                        menu = false
                                        space = null
                                        show(p)
                                    })
                                }
                            }
                        }
                        TextButton(onClick = { refreshPreview(); refresh() }) { Text("Refresh") }
                        if (android.os.Build.VERSION.SDK_INT >= 33)
                            TextButton(onClick = { permission.launch(android.Manifest.permission.POST_NOTIFICATIONS) }) {
                                Text("Enable alerts")
                            }
                    }
                    if (sharedText.isNotBlank()) {
                        Text(sharedText, maxLines = 2)
                        Row {
                            if (page == Page.Thread && !worker) TextButton(onClick = {
                                draft = (draft + " " + sharedText).trim()
                                draftId = java.util.UUID.randomUUID().toString()
                                sharedText = ""
                            }) { Text("Insert in draft") } else Text("Choose a chat")
                            TextButton(onClick = { sharedText = "" }) { Text("Discard") }
                        }
                    }
                    val preview = space
                    if (preview != null) {
                        BackHandler { space = null }
                        TextButton(onClick = { space = null }) { Text("‹ All spaces") }
                        val name = preview.getJSONObject("space").getString("name")
                        key(preview) {
                            SpacePreview(preview.getString("html"), preview.optString("state", "null")) { value, finish ->
                                val current = connection
                                if (space !== preview || current == null) finish(false)
                                else current.call("spaces.saveState", obj("name" to name, "state" to value),
                                    failure = { warning = it; finish(false) }) { finish(true) }
                            }
                        }
                        return@Column
                    }
                    if (page == Page.Thread) {
                        BackHandler { show(Page.Chats) }
                        Row {
                            TextButton(onClick = { show(Page.Chats) }) { Text("‹ All chats") }
                            if (worker) Text("Read-only work log")
                            else TextButton(enabled = !busy, onClick = {
                                if (speech.listening) speech.close()
                                else microphone.launch(android.Manifest.permission.RECORD_AUDIO)
                            }) { Text(if (speech.listening) "Stop" else "Dictate") }
                            if (!worker && feature("voiceCalls"))
                                TextButton(onClick = { if (callChat == chat) endSpeech() else callChat = chat }) {
                                    Text(if (callChat == chat) "End voice" else "Voice")
                                }
                        }
                        if (callChat == chat) Text("Dictate, review and send. Replies play aloud.")
                    } else {
                        if (page.ordinal > Page.Spaces.ordinal) {
                            BackHandler { show(Page.Chats) }
                            TextButton(onClick = { show(Page.Chats) }) { Text("‹ Chats  /  " + page.label) }
                        } else PrimaryScrollableTabRow(selectedTabIndex = page.ordinal, edgePadding = 0.dp) {
                            Page.entries.take(5).forEach { p ->
                                Tab(page == p, { show(p) }, text = { Text(p.label) })
                            }
                        }
                    }
                    if (page == Page.Chats) Row {
                        TextButton(onClick = { prompt("New chat", "") { title ->
                            act("chats.create", obj("title" to title)) { openChat(it.getJSONObject("chat").getString("id")) }
                        } }) { Text("New chat") }
                        TextButton(onClick = { archived = !archived; refresh() }) { Text(if (archived) "Hide archived" else "Show archived") }
                    }
                    if (page == Page.Devices) {
                        Text(info.optString("assistantName") + " · Connected")
                        val host = if (info.optBoolean("hosted")) "KrewBot Cloud" else
                            info.optJSONArray("addresses")?.optString(0)?.let { android.net.Uri.parse(it).host } ?: "your own server"
                        Text("Your assistant runs on $host")
                        TextButton(onClick = { switch(null) }) { Text("Add or switch assistant") }
                    }
                    if (page == Page.Search) Row {
                        OutlinedTextField(search, { search = it }, Modifier.weight(1f), label = { Text("Search chats and files") })
                        Button(onClick = { refresh() }) { Text("Find") }
                    }
                    if (page == Page.VaultItems) Row {
                        TextButton(onClick = { form("Save a secret", "vault.set", obj("kind" to "secret"),
                            "name" to "Entry name", "value" to "Secret") }) { Text("New secret") }
                        TextButton(onClick = { form("Save a login", "vault.set", obj("kind" to "login"),
                            "name" to "Entry name", "site" to "Site", "username" to "Username", "password" to "Password") }) { Text("New login") }
                    }
                    if (page == Page.Accounts) Row {
                        for (preset in listOf("icloud", "yahoo")) TextButton(onClick = {
                            form("Connect $preset", "accounts.connectMail", obj("preset" to preset),
                                "email" to "Email", "password" to "App password")
                        }) { Text("Connect $preset") }
                    }
                    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    val listState = remember(page, chat) { androidx.compose.foundation.lazy.LazyListState() }
                    if (page == Page.Thread && !worker) {
                        val atEnd by remember(listState) { derivedStateOf {
                            listState.layoutInfo.visibleItemsInfo.isNotEmpty() && !listState.canScrollBackward
                        } }
                        val through = rows.takeWhile { it.optString("status") != "streaming" }.lastOrNull()?.getString("id")
                        LaunchedEffect(chat, through, atEnd) {
                            if (atEnd && through != null) connection?.call("chats.markRead", obj("chatId" to chat, "through" to through))
                        }
                    }
                    key(page, chat) {
                        LazyColumn(Modifier.weight(1f), state = listState, reverseLayout = page == Page.Thread,
                            verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (page == Page.Thread) items(requests, key = { "request-" + it.getInt("id") }) {
                                Card(Modifier.fillMaxWidth()) { Column(Modifier.padding(14.dp)) { RequestActions(it) } }
                            }
                            if (page == Page.Thread) items(activeWork, key = { "work-" + it.getString("id") }) { work ->
                                Card(Modifier.fillMaxWidth()) {
                                    Column(Modifier.padding(12.dp)) {
                                        Text(work.getString("title"), style = MaterialTheme.typography.titleMedium)
                                        Text(work.optString("doing", work.getString("state")))
                                        val q = work.optJSONObject("question")?.optString("id")
                                        if (q != null) questions[q]?.let { Detail(q, it) }
                                        TextButton(onClick = { openChat(work.getString("id"), true) }) { Text("View work log") }
                                    }
                                }
                            }
                            if (rows.isEmpty() && activeWork.isEmpty() && requests.isEmpty() && !loading) item { Text("Nothing here yet") }
                            items(if (page == Page.Thread) rows.asReversed() else rows) { row ->
                                key(row.optString("id", row.optString("name"))) { RowCard(row) }
                            }
                            if (page == Page.Thread && older) item {
                                TextButton(enabled = !loading, onClick = { olderMessages() }) { Text("Earlier messages") }
                            }
                        }
                    }
                    if (page == Page.Thread && !worker) {
                        Row {
                            TextButton(enabled = !busy, onClick = {
                                if (chat in attachments) {
                                    attachments.remove(chat)
                                    draftId = java.util.UUID.randomUUID().toString()
                                } else {
                                    pickerChat = chat
                                    picker.launch(arrayOf("*/*"))
                                }
                            }) { Text(if (chat in attachments) "Remove file" else "Attach") }
                            OutlinedTextField(draft, { draft = it; draftId = java.util.UUID.randomUUID().toString() }, Modifier.weight(1f), enabled = !busy,
                                label = { Text("Message") }, maxLines = 4)
                            Button(enabled = (draft.isNotBlank() || chat in attachments) && !busy, onClick = { send() }) { Text("Send") }
                        }
                    }
                }
                else -> {
                    Text(status)
                    if (assistants.isNotEmpty()) TextButton(onClick = { switch(null) }) { Text("Switch assistant") }
                    if (status != "Connecting") Button(onClick = {
                        resumePairing()
                    }) { Text("Try again") }
                }
            }
        }
    }

    @Composable
    private fun Setup() {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (setupStep == 1) {
                val original = info.getString("assistantName")
                var name by remember(original) { mutableStateOf(original) }
                Text("Name your assistant", style = MaterialTheme.typography.headlineSmall)
                OutlinedTextField(name, { name = it.take(60) }, singleLine = true, label = { Text("Assistant name") })
                TextButton(enabled = !busy, onClick = {
                    act("settings.suggestAssistantName", obj("avoid" to org.json.JSONArray().put(name).put(original))) {
                        name = it.getString("name")
                    }
                }) { Text("Another name") }
                Button(enabled = name.isNotBlank() && !busy, onClick = {
                    act("settings.setAssistantName", obj("name" to name.trim())) {
                        info = it.getJSONObject("info")
                        setupStep = 2
                    }
                }) { Text("Next") }
                TextButton(enabled = !busy, onClick = { setupStep = 2 }) { Text("Keep original name") }
            } else {
                Text("Privacy", style = MaterialTheme.typography.headlineSmall)
                Text("This Android build does not send app usage analytics. Your assistant sends requests to the model you choose.")
                val shared = info.optBoolean("shareConversations")
                Text(if (shared) "Conversation sharing is on." else "Conversation sharing is off.")
                TextButton(onClick = {
                    prompt(if (shared) "Stop sharing conversations with the KrewBot team?"
                        else "Let the KrewBot team review conversations to improve the product? Redaction can miss sensitive details.") {
                        act("settings.setShareConversations", obj("enabled" to !shared)) { info = it.getJSONObject("info") }
                    }
                }) { Text(if (shared) "Stop sharing" else "Share conversations") }
                Button(enabled = !busy, onClick = { setupStep = 0; show(Page.Settings) }) { Text("Choose a model") }
                TextButton(onClick = { setupStep = 1 }) { Text("Back") }
            }
            TextButton(enabled = !busy, onClick = { setupStep = 0; show(Page.Chats) }) { Text("Set up later") }
        }
    }

    @Composable
    private fun PairForm() {
        for ((id, name) in assistants) TextButton(onClick = { switch(id) }) { Text("Use $name · " + id.takeLast(6)) }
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
            Button(onClick = {
                if (!vault.accepts(data)) warning = "The certificate changed. Verify the new link and forget the old pairing first."
                else { link = ""; connect(data) }
            }) { Text("Pair") }
        } else if (link.isNotEmpty()) Text("Use a direct KrewBot pairing link. Relay-only links aren't supported.")
    }

    @Composable
    private fun RowCard(row: JSONObject) {
        Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val id = row.optString("id")
                when (page) {
                    Page.Chats -> {
                        TextButton(enabled = !busy, onClick = { openChat(id) }) { Text(if (row.optString("kind") == "main") "Main chat" else row.optString("title").ifBlank { "Untitled chat" }) }
                        if (row.has("preview")) Text(row.getString("preview"), maxLines = 2)
                        if (row.optInt("unreadCount") > 0) Text(row.getInt("unreadCount").toString() + " unread")
                        if (row.optBoolean("busy")) Command("Stop reply", "turn.cancel", obj("chatId" to id))
                        if (row.optString("kind") == "main") Command("Start fresh", "chats.startFresh", obj(), true)
                        else Row {
                            TextButton(onClick = { prompt("Rename chat", row.optString("title")) {
                                act("chats.rename", obj("chatId" to id, "title" to it))
                            } }) { Text("Rename") }
                            val hidden = row.optBoolean("archived")
                            Command(if (hidden) "Restore" else "Archive", "chats.archive", obj("chatId" to id, "archived" to !hidden))
                            Command("Delete", "chats.delete", obj("chatId" to id), true)
                        }
                    }
                    Page.Thread -> {
                        Text(row.getString("author"), color = MaterialTheme.colorScheme.primary)
                        if (row.summary().isNotBlank()) androidx.compose.foundation.text.selection.SelectionContainer { Text(row.summary()) }
                        if (row.optString("author") == "agent" && row.optString("status") == "complete") {
                            for (quote in remember(row) { quotedDrafts(row.summary()) }) {
                                var copied by remember(id, quote) { mutableStateOf(false) }
                                TextButton(onClick = {
                                    val clip = android.content.ClipData.newPlainText("Quote", quote)
                                    clip.description.extras = android.os.PersistableBundle().apply {
                                        putBoolean("android.content.extra.IS_SENSITIVE", true)
                                    }
                                    getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(clip)
                                    copied = true
                                }) { Text(if (copied) "Copied" else "Copy quote") }
                            }
                        }
                        for (part in row.rows("parts")) if (!worker && part.optString("type") == "card") Detail(id, part)
                        if (row.has("error")) Text(row.getString("error"), color = MaterialTheme.colorScheme.error)
                        for (part in row.rows("parts")) if (part.optString("type") == "attachment") {
                            FileActions(JSONObject(part.toString()).put("id", "att:" + part.getString("attachmentId")))
                        }
                    }
                    Page.Requests -> RequestActions(row)
                    Page.Tasks -> {
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium)
                        Text(row.optString("status"))
                        Source(row)
                        if (row.optLong("snoozedUntil") > System.currentTimeMillis())
                            Text("Snoozed until " + java.util.Date(row.getLong("snoozedUntil")))
                        if (row.has("chatId")) TextButton(onClick = { openChat(row.getString("chatId")) }) { Text("Open related chat") }
                        if (row.has("dueDate")) Text(row.getString("dueDate"))
                        Row {
                            Command("Snooze 1 day", "tracking.snooze", obj("id" to id, "until" to System.currentTimeMillis() + 86400000L))
                            Command("Dismiss", "tracking.dismiss", obj("id" to id), true)
                        }
                        val done = row.getString("state") == "done"
                        TextButton(enabled = !busy, onClick = { act("tracking.setDone", obj("id" to id, "done" to !done)) }) {
                            Text(if (done) "Reopen" else "Mark done")
                        }
                    }
                    Page.Feed -> {
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium)
                        Text(row.optString("body"))
                        Source(row)
                        Row {
                            Command("Hide", "feed.hide", obj("id" to id))
                            Command("Less like this", "feed.lessLikeThis", obj("id" to id))
                        }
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
                    else -> More(row)
                }
            }
        }
    }

    @Composable
    private fun RequestActions(row: JSONObject) {
        Text(row.optString("kindLabel", row.getString("tool")))
        Text(row.getString("action"))
        var edit by remember(row.optInt("id")) { mutableStateOf(row.optString("draft")) }
        if (row.has("draft")) OutlinedTextField(edit, { edit = it }, label = { Text("Draft") })
        Row {
            for (choice in listOf("reject", "approve")) {
                TextButton(enabled = !busy && (choice == "reject" || !row.has("draft") || edit.isNotBlank()), onClick = {
                    val answer = obj("id" to row.getInt("id"), "decision" to choice)
                    if (choice == "approve" && row.has("draft")) answer.put("text", edit)
                    act("approvals.decide", answer)
                }) { Text(if (choice == "reject") "Decline" else "Approve once") }
            }
        }
        if (row.optBoolean("offersAlways") && !row.has("draft")) {
            val label = row.optString("alwaysLabel", "Always allow")
            val scope = row.optString("kindLabel", row.getString("action"))
            val warning = row.optString("alwaysWarning")
            TextButton(enabled = !busy, onClick = {
                prompt("$label? $scope. $warning") {
                    act("approvals.decide", obj("id" to row.getInt("id"), "decision" to "approve", "always" to true))
                }
            }) { Text(label) }
        }
    }

    @Composable
    private fun Command(label: String, method: String, params: JSONObject, confirm: Boolean = false) {
        TextButton(enabled = !busy, onClick = {
            if (confirm) prompt("$label?") { act(method, params) }
            else act(method, params)
        }) { Text(label) }
    }

    @Composable
    private fun Source(row: JSONObject) {
        val uri = android.net.Uri.parse(row.optString("sourceUrl"))
        if (uri.scheme == "https" && uri.host != null) TextButton(onClick = {
            runCatching { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri)) }
                .onFailure { warning = "No browser available" }
        }) { Text(row.optString("sourceLabel", "Open source")) }
    }

    @Composable
    private fun More(row: JSONObject) {
        val id = row.optString("id")
        val params = obj("id" to id)
        val name = row.optString("name")
        val title = row.optString("title").ifBlank { name }
        val enabled = row.optBoolean("enabled")
        val toggle = if (enabled) "Disable" else "Enable"
        if (title.isNotBlank()) Text(title, style = MaterialTheme.typography.titleMedium)
        when (page) {
            Page.Settings -> {
                Text(row.getString("assistantName"), style = MaterialTheme.typography.headlineSmall)
                Text("Server " + row.getString("version") + if (row.optBoolean("hosted")) " · Hosted" else " · Self-hosted")
                TextButton(onClick = { prompt("Assistant name", row.getString("assistantName")) {
                    act("settings.setAssistantName", obj("name" to it))
                } }) { Text("Rename assistant") }
                TextButton(onClick = { prompt("Your name", row.optString("userName")) {
                    act("settings.setUserName", obj("name" to it))
                } }) { Text("Your name") }
                val locked = row.getJSONObject("passcode").getBoolean("set")
                Row {
                    TextButton(onClick = {
                        if (locked) form("Change passcode", "passcode.set", obj(), "current" to "Current passcode",
                            "code" to "New passcode", "repeat" to "Repeat passcode")
                        else form("Set passcode", "passcode.set", obj(), "code" to "New passcode", "repeat" to "Repeat passcode")
                    }) { Text(if (locked) "Change passcode" else "Set passcode") }
                    if (locked) TextButton(onClick = {
                        form("Turn off passcode?", "passcode.clear", obj(), "current" to "Current passcode")
                    }) { Text("Turn off passcode") }
                }
                Text("Appearance")
                Row {
                    for (mode in listOf("light", "dark", "system"))
                        Command(mode.replaceFirstChar { it.uppercase() }, "settings.setAppearance", obj("theme" to mode))
                }
                val shared = row.optBoolean("shareConversations")
                if (row.has("shareConversations")) TextButton(onClick = {
                    val question = if (shared) "Stop sharing conversations with the KrewBot team?"
                        else "Share conversations with the KrewBot team? They can review chats to improve the product. Redaction can miss personal or sensitive details."
                    prompt(question) { act("settings.setShareConversations", obj("enabled" to !shared)) }
                }) { Text(if (shared) "Stop sharing conversations" else "Share conversations with the KrewBot team") }
                val model = row.getJSONObject("model")
                for ((id, name) in listOf("claude-subscription" to "Claude", "chatgpt-subscription" to "ChatGPT")) {
                    if (model.optString("provider") != id || model.optString("status") == "needs_replacing") TextButton(enabled = !busy, onClick = {
                        act("settings.signIn.start", obj("provider" to id, "here" to false)) { result ->
                            subscription = Subscription(result.getString("id"), id, result.getJSONObject("state"))
                        }
                    }) { Text("Sign in with $name") }
                }
                ModelChoices(model)
                for (provider in listOf("anthropic", "openai", "google", "openrouter")) TextButton(onClick = {
                    form("Use $provider", "settings.setModel", obj("provider" to provider), "token" to "API key", "model" to "Model ID")
                }) { Text("Use $provider") }
                Command("Use OpenCode free", "settings.setModel", obj("provider" to "opencode-free"), true)
                if (!row.optBoolean("setupDone")) Command("Finish setup", "setup.finish", obj(), true)
                if (row.has("alpha")) for (feature in row.rows("alpha")) {
                    Text(feature.optString("description"))
                    val on = feature.optBoolean("enabled")
                    Command((if (on) "Disable " else "Enable ") + feature.getString("title"), "settings.setAlpha",
                        obj("id" to feature.getString("id"), "enabled" to !on), true)
                }
            }
            Page.Search -> {
                val item = row.optJSONObject("item")
                Text(row.optString("snippet", row.optString("chatTitle", item?.optString("name").orEmpty())))
                if (row.has("chatId")) TextButton(onClick = { openChat(row.getString("chatId")) }) { Text("Open chat") }
                when (row.optString("kind")) {
                    "library" -> if (item != null) FileActions(item)
                    "tracking" -> {
                        Text(item?.optString("title").orEmpty())
                        TextButton(onClick = { show(Page.Tasks) }) { Text("Open To-do") }
                    }
                    "feed" -> {
                        val post = row.getJSONObject("post")
                        Text(post.getString("title"))
                        Text(post.getString("body"))
                        Source(post)
                    }
                }
            }
            Page.Library -> {
                FileActions(row)
                Command("Delete file", "library.delete", params, true)
            }
            Page.Schedules -> {
                val paused = row.optBoolean("paused")
                if (row.has("nextRunAt")) Text(java.util.Date(row.getLong("nextRunAt")).toString())
                Row {
                    Command(if (paused) "Resume" else "Pause", "schedules.setPaused", obj("id" to id, "paused" to !paused))
                    Command("Run now", "schedules.runNow", params, true)
                    Command("Delete", "schedules.delete", params, true)
                }
            }
            Page.Ideas -> {
                Text(row.optString("summary"))
                Text(row.optString("howItWorks"))
                Button(onClick = { prompt("Start this idea?") {
                    act("ideas.start", params) { openChat(it.getString("chatId")) }
                } }) { Text("Let's do it") }
                Row {
                    Command("More like this", "ideas.feedback", obj("id" to id, "feedback" to "more"))
                    Command("Not interested", "ideas.dismiss", params)
                }
            }
            Page.Workers -> {
                Text(row.optString("doing", row.optString("state")))
                Text(row.optString("result"))
                TextButton(onClick = { openChat(id, true) }) { Text("Open work") }
                if (row.optString("state") in listOf("waiting", "running"))
                    Command("Stop work", "workers.stop", params, true)
            }
            Page.Browsers -> BrowserControls(row)
            Page.Devices -> {
                Text(row.optString("platform") + if (row.optBoolean("connected")) " · Online" else " · Offline")
                if (!row.optBoolean("isHost")) Command("Remove device", "devices.remove", obj("deviceId" to id), true)
            }
            Page.Permissions -> {
                Text(row.getString("label"))
                Command("Back to Ask", "always.backToAsk", obj("kind" to row.getString("kind"), "scope" to row.getString("scope")), true)
            }
            Page.Skills -> {
                Text(row.optString("description"))
                Command(toggle, "skills.setEnabled", obj("name" to name, "enabled" to !enabled), true)
                Command("Remove skill", "skills.remove", obj("name" to name), true)
            }
            Page.Connections -> {
                Text(row.optString("summary"))
                Text(if (row.optBoolean("connected")) "Connected" else "Not connected")
                if (row.optBoolean("available") && !row.optBoolean("usesAccounts")) {
                    val connected = row.optBoolean("connected")
                    Command(if (connected) "Disable" else "Enable", "connections.setEnabled", obj("id" to id, "enabled" to !connected), true)
                }
                if (row.has("permissions")) for (permission in row.rows("permissions")) {
                    Text(permission.optString("title") + " · " + permission.optString("value"))
                    Row {
                        val choices = permission.getJSONArray("choices")
                        for (choice in List(choices.length()) { choices.getString(it) }) Command(choice, "connections.setPermission",
                            obj("id" to id, "permission" to permission.getString("id"), "value" to choice), true)
                    }
                }
            }
            Page.Connectors -> {
                Text(row.optString("url"))
                Text(row.optString("status"))
                Command(toggle, "connectors.setEnabled", obj("id" to id, "enabled" to !enabled), true)
                if (row.has("tools")) for (tool in row.rows("tools")) {
                    Text(tool.optString("title", tool.optString("name")))
                    val allowed = tool.optBoolean("allowed")
                    Command(if (allowed) "Disallow" else "Allow", "connectors.setToolAllowed",
                        obj("id" to id, "tool" to tool.getString("name"), "allowed" to !allowed), true)
                }
                Command("Remove connector", "connectors.remove", params, true)
            }
            Page.Accounts -> {
                Text(row.optString("email"))
                Text(row.optString("status"))
                Command("Remove account", "accounts.remove", params, true)
            }
            Page.Memory -> {
                val key = row.getString("page")
                TextButton(onClick = { connection?.call("memory.get", obj("page" to key)) { result ->
                    prompt("Edit " + title, result.getString("text")) { text ->
                        val changes = obj("page" to key, "text" to text)
                        if (result.has("revision")) changes.put("revision", result.getString("revision"))
                        act("memory.set", changes)
                    }
                } }) { Text("Read or edit") }
            }
            Page.Friends -> {
                Text(row.optString("status"))
                TextButton(onClick = { prompt("Ask " + name, "") {
                    act("friends.ask", obj("friendId" to id, "message" to it))
                } }) { Text("Ask") }
                Command("Remove friend", "friends.remove", obj("friendId" to id), true)
            }
            Page.VaultItems -> {
                Text(row.optString("site", row.optString("kind")))
                if (!row.optBoolean("readOnly")) Command("Remove entry", "vault.remove", obj("name" to name), true)
            }
            Page.Usage -> {
                Text(row.optString("model"))
                Text("This month · " + row.optLong("input") + " input and " + row.optLong("output") + " output tokens")
            }
            else -> Unit
        }
    }

    @Composable
    private fun ModelChoices(model: JSONObject) {
        val provider = model.optString("provider")
        if (provider.isBlank()) return
        Text(if (provider == "claude-subscription") "Claude subscription" else provider)
        val roles = mutableMapOf("model" to "Chats")
        if (provider != "mac-local") {
            roles["fastModel"] = "Check-ins, Feed and titles"
            if (feature("voiceCalls")) roles["voiceModel"] = "Voice calls"
        }
        for ((key, role) in roles) {
            val current = model.optString(key).ifBlank { "Default" }
            TextButton(enabled = !busy, onClick = {
                busy = true
                val ticket = revision
                connection?.call("settings.listModels", obj("provider" to provider)) { result ->
                    busy = false
                    if (ticket != revision || page != Page.Settings) return@call
                    val choices = result.rows("models")
                    popup = {
                        fun select(value: String) {
                            popup = null
                            val params = obj("provider" to provider)
                            for (field in listOf("model", "fastModel", "voiceModel")) {
                                val id = if (key == field) value else model.optString(field)
                                if (id.isNotBlank()) params.put(field, id)
                            }
                            act("settings.setModel", params)
                        }
                        AlertDialog(onDismissRequest = { popup = null }, title = { Text(role) },
                            text = {
                                LazyColumn {
                                    if (key != "model" || hasModelDefault(provider)) {
                                        item { TextButton(onClick = { select("") }) { Text("Default") } }
                                    }
                                    items(choices) { choice ->
                                        TextButton(onClick = { select(choice.getString("id")) }) {
                                            Column {
                                                Text(choice.getString("name"))
                                                choice.optJSONObject("privacy")?.let {
                                                    if (it.optBoolean("keepsData")) Text("Provider retains data")
                                                    if (it.has("note")) Text(it.getString("note"))
                                                }
                                            }
                                        }
                                    }
                                }
                            }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Cancel") } })
                    }
                }
            }) { Text("$role · $current") }
        }
    }

    private var watched by mutableStateOf("")
    private var frame by mutableStateOf<JSONObject?>(null)

    @Composable
    private fun BrowserControls(row: JSONObject) {
        val id = row.getString("id")
        val params = obj("id" to id)
        val control = row.optBoolean("takenOver")
        Text(row.optString("url"), maxLines = 2)
        Row {
            TextButton(onClick = {
                if (watched.isNotEmpty()) connection?.call("browser.unwatch", obj("id" to watched))
                frame = null
                watched = id
                connection?.call("browser.watch", params)
            }) { Text("Watch") }
            Command(if (control) "Hand back" else "Take over",
                if (control) "browser.handBack" else "browser.takeOver", params)
            Command("Close", "browser.close", params, true)
        }
        if (watched != id && !control) return
        val live = frame?.takeIf { watched == id }
        if (live != null) {
            val bitmap = remember(live) {
                val bytes = android.util.Base64.decode(live.getString("data"), android.util.Base64.DEFAULT)
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
            }
            if (bitmap != null) androidx.compose.foundation.Image(bitmap, "Live browser",
                Modifier.fillMaxWidth().aspectRatio(bitmap.width.toFloat() / bitmap.height)
                    .pointerInput(id, control) {
                        if (control) detectTapGestures { point ->
                            connection?.call("browser.input", obj("id" to id, "kind" to "click",
                                "x" to point.x * live.getInt("width") / size.width,
                                "y" to point.y * live.getInt("height") / size.height))
                        }
                    })
        }
        if (control) {
            var text by remember(id) { mutableStateOf("") }
            OutlinedTextField(text, { text = it }, label = { Text("Browser input") })
            Row {
                TextButton(onClick = {
                    connection?.call("browser.input", obj("id" to id, "kind" to "text", "text" to text)) { text = "" }
                }) { Text("Type") }
                Command("Enter", "browser.input", obj("id" to id, "kind" to "key", "key" to "Enter"))
                for (delta in listOf(-400, 400)) Command(if (delta > 0) "Down" else "Up", "browser.input",
                    obj("id" to id, "kind" to "scroll", "deltaY" to delta))
            }
        }
    }

    private var downloadId = ""
    private var destination: android.net.Uri? = null
    private val saveFile = registerForActivityResult(ActivityResultContracts.CreateDocument("*/*")) {
        destination = it
        if (status == "Ready") download()
    }

    private fun download() {
        val uri = destination ?: return
        destination = null
        if (downloadId.isNotBlank()) connection?.download(downloadId, contentResolver, uri)
    }

    @Composable
    private fun FileActions(item: JSONObject) {
        Text(item.optString("mime") + " · " + item.optLong("size") + " bytes")
        TextButton(onClick = {
            downloadId = item.getString("id")
            saveFile.launch(item.getString("name").substringAfterLast('/'))
        }) { Text("Save file") }
    }

    private val attachments = mutableStateMapOf<String, android.net.Uri>()
    private var pickerChat = ""
    private val picker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null && pickerChat.isNotBlank()) {
            attachments[pickerChat] = uri
            draftId = java.util.UUID.randomUUID().toString()
        }
    }

    private fun send() {
        persistDrafts()
        val id = chat
        val params = obj("chatId" to id, "text" to draft, "clientMsgId" to draftId,
            "timeZone" to TimeZone.getDefault().id)
        if (callChat == chat) params.put("via", "call")
        fun submit() {
            busy = false
            act("messages.send", params) {
                if (callChat == id) speakAfter = it.getJSONObject("message").getString("id")
                attachments.remove(id)
                drafts.remove(id)
                if (chat == id) {
                    draft = ""
                    draftId = java.util.UUID.randomUUID().toString()
                }
                persistDrafts()
            }
        }
        val uri = attachments[id]
        if (uri == null) submit() else {
            busy = true
            connection?.upload(contentResolver, uri) {
                params.put("attachmentIds", org.json.JSONArray().put(it))
                submit()
            }
        }
    }

    private fun form(title: String, method: String, params: JSONObject, vararg fields: Pair<String, String>) {
        popup = {
            InputDialog(title, fields.toList(), { popup = null }) { input ->
                popup = null
                act(method, formParams(params, input))
            }
        }
    }

    @Composable
    private fun Detail(messageId: String, part: JSONObject) {
        val params = obj("messageId" to messageId)
        if (part.optBoolean("done")) {
            Text(if (part.optBoolean("declined")) "Declined" else "Completed")
            return
        }
        when (part.optString("card")) {
            "started_fresh" -> Text("Started fresh")
            "stuck" -> Command("Retry", "cards.retry", params, true)
            "browser" -> TextButton(onClick = { show(Page.Browsers) }) { Text("Open browser") }
            "skill_created" -> {
                Text(part.optString("skill"))
                TextButton(onClick = { show(Page.Skills) }) { Text("Manage skills") }
            }
            "made" -> if (part.has("made")) for (item in part.rows("made")) {
                Text(item.getString("title"))
                if (item.has("libraryId")) FileActions(obj("id" to item.getString("libraryId"), "name" to item.getString("title")))
                else TextButton(onClick = { show(Page.Spaces) }) { Text("Open Spaces") }
            }
            "settings_changed" -> part.optJSONObject("settings")?.let { settings ->
                for (change in settings.rows("changes")) Text(change.getString("key") + " → " + change.optString("to"))
                if (settings.optBoolean("undoable")) Command("Undo change", "settings.undo", params, true)
            }
            "schedule_changed" -> part.optJSONObject("schedule")?.let { schedule ->
                Text(schedule.getString("title"))
                Text(schedule.getString("prompt"))
                Text(schedule.getString("timeZone"))
                Command("Delete schedule", "schedules.delete", obj("id" to schedule.getString("id")), true)
            }
            "cookie_import" -> {
                Text("Import browser cookies on your Mac in KrewBot.")
                part.optJSONObject("cookies")?.let { Text(it.optString("reason")) }
            }
            "mac_access" -> part.optJSONObject("access")?.let { access ->
                Text("Turn on " + access.getString("kind").replaceFirstChar { it.uppercase() } + "?")
                Text("Only KrewBot on your Mac can turn on this permission.")
                Text(access.getString("reason"))
                Command("Remind me on my Mac", "mac.access", obj("messageId" to messageId, "action" to "remind"))
                Command("Check again", "mac.access", obj("messageId" to messageId, "action" to "check"))
                Command("Decline", "cards.decline", params)
            }
            "site_login" -> part.optJSONObject("siteLogin")?.let { login ->
                val site = login.getString("site")
                when {
                    login.optBoolean("borrow") -> Text("Review ongoing browser cookie access on your Mac.")
                    !login.has("profiles") -> {
                        Text("Check where you're signed in?")
                        Text("KrewBot can check your browser profiles for $site and other sites. It remembers your choice and asks before using a profile.")
                        Command("Allow", "browser.answerSiteLogin", params)
                    }
                    else -> {
                        Text("Use an existing login for $site?")
                        for (profile in login.rows("profiles")) {
                            val label = listOf("browser", "name", "email").map { profile.optString(it) }.filter { it.isNotBlank() }.joinToString(" · ")
                            Command("Use $label for $site", "browser.answerSiteLogin", obj("messageId" to messageId,
                                "browser" to profile.getString("browser"), "profile" to profile.getString("dir")), true)
                        }
                    }
                }
                if (login.optBoolean("borrow"))
                    Command("Disable cookie borrowing for all sites", "cards.decline", params, true)
                else Command(if (login.has("profiles")) "Not now" else "Don’t check", "cards.decline", params)
            }
            "browser_login" -> part.optJSONObject("login")?.let { login ->
                val site = login.getString("site")
                Text(if (login.optBoolean("newPassword")) "New password for $site" else "Sign in to $site")
                if (!login.optBoolean("newPassword")) {
                    TextButton(onClick = { form("Sign in to $site", "browser.login", params,
                        "username" to "Username", "password" to "Password") }) { Text("Sign in") }
                    if (login.has("saved")) Command("Use saved login", "browser.login",
                        obj("messageId" to messageId, "useSaved" to true), true)
                } else {
                    if (login.has("rejected")) Text(login.getString("rejected"))
                    Text("The new password will be saved in the vault once accepted. Update it separately in any other password manager.")
                    TextButton(onClick = {
                        val fields = mutableListOf("newPassword" to "New password", "confirmPassword" to "Repeat password")
                        if (login.optBoolean("current")) fields.add(0, "password" to "Current password")
                        form("Set password for $site", "browser.login", params, *fields.toTypedArray())
                    }) { Text("Set new password") }
                }
                Command("Not now", "cards.decline", params)
            }
            "secret_request" -> part.optJSONObject("secret")?.let { secret ->
                Text(secret.getString("reason"))
                val provider = secret.optString("provider", secret.optString("email", secret.getString("kind")))
                if (secret.has("servers") || secret.has("previousServers")) Text("Review custom mail servers on Mac")
                else TextButton(onClick = {
                    if (secret.optBoolean("critical")) form(provider, "secrets.submit", params,
                        "value" to "Secret", "passcode" to "Passcode")
                    else form(provider, "secrets.submit", params, "value" to "Secret")
                }) { Text("Enter securely for $provider") }
                Command("Not now", "cards.decline", params)
            }
            "setup", "model_limit", "free_limit" -> TextButton(onClick = { show(Page.Settings) }) { Text("Open settings") }
            "notice" -> Unit
            else -> Text("Continue on Mac · " + part.optString("card").replace('_', ' '))
        }
    }
}
