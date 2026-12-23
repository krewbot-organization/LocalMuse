package com.krewbot.android

import android.content.Context
import java.nio.ByteBuffer
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/**
 * Google's WebRTC, for its encrypted data channels only. It has no video decoder here, so it turns down the browser's
 * video and the server sends pictures instead. It never opens the microphone.
 */
internal class WebRtc private constructor(context: Context) : PeerFactory {
    private val factory: PeerConnectionFactory

    init {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
    }

    override fun create(iceServers: List<IceServer>, events: Peer.Events): Peer = WebRtcPeer(factory, iceServers, events)

    companion object {
        private var shared: WebRtc? = null

        /** Loads the library on first use. */
        @Synchronized fun shared(context: Context) = shared ?: WebRtc(context.applicationContext).also { shared = it }
    }
}

// WebRTC calls back on its own thread, which must not wait for ours. The session only posts what it hears.
private class WebRtcPeer(factory: PeerConnectionFactory, iceServers: List<IceServer>, private val events: Peer.Events) : Peer {
    private val connection: PeerConnection

    init {
        val servers = iceServers.map {
            PeerConnection.IceServer.builder(it.urls).setUsername(it.username).setPassword(it.credential).createIceServer()
        }
        val config = PeerConnection.RTCConfiguration(servers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        }
        connection = checkNotNull(factory.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate) = events.candidate(candidate.sdp, candidate.sdpMid ?: "0")
            override fun onDataChannel(channel: DataChannel) = events.channel(WebRtcChannel(channel))
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                when (state) {
                    PeerConnection.PeerConnectionState.CONNECTED -> events.reachable(true)
                    PeerConnection.PeerConnectionState.DISCONNECTED -> events.reachable(false)
                    PeerConnection.PeerConnectionState.FAILED -> events.failed("connection")
                    else -> {}
                }
            }
            override fun onSignalingChange(state: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
            override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onRenegotiationNeeded() {}
        }))
    }

    private abstract inner class Step(private val name: String) : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String?) = events.failed(name)
        override fun onSetFailure(error: String?) = events.failed(name)
    }

    override fun offer(sdp: String) = connection.setRemoteDescription(object : Step("offer") {
        override fun onSetSuccess() = connection.createAnswer(object : Step("answer") {
            override fun onCreateSuccess(description: SessionDescription) {
                // Before the local description is set, because candidates start then and must follow the answer.
                events.answer(description.description)
                connection.setLocalDescription(object : Step("answer") {}, description)
            }
        }, MediaConstraints())
    }, SessionDescription(SessionDescription.Type.OFFER, sdp))

    override fun candidate(candidate: String, mid: String) { connection.addIceCandidate(IceCandidate(mid, 0, candidate)) }

    override fun open(label: String): Channel = WebRtcChannel(checkNotNull(connection.createDataChannel(label, DataChannel.Init())))

    override fun close() = connection.dispose()
}

private class WebRtcChannel(private val channel: DataChannel) : Channel {
    // A channel is freed on close, so no other thread may be using it then.
    private val lock = Any()
    private var closed = false

    override var listener: Channel.Listener? = null
        set(value) {
            field = value
            if (value == null) return
            channel.registerObserver(object : DataChannel.Observer {
                private var open = false
                override fun onBufferedAmountChange(previous: Long) {}
                override fun onStateChange() = when (channel.state()) {
                    DataChannel.State.OPEN -> if (!open) { open = true; value.opened() } else Unit
                    DataChannel.State.CLOSED -> value.closed()
                    else -> {}
                }
                override fun onMessage(buffer: DataChannel.Buffer) = value.message(ByteArray(buffer.data.remaining()).also(buffer.data::get))
            }.also { if (channel.state() == DataChannel.State.OPEN) it.onStateChange() })
        }

    private fun send(bytes: ByteArray, binary: Boolean) = synchronized(lock) {
        !closed && channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), binary))
    }

    override fun send(text: String) = send(text.toByteArray(), false)
    override fun send(bytes: ByteArray) = send(bytes, true)
    override val waiting get() = synchronized(lock) { if (closed) 0 else channel.bufferedAmount() }

    override fun close() = synchronized(lock) {
        if (closed) return
        closed = true
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
    }
}
