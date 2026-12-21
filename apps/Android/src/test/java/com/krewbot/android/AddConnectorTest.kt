package com.krewbot.android

import org.junit.Assert.*
import org.junit.Test

class AddConnectorTest {
    @Test fun checksSchemeAndDestinationBeforeReview() {
        for (url in listOf("https://example.org/mcp", "HTTPS://example.org/mcp", "http://127.0.0.1:9/mcp"))
            assertTrue(url, validConnectorAddress(url))
        for (url in listOf("", "not a URL", "https:/mcp", "http://example.org/mcp", "https://user@example.org/",
            "http://localhost.example.org/", "https://example.org:65536", "file:///tmp/file", "https://example.org/#fragment"))
            assertFalse(url, validConnectorAddress(url))
    }
}
