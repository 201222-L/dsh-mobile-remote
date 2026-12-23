package com.dsh.remote

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.ParcelFileDescriptor
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.Executor
import kotlin.math.roundToInt

// Parsing untrusted PDFs runs under an isolated UID without app permissions.
// Only two anonymous file descriptors cross Binder, never the document bytes.
class PdfPageService : Service() {
    private val messenger = Messenger(Handler(Looper.getMainLooper()) { msg ->
        val count = runCatching { render(msg.data, msg.arg1) }.getOrDefault(0)
        runCatching { msg.replyTo.send(Message.obtain().apply { arg1 = count }) }
        true
    })

    override fun onBind(intent: Intent): IBinder = messenger.binder

    @Suppress("DEPRECATION")
    private fun render(args: Bundle, index: Int): Int {
        val input = requireNotNull(args.getParcelable<ParcelFileDescriptor>("input"))
        val output = requireNotNull(args.getParcelable<ParcelFileDescriptor>("output"))
        input.use {
            ParcelFileDescriptor.AutoCloseOutputStream(output).use { stream ->
                PdfRenderer(input).use { pdf ->
                    require(index in 0 until pdf.pageCount)
                    pdf.openPage(index).use { page ->
                        require(page.width > 0 && page.height > 0)
                        val scale = 1600.0 / maxOf(page.width, page.height)
                        val bitmap = Bitmap.createBitmap(
                            maxOf(1, (page.width * scale).roundToInt()),
                            maxOf(1, (page.height * scale).roundToInt()),
                            Bitmap.Config.ARGB_8888,
                        )
                        try {
                            bitmap.eraseColor(Color.WHITE)
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream))
                        } finally {
                            bitmap.recycle()
                        }
                    }
                    return pdf.pageCount
                }
            }
        }
    }
}

internal class PdfPageRequest(
    private val context: Context,
    private val executor: Executor,
    private val result: MethodChannel.Result,
) : ServiceConnection {
    private val main = Handler(Looper.getMainLooper())
    private var finished = false
    private var bound = false
    private var source: ParcelFileDescriptor? = null
    private var sink: ParcelFileDescriptor? = null
    private var page = 0
    private val timeout = Runnable { finish(null) }

    // Unlink immediately so app crashes cannot leave copies in the cache.
    private fun descriptor(bytes: ByteArray?): ParcelFileDescriptor {
        val file = File.createTempFile("pdf-", ".tmp", context.cacheDir)
        try {
            if (bytes != null) file.writeBytes(bytes)
            val mode = if (bytes == null) ParcelFileDescriptor.MODE_READ_WRITE
                       else ParcelFileDescriptor.MODE_READ_ONLY
            return ParcelFileDescriptor.open(file, mode)
        } finally {
            file.delete()
        }
    }

    fun start(bytes: ByteArray?, index: Int?) {
        if (bytes == null || bytes.size !in 1..(8 * 1024 * 1024) || index == null || index < 0) {
            return finish(null)
        }
        page = index
        executor.execute {
            try {
                source = descriptor(bytes)
                sink = descriptor(null)
                main.post {
                    main.postDelayed(timeout, 12000)
                    bound = runCatching {
                        context.bindService(Intent(context, PdfPageService::class.java),
                            this, Context.BIND_AUTO_CREATE)
                    }.getOrDefault(false)
                    if (!bound) finish(null)
                }
            } catch (_: Exception) {
                main.post { finish(null) }
            }
        }
    }

    override fun onServiceConnected(name: ComponentName, service: IBinder) {
        if (finished) return
        try {
            val callback = Messenger(Handler(Looper.getMainLooper()) { reply ->
                finish(reply.arg1.takeIf { it > page })
                true
            })
            Messenger(service).send(Message.obtain().apply {
                arg1 = page
                replyTo = callback
                data = Bundle().apply {
                    putParcelable("input", source)
                    putParcelable("output", sink)
                }
            })
        } catch (_: Exception) {
            finish(null)
        }
    }

    override fun onServiceDisconnected(name: ComponentName) = finish(null)
    override fun onBindingDied(name: ComponentName) = finish(null)
    override fun onNullBinding(name: ComponentName) = finish(null)

    private fun finish(count: Int?) {
        if (finished) return
        finished = true
        main.removeCallbacks(timeout)
        if (bound) runCatching { context.unbindService(this) }
        runCatching { source?.close() }
        val fd = sink
        if (count == null || fd == null) {
            runCatching { fd?.close() }
            result.success(null)
            return
        }
        executor.execute {
            val payload = runCatching {
                ParcelFileDescriptor.AutoCloseInputStream(fd).use { stream ->
                    val size = fd.statSize
                    require(size in 1L..(12L * 1024 * 1024))
                    stream.channel.position(0)
                    val png = ByteArray(size.toInt())
                    java.io.DataInputStream(stream).readFully(png)
                    mapOf("count" to count, "png" to png)
                }
            }.getOrNull()
            main.post { result.success(payload) }
        }
    }
}
