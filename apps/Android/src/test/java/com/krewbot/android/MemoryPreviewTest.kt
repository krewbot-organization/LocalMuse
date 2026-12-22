package com.krewbot.android

import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.*
import org.junit.Test

class MemoryPreviewTest {
    @Test fun paragraphsRetainStylesAndText() {
        val parts = memoryParagraphs("# Title\n\n- **One**\n- Two\n\nEnd.")
        assertEquals(listOf("Title","•  One","•  Two","End."), parts.map { it.text })
        assertEquals(1, parts[1].paragraphStyles.size)
        assertTrue(parts[1].spanStyles.any { it.item.fontWeight == FontWeight.Bold })
    }

    @Test fun fencedBlankLinesStayInTheSameParagraph() {
        val parts = memoryParagraphs("```text\nA\n\n- literal\n```\n\nB")
        assertEquals(listOf("A\n\n- literal","B"), parts.map { it.text })
    }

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
        assertEquals("# literal\n**text**\n*unfinished\n", memoryPreview(source).text)
        assertEquals("Use *literal* here", memoryPreview("Use \\*literal\\* here").text)
        assertEquals("3 * 5 and check logs", memoryPreview("3 * 5 and **check logs**").text)
        assertEquals("**example**", memoryPreview("`**example**`").text)
    }
}
