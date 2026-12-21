package com.krewbot.android

import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.*
import org.junit.Test

class MemoryPreviewTest {
    @Test fun formatsTemplateWithoutChangingInput() {
        val source = "# SOUL.md\n\n- **Be helpful.** Say *hello*."
        val preview = memoryPreview(source)
        assertEquals("SOUL.md\n\n•  Be helpful. Say hello.", preview.text)
        assertTrue(preview.spanStyles.any { it.item.fontWeight == FontWeight.Bold &&
            preview.text.substring(it.start, it.end) == "Be helpful." })
    }

    @Test fun keepsCodeAndUnclosedMarkers() {
        val source = "```\n# literal\n**text**\n```\n*unfinished\n"
        assertEquals(source, memoryPreview(source).text)
        assertEquals("**example**", memoryPreview("`**example**`").text)
    }
}
