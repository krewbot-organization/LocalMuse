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

    @Test fun preservesArithmetic() {
        for (line in listOf("Orders use 3 * 5 * 10 for total units.", "Recipe calls for 5 * 6 cups and 2 * 7 spoons.")) {
            assertEquals(line, memoryPreview(line).text)
        }
    }

    @Test fun keepsCodeAndUnclosedMarkers() {
        val source = "```\n# literal\n**text**\n```\n*unfinished\n"
        assertEquals(source, memoryPreview(source).text)
        assertEquals("**example**", memoryPreview("`**example**`").text)
    }
}
