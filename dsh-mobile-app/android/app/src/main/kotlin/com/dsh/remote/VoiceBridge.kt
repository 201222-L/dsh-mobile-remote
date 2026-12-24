package com.dsh.remote

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import kotlin.math.sqrt

/**
 * 语音输入原生桥。
 *
 * 命令：`MethodChannel("dsh/voice")`；事件：`EventChannel("dsh/voice_events")`（单订阅）。
 *
 * 硬约束：
 * - 录音只回**裸 PCM16LE 单声道 16 kHz**；WAV 头只在 Dart 侧 `CanonicalWav.build` 生成。
 * - 不写任何文件（不落临时 WAV、不进 App 目录、不进 MediaStore）。
 * - 无前台服务：只在前台录音；切后台/来电停采集，已采字节留给 Dart 决定（识别或丢弃）。
 * - 错误只回稳定码（`voice-permission` / `voice-recorder-busy` / `voice-unavailable` 等），
 *   不透传系统原文、路径或用户内容。
 *
 * 线程模型（并发收尾，TOCTOU 闭合）：
 * - **全局会话状态（audioRecord / recording / recordingSessionId / recordBuffer /
 *   recordBufferSessionId / recordFuture / recognizer*）的唯一写线程是 main。**
 *   startRecording / stopCapture / stopRecording / onAppBackground / 读线程收尾
 *   全部在主线程串行执行，因此「比较 owner → 清理」之间不会插入其它会话操作，无需锁。
 * - 读线程只用 volatile 快照（recording / recordingSessionId）决定是否继续，只写
 *   自己捕获的 ByteArrayOutputStream、只 emit 带自己 sessionId 的事件；退出时
 *   `finishCapture` 把全局清理 post 到 main 串行执行，绝不直接改全局引用。
 */
