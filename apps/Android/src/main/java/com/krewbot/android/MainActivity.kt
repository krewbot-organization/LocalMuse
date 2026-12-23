package com.krewbot.android

import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.onClick
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import android.app.Notification
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.Alignment
import androidx.compose.foundation.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject
import java.util.TimeZone

class MainActivity : ComponentActivity() {
    var hosting by mutableStateOf<Hosting?>(null)
    /** Null in a build without Sign in with Google. */
    var account by mutableStateOf<KrewBotAccount?>(null)
    private var privateServers by mutableStateOf<PrivateServers?>(null)
    private var signingIn by mutableStateOf(false)
    var previewBuild by mutableStateOf(BuildConfig.DEBUG)
    private val vault by lazy { Vault(this) }
    private var connection: Connection? = null
    private var status by mutableStateOf("Connecting")
    private var warning by mutableStateOf("")
    private var page by mutableStateOf(Page.Chats)
    private var rows by mutableStateOf(listOf<JSONObject>())
    private var chat = ""
    private var initialChat = true
    private var worker = false
    private var thisDevice = ""
    private var guest by mutableStateOf(false)
    private val counts = mutableStateMapOf<Page, Int>()
    private var waiting by mutableIntStateOf(0)
    private fun badges() {
        connection?.call("tracking.list") { result ->
            counts[Page.Tasks] = result.rows("items").count { it.optString("state")=="open" && it.optLong("snoozedUntil")<=System.currentTimeMillis() }
        }
        connection?.call("chats.list") { result -> counts[Page.Thread] = result.rows("chats").sumOf { it.optInt("unreadCount") } }
        connection?.call("approvals.list", obj("status" to "pending")) { waiting = it.rows("approvals").size }
    }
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
    private var muted by mutableStateOf(false)
    private var callText by mutableStateOf("")
    private var speakAfter = ""
    private var sharedText by mutableStateOf("")
    private fun dictate() {
        val target = chat
        val auto = target == callChat
        if(auto && requests.isNotEmpty()) {
            pauseForApproval()
            return
        }
        if(auto && muted) { callState="Muted"; return }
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
                    callText=text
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
    private fun pauseForApproval() {
        speech.close()
        speakAfter=""
        callState="Waiting for approval"
    }

    private fun endSpeech() {
        speech.close()
        muted=false
        callText=""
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
    private var fileDraft by mutableStateOf<FileDraft?>(null)
    private var activeServer = ""
    private var assistants by mutableStateOf<Map<String,String>>(emptyMap(), referentialEqualityPolicy())
    private var assistantColors by mutableStateOf<Map<String,String>>(emptyMap())

    private fun saveAssistantOrder(ids:List<String>):Boolean = runCatching {
        vault.reorder(ids)
        assistants=ids.associateWith { assistants.getValue(it) }
        true
    }.getOrDefault(false)
    private val drafts = mutableMapOf<String, Pair<String,String>>()
    private var search by mutableStateOf("")
    private var archived by mutableStateOf(false)
    private var older by mutableStateOf(false)
    private var section by mutableStateOf("Files")
    private var librarySpaces by mutableStateOf(emptyList<JSONObject>())
    private var activeWork by mutableStateOf(emptyList<JSONObject>())
    private val questions = mutableStateMapOf<String, JSONObject>()
    private var requests by mutableStateOf(emptyList<JSONObject>())
    private var receipts by mutableStateOf(emptyMap<Int, JSONObject>())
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
        usage.edit().remove("sent").apply()
        if (savedInstanceState == null) asking = intent.action == ASK
        resumeSubscription = savedInstanceState?.getBundle("subscription")
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        account = KrewBotAccount.shared(this, googleSheet(this, BuildConfig.GOOGLE_WEB_CLIENT_ID))
        use(PrivateServers.shared(this, account), account)
        hosting = StripeStore.shared(this, account)
        if (savedInstanceState == null) hosting?.checkout?.returned(intent.dataString)
        setContent {
            val dark = when (info.optJSONObject("appearance")?.optString("theme")) {
                "dark" -> true
                "light" -> false
                else -> isSystemInDarkTheme()
            }
            SideEffect {
                if (android.os.Build.VERSION.SDK_INT >= 30) {
                    val light = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                    window.insetsController?.setSystemBarsAppearance(if(dark) 0 else light,light)
                }
            }
            MuseTheme(dark) {
                Surface(color = MaterialTheme.colorScheme.background) { Screen() }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        account?.resume()
        // A camera activity may have stopped this activity. Only the add form is
        // public here. Cancel re-verifies the original session before showing it.
        if (addingAssistant) {
            status="Pair"
            pairFormOpen=true
            return
        }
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

    fun use(servers: PrivateServers, person: KrewBotAccount?) {
        account = person
        privateServers = servers
        person?.onLeft = ::leftAccount
    }

    /** An assistant from the account came to this phone. With none open, the one used last opens. */
    private fun assistantJoined() {
        if (status != "Pair" || pairFormOpen || addingAssistant) {
            assistants = vault.names()
            return
        }
        val here = vault.privateServers()
        val last = account?.status?.assistants.orEmpty().filter { it.aid in here }.maxByOrNull { it.lastUsedAt } ?: return
        // The one just bought opens by itself here, so nothing is left to say about it.
        if (hosting?.checkout?.phase is Checkout.Phase.Ready) hosting?.checkout?.leave()
        switch(here.getValue(last.aid))
    }

    /** Its private servers leave this phone with the account. Assistants paired with a code stay. */
    private fun leftAccount(oh: String) {
        privateServers?.join?.reset()
        hosting?.checkout?.reset()
        val open = runCatching { vault.read() }.getOrNull()?.optString("serverId")
        val gone = runCatching { vault.leaveAccount(oh) }.getOrElse { return }
        if (open in gone) switch(vault.names().keys.firstOrNull()) else assistants = vault.names()
    }

    private fun persistDrafts() {
        if (activeServer.isBlank()) return
        drafts[chat] = draft to draftId
        runCatching { vault.drafts(activeServer, drafts) }.onFailure { warning = "Couldn't save drafts" }
    }

    override fun onStop() {
        persistDrafts()
        asking = false
        pendingAsk = null
        foregroundVerified = false
        if (sleeping) unlocked = false
        if (unlocked && backgrounded == null) backgrounded = android.os.SystemClock.elapsedRealtime()
        disconnect()
        confirmForget = false
        hosting?.checkout?.wentBehind()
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
        section = "Files"
        librarySpaces = emptyList()
        liveTabs = emptyList()
        activeWork = emptyList()
        questions.clear()
        requests = emptyList()
        receipts = emptyMap()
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
        connection = Connection(data, relay = privateServers?.client, automatic = retrySeconds > 1,
            renewed = { pass -> runCatching { vault.renew(data.getString("serverId"), pass) } }, paired = {
            it.put("name", data.optString("name", "KrewBot"))
            vault.save(it)
            assistants = vault.names()
            connect(it)
        }, ready = {
            sleeping = false
            info = it
            val server = it.getString("serverId")
            val color = it.optJSONObject("appearance")?.optString("avatarColor").orEmpty()
            val title = it.optString("assistantName").ifBlank { assistants[server] ?: "KrewBot" }
            runCatching {
                vault.updateAppearance(server,title,color)
                assistants = vault.names()
                assistantColors = vault.colors()
            }.onFailure { warning = "Couldn’t update the saved assistant details." }
            guest = data.optBoolean("guest")
            thisDevice = data.optString("deviceId")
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
                if (type.substringBefore('.') in listOf("tracking","approval","chat")) badges()
                if (type == "server.updated") {
                    info = event.getJSONObject("info")
                    if (page == Page.Settings) rows = listOf(info)
                    if (callChat.isNotEmpty() && !feature("voiceCalls")) endSpeech()
                    if (page == Page.Friends && !feature("friends")) show(Page.Chats)
                }
                if (type == "message.upserted") updateLoadedMessage(event.getJSONObject("message"))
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
                val relayed = connection?.relayError
                disconnect()
                sleeping = it == "Your Mac is asleep"
                status = it
                if (relayed?.terminal == false || (data.has("token") || data.has("relay")) && it in listOf("Your Mac is asleep", "Can't reach KrewBot. Check Wi-Fi or Tailscale.",
                    "Disconnected. Check recent actions before retrying.", "Server closed the connection.", "Connection lost.")) {
                    if (unlocked && backgrounded == null) backgrounded = android.os.SystemClock.elapsedRealtime()
                    if (relayed?.slow == true) retrySeconds = SLOW_RETRY_SECONDS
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

    // After onNewIntent, which brings Stripe's answer when there is one.
    override fun onResume() {
        super.onResume()
        hosting?.checkout?.cameBack()
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        // Its link is only for the purchase. Nothing else reads it.
        if (StripeReturn.read(intent.dataString) != null) {
            hosting?.checkout?.returned(intent.dataString)
            return
        }
        if (intent.action == ASK) {
            asking = true
            return
        }
        incoming = intent
        if (status == "Ready") route()
    }

    private val ASK = "com.krewbot.android.ASK"
    private val SLOW_RETRY_SECONDS = 120
    private var asking by mutableStateOf(false)
    private var pendingAsk by mutableStateOf<Pair<String,String>?>(null)

    // A launcher intent may open only a blank form. Never trust question text
    // supplied by another app. The user submits locally to the active assistant.
    @Composable
    private fun AskShortcut() {
        if (asking && (status == "Ready" || status == "Locked")) {
            var question by remember { mutableStateOf("") }
            AlertDialog(onDismissRequest = { asking=false }, title = { Text("Ask KrewBot") },
                text = { Column {
                    OutlinedTextField(question, { question=it.take(4000) }, label={ Text("Question") })
                    Text("Send to the main chat of the current assistant after unlocking.",
                        style=MaterialTheme.typography.bodySmall)
                } },
                confirmButton = {
                    Button(enabled=question.isNotBlank() && pendingAsk == null, onClick={
                        pendingAsk = activeServer to question.trim()
                        asking = false
                    }) { Text("Ask") }
                }, dismissButton = { TextButton(onClick={ asking=false }) { Text("Cancel") } })
        }
        if (status == "Ready" && !busy && pendingAsk != null) LaunchedEffect(pendingAsk) {
            val request = pendingAsk ?: return@LaunchedEffect
            if (!unlocked || !foregroundVerified || status != "Ready" || busy) return@LaunchedEffect
            pendingAsk = null
            if (activeServer != request.first) return@LaunchedEffect
            val current = connection ?: return@LaunchedEffect
            busy = true
            current.call("chats.list") { list ->
                busy = false
                if (connection !== current || !unlocked || !foregroundVerified || status != "Ready" ||
                    activeServer != request.first) return@call
                val main = list.rows("chats").firstOrNull { it.optString("kind") == "main" }
                if (main == null) { warning="Main chat unavailable"; return@call }
                val id = main.getString("id")
                openChat(id)
                act("messages.send", obj("chatId" to id, "text" to request.second,
                    "clientMsgId" to java.util.UUID.randomUUID().toString(),
                    "timeZone" to TimeZone.getDefault().id))
            }
        }
    }

    private var incoming by mutableStateOf<android.content.Intent?>(null)

    private fun route() {
        val intent = incoming ?: this.intent
        if (busy && !intent.getStringExtra("activityBrowser").isNullOrBlank()) {
            incoming = intent
            return
        }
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

    private var panelOrigin by mutableStateOf<Page?>(null)
    private var settingsOrigin = Page.Chats
    private var category by mutableStateOf("")
    private var navigation = 0L
    private fun show(target: Page) {
        if (target !in panelPages) panelOrigin = null
        if (target == Page.Settings && page != Page.Settings) settingsOrigin = page
        if (page != target) category = ""
        navigation++
        if (page == Page.Feed && target != page && rows.isNotEmpty()) connection?.call("feed.markSeen")
        section = "Files"
        librarySpaces = emptyList()
        liveTabs = emptyList()
        activeWork = emptyList()
        questions.clear()
        requests = emptyList()
        receipts = emptyMap()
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
            category = "Model"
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
        badges()
        if (initialChat) {
            initialChat = false
            if (page == Page.Chats && setupStep == 0 && incoming == null && intent.action != android.content.Intent.ACTION_SEND && !intent.hasExtra("activityChat")) {
                connection?.call("chats.list") { list ->
                    if (page == Page.Chats && chat.isBlank()) list.rows("chats").firstOrNull { it.optString("kind") == "main" }?.let { openChat(it.getString("id")) }
                }
            }
        }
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
        if (page == Page.Memory) { loading = false; return }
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
        if (page == Page.Schedules) connection?.call("workers.list") { result ->
            if (ticket == revision) activeWork = result.rows("workers").filter { it.has("scheduleId") }
        }
        if (page == Page.Library) connection?.call("spaces.list") {
            if (ticket == revision) librarySpaces = it.rows("spaces")
        }
        if (page == Page.Thread && !worker) {
            connection?.call("browsers.list", obj()) { result ->
                if (ticket == revision) {
                    liveTabs = result.rows("browsers").filter { it.optString("chatId") == chat }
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
                }
                if(ticket == revision && callChat == chat) {
                    if(requests.isNotEmpty()) pauseForApproval()
                    else if(callState=="Waiting for approval" && !busy && foregroundVerified && unlocked) dictate()
                }
            }
        }
        connection?.call(page.method, params) {
            if (revision == ticket) {
                rows = when (page) {
                    Page.Settings -> listOf(it)
                    Page.Devices -> it.rows(page.key).filterNot { device -> device.optBoolean("isHost") }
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
                                callText=spoken
                                callState = "Speaking"
                                speech.read(spoken) {
                                    if (callChat == chat && page == Page.Thread && status == "Ready") dictate()
                                }
                            }
                        }
                        mergeMessages(history, recent)
                    }
                    else -> it.rows(page.key)
                }
                loading = false
                if (page == Page.Thread && !worker) loadReceipts(ticket)
            }
        }
    }

    // The history RPC covers only the newest 500 approvals. Never use it for
    // deciding which actions are pending or whether a voice call should pause.
    private fun loadReceipts(ticket: Int) {
        val ids = rows.asSequence().flatMap { it.rows("parts") }
            .filter { it.optString("type") == "tool" && !it.isNull("approvalId") }
            .map { it.getInt("approvalId") }.toSet()
        if (ids.isEmpty()) {
            receipts = emptyMap()
            return
        }
        if (ids.all { receipts[it]?.optString("status") in setOf("used", "rejected", "expired") }) return
        connection?.call("approvals.list", failure = { /* History is optional. */ }) { result ->
            if (revision == ticket) {
                receipts = result.rows("approvals").filter {
                    it.optString("chatId") == chat && it.optInt("id") in ids &&
                        it.optString("status") in setOf("approved", "used", "rejected", "expired")
                }.associateBy { it.getInt("id") }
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

    private fun updateLoadedMessage(message: JSONObject) {
        if (page != Page.Thread || message.optString("chatId") != chat) return
        history = replaceLoadedMessage(history, message)
        rows = replaceLoadedMessage(rows, message)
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
                if (!worker) loadReceipts(ticket)
            }
        }
    }

    private fun quotePost(post: JSONObject) {
        val source = listOf(post.optString("sourceLabel"),post.optString("sourceUrl")).filter { it.isNotBlank() }.joinToString(" · ")
        val quote = listOf(post.getString("title"),post.getString("body"),source).filter { it.isNotBlank() }
            .flatMap { it.lines() }.joinToString("\n") { "> $it" } + "\n\n"
        val ticket=navigation
        connection?.call("chats.list") { result ->
            if(page!=Page.Feed || ticket!=navigation) return@call
            val main=result.rows("chats").find { it.optString("kind")=="main" } ?: return@call
            openChat(main.getString("id"))
            draft=quote+draft
            draftId=java.util.UUID.randomUUID().toString()
            persistDrafts()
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

    @Composable
    private fun InviteDevice() {
        var confirm by remember { mutableStateOf(false) }
        var copied by remember { mutableStateOf(false) }
        val session=connection
        val device=thisDevice
        val present=remember(session,device) { mutableStateOf(true) }
        DisposableEffect(present) { onDispose { present.value=false } }
        LaunchedEffect(copied) { if(copied) { kotlinx.coroutines.delay(2000); copied=false } }
        Box(Modifier.fillMaxWidth(),contentAlignment=Alignment.Center) {
        Button(enabled=!busy && !copied,onClick={confirm=true},modifier=Modifier.heightIn(min=44.dp)) {
            Glyph("Link",scheme.onPrimary)
            Spacer(Modifier.width(8.dp))
            Text(if(copied) "Link copied" else "Copy pairing link")
        }
        }
        if(confirm) AlertDialog(onDismissRequest={confirm=false},
            title={Text("Invite a device to "+info.getString("assistantName")+"?")},
            text={Text("Anyone who uses this link can access this assistant’s chats, memory and connected apps. Share it privately. It works once and expires in five minutes.")},
            confirmButton={TextButton(onClick={
                confirm=false
                act("pairing.create",obj()) { result ->
                    if(present.value && session===connection && device==thisDevice && !guest &&
                        page==Page.Settings && category=="Devices" && unlocked && lifecycle.currentState==androidx.lifecycle.Lifecycle.State.RESUMED &&
                        result.getLong("expiresAt")>System.currentTimeMillis()) {
                        val clip=android.content.ClipData.newPlainText("KrewBot invitation",result.getString("link"))
                        clip.description.extras=android.os.PersistableBundle().apply {
                            putBoolean("android.content.extra.IS_SENSITIVE",true)
                        }
                        getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(clip)
                        copied=true
                    }
                }
            }) { Text("Copy link") }},
            dismissButton={TextButton(onClick={confirm=false}) { Text("Cancel") }})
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

    private fun switch(id: String?, forget: Boolean = false, reset: Boolean = false, inSettings:Boolean=false) {
        subscription?.let { connection?.call("settings.signIn.cancel", obj("id" to it.id)) }
        subscription = null
        resumeSubscription = null
        if (!forget) persistDrafts()
        disconnect()
        unlocked = false
        backgrounded = null
        getSystemService(NotificationManager::class.java).cancelAll()
        fileDraft=null
        activeServer = ""
        initialChat = true
        counts.clear()
        waiting = 0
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
            account?.signOutHere()
        } else if (forget) {
            vault.forget()
            vault.names().keys.firstOrNull()?.let { vault.select(it) }
        } else vault.select(id)
        sharedText = ""
        pendingAsk = null
        asking = false
        drafts.clear()
        attachments.clear()
        pickerChat = ""
        destination = null
        downloadId = ""
        systemDownload = null
        search = ""
        chat = ""
        category = ""
        pairFormOpen = false
        addingAssistant = false
        panelOrigin = null
        settingsOrigin = Page.Chats
        page = if(inSettings) Page.Settings else Page.Chats
        draft = ""
        resumePairing()
    }

    @Composable
    @OptIn(ExperimentalLayoutApi::class)
    private fun Screen() {
        AskShortcut()
        privateServers?.join?.let { JoinAssistants(account, it, ::assistantJoined) }
        Purchase()
        var menu by remember(status) { mutableStateOf(false) }
        val focus = androidx.compose.ui.platform.LocalFocusManager.current
        val recovery=fileDraft?.takeIf { it.server==activeServer }
        var systemFiles by remember(page,connection) { mutableStateOf(recovery!=null) }
        val sheet = page == Page.Settings && status == "Ready" && setupStep == 0
        Column(Modifier.fillMaxSize().testTag("phone").pointerInput(status) {
            if (status == "Ready") {
                var drag = 0f
                var edge = false
                detectHorizontalDragGestures(onDragStart = { edge = it.x < 36.dp.toPx(); drag = 0f },
                    onDragEnd = { if (edge && drag > 64.dp.toPx()) { focus.clearFocus(); menu = true } }
                ) { _, delta -> drag += delta }
            }
        }.then(if(status=="Pair" && !pairFormOpen) Modifier.background(androidx.compose.ui.graphics.Brush.linearGradient(
            listOf(Color(0xfff5b562).copy(alpha=.17f),scheme.tertiary.copy(alpha=.12f),scheme.primary.copy(alpha=.10f)))) else Modifier)
            .then(if(sheet) Modifier.background(Color.Black.copy(alpha=.20f)).safeDrawingPadding()
                .padding(top=21.dp).background(scheme.background,RoundedCornerShape(topStart=42.dp,topEnd=42.dp)).padding(top=6.dp)
                else Modifier.safeDrawingPadding().padding(top=when {
                    status != "Ready" || setupStep != 0 -> 0.dp
                    systemFiles -> 25.dp
                    page == Page.Library || space != null || page == Page.Requests -> 18.dp
                    else -> 9.dp
                })).imePadding().padding(horizontal=if(space!=null) 0.dp else if(sheet || page==Page.Thread && status=="Ready") 18.dp else 16.dp,vertical=6.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (status != "Ready" && status != "Locked" && status != "Pair") Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically) {
                Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                    MuseFace()
                    Text("KrewBot",style=MaterialTheme.typography.titleLarge)
                }
                if (status != "Pair") TextButton(onClick={ confirmForget=true }) { Text("Forget device") }
            }
            if (confirmForget) AlertDialog(
                onDismissRequest = { confirmForget = false },
                title = { Text("Forget this assistant?") },
                text = { Text("This removes its pairing and drafts from this phone. Revoke the phone separately in Devices.") },
                confirmButton = { TextButton(onClick = { confirmForget = false; switch(null, true) }) { Text("Forget") } },
                dismissButton = { TextButton(onClick = { confirmForget = false }) { Text("Cancel") } })
            if (status!="Locked" && warning.isNotEmpty()) Text(warning, color = MaterialTheme.colorScheme.error)
            when (status) {
                "Pair" -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement =
                    Arrangement.spacedBy(8.dp,if(pairFormOpen) Alignment.Top else Alignment.CenterVertically)) { PairForm() }
                "Locked" -> PasscodePad(busy,warning,info.optBoolean("hosted")) { code ->
                    busy=true
                    warning=""
                    connection?.call("passcode.verify", obj("code" to code)) {
                        busy=false
                        if (it.getBoolean("ok")) { unlocked=true;show(page) } else warning="Check your passcode"
                    }
                }
                "Ready" -> {
                    if (!busy && incoming != null) LaunchedEffect(incoming) { route() }
                    if(addingAssistant) {
                        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(8.dp)) {
                            DirectPair { addingAssistant=false; menu=page!=Page.Settings }
                        }
                        return@Column
                    }
                    popup?.invoke()
                    subscription?.let { session ->
                        connection?.let { SignInDialog(session, it) { subscription = null; refresh() } }
                    }
                    if (setupStep != 0 && !info.optBoolean("setupDone")) {
                        Setup()
                        return@Column
                    }
                    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
                    if (page == Page.Browsers && watched.isNotEmpty()) {
                        val target = watched
                        val browser = rows.find { it.optString("id") == target }
                        if (browser != null) {
                            fun leave() {
                                if (panelOrigin != null) watch("")
                                else openChat(browser.getString("chatId"))
                            }
                            BackHandler { leave() }
                            val params = obj("id" to target)
                            connection?.let { current ->
                                key(target) {
                                    LiveBrowser(browser, frame, current, busy, ::leave,
                                        { prompt("Close this browser? Anything not saved on the page will be lost.") {
                                            act("browser.close",params) { if (watched==target) leave() }
                                        } },
                                        { act(if (browser.optBoolean("takenOver")) "browser.handBack" else "browser.takeOver",params) })
                                }
                            }
                            return@Column
                        } else if (!loading) LaunchedEffect(target) { if (watched==target) watch("") }
                    }
                    val origin = panelOrigin
                    fun closePanel() { if (origin != null) { panelOrigin = null; show(origin) } }
                    val name = info.optString("assistantName","KrewBot")
                    val palette = info.optJSONObject("appearance")?.optString("avatarColor").orEmpty()
                    val primary = page in listOf(Page.Thread,Page.Chats,Page.Tasks,Page.Library,Page.Feed,Page.Ideas)
                    var byTitle by remember(page,connection) { mutableStateOf(false) }
                    val currentClient=connection
                    if(page==Page.Library && systemFiles && currentClient!=null) {
                        key(currentClient) {
                            SystemFiles(currentClient,activeServer,recovery,{fileDraft=it},{systemFiles=false;refresh()}) { path ->
                                systemDownload=path
                                downloadId=""
                                saveFile.launch(path.substringAfterLast('/'))
                            }
                        }
                        return@Column
                    }
                    if(page==Page.Thread && callChat.isNotEmpty() && callChat==chat) {
                        BackHandler { endSpeech() }
                        VoiceScreen(name)
                        return@Column
                    }
                    val preview = space
                    if (preview != null) {
                        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically) {
                            Box(Modifier.padding(start=16.dp)) { IconAction("Back","‹ All spaces",true) { space=null } }
                            Text(preview.getJSONObject("space").optString("title"),style=MaterialTheme.typography.titleMedium)
                            Box(Modifier.padding(end=16.dp)) { IconAction("More","Refresh",true) { refreshPreview(); refresh() } }
                        }
                    } else if (origin != null) {
                        AssistantHeader(name,palette,page,waiting,::closePanel,::show)
                    } else if (primary) Box(Modifier.fillMaxWidth()) {
                        PhoneHeader(name,palette,waiting,page==Page.Thread && rows.any { it.optString("status")=="streaming" },
                        { focus.clearFocus(); menu=true },{
                            focus.clearFocus()
                            fun openPanel() { panelOrigin=page; show(Page.Schedules) }
                            if (callChat.isNotEmpty()) prompt("End the voice call to open the assistant panel?") { openPanel() }
                            else openPanel()
                        })
                        if (page == Page.Thread && !worker && feature("voiceCalls") && callChat.isEmpty()) {
                            Box(Modifier.align(Alignment.CenterEnd)) {
                                val canCall = !busy && draft.isEmpty() && chat !in attachments && !speech.listening
                                IconAction("Waveform", "Voice", enabled = canCall) {
                                    prompt("Start voice call? Speech sends automatically and replies play aloud until you end the call.") {
                                        callChat = chat
                                        callState = "Starting call"
                                        microphone.launch(android.Manifest.permission.RECORD_AUDIO)
                                    }
                                }
                            }
                        }
                        if(page==Page.Library) Box(Modifier.align(Alignment.CenterEnd)) {
                            LibraryOptions(byTitle,{byTitle=it},{systemFiles=true})
                        }
                    } else if (page != Page.Settings) Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically) {
                        IconAction("Back","‹ Chats  /  "+page.label,true) { show(Page.Chats) }
                        Text(page.label,style=MaterialTheme.typography.titleMedium)
                        IconAction("Menu",round=true) { focus.clearFocus(); menu=true }
                    }
                    if (page != Page.Settings) account?.let { ApprovalBanner(it) }
                    if (menu) androidx.compose.ui.window.Dialog(onDismissRequest={menu=false},
                        properties=androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)) {
                        // Edge-to-edge dialogs own their system bars separately from the activity.
                        val view=androidx.compose.ui.platform.LocalView.current
                        val lightBackground=scheme.background.luminance()>.5f
                        SideEffect {
                            val drawerWindow=(view.parent as? androidx.compose.ui.window.DialogWindowProvider)?.window
                            if(drawerWindow!=null) {
                                drawerWindow.setDimAmount(if(lightBackground) .25f else .46f)
                                val bars=androidx.core.view.WindowCompat.getInsetsController(drawerWindow,view)
                                bars.isAppearanceLightStatusBars=lightBackground
                                bars.isAppearanceLightNavigationBars=lightBackground
                            }
                        }
                        var chats by remember { mutableStateOf(emptyList<JSONObject>()) }
                        var spaces by remember { mutableStateOf(emptyList<JSONObject>()) }
                        var query by remember { mutableStateOf("") }
                        var showArchived by remember { mutableStateOf(false) }
                        val drawerScroll=rememberScrollState()
                        LaunchedEffect(query) { if(query.isNotBlank()) drawerScroll.scrollTo(0) }
                        LaunchedEffect(Unit) {
                            connection?.call("chats.list",obj("includeArchived" to true)) { chats=it.rows("chats") }
                            connection?.call("spaces.list") { spaces=it.rows("spaces") }
                        }
                        fun navigate(target:Page) { menu=false; show(target) }
                        Box(Modifier.fillMaxSize()) {
                            Box(Modifier.fillMaxSize().clickable { menu=false })
                            Column(Modifier.fillMaxHeight().fillMaxWidth(.84f).background(scheme.background).safeDrawingPadding().padding(horizontal=10.dp,vertical=14.dp)) {
                                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(drawerScroll)) {
                                    Row(Modifier.fillMaxWidth().padding(horizontal=12.dp).padding(bottom=12.dp),verticalAlignment=Alignment.CenterVertically) {
                                        if(assistants.size<2) {
                                            var add by remember { mutableStateOf(false) }
                                            IconAction("Attach","Add an assistant") { add=true }
                                            if(add) AddAssistantSheet(hosting,onHosted=::pairHostedAssistant,onClose={add=false}) {
                                                add=false
                                                menu=false
                                                link=""
                                                addingAssistant=true
                                            }
                                        }
                                        else IconAction("Switch","Switch assistant") {
                                            menu=false
                                            popup={
                                                AssistantPickerSheet(assistants,assistantColors,::saveAssistantOrder,activeServer,name,palette,
                                                    onClose={popup=null;menu=true},onAdd={showAddAssistant { menu=true }}) { id ->
                                                    popup=null
                                                    if(id!=activeServer) switch(id)
                                                }
                                            }
                                        }
                                        Text(name,style=MaterialTheme.typography.titleLarge,modifier=Modifier.weight(1f),
                                            textAlign=androidx.compose.ui.text.style.TextAlign.Center,maxLines=1)
                                        IconAction("Sidebar","Close sidebar") { menu=false }
                                    }
                                    val main=chats.find { it.optString("kind")=="main" }
                                    val tabs=listOf(Page.Thread,Page.Feed,Page.Ideas,Page.Tasks,Page.Library)
                                    if(query.isBlank()) {
                                        DrawerHeading("Tabs")
                                        for(choice in tabs) DrawerRow(if(choice==Page.Thread)"Main chat" else choice.label,choice.label,
                                            choice==page && (page!=Page.Thread || main?.optString("id")==chat)) {
                                            if(choice==Page.Thread) main?.let { menu=false; openChat(it.getString("id")) } else navigate(choice)
                                        }
                                        HorizontalDivider(Modifier.padding(horizontal=12.dp,vertical=14.dp))
                                        DrawerHeading("Spaces")
                                        for(entry in spaces.sortedWith(compareByDescending<JSONObject> { it.optBoolean("pinned") }.thenByDescending { it.optLong("updatedAt") })) DrawerRow(entry.getString("title")) {
                                            navigate(Page.Library)
                                            connection?.call("spaces.get",obj("name" to entry.getString("name"))) { if(page==Page.Library) space=it }
                                        }
                                        DrawerRow("Create a space","Create space") {
                                            main?.let {
                                                menu=false
                                                openChat(it.getString("id"))
                                                if(draft.isBlank()) { draft="Create a space for ";draftId=java.util.UUID.randomUUID().toString() }
                                            }
                                        }
                                    }
                                    HorizontalDivider(Modifier.padding(12.dp))
                                    DrawerHeading("Side chats")
                                    val matches=chats.filter { room ->
                                        room.optString("kind")=="side" && (room.optString("title").contains(query,true) ||
                                            room.optString("preview").contains(query,true))
                                    }
                                    val (hidden,visible)=matches.partition { it.optBoolean("archived") }
                                    if(visible.isEmpty() && query.isBlank()) {
                                        Text("They show here once you start one.",Modifier.padding(12.dp,4.dp),color=scheme.onSurfaceVariant)
                                    }
                                    for(room in visible) {
                                        val id=room.getString("id")
                                        DrawerChat(room,active=chat==id && page==Page.Thread) {
                                            menu=false;openChat(id)
                                        }
                                    }
                                    if(hidden.isNotEmpty()) {
                                        val expanded=showArchived || query.isNotBlank()
                                        Row(Modifier.fillMaxWidth().clickable(enabled=query.isBlank()) { showArchived=!showArchived }
                                            .padding(12.dp),verticalAlignment=Alignment.CenterVertically) {
                                            Text("Archived",Modifier.weight(1f),color=scheme.onSurfaceVariant)
                                            Glyph(if(expanded) "Down" else "Forward",scheme.onSurfaceVariant,15)
                                        }
                                        if(expanded) for(room in hidden) {
                                            DrawerChat(room,active=false) { menu=false;openChat(room.getString("id")) }
                                        }
                                    }
                                    if(query.isBlank()) {
                                        DrawerHeading("More")
                                        for(choice in Page.entries.filter { it !in tabs && it !in listOf(Page.Settings,Page.Browsers) && (it!=Page.Friends || feature("friends")) }) {
                                            DrawerRow(choice.label,active=choice==page) { navigate(choice) }
                                        }
                                        DrawerRow("Refresh") { menu=false;refresh() }
                                        if(android.os.Build.VERSION.SDK_INT>=33) DrawerRow("Enable alerts") { menu=false;permission.launch(android.Manifest.permission.POST_NOTIFICATIONS) }
                                        // The account would bring a private server straight back.
                                        if(!info.optBoolean("hosted")) DrawerRow("Forget device") { menu=false;confirmForget=true }
                                    }
                                }
                                Row(Modifier.fillMaxWidth().padding(horizontal=8.dp,vertical=10.dp),horizontalArrangement=Arrangement.spacedBy(10.dp),verticalAlignment=Alignment.CenterVertically) {
                                    DrawerButton("Settings") { navigate(Page.Settings) }
                                    androidx.compose.foundation.text.BasicTextField(query,{query=it},Modifier.testTag("drawer.search").weight(1f).heightIn(min=44.dp)
                                        .background(scheme.surface,capsule).border(1.dp,scheme.outlineVariant,capsule).padding(horizontal=14.dp),
                                        singleLine=true,textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),
                                        keyboardOptions=KeyboardOptions(imeAction=androidx.compose.ui.text.input.ImeAction.Search),
                                        keyboardActions=androidx.compose.foundation.text.KeyboardActions(onSearch={search=query;navigate(Page.Search)}),
                                        decorationBox={field ->
                                            Row(Modifier.heightIn(min=44.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)) {
                                                Glyph("Search",scheme.onSurfaceVariant,18)
                                                Box(Modifier.weight(1f)) { if(query.isEmpty()) Text("Search",color=scheme.onSurfaceVariant);field() }
                                            }
                                        })
                                    DrawerButton("New chat") {
                                        menu=false
                                        prompt("New chat","") { title -> act("chats.create",obj("title" to title)) {openChat(it.getJSONObject("chat").getString("id"))} }
                                    }
                                }
                            }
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
                    if (preview != null) {
                        BackHandler { space = null }
                        val name = preview.getJSONObject("space").getString("name")
                        key(preview,scheme.background) {
                            SpacePreview(preview.getString("html"), preview.optString("state", "null")) { value, finish ->
                                val current = connection
                                if (space !== preview || current == null) finish(false)
                                else current.call("spaces.saveState", obj("name" to name, "state" to value),
                                    failure = { warning = it; finish(false) }) { finish(true) }
                            }
                        }
                        return@Column
                    }
                    if (page == Page.Settings) {
                        PhoneSettings()
                        return@Column
                    }
                    if (page == Page.Thread) {
                        BackHandler { show(Page.Chats) }
                        if (worker) Text("Read-only work log")
                    } else if(page!=Page.Chats) BackHandler { if(origin!=null) closePanel() else show(Page.Chats) }
                    if (page == Page.Browsers && !loading && (origin==null || rows.isNotEmpty())) Text(when (rows.size) {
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
                        TextButton(onClick = { switch(null) }) { Text(if(guest) "Switch assistant" else "Add or switch assistant") }
                    }
                    if (page == Page.Library) Row(Modifier.fillMaxWidth().padding(top=15.dp,bottom=8.dp,start=8.dp,end=8.dp).background(scheme.surfaceContainerHighest,capsule).padding(4.dp)) {
                        for (choice in listOf("Files","Media","Links")) {
                            Box(Modifier.weight(1f).background(if(section==choice) scheme.surface else Color.Transparent,capsule)
                                .clickable { section=choice }.semantics { selected=section==choice }.padding(vertical=8.dp),contentAlignment=Alignment.Center) {
                                Text(choice,style=MaterialTheme.typography.labelLarge,color=if(section==choice) scheme.onSurface else scheme.onSurfaceVariant)
                            }
                        }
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
                    val libraryRows=remember(page,rows,byTitle) {
                        if(page!=Page.Library) emptyList()
                        else if(byTitle) rows.sortedBy { it.optString("name").lowercase() }
                        else rows.sortedByDescending { it.optLong("modifiedAt") }
                    }
                    val listState = remember(page, chat) { androidx.compose.foundation.lazy.LazyListState() }
                    val atEnd by remember(listState) { derivedStateOf {
                        listState.layoutInfo.visibleItemsInfo.isNotEmpty() && !listState.canScrollBackward
                    } }
                    if (page == Page.Thread) {
                        // The reversed list normally anchors by ID on insert. Keep the
                        // newest message visible only for readers already at the end.
                        val newest=rows.lastOrNull()?.optString("id")
                        DisposableEffect(listState,newest) {
                            if(newest!=null && !listState.canScrollBackward && !listState.isScrollInProgress)
                                listState.requestScrollToItem(0)
                            onDispose {}
                        }
                    }
                    if (page == Page.Thread && !worker) {
                        val through = rows.takeWhile { it.optString("status") != "streaming" }.lastOrNull()?.getString("id")
                        LaunchedEffect(chat, through, atEnd) {
                            if (atEnd && through != null) connection?.call("chats.markRead", obj("chatId" to chat, "through" to through))
                        }
                    }
                    if(page==Page.Ideas) {
                        IdeaList(Modifier.weight(1f),rows,name,loading,busy,::act) { openChat(it) }
                    } else key(page, chat) {
                        val snoozed = if (page == Page.Tasks) rows.filter { it.optLong("snoozedUntil") > System.currentTimeMillis() } else emptyList()
                        var expanded by remember { mutableStateOf(false) }
                        LazyColumn(Modifier.weight(1f), state = listState, reverseLayout = page == Page.Thread,
                            verticalArrangement = Arrangement.spacedBy(if(page==Page.Library) 0.dp else if(page==Page.Thread) 16.dp else 12.dp,if(page==Page.Thread) Alignment.Bottom else Alignment.Top)) {
                            if (page == Page.Feed) {
                                val today=java.time.LocalDate.now()
                                val zone=java.time.ZoneId.systemDefault()
                                for ((day,posts) in rows.groupBy { java.time.Instant.ofEpochMilli(it.getLong("updatedAt")).atZone(zone).toLocalDate() }) {
                                    val heading=when(day) {
                                        today -> "Today"
                                        today.minusDays(1) -> "Yesterday"
                                        else -> day.format(java.time.format.DateTimeFormatter.ofPattern("EEE, MMM d"))
                                    }
                                    item { Text(heading,color=scheme.onSurfaceVariant,style=MaterialTheme.typography.titleMedium,modifier=Modifier.padding(top=24.dp,bottom=3.dp)) }
                                    items(posts,key={it.getString("id")}) { RowCard(it) }
                                }
                            }
                            if (page == Page.Thread && liveTab != null) item {
                                liveTab?.let { tab ->
                                    BrowserPreview(tab,frame) {
                                        show(Page.Browsers)
                                        watch(tab.getString("id"))
                                    }
                                }
                            }
                            if (page == Page.Thread) items(requests.filterNot { req -> rows.any { row -> row.rows("parts").any { it.optInt("approvalId",-1)==req.optInt("id") } } }, key = { "request-" + it.getInt("id") }) {
                                ApprovalCard(it, compact = false)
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
                            if (page==Page.Memory) {
                                if (origin!=null && !guest) item {
                                    AssistantNames(name,null,busy) { method,value -> act(method,obj("name" to value)) }
                                }
                                item { connection?.let { MemoryCards(it) } }
                                if (origin!=null) item {
                                    Text("SOUL.md is who your assistant is. MEMORY.md is what it knows about you. Open one to read or edit it.",
                                        color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
                                }
                            } else if (origin!=null && page==Page.Schedules && !loading && rows.isEmpty()) item {
                                Column(Modifier.fillMaxWidth().padding(top=80.dp),horizontalAlignment=Alignment.CenterHorizontally,
                                    verticalArrangement=Arrangement.spacedBy(14.dp)) {
                                    Box(Modifier.raised().padding(22.dp)) { Glyph("Clock",scheme.primary,46) }
                                    Text("Nothing scheduled",style=MaterialTheme.typography.titleLarge)
                                    Text("Ask in a chat, like “remind me Friday at 9 to call the bank” or “every Monday at 8, summarize my week”.",
                                        color=scheme.onSurfaceVariant,textAlign=androidx.compose.ui.text.style.TextAlign.Center)
                                }
                            }
                            else if (origin!=null && !loading && rows.isEmpty() && page==Page.Browsers) item {
                                BlankPanel("Browser","Browser","Nothing open. When $name uses a browser, you can watch it here.")
                            }
                            else if (origin!=null && !loading && rows.isEmpty() && page==Page.Requests) item {
                                BlankPanel("Approvals","Nothing waiting","When I need your OK to send, pay or delete something, it shows up here.")
                            }
                            else if (page!=Page.Library && rows.isEmpty() && activeWork.isEmpty() && requests.isEmpty() && !loading) item { Text("Nothing here yet") }
                            if (page == Page.Library && section=="Files") items(librarySpaces.sortedWith(compareByDescending<JSONObject> { it.optBoolean("pinned") }.then(if(byTitle) compareBy { it.optString("title").lowercase() } else compareByDescending { it.optLong("updatedAt") }))) { entry ->
                                val pinned=entry.optBoolean("pinned")
                                val params=obj("name" to entry.getString("name"))
                                LibraryRow(entry.getString("title"),"Space",pinned,true,{
                                    connection?.call("spaces.get",params) { if(page==Page.Library) space=it }
                                }) { close ->
                                    DropdownMenuItem(text={Text(if(pinned)"Unpin" else "Pin")},onClick={
                                        close()
                                        act("spaces.setPinned",params.put("pinned",!pinned))
                                    })
                                    DropdownMenuItem(text={Text("Delete",color=scheme.error)},onClick={
                                        close()
                                        prompt("Delete this Space?") { act("spaces.delete",params) }
                                    })
                                }
                            }
                            if(page==Page.Library && section=="Media") items(libraryRows.filter { librarySection(it)=="Media" }.chunked(2)) { pair ->
                                Row(Modifier.fillMaxWidth().padding(bottom=12.dp),horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                                    for(entry in pair) Box(Modifier.weight(1f).aspectRatio(1f)) { More(entry) }
                                    if(pair.size==1) Spacer(Modifier.weight(1f))
                                }
                            }
                            if(page==Page.Library && !loading && rows.none { librarySection(it)==section } && (section!="Files" || librarySpaces.isEmpty())) item {
                                BlankPanel(if(section=="Links") "Link" else "Library",when(section) { "Files" -> "Your library is empty"; "Media" -> "No media yet"; else -> "No saved links yet" },"Documents I make for you and files you share in chat collect here.")
                            }
                            if (page == Page.Tasks && rows.isNotEmpty()) {
                                val visible=rows.filterNot { it in snoozed }
                                val open=visible.filter { it.optString("state")=="open" }
                                val urgent=open.count { it.optBoolean("urgent") }
                                item { Text("${open.size} open" + if(urgent>0) " · $urgent urgent" else "",color=scheme.onSurfaceVariant,modifier=Modifier.padding(top=10.dp)) }
                                val groups=visible.groupBy(::groupForTask)
                                for(group in listOf("Overdue","Today","This week","Later","No date","Closed today","Closed")) {
                                    val entries=groups[group] ?: continue
                                    item { Row(Modifier.padding(top=26.dp,bottom=4.dp),horizontalArrangement=Arrangement.spacedBy(8.dp),verticalAlignment=Alignment.CenterVertically) {
                                        Glyph(if(group=="No date" || group=="Today") group else "Calendar",dp=18)
                                        Text(group,style=MaterialTheme.typography.titleMedium)
                                    } }
                                    items(entries,key={it.getString("id")}) { RowCard(it) }
                                }
                            }
                            if (snoozed.isNotEmpty()) item {
                                TextButton(onClick = { expanded = !expanded }) { Text("Snoozed (" + snoozed.size + ")") }
                            }
                            if(expanded) items(snoozed,key={it.getString("id")}) { RowCard(it) }
                            val listed=when (page) {
                                Page.Tasks, Page.Feed -> emptyList()
                                Page.Schedules -> rows.sortedWith(compareBy<JSONObject> { it.optBoolean("paused") }
                                    .thenBy { it.optLong("nextRunAt",Long.MAX_VALUE) })
                                Page.Thread -> rows.asReversed()
                                Page.Library -> if(section=="Media") emptyList() else libraryRows.filter { librarySection(it)==section }
                                else -> rows
                            }
                            if(page==Page.Thread) {
                                items(listed.size,key={ index -> "message-"+listed[index].getString("id") }) { index ->
                                    RowCard(listed[index],listed.getOrNull(index+1)?.optLong("createdAt"))
                                }
                            } else items(listed) { row ->
                                key(row.optString("id", row.optString("name"))) { RowCard(row) }
                            }
                            if (page==Page.Schedules && rows.isNotEmpty()) item {
                                Row(horizontalArrangement=Arrangement.spacedBy(6.dp),verticalAlignment=Alignment.CenterVertically) {
                                    Glyph("Chat",scheme.onSurfaceVariant,14)
                                    Text("To change a schedule, ask in its chat.",style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                                }
                            }
                            if (page == Page.Thread && older) item {
                                TextButton(enabled = !loading, onClick = { olderMessages() }) { Text("Earlier messages") }
                            }
                        }
                    }
                    // Keep chat navigation above the IME when there is room for the thread too.
                    val density = androidx.compose.ui.platform.LocalDensity.current
                    val imeHeight = with(density) { WindowInsets.ime.getBottom(this).toDp() }
                    val window = androidx.compose.ui.platform.LocalWindowInfo.current.containerSize
                    val remaining = with(density) { window.height.toDp() } - imeHeight
                    val roomForTabs = !WindowInsets.isImeVisible ||
                        (page == Page.Thread && remaining >= 480.dp * density.fontScale.coerceAtLeast(1f))
                    if (page == Page.Thread && !worker) {
                        // As in ChatView.trayShows, only the last message at the end of the
                        // conversation can replace the shortcut. A partially visible row cannot.
                        val pending=requests.singleOrNull()?.optInt("id")
                        val onLastMessage=atEnd && pending!=null && rows.lastOrNull()?.rows("parts")?.any {
                            it.optInt("approvalId",-1)==pending
                        }==true
                        if(requests.isNotEmpty() && !onLastMessage && roomForTabs) {
                            Row(Modifier.fillMaxWidth().raised(capsule).clickable { panelOrigin=page; show(Page.Requests) }.clearAndSetSemantics { contentDescription="Review pending approval"; onClick { panelOrigin=page; show(Page.Requests); true } }.padding(10.dp,6.dp),
                                verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                                MuseFace(palette,30)
                                Glyph("Approval", scheme.tertiary, 19)
                                Column(Modifier.weight(1f)) {
                                    Text("I need you",color=scheme.tertiary,style=MaterialTheme.typography.labelSmall)
                                    Text(requests.first().optString("action").replace('\n',' '),maxLines=1,overflow=androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                                }
                                Text("Review",Modifier.background(scheme.primary,capsule).padding(14.dp,8.dp),color=scheme.onPrimary)
                            }
                        }
                        if (rows.any { it.optString("status")=="streaming" })
                            Command("Stop reply","turn.cancel",obj("chatId" to chat))
                        if (callChat != chat) Composer(draft,!busy,chat in attachments,speech.listening,
                            {draft=it;draftId=java.util.UUID.randomUUID().toString()},
                            { if(chat in attachments) { attachments.remove(chat);draftId=java.util.UUID.randomUUID().toString() }
                              else { pickerChat=chat;picker.launch(arrayOf("*/*")) } },
                            { if(speech.listening) speech.close() else microphone.launch(android.Manifest.permission.RECORD_AUDIO) },
                            { send() })
                    }
                    if(primary && callChat.isBlank() && roomForTabs) PhoneTabs(page,counts) { target ->
                        if(target==Page.Thread) {
                            if(chat.isNotBlank() && !worker) openChat(chat)
                            else connection?.call("chats.list") { result -> result.rows("chats").find { it.optString("kind")=="main" }?.let { openChat(it.getString("id")) } }
                        } else show(target)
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
        val center = androidx.compose.ui.text.style.TextAlign.Center
        Column(Modifier.fillMaxSize().verticalScroll(key(setupStep.coerceAtMost(3)) { rememberScrollState() }).padding(horizontal=20.dp,vertical=12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(if(setupStep==1) 18.dp else 13.dp, Alignment.CenterVertically)) {
            if (setupStep == 1) {
                val original = info.getString("assistantName")
                var suggestion by remember(original) { mutableStateOf(original) }
                var name by remember(original) { mutableStateOf(original) }
                MuseFace(sizeDp=84,smiling=true)
                Column(horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(8.dp)) {
                    Text("Welcome to KrewBot",fontSize=34.sp,lineHeight=38.sp,fontWeight=FontWeight.Bold,textAlign=center)
                    Text("A personal assistant for your mail, calendar, the web and your Mac. To set it up here, start with its name: keep this one, type another, or draw again. You can rename it any time in Settings.",
                        color=scheme.onSurfaceVariant,textAlign=center)
                }
                OutlinedTextField(name, { name = it.take(60) }, singleLine = true,
                    modifier=Modifier.fillMaxWidth().semantics { contentDescription="Assistant name" },
                    textStyle=MaterialTheme.typography.bodyLarge.copy(fontSize=20.sp,textAlign=center),
                    colors=OutlinedTextFieldDefaults.colors(unfocusedBorderColor=scheme.outlineVariant,unfocusedContainerColor=scheme.surface),
                    shape=RoundedCornerShape(12.dp),placeholder={ Text("Name") })
                TextButton(enabled = !busy, onClick = {
                    act("settings.suggestAssistantName", obj("avoid" to org.json.JSONArray((listOf(name, suggestion, original) + assistants.values).distinct().take(200)))) {
                        suggestion = it.getString("name")
                        name = suggestion
                    }
                }) { Glyph("Dice",scheme.primary,18);Spacer(Modifier.width(6.dp));Text("Another name") }
                fun keepName(chosen: String) {
                    if (chosen == original) setupStep = 2
                    else act("settings.setAssistantName", obj("name" to chosen)) {
                        info = it.getJSONObject("info")
                        setupStep = 2
                    }
                }
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween) {
                    FilledTonalButton(enabled = !busy && suggestion.isNotBlank(), onClick = { keepName(suggestion) }) { Text("Skip") }
                    Button(enabled = name.isNotBlank() && !busy, onClick = { keepName(name.trim()) }) { Text("Continue") }
                }
            } else if(setupStep==2) {
                Text("Choose your AI",fontSize=35.sp,lineHeight=39.sp,fontWeight=FontWeight.Bold,textAlign=center)
                Text("Choose the AI it thinks with. You can change it any time in Settings.",
                    color=scheme.onSurfaceVariant,textAlign=center)
                SetupCard {
                    SetupChoice("Use free models","No account or subscription needed.",
                        "Free for a limited time. The default model keeps nothing and isn't trained on your chats. Some other free models keep data, and Settings → Model says which. Web search uses Exa, which needs no key.") {
                        chooseFreeModels()
                    }
                    HorizontalDivider()
                    SetupChoice("Connect my AI provider","Claude, ChatGPT, Gemini and more",logos=true) {
                        if (!busy) setupStep=3
                    }
                    HorizontalDivider()
                    SharingPreference(info, true)
                    HorizontalDivider()
                    UsagePreference(true)
                }
                FilledTonalButton(modifier=Modifier.align(Alignment.Start),onClick = { setupStep = 1 }) { Text("Back") }
            } else {
                fun back() { setupStep-- }
                BackHandler { back() }
                Text("Choose a provider",fontSize=35.sp,lineHeight=39.sp,fontWeight=FontWeight.Bold,textAlign=center)
                Text("Sign in with a plan or enter an API key.",
                    color=scheme.onSurfaceVariant,textAlign=center)
                ProviderChoices(info.optJSONObject("model") ?: obj(),true)

            }
        }
    }

    private fun chooseFreeModels() {
        prompt("Use OpenCode free?") {
            act("settings.setModel",obj("provider" to "opencode-free")) {
                act("setup.finish",obj()) { result ->
                    info=result.getJSONObject("info")
                    setupStep=0
                    show(Page.Chats)
                }
            }
        }
    }

    /** The plans are open. */
    private var buying by mutableStateOf(false)

    private fun opener(aid: String): (() -> Unit)? =
        runCatching { vault.privateServers()[aid] }.getOrNull()?.let { id -> { if (id != activeServer || status != "Ready") switch(id) } }

    /** The plans, and a purchase under way, over whatever is open. The first screen shows a purchase itself. */
    @Composable
    private fun Purchase() {
        val store = hosting
        val checkout = store?.checkout ?: return
        val person = account ?: return
        // The plans don't come back once the purchase is over.
        if (checkout.phase != Checkout.Phase.Idle) LaunchedEffect(checkout) { buying = false }
        if (status == "Locked") return
        if (checkout.phase != Checkout.Phase.Idle) {
            if (status != "Pair" && !checkout.hidden) AssistantSheet("Private server", true, checkout::leave) {
                CheckoutPage(checkout, person, privateServers?.join, ::opener)
            }
        } else if (buying) AssistantSheet("Private server", true, { buying = false }) {
            HostingScreen(store, null, false, {}, closePlans = { buying = false }) {}
        }
    }

    private var addingAssistant by mutableStateOf(false)
    private var pairFormOpen by mutableStateOf(false)

    @Composable
    private fun PairForm() {
        if(addingAssistant) {
            DirectPair {
                addingAssistant=false
                pairFormOpen=false
                resumePairing()
            }
            return
        }
        val store = hosting
        val person = account
        val checkout = store?.checkout
        if (person?.signedIn == true) LaunchedEffect(person) { signingIn=false }
        if (person != null && checkout != null && checkout.phase != Checkout.Phase.Idle) {
            CheckoutPage(checkout, person, privateServers?.join, ::opener)
            return
        }
        if (person?.signedIn == true && !pairFormOpen) {
            val here = remember(assistants) { runCatching { vault.privateServers() }.getOrDefault(emptyMap()) }
            SignedInPage(person, privateServers?.join, { aid -> here[aid]?.let { id -> { switch(id) } } },
                if (checkout == null) null else ({ buying = true })) { pairFormOpen=true }
        }
        else if (store == null || person?.signedIn == true) {
            if (pairFormOpen) DirectPair { pairFormOpen=false }
            else if (person != null && signingIn) SignInPage(person, { pairFormOpen=true }) { signingIn=false }
            else Welcome(null, person?.notice, { pairFormOpen=true }, person?.let { { signingIn=true } })
        } else HostingScreen(store, person, false, { raw ->
            val data = pairing(raw)
            require(vault.accepts(data))
            connect(data)
        }, planVisible={pairFormOpen=it}) { back ->
            DisposableEffect(Unit) { pairFormOpen=true; onDispose { pairFormOpen=false } }
            DirectPair(back)
        }
        if (BuildConfig.DEBUG && previewBuild) ResetDevice { switch(null, true, true) }
    }

    @Composable
    private fun DirectPair(cancel: () -> Unit) {
        fun exitPairing() { link = ""; warning = ""; cancel() }
        BackHandler { exitPairing() }
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterStart) {
            IconAction("Back", "Cancel", round = true) { exitPairing() }
        }
        Text(if(addingAssistant) "Add an assistant" else "KrewBot",Modifier.padding(top=14.dp,bottom=10.dp),fontWeight=FontWeight.Bold,fontSize=34.sp)
        if(!addingAssistant) for ((id, name) in assistants) TextButton(onClick = { switch(id) }) { Text("Use $name · " + id.takeLast(6)) }
        Column(Modifier.fillMaxWidth().padding(20.dp),horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(16.dp)) {
            MuseFace(sizeDp=74,smiling=true)
            Text("Say hi to your assistant",style=MaterialTheme.typography.headlineMedium,textAlign=androidx.compose.ui.text.style.TextAlign.Center)
            Text("Scan a pairing code: from KrewBot on a Mac (Devices → Add device), or the one your server printed.",
                color=scheme.onSurfaceVariant,textAlign=androidx.compose.ui.text.style.TextAlign.Center)
            val camera = packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_ANY)
            Button(enabled=camera,modifier=Modifier.fillMaxWidth().height(46.dp),onClick={
                scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false))
            }) { Glyph("QR",scheme.onPrimary,17);Spacer(Modifier.width(8.dp));Text("Scan QR code",style=MaterialTheme.typography.titleMedium) }
            if (!camera) Text("This phone can’t scan codes here. Paste the link instead.",
                style=MaterialTheme.typography.bodyMedium, color=scheme.onSurfaceVariant,
                textAlign=androidx.compose.ui.text.style.TextAlign.Center)
        }
        Text("Or paste the pairing link",Modifier.padding(start=20.dp,top=56.dp),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.titleMedium)
        Column(Modifier.fillMaxWidth().background(scheme.surface,RoundedCornerShape(24.dp)).padding(16.dp),
            verticalArrangement=Arrangement.spacedBy(12.dp)) {
            androidx.compose.foundation.text.BasicTextField(link,{link=it},Modifier.fillMaxWidth().heightIn(min=32.dp)
                .semantics { contentDescription="Pairing link" },singleLine=true,textStyle=MaterialTheme.typography.bodyLarge.copy(color=scheme.onSurface),
                visualTransformation=PasswordVisualTransformation(),decorationBox={ field ->
                    Box { if(link.isEmpty()) Text("krewbot://pair?…",color=scheme.onSurfaceVariant);field() }
                })
            HorizontalDivider(color=scheme.outlineVariant)
            val data = remember(link) { runCatching { pairing(link) }.getOrNull() }
            if (data != null) Text("Connect to " + data.optString("name") + " at " + Server.read(data).addresses.first())
            else if(link.isNotEmpty() && addingAssistant) Text("That isn't a KrewBot code.",color=scheme.error)
            else if(link.isNotEmpty()) Text("Use a direct KrewBot pairing link. Relay-only links aren't supported.",color=scheme.error)
            Button(enabled=data!=null,colors=ButtonDefaults.buttonColors(disabledContainerColor=scheme.primary.copy(alpha=.35f),disabledContentColor=scheme.onPrimary),onClick={
                if (data!=null) {
                    if (!vault.accepts(data)) warning = "The certificate changed. Verify the new link and forget the old pairing first."
                    else {
                        if(addingAssistant) switch(null)
                        link=""; pairFormOpen=false; connect(data)
                    }
                }
            }) { Text("Connect",style=MaterialTheme.typography.titleMedium) }
        }
        Text("Lost every device signed in to your KrewBot account? Write to info@krewbot.com.",
            Modifier.fillMaxWidth().padding(top=24.dp).background(scheme.surface,RoundedCornerShape(24.dp)).padding(16.dp),
            color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
    }

    private fun pairHostedAssistant(raw:String) {
        val data=pairing(raw)
        require(vault.accepts(data))
        switch(null)
        connect(data)
    }

    private fun showAddAssistant(onClose: () -> Unit) {
        popup={
            AddAssistantSheet(hosting,onHosted=::pairHostedAssistant,onClose={popup=null;onClose()}) {
                popup=null
                link=""
                addingAssistant=true
            }
        }
    }

    @Composable
    private fun PhoneSettings() {
        val row = rows.firstOrNull()
        fun close() { show(settingsOrigin) }
        fun back() { if (category.isEmpty()) close() else category="" }
        BackHandler { back() }
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            if (category.isNotEmpty()) IconAction("Back","Settings categories",true,action=::back)
            Spacer(Modifier.weight(1f))
            if(category.isNotEmpty()) {
                Text(category,style=MaterialTheme.typography.titleMedium)
                Spacer(Modifier.weight(1f))
            }
            if(category.isEmpty()) IconAction("Close","Close settings",true,action=::close) else Spacer(Modifier.width(44.dp))
        }
        if (category.isEmpty()) Text("Settings",Modifier.padding(top=6.dp,bottom=9.dp),fontSize=35.sp,fontWeight=FontWeight.Bold,lineHeight=41.sp)
        if (category.isEmpty()) {
            Column(Modifier.fillMaxSize(),verticalArrangement=Arrangement.spacedBy(12.dp)) {
                SettingsList(account, !getSystemService(NotificationManager::class.java).areNotificationsEnabled(), {
                    startActivity(android.content.Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE,packageName))
                }, assistant={
                    val many=assistants.size>1
                    val current=info.optString("assistantName","KrewBot")
                    val select=if(many) Modifier.clickable {
                        popup={
                            AssistantPickerSheet(assistants,assistantColors,::saveAssistantOrder,activeServer,current,
                                info.optJSONObject("appearance")?.optString("avatarColor").orEmpty(),
                                onClose={popup=null},onAdd={showAddAssistant {}}) { id ->
                                popup=null
                                if(id!=activeServer) switch(id,inSettings=true)
                            }
                        }
                    } else Modifier
                    Row(Modifier.fillMaxWidth().then(select).padding(16.dp),verticalAlignment=Alignment.CenterVertically,
                        horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                        MuseFace(info.optJSONObject("appearance")?.optString("avatarColor").orEmpty(),40)
                        Column(Modifier.weight(1f)) {
                            Text(current,style=MaterialTheme.typography.titleMedium)
                            Text(if(info.optBoolean("hosted")) "In the cloud" else if(info.optBoolean("headless")) "On a server" else "On another Mac",style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                        }
                        if(many) Glyph("Switch",scheme.primary,23)
                    }
                    HorizontalDivider(color=scheme.outlineVariant)
                }, forget={
                    if(!guest && !info.optBoolean("hosted")) TextButton(onClick={confirmForget=true}) {
                        Text("Forget this assistant",Modifier.padding(horizontal=6.dp),color=if(scheme.surface.luminance()>.5f) Color(0xFFBD2B23) else Color(0xFFFF6961))
                    }
                }) { title ->
                    category=title
                }
            }
        } else if (row == null) LinearProgressIndicator() else key(category) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement=Arrangement.spacedBy(14.dp)) { More(row) }
        }
    }

    @Composable
    private fun RowCard(row: JSONObject, previousTime:Long?=null) {
        if(page==Page.Library) { More(row); return }
        if (page==Page.Schedules) {
            val id = row.getString("id")
            val lastRun = activeWork.filter { it.optString("scheduleId")==id }.maxByOrNull { it.optLong("startedAt") }
            ScheduleCard(row,busy,lastRun,viewRun={openChat(it,true)},
                toggle={act("schedules.setPaused",obj("id" to id,"paused" to !row.optBoolean("paused")))},
                run={prompt("Run now?") {act("schedules.runNow",obj("id" to id))}},
                open={openChat(row.getString("chatId"))},
                delete={prompt("Delete this schedule?") {act("schedules.delete",obj("id" to id))}},
                seen={act("schedules.markSeen",obj("id" to id))})
            return
        }
        if (page == Page.Requests) {
            Column(Modifier.fillMaxWidth().padding(horizontal=8.dp,vertical=6.dp)) {
                Column(Modifier.fillMaxWidth().raised().padding(16.dp),
                    verticalArrangement=Arrangement.spacedBy(12.dp)) {
                    RequestActions(row, compact = false)
                }
                if (panelOrigin!=null && row.has("chatId")) TextButton(modifier=Modifier.align(Alignment.End),
                    onClick={openChat(row.optString("parentChatId",row.getString("chatId")))}) { Text("Open chat") }
            }
            return
        }
        val thread = page == Page.Thread
        Box(Modifier.fillMaxWidth().then(if(thread) Modifier.padding(horizontal=2.dp) else Modifier.raised())) {
            Column(Modifier.padding(if(thread) 0.dp else 14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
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
                        val mine = row.optString("author")=="user"
                        val parts = row.rows("parts")
                        val time=row.optLong("createdAt")
                        if(time>0 && (previousTime==null || time-previousTime>=30*60*1000L)) {
                            Text(messageTime(time),Modifier.fillMaxWidth().padding(top=3.dp,bottom=7.dp),
                                textAlign=androidx.compose.ui.text.style.TextAlign.Center,
                                style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                        }
                        val steps=parts.filter { it.optString("type")=="tool" && it.isNull("approvalId") &&
                            it.optString("status")=="done" && !it.optBoolean("changes") }
                        val hasText=parts.any { it.optString("type")=="text" && it.optString("text").isNotBlank() }
                        var showSteps by remember(id) { mutableStateOf(false) }
                        if(steps.isNotEmpty() && !hasText) {
                            ToolChip("How I did this",steps.last().optString("status")) { showSteps=true }
                        }
                        if(showSteps) AlertDialog(onDismissRequest={showSteps=false},title={Text("How I did this")},text={
                            Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(10.dp)) {
                                for(step in steps) {
                                    Text(step.optString("name"),style=MaterialTheme.typography.titleMedium)
                                    Text(step.optString("summary"),color=scheme.onSurfaceVariant)
                                }
                            }
                        },confirmButton={TextButton(onClick={showSteps=false}) { Text("Done") }})
                        for (part in parts) {
                            if (part.optString("type")=="tool") {
                                if (part !in steps) {
                                    var detail by remember(id, part.getString("toolCallId")) { mutableStateOf(false) }
                                    val status = part.optString("status")
                                    val plain = part.optString("summary").ifBlank { part.optString("name") }
                                    val line = when (status) {
                                        "running" -> part.optString("doing").ifBlank { plain }
                                        "done" -> part.optString("did").ifBlank { plain }
                                        else -> plain
                                    }
                                    val input = part.optString("input")
                                    val output = part.optString("output")
                                    val expandable = input.isNotBlank() || output.isNotBlank()
                                    ToolChip(line, status, !part.has("approvalId"), expandable, detail) { detail = !detail }
                                    if (detail) {
                                        if (input.isNotBlank()) ToolDetail("What it asked for", input)
                                        if (output.isNotBlank()) ToolDetail("What came back", output)
                                    }
                                }
                                val approvalId = part.optInt("approvalId", -1)
                                val pending = requests.find { it.optInt("id") == approvalId }
                                if (pending != null) ApprovalCard(pending, compact = true)
                                else receipts[approvalId]?.let { ApprovalReceipt(it) }
                            }
                            val text = when(part.optString("type")) {
                                "text" -> part.optString("text")
                                "card" -> part.optJSONObject("notice")?.optString("text").orEmpty()
                                "attachment" -> part.optString("name")
                                else -> ""
                            }
                            val notice=if(part.optString("type")=="card") part.optJSONObject("notice") else null
                            if(notice!=null) {
                                if(text.isNotBlank() && notice.optJSONObject("action")?.optString("kind")!="keepAwake") {
                                    ChatNotice(text,notice.optString("level")=="warning")
                                }
                            } else if(text.isNotBlank()) Box(Modifier.fillMaxWidth(),contentAlignment=if(mine) Alignment.CenterEnd else Alignment.CenterStart) {
                                androidx.compose.foundation.text.selection.SelectionContainer(Modifier.widthIn(max=if(mine) 350.dp else 372.dp)
                                    .then(if(steps.isNotEmpty()) Modifier.clickable(onClickLabel="How I did this") { showSteps=true } else Modifier)
                                    .background(if(mine) scheme.primary else scheme.surfaceVariant,RoundedCornerShape(topStart=18.dp,topEnd=if(mine) 6.dp else 18.dp,bottomEnd=18.dp,bottomStart=18.dp)).padding(15.dp,12.dp)) {
                                    Text(text,color=if(mine) scheme.onPrimary else scheme.onSurface,style=MaterialTheme.typography.bodyLarge,fontSize=18.sp,lineHeight=23.sp,letterSpacing=(-.28).sp)
                                }
                            }
                        }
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
                    Page.Tasks -> {
                        var details by remember(id) { mutableStateOf(false) }
                        var snooze by remember(id) { mutableStateOf(false) }
                        TaskRow(row,{details=true},{snooze=true}) { done ->
                            act("tracking.setDone",obj("id" to id,"done" to done))
                        }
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
                                        TextButton(onClick={details=false;snooze=true}) { Text("Snooze") }
                                        Command("Dismiss", "tracking.dismiss", obj("id" to id), true)
                                        TextButton(onClick = { details = false; openChat(row.getString("chatId")) }) { Text("Open in chat") }
                                        TextButton(modifier = Modifier.testTag("detailDone"), enabled = !busy, onClick = {
                                            act("tracking.setDone", obj("id" to id, "done" to !closed))
                                        }) { Text(if (closed) "Mark not done" else "Mark done") }
                                    }
                                }, confirmButton = { TextButton(onClick = { details = false }) { Text("Close") } })
                        }
                    }
                    Page.Feed -> {
                        var options by remember(id) { mutableStateOf(false) }
                        var swiped by remember(id) { mutableStateOf(false) }
                        val source = when {
                            row.optString("sourceType") == "gmail" || row.optString("sourceUrl").startsWith("https://mail.google.com/") -> "Gmail"
                            else -> row.optString("sourceType").replaceFirstChar { it.uppercase() }
                        }
                        val label = row.optString("sourceLabel", android.net.Uri.parse(row.optString("sourceUrl")).host.orEmpty())
                        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(5.dp)) {
                            val tint=when(source) { "Calendar" -> Color(0xff508b71); "Gmail" -> scheme.tertiary; else -> scheme.primary }
                            Box(Modifier.size(24.dp).background(tint.copy(alpha=.14f),RoundedCornerShape(6.dp)),contentAlignment=Alignment.Center) { Glyph(source,tint,13) }
                            Text(if (label.startsWith("$source · ")) label else if (source=="Web" && label.isNotBlank()) label else listOf(source,label).filter { it.isNotBlank() }.joinToString(" · "),
                                style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant,maxLines=1,modifier=Modifier.weight(1f,fill=false))
                            Text("· "+android.text.format.DateFormat.getTimeFormat(this@MainActivity).format(java.util.Date(row.optLong("updatedAt"))),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                        }
                        Text(row.getString("title"), style = MaterialTheme.typography.titleMedium,
                            modifier = Modifier.fillMaxWidth().pointerInput(id) {
                                detectTapGestures(onLongPress = { options = true })
                            }.pointerInput(id) {
                                var dx = 0f
                                detectHorizontalDragGestures(onDragStart = { dx = 0f },
                                    onDragEnd = { if (dx < -48.dp.toPx()) swiped = true }
                                ) { _, delta -> dx += delta }
                            })
                        if (swiped) TextButton(onClick = { act("feed.hide", obj("id" to id)) }) { Text("Hide") }
                        if (options) AlertDialog(onDismissRequest = { options = false },
                            title = { Text(row.getString("title")) },
                            text = { Column {
                                Source(row)
                                if (row.has("searchQuery")) Text("Found by searching “" + row.getString("searchQuery") + "”")
                                TextButton(onClick = {
                                    options = false
                                    quotePost(row)
                                }) { Text("Open in chat") }
                                Command("Hide", "feed.hide", obj("id" to id))
                                Command("Less like this", "feed.lessLikeThis", obj("id" to id))
                                Command("Add to To-do", "feed.track", obj("id" to id))
                            } }, confirmButton = { TextButton(onClick = { options = false }) { Text("Close") } })
                        Text(row.optString("body"),color=scheme.onSurfaceVariant,style=MaterialTheme.typography.bodyLarge)
                        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                            ChipAction("Add to To-do","To-do") { act("feed.track",obj("id" to id)) }
                            ChipAction("Ask about this","Chat") { quotePost(row) }
                            Spacer(Modifier.weight(1f))
                            IconAction("More","Post actions") { options=true }
                        }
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
    private fun CallApproval(request:JSONObject) {
        val id=request.getInt("id")
        fun decide(decision:String) {
            if(callChat!=chat || !unlocked || !foregroundVerified || requests.none { it.optInt("id")==id }) return
            val client=connection ?: return
            if(busy) return
            warning=""
            busy=true
            fun completed(message:String) {
                busy=false
                warning=message
                refresh()
            }
            client.call("approvals.decide",obj("id" to id,"decision" to decision),
                failure={ completed(it) }) { completed("") }
        }
        Column(Modifier.fillMaxWidth().background(scheme.surface,RoundedCornerShape(14.dp)).padding(16.dp),
            verticalArrangement=Arrangement.spacedBy(10.dp),horizontalAlignment=Alignment.CenterHorizontally) {
            val says=request.optString("says","")
            Text(request.getString("action"),if(says.isBlank()) Modifier else Modifier.background(scheme.background,RoundedCornerShape(12.dp)).padding(10.dp),
                style=MaterialTheme.typography.bodyMedium,textAlign=androidx.compose.ui.text.style.TextAlign.Center)
            if(says.isNotBlank()) Text("KrewBot says: $says",style=MaterialTheme.typography.bodyMedium,
                color=scheme.onSurfaceVariant,textAlign=androidx.compose.ui.text.style.TextAlign.Center)
            Row(horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                OutlinedButton(enabled=!busy,onClick={decide("reject")}) { Text("Not now") }
                Button(enabled=!busy,onClick={decide("approve")}) { Text("Approve") }
            }
        }
    }

    @Composable
    private fun VoiceScreen(name:String) {
        val pending=requests.minByOrNull { it.getInt("id") }
        val active=callState=="Listening" && !muted
        Column(Modifier.fillMaxSize(),horizontalAlignment=Alignment.CenterHorizontally) {
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal=24.dp,vertical=12.dp),
                verticalArrangement=Arrangement.spacedBy(24.dp,Alignment.CenterVertically),
                horizontalAlignment=Alignment.CenterHorizontally) {
                Column(horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(6.dp)) {
                    Text(name,Modifier.testTag("assistant").clickable {
                        prompt("End the voice call to open the assistant panel?") { panelOrigin=page; show(Page.Schedules) }
                    },style=MaterialTheme.typography.titleLarge)
                    Text(callState,color=scheme.onSurfaceVariant)
                }
                val levels=speech.levels
                Row(Modifier.fillMaxWidth().height(64.dp),horizontalArrangement=Arrangement.spacedBy(4.dp,Alignment.CenterHorizontally),
                    verticalAlignment=Alignment.CenterVertically) {
                    repeat(32) { i ->
                        Box(Modifier.width(4.dp).height(maxOf(4f,(levels.getOrNull(i)?:0f)*64f).dp)
                            .background(scheme.primary.copy(alpha=if(active) 1f else .35f),capsule))
                    }
                }
                Text(callText.ifEmpty { " " },maxLines=3,color=scheme.onSurfaceVariant,
                    textAlign=androidx.compose.ui.text.style.TextAlign.Center)
                if(pending!=null) key(pending.getInt("id")) { CallApproval(pending) }
            }
            Row(Modifier.padding(bottom=32.dp),horizontalArrangement=Arrangement.spacedBy(40.dp)) {
                IconButton(enabled=callState in listOf("Listening","Muted","Waiting for approval"),onClick={
                    muted=!muted
                    if(pending==null) {
                        if(muted) { speech.close();callState="Muted" } else dictate()
                    }
                },modifier=Modifier.size(64.dp).background(scheme.surface,capsule)
                    .semantics { contentDescription=if(muted) "Unmute" else "Mute" }) {
                    Glyph("Dictate",scheme.onSurface,24)
                    if(muted) Text("╲",color=scheme.onSurface,fontSize=24.sp)
                }
                IconButton(onClick={endSpeech()},modifier=Modifier.size(64.dp).background(Color(0xffff3b30),capsule)
                    .semantics { contentDescription="End voice" }) { Glyph("End voice",Color.White,26) }
            }
        }
    }

    @Composable
    private fun ApprovalReceipt(approval: JSONObject) {
        val status = approval.getString("status")
        val verdict = when (status) {
            "approved" -> "Approved"
            "used" -> "Approval used"
            "rejected" -> "Rejected"
            "expired" -> "Expired"
            else -> return
        }
        val reason = approval.optString("expiredReason").takeIf { it.isNotBlank() }?.let { " ($it)" }.orEmpty()
        val message = "$verdict$reason: ${approval.getString("action")}"
        var expanded by remember(approval.getInt("id")) { mutableStateOf(false) }
        ToolChip(message.replace('\n', ' '), if (status == "used" || status == "approved") "done" else "denied",
            expanded = expanded) { expanded = !expanded }
        if (expanded) ToolDetail(verdict + reason, approval.getString("action"))
    }

    @Composable
    private fun ToolDetail(title: String, value: String) {
        Column(Modifier.fillMaxWidth().background(scheme.surfaceVariant, RoundedCornerShape(12.dp)).padding(12.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            androidx.compose.foundation.text.selection.SelectionContainer {
                Text(value, style = MaterialTheme.typography.bodyMedium)
            }
        }
    }

    @Composable
    private fun ApprovalCard(row: JSONObject, compact: Boolean) {
        Column(Modifier.fillMaxWidth().raised().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            RequestActions(row, compact)
            if (compact && !row.optBoolean("offersAlways")) Spacer(Modifier.height(2.dp))
        }
    }

    @Composable
    @OptIn(ExperimentalLayoutApi::class)
    private fun RequestActions(row: JSONObject, compact: Boolean) {
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
            Box(Modifier.background(scheme.tertiary.copy(alpha=.14f),RoundedCornerShape(10.dp)).padding(8.dp)) { Glyph("Approval",scheme.tertiary,18) }
            Text(if(row.isNull("draft")) "Okay to go ahead?" else "Send this answer?",style=MaterialTheme.typography.titleMedium)
        }
        Text(row.getString("action"),Modifier.fillMaxWidth().background(scheme.background,RoundedCornerShape(10.dp)).padding(10.dp))
        // Assistant-provided explanations must remain plain text, separate from the page action.
        if (!row.isNull("says")) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Glyph("Chat", dp = 18)
            Text("KrewBot says: " + row.getString("says"), style = MaterialTheme.typography.bodyMedium)
        }
        var edit by remember(row.optInt("id")) { mutableStateOf(row.optString("draft")) }
        if (row.has("draft")) OutlinedTextField(edit, { edit = it }, label = { Text("Draft") })
        row.optString("kindLabel").takeIf { it.isNotBlank() }?.let { label ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Glyph(if (row.optBoolean("critical")) "Shield" else "Tag", scheme.onSurfaceVariant, 14)
                Text(label, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            }
        }
        val always = row.optBoolean("offersAlways") && !row.has("draft")
        val alwaysLabel = row.optString("alwaysLabel", "Always allow")
        val warning = row.optString("alwaysWarning")
        @Composable fun decision(approve: Boolean) {
            Button(colors = if (approve) ButtonDefaults.buttonColors() else ButtonDefaults.filledTonalButtonColors(contentColor = scheme.primary),
                contentPadding = PaddingValues(horizontal = 17.dp, vertical = 12.dp),
                enabled = !busy && (!approve || !row.has("draft") || edit.isNotBlank()), onClick = {
                    val answer = obj("id" to row.getInt("id"), "decision" to if (approve) "approve" else "reject")
                    if (approve && row.has("draft")) answer.put("text", edit)
                    act("approvals.decide", answer)
                }) { Text(if (approve) "Allow once" else "Don't allow", fontSize = 17.sp) }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp),
            maxItemsInEachRow = if (always) 1 else 2) {
            decision(true)
            if (always) FilledTonalButton(enabled = !busy, colors = ButtonDefaults.filledTonalButtonColors(contentColor = scheme.primary), onClick = {
                val scope = row.optString("kindLabel", row.getString("action"))
                prompt("$alwaysLabel? $scope. $warning") {
                    act("approvals.decide", obj("id" to row.getInt("id"), "decision" to "approve", "always" to true))
                }
            }) { Text(alwaysLabel, fontSize = 17.sp) }
            decision(false)
        }
        if (!compact && row.has("expiresAt")) ApprovalExpiry(row.getLong("expiresAt"))
        if (always) {
            if (warning.isNotBlank()) Text("Always allow: $warning", style = MaterialTheme.typography.labelSmall, color = scheme.error)
            Text(if (row.optString("kind") == "connection")
                "Always allow sets this to Always in Settings → Connections, where you can put it back to Ask."
                else "$alwaysLabel stops asking for this. You can put it back to Ask in Settings → Privacy & Security.",
                style = MaterialTheme.typography.labelSmall, color = scheme.onSurfaceVariant)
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
    private fun ConnectorPermission(title:String,choice:String,automatic:String,update:(Any)->Unit) {
        var choosing by remember { mutableStateOf(false) }
        val options=mapOf("allow" to "Always","ask" to "Ask","deny" to "Off")
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            Text(title,Modifier.weight(1f))
            Box {
                TextButton(enabled=!busy,onClick={choosing=true},modifier=Modifier.testTag("permission-$title")) {
                    Text(options[choice] ?: automatic)
                }
                DropdownMenu(expanded=choosing,onDismissRequest={choosing=false}) {
                    DropdownMenuItem(text={Text(automatic)},onClick={choosing=false;update(JSONObject.NULL)})
                    for((value,label) in options) DropdownMenuItem(text={Text(label)},onClick={choosing=false;update(value)})
                }
            }
        }
    }

    private fun connectorDetails(row:JSONObject) {
        val mac=row.optString("kind")=="mac"
        val name=row.getString("name")
        val host=row.optString("url")
        val params=obj("id" to row.getString("id"))
        popup = {
            var current by remember(row) { mutableStateOf(row) }
            var problem by remember(row) { mutableStateOf("") }
            fun change(method:String,arguments:JSONObject) {
                val client=connection ?: return
                if(busy) return
                busy=true
                problem=""
                client.call(method,arguments,failure={busy=false;problem=it}) {
                    current=it.getJSONObject("connector")
                    busy=false
                    refresh()
                }
            }
            val remove: @Composable () -> Unit = {
                TextButton(onClick = {
                    val title=if(mac) "Remove $name? It stops, and $host forgets its setup. The program itself stays installed." else "Remove $name?"
                    prompt(title) { act("connectors.remove", params) }
                }) { Text("Remove app", color=scheme.error) }
            }
            if (!mac) {
                AlertDialog(onDismissRequest = { popup = null }, title = { Text(name) },
                    text = { Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(12.dp)) {
                        Text(host)
                        Text(row.optString("status"))
                        remove()
                    } }, confirmButton = { TextButton(onClick = { popup = null }) { Text("Back") } })
            } else ConnectionPage(name) {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(top=36.dp,bottom=16.dp),
                    verticalArrangement=Arrangement.spacedBy(8.dp)) {
                    FormGroup {
                        Row(Modifier.fillMaxWidth().heightIn(min=40.dp),verticalAlignment=Alignment.CenterVertically) {
                            Text("Runs on",Modifier.weight(1f))
                            Text(host,Modifier.weight(1f),color=scheme.onSurfaceVariant,textAlign=androidx.compose.ui.text.style.TextAlign.End)
                        }
                        HorizontalDivider(color=scheme.outlineVariant)
                        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                            Text("On",Modifier.weight(1f))
                            Switch(checked=current.getBoolean("enabled"),enabled=!busy,modifier=Modifier.testTag("connector-on"),
                                onCheckedChange={change("connectors.setEnabled",obj("id" to row.getString("id"),"enabled" to it))})
                        }
                    }
                    HelpText("Works while that Mac is awake with KrewBot open, and only in your own chats.")
                    if(problem.isNotEmpty()) Text(problem,color=scheme.error)
                    GroupTitle("Tools")
                    FormGroup {
                        ConnectorPermission("All tools",current.optString("choice"),"Each tool's default") {
                            change("connectors.setPermission",obj("id" to row.getString("id"),"permission" to it))
                        }
                        for(tool in current.rows("tools")) key(tool.getString("name")) {
                            HorizontalDivider(color=scheme.outlineVariant)
                            val effective=when(tool.optString("permission",if(tool.optBoolean("allowed")) "allow" else "ask")) {
                                "allow" -> "Always"
                                "ask" -> "Ask"
                                else -> "Off"
                            }
                            ConnectorPermission(tool.optString("title",tool.getString("name")),tool.optString("choice"),"Auto · $effective") {
                                change("connectors.setPermission",obj("id" to row.getString("id"),"tool" to tool.getString("name"),"permission" to it))
                            }
                            if(!tool.isNull("description")) Text(tool.optString("description"),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                        }
                    }
                    HelpText("Auto runs reads and ordinary changes. Deleting, sending, posting, sharing, paying and deploying require approval. Off hides the tool.")
                    Spacer(Modifier.height(12.dp))
                    FormGroup { remove() }
                }
            }
        }
    }

    @Composable
    private fun ConnectionPage(title:String, body:@Composable ColumnScope.()->Unit) {
        androidx.compose.ui.window.Dialog(onDismissRequest={ popup=null },
            properties=androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)) {
            val background=if (scheme.background.luminance()>.5f) Color(0xfff2f2f7) else Color(0xff1c1c1e)
            val view=androidx.compose.ui.platform.LocalView.current
            SideEffect {
                (view.parent as? androidx.compose.ui.window.DialogWindowProvider)?.window?.let { window ->
                    val bars=androidx.core.view.WindowCompat.getInsetsController(window,view)
                    bars.isAppearanceLightStatusBars=background.luminance()>.5f
                    bars.isAppearanceLightNavigationBars=background.luminance()>.5f
                }
            }
            Column(Modifier.fillMaxSize().background(scheme.background.copy(alpha=0.8f)).safeDrawingPadding().padding(top=21.dp)
                .background(background,RoundedCornerShape(topStart=42.dp,topEnd=42.dp))
                .padding(horizontal=18.dp,vertical=6.dp)) {
                Box(Modifier.fillMaxWidth(),contentAlignment=Alignment.Center) {
                    Text(title,Modifier.padding(horizontal=50.dp),style=MaterialTheme.typography.titleMedium,maxLines=2)
                    Box(Modifier.align(Alignment.CenterStart)) { IconAction("Back",round=true) { popup=null } }
                }
                body()
            }
        }
    }

    @Composable
    private fun MacSummary(row:JSONObject) {
        val count=row.rows("tools").size
        Text("On "+row.getString("url")+" · "+count+if(count==1) " tool" else " tools",
            style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
    }

    @Composable
    private fun More(row: JSONObject, target:Page=page) {
        val id = row.optString("id")
        val params = obj("id" to id)
        val name = row.optString("name")
        val title = row.optString("title").ifBlank { name }
        val enabled = row.optBoolean("enabled")
        val toggle = if (enabled) "Disable" else "Enable"
        if (title.isNotBlank() && target==page && page !in listOf(Page.Library, Page.Connectors, Page.Settings)) Text(title, style = MaterialTheme.typography.titleMedium)
        when (target) {
            Page.Settings -> when (category) {
                "Account" -> {
                    SectionIntro(category,"Your KrewBot account, only for cloud features.")
                    val person=account
                    if(person==null) {
                        GroupTitle("KrewBot account")
                        FormGroup { Text("This build of KrewBot can’t sign in with Google. Pair your devices with a code instead.") }
                        HelpText("KrewBot account access is unavailable in this build. Use a pairing code to connect another device.")
                    } else AccountSection(person, privateServers?.join, hosting?.checkout, if (hosting?.checkout == null) null else ({ buying = true }))
                    FormGroup { TextButton(onClick={switch(null)}) { Text("⊕  Add an assistant…") } }
                    HelpText("Another Mac, a server or KrewBot Cloud. With two or more, they show side by side to switch between.")
                    hosting?.takeIf { it.checkout==null }?.let { HostingScreen(it,null,true,{ raw -> link=raw }) {} }
                    if (BuildConfig.DEBUG && previewBuild) ResetDevice { switch(null,true,true) }
                }
                "Advanced" -> {
                    SectionIntro(category,"The background check-in, Tailscale, and server details.")
                    row.optJSONObject("checkIn")?.let { check ->
                        CheckInGroup(check,!guest && !busy) { field,value ->
                            act("settings.setCheckIn",obj(field to value))
                        }
                    }
                    GroupTitle("Reach it over your own tailnet")
                    FormGroup { Text("Use the Tailscale app on this device to reach your Mac over your tailnet.",color=scheme.onSurfaceVariant) }
                    GroupTitle("About")
                    FormGroup { SettingLine("Version",row.getString("version")) }
                    TextButton(onClick={show(Page.Schedules)}) { Text("Schedules") }
                }
                "KrewBot" -> {
                    SectionIntro(category,"The assistant's name and look, what it calls you, and its soul and memory.")
                    Text("Assistant",Modifier.padding(start=16.dp,top=18.dp),style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
                    AssistantNames(if(guest) null else row.getString("assistantName"),row.optString("userName"),busy) { method,value ->
                        act(method,obj("name" to value))
                    }
                    Text("Look",Modifier.padding(start=16.dp,top=18.dp),style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
                    val look=row.optJSONObject("appearance")
                    AppearanceChoices(look?.optString("avatarColor") ?: "coral",look?.optString("theme") ?: "system",!busy) { field,value ->
                        act("settings.setAppearance",obj(field to value))
                    }
                    Text("The color of the assistant's face, and light or dark, on all your devices.",
                        Modifier.padding(horizontal=12.dp),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                    Text("Soul and memory",Modifier.padding(start=16.dp,top=10.dp),style=MaterialTheme.typography.titleMedium,color=scheme.onSurfaceVariant)
                    connection?.let { MemoryCards(it) }
                }
                "Usage" -> {
                    SectionIntro(category,"The tokens the assistant used, and how full each chat’s context is.")
                    RemoteGroup(connection,"usage.get",revision) { UsageGroups(it) }
                }
                "Devices" -> {
                    RemoteGroup(connection,"devices.list",revision) { data ->
                        val devices=data.rows("devices")
                        val clients=devices.filterNot { it.optBoolean("isHost") }
                        for(device in clients) {
                            val id=device.getString("id")
                            Row(Modifier.fillMaxWidth().raised().padding(14.dp),verticalAlignment=Alignment.CenterVertically,
                                horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                                Box(Modifier.background(scheme.primaryContainer,RoundedCornerShape(10.dp)).padding(10.dp)) { Glyph("Devices",scheme.primary) }
                                Column(Modifier.weight(1f)) {
                                    Text(device.getString("name"),style=MaterialTheme.typography.titleMedium)
                                    if(id==thisDevice) Text("This device",style=MaterialTheme.typography.bodySmall,color=scheme.primary)
                                    val date=java.text.DateFormat.getDateInstance().format(java.util.Date(device.getLong("pairedAt")))
                                    Text("Paired "+date+if(device.optBoolean("connected")) " · connected" else "",style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                                }
                                if(!guest && id!=thisDevice && device.optString("joinedVia")!="account" && clients.any { it.optString("id")==thisDevice }) IconAction("Trash","Remove "+device.getString("name")) {
                                    prompt("Remove "+device.getString("name")+"?") { act("devices.remove",obj("deviceId" to id)) }
                                }
                            }
                        }
                        if(!guest && clients.any { it.optString("id")==thisDevice && it.optString("role")!="guest" }) InviteDevice()
                    }
                }
                "Connections" -> {
                    SectionIntro(category,"Accounts, apps and services the assistant can use, with what it may do in each, the vault, skills, and reaching it away from home.")
                    RemoteGroup(connection,"connections.list",revision) { data ->
                        val entries=data.rows("connections")
                        for ((group,label) in listOf("device" to "Your Device","productivity" to "Apps")) {
                            GroupTitle(label)
                            FormGroup {
                                for (entry in entries.filter { it.optString("group")==group }) {
                                    SettingLine(entry.getString("name"),"View",icon=when(entry.getString("name")) {
                                        "Apple Calendar" -> "Calendar"
                                        "Apple Reminders" -> "To-do"
                                        "Apple Contacts" -> "Account"
                                        else -> "Connections"
                                    }) {
                                        popup={
                                            AlertDialog(onDismissRequest={popup=null},title={Text(entry.getString("name"))},
                                                text={Column(Modifier.verticalScroll(rememberScrollState())) { More(entry,Page.Connections) }},
                                                confirmButton={TextButton(onClick={popup=null}) { Text("Close") }})
                                        }
                                    }
                                    HorizontalDivider(color=scheme.outlineVariant)
                                }
                                if(group=="productivity") RemoteGroup(connection,"connectors.list",revision) { result ->
                                    for(connector in result.rows("connectors")) {
                                        Row(Modifier.fillMaxWidth().clickable {
                                            if(connector.optString("kind")=="mac") connectorDetails(connector)
                                            else show(Page.Connectors)
                                        }.padding(vertical=8.dp),
                                            verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                                            Box(Modifier.background(scheme.primaryContainer,RoundedCornerShape(8.dp)).padding(6.dp)) {
                                                Glyph("Connections",scheme.primary,20)
                                            }
                                            Column(Modifier.weight(1f)) {
                                                Text(connector.getString("name"),style=MaterialTheme.typography.titleMedium)
                                                if(connector.optString("kind")=="mac") MacSummary(connector)
                                                if(connector.optString("status")=="error") Text("Couldn't connect just now. Try again in a moment.",
                                                    color=scheme.error,style=MaterialTheme.typography.bodySmall)
                                            }
                                            Glyph("Forward",scheme.onSurfaceVariant,16)
                                        }
                                        HorizontalDivider(color=scheme.outlineVariant)
                                    }
                                }
                                if(group=="productivity") TextButton(onClick={ connection?.call("apps.directory") {
                                    if(page==Page.Settings && category=="Connections") directory(it.rows("apps"))
                                } }) { Text("＋  Add an app…") }
                            }
                        }
                        HelpText("Google Calendar, Gmail, Apple Mail and hundreds more. Set what each app may do, which actions need your approval and which are always off.")
                        for(target in listOf(Page.Connectors,Page.Accounts,Page.VaultItems,Page.Skills,Page.Browsers))
                            FormGroup { SettingLine(target.label,"View") { show(target) } }
                    }
                }
                "Privacy & Security" -> {
                    val locked = row.getJSONObject("passcode").getBoolean("set")
                    SectionIntro(category,"What the assistant can reach, the passcode and the app lock, what macOS lets KrewBot do, and keeping the Mac awake.")
                    GroupTitle("System permissions")
                    FormGroup {
                        val full=row.optBoolean("fullAccess")
                        val headless=row.optBoolean("headless")
                        Row(verticalAlignment=Alignment.CenterVertically) {
                            Text(if(headless) "Full access" else "Full access to the Mac running KrewBot",Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                            Switch(full,{next ->
                                prompt(if(next)"Allow full access to your Mac?" else "Limit access to the workspace?") {
                                    act("settings.setFullAccess",obj("enabled" to next))
                                }
                            },enabled=!headless && (!guest || full) && !busy)
                        }
                        HorizontalDivider(color=scheme.outlineVariant)
                        Text(if(headless) "Always on for a KrewBot server. The approval rules decide what needs your OK."
                            else "Off lets the assistant use its workspace and memory folders and ask to step outside them. On lets it work anywhere on this Mac, still under the approval rules.",
                            style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                    }
                    HelpText("The boundary the assistant works within. Only you change these here.")
                    GroupTitle("Your Mac’s permissions")
                    var refreshPermissions by remember { mutableIntStateOf(0) }
                    RemoteGroup(connection,"mac.permissions",refreshPermissions) { data ->
                        FormGroup {
                            if (!data.optBoolean("connected")) Text("Your Mac isn’t connected. Open KrewBot on it to see what macOS lets it do.",color=scheme.onSurfaceVariant)
                            for(permission in data.rows("permissions")) SettingLine(permission.getString("name"),permission.getString("state"))
                            FilledTonalButton(onClick={refreshPermissions++}) { Text("Check again") }
                        }
                    }
                    HelpText("What macOS lets KrewBot do on your Mac. They belong to the Mac itself.")
                    GroupTitle("Set to Always by you")
                    RemoteGroup(connection,"always.list",revision) { data ->
                        FormGroup {
                            if(data.rows("always").isEmpty()) Text("Nothing yet. When the assistant asks, Always allow on the card puts that kind of action here.",color=scheme.onSurfaceVariant)
                            for(entry in data.rows("always")) More(entry,Page.Permissions)
                        }
                    }
                    GroupTitle("Passcode")
                    if (!guest) Row {
                        TextButton(onClick = {
                            if (locked) form("Change passcode", "passcode.set", obj(), "current" to "Current passcode",
                                "code" to "New passcode", "repeat" to "Repeat passcode")
                            else form("Set passcode", "passcode.set", obj(), "code" to "New passcode", "repeat" to "Repeat passcode")
                        }) { Text(if (locked) "Change passcode" else "Set passcode") }
                        if (locked) TextButton(onClick = {
                            form("Turn off passcode?", "passcode.clear", obj(), "current" to "Current passcode")
                        }) { Text("Turn off passcode") }
                    }
                    Text("Improve KrewBot", style=MaterialTheme.typography.titleMedium)
                    Column(Modifier.fillMaxWidth().raised()) {
                        UsagePreference(false)
                        if (!guest && row.has("shareConversations")) {
                            HorizontalDivider()
                            SharingPreference(row, false)
                        }
                    }
                }
                "Model" -> {
                    SectionIntro(category,"The model the assistant runs on, and where web searches go.")
                    val model = row.getJSONObject("model")
                    GroupTitle("Model")
                    val provider=model.optString("provider")
                    var changing by remember(provider) { mutableStateOf(provider.isBlank() || !row.optBoolean("setupDone") && model.optString("status")=="not_configured") }
                    if (provider.isNotBlank()) FormGroup {
                        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                            Glyph("Model",scheme.tertiary)
                            Column(Modifier.weight(1f)) {
                                Text(when(provider) {
                                    "claude-subscription" -> "Claude subscription"
                                    "chatgpt-subscription" -> "ChatGPT subscription"
                                    "mac-local" -> "On this Mac"
                                    "opencode-free" -> "OpenCode free"
                                    else -> provider
                                },style=MaterialTheme.typography.titleMedium)
                                Text(when(model.optString("status")) {
                                    "ok" -> "Connected"
                                    "needs_replacing" -> "Sign in again"
                                    "not_configured" -> "Not configured"
                                    else -> "Not used yet"
                                },style=MaterialTheme.typography.bodySmall)
                            }
                            if (!guest) FilledTonalButton(onClick={ changing=!changing }) { Text(if(changing) "Done" else "Change…") }
                        }
                    }
                    if (provider!="mac-local") ModelChoices(model)
                    if (!guest && (changing || model.optString("status")=="needs_replacing")) {
                        GroupTitle("Change provider")
                        ProviderChoices(model,false)
                        Command("Use OpenCode free", "settings.setModel", obj("provider" to "opencode-free"), true)
                    }
                    if (!guest) row.optJSONObject("localModel")?.let { local ->
                        LocalModels(local, model) { method, params ->
                            if (method == "localModel.delete") act(method, params)
                            else prompt("Apply these Mac model settings? The Mac may download a model.") { act(method, params) }
                        }
                    }
                    row.optJSONObject("webSearch")?.let { search ->
                        GroupTitle("Web search")
                        FormGroup {
                            SettingLine("Searches go to",search.optString("service","Off"))
                            if(guest) return@FormGroup
                            HorizontalDivider(color=scheme.outlineVariant)
                            var token by remember { mutableStateOf("") }
                            OutlinedTextField(token,{ token=it.take(500) },Modifier.fillMaxWidth(),singleLine=true,
                                placeholder={Text("Tavily key (optional fallback)")},
                                visualTransformation=PasswordVisualTransformation(),
                                keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Password))
                            FilledTonalButton(enabled=!busy && token.trim().length>=10,onClick={
                                act("settings.setSearchKey",obj("service" to "tavily","key" to token.trim()))
                                token=""
                            }) { Text("Save key") }
                            if(search.optBoolean("tavilyKey")) TextButton(onClick={
                                prompt("Remove the Tavily key?") { act("settings.setSearchKey",obj("service" to "tavily")) }
                            }) { Text("Remove key") }
                        }
                    }
                    if (!row.optBoolean("setupDone")) Command("Finish setup", "setup.finish", obj(), true)
                }
                "Alpha features" -> {
                    if (row.has("alpha")) for (feature in row.rows("alpha")) {
                        Text(feature.optString("description"))
                        val on = feature.optBoolean("enabled")
                        Command((if (on) "Disable " else "Enable ") + feature.getString("title"), "settings.setAlpha",
                            obj("id" to feature.getString("id"), "enabled" to !on), true)
                    }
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
                val detail=listOf(name.substringAfterLast('.', "").uppercase(),android.text.format.Formatter.formatShortFileSize(this,row.optLong("size"))).filter { it.isNotBlank() }.joinToString(" · ")
                fun save() {
                    downloadId=id
                    saveFile.launch(name.substringAfterLast('/'))
                }
                if (librarySection(row)=="Media") {
                    MediaTile(connection,row,::save) {
                        prompt("Delete $name?") { act("library.delete",params) }
                    }
                    return
                }
                LibraryRow(name,detail,false,false,{
                    if (row.optString("mime").startsWith("text/") || name.endsWith(".md") || name.endsWith(".txt"))
                        connection?.preview(id) { value ->
                            if (page == Page.Library) popup = {
                                AlertDialog(onDismissRequest = { popup = null }, title = { Text(name) },
                                    text = { Text(value, Modifier.verticalScroll(rememberScrollState())) },
                                    confirmButton = { TextButton(onClick = { popup = null }) { Text("Close") } })
                            }
                        }
                    else save()
                }) { close ->
                    DropdownMenuItem(text={Text("Save file")},onClick={close();save()})
                    DropdownMenuItem(text={Text("Delete file",color=scheme.error)},onClick={
                        close()
                        prompt("Delete $name?") { act("library.delete",params) }
                    })
                }
            }
            Page.Workers -> {
                Text(row.optString("doing", row.optString("state")))
                Text(row.optString("result"))
                TextButton(modifier=Modifier.testTag("work-"+row.optString("title")),onClick = { openChat(id, true) }) { Text("Open work") }
                if (row.optString("state") in listOf("waiting", "running"))
                    Command("Stop work", "workers.stop", params, true)
            }
            Page.Browsers -> BrowserControls(row)
            Page.Devices -> {
                Text(row.optString("platform") + if (row.optBoolean("connected")) " · Online" else " · Offline")
                if (guest && thisDevice.isNotBlank() && id==thisDevice) Command("Leave this assistant", "devices.remove", obj("deviceId" to id), true)
                else if (!guest && thisDevice.isNotBlank() && id!=thisDevice && !row.optBoolean("isHost") && row.optString("joinedVia")!="account") Command("Remove device", "devices.remove", obj("deviceId" to id), true)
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
                val mac=row.optString("kind")=="mac"
                val host=row.optString("url")
                TextButton(onClick = { connectorDetails(row) }) { Text(name) }
                if (row.optString("status") == "error") Text("Couldn't connect just now")
                if(mac) MacSummary(row) else {
                    Text(host)
                    Text(row.optString("status"))
                }
                Command(toggle, "connectors.setEnabled", obj("id" to id, "enabled" to !enabled), true)
                if (row.has("tools")) for (tool in row.rows("tools")) {
                    Text(tool.optString("title", tool.optString("name")))
                    val allowed = tool.optBoolean("allowed")
                    Command(if (allowed) "Disallow" else "Allow", "connectors.setToolAllowed",
                        obj("id" to id, "tool" to tool.getString("name"), "allowed" to !allowed), true)
                }
                if(!mac) Command("Remove connector", "connectors.remove", params, true)
            }
            Page.Accounts -> {
                Text(row.optString("email"))
                Text(row.optString("status"))
                Command("Remove account", "accounts.remove", params, true)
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
    private fun ProviderChoices(model:JSONObject, onboarding:Boolean) {
        var more by remember { mutableStateOf(false) }
        val expanded=if(onboarding) setupStep==4 else more
        fun apiKey(provider:String) {
            form("Use $provider","settings.setModel",obj("provider" to provider),"token" to "API key","model" to "Model ID")
        }
        fun signIn(id:String) {
            act("settings.signIn.start",obj("provider" to id,"here" to false)) { result ->
                subscription=Subscription(result.getString("id"),id,result.getJSONObject("state"))
            }
        }
        if(onboarding) {
            val options=SetupProviders(model.optString("provider"),model.optString("status"))
            val current=options.connected
            var picked by remember(current) { mutableStateOf(options.initial) }
            SetupCard {
                options.rows.forEachIndexed { index,id ->
                    if(index>0) HorizontalDivider(color=scheme.outlineVariant)
                    SetupProvider(id,picked==id,current==id) { picked=id }
                }
            }
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("You can change this any time in Settings.",style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                    TextButton(onClick={
                        form("Connect Claude","settings.setModel",obj("provider" to "claude-subscription"),"token" to "Paste a token")
                    },contentPadding=PaddingValues(0.dp)) { Text("Use a Claude token",fontSize=12.sp) }
                }
                TextButton(onClick={setupStep=4},contentPadding=PaddingValues(0.dp)) {
                    ProviderLogo("claude-subscription",16)
                    ProviderLogo("openrouter",16)
                    Text("More providers",fontSize=16.sp)
                }
            }
            if(expanded) MoreProviders(info.optJSONObject("localModel")!=null && !info.optBoolean("hosted"),{setupStep=3}) { id ->
                setupStep=3
                if(id=="model-server") {
                    val client=connection
                    if(client!=null) popup={
                        ModelServerDialog(client, { popup=null }) { params,model ->
                            popup=null
                            act("localModel.setServer",params) {
                                if(connection===client) act("settings.setModel",obj("provider" to "model-server","model" to model))
                            }
                        }
                    }
                } else apiKey(id)
            }
            Column(Modifier.widthIn(max=280.dp).fillMaxWidth(),horizontalAlignment=Alignment.CenterHorizontally,
                verticalArrangement=Arrangement.spacedBy(10.dp)) {
                Button(enabled=!busy,modifier=Modifier.widthIn(max=280.dp).fillMaxWidth(),onClick={
                    when(picked) {
                        current -> act("setup.finish",obj()) { setupStep=0;show(Page.Chats) }
                        "claude-subscription","chatgpt-subscription" -> signIn(picked)
                        else -> apiKey(picked)
                    }
                }) { Text(if(picked==current) "Next" else "Connect") }
                FilledTonalButton(modifier=Modifier.widthIn(max=280.dp).fillMaxWidth(),onClick={setupStep=2}) { Text("Back") }
                TextButton(enabled=!busy,onClick=::chooseFreeModels) { Text("Use free models instead",color=scheme.onSurfaceVariant) }
            }
            return
        }
        if (!expanded) {
            Column(Modifier.fillMaxWidth().raised().padding(6.dp)) {
                for ((id,name) in listOf("claude-subscription" to "Claude","chatgpt-subscription" to "ChatGPT")) {
                    if(model.optString("provider")!=id || model.optString("status")=="needs_replacing") {
                        DrawerRow(name,if(name=="Claude") "Sparkle" else "Model",detail="Sign in with $name") {
                            signIn(id)
                        }
                        HorizontalDivider(color=scheme.outlineVariant)
                    }
                }
                DrawerRow("Gemini","Sparkle",detail="Connect with an API key") { apiKey("google") }
            }
            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween) {
                TextButton(onClick={
                    form("Connect Claude","settings.setModel",obj("provider" to "claude-subscription"),"token" to "Paste a token")
                }) { Text("Use a Claude token") }
                TextButton(onClick={more=true}) { Text("More providers") }
            }
        } else {
            var query by remember { mutableStateOf("") }
            FormGroup {
                OutlinedTextField(query,{query=it},Modifier.fillMaxWidth(),singleLine=true,label={Text("Search providers")})
                for(provider in listOf("anthropic","openai","openrouter").filter { it.contains(query,true) }) {
                    DrawerRow("Use $provider","Model") {
                        more=false
                        apiKey(provider)
                    }
                }
                TextButton(onClick={more=false}) { Text("Back to providers") }
            }
        }
    }

    @Composable
    private fun ModelChoices(model: JSONObject) {
        val provider = model.optString("provider")
        if (provider.isBlank()) return
        val roles = mutableMapOf("model" to "Chats")
        if (provider != "mac-local") {
            roles["fastModel"] = "Check-ins, Feed and titles"
            if (feature("voiceCalls")) roles["voiceModel"] = "Voice calls"
        }
        for ((key, role) in roles) {
            val current = model.optString(key).ifBlank { "Default" }
            FormGroup {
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
                },modifier=Modifier.fillMaxWidth().semantics { contentDescription="$role · $current" }) {
                    Text(role,Modifier.weight(1f),color=scheme.onSurface)
                    val display=if(current=="Default" && provider=="claude-subscription" && key=="model")
                        model.optString("engineDefault","Default (Claude Code picks)") else current
                    Text(display,Modifier.widthIn(max=190.dp),color=scheme.primary)
                    Text("  ⌄")
                }
            }
            if(key=="model" && provider=="claude-subscription") HelpText("Used in your chats. Opus is the most capable and uses your plan faster. Haiku is the quickest.")
            if(key=="fastModel") HelpText("Runs on its own a few times a day, and names new chats. A fast model keeps it light on your plan.")
        }
    }

    private var liveTabs by mutableStateOf<List<JSONObject>>(emptyList())
    private val liveTab get() = liveTabs.firstOrNull { it.optBoolean("takenOver") } ?: liveTabs.firstOrNull()
    private var watched by mutableStateOf("")
    private var frame by mutableStateOf<JSONObject?>(null)

    private fun watch(id: String) {
        if (watched.isNotEmpty()) connection?.call("browser.unwatch", obj("id" to watched))
        frame = null
        watched = id
        if (id.isNotBlank()) connection?.call("browser.watch", obj("id" to id))
    }

    private fun controlBrowser(id: String) {
        if (busy) return
        val ticket = navigation
        busy = true
        connection?.call("browser.takeOver", obj("id" to id)) {
            busy = false
            if (ticket == navigation) {
                panelOrigin = null
                show(Page.Browsers)
                watch(id)
            }
        }
    }

    @Composable
    private fun BrowserControls(row: JSONObject) {
        Text(row.optString("url"), maxLines=2)
        TextButton(onClick={ watch(row.getString("id")) }) { Text("Open browser") }
    }

    private var systemDownload: String? = null
    private var downloadId = ""
    private var destination: android.net.Uri? = null
    private val saveFile = registerForActivityResult(ActivityResultContracts.CreateDocument("*/*")) {
        destination = it
        if(it==null) { downloadId="";systemDownload=null }
        if (status == "Ready") download()
    }

    private fun download() {
        val uri = destination ?: return
        destination = null
        val path=systemDownload
        systemDownload=null
        if(path!=null) connection?.download(path,contentResolver,uri,systemFile=true)
        else if (downloadId.isNotBlank()) connection?.download(downloadId, contentResolver, uri)
        downloadId=""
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
    private fun PrivacyToggle(title: String, detail: String, value: Boolean, onboarding: Boolean,
                              enabled: Boolean = true, change: (Boolean) -> Unit) {
        val role = if (onboarding) androidx.compose.ui.semantics.Role.Checkbox else androidx.compose.ui.semantics.Role.Switch
        Row(Modifier.fillMaxWidth().toggleable(value, enabled=enabled, role=role, onValueChange=change)
            .padding(14.dp), horizontalArrangement=Arrangement.spacedBy(10.dp), verticalAlignment=if(onboarding) Alignment.Top else Alignment.CenterVertically) {
            if (onboarding) Checkbox(checked=value,onCheckedChange=null,enabled=enabled)
            Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)) {
                Text(title,fontWeight=FontWeight.SemiBold)
                Text(detail,style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
            }
            if (!onboarding) Switch(checked=value,onCheckedChange=null,enabled=enabled)
        }
    }

    @Composable
    private fun SharingPreference(row: JSONObject, onboarding: Boolean) {
        if (guest) return
        val shared = row.optBoolean("shareConversations")
        PrivacyToggle("Share my conversations to help improve KrewBot",
            "The KrewBot team can review conversations. Redaction can miss personal details. You can change this in Settings.",
            shared, onboarding, !busy) { next ->
            prompt(if (next) "Let the KrewBot team review conversations to improve the product? Redaction can miss sensitive details."
                else "Stop sharing conversations with the KrewBot team?") {
                act("settings.setShareConversations", obj("enabled" to next)) { info=it.getJSONObject("info") }
            }
        }
    }

    @Composable
    private fun UsagePreference(onboarding: Boolean) {
        var enabled by remember { mutableStateOf(usage.getBoolean("enabled", true)) }
        // As in ClientUsage.follow, a direct pairing has no relay enrollment. Keep
        // the user's preference without collecting activity or requesting a pass.
        PrivacyToggle("Share app usage on this device",
            if (enabled) "A random ID links daily activity totals and hardware details. No chat content or account IDs. This direct connection does not send usage reports."
            else "Usage sharing is off.", enabled, onboarding) { next ->
            enabled=next
            usage.edit().clear().putBoolean("enabled", next).apply()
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

    private fun directory(apps: List<JSONObject>) {
        popup = {
            var adding by remember { mutableStateOf<JSONObject?>(null) }
            var query by remember { mutableStateOf("") }
            val scroll=androidx.compose.foundation.lazy.rememberLazyListState()
            LaunchedEffect(query) { scroll.scrollToItem(0) }
            val appToAdd = adding
            val client = connection
            if (appToAdd != null && client != null) {
                AddConnector(client,appToAdd.optString("url"),appToAdd.optString("name"),
                    cancel={ adding=null },changed={ refresh() },close={ popup=null })
            } else ConnectionPage("All connections") {
                val sections=remember(query,apps) {
                    val term=query.trim()
                    val matches=apps.filter { app ->
                        app.getString("name").contains(term,true) || app.getString("description").contains(term,true)
                    }
                    val (connected,available)=matches.partition { it.optBoolean("added") }
                    val (popular,others)=available.partition { term.isEmpty() && it.optBoolean("popular") }
                    listOf("Your apps" to connected, "Most popular" to popular, "All apps" to others)
                }
                OutlinedTextField(query, { query=it }, Modifier.fillMaxWidth(), singleLine=true,
                    shape=RoundedCornerShape(28.dp), label={ Text("Search apps") })
                LazyColumn(Modifier.testTag("app-directory"),state=scroll,verticalArrangement=Arrangement.spacedBy(6.dp)) {
                    if (sections.all { it.second.isEmpty() }) item { HelpText("No more apps match.") }
                    for ((heading,entries) in sections) {
                        if (entries.isEmpty()) continue
                        item { GroupTitle(heading) }
                        items(entries) { app ->
                            FormGroup {
                                Row(verticalAlignment=Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(app.getString("name"))
                                        Text(app.getString("description"),style=MaterialTheme.typography.bodySmall,color=scheme.onSurfaceVariant)
                                    }
                                    when {
                                        app.optBoolean("added") -> Text("Added",color=scheme.onSurfaceVariant)
                                        app.optString("kind")=="mcp" -> TextButton(onClick={ adding=app }) { Text("Connect") }
                                    }
                                }
                            }
                        }
                    }
                    item { FormGroup {
                        TextButton(onClick={ adding=obj() }) { Text("＋  Add by URL…") }
                    } }
                    item { HelpText("An MCP server that runs on your Mac is added in KrewBot on that Mac.") }
                    item { GroupTitle("Composio") }
                    item { FormGroup {
                        TextButton(onClick = {
                            form("Composio", "apps.setComposioKey", obj(), "key" to "Composio API key")
                        }) { Text("Use a Composio key instead") }
                    } }
                    item { HelpText("Apps marked “via Composio” connect through it. Finish sign-in on the computer running KrewBot.") }
                }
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
            Text(when {
                part.optString("card")=="browser" && part.optJSONObject("browser")?.has("signup")!=true -> "You handed the browser back"
                part.optBoolean("declined") -> "Declined"
                else -> "Completed"
            })
            return
        }
        when (part.optString("card")) {
            "started_fresh" -> Text("Started fresh")
            "stuck" -> Command("Retry", "cards.retry", params, true)
            "browser" -> part.optJSONObject("browser")?.let {
                val id=it.getString("id")
                val mine = liveTabs.any { tab -> tab.optString("id") == id && tab.optBoolean("takenOver") }
                Text(if (mine) "The browser is yours" else "I need you in the browser",style=MaterialTheme.typography.titleMedium)
                Text(it.optString("reason"),color=scheme.onSurfaceVariant)
                Row {
                    Button(enabled=!busy,onClick = { controlBrowser(id) }) { Text("Open browser") }
                    if (mine) Command("Hand back","browser.handBack",obj("id" to id))
                }
            }
            "skill_created" -> {
                val skill = part.optString("skill")
                val removed = part.optBoolean("undone")
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Glyph("Wand", scheme.primary, 20)
                    Text(if (removed) "Removed skill $skill" else "Learned a new skill: $skill",
                        fontWeight = FontWeight.SemiBold)
                }
                if (!removed) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("I'll use it whenever it fits. Changed your mind?", Modifier.weight(1f))
                    TextButton(enabled = !busy, onClick = {
                        act("skills.undo", params) { updateLoadedMessage(it.getJSONObject("message")) }
                    }) { Text("Undo") }
                }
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
