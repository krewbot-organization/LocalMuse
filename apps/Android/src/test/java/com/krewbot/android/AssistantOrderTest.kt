package com.krewbot.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class AssistantOrderTest {
    @Test fun legacyVaultKeepsEveryAssistant() {
        val data = JSONObject("""{"servers":{"a":{},"b":{}}}""")
        assertEquals(data.getJSONObject("servers").keys().asSequence().toList(), assistantOrder(data))
    }

    @Test fun removedOrDuplicateEntriesDoNotHideNewAssistants() {
        val data = JSONObject("""{"servers":{"a":{},"b":{},"c":{}},"order":["b","removed","b","a"]}""")
        assertEquals(listOf("b","a","c"), assistantOrder(data))
    }
}