class VoiceBridge(
    private val activity: FlutterActivity,
    messenger: BinaryMessenger,
) : MethodChannel.MethodCallHandler, EventChannel.StreamHandler {

    companion object {
        const val METHOD_CHANNEL = "dsh/voice"
        const val EVENT_CHANNEL = "dsh/voice_events"
        private const val PERMISSION_REQUEST = 2002
        private const val SAMPLE_RATE = 16000
        private const val CHANNELS = 1
        private const val BYTES_PER_SAMPLE = 2
        private const val PERMISSION_PREFS = "dsh_voice"
        private const val PERMISSION_ASKED = "record_audio_asked"
        private const val MAX_SECONDS_LIMIT = 300
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val methodChannel = MethodChannel(messenger, METHOD_CHANNEL)
    private val eventChannel = EventChannel(messenger, EVENT_CHANNEL)

    private var eventSink: EventChannel.EventSink? = null
    private var pendingPermission: MethodChannel.Result? = null

    // ── 录音（AudioRecord，裸 PCM16LE） ──────────────────────────────
    private val recordExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var audioRecord: AudioRecord? = null
    private var recordFuture: Future<*>? = null
    @Volatile private var recording = false
    private var recordBuffer: ByteArrayOutputStream? = null

    /** 本轮录音的会话 id（Dart 侧 `instance:generation`）；null = 旧版客户端。 */
    @Volatile private var recordingSessionId: String? = null

    /**
     * 内存缓冲区的会话归属：录音结束（触顶/中断/后台）后仍保留，直到字节被取走或丢弃。
     *
     * 没有它，`stopRecording` 在「原生已停采、Dart 还没拿到事件」的窗口里无法判断
     * 缓冲到底属于谁，会把别人的音频交出去（跨实例串音 P1）。
     */
    @Volatile private var recordBufferSessionId: String? = null

    // ── 系统识别（SpeechRecognizer） ───────────────────────────────
    private var recognizer: SpeechRecognizer? = null
    private var recognizerSession = 0

    /** 本轮系统识别的会话 id；null = 旧版客户端。录音与系统识别互斥，至多一个活跃。 */
    @Volatile private var recognizerSessionId: String? = null

    // ── 音频焦点 ──────────────────────────────────────────────────
    private var focusRequest: AudioFocusRequest? = null
    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if (recording) {
                // 来电/其它 App 抢焦点：先捕获归属，停止采集但保留已采字节，交 Dart 决定。
                val sessionId = recordingSessionId
                emit(mapOf("type" to "interrupted", "cause" to "audio-focus"), sessionId)
                stopCapture(keepBuffer = true, sessionId = sessionId)
            }
            abandonAudioFocus()
        }
    }

    init {
        methodChannel.setMethodCallHandler(this)
        eventChannel.setStreamHandler(this)
    }

    // ── EventChannel ──────────────────────────────────────────────

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    /**
     * 只在主线程投递事件；sink 已解绑时静默丢弃。
     *
     * 会话 id 在 **post 之前**捕获（= 事件发生那一刻的归属），因此迟到的旧会话事件
     * 带着旧 id，Dart 侧可以丢弃它、不会误伤新一轮/另一个 VoiceFlow 实例。
     * 旧版客户端不传 id → 事件不带 `sessionId`，Dart 侧按原语义接受（向后兼容）。
     */
    private fun emit(
        event: Map<String, Any?>,
        occurredSessionId: String? = currentSessionId(),
    ) {
        val payload = if (occurredSessionId == null) {
            event
        } else {
            event + ("sessionId" to occurredSessionId)
        }
        mainHandler.post { eventSink?.success(payload) }
    }

    /** 事件发生那一刻的会话归属：录音/系统识别互斥，至多一个活跃。 */
    private fun currentSessionId(): String? = recognizerSessionId ?: recordingSessionId

    /**
     * [sessionId] 是否属于本桥当前的录音会话或仍在内存里的缓冲。
     *
     * null（旧版客户端不带 id）按原语义接受；带了就必须精确匹配，
     * 否则视为旧轮次/另一个 VoiceFlow 实例，调用方必须 no-op。
     */
    private fun ownsRecordingSession(sessionId: String?): Boolean =
        VoiceSessionOwnership.matches(sessionId, recordingSessionId, recordBufferSessionId)

    // ── MethodChannel ─────────────────────────────────────────────

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "capability" -> result.success(capabilityMap())
            "requestPermission" -> requestPermission(result)
            "openAppSettings" -> result.success(openAppSettings())
            "startRecording" -> startRecording(call, result)
            "stopRecording" -> stopRecording(call, result)
            "abortRecording" -> {
                val sessionId = call.argument<String>("sessionId")
                if (!ownsRecordingSession(sessionId)) {
                    // 不属于本会话（旧轮/另一个 VoiceFlow 实例）：no-op，且不动别人的会话。
                    result.success(true)
                } else {
                    stopCapture(keepBuffer = false, sessionId = sessionId)
                    result.success(true)
                }
            }
            "startSystemRecognition" -> startSystemRecognition(call, result)
            "stopSystemRecognition" -> stopSystemRecognition(call, result)
            "cancelSystemRecognition" -> {
                val sessionId = call.argument<String>("sessionId")
                if (sessionId != null && sessionId != recognizerSessionId) {
                    result.success(true)
                } else {
                    destroyRecognizer()
                    result.success(true)
                }
            }
            else -> result.notImplemented()
        }
    }

    private fun capabilityMap(): Map<String, Any?> {
        val recognitionAvailable = try {
            SpeechRecognizer.isRecognitionAvailable(activity)
        } catch (e: Exception) {
            false
        }
        val onDevice = if (Build.VERSION.SDK_INT >= 31) {
            try {
                SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)
            } catch (e: Exception) {
                false
            }
        } else {
            false
        }
        return mapOf(
            "platformAvailable" to true,
            "recognizerServiceAvailable" to recognitionAvailable,
            "onDeviceAvailable" to onDevice,
            "microphoneGranted" to hasPermission(),
            "sdkInt" to Build.VERSION.SDK_INT,
        )
    }

    private fun hasPermission(): Boolean = ContextCompat.checkSelfPermission(
        activity,
        Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED

    /**
     * 麦克风权限三态：
     * - 用户第一次点麦克风时申请；
     * - 拒绝后仍可再申请（denied）；
     * - 已有拒绝记录且系统不再弹窗（shouldShowRequestPermissionRationale=false）→ permanentlyDenied，
     *   此时只能去系统设置。
     */
    private fun requestPermission(result: MethodChannel.Result) {
        if (hasPermission()) {
            result.success("granted")
            return
        }
        if (pendingPermission != null) {
            result.error("voice-permission-busy", "permission request in flight", null)
            return
        }
        val prefs = activity.getSharedPreferences(PERMISSION_PREFS, Context.MODE_PRIVATE)
        val askedBefore = prefs.getBoolean(PERMISSION_ASKED, false)
        val canAsk = activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
        if (askedBefore && !canAsk) {
            // 系统不再弹窗：直接给「去设置」结论，不发一次必然被吞的请求。
            result.success("permanentlyDenied")
            return
        }
        prefs.edit().putBoolean(PERMISSION_ASKED, true).apply()
        pendingPermission = result
        activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), PERMISSION_REQUEST)
    }

    /** MainActivity 转发系统权限回调；返回 true 表示本桥已消费。 */
    fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ): Boolean {
        if (requestCode != PERMISSION_REQUEST) return false
        val result = pendingPermission ?: return true
        pendingPermission = null
        val granted = grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        val status = when {
            granted -> "granted"
            activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> "denied"
            else -> "permanentlyDenied"
        }
        result.success(status)
        return true
    }

    private fun openAppSettings(): Boolean = try {
        activity.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.parse("package:${activity.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (e: Exception) {
        false
    }

    // ── 录音 ─────────────────────────────────────────────────────

    private fun startRecording(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (recording) {
            result.error("voice-recorder-busy", "recorder already running", null)
            return
        }
        if (recognizer != null) {
            // 同一时刻只允许一路麦克风（Android 并发采集不可依赖）。
            result.error("voice-recorder-busy", "system recognition active", null)
            return
        }
        if (!hasPermission()) {
            result.error("voice-permission", "record audio permission missing", null)
            return
        }
        val maxSeconds = ((call.argument<Int>("maxSeconds") ?: 120)
            .coerceIn(1, MAX_SECONDS_LIMIT))
        val minBuffer = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            android.media.AudioFormat.CHANNEL_IN_MONO,
            android.media.AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuffer <= 0) {
            result.error("voice-recorder-failed", "audio record unavailable", null)
            return
        }
        val record = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                android.media.AudioFormat.CHANNEL_IN_MONO,
                android.media.AudioFormat.ENCODING_PCM_16BIT,
                minBuffer * 2,
            )
        } catch (e: Exception) {
            result.error("voice-recorder-failed", "audio record init failed", null)
            return
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            try {
                record.release()
            } catch (e: Exception) {
            }
            result.error("voice-recorder-failed", "audio record not initialized", null)
            return
        }
        requestAudioFocus()
        try {
            record.startRecording()
        } catch (e: Exception) {
            abandonAudioFocus()
            try {
                record.release()
            } catch (e2: Exception) {
            }
            result.error("voice-recorder-failed", "audio record start failed", null)
            return
        }
        val buffer = ByteArrayOutputStream()
        val maxBytes = SAMPLE_RATE * BYTES_PER_SAMPLE * maxSeconds
        audioRecord = record
        recordBuffer = buffer
        recordBufferSessionId = sessionId
        recording = true
        recordingSessionId = sessionId
        val bufferSize = minBuffer * 2
        // 线程启动处捕获 owner 三元组 + 上限，读循环内不再读全局会话状态。
        recordFuture = recordExecutor.submit {
            readLoop(
                sessionId = sessionId,
                record = record,
                buffer = buffer,
                maxBytes = maxBytes,
                bufferSize = bufferSize,
            )
        }
        result.success(mapOf("started" to true))
    }

    /**
     * 单线程循环 read()：累积到内存，触顶即 autoStopped，不写任何文件。
     *
     * **线程归属**：只使用启动时捕获的 [sessionId] / [record] /
     * [buffer] / [maxBytes]——不读全局 `recording` 以外的会话状态、不写别人的缓冲。
     * 事件一律显式带自己的 sessionId（旧线程的迟到事件永远带旧 id）；
     * 退出时 `finishCapture` 只有在自己的 record 仍是全局当前时才清全局引用，
     * 因此旧线程迟到/超时也不可能停掉新会话或动新会话的字节。
     */
    private fun readLoop(
        sessionId: String?,
        record: AudioRecord,
        buffer: ByteArrayOutputStream,
        maxBytes: Int,
        bufferSize: Int,
    ) {
        val chunk = ByteArray(bufferSize)
        var lastLevelAt = 0L
        try {
            while (recording && isOwnSession(sessionId)) {
                val read = record.read(chunk, 0, chunk.size)
                if (read < 0) {
                    emit(mapOf("type" to "error", "code" to "audio"), sessionId)
                    return
                }
                if (read == 0) continue
                val remaining = maxBytes - buffer.size()
                if (remaining > 0) {
                    buffer.write(chunk, 0, if (read <= remaining) read else remaining)
                }
                val now = SystemClock.uptimeMillis()
                if (now - lastLevelAt >= 120) {
                    lastLevelAt = now
                    emit(mapOf("type" to "level", "rms" to rmsOf(chunk, read)), sessionId)
                }
                if (buffer.size() >= maxBytes) {
                    // 触顶：自动结束，已录内容交给 Dart 识别。
                    emit(
                        mapOf(
                            "type" to "autoStopped",
                            "reason" to "maxDuration",
                        ),
                        sessionId,
                    )
                    return
                }
            }
        } catch (e: Exception) {
            emit(mapOf("type" to "error", "code" to "audio"), sessionId)
        } finally {
            finishCapture(sessionId, record)
        }
    }

    /**
     * 读循环退出：只做局部收尾，全局清理 **post 到 main** 执行。
     *
     * 为什么不能就地清理（TOCTOU）：读线程比较 `audioRecord === record` 之后若被挂起，
     * 主线程可能已经 stopCapture → B startRecording 换上新的 record/id；读线程再写
     * 全局就会把 B 的所有权清掉。收敛到 main 后，「比较 + 清理」与 start/stop 在同一
     * 线程串行，窗口消失。
     */
    private fun finishCapture(sessionId: String?, record: AudioRecord) {
        mainHandler.post { finishCaptureOnMain(sessionId, record) }
    }

    /** main 线程上的收尾（唯一写全局的地方之一）：owner 仍是自己才清全局。 */
    private fun finishCaptureOnMain(sessionId: String?, record: AudioRecord) {
        val clear = VoiceSessionOwnership.shouldClearGlobal(
            sessionId = sessionId,
            recordingSessionId = recordingSessionId,
            currentRecord = audioRecord,
            ownRecord = record,
        )
        if (clear) {
            recording = false
            audioRecord = null
            recordingSessionId = null
            recordFuture = null
            abandonAudioFocus()
        }
        releaseRecord(record)
    }

    private fun isOwnSession(sessionId: String?): Boolean =
        sessionId == null || sessionId == recordingSessionId

    private fun releaseRecord(record: AudioRecord) {
        try {
            record.stop()
        } catch (e: Exception) {
        }
        try {
            record.release()
        } catch (e: Exception) {
        }
    }

    private fun rmsOf(buffer: ByteArray, length: Int): Double {
        var sum = 0.0
        var count = 0
        var i = 0
        while (i + 1 < length) {
            val sample = (buffer[i].toInt() and 0xff) or (buffer[i + 1].toInt() shl 8)
            val signed = if (sample > 32767) sample - 65536 else sample
            sum += signed.toDouble() * signed
            count++
            i += 2
        }
        if (count == 0) return 0.0
        return (sqrt(sum / count) / 32768.0).coerceIn(0.0, 1.0)
    }

    private fun stopRecording(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (!ownsRecordingSession(sessionId)) {
            // 不属于本会话：**不**停别人的采集、**不**读取/交出别人的缓冲。
            result.success(mapOf("stale" to true))
            return
        }
        val ownerSessionId = recordingSessionId ?: recordBufferSessionId
        // 录音可能已被「切后台/来电」路径停止（字节仍在内存）：这时也要把已采字节交回，
        // 否则用户回前台就失去「识别已录内容」的机会。
        if (audioRecord != null) {
            stopCapture(keepBuffer = true, sessionId = sessionId)
        }
        val bytes = recordBuffer?.toByteArray()
        if (bytes == null) {
            result.error("voice-recorder-not-recording", "no buffered recording", null)
            return
        }
        recordBuffer = null
        recordBufferSessionId = null
        result.success(
            mapOf(
                "pcm16le" to bytes,
                "sampleRate" to SAMPLE_RATE,
                "channels" to CHANNELS,
                "frames" to bytes.size / BYTES_PER_SAMPLE,
                "durationMs" to bytes.size * 1000 / (SAMPLE_RATE * BYTES_PER_SAMPLE),
                // 字节的会话归属：Dart 侧据此丢弃迟到/别人的缓冲（防御第二层）。
                "sessionId" to ownerSessionId,
            ),
        )
    }

    /**
     * 命令路径停采：只作用于 [sessionId] 所属的会话（null = 旧客户端，按原语义）。
     *
     * 归属不匹配（旧轮次/另一个 VoiceFlow 实例）直接 no-op——绝不用全局引用去停
     * 别人的采集、也绝不丢弃别人的缓冲。清理前先把 record/归属捕获下来。
     */
    private fun stopCapture(keepBuffer: Boolean, sessionId: String? = null) {
        if (!ownsRecordingSession(sessionId)) return
        val record = audioRecord
        val bufferOwner = recordBufferSessionId
        val owner = sessionId ?: recordingSessionId ?: bufferOwner
        if (record != null) {
            // 本方法只在 main 线程调用（method channel / 生命周期 / 焦点回调），
            // 「判断 owner → 清全局」之间不会有其它会话操作插入；join 期间 main 被
            // 占住，读线程的收尾 post 只会排在后面并重新校验 owner。
            recording = false
            audioRecord = null
            recordingSessionId = null
            val future = recordFuture
            recordFuture = null
            try {
                future?.get(800, TimeUnit.MILLISECONDS)
            } catch (e: Exception) {
                // 超时不代表线程已死：release() 会打断 read()，且读线程只能操作自己
                // 捕获的 record/buffer；它 post 的收尾会在 main 上重新校验 owner。
            }
            releaseRecord(record)
            abandonAudioFocus()
        }
        if (!keepBuffer) {
            val canDiscard = owner == null || bufferOwner == null || bufferOwner == owner
            if (canDiscard) {
                recordBuffer = null
                recordBufferSessionId = null
            }
        }
    }

    // ── 系统识别 ─────────────────────────────────────────────────

    private fun startSystemRecognition(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (recording) {
            result.error("voice-recorder-busy", "recorder active", null)
            return
        }
        if (recognizer != null) {
            result.error("voice-recorder-busy", "system recognition active", null)
            return
        }
        if (!hasPermission()) {
            result.error("voice-permission", "record audio permission missing", null)
            return
        }
        val available = try {
            SpeechRecognizer.isRecognitionAvailable(activity)
        } catch (e: Exception) {
            false
        }
        if (!available) {
            result.error("voice-unavailable", "no recognition service", null)
            return
        }
        val languageTag = call.argument<String>("languageTag")
        val maxSeconds = ((call.argument<Int>("maxSeconds") ?: 120).coerceIn(1, MAX_SECONDS_LIMIT))
        val session = ++recognizerSession
        val sr = try {
            SpeechRecognizer.createSpeechRecognizer(activity)
        } catch (e: Exception) {
            result.error("voice-unavailable", "recognizer init failed", null)
            return
        }
        recognizer = sr
        recognizerSessionId = sessionId
        // 回调与会话绑定：使用启动时捕获的 id，而不是回调时的全局字段
        //（后者可能已被新会话替换，会把旧结果误当成新一轮的）。
        val listenerSessionId = sessionId
        // 官方要求：先 setRecognitionListener，再 startListening。
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {
                // onBufferReceived 不保证发生且采样率未知——不依赖、不保留。
            }

            override fun onEndOfSpeech() {}
            override fun onError(error: Int) {
                onRecognizerError(session, error, listenerSessionId)
            }

            override fun onResults(results: Bundle?) {
                onRecognizerResults(session, results, listenerSessionId)
            }

            override fun onPartialResults(partialResults: Bundle?) {
                if (session != recognizerSession) return
                val text = firstResult(partialResults) ?: return
                emit(mapOf("type" to "partial", "text" to text), listenerSessionId)
            }

            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
            )
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // 允许联网（UI 必须提示「语音由系统识别服务处理，可能联网」）。
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, false)
            if (!languageTag.isNullOrBlank()) {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
            }
            // 服务侧静音/超时上限交给系统；Dart 侧另有计时器双保险。
            putExtra(
                RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
                maxSeconds * 1000L,
            )
        }
        try {
            sr.startListening(intent)
        } catch (e: Exception) {
            destroyRecognizer()
            result.error("voice-unavailable", "startListening failed", null)
            return
        }
        result.success(mapOf("started" to true))
    }

    private fun stopSystemRecognition(call: MethodCall, result: MethodChannel.Result) {
        val sessionId = call.argument<String>("sessionId")
        if (sessionId != null && sessionId != recognizerSessionId) {
            // 不属于本会话：不停别人的识别器、不返回别人的 final。
            result.success(mapOf("stale" to true))
            return
        }
        val sr = recognizer
        if (sr == null) {
            result.success(true)
            return
        }
        try {
            sr.stopListening()
        } catch (e: Exception) {
            // 已销毁/未就绪：交给 Dart 侧超时兜底。
        }
        result.success(true)
    }

    private fun onRecognizerResults(session: Int, results: Bundle?, sessionId: String?) {
        if (session != recognizerSession) return
        val text = firstResult(results) ?: ""
        emit(mapOf("type" to "final", "text" to text), sessionId)
        destroyRecognizer()
    }

    private fun onRecognizerError(session: Int, error: Int, sessionId: String?) {
        if (session != recognizerSession) return
        emit(mapOf("type" to "error", "code" to systemErrorCode(error)), sessionId)
        destroyRecognizer()
    }

    private fun firstResult(bundle: Bundle?): String? {
        val list = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        return list?.firstOrNull()?.takeIf { it.isNotBlank() }
    }

    /** 系统错误码 → 稳定短码（不透传系统原文）。 */
    private fun systemErrorCode(error: Int): String = when (error) {
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission"
        SpeechRecognizer.ERROR_NO_MATCH,
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
        -> "no-match"
        SpeechRecognizer.ERROR_NETWORK,
        SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
        SpeechRecognizer.ERROR_SERVER,
        SpeechRecognizer.ERROR_SERVER_DISCONNECTED,
        -> "network"
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
        SpeechRecognizer.ERROR_TOO_MANY_REQUESTS,
        -> "busy"
        SpeechRecognizer.ERROR_AUDIO,
        SpeechRecognizer.ERROR_CLIENT,
        -> "audio"
        else -> "system"
    }

    /** destroy 有且仅有一次；每个终态路径都会走到这里。 */
    private fun destroyRecognizer() {
        val sr = recognizer ?: return
        recognizer = null
        recognizerSessionId = null
        recognizerSession++
        try {
            sr.cancel()
        } catch (e: Exception) {
        }
        try {
            sr.destroy()
        } catch (e: Exception) {
        }
    }

    // ── 音频焦点 ─────────────────────────────────────────────────

    private fun requestAudioFocus() {
        val am = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        if (Build.VERSION.SDK_INT >= 26) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setOnAudioFocusChangeListener(audioFocusListener)
                .build()
            focusRequest = request
            try {
                am.requestAudioFocus(request)
            } catch (e: Exception) {
            }
        } else {
            try {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(
                    audioFocusListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE,
                )
            } catch (e: Exception) {
            }
        }
    }

    private fun abandonAudioFocus() {
        val am = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val request = focusRequest
        focusRequest = null
        if (Build.VERSION.SDK_INT >= 26) {
            if (request != null) {
                try {
                    am.abandonAudioFocusRequest(request)
                } catch (e: Exception) {
                }
            }
        } else {
            try {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(audioFocusListener)
            } catch (e: Exception) {
            }
        }
    }

    // ── 生命周期 ─────────────────────────────────────────────────

    /**
     * App 切后台：立刻停采集（不写盘、不上传）。已采字节保留，等 Dart 回前台决定
     * 「识别已录内容」或「丢弃」；系统识别直接取消（系统服务不应在后台上传）。
     */
    fun onAppBackground() {
        if (recording) {
            // 先捕获归属再停：stopCapture 会清 recordingSessionId，事件仍须带旧 id。
            val sessionId = recordingSessionId
            stopCapture(keepBuffer = true, sessionId = sessionId)
            emit(mapOf("type" to "interrupted", "cause" to "background"), sessionId)
        }
        if (recognizer != null) {
            val sessionId = recognizerSessionId
            emit(mapOf("type" to "error", "code" to "audio"), sessionId)
            destroyRecognizer()
        }
    }

    /** 引擎销毁：释放一切原生资源。 */
    fun dispose() {
        stopCapture(keepBuffer = false)
        destroyRecognizer()
        recordExecutor.shutdownNow()
        eventSink = null
        pendingPermission = null
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
    }
}
