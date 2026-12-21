package com.krewbot.android

import org.junit.Assert.*
import org.junit.Test

class SetupProvidersTest {
    @Test fun acceptedKeyIsSelectedAndCanContinue() {
        for (provider in listOf("anthropic","openai","openrouter","google")) {
            for (status in listOf("ok","unknown")) {
                val options=SetupProviders(provider,status)
                assertEquals(provider,options.connected)
                assertEquals(provider,options.initial)
                assertEquals(1,options.rows.count { it==provider })
            }
        }
    }

    @Test fun unconfiguredOrRejectedKeyDoesNotOfferNext() {
        for (status in listOf("not_configured","needs_replacing")) {
            val options=SetupProviders("openrouter",status)
            assertNull(options.connected)
            assertEquals("claude-subscription",options.initial)
            assertFalse(options.rows.contains("openrouter"))
        }
    }
}
