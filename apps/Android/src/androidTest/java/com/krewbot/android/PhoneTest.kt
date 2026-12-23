package com.krewbot.android

import androidx.compose.ui.test.*
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Rule
import org.junit.Test
import org.junit.Assume.assumeNotNull

class PhoneTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()

    private fun find(label: String, part: Boolean = false): SemanticsNodeInteraction {
        val matcher = hasText(label, substring = part) or hasContentDescription(label)
        ui.waitUntil(15000) { ui.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty() }
        return ui.onNode(matcher)
    }

    private fun connectPairingLink() {
        // The keyboard can move Connect between scroll completion and touch up.
        // Invoke its accessible click action after checking visibility and validity.
        val connect = find("Connect")
        ui.waitUntil(5000) { connect.performScrollTo().isDisplayed() }
        connect.assertIsEnabled().performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
    }

    private fun enterCode(code: String) {
        find("Passcode")
        for (digit in code) find(digit.toString()).performClick()
    }

    private fun closeSettings() {
        if(ui.onAllNodesWithContentDescription("Settings categories").fetchSemanticsNodes().isNotEmpty())
            find("Settings categories").performClick()
        find("Close settings").performClick()
    }

    private fun menu(label: String) {
        if (ui.onAllNodes(hasContentDescription("Close settings") or hasContentDescription("Settings categories")).fetchSemanticsNodes().isNotEmpty())
            closeSettings()
        find("Menu").performClick()
        if(label=="Settings" || label=="Add an assistant") ui.onNodeWithContentDescription(label).performClick()
        else ui.onAllNodes(hasText(label) and hasAnyAncestor(isDialog()) and hasAnyAncestor(hasScrollAction())).onLast().performScrollTo().performClick()
    }

    private fun webButton(expected: String, click: Boolean = false) {
        val result = java.util.concurrent.atomic.AtomicReference<String>()
        fun browser(view: android.view.View): android.webkit.WebView? {
            if (view is android.webkit.WebView) return view
            if (view is android.view.ViewGroup) for (i in 0 until view.childCount) {
                browser(view.getChildAt(i))?.let { return it }
            }
            return null
        }
        ui.waitUntil(10000) {
            ui.runOnUiThread {
                browser(ui.activity.window.decorView)?.evaluateJavascript(
                    if(expected=="Sintra day trip") "document.querySelectorAll('.t')[2]?.textContent" else "document.getElementById('mark')?.textContent"
                ) { result.set(it) }
            }
            result.get() == "\"$expected\""
        }
        if (click) ui.runOnUiThread {
            browser(ui.activity.window.decorView)!!.evaluateJavascript("document.getElementById('mark').click()", null)
        }
    }

    // Use real content URIs and transfers. Replace just the system picker, which varies by device.
    private fun document(action: String, uri: android.net.Uri, label: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val filter = android.content.IntentFilter(action).apply {
            addCategory(android.content.Intent.CATEGORY_OPENABLE)
            addDataType("*/*")
        }
        val answer = android.app.Instrumentation.ActivityResult(android.app.Activity.RESULT_OK,
            android.content.Intent().setData(uri))
        val monitor = instrumentation.addMonitor(filter, answer, true)
        try {
            find(label).performClick()
            ui.waitUntil(5000) { monitor.hits > 0 }
        } finally { instrumentation.removeMonitor(monitor) }
    }

    private fun transfer() {
        val resolver = ui.activity.contentResolver
        fun file(name: String) = checkNotNull(resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            android.content.ContentValues().apply {
                put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "text/plain")
            }))
        val source = file("sample.txt")
        val target = file("copy.txt")
        val bytes = "Synthetic attachment 📎".toByteArray()
        try {
            resolver.openOutputStream(source)!!.use { it.write(bytes) }
            resolver.openOutputStream(target)!!.close()
            document(android.content.Intent.ACTION_OPEN_DOCUMENT, source, "Attach")
            find("Remove file")
            find("Message").performTextInput("From Android")
            find("Send").performClick()
            find("Save file")
            find("Received").assertIsDisplayed()
            document(android.content.Intent.ACTION_CREATE_DOCUMENT, target, "Save file")
            ui.waitUntil(10000) { resolver.openInputStream(target)!!.use { it.readBytes().contentEquals(bytes) } }
        } finally {
            resolver.delete(source, null, null)
            resolver.delete(target, null, null)
        }
    }

    private class TestStore(val link: String, override val currentPlan:String?="base") : Hosting {
        override val offers = listOf(Offer("base", "Base", "$9.99/month", "10 GB storage",2,2,232,freeWeek=true),
            Offer("plus", "Plus", "$19.99/month", "100 GB storage",4,4,256,freeWeek=true), Offer("pro", "Pro", "$39.99/month", "250 GB storage",8,8,275,freeWeek=true))
        val purchases = mutableListOf<String>()
        var authorized=false
        override suspend fun authenticate(): Boolean { authorized=true;return true }
        override suspend fun purchase(plan: String): String? {
            check(authorized)
            purchases.add(plan)
            kotlinx.coroutines.delay(600)
            return if (purchases.size == 1) link else null
        }
        override suspend fun restore() = link
        override fun legal(privacy: Boolean) = Unit
    }

    private fun captureSetup(screen: String, open:()->Unit = {}) {
        ui.waitForIdle()
        val flag = android.view.WindowManager.LayoutParams.FLAG_SECURE
        ui.runOnUiThread { ui.activity.window.clearFlags(flag) }
        val bitmap = try {
            open()
            ui.waitForIdle()
            android.os.SystemClock.sleep(450)
            checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
        } finally { ui.runOnUiThread { ui.activity.window.addFlags(flag) } }
        ui.activity.cacheDir.resolve("$screen-Light.png").outputStream().use {
            check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
        }
        bitmap.recycle()
    }

    /** The account in the phone's own Keystore and encrypted file. Only Google and the accounts service are stand-ins. */
    private fun testAccount(cloud: FakeAccounts, google: GoogleSignIn = { fakeGoogleToken(it) + java.util.UUID.randomUUID() }) =
        KrewBotAccount(cloud, EncryptedFile(ui.activity.applicationContext, "account-test"), kotlinx.coroutines.MainScope(),
            DeviceKey::load, "Test phone", google)

    @Test fun googleAccount() {
        EncryptedFile(ui.activity.applicationContext, "account-test").delete()
        val cloud = FakeAccounts(autoJoin = false)
        var closed = true
        val google: GoogleSignIn = { nonce ->
            if (closed) { closed = false; throw AccountError("cancelled") }
            fakeGoogleToken(nonce) + java.util.UUID.randomUUID()
        }
        ui.runOnUiThread { ui.activity.account = testAccount(cloud, google); ui.activity.previewBuild = false }
        find("Already have an account? Sign in").performClick()
        find("Pair with a code instead")
        captureSetup("SignIn")
        // The person closes Google's sheet. Nothing is said and the button works again.
        find("Sign in with Google").performClick()
        ui.waitUntil(5000) { !closed }
        find("Sign in with Google").assertIsEnabled()
        check(cloud.calls.isEmpty())
        cloud.refuse["google"] = "offline"
        find("Sign in with Google").performClick()
        find("Couldn't reach KrewBot. Check your connection and try again.")
        find("Sign in with Google").performClick()
        find("No assistant yet")
        find("Signed in as ann@example.com")
        captureSetup("SignedIn")
        // A new process reads the same encrypted record and the same device key.
        val again = testAccount(cloud)
        ui.runOnUiThread { ui.activity.account = again }
        find("No assistant yet")
        check(cloud.devices.size == 1)
        // Another phone on this account waits for this one to allow it.
        val key = softwareKey()
        val tablet = KrewBotAccount(cloud, MemoryStore(), kotlinx.coroutines.MainScope(), { key }, "Tablet", { fakeGoogleToken(it) + "tablet" })
        ui.runOnUiThread { tablet.perform { signIn() } }
        ui.waitUntil(5000) { tablet.did?.let { cloud.waiting(it) } == true }
        // The screen reads every 15 seconds. Don't wait for it.
        ui.runOnUiThread { again.perform { refresh() } }
        find("Tablet signed in with your Google account and wants to join your account. Allow?")
        find("Allow").performScrollTo().performClick()
        ui.waitUntil(10000) { tablet.approved }
        ui.waitUntil(5000) { ui.onAllNodesWithText("Allow").fetchSemanticsNodes().isEmpty() }
        // Removed by the other device, this phone is back at the first screen.
        ui.waitUntil(5000) { !tablet.busy }
        ui.runOnUiThread { tablet.perform { removeDevice(again.did!!) } }
        ui.waitUntil(5000) { again.did !in cloud.devices }
        ui.runOnUiThread { again.perform { refresh() } }
        ui.waitUntil(5000) { !again.signedIn }
        find("This device was signed out of KrewBot. Sign in again to get your assistants back.")
        find("Use it with your Mac")
        ui.runOnUiThread { again.perform { signIn() } }
        // The first device is the account's root, so it is approved again.
        find("No assistant yet")
        find("Sign out").performScrollTo().performClick()
        find("Sign out of KrewBot?")
        ui.onNode(hasText("Sign out") and hasAnyAncestor(isDialog())).performClick()
        find("Use it with your Mac")
        check(!again.signedIn && EncryptedFile(ui.activity.applicationContext, "account-test").read() == null)
    }

    @Test fun accountServers() {
        val app = ui.activity.applicationContext
        EncryptedFile(app, "account-test").delete()
        val cloud = FakeAccounts()
        for (name in listOf("Malu", "Joey")) cloud.assistants.put(obj("aid" to name, "place" to "hosted", "name" to name))
        var opened = 0
        val account = testAccount(cloud) { nonce -> opened++; fakeGoogleToken(nonce) }
        val answers = java.util.concurrent.ConcurrentHashMap(mapOf("Malu" to "not_fresh", "Joey" to "asleep"))
        val proofs = java.util.concurrent.ConcurrentHashMap<String, org.json.JSONObject>()
        val join = AccountJoin(account, kotlinx.coroutines.MainScope(), { emptySet() }, { error("Nothing to keep") }) { assistant, proof, _, _, _ ->
            proofs[assistant.name] = proof
            throw RelayError(answers.getValue(assistant.name))
        }
        ui.runOnUiThread { ui.activity.use(PrivateServers(PrivateServers.create(app, null).client, join), account); ui.activity.previewBuild = false }
        find("Already have an account? Sign in").performClick()
        find("Sign in with Google").performClick()
        // Each server says for itself what it waits for. Only the one that asks for Google opens its sheet.
        find("Waking your assistant…")
        find("Sign in with Google again to add Malu")
        captureSetup("PrivateServers")
        check(opened == 1 && !proofs.getValue("Malu").has("idToken"))
        answers["Malu"] = "too_many_devices"
        find("Sign in with Google").performScrollTo().performClick()
        ui.waitUntil(5000) { proofs.getValue("Malu").has("idToken") }
        check(opened == 2)
        find(RelayError("too_many_devices").message!!)
        // Signing out leaves nothing waiting.
        find("Sign out").performScrollTo().performClick()
        ui.onNode(hasText("Sign out") and hasAnyAncestor(isDialog())).performClick()
        find("Use it with your Mac")
        ui.waitUntil(5000) { join.row("Malu") == null && join.row("Joey") == null }
    }

    /** Stripe's pages are stand-ins: the link they open is kept, and Android delivers their answer as the browser would. */
    private fun stripe(account: KrewBotAccount, opened: MutableList<String>): StripeStore {
        val app = ui.activity.applicationContext
        val store = EncryptedFile(app, "checkout-test").apply { delete() }
        val open: (String) -> Unit = { opened.add(it) }
        return StripeStore(account, Checkout(account, kotlinx.coroutines.MainScope(), store, open), open)
    }
    private fun follow(link: String) {
        ui.activity.applicationContext.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(link))
            .addCategory(android.content.Intent.CATEGORY_BROWSABLE).setPackage(ui.activity.packageName).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    @Test fun stripeCheckout() {
        EncryptedFile(ui.activity.applicationContext, "account-test").delete()
        val cloud = FakeAccounts().apply { placedAfter = 1; sellable = listOf("base", "plus") }
        val account = testAccount(cloud)
        val opened = java.util.concurrent.CopyOnWriteArrayList<String>()
        val store = stripe(account, opened)
        ui.runOnUiThread { ui.activity.account = account; ui.activity.hosting = store; ui.activity.previewBuild = false }
        find("Get a private, secure server").performClick()
        find("Choose your plan")
        ui.onNodeWithText("Restore purchases").assertDoesNotExist()
        find("Terms")
        find("Select Plus").performScrollTo().performClick()
        captureSetup("StripePlans")
        find("Start your free week").performScrollTo().performClick()
        find("Finish in your browser")
        ui.waitUntil(5000) { opened.size == 1 }
        check(opened.single().startsWith("https://checkout.stripe.com/") && cloud.sessions.values.toList() == listOf("plus"))
        captureSetup("StripePaying")
        // Closed without paying: nothing bought, and the plans can be opened again.
        follow("krewbot://stripe?cancelled=1")
        find("No assistant yet")
        captureSetup("StripeOffer")
        find("Get a private server").performScrollTo().performClick()
        find("Choose your plan")
        find("Start your free week").performScrollTo().performClick()
        ui.waitUntil(5000) { opened.size == 2 }
        follow("krewbot://stripe?cancelled=1")
        find("No assistant yet")
        ui.waitForIdle()
        ui.onNodeWithText("Choose your plan").assertDoesNotExist()
        find("Get a private server").performScrollTo().performClick()
        find("Choose your plan")
        ui.waitUntil(5000) { ui.onAllNodesWithText("Not available right now").fetchSemanticsNodes().isNotEmpty() }
        find("Start your free week").performScrollTo().performClick()
        ui.waitUntil(5000) { opened.size == 3 }
        follow(cloud.pay())
        find("Creating your private server…")
        captureSetup("StripeCreating")
        find("Your private server is ready")
        captureSetup("StripeReady")
        check(cloud.sessions.size == 3 && cloud.assistants.length() == 1)
        find("OK").performScrollTo().performClick()
        find("Signed in as ann@example.com")
        ui.onNodeWithText("Get a private server").assertDoesNotExist()
    }

    @Test fun stripePlan() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        EncryptedFile(ui.activity.applicationContext, "account-test").delete()
        val cloud = FakeAccounts()
        val subscription = obj("store" to "stripe", "tier" to "plus", "state" to "active", "autoRenew" to true, "endsAt" to 1796342400L)
        cloud.assistants.put(obj("aid" to "bought", "place" to "hosted", "name" to "Malu", "size" to "base", "subscription" to subscription,
            "storage" to obj("usedBytes" to 42 * 1_073_741_824L, "quotaBytes" to 100 * 1_073_741_824L)))
        val account = testAccount(cloud)
        val opened = java.util.concurrent.CopyOnWriteArrayList<String>()
        val store = stripe(account, opened)
        ui.runOnUiThread { ui.activity.account = account; ui.activity.hosting = store; ui.activity.previewBuild = false; account.perform { signIn() } }
        ui.waitUntil(10000) { account.approved && !account.busy }
        find("Pair with a code").performScrollTo().performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        // One private server per account, said on the purchase's own page.
        find("Menu").performClick()
        find("Add an assistant").performClick()
        find("Get a private server").performClick()
        find("Subscribe").performScrollTo().performClick()
        find("You have a private server")
        ui.waitUntil(5000) { ui.onAllNodesWithText("Another assistant, with its own chats, memory and devices.").fetchSemanticsNodes().isEmpty() }
        find("OK").performScrollTo().performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("You have a private server").fetchSemanticsNodes().isEmpty() }
        check(opened.isEmpty())
        find("Close sidebar").performClick()
        menu("Settings")
        find("Account").performScrollTo().performClick()
        find("42 GB of 100 GB").performScrollTo()
        find("Takes effect at the next sleep.")
        captureSetup("StripePlan")
        find("Apply now").performScrollTo().performClick()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Takes effect at the next sleep.").fetchSemanticsNodes().isEmpty() }
        find("Plus · Current").performScrollTo()
        // Smaller than what is stored: said before Stripe's page opens.
        find("Downgrade to Base").performScrollTo().performClick()
        find("You store 42 GB; Base holds 10 GB", true)
        check(opened.isEmpty())
        find("Continue").performClick()
        ui.waitUntil(5000) { opened.size == 1 }
        check(opened.single().startsWith("https://billing.stripe.com/"))
        subscription.put("pendingTier", "base").put("pendingAt", 1796342400L)
        follow("krewbot://stripe")
        find("Changes to Base on", true).performScrollTo()
        find("Upgrade to Pro").performScrollTo().performClick()
        ui.waitUntil(5000) { opened.size == 2 }
        find("Manage subscription").performScrollTo().assertIsDisplayed()
        menu("Forget device")
        find("Forget").performClick()
        find("Signed in as ann@example.com")
    }

    @Test fun googleApproval() {
        EncryptedFile(ui.activity.applicationContext, "account-test").delete()
        val cloud = FakeAccounts(autoJoin = false)
        val key = softwareKey()
        val first = KrewBotAccount(cloud, MemoryStore(), kotlinx.coroutines.MainScope(), { key }, "Tablet", { fakeGoogleToken(it) + "tablet" })
        ui.runOnUiThread { first.perform { signIn() } }
        ui.waitUntil(5000) { first.approved && !first.busy }
        val account = testAccount(cloud)
        ui.runOnUiThread { ui.activity.account = account; ui.activity.previewBuild = false }
        find("Already have an account? Sign in").performClick()
        find("Sign in with Google").performClick()
        find("Waiting for approval on your other devices")
        find("On your Android phone.")
        captureSetup("Waiting")
        ui.waitUntil(5000) { cloud.waiting(account.did!!) }
        cloud.deny(account.did!!)
        find("Your other device didn't allow this one. You can ask again in an hour.")
        find("Ask again").performScrollTo().performClick()
        ui.waitUntil(5000) { cloud.waiting(account.did!!) }
        cloud.approve(account.did!!, key, emptyList())
        find("No assistant yet")
        find("Signed in as ann@example.com")
    }

    @Test fun privateServer() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        val store=TestStore(link!!)
        ui.runOnUiThread { ui.activity.hosting=store; ui.activity.previewBuild=false }
        find("Get a private, secure server").performClick()
        find("Choose your plan")
        find("Select Base").assertIsSelected()
        find("Select Plus").performClick()
        find("Select Plus").assertIsSelected()
        find("Select Pro")
        check(!store.authorized && store.purchases.isEmpty())
        captureSetup("Plans")
        find("Start your free week").performScrollTo().performClick()
        find("Creating your private server")
        enterCode("2468")
        find("Message")
        check(store.authorized && store.purchases == listOf("plus"))
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun cloudAndPlan() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        val store = TestStore(link!!)
        EncryptedFile(ui.activity.applicationContext, "account-test").delete()
        val cloud = FakeAccounts()
        val account = testAccount(cloud)
        ui.runOnUiThread { ui.activity.hosting = store; ui.activity.account = account; ui.activity.previewBuild = false }
        find("Use it with your Mac")
        check(find("Use it with your Mac").fetchSemanticsNode().boundsInRoot.top <
            find("Get a private, secure server").fetchSemanticsNode().boundsInRoot.top)
        captureSetup("Welcome")
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        ui.onNodeWithText("Reset this device").assertDoesNotExist()
        find("Use it with your Mac").performClick()
        find("Scan QR code")
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        captureSetup("Pairing")
        find("Cancel").performClick()
        find("Already have an account? Sign in").performClick()
        find("Sign in with Google")
        find("Pair with a code instead")
        find("Back").performClick()
        find("1 week free, then $9.99/month")
        find("Restore purchases")
        find("Terms")
        find("Privacy")
        find("Get a private, secure server").performClick()
        find("Choose your plan")
        find("Select Base").assertIsSelected()
        find("Select Pro")
        find("Select Plus").performClick()
        find("100 GB storage · 256 hours a month")
        find("Select Base").performClick()
        check(store.purchases.isEmpty())
        find("Start your free week").performScrollTo().performClick()
        find("Creating your private server")
        enterCode("2468")
        menu("Chats")
        find("Main chat").performClick()
        find("Message")
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        find("Menu").performClick()
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        ui.onNodeWithContentDescription("Settings").performClick()
        find("Sign in with Google").assertIsDisplayed().performClick()
        ui.waitUntil(10000) { account.approved && !account.busy }
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        find("Account").performScrollTo().performClick()
        find("ann@example.com")
        find("7Q4M-2XRT")
        find("Test phone · This phone")
        captureSetup("Account")
        find("New devices on my Google account join automatically").performScrollTo().performClick()
        ui.waitUntil(5000) { !cloud.autoJoin }
        find("Delete account…").performScrollTo().performClick()
        find("Delete your KrewBot account?")
        find("Sign in with Google to delete").performClick()
        find("Your KrewBot account was deleted.")
        check(cloud.deleted && !account.signedIn)
        ui.onNodeWithText("Reset this device").assertDoesNotExist()
        find("Plan").performScrollTo().performClick()
        find("Upgrade to Pro")
        find("Current")
        find("Plus").performTouchInput { click() }
        find("100 GB storage · 256 hours a month").performTouchInput { click() }
        check(store.purchases == listOf("base"))
        find("Upgrade to Plus").performScrollTo().performClick()
        find("Plan")
        check(store.purchases == listOf("base", "plus"))
        ui.runOnUiThread { ui.activity.previewBuild = true }
        if (ui.activity.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE == 0) {
            ui.onNodeWithText("Reset this device").assertDoesNotExist()
            menu("Forget device")
            find("Forget").performClick()
            find("Get a private, secure server")
            ui.onNodeWithText("Reset this device").assertDoesNotExist()
            return
        }
        find("Reset this device").performScrollTo().performClick()
        find("Reset").assertIsNotEnabled()
        find("Type RESET").performTextInput("RESET")
        find("Reset").assertIsEnabled().performClick()
        find("Get a private, secure server")
        find("Reset this device")
        check(Vault(ui.activity).names().isEmpty())
    }

    /** Exercise System UI dispatch and lock routing on the dedicated emulator. */
    private fun tapNotification() {
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val title = "New activity in KrewBot"
        android.os.ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand("cmd statusbar expand-notifications")).use { it.readBytes() }
        val deadline = android.os.SystemClock.elapsedRealtime() + 10000
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            val root = automation.rootInActiveWindow
            if (root?.packageName?.toString() == "com.android.systemui") {
                fun labels(node: android.view.accessibility.AccessibilityNodeInfo): Sequence<android.view.accessibility.AccessibilityNodeInfo> = sequence {
                    if (node.isVisibleToUser && node.text != null) yield(node)
                    for (i in 0 until node.childCount) node.getChild(i)?.let { yieldAll(labels(it)) }
                }
                val visible = labels(root).toList()
                val label = visible.firstOrNull { it.text.toString() == title }
                if (label != null) {
                    check(visible.none { "Private test" in it.text || "Sensitive title" in it.text })
                    val button = generateSequence(label) { it.parent }.firstOrNull { it.isClickable }
                    if (button?.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK) == true) {
                        ui.waitUntil(10000) { automation.rootInActiveWindow?.packageName?.toString() == "com.krewbot.android" }
                        return
                    }
                }
            }
            android.os.SystemClock.sleep(150)
        }
        automation.executeShellCommand("cmd statusbar collapse").close()
        error("KrewBot notification did not appear in the Android notification shade")
    }

    @Test fun liveBrowser() {
        val args = InstrumentationRegistry.getArguments()
        val link = args.getString("syntheticLink")
        assumeNotNull(link)
        Renderer(ui.activity, args.getString("renderer")!!.toInt()).use {
            find("Use it with your Mac").performClick()
            find("Pairing link").performTextInput(link!!)
            connectPairingLink()
            enterCode("2468")
            menu("Chats")
            find("Browser conversation").performClick()
            fun live(): SemanticsNodeInteraction {
                ui.waitUntil(10000) { ui.onAllNodesWithContentDescription("Live browser").fetchSemanticsNodes().isNotEmpty() }
                return ui.onNodeWithContentDescription("Live browser")
            }
            fun browserCard() = ui.onNodeWithTag("browser.open")
            find("Browser preview")
            find("I need you in the browser")
            find("Open browser").performScrollTo().performClick()
            live().assertIsDisplayed()
            fun dimensions() = live().fetchSemanticsNode().boundsInRoot.size
            find("Hand back to KrewBot")
            val before = dimensions()
            captureSetup("Browser")
            live().performTouchInput { click(center) }
            ui.waitUntil(5000) { ui.onAllNodes(hasContentDescription("Browser input") and isFocused()).fetchSemanticsNodes().isNotEmpty() }
            if (android.os.Build.VERSION.SDK_INT >= 30) ui.waitUntil(5000) {
                ui.runOnUiThread { ui.activity.window.decorView.rootWindowInsets.isVisible(android.view.WindowInsets.Type.ime()) }
            }
            find("Hand back to KrewBot").assertIsDisplayed()
            ui.waitUntil(5000) { dimensions() == before }
            live().performTouchInput { click(center) }
            val board = ui.activity.getSystemService(android.content.ClipboardManager::class.java)
            ui.runOnUiThread { board.setPrimaryClip(android.content.ClipData.newPlainText("test","pasted")) }
            find("Paste").performClick()
            find("Browser input").performTextInput(" and typed")
            find("pasted and typed")
            live().performTouchInput { longClick(androidx.compose.ui.geometry.Offset(width*.05f,height*.045f)) }
            find("Copy")
            find("Browser input").assertIsFocused()
            find("Copy").performClick()
            ui.waitUntil(5000) { board.primaryClip?.getItemAt(0)?.text?.toString()?.trim() == "Copyme" }
            live().performTouchInput { click(center) }
            ui.waitUntil(5000) { ui.onAllNodes(hasContentDescription("Browser input") and isFocused()).fetchSemanticsNodes().isNotEmpty() }
            live().performTouchInput { click(center) }
            find("Paste").performClick()
            ui.waitForIdle()
            ui.runOnUiThread { board.clearPrimaryClip() }
            find("pasted and typedCopyme")
            live().performTouchInput { click(androidx.compose.ui.geometry.Offset(width*.1f,height*.05f)) }
            if (android.os.Build.VERSION.SDK_INT >= 30) ui.waitUntil(5000) {
                ui.runOnUiThread { !ui.activity.window.decorView.rootWindowInsets.isVisible(android.view.WindowInsets.Type.ime()) }
            }
            find("Done").performClick()
            find("Yours now · pasted and typedCopyme")
            find("The browser is yours")
            find("Hand back")
            find("Message").performTextInput("Continue please")
            find("Send").performClick()
            find("Back in control.")
            ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("You handed the browser back"))
            ui.onNodeWithText("The browser is yours").assertDoesNotExist()
            ui.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
            browserCard().performClick()
            find("Take over").performClick()
            find("Hand back to KrewBot")
            check(before == dimensions())
            live().performTouchInput { click(center) }
            ui.waitUntil(5000) { ui.onAllNodes(hasContentDescription("Browser input") and isFocused()).fetchSemanticsNodes().isNotEmpty() }
            find("Browser input").performTextInput(" again")
            find("pasted and typedCopyme again")
            find("Hand back to KrewBot").assertIsDisplayed().performClick()
            find("Take over")
            check(before == dimensions())
            find("Done").performClick()
            ui.onNodeWithTag("assistant").performClick()
            find("Browser").performClick()
            find("1 browser session")
            find("pasted and typedCopyme again")
            val manager = ui.activity.getSystemService(android.app.NotificationManager::class.java)
            ui.waitUntil(10000) { manager.activeNotifications.any { it.id == 1 } }
            ui.activityRule.scenario.recreate()
            find("Passcode")
            tapNotification()
            ui.waitForIdle()
            ui.onNodeWithText("Hand back to KrewBot").assertDoesNotExist()
            enterCode("2468")
            find("Hand back to KrewBot")
            live().assertIsDisplayed()
            find("Done").performClick()
            find("Yours now · pasted and typedCopyme again")
            browserCard().performClick()
            find("Hand back to KrewBot").performClick()
            find("Take over")
            find("Done").performClick()
            menu("Forget device")
            find("Forget").performClick()
            find("Use it with your Mac")
        }
    }

    @Test fun sleepAndStream() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Sleep test").performClick()
        find("Message").performTextInput("Send a long reply")
        find("Send").performClick()
        ui.waitUntil(15000) { ui.onAllNodes(hasText("Streaming",substring=true) and
            !hasText("last word",substring=true)).fetchSemanticsNodes().isNotEmpty() }
        ui.waitUntil(15000) { ui.onAllNodesWithText("last word",substring=true).fetchSemanticsNodes().isNotEmpty() }
        find("Message").performTextInput("Pause this reply")
        find("Send").performClick()
        find("Your Mac is asleep")
        find("Devices").performClick()
        find("Asleep")
        find("Back to chat").performClick()
        find("Message").performTextInput("Are you back?")
        find("Send when awake").performClick()
        find("Waiting for your Mac")
        find("Are you back?")
        find("Continuing after wake.")
        find("You said: Are you back?")
        ui.onNodeWithText("Your Mac is asleep").assertDoesNotExist()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    private fun modelSettings() {
        val link = InstrumentationRegistry.getArguments().getString("modelLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        menu("Settings")
        find("Model").performScrollTo().performClick()
    }

    private fun leaveModelSettings() {
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun modelProvider() {
        modelSettings()
        find("Run on this Mac").performScrollTo().performClick()
        find("Mac memory · 24 GB")
        find("Qwen 3.5 9B").performScrollTo().assertIsEnabled()
        ui.onNodeWithText("Qwen4 35B").assertDoesNotExist()
        ui.onNodeWithText("Too big for this Mac’s memory").assertDoesNotExist()
        find("Qwen 3.5 9B").performClick()
        find("Apply these Mac model settings? The Mac may download a model.")
        find("Cancel").performClick()
        leaveModelSettings()
    }

    @Test fun modelUpgrade() {
        modelSettings()
        find("Recommended").performScrollTo().assertIsSelected()
        find("Mac memory · 64 GB")
        find("Loaded")
        find("Using Gemma 4 26B · 64K context")
        find("Updating to Muse Glimmer 30B · downloading").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("Context length").assertDoesNotExist()
        find("Advanced").performScrollTo().performClick()
        find("Gemma 4 26B").performScrollTo().assertIsSelected()
        find("Context length").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("Updating to Muse Glimmer 30B · downloading").assertDoesNotExist()
        find("Recommended").performScrollTo().performClick()
        find("Updating to Muse Glimmer 30B · downloading")
        leaveModelSettings()
    }

    @Test fun ideaStartActions() {
        val idea = org.json.JSONObject("""{
            "id":"demo","title":"Demo idea","summary":"Summary","emoji":"💡","state":"started",
            "howItWorks":"","parts":[{"kind":"memory","title":"First","detail":"One"},
            {"kind":"schedule","title":"Second","detail":"Two"}]
        }""")
        for (dark in listOf(false,true)) {
            var opened = ""
            var sent = 0
            ui.runOnUiThread {
                ui.activity.setContent {
                    MuseTheme(dark) {
                        IdeaList(androidx.compose.ui.Modifier,listOf(idea),"Demo",false,false,
                            { method, params, finish ->
                                check(method=="ideas.start" && params.getString("id")=="demo")
                                check(params.getJSONArray("skipParts").toString()=="[0]")
                                sent++
                                finish(obj("chatId" to "main"))
                            }, { opened=it })
                    }
                }
            }
            find("Started").assertIsDisplayed()
            find("Demo idea").performClick()
            find("First").performClick()
            find("First").assertIsOff()
            ui.onNodeWithText("How it works").assertDoesNotExist()
            if(dark) {
                find("Idea actions").performClick()
                ui.onNode(hasText("Let's do it") and hasAnyAncestor(isPopup())).performClick()
            } else find("Let's do it").performClick()
            ui.waitForIdle()
            check(sent==1 && opened=="main")
        }
    }

    @Test fun localModels() {
        val hardware = org.json.JSONObject("""{
            "available":true,"memoryGB":64,"mode":"recommended","state":"ready","recommended":"old",
            "context":65536,"keepLoaded":true,"upgrade":{"modelId":"new","downloading":true},
            "models":[{"id":"old","name":"Gemma 4 26B","fits":true,"downloaded":true},
                      {"id":"new","name":"Muse Glimmer 30B","fits":true},
                      {"id":"small","name":"Qwen 9B","fits":true,"downloaded":true,"sizeBytes":5300000000},
                      {"id":"large","name":"Too large","fits":false,"fitsShortest":false}]
        }""")
        var picked = ""
        val removed = mutableListOf<String>()
        ui.runOnUiThread {
            ui.activity.setContent {
                androidx.compose.foundation.layout.Column {
                    LocalModels(hardware, obj("provider" to "mac-local")) { method, args ->
                        when (method) {
                            "settings.setModel" -> picked = args.getString("model")
                            "localModel.delete" -> removed.add(args.getString("id"))
                            else -> error(method)
                        }
                    }
                }
            }
        }
        find("Recommended").assertIsSelected()
        find("Loaded")
        find("Using Gemma 4 26B · 64K context")
        find("Updating to Muse Glimmer 30B · downloading")
        ui.onNodeWithText("Context length").assertDoesNotExist()
        find("Advanced").performClick()
        find("Gemma 4 26B").assertIsSelected()
        find("Context length")
        ui.onNodeWithText("Updating to Muse Glimmer 30B · downloading").assertDoesNotExist()
        ui.onNodeWithText("Too large").assertDoesNotExist()
        ui.onNodeWithContentDescription("Delete Gemma 4 26B").assertDoesNotExist()
        ui.onNodeWithContentDescription("Delete Muse Glimmer 30B").assertDoesNotExist()
        find("Delete Qwen 9B").performClick()
        find("Delete Qwen 9B?")
        find("It frees 5.3 GB on this Mac. You can download it again here.")
        find("Cancel").performClick()
        check(removed.isEmpty())
        find("Delete Qwen 9B").performClick()
        ui.onNode(hasText("Delete") and hasAnyAncestor(isDialog())).performClick()
        check(removed == listOf("small"))
        find("Qwen 9B").performClick()
        check(picked == "small")
        find("Recommended").performClick()
        find("Updating to Muse Glimmer 30B · downloading")
    }

    @Test fun lockAndShare() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Settings")
        find("KrewBot").performScrollTo().performClick()
        find("Assistant name")
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("Passcode")
        ui.onNodeWithContentDescription("Assistant name").assertDoesNotExist()
        ui.activityRule.scenario.onActivity { activity ->
            activity.startActivity(android.content.Intent(activity, MainActivity::class.java)
                .setAction(android.content.Intent.ACTION_SEND).setType("text/plain")
                .putExtra(android.content.Intent.EXTRA_TEXT, "Locked share"))
        }
        find("Passcode")
        ui.onNodeWithText("Locked share").assertDoesNotExist()
        enterCode("2468")
        find("Assistant name")
        find("Locked share")
        closeSettings()
        menu("Chats")
        ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Test conversation"))
        find("Test conversation").performClick()
        find("Insert in draft").performClick()
        find("Locked share")
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("Passcode")
        ui.activityRule.scenario.onActivity { activity ->
            activity.startActivity(android.content.Intent(activity, MainActivity::class.java)
                .setAction("com.krewbot.android.ASK")
                .putExtra(android.content.Intent.EXTRA_TEXT,"Untrusted text"))
        }
        find("Question").assertTextEquals("Question","")
        find("Ask").assertIsNotEnabled()
        find("Question").performTextInput("Locked question")
        find("Ask").performClick()
        find("Passcode")
        // Wait for the harness to inspect server history before entering the passcode.
        val checkpoint = java.io.File(ui.activity.cacheDir, "ask-locked")
        check(checkpoint.createNewFile())
        ui.waitUntil(20000) { !checkpoint.exists() }
        find("Passcode")
        ui.onNodeWithText("Locked question").assertDoesNotExist()
        ui.onNodeWithText("You said: Locked question").assertDoesNotExist()
        enterCode("2468")
        // Worker and approval cards can fill a compact viewport. Verify the actual
        // response in the history even when reaching it requires a scroll.
        val reply=hasText("You said: Locked question")
        try {
            ui.waitUntil(15000) { ui.onAllNodes(reply).fetchSemanticsNodes().isNotEmpty() }
        } catch (_: androidx.compose.ui.test.ComposeTimeoutException) {
            ui.onAllNodes(hasScrollToIndexAction()).onLast().performScrollToNode(reply)
        }
        ui.onNode(reply).performScrollTo().assertIsDisplayed()
        menu("Chats")
        ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Test conversation"))
        find("Test conversation").performClick()
        find("Locked share")
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun assistantContinuity() {
        val args=InstrumentationRegistry.getArguments()
        val first=checkNotNull(args.getString("firstLink"))
        val second=checkNotNull(args.getString("secondLink"))
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(first)
        connectPairingLink()
        find("Message").performTextInput("background-reply-test")
        find("Send").performClick()
        find("Stop reply").assertIsDisplayed()
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        android.os.SystemClock.sleep(14000)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("The report is ready. I checked every entry and found three matching items.").assertIsDisplayed()
        menu("Settings")
        find("Devices").performScrollTo().performClick()
        find("This device").assertIsDisplayed()
        ui.onNodeWithText("This Mac").assertDoesNotExist()
        ui.onNodeWithText("Forget and pair again").assertDoesNotExist()
        ui.onNodeWithText("Scan QR code").assertDoesNotExist()
        ui.onNodeWithContentDescription("Remove "+android.os.Build.MODEL).assertDoesNotExist()
        find("Copy pairing link").performScrollTo().performClick()
        find("Copy link").performClick()
        find("Link copied").assertIsDisplayed()
        ui.runOnUiThread {
            val manager=ui.activity.getSystemService(android.content.ClipboardManager::class.java)
            val clip=checkNotNull(manager.primaryClip)
            check(clip.description.extras.getBoolean("android.content.extra.IS_SENSITIVE"))
            check(pairing(clip.getItemAt(0).text.toString()).getString("serverId")==pairing(first).getString("serverId"))
            manager.setPrimaryClip(android.content.ClipData.newPlainText("",""))
        }
        menu("Add an assistant")
        find("Connect your own").performClick()
        find("Scan QR code")
        find("Pairing link").performTextInput("broken")
        val invalidCode=find("That isn't a KrewBot code.")
        // Insets can move the warning again while the software keyboard opens.
        ui.waitUntil(5000) { invalidCode.performScrollTo().isDisplayed() && invalidCode.isDisplayed() }
        find("Connect").assertIsNotEnabled()
        find("Cancel").performScrollTo().performClick()
        find("Add an assistant").performClick()
        find("Connect your own").performClick()
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        ui.onNodeWithText("Cedar").assertDoesNotExist()
        find("Pairing link").performTextInput(second)
        connectPairingLink()
        find("Message")
        find("Menu").performClick()
        find("Switch assistant").performClick()
        find("Assistants").assertIsDisplayed()
        ui.onNode(hasText("River") and isSelected()).assertIsDisplayed()
        ui.onNode(hasText("Cedar") and isNotSelected()).assertIsDisplayed()
        find("Edit").performClick()
        val river = pairing(second).getString("serverId")
        val cedar = pairing(first).getString("serverId")
        ui.onNodeWithTag("move-River").performTouchInput {
            swipe(center,center.copy(y=center.y-height*2f),durationMillis=450)
        }
        ui.waitUntil(5000) { Vault(ui.activity).names().keys.toList()==listOf(river,cedar) }
        check(Vault(ui.activity).read()?.getString("serverId")==river)
        find("Finish").performClick()
        find("Done").performClick()
        find("Close sidebar").performClick()
        ui.activityRule.scenario.recreate()
        find("Message")
        check(Vault(ui.activity).names().keys.toList()==listOf(river,cedar))
        menu("Settings")
        find("River").performScrollTo().performClick()
        find("Add an assistant").performClick()
        find("Connect your own").performClick()
        find("Cancel").performScrollTo().performClick()
        find("Close settings").assertIsDisplayed()
        ui.onNodeWithContentDescription("Close sidebar").assertDoesNotExist()
        find("River").performScrollTo().performClick()
        ui.onNode(hasText("Cedar") and hasAnyAncestor(isDialog())).performClick()
        find("Close settings").assertIsDisplayed()
        find("Cedar").assertIsDisplayed()
        find("Forget this assistant").performScrollTo().performClick()
        find("Forget").performClick()
        find("Message").assertIsDisplayed()
        check(Vault(ui.activity).names().keys==setOf(pairing(second).getString("serverId")))
        menu("Add an assistant")
        find("Connect your own")
        find("Cancel").performClick()
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun showcase() {
        val link = InstrumentationRegistry.getArguments().getString("signInLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        ui.runOnUiThread { ui.activity.previewBuild=false }
        val backgrounds = mutableSetOf<Int>()
        for (theme in listOf("Light", "Dark")) {
            fun capture(screen: String, open:()->Unit = {}) {
                ui.waitForIdle()
                // Capture only the disposable README fixture, including the WebView layer.
                val flag = android.view.WindowManager.LayoutParams.FLAG_SECURE
                ui.runOnUiThread { ui.activity.window.clearFlags(flag) }
                val bitmap = try {
                    open()
                    if (screen=="Drawer") {
                        find("Menu").performClick()
                        find("Main chat")
                        find("Lisbon trip")
                    }
                    android.os.SystemClock.sleep(450)
                    checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
                } finally { ui.runOnUiThread { ui.activity.window.addFlags(flag) } }
                if (screen == "Chat") backgrounds.add(bitmap.getPixel(8, bitmap.height / 2))
                ui.activity.cacheDir.resolve("$screen-$theme.png").outputStream().use {
                    check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
                }
                bitmap.recycle()
            }
            menu("Settings")
            find("KrewBot").performClick()
            find(theme).performScrollTo().performClick()
            ui.waitForIdle()
            find("Settings categories").performClick()
            find("Search settings")
            capture("Settings")
            for ((label,key,ready) in listOf(
                Triple("KrewBot","Appearance","System"), Triple("Model","Model","Web search"),
                Triple("Usage","Usage","Today"), Triple("Connections","Connections","Your Device"),
                Triple("Privacy & Security","PrivacySettings","Set to Always by you"),
                Triple("Devices","Devices","Copy pairing link"), Triple("Account","Account","KrewBot account"),
                Triple("Advanced","Advanced","Background check-in"))) {
                find(label).performScrollTo().performClick()
                find(ready)
                if(key=="Connections") find("Example Notes")
                capture(key)
                if(key=="Devices") {
                    find("Copy pairing link").performScrollTo().performClick()
                    find("Copy link").assertIsEnabled()
                    find("Cancel").performClick()
                }
                if(key=="Model") {
                    find("Change…").performScrollTo().performClick()
                    find("More providers")
                    find("Done").performScrollTo().performClick()
                    find("Save key").performScrollTo().assertIsNotEnabled()
                }
                find("Settings categories").performClick()
            }
            closeSettings()
            menu("Chats")
            find("Main chat").performClick()
            find("Allow once").assertIsDisplayed()
            find("Message").assertIsDisplayed()
            find("Friday at 7:30 is free in the quiet room. Approve and I'll book it and add it to your calendar.").assertIsDisplayed()
            check(find("Friday at 7:30 is free in the quiet room. Approve and I'll book it and add it to your calendar.").fetchSemanticsNode().boundsInRoot.bottom <=
                find("Message").fetchSemanticsNode().boundsInRoot.top)
            capture("Chat")
            ui.onNode(hasText("Osteria Verde",substring=true) and hasClickAction()).performClick()
            find("How I did this").assertIsDisplayed()
            find("Done").performClick()
            // Exercise a partially visible approval in a short viewport without changing
            // the fixture data used for the two screenshot sets.
            val tray=ui.onNodeWithContentDescription("Review pending approval")
            tray.assertDoesNotExist()
            val content=ui.activity.findViewById<android.view.View>(android.R.id.content)
            val originalHeight=content.layoutParams.height
            val compactHeight=content.height*2/3
            fun resize(height:Int) {
                ui.runOnUiThread { content.layoutParams=content.layoutParams.apply { this.height=height } }
                ui.waitForIdle()
            }
            try {
                resize(compactHeight)
                ui.onNode(hasScrollToIndexAction()).performScrollToIndex(1)
                find("Review pending approval").assertIsDisplayed()
                ui.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
                tray.assertDoesNotExist()
            } finally { resize(originalHeight) }
            capture("Drawer")
            val assistantStore=TestStore(link!!,null)
            ui.runOnUiThread { ui.activity.hosting=assistantStore }
            capture("AddAssistant") {
                ui.onNodeWithContentDescription("Add an assistant").performClick()
                find("Connect your own")
            }
            find("Get a private server").performClick()
            find("Choose your plan")
            find("Back").performClick()
            find("Connect your own")
            check(assistantStore.purchases.isEmpty())
            find("Cancel").performClick()
            val unavailable = object : Hosting by TestStore(link) {
                override val offers = emptyList<Offer>()
            }
            ui.runOnUiThread { ui.activity.hosting=unavailable }
            ui.onNodeWithContentDescription("Add an assistant").performClick()
            find("Manage cloud plan").performClick()
            find("Plans are currently unavailable.")
            find("Back").performClick()
            find("Cancel").performClick()
            ui.runOnUiThread { ui.activity.hosting=null }
            find("Close sidebar").performClick()
            ui.waitUntil(5000) { ui.onAllNodesWithContentDescription("Close sidebar").fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithTag("assistant").performClick()
            find("Schedules").assertIsSelected()
            find("Call the bank").assertIsDisplayed()
            find("Weekly summary").assertIsDisplayed()
            capture("Assistant")
            find("What I'll do").performClick()
            find("Summarize my week").assertIsDisplayed()
            find("What I'll do").performClick()
            capture("ScheduleMenu") {
                find("Schedule actions for Weekly summary").performClick()
                find("Run now").assertIsDisplayed()
            }
            find("Open chat").assertIsDisplayed()
            find("Delete…").assertIsDisplayed()
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            ui.onNodeWithContentDescription("Background").assertDoesNotExist()
            find("Approvals").performClick()
            find("Okay to go ahead?").assertIsDisplayed()
            capture("Approvals")
            find("Browser").performClick()
            ui.waitUntil(10000) { ui.onAllNodesWithText("Nothing open",substring=true).fetchSemanticsNodes().isNotEmpty() }
            capture("BrowserPanel")
            find("Identity").performClick()
            find("SOUL.md")
            find("MEMORY.md")
            ui.waitUntil(10000) { ui.onAllNodesWithText("Loading…").fetchSemanticsNodes().isEmpty() }
            capture("Memory")
            capture("Soul") {
                find("SOUL.md").performClick()
                find("Edit")
            }
            find("Done").performClick()
            find("Close assistant").performClick()
            menu("Chats")
            ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Lisbon in December"))
            find("Lisbon in December")
            find("Feed").performClick()
            find("Team offsite moved to the 19th").assertIsDisplayed()
            ui.onNodeWithContentDescription("Feed").assertIsSelected()
            capture("Feed")
            find("Ideas").performClick()
            find("Everyday").assertIsDisplayed()
            val firstIdea=find("Tell me about yourself and I'll remember it")
            firstIdea.assertIsDisplayed()
            capture("Ideas")
            capture("IdeaPreview") {
                firstIdea.performClick()
                find("What's included").assertIsDisplayed()
            }
            find("Let's do it").assertIsDisplayed()
            find("Expand idea").performClick()
            find("Collapse idea")
            find("About you").performScrollTo().performClick()
            find("About you").assertIsOff()
            find("How you like things").performScrollTo().assertIsOn().performClick()
            find("How you like things").assertIsOn()
            find("About you").assertIsOff()
            find("Close idea").performScrollTo().performClick()
            find("To-do").performClick()
            find("Sign the Acme PO").assertIsDisplayed()
            ui.onNodeWithContentDescription("To-do").assertIsSelected()
            capture("To-do")
            menu("Chats")
            ui.onNodeWithContentDescription("Library").performClick()
            ui.onNodeWithContentDescription("Library").assertIsSelected()
            find("Lisbon trip").assertIsDisplayed()
            capture("Library")
            capture("LibraryOptions") {
                find("Library options").performClick()
                find("Last modified").assertIsSelected()
            }
            find("Title").performClick()
            find("Library options").performClick()
            find("Title").assertIsSelected()
            find("Last modified").performClick()
            find("Library options").performClick()
            find("System files").performClick()
            find("workspace")
            capture("SystemFiles")
            find("Sort by last modified").performClick()
            find("Sort by name").performClick()
            find("workspace").performClick()
            find("trips").performClick()
            find("lisbon-itinerary.md").performClick()
            find("File contents")
            capture("FileEditor")
            find("Save changes").assertIsNotEnabled()
            find("File options").performClick()
            find("Share").assertIsEnabled()
            find("Open with…").assertIsEnabled()
            find("Delete").performClick()
            find("Delete lisbon-itinerary.md?")
            find("Cancel").performClick()
            find("File contents").performTextInput("Unsaved")
            ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
            ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            check(find("File contents").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.EditableText].text.contains("Unsaved"))
            find("Save changes").assertIsEnabled()
            find("Back from system files").performClick()
            find("Discard").performClick()
            find("lisbon-itinerary.md").performClick()
            fun contents()=find("File contents").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.EditableText].text
            val original=contents()
            check(original.contains("Sintra day trip") && !original.contains("Unsaved"))
            val revised=original+"Fixture edit"
            find("File contents").performTextReplacement(revised)
            find("Save changes").performClick()
            ui.waitUntil(5000) { ui.onAllNodes(isEnabled() and hasContentDescription("File contents")).fetchSemanticsNodes().isNotEmpty() }
            find("Back from system files").performClick()
            find("lisbon-itinerary.md").performClick()
            check(contents()==revised)
            find("File contents").performTextReplacement(original)
            find("Save changes").performClick()
            ui.waitUntil(5000) { ui.onAllNodes(isEnabled() and hasContentDescription("File contents")).fetchSemanticsNodes().isNotEmpty() }
            find("File options").performClick()
            val resolver=ui.activity.contentResolver
            val target=checkNotNull(resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                android.content.ContentValues().apply {
                    put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME,"demo-trip.md")
                    put(android.provider.MediaStore.MediaColumns.MIME_TYPE,"text/markdown")
                }))
            try {
                resolver.openOutputStream(target)!!.close()
                document(android.content.Intent.ACTION_CREATE_DOCUMENT,target,"Save a copy")
                ui.waitUntil(10000) { resolver.openInputStream(target)!!.use { it.readBytes().contentEquals(original.toByteArray()) } }
            } finally { resolver.delete(target,null,null) }
            repeat(4) { find("Back from system files").performClick() }
            find("Media").performClick()
            ui.waitUntil(10000) { ui.onAllNodesWithTag("media-ready",useUnmergedTree=true).fetchSemanticsNodes().size >= 2 }
            capture("Media")
            find("Links").performClick()
            find("No saved links yet")
            capture("Links")
            find("Files").performClick()
            find("Lisbon trip").performClick()
            webButton("Sintra day trip")
            capture("Space")
            find("‹ All spaces").performClick()
        }
        check(backgrounds.size == 2)
        menu("Schedules")
        find("Schedule actions for Call the bank").performClick()
        find("Open chat").assertIsDisplayed()
        ui.onNodeWithText("Run now").assertDoesNotExist()
        find("Delete…").performClick()
        find("Delete this schedule?")
        find("Confirm").performClick()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Call the bank").fetchSemanticsNodes().isEmpty() }
        find("Schedule actions for Weekly summary").performClick()
        find("Run now").performClick()
        find("Run now?")
        find("Cancel").performClick()
        find("Schedule actions for Weekly summary").performClick()
        find("Open chat").performClick()
        find("Allow once").assertIsDisplayed()
        menu("Settings")
        find("KrewBot").performScrollTo().performClick()
        find("System").performScrollTo().performClick()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun appearances() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        val backgrounds = mutableSetOf<Int>()
        for (theme in listOf("Light", "Dark")) {
            fun capture(screen: String) {
                ui.waitForIdle()
                val bitmap = ui.runOnUiThread {
                    val root = ui.activity.window.decorView
                    android.graphics.Bitmap.createBitmap(root.width, root.height, android.graphics.Bitmap.Config.ARGB_8888)
                        .also { root.draw(android.graphics.Canvas(it)) }
                }
                if (screen == "Chat") backgrounds.add(bitmap.getPixel(8, bitmap.height / 2))
                ui.activity.cacheDir.resolve("$screen-$theme.png").outputStream().use {
                    check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
                }
                bitmap.recycle()
            }
            menu("Settings")
            find("KrewBot").performClick()
            find(theme).performScrollTo().performClick()
            ui.waitForIdle()
            closeSettings()
            menu("Chats")
            find("Main chat").performClick()
            find("Review synthetic change").assertIsDisplayed()
            find("Message").assertIsDisplayed()
            capture("Chat")
            menu("Chats")
            find("Test conversation")
            find("Feed").performClick()
            find("Train timetable").assertIsDisplayed()
            capture("Feed")
            find("Ideas").performClick()
            find("Everyday").assertIsDisplayed()
            val firstIdea=find("Tell me about yourself and I'll remember it")
            firstIdea.assertIsDisplayed()
            capture("Ideas")
            firstIdea.performClick()
            find("What's included").assertIsDisplayed()
            find("Let's do it").assertIsDisplayed()
            find("Expand idea").performClick()
            find("Collapse idea")
            find("About you").performScrollTo().performClick()
            find("About you").assertIsOff()
            find("How you like things").performScrollTo().assertIsOn().performClick()
            find("How you like things").assertIsOn()
            find("About you").assertIsOff()
            find("Close idea").performScrollTo().performClick()
            if(theme=="Dark") {
                firstIdea.performTouchInput { longClick() }
                find("Not interested").performClick()
                find("Give feedback").performClick()
                find("Send").assertIsNotEnabled()
                find("Too repetitive").performClick()
                find("Send").performClick()
                find("Thanks for the feedback.")
                ui.waitUntil(5000) { ui.onAllNodesWithText("Tell me about yourself and I'll remember it").fetchSemanticsNodes().isEmpty() }
            }
            find("To-do").performClick()
            find("Check tickets").assertIsDisplayed()
            capture("To-do")
            menu("Library")
            find("q3-summary.md").assertIsDisplayed()
            capture("Library")
            find("Test space").performClick()
            webButton("Mark read")
            capture("Space")
            find("‹ All spaces").performClick()
        }
        check(backgrounds.size == 2)
        menu("Settings")
        find("KrewBot").performScrollTo().performClick()
        find("System").performScrollTo().performClick()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun voiceCall() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Settings")
        find("Alpha features").performScrollTo().performClick()
        find("Enable Voice calls").performScrollTo().performClick()
        find("Confirm").performClick()
        find("Disable Voice calls")
        ui.activityRule.scenario.recreate()
        enterCode("2468")
        menu("Chats")
        find("Voice test").performClick()
        val virtualMic = InstrumentationRegistry.getArguments().getString("virtualMic") == "yes"
        val audio = voiceSample(ui.activity)
        var first = true
        if (!virtualMic) ui.runOnUiThread {
            ui.activity.speech = Speech(ui.activity, {
                if (first) { first = false; speechPipe(audio) } else null
            }) { error("Voice pipeline failed: $it") }
        }
        find("Voice").performClick()
        find("Confirm").performClick()
        find("Listening")
        if (virtualMic) {
            val speech = ui.activity.speech as Speech
            ui.waitUntil(5000) { speech.microphoneReady }
            val dir = ui.activity.cacheDir
            val sample = java.io.File(dir,"sample.tmp")
            sample.writeBytes(audio)
            check(sample.renameTo(java.io.File(dir,"sample.pcm")))
        }
        find("Thinking…")
        find("Speaking")
        find("You said: Testing voice")
        find("Listening")
        val microphone = ui.activity.speech as Speech
        ui.waitUntil(5000) { microphone.microphoneReady }
        check((virtualMic || !first) && microphone.listening)
        ui.onNodeWithTag("assistant").performClick()
        find("End the voice call to open the assistant panel?")
        find("Cancel").performClick()
        find("Listening")
        check(ui.activity.speech.listening)
        find("End voice").performClick()
        find("Message")
        check(!ui.activity.speech.listening)
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun asleepWhileLocked() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Sleep privacy").performClick()
        find("Message").performTextInput("Start sleep timer")
        find("Send").performClick()
        find("Sleep soon")
        find("Message").performTextInput("Private draft")
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        android.os.SystemClock.sleep(2600)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("Your Mac is asleep")
        ui.onNodeWithText("Private draft").assertDoesNotExist()
        ui.onNodeWithText("Send when awake").assertDoesNotExist()
        enterCode("2468")
        find("Private draft")
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun invalidLink() {
        find("Use it with your Mac").performClick()
        ui.onNodeWithText("Sign in with Google").assertDoesNotExist()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val scanner = instrumentation.addMonitor("com.journeyapps.barcodescanner.CaptureActivity", null, false)
        try {
            find("Scan QR code").performScrollTo().performClick()
            val activity = checkNotNull(instrumentation.waitForMonitorWithTimeout(scanner, 10000))
            ui.waitUntil(5000) { ui.runOnUiThread { activity.hasWindowFocus() } }
            instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        } finally { instrumentation.removeMonitor(scanner) }
        ui.waitUntil(5000) { ui.runOnUiThread { ui.activity.hasWindowFocus() } }
        find("Pairing link").performTextInput("https://example.org")
        find("Use a direct KrewBot pairing link. Relay-only links aren't supported.").performScrollTo().assertIsDisplayed()
        find("Connect").assertIsNotEnabled()
    }

    @Test fun settingsAndSharing() {
        val link = InstrumentationRegistry.getArguments().getString("settingsLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Test conversation").performClick()
        ui.activityRule.scenario.onActivity { activity ->
            activity.startActivity(android.content.Intent(activity, MainActivity::class.java)
                .setAction(android.content.Intent.ACTION_SEND).setType("text/plain")
                .putExtra(android.content.Intent.EXTRA_TEXT, "Synthetic share"))
        }
        find("Insert in draft").performClick()
        find("Synthetic share")
        menu("Chats")
        menu("Vault")
        find("New secret").performClick()
        find("Entry name").performTextInput("android-example")
        find("Secret").performTextInput("synthetic-value")
        find("Confirm").performClick()
        find("android-example")
        find("Remove entry").performClick()
        find("Confirm").performClick()
        find("Nothing here yet")
        menu("Accounts")
        find("Connect icloud").performClick()
        find("App password")
        find("Cancel").performClick()
        menu("Connections")
        find("Apple Calendar")
        ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Mail details"))
        find("Mail details").performClick()
        find("team@example.com")
        find("You can give read-only or read and write access")
        ui.onNode(hasText("Send emails · ask") and hasAnyAncestor(isDialog())).performScrollTo().assertIsDisplayed()
        find("Back").performClick()
        find("All apps").performClick()
        find("All connections")
        find("Most popular")
        find("Search apps").performTextInput("missing-app-82415")
        find("No more apps match.")
        find("Search apps").performTextReplacement("databases")
        find("Pages, databases and comments").assertIsDisplayed()
        ui.onNode(hasText("Connect") and hasAnySibling(hasText("Notion"))).performClick()
        find("Server URL").assertTextContains("https://mcp.notion.com/mcp")
        find("Cancel").performClick()
        find("Search apps").assertTextContains("databases")
        find("Search apps").performTextReplacement("Notion")
        find("Pages, databases and comments")
        ui.onNodeWithTag("app-directory").performScrollToNode(hasText("Use a Composio key instead"))
        find("Use a Composio key instead").performScrollTo().performClick()
        find("Composio API key")
        find("Cancel").performClick()
        find("All apps").performClick()
        find("All connections").assertIsDisplayed()
        val add="＋  Add by URL…"
        ui.onNodeWithTag("app-directory").performScrollToNode(hasText(add))
        find(add).performClick()
        find("Server URL").performTextInput("http://example.org")
        find("Review").assertIsNotEnabled()
        find("Server URL").performTextReplacement("http://127.0.0.1:9/test-android")
        find("Name (optional)").performTextInput("Preview fixture")
        find("Review").performClick()
        find("Back").performClick()
        find("Review").performClick()
        find("Add server").performClick()
        find("Added, but the server isn’t connected. Check Connections for details.")
        find("Done").performClick()
        menu("Settings")
        find("Privacy & Security").performScrollTo().performClick()
        ui.onNodeWithText("App usage privacy").assertDoesNotExist()
        val usage = find("Share app usage on this device").performScrollTo()
        usage.assertIsOn().performClick()
        usage.assertIsOff()
        find("Usage sharing is off.")
        find("Settings categories").performClick()
        find("Privacy & Security").performScrollTo().performClick()
        find("Share app usage on this device").performScrollTo().assertIsOff().performClick()
        find("Share app usage on this device").assertIsOn()
        check(ui.activity.getSharedPreferences("usage",0).all == mapOf("enabled" to true))
        find("Change passcode").performScrollTo().performClick()
        find("Current passcode").performTextInput("2468")
        find("New passcode").performTextInput("4321")
        find("Repeat passcode").performTextInput("4322")
        find("Confirm").assertIsNotEnabled()
        find("Cancel").performClick()
        find("Settings categories").performClick()
        find("Model").performClick()
        find("Chats · Default").performScrollTo().performClick()
        find("Claude Opus 5.5").performClick()
        find("Chats · claude-opus-5-5").performScrollTo().performClick()
        ui.onNode(hasText("Default") and hasAnyAncestor(isDialog())).performClick()
        find("Chats · Default")
        find("Settings categories").performClick()
        find("KrewBot").performClick()
        find("Dark").performScrollTo().performClick()
        find("Light").performClick()
        find("System").performClick()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun approvalAndFeed() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Requests")
        find("Approve synthetic action")
        find("Allow once").performClick()
        find("Nothing here yet")
        menu("Feed")
        find("Ask about this").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("> Train timetable\n> Leaves at noon.",substring=true).fetchSemanticsNodes().isNotEmpty() }
        find("Message").performTextClearance()
        menu("Feed")
        find("Train timetable").performTouchInput { longClick() }
        find("Found by searching “train times”")
        find("Open in chat")
        find("Less like this")
        ui.onNode(hasText("Add to To-do") and hasAnyAncestor(isDialog())).performClick()
        find("Nothing here yet")
        find("To-do").performClick()
        find("Train timetable")
        menu("Permissions")
        find("Nothing here yet")
        menu("Usage")
        find("‹ Chats  /  Usage")
        menu("Ideas")
        find("Ideas").assertIsSelected()
        menu("Work")
        find("‹ Chats  /  Work")
        menu("Connectors")
        find("‹ Chats  /  Connectors")
        find("Example Notes").performClick()
        find("Remove app")
        find("Back").performClick()
        find("Example Notes")
        menu("Skills")
        find("‹ Chats  /  Skills")
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun alertsAndFeed() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        find("Feed").performClick()
        find("Gmail · Lee Dental")
        find("Gmail · mail.google.com")
        ui.onAllNodesWithText("Today").onFirst().assertExists()
        find("Weather report")
        find("Weather report").performTouchInput { swipeLeft() }
        find("Hide").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Weather report").fetchSemanticsNodes().isEmpty() }
        find("Parcel arrives Saturday").performTouchInput { swipeLeft() }
        find("Hide").performClick()
        find("Nothing here yet")
        val manager = ui.activity.getSystemService(android.app.NotificationManager::class.java)
        ui.waitUntil(10000) { manager.activeNotifications.any { it.id == 1 } }
        val notice = manager.activeNotifications.first { it.id == 1 }.notification
        check(notice.extras.getString(android.app.Notification.EXTRA_TITLE) == "New activity in KrewBot")
        check(notice.extras.getString(android.app.Notification.EXTRA_TEXT) == null)
        ui.activityRule.scenario.recreate()
        find("Passcode")
        tapNotification()
        ui.waitForIdle()
        ui.onNodeWithText("Test history").assertDoesNotExist()
        enterCode("2468")
        find("Received")
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
        ui.waitUntil(5000) { manager.activeNotifications.none { it.id == 1 } }
    }

    @Test fun macAndBuy() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Settings")
        find("Connections").performScrollTo().performClick()
        find("Recipes").performScrollTo()
        find("On Lee's MacBook · 2 tools").performScrollTo().assertIsDisplayed()
        captureSetup("MacApps")
        captureSetup("MacDetails") {
            find("Recipes").performScrollTo().performClick()
            find("Runs on")
            find("Remove app")
            ui.onNodeWithText("Add account").assertDoesNotExist()
        }
        val toggle=ui.onNodeWithTag("connector-on")
        toggle.assertIsOn().performClick()
        ui.waitUntil(10000) { ui.onAllNodes(hasTestTag("connector-on") and isOff() and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        toggle.performClick()
        ui.waitUntil(10000) { ui.onAllNodes(hasTestTag("connector-on") and isOn() and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        fun permission(name:String,option:String,expected:String) {
            val tag="permission-$name"
            ui.onNodeWithTag(tag).performScrollTo().assertIsEnabled().performClick()
            ui.onNode(hasText(option,substring=option=="Auto ·") and hasAnyAncestor(isPopup())).performClick()
            ui.waitUntil(10000) { ui.onAllNodes(hasTestTag(tag) and hasText(expected,substring=true) and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        }
        ui.onNodeWithTag("permission-All tools").assertTextEquals("Ask")
        permission("All tools","Each tool's default","Each tool's default")
        permission("All tools","Ask","Ask")
        val initial=ui.onNodeWithTag("permission-Search recipes").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text
        permission("Search recipes","Off","Off")
        permission("Search recipes","Auto ·",initial)
        find("Back").performClick()
        captureSetup("MacHelp") {
            find("＋  Add an app…").performScrollTo().performClick()
            find("All connections").assertIsDisplayed()
            val help="An MCP server that runs on your Mac is added in KrewBot on that Mac."
            ui.onNodeWithTag("app-directory").performScrollToNode(hasText(help))
            find(help).assertIsDisplayed()
        }
        find("Back").performClick()
        menu("Chats")
        ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Kitchen test"))
        find("Kitchen test").performClick()
        find("KrewBot says: Pays 120.00 for a [desk lamp](https://x.example)").assertIsDisplayed()
        find("Allow once")
        ui.onNodeWithText("Always allow").assertDoesNotExist()
        captureSetup("BuyCard")
        ui.runOnUiThread {
            ui.activity.speech=object:AudioSession {
                override var listening=false
                override fun close() { listening=false }
                override fun listen(onText:(String)->Unit) { listening=true }
                override fun read(text:String,finished:()->Unit) { finished() }
            }
        }
        find("Voice").performClick()
        find("Confirm").performClick()
        find("Waiting for approval")
        find("KrewBot says: Pays 120.00 for a [desk lamp](https://x.example)").assertIsDisplayed()
        find("Approve").assertIsEnabled()
        check(!ui.activity.speech.listening)
        captureSetup("CallApproval")
        find("Not now").performClick()
        find("Listening")
        check(ui.activity.speech.listening)
        find("Mute").performClick()
        find("Muted")
        check(!ui.activity.speech.listening)
        find("Unmute").performClick()
        find("Listening")
        check(ui.activity.speech.listening)
        find("End voice").performClick()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Don't allow").fetchSemanticsNodes().isEmpty() }
        // The iPhone Mac tools flow runs in the main chat, separate from the purchase worker.
        menu("Chats")
        find("Main chat").performClick()
        find("Message").performTextInput("usetool:recipes__search_recipes")
        find("Send").performClick()
        find("Allow once")
        captureSetup("MacApproval")
        find("Allow once").performClick()
        ui.waitUntil(30000) { ui.onAllNodesWithText("which isn't connected now",substring=true).fetchSemanticsNodes().isNotEmpty() }
        ui.waitUntil(15000) {
            ui.onAllNodesWithText("Approval used: Recipes: Search recipes", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithText("Allow once").assertDoesNotExist()
        captureSetup("MacAway")
        menu("Chats")
        ui.onAllNodes(hasScrollAction()).onLast().performScrollToNode(hasText("Receipt history"))
        find("Receipt history").performClick()
        find("Newer reply 50")
        val history = ui.onNode(hasScrollToIndexAction())
        history.performScrollToNode(hasText("Earlier messages"))
        find("Earlier messages").performClick()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Earlier messages").fetchSemanticsNodes().isEmpty() }
        history.performScrollToNode(hasText("Historical action"))
        val receipt = find("Rejected: Old test request")
        receipt.performScrollTo().assertIsDisplayed().assert(hasStateDescription("Collapsed")).performClick()
        receipt.assert(hasStateDescription("Expanded"))
        find("Old test request")
        ui.onNodeWithText("Allow once").assertDoesNotExist()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
        // A tool-only message launches a dialog, unlike the inline receipt above.
        ui.runOnUiThread {
            ui.activity.setContent {
                MuseTheme(false) { ToolChip("How I did this", "done") {} }
            }
        }
        find("How I did this").assertHasClickAction().assert(
            SemanticsMatcher.keyNotDefined(androidx.compose.ui.semantics.SemanticsProperties.StateDescription))
    }

    @Test fun workerApproval() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Test conversation").performClick()
        find("Worker needs permission")
        find("Don't allow").performScrollTo().assertIsDisplayed().assertIsEnabled()
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        ui.waitUntil(5000) { ui.onAllNodesWithText("Don't allow").fetchSemanticsNodes().isEmpty() }
        find("Stop work in this chat").performClick()
        find("Confirm").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Stop work in this chat").fetchSemanticsNodes().isEmpty() }
        menu("Work")
        find("Synthetic worker")
        ui.onNodeWithTag("work-Synthetic worker").performScrollTo().performClick()
        find("Read-only work log")
        find("Work log example")
        ui.onNode(hasText("Send") or hasContentDescription("Send")).assertDoesNotExist()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun taskConsent() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Price comparison").performClick()
        find("Check where you're signed in?")
        find("Allow")
        find("Don’t check").performClick()
        find("Continuing with public prices.")
        ui.onNodeWithText("Allow").assertDoesNotExist()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun offlineForget() {
        assumeNotNull(InstrumentationRegistry.getArguments().getString("syntheticLink"))
        find("Use it with your Mac")
        val vault = Vault(ui.activity)
        check(vault.names().isEmpty())
        vault.save(obj("v" to 1, "serverId" to "offline-test", "token" to "unused",
            "addresses" to org.json.JSONArray().put("wss://127.0.0.1:9"), "fingerprint" to "0".repeat(64)))
        check(!vault.accepts(obj("serverId" to "offline-test", "fingerprint" to "1".repeat(64))))
        ui.activityRule.scenario.recreate()
        find("Can't reach KrewBot. Check Wi-Fi or Tailscale.")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Use it with your Mac")
        check(vault.names().isEmpty())
    }

    @Test fun passwordCard() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Password cards").performClick()
        find("New password for shop.example.com")
        find("Use at least 12 characters")
        find("Set new password").performClick()
        find("Current password").performTouchInput { click() }
        find("Current password").assertIsFocused()
        find("Current password").performTextInput("example-only")
        find("New password").performTextInput("fake-only-password")
        find("Repeat password").performTextInput("mismatch")
        find("Confirm").assertIsNotEnabled()
        find("Repeat password").performTextReplacement("fake-only-password")
        find("Confirm").assertIsEnabled()
        find("Cancel").performClick()
        find("Add this login to the vault").performClick()
        find("Add shop-example-com")
        find("Username").performTouchInput { click() }
        find("Username").assertIsFocused()
        find("Cancel").performClick()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun navigationAndQuotes() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Mac requests").performClick()
        find("Copy quote").performClick()
        find("Copied")
        ui.runOnUiThread {
            val clipboard = ui.activity.getSystemService(android.content.ClipboardManager::class.java)
            check(clipboard.primaryClip?.getItemAt(0)?.text.toString() == "Hello there.\nThanks.")
            clipboard.clearPrimaryClip()
        }
        find("Import browser cookies on your Mac in KrewBot.")
        find("Remind me on my Mac").performScrollTo()
        find("Turn on Messages?")
        menu("Chats")
        find("Main chat").performClick()
        fun ask(question: String, reply: String) {
            find("Message").performTextInput(question)
            find("Send").performClick()
            find(reply)
        }
        ask("Remember juniper824", "Saved.")
        ask("recall:juniper824", "I remember.")
        menu("Chats")
        find("Start fresh").performClick()
        find("Confirm").performClick()
        find("Main chat").performClick()
        find("Started fresh")
        ask("recall:juniper824", "Forgotten.")
        menu("Chats")
        find("Mac requests").performClick()
        find("Remind me on my Mac")
        fun ime(expected: Boolean) {
            if (android.os.Build.VERSION.SDK_INT >= 30) ui.waitUntil(5000) {
                ui.runOnUiThread { ui.activity.window.decorView.rootWindowInsets.isVisible(android.view.WindowInsets.Type.ime()) == expected }
            }
        }
        find("Message").performTouchInput { click() }
        ime(true)
        find("Menu").performClick()
        ime(false)
        find("Message").assertIsNotFocused()
        ui.onNodeWithContentDescription("Settings").performClick()
        repeat(2) { round ->
            find("Search settings").performTextInput("appearance")
            ui.onNodeWithText("Model").assertDoesNotExist()
            find("KrewBot").performClick()
            find("Assistant name")
            closeSettings()
            find("Message")
            if (round == 0) menu("Settings")
        }
        menu("Devices")
        ui.onNodeWithText("Your assistant runs on", substring = true).assertExists()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun subscriptionReturn() {
        val link = InstrumentationRegistry.getArguments().getString("signInLink")
        assumeNotNull(link)
        ui.runOnUiThread { ui.activity.hosting = TestStore(link!!) }
        find("Get a private, secure server").performClick()
        find("Start your free week").performScrollTo().performClick()
        enterCode("2468")
        find("Welcome to KrewBot")
        captureSetup("Name")
        fun name() = find("Assistant name").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.EditableText].text
        val initial = name()
        check(initial.isNotEmpty() && initial != "KrewBot")
        find("Another name").performClick()
        ui.waitUntil(5000) { name() != initial }
        val suggestion = name()
        find("Assistant name").performTextReplacement("Unsaved")
        find("Skip").performClick()
        find("Use free models")
        find("Back").performScrollTo().performClick()
        check(name() == suggestion)
        find("Assistant name").performTextReplacement("Android setup")
        find("Continue").performClick()
        fun usage() = find("Share app usage on this device")
        fun sharing() = find("Share my conversations to help improve KrewBot")
        sharing().assertIsOff()
        captureSetup("Privacy")
        usage().performScrollTo().assertIsOn().performClick()
        usage().assertIsOff()
        sharing().assertIsOff().performClick()
        find("Confirm").performClick()
        ui.waitUntil(5000) { ui.onAllNodes(isOn() and hasText("Share my conversations to help improve KrewBot")).fetchSemanticsNodes().isNotEmpty() }
        usage().assertIsOff()
        sharing().performClick()
        find("Confirm").performClick()
        ui.waitUntil(5000) { ui.onAllNodes(isOff() and hasText("Share my conversations to help improve KrewBot")).fetchSemanticsNodes().isNotEmpty() }
        usage().assertIsOff()
        sharing().performScrollTo()
        find("Back").performScrollTo().performClick()
        check(name() == "Android setup")
        find("Skip").performClick()
        usage().performScrollTo().assertIsOff().performClick()
        usage().assertIsOn()
        find("Connect my AI provider").performScrollTo().performClick()
        find("Gemini")
        captureSetup("Providers")
        ui.onNodeWithText("Anthropic API").assertDoesNotExist()
        // The sheet inherits the activity's secure flag when it is created.
        // Only the empty fixture is captured, before any key can be entered.
        val flag=android.view.WindowManager.LayoutParams.FLAG_SECURE
        ui.runOnUiThread { ui.activity.window.clearFlags(flag) }
        try {
            find("More providers").performScrollTo().performClick()
            find("Anthropic API")
            captureSetup("OtherOptions")
        } finally { ui.runOnUiThread { ui.activity.window.addFlags(flag) } }
        find("Your model server").performClick()
        find("Server URL")
        ui.onNode(hasText("Connect") and hasAnyAncestor(isDialog())).assertIsNotEnabled()
        find("Cancel").performClick()
        find("More providers").performScrollTo().performClick()
        find("Search providers").performTextInput("router")
        ui.onNodeWithText("Anthropic API").assertDoesNotExist()
        find("OpenRouter").performClick()
        find("API key")
        find("Cancel").performClick()
        find("ChatGPT Plus or Pro plan")
        find("Use a Claude token").performScrollTo().performClick()
        find("Confirm").assertIsNotEnabled()
        find("Paste a token").performTextInput("placeholder-only")
        find("Confirm").assertIsEnabled()
        find("Cancel").performClick()
        find("ChatGPT Plus or Pro plan").performScrollTo().performClick()
        find("ChatGPT Plus or Pro plan").assertIsSelected()
        find("Claude Pro or Max plan").performScrollTo().performClick()
        find("Claude Pro or Max plan").assertIsSelected()
        find("Connect").performScrollTo().performClick()
        find("Open sign-in page")
        check(signInPage("claude-subscription", "https://claude.com.example.test/login") == null)
        check(signInPage("chatgpt-subscription", "https://chatgpt.com@not.example/login") == null)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("Sign-in code")
        ui.activityRule.scenario.recreate()
        find("Passcode")
        ui.onNodeWithText("Sign-in code").assertDoesNotExist()
        enterCode("2468")
        find("Sign-in code").performTextInput("abc#123")
        find("Submit code").performClick()
        find("Subscription connected")
        find("Done").performClick()
        find("Claude subscription")
        ui.runOnUiThread { ui.activity.hosting = null }
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun manageChat() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("9999")
        ui.waitUntil(5000) { ui.onAllNodesWithText("Wrong passcode", substring = true).fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("Test conversation").assertDoesNotExist()
        enterCode("2468")
        menu("Chats")
        find("Test conversation")
        find("Rename").performClick()
        find("Value").performTextReplacement("Updated title")
        find("Save").performClick()
        find("Updated title")
        find("Archive").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Updated title").fetchSemanticsNodes().isEmpty() }
        find("Menu").performClick()
        find("Archived").performScrollTo().performClick()
        find("Updated title").performScrollTo().assertIsDisplayed()
        find("Archived").performScrollTo().performClick()
        ui.onNodeWithText("Updated title").assertDoesNotExist()
        ui.onNodeWithTag("drawer.search").performTextInput("Updated")
        val result=find("Updated title")
        ui.waitUntil(5000) { result.isDisplayed() }
        result.assertIsDisplayed()
        ui.onNodeWithTag("drawer.search").performTextClearance()
        ui.onNodeWithText("Updated title").assertDoesNotExist()
        find("Close sidebar").performClick()
        find("Show archived").performClick()
        find("Restore").performClick()
        find("Archive")
        find("Delete").performClick()
        find("Cancel").performClick()
        find("Updated title")
        find("Rename").performClick()
        find("Value").performTextReplacement("Test conversation")
        find("Save").performClick()
        find("Test conversation").performClick()
        find("Learned a new skill: trip-packing")
        find("Undo").performClick()
        find("Removed skill trip-packing")
        ui.onNodeWithText("Undo").assertDoesNotExist()
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }

    @Test fun pairedJourney() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(InstrumentationRegistry.getArguments().getString("badPin")!!)
        connectPairingLink()
        find("Can't reach KrewBot. Check Wi-Fi or Tailscale.")
        find("Try again").performClick()
        find("Use it with your Mac").performClick()
        find("Pairing link").performTextInput(link!!)
        connectPairingLink()
        enterCode("2468")
        menu("Chats")
        find("Test conversation").performClick()
        find("Test history").assertIsDisplayed()
        ui.onNodeWithTag("assistant").performClick()
        find("Schedules").performClick()
        find("Weekly report")
        find("Approvals").performClick()
        find("Approvals").assertIsSelected()
        find("Identity").performClick()
        find("SOUL.md")
        find("MEMORY.md")
        find("Close assistant").performClick()
        find("Test history")
        ui.onNodeWithTag("assistant").performClick()
        find("Browser").performClick()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Nothing open",substring=true).fetchSemanticsNodes().isNotEmpty() }
        find("Close assistant").performClick()
        ui.onNodeWithTag("phone").performTouchInput { swipeRight(startX = 1f) }
        find("Settings")
        ui.onAllNodesWithText("Chats").onLast().performScrollTo().performClick()
        find("Test conversation").performClick()
        transfer()
        menu("Chats")
        menu("Requests")
        find("Review synthetic change").assertIsDisplayed()
        find("Don't allow").performClick()
        find("Nothing here yet")
        menu("Feed")
        find("Train timetable").assertIsDisplayed()
        find("To-do").performClick()
        find("Check tickets").performClick()
        find("From the chat")
        find("Open in chat")
        ui.onNodeWithTag("detailDone").performClick()
        find("Mark not done")
        ui.onNodeWithTag("detailDone").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Mark not done").fetchSemanticsNodes().isEmpty() }
        find("Close").performClick()
        find("Mark done").performClick()
        find("Closed today")
        find("Reopen").performClick()
        find("Mark done")
        find("Check tickets").performTouchInput { longClick() }
        find("Next week").performClick()
        find("Snoozed (1)")
        ui.onNodeWithText("Check tickets").assertDoesNotExist()
        find("Snoozed (1)").performClick()
        find("Check tickets")
        find("0 open")
        find("Snoozed (1)").performClick()
        menu("Spaces")
        menu("To-do")
        menu("Spaces")
        find("Test space").assertIsDisplayed()
        find("Pin").performClick()
        find("Unpin")
        find("Test space").performClick()
        webButton("Mark read", true)
        webButton("Finished")
        find("Refresh").performClick()
        webButton("Finished")
        find("‹ All spaces").performClick()
        menu("Library")
        find("sample.txt")
        find("Test space")
        find("Media").performClick()
        find("chart.png")
        find("Files").performClick()
        find("q3-summary.md").performClick()
        find("# Q3\nRevenue up 12%.")
        find("Close").performClick()
        menu("Search")
        find("Search chats and files").performTextInput("history")
        find("Find").performClick()
        find("Open chat").performClick()
        find("Test history")
        find("Message").performTextInput("Saved draft")
        menu("Chats")
        find("New chat").performClick()
        find("Value").performTextInput("Second chat")
        find("Save").performClick()
        menu("Chats")
        find("Test conversation").performClick()
        find("Saved draft")
        menu("Settings")
        find("KrewBot").performScrollTo().performClick()
        find("Assistant name").performTextReplacement("Android test")
        find("Save name").performClick()
        ui.waitUntil(5000) { ui.onAllNodes(hasText("Save name") and isNotEnabled()).fetchSemanticsNodes().isNotEmpty() }
        find("Ocean").performScrollTo().performClick()
        ui.waitUntil(5000) { ui.onAllNodes(hasText("Ocean") and isSelected()).fetchSemanticsNodes().isNotEmpty() }
        find("Settings categories").performClick()
        find("KrewBot").performClick()
        find("Android test")
        find("Ocean").assertIsSelected()
        find("Coral").performClick()
        ui.waitUntil(5000) { ui.onAllNodes(hasText("Coral") and isSelected()).fetchSemanticsNodes().isNotEmpty() }
        menu("Schedules")
        find("Weekly report")
        find("Pause").performClick()
        find("Resume").performClick()
        find("Pause")
        menu("Memory")
        fun memoryText(part: String) {
            ui.waitUntil(10000) { ui.onAllNodesWithText(part, substring = true).fetchSemanticsNodes().isNotEmpty() }
        }
        find("MEMORY.md")
        for (extra in listOf("USER.md", "NOW.md", "PEOPLE.md")) ui.onNodeWithText(extra).assertDoesNotExist()
        ui.waitUntil(10000) { ui.onAllNodesWithText("Loading…").fetchSemanticsNodes().isEmpty() }
        find("SOUL.md").performClick()
        memoryText("You're not a chatbot")
        find("Edit").performClick()
        val editor = ui.onNode(hasSetTextAction() and hasAnyAncestor(isDialog()))
        editor.assert(hasContentDescription("SOUL.md"))
        editor.performTextInputSelection(androidx.compose.ui.text.TextRange(editor.fetchSemanticsNode()
            .config[androidx.compose.ui.semantics.SemanticsProperties.EditableText].length))
        editor.performTextInput("\n- Use metric units.")
        find("Save").performClick()
        find("Done").performClick()
        menu("Schedules")
        find("Weekly report")
        menu("Memory")
        find("SOUL.md")
        ui.waitUntil(10000) { ui.onAllNodesWithText("Loading…").fetchSemanticsNodes().isEmpty() }
        find("SOUL.md").performClick()
        memoryText("Use metric units.")
        find("Done").performClick()
        find("MEMORY.md").performClick()
        memoryText("What I know about you")
        memoryText("Your assistant:")
        memoryText("Prefers tea")
        find("Undo").performClick()
        ui.waitUntil(10000) {
            ui.onAllNodesWithText("Prefers tea", substring = true).fetchSemanticsNodes().isEmpty() &&
                ui.onAllNodesWithText("Undo").fetchSemanticsNodes().isEmpty()
        }
        memoryText("What I know about you")
        find("Edit").performClick()
        editor.assert(hasContentDescription("MEMORY.md"))
        editor.performTextReplacement("discard changes")
        ui.onNode(hasText("MEMORY.md") and hasAnyAncestor(isDialog())).performTouchInput { swipeDown(endY = 1700f) }
        find("discard changes")
        find("Cancel").performClick()
        memoryText("What I know about you")
        find("Done").performClick()
        menu("Devices")
        find("‹ Chats  /  Devices")
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("‹ Chats  /  Devices")
        ui.activityRule.scenario.recreate()
        find("Passcode")
        ui.onNodeWithText("Test conversation").assertDoesNotExist()
        enterCode("2468")
        menu("Chats")
        find("Test conversation").performClick()
        find("Saved draft")
        menu("Devices")
        find("Add or switch assistant").performClick()
        find("Use it with your Mac").performClick()
        find("Pairing link")
        ui.onNode(hasText("Use ", substring = true) and hasClickAction()).performClick()
        enterCode("2468")
        menu("Chats")
        find("Test conversation").performClick()
        find("Saved draft")
        menu("Forget device")
        find("Forget").performClick()
        find("Use it with your Mac")
    }
}
