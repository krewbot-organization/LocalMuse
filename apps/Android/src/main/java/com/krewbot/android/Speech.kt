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
// Spoken text enters the composer for review. Approval decisions always require a tap.
class Speech(private val context: Context, private val error: (String) -> Unit) {
    private var recognizer: SpeechRecognizer? = null
    private var speaker: TextToSpeech? = null
    private var generation = 0
    var listening by mutableStateOf(false)
        private set

    fun close() {
        generation++
        recognizer?.destroy()
        recognizer = null
        speaker?.shutdown()
        speaker = null
        listening = false
    }

    fun read(text: String) {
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
            text.chunked(3000).forEachIndexed { index, chunk ->
                engine.speak(chunk, TextToSpeech.QUEUE_ADD, null, "reply-$index")
            }
        }
    }

    fun listen(onText: (String) -> Unit) {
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
                results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.let(onText)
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
