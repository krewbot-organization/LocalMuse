package com.krewbot.android

import android.content.Context
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Generate the phrase locally, without recording a person or sending speech to a service. */
internal fun voiceSample(context: Context): ByteArray {
    val ready = CountDownLatch(1)
    val done = CountDownLatch(1)
    val engine = TextToSpeech(context) { if (it == TextToSpeech.SUCCESS) ready.countDown() }
    val file = java.io.File.createTempFile("phrase", ".wav", context.cacheDir)
    try {
        check(ready.await(10,TimeUnit.SECONDS))
        fun available() = engine.voices.filter { it.locale == Locale.US && !it.isNetworkConnectionRequired &&
            TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features }
        // The offline voice pack can finish installing just after the TTS callback.
        val until=android.os.SystemClock.elapsedRealtime()+10000
        var installed=available()
        while(installed.isEmpty() && android.os.SystemClock.elapsedRealtime()<until) {
            android.os.SystemClock.sleep(250)
            installed=available()
        }
        check(installed.isNotEmpty()) { "No offline US English voice installed" }
        check(engine.setVoice(installed.firstOrNull { it == engine.defaultVoice } ?: installed.first()) == TextToSpeech.SUCCESS)
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) {}
            override fun onError(id: String) {}
            override fun onDone(id: String) { done.countDown() }
        })
        check(engine.synthesizeToFile("Testing voice", Bundle(), file, "phrase") == TextToSpeech.SUCCESS)
        check(done.await(10,TimeUnit.SECONDS))
        val wave = ByteBuffer.wrap(file.readBytes()).order(ByteOrder.LITTLE_ENDIAN)
        check(wave.getShort(22).toInt() == 1 && wave.getShort(34).toInt() == 16)
        val rate = wave.getInt(24)
        val count = (wave.limit()-44)/2
        check(rate in 8000..48000 && count > rate/2)
        val samples = count * 16000 / rate
        val pcm = ByteBuffer.allocate(24000 + samples*2 + 80000).order(ByteOrder.LITTLE_ENDIAN)
        repeat(samples) { index ->
            val pos = index * (rate / 16000.0)
            val left = pos.toInt()
            val a = wave.getShort(44+left*2)
            val b = wave.getShort(44+(left+1).coerceAtMost(count-1)*2)
            pcm.putShort(24000+index*2, (a+(b-a)*(pos-left)).toInt().toShort())
        }
        return pcm.array()
    } finally {
        engine.shutdown()
        file.delete()
    }
}

internal fun speechPipe(pcm: ByteArray): ParcelFileDescriptor {
    val pipe = ParcelFileDescriptor.createPipe()
    kotlin.concurrent.thread(isDaemon=true) {
        try {
            ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]).use { out ->
                for (offset in pcm.indices step 640) {
                    out.write(pcm,offset,minOf(640,pcm.size-offset))
                    Thread.sleep(20)
                }
            }
        } catch (_: java.io.IOException) { /* Recognizer closed after the final segment. */ }
    }
    return pipe[0]
}
