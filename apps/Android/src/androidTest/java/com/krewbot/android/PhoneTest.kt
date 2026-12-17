package com.krewbot.android

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Rule
import org.junit.Test
import org.junit.Assume.assumeNotNull

class PhoneTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()

    private fun find(label: String): SemanticsNodeInteraction {
        ui.waitUntil(15000) { ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty() }
        return ui.onNodeWithText(label)
    }

    private fun menu(label: String) {
        find("Menu").performClick()
        ui.onAllNodesWithText(label).onLast().performScrollTo().performClick()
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
                    "document.getElementById('mark')?.textContent"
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

    @Test fun invalidLink() {
        find("Pairing link").performTextInput("https://example.org")
        find("Use a direct KrewBot pairing link. Relay-only links aren't supported.").assertIsDisplayed()
        ui.onNodeWithText("Pair").assertDoesNotExist()
    }

    @Test fun settingsAndSharing() {
        val link = InstrumentationRegistry.getArguments().getString("settingsLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation").performClick()
        ui.activityRule.scenario.onActivity { activity ->
            activity.startActivity(android.content.Intent(activity, MainActivity::class.java)
                .setAction(android.content.Intent.ACTION_SEND).setType("text/plain")
                .putExtra(android.content.Intent.EXTRA_TEXT, "Synthetic share"))
        }
        find("Insert in draft").performClick()
        find("Synthetic share")
        find("‹ All chats").performClick()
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
        menu("Settings")
        find("Change passcode").performClick()
        find("Current passcode").performTextInput("2468")
        find("New passcode").performTextInput("4321")
        find("Repeat passcode").performTextInput("4322")
        find("Confirm").assertIsNotEnabled()
        find("Cancel").performClick()
        find("Chats · Default").performScrollTo().performClick()
        find("Claude Opus 5.5").performClick()
        find("Chats · claude-opus-5-5").performScrollTo().performClick()
        find("Default").performClick()
        find("Chats · Default")
        find("Dark").performScrollTo().performClick()
        find("Light").performClick()
        find("System").performClick()
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun approvalAndFeed() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Requests").performClick()
        find("Approve synthetic action")
        find("Approve once").performClick()
        find("Nothing here yet")
        find("Feed").performClick()
        find("Add to To-do").performClick()
        find("Nothing here yet")
        find("To-do").performClick()
        find("Train timetable")
        menu("Permissions")
        find("Nothing here yet")
        menu("Usage")
        find("‹ Chats  /  Usage")
        menu("Ideas")
        find("‹ Chats  /  Ideas")
        menu("Work")
        find("‹ Chats  /  Work")
        menu("Connectors")
        find("‹ Chats  /  Connectors")
        menu("Skills")
        find("‹ Chats  /  Skills")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun alertsAndFeed() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Feed").performClick()
        find("Weather report")
        find("Hide").performClick()
        find("Nothing here yet")
        val manager = ui.activity.getSystemService(android.app.NotificationManager::class.java)
        ui.waitUntil(10000) { manager.activeNotifications.any { it.id == 1 } }
        val notice = manager.activeNotifications.first { it.id == 1 }.notification
        check(notice.extras.getString(android.app.Notification.EXTRA_TITLE) == "New activity in KrewBot")
        check(notice.extras.getString(android.app.Notification.EXTRA_TEXT) == null)
        ui.activityRule.scenario.recreate()
        find("Passcode")
        notice.contentIntent.send()
        ui.waitForIdle()
        ui.onNodeWithText("Test history").assertDoesNotExist()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Received")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
        ui.waitUntil(5000) { manager.activeNotifications.none { it.id == 1 } }
    }

    @Test fun workerApproval() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation").performClick()
        find("Worker needs permission")
        find("Decline").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Decline").fetchSemanticsNodes().isEmpty() }
        menu("Work")
        find("Synthetic worker")
        find("Open work").performClick()
        find("Read-only work log")
        find("Work log example")
        ui.onNodeWithText("Send").assertDoesNotExist()
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun taskConsent() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Price comparison").performClick()
        find("Check where you're signed in?")
        find("Allow")
        find("Don’t check").performClick()
        find("Continuing with public prices.")
        ui.onNodeWithText("Allow").assertDoesNotExist()
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun offlineForget() {
        assumeNotNull(InstrumentationRegistry.getArguments().getString("syntheticLink"))
        find("Pairing link")
        val vault = Vault(ui.activity)
        check(vault.names().isEmpty())
        vault.save(obj("v" to 1, "serverId" to "offline-test", "token" to "unused",
            "addresses" to org.json.JSONArray().put("wss://127.0.0.1:9"), "fingerprint" to "0".repeat(64)))
        check(!vault.accepts(obj("serverId" to "offline-test", "fingerprint" to "1".repeat(64))))
        ui.activityRule.scenario.recreate()
        find("Can't reach KrewBot. Check Wi-Fi or Tailscale.")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
        check(vault.names().isEmpty())
    }

    @Test fun passwordCard() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Password cards").performClick()
        find("New password for shop.example.com")
        find("Use at least 12 characters")
        find("Set new password").performClick()
        find("Current password").performTextInput("example-only")
        find("New password").performTextInput("fake-only-password")
        find("Repeat password").performTextInput("mismatch")
        find("Confirm").assertIsNotEnabled()
        find("Repeat password").performTextReplacement("fake-only-password")
        find("Confirm").assertIsEnabled()
        find("Cancel").performClick()
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun navigationAndQuotes() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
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
        find("‹ All chats").performClick()
        find("Start fresh").performClick()
        find("Confirm").performClick()
        find("Main chat").performClick()
        find("Started fresh")
        find("‹ All chats").performClick()
        find("Mac requests").performClick()
        find("Remind me on my Mac")
        find("Message").performClick()
        find("Menu").performClick()
        find("Message").assertIsNotFocused()
        ui.onAllNodesWithText("Settings").onLast().performScrollTo().performClick()
        repeat(2) { round ->
            find("Rename assistant")
            find("‹ Chats  /  Settings").performClick()
            find("Main chat")
            if (round == 0) menu("Settings")
        }
        menu("Devices")
        ui.onNodeWithText("Your assistant runs on", substring = true).assertExists()
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun subscriptionReturn() {
        val link = InstrumentationRegistry.getArguments().getString("signInLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Name your assistant")
        fun name() = find("Assistant name").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.EditableText].text
        val initial = name()
        check(initial.isNotEmpty())
        find("Another name").performClick()
        ui.waitUntil(5000) { name() != initial }
        find("Assistant name").performTextReplacement("Android setup")
        find("Next").performClick()
        find("Conversation sharing is off.")
        find("Back").performClick()
        check(name() == "Android setup")
        find("Keep original name").performClick()
        find("Choose a model").performClick()
        find("Sign in with Claude").performScrollTo().performClick()
        find("Open sign-in page")
        check(signInPage("claude-subscription", "https://claude.com.example.test/login") == null)
        check(signInPage("chatgpt-subscription", "https://chatgpt.com@not.example/login") == null)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("Sign-in code")
        ui.activityRule.scenario.recreate()
        find("Passcode")
        ui.onNodeWithText("Sign-in code").assertDoesNotExist()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Sign-in code").performTextInput("abc#123")
        find("Submit code").performClick()
        find("Subscription connected")
        find("Done").performClick()
        find("Claude subscription")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun manageChat() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("9999")
        find("Unlock").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Wrong passcode", substring = true).fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("Test conversation").assertDoesNotExist()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation")
        find("Rename").performClick()
        find("Value").performTextReplacement("Updated title")
        find("Save").performClick()
        find("Updated title")
        find("Archive").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("Updated title").fetchSemanticsNodes().isEmpty() }
        find("Show archived").performClick()
        find("Restore").performClick()
        find("Archive")
        find("Delete").performClick()
        find("Cancel").performClick()
        find("Updated title")
        find("Rename").performClick()
        find("Value").performTextReplacement("Test conversation")
        find("Save").performClick()
        find("Test conversation")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }

    @Test fun pairedJourney() {
        val link = InstrumentationRegistry.getArguments().getString("syntheticLink")
        assumeNotNull(link)
        find("Pairing link").performTextInput(InstrumentationRegistry.getArguments().getString("badPin")!!)
        find("Pair").performClick()
        find("Can't reach KrewBot. Check Wi-Fi or Tailscale.")
        find("Try again").performClick()
        find("Pairing link").performTextInput(link!!)
        find("Pair").performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation").performClick()
        find("Test history").assertIsDisplayed()
        transfer()
        find("‹ All chats").performClick()
        find("Requests").performClick()
        find("Review synthetic change").assertIsDisplayed()
        find("Decline").performClick()
        find("Nothing here yet")
        find("Feed").performClick()
        find("Train timetable").assertIsDisplayed()
        find("To-do").performClick()
        find("Mark done").performClick()
        find("Reopen").performClick()
        find("Mark done")
        find("Snooze 1 day").performClick()
        find("Spaces").performClick()
        find("To-do").performClick()
        find("Spaces").performClick()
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
        menu("Search")
        find("Search chats and files").performTextInput("history")
        find("Find").performClick()
        find("Open chat").performClick()
        find("Test history")
        find("Message").performTextInput("Saved draft")
        find("‹ All chats").performClick()
        find("New chat").performClick()
        find("Value").performTextInput("Second chat")
        find("Save").performClick()
        find("‹ All chats").performClick()
        find("Test conversation").performClick()
        find("Saved draft")
        menu("Browser")
        find("Take over").performClick()
        find("Browser input").performTextInput("Hello browser")
        find("Type").performClick()
        find("Hand back").performClick()
        menu("Settings")
        find("Rename assistant").performClick()
        find("Value").performTextReplacement("Android test")
        find("Save").performClick()
        find("Android test")
        menu("Schedules")
        find("Weekly report")
        find("Pause").performClick()
        find("Resume").performClick()
        find("Pause")
        menu("Memory")
        find("Soul")
        ui.onAllNodesWithText("Read or edit").onFirst().performClick()
        find("Edit Soul")
        find("Cancel").performClick()
        menu("Devices")
        find("‹ Chats  /  Devices")
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        find("‹ Chats  /  Devices")
        ui.activityRule.scenario.recreate()
        find("Passcode")
        ui.onNodeWithText("Test conversation").assertDoesNotExist()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation").performClick()
        find("Saved draft")
        menu("Devices")
        find("Add or switch assistant").performClick()
        find("Pairing link")
        ui.onNode(hasText("Use ", substring = true) and hasClickAction()).performClick()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation").performClick()
        find("Saved draft")
        find("Forget device").performClick()
        find("Forget").performClick()
        find("Pairing link")
    }
}
