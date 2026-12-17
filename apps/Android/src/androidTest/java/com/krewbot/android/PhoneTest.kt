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

    @Test fun invalidLink() {
        find("Pairing link").performTextInput("https://example.org")
        find("Use a direct KrewBot pairing link. Relay-only links aren't supported.").assertIsDisplayed()
        ui.onNodeWithText("Pair").assertDoesNotExist()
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
        find("Message").performTextInput("From Android")
        find("Send").performClick()
        find("From Android").assertIsDisplayed()
        find("‹ All chats").performClick()
        find("Requests").performClick()
        find("Review synthetic change").assertIsDisplayed()
        find("Decline").performClick()
        find("Nothing here yet")
        find("Feed").performClick()
        find("Train timetable").assertIsDisplayed()
        find("To-do").performClick()
        find("Mark done").performClick()
        find("Reopen")
        find("Spaces").performClick()
        find("Test space").assertIsDisplayed()
        find("Pin").performClick()
        find("Unpin")
        find("Test space").performClick()
        find("Refresh").performClick()
        find("‹ All spaces").performClick()
        ui.activityRule.scenario.recreate()
        find("Passcode")
        ui.onNodeWithText("Test conversation").assertDoesNotExist()
        find("Passcode").performTextInput("2468")
        find("Unlock").performClick()
        find("Test conversation")
        find("Forget device").performClick()
        find("Pairing link")
    }
}
