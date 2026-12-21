package com.krewbot.android

import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.sp

private val heading = Regex("^(#{1,6}) +(.+)$")
private val emphasis = Regex("""\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*""")

// Preview the headings, lists and emphasis used by the server's memory templates.
// The editor and revision checks always receive the original text.
internal fun memoryPreview(source: String) = buildAnnotatedString {
    var code = false
    source.lineSequence().forEachIndexed { index, line ->
        if (index > 0) append('\n')
        if (line.startsWith("```")) {
            code = !code
            append(line)
        } else if (code) {
            withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(line) }
        } else {
            val match = heading.matchEntire(line)
            val bullet = line.startsWith("- ") || line.startsWith("* ")
            val body = match?.groupValues?.get(2) ?: if (bullet) line.drop(2) else line
            if (bullet) append("•  ")
            if (match != null) {
                val size = when (match.groupValues[1].length) { 1 -> 22; 2 -> 19; else -> 16 }
                pushStyle(SpanStyle(fontSize = size.sp, fontWeight = FontWeight.Bold))
            }
            var start = 0
            for (token in emphasis.findAll(body)) {
                append(body.substring(start, token.range.first))
                val label = token.groups[1]?.value ?: token.groups[3]?.value
                when {
                    label != null && (label.first().isWhitespace() || label.last().isWhitespace()) -> append(token.value)
                    token.groups[1] != null -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(token.groupValues[1]) }
                    token.groups[2] != null -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(token.groupValues[2]) }
                    else -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(token.groupValues[3]) }
                }
                start = token.range.last + 1
            }
            append(body.substring(start))
            if (match != null) pop()
        }
    }
}
