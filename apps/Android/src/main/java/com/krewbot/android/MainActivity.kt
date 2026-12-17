package com.krewbot.android

import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import java.util.TimeZone

class MainActivity : ComponentActivity() {
    var hosting by mutableStateOf<Hosting?>(null)
    var previewBuild by mutableStateOf(BuildConfig.DEBUG)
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
    private var sleeping by mutableStateOf(false)
    private var waitingSend by mutableStateOf("")
    private var backgrounded: Long? = null
    private var foregroundVerified = false
    private var unlocked = false
    private var lockVersion = -1
    internal var speech: AudioSession = Speech(this) { endSpeech(); warning = it }
    private var callState by mutableStateOf("")
    private var callChat by mutableStateOf("")
    private var speakAfter = ""
    private var sharedText by mutableStateOf("")
    private fun dictate() {
        val target = chat
        val auto = target == callChat
        if (auto) callState = "Listening"
        speech.listen { text ->
            if (auto && (callChat != target || draft.isNotEmpty() || target in attachments || busy)) {
                endSpeech()
                return@listen
            }
            if (target == chat && status == "Ready" && page == Page.Thread && !busy) {
                draft = (draft + " " + text).trim()
                draftId = java.util.UUID.randomUUID().toString()
                if (auto && draft.isNotBlank()) {
                    callState = "Thinking…"
                    send()
                }
            }
        }
    }
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed && status == "Ready" && page == Page.Thread) dictate()
        else {
            endSpeech()
            if (!allowed) warning = "Microphone permission denied"
        }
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
    private var media by mutableStateOf(false)
    private var librarySpaces by mutableStateOf(emptyList<JSONObject>())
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
        foregroundVerified = false
        if (sleeping) unlocked = false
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
        media = false
        librarySpaces = emptyList()
        liveTab = null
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
        if (sleeping) status = "Your Mac is asleep"
        connection = Connection(data, paired = {
            it.put("name", data.optString("name", "KrewBot"))
            vault.save(it)
            assistants = vault.names()
            connect(it)
        }, ready = {
            sleeping = false
            info = it
            if (activeServer.isBlank()) {
                activeServer = it.getString("serverId")
                if (resumeSubscription?.getString("server") != activeServer) resumeSubscription = null
                setupStep = if (!it.optBoolean("setupDone") &&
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
                sleeping = it == "Your Mac is asleep"
                status = it
                if (data.has("token") && it in listOf("Your Mac is asleep", "Can't reach KrewBot. Check Wi-Fi or Tailscale.",
                    "Disconnected. Check recent actions before retrying.", "Server closed the connection.", "Connection lost.")) {
                    if (unlocked && backgrounded == null) backgrounded = android.os.SystemClock.elapsedRealtime()
                    retry.postDelayed({ resumePairing() }, retrySeconds * 1000L)
                    retrySeconds = minOf(retrySeconds * 2, 30)
                }
            } else {
                if (callChat.isNotEmpty()) endSpeech()
                warning = it
            }
        })
        connection?.open()
    }

    private fun alert(event: JSONObject) {
        val manager = getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(NotificationChannel("activity", "Activity", NotificationManager.IMPORTANCE_DEFAULT))
        val browserAlert = if (event.optString("browserId").isBlank()) "" else java.util.UUID.randomUUID().toString()
        runCatching { vault.setBrowserAlert(activeServer, browserAlert) }.getOrElse { return }
        val target = android.content.Intent(this, MainActivity::class.java)
            .putExtra("activityNonce", browserAlert)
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
        // Only a pending intent issued by this activity can request immediate control.
        val browser = intent.getStringExtra("activityBrowser").orEmpty()
        val browserAlert = if (browser.isBlank()) "" else runCatching { vault.read()?.optString("browserAlert") }.getOrNull().orEmpty()
        if (browser.isNotBlank() && browserAlert.isNotEmpty() && intent.getStringExtra("activityNonce") == browserAlert) {
            runCatching { vault.setBrowserAlert(activeServer, "") }.getOrElse { return }
            controlBrowser(browser)
            return
        }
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
        media = false
        librarySpaces = emptyList()
        liveTab = null
        activeWork = emptyList()
        questions.clear()
        requests = emptyList()
        history = emptyList()
        older = false
        if (watched.isNotEmpty()) {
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
        foregroundVerified = true
        status = "Ready"
        if (waitingSend.isNotBlank()) {
            val queued = waitingSend
            waitingSend = ""
            if (queued == draftId && page == Page.Thread && !worker && chat !in attachments) send()
        }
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
        if (page == Page.Library) connection?.call("spaces.list") {
            if (ticket == revision) librarySpaces = it.rows("spaces")
        }
        if (page == Page.Thread && !worker) {
            connection?.call("browsers.list", obj()) { result ->
                if (ticket == revision) {
                    liveTab = result.rows("browsers").firstOrNull { it.optString("chatId") == chat }
                    val id = liveTab?.getString("id").orEmpty()
                    if (watched != id) watch(id)
                }
            }
            connection?.call("workers.list", obj()) { result ->
                if (ticket != revision) return@call
                activeWork = result.rows("workers").filter {
                    it.optString("chatId") == chat && it.optString("state") in listOf("running", "waiting")
                }
                if (activeWork.any { it.has("question") } && callChat == chat) endSpeech()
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
                }.also { if (it.isNotEmpty() && callChat == chat) endSpeech() }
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
                                message.getString("id") > speakAfter && message.getString("author") in listOf("agent", "user")
                            }?.takeUnless { it.optString("status") == "streaming" }?.let { reply ->
                                speakAfter = ""
                                val spoken = reply.rows("parts").filter { it.optString("type") == "text" }
                                    .joinToString(" ") { it.optString("text") }
                                if (reply.optString("author") != "agent" || reply.optString("status") != "complete" || spoken.isBlank()) {
                                    endSpeech()
                                    warning = "Call ended. Check the chat for details."
                                    return@let
                                }
                                callState = "Speaking"
                                speech.read(spoken) {
                                    if (callChat == chat && page == Page.Thread && status == "Ready") dictate()
                                }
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

    private fun switch(id: String?, forget: Boolean = false, reset: Boolean = false) {
        subscription?.let { connection?.call("settings.signIn.cancel", obj("id" to it.id)) }
        subscription = null
        resumeSubscription = null
        if (!forget) persistDrafts()
        disconnect()
        unlocked = false
        backgrounded = null
        getSystemService(NotificationManager::class.java).cancelAll()
        activeServer = ""
        sleeping = false
        waitingSend = ""
        foregroundVerified = false
        worker = false
        archived = false
        link = ""
        if (reset) {
            incoming = null
            intent.replaceExtras(null as Bundle?)
            usage.edit().clear().apply()
            vault.reset()
        } else if (forget) vault.forget() else vault.select(id)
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
        var menu by remember(status) { mutableStateOf(false) }
        val focus = androidx.compose.ui.platform.LocalFocusManager.current
        Column(Modifier.fillMaxSize().testTag("phone").pointerInput(status) {
            if (status == "Ready") {
                var drag = 0f
                var edge = false
                detectHorizontalDragGestures(onDragStart = { edge = it.x < 36.dp.toPx(); drag = 0f },
                    onDragEnd = { if (edge && drag > 64.dp.toPx()) { focus.clearFocus(); menu = true } }
                ) { _, delta -> drag += delta }
            }
        }.safeDrawingPadding().imePadding().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                if (status == "Ready" && page == Page.Thread) {
                    var panel by remember { mutableStateOf(false) }
                    Box(Modifier.weight(1f)) {
                        TextButton(onClick = { focus.clearFocus(); panel = true }, modifier = Modifier.testTag("assistant")) {
                            Text(info.optString("assistantName") + " ▾", maxLines = 1, style = MaterialTheme.typography.titleLarge)
                        }
                        DropdownMenu(expanded = panel, onDismissRequest = { panel = false }) {
                            for (choice in listOf(Page.Schedules, Page.Requests, Page.Browsers, Page.Devices, Page.Settings))
                                DropdownMenuItem(text = { Text(choice.label) }, onClick = { panel = false; show(choice) })
                        }
                    }
                } else Text("KrewBot", style = MaterialTheme.typography.headlineMedium)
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
                    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
                    Row {
                        Box {
                            TextButton(onClick = { focus.clearFocus(); menu = true }) { Text("Menu") }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                Page.entries.dropLast(1).filter { p ->
                                    p != Page.Browsers && (p != Page.Friends || (info.has("alpha") && info.rows("alpha").any {
                                        it.optString("id") == "friends" && it.optBoolean("enabled")
                                    }))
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
                            else if (callChat != chat) TextButton(enabled = !busy, onClick = {
                                if (speech.listening) speech.close()
                                else microphone.launch(android.Manifest.permission.RECORD_AUDIO)
                            }) { Text(if (speech.listening) "Stop" else "Dictate") }
                            if (!worker && feature("voiceCalls"))
                                TextButton(enabled = callChat == chat || (!busy && draft.isEmpty() && chat !in attachments && !speech.listening),
                                    onClick = {
                                        if (callChat == chat) endSpeech()
                                        else prompt("Start voice call? Speech sends automatically and replies play aloud until you end the call.") {
                                            callChat = chat
                                            callState = "Starting call"
                                            microphone.launch(android.Manifest.permission.RECORD_AUDIO)
                                        }
                                    }) {
                                    Text(if (callChat == chat) "End voice" else "Voice")
                                }
                        }
                        if (callChat == chat) Text(callState)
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
                    if (page == Page.Browsers && !loading) Text(when (rows.size) {
                        0 -> "Nothing open"
                        1 -> "1 browser session"
                        else -> "${rows.size} browser sessions"
                    })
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
                    if (page == Page.Library) Row {
                        for (choice in listOf(false, true)) FilterChip(selected = media == choice, onClick = { media = choice },
                            label = { Text(if (choice) "Media" else "Files") })
                    }
                    if (page == Page.Connections) Row {
                        TextButton(onClick = { show(Page.Connectors) }) { Text("Apps") }
                        TextButton(onClick = { connection?.call("apps.directory") {
                            if (page == Page.Connections) directory(it.rows("apps"))
                        } }) { Text("All apps") }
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
                        val snoozed = if (page == Page.Tasks) rows.filter { it.optLong("snoozedUntil") > System.currentTimeMillis() } else emptyList()
                        var expanded by remember { mutableStateOf(false) }
                        LazyColumn(Modifier.weight(1f), state = listState, reverseLayout = page == Page.Thread,
                            verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (page == Page.Thread && liveTab != null) item {
                                liveTab?.let { Column { BrowserControls(it) } }
                            }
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
                                        Command("Stop work in this chat", "workers.stop", obj("id" to work.getString("id")), true)
                                        TextButton(onClick = { openChat(work.getString("id"), true) }) { Text("View work log") }
                                    }
                                }
                            }
                            if (rows.isEmpty() && activeWork.isEmpty() && requests.isEmpty() && !loading) item { Text("Nothing here yet") }
                            if (page == Page.Library && !media) items(librarySpaces) { entry ->
                                TextButton(onClick = { connection?.call("spaces.get", obj("name" to entry.getString("name"))) {
                                    if (page == Page.Library) space = it
                                } }) { Text(entry.getString("title")) }
                            }
                            if (snoozed.isNotEmpty()) item {
                                TextButton(onClick = { expanded = !expanded }) { Text("Snoozed (" + snoozed.size + ")") }
                            }
                            items(when (page) {
                                Page.Tasks -> if (expanded) rows else rows.filterNot { it in snoozed }
                                Page.Thread -> rows.asReversed()
                                Page.Library -> rows.filter { (it.optString("kind") == "image" || it.optString("mime").startsWith("video/")) == media }
                                else -> rows
                            }) { row ->
                                key(row.optString("id", row.optString("name"))) { RowCard(row) }
                            }
                            if (page == Page.Thread && older) item {
                                TextButton(enabled = !loading, onClick = { olderMessages() }) { Text("Earlier messages") }
                            }
                        }
                    }
                    if (page == Page.Thread && !worker) {
                        if (callChat != chat) Row {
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
                    if (sleeping && foregroundVerified && unlocked && page == Page.Thread && !worker && chat !in attachments) {
                        if (waitingSend.isEmpty()) {
                            OutlinedTextField(draft, { draft = it; draftId = java.util.UUID.randomUUID().toString() },
                                label = { Text("Message") })
                            Button(enabled = draft.isNotBlank(), onClick = {
                                persistDrafts()
                                waitingSend = draftId
                            }) { Text("Send when awake") }
                        } else {
                            Text("Waiting for your Mac")
                            TextButton(onClick = { waitingSend = "" }) { Text("Keep as draft") }
                        }
                        var devices by remember { mutableStateOf(false) }
                        TextButton(onClick = { devices = true }) { Text("Devices") }
                        if (devices) AlertDialog(onDismissRequest = { devices = false }, title = { Text("Devices") },
                            text = { Text("Asleep") }, confirmButton = {
                                TextButton(onClick = { devices = false }) { Text("Back to chat") }
                            })
                    }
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
                UsagePreference()
                val shared = info.optBoolean("shareConversations")
                Text(if (shared) "Conversation sharing is on." else "Conversation sharing is off.")
                TextButton(onClick = {
                    prompt(if (shared) "Stop sharing conversations with the KrewBot team?"
                        else "Let the KrewBot team review conversations to improve the product? Redaction can miss sensitive details.") {
                        act("settings.setShareConversations", obj("enabled" to !shared)) { info = it.getJSONObject("info") }
                    }
                }) { Text(if (shared) "Stop sharing" else "Share conversations") }
                TextButton(onClick = { prompt("Use OpenCode free?") {
                    act("settings.setModel", obj("provider" to "opencode-free")) { setupStep = 0; show(Page.Settings) }
                } }) { Text("Use OpenCode free") }
                Button(enabled = !busy, onClick = { setupStep = 0; show(Page.Settings) }) { Text("Choose a model") }
                TextButton(onClick = { setupStep = 1 }) { Text("Back") }
            }
            TextButton(enabled = !busy, onClick = { setupStep = 0; show(Page.Chats) }) { Text("Set up later") }
        }
    }

    @Composable
    private fun PairForm() {
        val store = hosting
        if (store == null) DirectPair()
        else HostingScreen(store, false, { raw ->
            val data = pairing(raw)
            require(vault.accepts(data))
            connect(data)
        }) { DirectPair() }
        if (BuildConfig.DEBUG && previewBuild) ResetDevice { switch(null, true, true) }
    }

    @Composable
    private fun DirectPair() {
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
                        var details by remember(id) { mutableStateOf(false) }
                        var snooze by remember(id) { mutableStateOf(false) }
                        if (row.optString("state") == "done" && android.text.format.DateUtils.isToday(row.optLong("closedAt"))) Text("Closed today")
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium,
                            modifier = Modifier.fillMaxWidth().combinedClickable(onClick = { details = true }, onLongClick = { snooze = true }))
                        if (snooze) AlertDialog(onDismissRequest = { snooze = false }, title = { Text("Snooze") },
                            text = { Column {
                                for ((days, label) in listOf(1 to "Tomorrow", 7 to "Next week")) TextButton(onClick = {
                                    snooze = false
                                    val until = java.util.Calendar.getInstance().apply { add(java.util.Calendar.DAY_OF_MONTH, days) }
                                    act("tracking.snooze", obj("id" to id, "until" to until.timeInMillis))
                                }) { Text(label) }
                            } }, confirmButton = { TextButton(onClick = { snooze = false }) { Text("Cancel") } })
                        if (details) {
                            val closed = row.optString("state") == "done"
                            AlertDialog(onDismissRequest = { details = false }, title = { Text(row.getString("title")) },
                                text = {
                                    Column {
                                        Text(row.optString("status"))
                                        Text(row.optString("sourceLabel", "From the chat"))
                                        Source(row)
                                        TextButton(onClick = { details = false; openChat(row.getString("chatId")) }) { Text("Open in chat") }
                                        TextButton(modifier = Modifier.testTag("detailDone"), enabled = !busy, onClick = {
                                            act("tracking.setDone", obj("id" to id, "done" to !closed))
                                        }) { Text(if (closed) "Mark not done" else "Mark done") }
                                    }
                                }, confirmButton = { TextButton(onClick = { details = false }) { Text("Close") } })
                        }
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
                        var options by remember(id) { mutableStateOf(false) }
                        var swiped by remember(id) { mutableStateOf(false) }
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium,
                            modifier = Modifier.fillMaxWidth().pointerInput(id) {
                                detectTapGestures(onLongPress = { options = true })
                            }.pointerInput(id) {
                                var dx = 0f
                                detectHorizontalDragGestures(onDragStart = { dx = 0f },
                                    onDragEnd = { if (dx < -48.dp.toPx()) swiped = true }
                                ) { _, delta -> dx += delta }
                            })
                        val source = when {
                            row.optString("sourceType") == "gmail" || row.optString("sourceUrl").startsWith("https://mail.google.com/") -> "Gmail"
                            else -> row.optString("sourceType").replaceFirstChar { it.uppercase() }
                        }
                        val label = row.optString("sourceLabel", android.net.Uri.parse(row.optString("sourceUrl")).host.orEmpty())
                        Text(if (label.startsWith("$source · ")) label else listOf(source, label).filter { it.isNotBlank() }.joinToString(" · "))
                        if (android.text.format.DateUtils.isToday(row.optLong("createdAt"))) Text("Today")
                        if (swiped) TextButton(onClick = { act("feed.hide", obj("id" to id)) }) { Text("Hide") }
                        if (options) AlertDialog(onDismissRequest = { options = false },
                            title = { Text(row.getString("title")) },
                            text = { Column {
                                if (row.has("searchQuery")) Text("Found by searching “" + row.getString("searchQuery") + "”")
                                TextButton(onClick = {
                                    options = false
                                    sharedText = listOf(row.getString("title"), row.getString("body"), row.optString("sourceUrl")).joinToString("\n").trim()
                                    show(Page.Chats)
                                }) { Text("Open in chat") }
                                Command("Hide", "feed.hide", obj("id" to id))
                                Command("Less like this", "feed.lessLikeThis", obj("id" to id))
                                Command("Add to To-do", "feed.track", obj("id" to id))
                            } }, confirmButton = { TextButton(onClick = { options = false }) { Text("Close") } })
                        Text(row.optString("body"))
                        Source(row)
                        TextButton(onClick = { options = true }) { Text("Post actions") }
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
        if (title.isNotBlank() && page !in listOf(Page.Library, Page.Connectors)) Text(title, style = MaterialTheme.typography.titleMedium)
        when (page) {
            Page.Settings -> {
                Text(row.getString("assistantName"), style = MaterialTheme.typography.headlineSmall)
                hosting?.let { HostingScreen(it, true, { raw -> link = raw }) {} }
                if (BuildConfig.DEBUG && previewBuild) ResetDevice { switch(null, true, true) }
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
                UsagePreference()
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
                row.optJSONObject("localModel")?.let { local ->
                    LocalModels(local, model) { method, params ->
                        prompt("Apply these Mac model settings? The Mac may download a model.") { act(method, params) }
                    }
                }
                if (model.optString("provider") != "mac-local") ModelChoices(model)
                TextButton(onClick = {
                    form("Connect Claude", "settings.setModel", obj("provider" to "claude-subscription"), "token" to "Paste a token")
                }) { Text("Use a Claude token") }
                fun apiKey(provider: String) {
                    form("Use $provider", "settings.setModel", obj("provider" to provider), "token" to "API key", "model" to "Model ID")
                }
                TextButton(onClick = { apiKey("google") }) { Text("Gemini") }
                TextButton(onClick = {
                    popup = {
                        var query by remember { mutableStateOf("") }
                        AlertDialog(onDismissRequest = { popup = null }, title = { Text("More providers") }, text = {
                            Column {
                                OutlinedTextField(query, { query = it }, label = { Text("Search providers") })
                                for (provider in listOf("anthropic", "openai", "openrouter").filter { it.contains(query, true) }) {
                                    TextButton(onClick = { apiKey(provider) }) { Text("Use $provider") }
                                }
                            }
                        }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Back") } })
                    }
                }) { Text("More providers") }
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
                if (row.optString("mime").startsWith("text/") || name.endsWith(".md") || name.endsWith(".txt"))
                    TextButton(onClick = { connection?.preview(id) { value ->
                        if (page == Page.Library) popup = {
                            AlertDialog(onDismissRequest = { popup = null }, title = { Text(name) },
                                text = { Text(value, Modifier.verticalScroll(rememberScrollState())) },
                                confirmButton = { TextButton(onClick = { popup = null }) { Text("Close") } })
                        }
                    } }) { Text(name) }
                else Text(name)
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
                if (row.optBoolean("usesAccounts")) TextButton(onClick = {
                    popup = {
                        AlertDialog(onDismissRequest = { popup = null }, title = { Text(name) },
                            text = { Column(Modifier.verticalScroll(rememberScrollState())) {
                                Text("You can give read-only or read and write access")
                                for (account in row.rows("accounts")) Text(account.getString("email"))
                                for (permission in row.rows("permissions"))
                                    Text(permission.getString("title") + " · " + permission.getString("value"))
                            } }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Back") } })
                    }
                }) { Text("Mail details") }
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
                TextButton(onClick = {
                    popup = {
                        AlertDialog(onDismissRequest = { popup = null }, title = { Text(name) },
                            text = { Column {
                                Text(row.optString("url"))
                                Text(row.optString("status"))
                                TextButton(onClick = { prompt("Remove $name?") { act("connectors.remove", params) } }) { Text("Remove app") }
                            } }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Back") } })
                    }
                }) { Text(name) }
                if (row.optString("status") == "error") Text("Couldn't connect just now")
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

    private var liveTab by mutableStateOf<JSONObject?>(null)
    private var watched by mutableStateOf("")
    private var frame by mutableStateOf<JSONObject?>(null)

    private fun watch(id: String) {
        if (watched.isNotEmpty()) connection?.call("browser.unwatch", obj("id" to watched))
        frame = null
        watched = id
        if (id.isNotBlank()) connection?.call("browser.watch", obj("id" to id))
    }

    private fun controlBrowser(id: String) {
        connection?.call("browser.takeOver", obj("id" to id)) {
            show(Page.Browsers)
            watch(id)
        }
    }

    @Composable
    private fun BrowserControls(row: JSONObject) {
        val id = row.getString("id")
        val params = obj("id" to id)
        val control = row.optBoolean("takenOver")
        var edit by remember(id, control) { mutableStateOf(false) }
        val clipboard = getSystemService(android.content.ClipboardManager::class.java)
        val focus = remember { androidx.compose.ui.focus.FocusRequester() }
        val manager = androidx.compose.ui.platform.LocalFocusManager.current
        if (page == Page.Thread && row.has("title")) Text(row.optString("title"), maxLines = 1)
        Text(row.optString("url"), maxLines = 2)
        Row {
            TextButton(onClick = { watch(id) }) { Text("Watch") }
            if (control) Command("Hand back", "browser.handBack", params)
            else TextButton(onClick = {
                if (watched != id) watch(id)
                act("browser.takeOver", params)
            }) { Text("Take over") }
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
                        fun input(kind: String, point: androidx.compose.ui.geometry.Offset) {
                            connection?.call("browser.input", obj("id" to id, "kind" to kind,
                                "x" to point.x * live.getInt("width") / size.width,
                                "y" to point.y * live.getInt("height") / size.height)) { response ->
                                if (watched == id) {
                                    edit = response.optBoolean("selected") || response.optBoolean("typing")
                                    if (response.optBoolean("typing")) runCatching { focus.requestFocus() }
                                    else manager.clearFocus()
                                }
                            }
                        }
                        if (control) detectTapGestures(onLongPress = { input("word", it) }, onTap = { input("click", it) })
                    })
        }
        if (control) {
            if (page == Page.Browsers) TextButton(onClick = { openChat(row.getString("chatId")) }) {
                Text("Return to chat")
            }
            var text by remember(id) { mutableStateOf("") }
            if (edit) Row {
                TextButton(onClick = {
                    connection?.call("browser.input", obj("id" to id, "kind" to "copy")) {
                        if (watched == id && it.has("copied")) {
                            val clip = android.content.ClipData.newPlainText("Browser", it.getString("copied"))
                            clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
                            clipboard.setPrimaryClip(clip)
                        }
                    }
                }) { Text("Copy") }
                TextButton(onClick = {
                    val value = clipboard.primaryClip?.getItemAt(0)?.text?.toString().orEmpty()
                    if (value.length in 1..5000) connection?.call("browser.input", obj("id" to id, "kind" to "paste", "text" to value))
                    else warning = "Paste up to 5,000 characters of text."
                }) { Text("Paste") }
            }
            OutlinedTextField(text, { text = it.take(5000) }, Modifier.focusRequester(focus), label = { Text("Browser input") })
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

    private val usage by lazy { getSharedPreferences("usage", MODE_PRIVATE) }

    @Composable
    private fun UsagePreference() {
        var enabled by remember { mutableStateOf(usage.getBoolean("enabled", true)) }
        Text("Only this device counts sent messages. Turning this off clears the count.")
        TextButton(onClick = {
            enabled = !enabled
            usage.edit().clear().putBoolean("enabled", enabled).apply()
        }) { Text(if (enabled) "Local usage count on" else "Local usage count off") }
        if (enabled) Text("Messages sent on this device: " + usage.getInt("sent", 0))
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
                if (usage.getBoolean("enabled", true))
                    usage.edit().putInt("sent", usage.getInt("sent", 0) + 1).apply()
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

    private fun directory(apps: List<JSONObject>) {
        popup = {
            AlertDialog(onDismissRequest = { popup = null }, title = { Text("Your apps") },
                text = {
                    var query by remember { mutableStateOf("") }
                    LazyColumn {
                        item { OutlinedTextField(query, { query = it }, label = { Text("Search apps") }) }
                        item { Text("Most popular", style = MaterialTheme.typography.titleMedium) }
                        items(if (query.isBlank()) apps.take(8) else emptyList()) { app -> Text(app.getString("name")) }
                        item { Text("All apps", style = MaterialTheme.typography.titleMedium) }
                        items(apps.filter { it.getString("name").contains(query, true) }.sortedBy { it.getString("name") }) { app ->
                            Text(app.getString("name"))
                            Text(app.getString("description"))
                        }
                        item { TextButton(onClick = {
                            form("Composio", "apps.setComposioKey", obj(), "key" to "Composio API key")
                        }) { Text("Use a Composio key instead") } }
                    }
                }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Back") } })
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
            "browser" -> part.optJSONObject("browser")?.let {
                Text("I need you in the browser")
                Text(it.optString("reason"))
                TextButton(onClick = { controlBrowser(it.getString("id")) }) { Text("Open browser") }
            }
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
                TextButton(onClick = {
                    form("Add " + site.replace(".", "-"), "vault.set", obj("kind" to "login", "site" to site),
                        "name" to "Entry name", "username" to "Username", "password" to "Password")
                }) { Text("Add this login to the vault") }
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
