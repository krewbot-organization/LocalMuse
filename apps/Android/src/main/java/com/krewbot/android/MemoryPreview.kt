package com.krewbot.android

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.sp

private val heading = Regex("^(#{1,6}) +(.+)$")
private val emphasis = Regex("""\\([*\x60\\])|\*\*(?!\s)([^*]+)(?<!\s)\*\*|`([^`]+)`|\*(?!\s)([^*]+)(?<!\s)\*""")

// Preview the headings, lists and emphasis used by the server's memory templates.
// The editor and revision checks always receive the original text.
internal fun memoryPreview(source: String, bulletColor: Color = Color.Unspecified) = buildAnnotatedString {
    var code = false
    var first = true
    var inBullet = false
    for (line in source.lineSequence()) {
        if (line.startsWith("```") && (!code || line.trimEnd() == "```")) {
            code = !code
            continue
        }
        if (!first) {
            append('\n')
            if (inBullet) pop()
        }
        inBullet = false
        first = false
        if (code) {
            withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(line) }
        } else {
            val match = heading.matchEntire(line)
            val bullet = line.startsWith("- ") || line.startsWith("* ")
            val body = match?.groupValues?.get(2) ?: if (bullet) line.drop(2) else line
            if (bullet) {
                inBullet = true
                pushStyle(ParagraphStyle(textIndent = TextIndent(restLine = 16.sp), lineHeight = 22.sp))
                withStyle(SpanStyle(color = bulletColor)) { append("•  ") }
            }
            if (match != null) {
                val size = when (match.groupValues[1].length) { 1 -> 22; 2 -> 19; else -> 16 }
                pushStyle(SpanStyle(fontSize = size.sp, fontWeight = FontWeight.Bold))
            }
            var start = 0
            for (token in emphasis.findAll(body)) {
                append(body.substring(start, token.range.first))
                when {
                    token.groups[1] != null -> append(token.groupValues[1])
                    token.groups[2] != null -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(token.groupValues[2]) }
                    token.groups[3] != null -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(token.groupValues[3]) }
                    else -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(token.groupValues[4]) }
                }
                start = token.range.last + 1
            }
            append(body.substring(start))
            if (match != null) pop()
        }
    }
    if (inBullet) pop()
}

// Space paragraphs and list items separately. A fenced block is one unit, including
// its blank lines and any lines that would otherwise be parsed as list markers.
internal fun memoryParagraphs(source: String, bulletColor: Color = Color.Unspecified) = buildList {
    val lines = mutableListOf<String>()
    fun flush() {
        if (lines.isEmpty()) return
        add(memoryPreview(lines.joinToString("\n"), bulletColor))
        lines.clear()
    }
    var fenced = false
    for (line in source.lineSequence()) {
        if (!fenced && line.isBlank()) {
            flush()
            continue
        }
        if (!fenced && (line.startsWith("- ") || line.startsWith("* "))) flush()
        lines.add(line)
        if (line.startsWith("```") && (!fenced || line.trimEnd() == "```")) fenced = !fenced
    }
    flush()
}
