package com.krewbot.android

// Big messages on a private server's channel, as the server's relay/framing.ts and the iPhone's Relay/Framing.swift.
// A message over PIECE_BYTES goes as text pieces `~<id>:<index>:<count>\n<part>`, cut between characters and sent one
// after another. A whole message is JSON, so it never starts with "~".

internal const val PIECE_BYTES = 64 * 1024
internal const val MAX_JOINED_BYTES = 16 * 1024 * 1024

internal fun splitMessage(text: String, id: Int, pieceBytes: Int = PIECE_BYTES): List<String> {
    val bytes = text.toByteArray()
    if (bytes.size <= pieceBytes) return listOf(text)
    val parts = mutableListOf<String>()
    var start = 0
    while (start < bytes.size) {
        var end = minOf(start + pieceBytes, bytes.size)
        // Never cut inside a character: 10xxxxxx continues one.
        while (end < bytes.size && bytes[end].toInt() and 0xC0 == 0x80) end--
        parts.add(String(bytes, start, end - start, Charsets.UTF_8))
        start = end
    }
    return parts.mapIndexed { index, part -> "~$id:$index:${parts.size}\n$part" }
}

/** Puts pieces back together, in order. Anything out of order, or too big, throws. */
internal class Joiner(private val maxBytes: Int = MAX_JOINED_BYTES) {
    private var id = ""
    private var count = 0
    private val parts = mutableListOf<String>()
    private var bytes = 0

    /** The whole message, or null while pieces are due. */
    fun push(message: String): String? {
        if (!message.startsWith("~")) {
            require(count == 0) { "A message came between pieces" }
            return message
        }
        val end = message.indexOf('\n')
        val header = HEADER.matchEntire(message.substring(1, maxOf(end, 1)))
        require(header != null) { "Bad piece" }
        val (piece, index, total) = header.destructured
        if (count == 0) {
            require(total.toLong() in 2..maxBytes / 1024 + 1) { "Bad count" }
            id = piece
            count = total.toInt()
        }
        require(piece == id && index.toLong() == parts.size.toLong() && total.toLong() == count.toLong()) { "Out of order" }
        val part = message.substring(end + 1)
        bytes += part.toByteArray().size
        require(bytes <= maxBytes) { "Too big" }
        parts.add(part)
        if (parts.size < count) return null
        return parts.joinToString("").also {
            parts.clear()
            count = 0
            bytes = 0
        }
    }

    private companion object { val HEADER = Regex("([0-9]{1,15}):([0-9]{1,15}):([0-9]{1,15})") }
}
