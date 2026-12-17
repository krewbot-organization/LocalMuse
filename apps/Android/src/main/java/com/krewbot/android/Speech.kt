package com.krewbot.android

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.speech.*
import android.speech.tts.TextToSpeech
import androidx.compose.runtime.*
import java.util.Locale

// The microphone is active only after a tap, and only with the on-device recognizer.
interface AudioSession {
    val listening: Boolean
    fun close()
    fun listen(onText: (String) -> Unit)
    fun read(text: String, finished: () -> Unit)
}

class Speech(private val context: Context, private val error: (String) -> Unit) : AudioSession {
    private var recognizer: SpeechRecognizer? = null
    private var speaker: TextToSpeech? = null
    private var generation = 0
    override var listening by mutableStateOf(false)
        private set

    override fun close() {
        generation++
        recognizer?.destroy()
        recognizer = null
        speaker?.shutdown()
        speaker = null
        listening = false
    }

    override fun read(text: String, finished: () -> Unit) {
        close()
        val attempt = generation
        speaker = TextToSpeech(context) { status ->
            if (generation != attempt) return@TextToSpeech
            val engine = speaker
            val voice = engine?.voices?.firstOrNull {
                it.locale.language == Locale.getDefault().language && !it.isNetworkConnectionRequired
            }
            if (status != TextToSpeech.SUCCESS || voice == null || engine.setVoice(voice) != TextToSpeech.SUCCESS) {
                error("Install a local Android voice to read replies.")
                return@TextToSpeech
            }
            val chunks = text.chunked(3000)
            val main = android.os.Handler(android.os.Looper.getMainLooper())
            engine.setOnUtteranceProgressListener(object : android.speech.tts.UtteranceProgressListener() {
                override fun onStart(id: String?) {}
                override fun onError(id: String?) {
                    main.post { if (generation == attempt) error("Could not speak reply.") }
                }
                override fun onDone(id: String?) {
                    if (id == "reply-${chunks.lastIndex}") main.post { if (generation == attempt) finished() }
                }
            })
            chunks.forEachIndexed { index, chunk ->
                if (engine.speak(chunk, TextToSpeech.QUEUE_ADD, null, "reply-$index") == TextToSpeech.ERROR) {
                    error("Could not speak reply.")
                    return@TextToSpeech
                }
            }
        }
    }

    override fun listen(onText: (String) -> Unit) {
        close()
        if (Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            error("On-device speech recognition isn't available on this phone.")
            return
        }
        val attempt = generation
        val engine = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        recognizer = engine
        engine.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onError(code: Int) {
                if (generation != attempt) return
                close()
                error("No speech captured. Check microphone access and installed languages.")
            }
            override fun onResults(results: Bundle?) {
                if (generation != attempt) return
                close()
                results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.takeIf { it.isNotBlank() }?.let(onText) ?: error("No speech captured.")
            }
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        listening = true
        engine.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true))
    }
}
