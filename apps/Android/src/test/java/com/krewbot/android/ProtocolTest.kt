package com.krewbot.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    @Test fun expiryUsesTwoUnitsWithoutRoundingToTheNextDay() {
        assertEquals("2 days, 23 hrs", approvalRemaining(259199999L))
        assertEquals("1 hr, 1 min", approvalRemaining(3660000L))
        assertEquals("1 min", approvalRemaining(999L))
    }

    private fun fixture(name: String) = JSONObject(
        checkNotNull(javaClass.getResourceAsStream("/$name.json")).bufferedReader().use { it.readText() }
    )

    @Test fun oneTimeTaskIsNotDoneWhileWaitingForItsWorker() {
        val task = JSONObject().put("kind","task").put("timeZone","Asia/Tokyo")
        assertEquals("Queued",scheduleStatus(task,false))
        assertEquals("Running",scheduleStatus(task,true))
        assertEquals("Paused",scheduleStatus(task.put("paused",true),true))
        assertEquals("Once · Asia/Tokyo",scheduleRepeat(task,"Europe/London"))
        task.put("when",JSONObject().put("cron","0 9 * * 1"))
        assertEquals("Repeats",scheduleRepeat(task,"Asia/Tokyo"))
        assertEquals("Done",scheduleStatus(task.put("paused",false).put("kind","reminder"),false))
    }

    @Test fun copyOnlyTheQuotedDraft() {
        assertEquals(listOf("one\n\ntwo", "three"), quotedDrafts("Intro\n> one\n>\n> two\nEnd\n> three\n~~~\n> ignored\n~~~"))
    }

    @Test fun defaultsRequireProviderSupport() {
        for (provider in listOf("openai", "openrouter", "google", "chatgpt-subscription", "model-server"))
            assertFalse(hasModelDefault(provider))
        assertTrue(hasModelDefault("anthropic"))
        assertTrue(hasModelDefault("claude-subscription"))
    }

    @Test fun secretSubmissionCannotAlterDecline() {
        val card = obj("messageId" to "m1")
        val submit = formParams(card, obj("password" to "synthetic", "newPassword" to "example"))
        assertEquals("synthetic", submit.getString("password"))
        assertEquals(setOf("messageId"), card.keys().asSequence().toSet())
        assertFalse(formParams(card, obj()).has("newPassword"))
    }

    @Test fun directAndDualRoute() {
        val sample = fixture("pairing")
        for (link in listOf(sample, sample.getJSONObject("bothRoutes"))) {
            val data = pairing(link.getString("link"))
            assertEquals(Server.read(sample.getJSONObject("payload")), Server.read(data))
            assertEquals("https://192.168.1.20:47111", Server.read(data).addresses.single())
        }
        assertEquals("android", fixture("device-android").getString("platform"))
    }

    @Test fun rejectUntrustedRoutes() {
        for (url in listOf("ws://host", "wss://user@host", "wss://host/bad", "wss://host?key=value")) {
            val data = fixture("pairing").getJSONObject("payload")
            data.getJSONArray("addresses").put(0, url)
            assertThrows(IllegalArgumentException::class.java) { Server.read(data) }
        }
        assertThrows(IllegalArgumentException::class.java) {
            Server.read(fixture("pairing").getJSONObject("payload").put("fingerprint", "abc"))
        }
    }

    @Test fun listsAndRpc() {
        val results = fixture("results")
        for (page in Page.entries) {
            val result = results.getJSONObject(page.method)
            if (page == Page.Settings) assertTrue(result.has("assistantName"))
            else assertTrue(page.label, result.rows(page.key).isNotEmpty())
        }
        val message = results.getJSONObject(Page.Thread.method).rows("messages").first()
        assertTrue(message.summary().contains("I checked your calendar."))
        val wire = fixture("rpc").getJSONObject("request")
        assertEquals(wire.toString(), request(7, "messages.send", fixture("params").getJSONObject("messages.send")).toString())
    }

    @Test fun olderCardUpdateSurvivesRefreshWithoutAppendingUnseenMessages() {
        val old = obj("id" to "old")
        val removed = obj("id" to "old", "undone" to true)
        val newer = obj("id" to "new")
        val page = listOf(old)
        assertSame(page, replaceLoadedMessage(page, newer))
        val updated = replaceLoadedMessage(page, removed)
        assertEquals(listOf(removed, newer), mergeMessages(updated, listOf(newer)))
    }

    @Test fun recentSnapshotsReplaceOlderStreamingRows() {
        val old = obj("id" to "a")
        val pending = obj("id" to "b", "status" to "streaming")
        val complete = obj("id" to "b", "status" to "complete")
        val next = obj("id" to "c")
        assertEquals(listOf(old, complete, next), mergeMessages(listOf(old, pending), listOf(complete, next)))
    }
}
