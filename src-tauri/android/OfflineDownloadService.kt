package com.hghubx.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import java.lang.ref.WeakReference
import org.json.JSONObject

/**
 * Native Android foreground service that keeps the HGhubX process alive while the offline
 * download queue is active, so background Rust download tasks are not frozen by the OS.
 *
 * Shows an ongoing progress notification (data sync type) and is driven entirely from the
 * WebView via `__HG_ANDROID__.updateDownloadService / clearDownloadService` (see
 * patch-android-splash.mjs). Uses only framework APIs (zero extra Gradle/Maven dependencies)
 * and degrades silently on Android 12+ when a background foreground start is not allowed.
 *
 * Payload contract (JSON):
 *   {
 *     "active": boolean,        // false behaves like clear()
 *     "title": string,          // e.g. "正在下载"
 *     "text": string,           // e.g. "3 集 · 45%"
 *     "progress": number,       // 0..100 determinate, <0 indeterminate
 *     "indeterminate": boolean, // when true, progress bar is marquee style
 *     "channel": string,        // localized notification channel label
 *     "done": number,           // completed count (>=0)
 *     "total": number           // total count (>=0)
 *   }
 */
class OfflineDownloadService : Service() {

  private val mainHandler = Handler(Looper.getMainLooper())
  private var notificationManager: NotificationManager? = null
  private var isForeground = false
  private var destroyed = false
  private var lastDigest = ""

  override fun onCreate() {
    super.onCreate()
    notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    synchronized(lock) {
      activeService = WeakReference(this)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val foregroundStart = intent?.getBooleanExtra(EXTRA_FOREGROUND_START, false) == true
    val payload = synchronized(lock) { pendingPayload }
    if (payload == null || payload.optBoolean("active", false).not()) {
      if (foregroundStart) {
        // A foreground start was requested but the queue is no longer active; tear down cleanly
        // so Android's "service must call startForeground" contract is satisfied without leaking.
        promoteToForeground(buildNotification(defaultPayload()))
        teardownAndStop()
      } else {
        teardownAndStop()
      }
      return START_NOT_STICKY
    }
    applyPayload(payload, forceForeground = foregroundStart)
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Keep downloading while the app process is still alive after swipe-away; the ongoing
    // notification lets the user return or cancel. Do not tear down here.
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    destroyed = true
    mainHandler.removeCallbacksAndMessages(null)
    synchronized(lock) {
      if (activeService?.get() === this) {
        activeService = null
      }
    }
    stopForegroundCompat(removeNotification = true)
    try {
      notificationManager?.cancel(NOTIFICATION_ID)
    } catch (_: Throwable) {}
    super.onDestroy()
  }

  private fun applyPayload(payload: JSONObject, forceForeground: Boolean) {
    if (destroyed) return
    val digest = payloadDigest(payload)
    if (!isForeground || forceForeground) {
      val notification = buildNotification(payload)
      if (promoteToForeground(notification)) {
        lastDigest = digest
      } else {
        notifySafely(notification)
        lastDigest = digest
      }
      return
    }
    if (digest != lastDigest) {
      notifySafely(buildNotification(payload))
      lastDigest = digest
    }
  }

  private fun buildNotification(payload: JSONObject): Notification {
    val title = sanitize(payload.optString("title", ""), 120).ifEmpty { DEFAULT_TITLE }
    val text = sanitize(payload.optString("text", ""), 200)
    val channelName = sanitize(payload.optString("channel", ""), 64).ifEmpty { DEFAULT_CHANNEL_LABEL }
    ensureNotificationChannel(channelName)

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }

    val indeterminate = payload.optBoolean("indeterminate", false)
    val rawProgress = payload.optInt("progress", -1)
    val progress = rawProgress.coerceIn(0, 100)

    builder
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(title)
      .setContentText(text)
      .setContentIntent(buildContentIntent())
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setSilent(true)
      .setCategory(Notification.CATEGORY_PROGRESS)

    if (indeterminate) {
      builder.setProgress(0, 0, true)
    } else if (rawProgress >= 0) {
      builder.setProgress(100, progress, false)
    }

    val done = payload.optInt("done", -1)
    val total = payload.optInt("total", -1)
    if (done >= 0 && total > 0) {
      val sub = "$done / $total"
      val full = if (text.isEmpty()) sub else "$text · $sub"
      builder.setContentText(full)
    } else if (text.isEmpty()) {
      builder.setContentText(DEFAULT_TITLE)
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !indeterminate && rawProgress >= 0) {
      builder.setNumber(progress)
    }

    return builder.build()
  }

  private fun defaultPayload(): JSONObject {
    val obj = JSONObject()
    obj.put("active", true)
    obj.put("title", DEFAULT_TITLE)
    obj.put("indeterminate", true)
    return obj
  }

  private fun buildContentIntent(): PendingIntent? {
    return try {
      val intent = Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
      }
      val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      } else {
        PendingIntent.FLAG_UPDATE_CURRENT
      }
      PendingIntent.getActivity(this, REQ_CONTENT, intent, flags)
    } catch (_: Throwable) {
      null
    }
  }

  private fun ensureNotificationChannel(channelName: String) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = notificationManager ?: return
    if (resolvedChannelName == channelName) return
    try {
      val existing = nm.getNotificationChannel(CHANNEL_ID)
      if (existing == null || existing.name?.toString() != channelName) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          channelName,
          NotificationManager.IMPORTANCE_LOW,
        ).apply {
          setShowBadge(false)
          lockscreenVisibility = Notification.VISIBILITY_SECRET
        }
        nm.createNotificationChannel(channel)
      }
      resolvedChannelName = channelName
    } catch (_: Throwable) {}
  }

  private fun promoteToForeground(notification: Notification): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      isForeground = true
      true
    } catch (_: SecurityException) {
      isForeground = false
      false
    } catch (_: IllegalStateException) {
      // Includes ForegroundServiceStartNotAllowedException on Android 12+.
      isForeground = false
      false
    } catch (_: Throwable) {
      isForeground = false
      false
    }
  }

  private fun notifySafely(notification: Notification) {
    try {
      notificationManager?.notify(NOTIFICATION_ID, notification)
    } catch (_: SecurityException) {
      // POST_NOTIFICATIONS denied on Android 13+; keep the foreground host alive regardless.
    } catch (_: Throwable) {}
  }

  private fun stopForegroundCompat(removeNotification: Boolean) {
    if (!isForeground) return
    isForeground = false
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(if (removeNotification) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(removeNotification)
      }
    } catch (_: Throwable) {}
  }

  private fun teardownAndStop() {
    synchronized(lock) {
      pendingPayload = null
    }
    stopForegroundCompat(removeNotification = true)
    try {
      notificationManager?.cancel(NOTIFICATION_ID)
    } catch (_: Throwable) {}
    lastDigest = ""
    stopSelf()
  }

  companion object {
    private const val CHANNEL_ID = "hghubx_offline_download"
    private const val NOTIFICATION_ID = 10043
    private const val REQ_CONTENT = 2101
    private const val EXTRA_FOREGROUND_START = "hg_offline_foreground_start"
    private const val MAX_PAYLOAD_CHARS = 4096
    private const val DEFAULT_TITLE = "Offline download"
    private const val DEFAULT_CHANNEL_LABEL = "Offline download"

    private val lock = Any()
    private var activeService: WeakReference<OfflineDownloadService>? = null
    private var pendingPayload: JSONObject? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    private fun sanitize(raw: String, max: Int): String {
      val trimmed = raw.replace('\n', ' ').replace('\r', ' ').trim()
      return if (trimmed.length > max) trimmed.substring(0, max) else trimmed
    }

    private fun payloadDigest(payload: JSONObject): String {
      return JSONObject().apply {
        put("a", payload.optBoolean("active", false))
        put("t", payload.optString("title", ""))
        put("x", payload.optString("text", ""))
        put("p", payload.optInt("progress", -1))
        put("i", payload.optBoolean("indeterminate", false))
        put("c", payload.optString("channel", ""))
        put("d", payload.optInt("done", -1))
        put("s", payload.optInt("total", -1))
      }.toString()
    }

    /**
     * Called from the WebView bridge. `active=true` brings up / updates the ongoing download
     * notification (and keeps the process foreground); `active=false` tears it down.
     */
    fun update(context: Context, payloadJson: String) {
      if (payloadJson.isEmpty() || payloadJson.length > MAX_PAYLOAD_CHARS) return
      val appCtx = context.applicationContext
      val parsed = try {
        JSONObject(payloadJson)
      } catch (_: Throwable) {
        return
      }
      val active = parsed.optBoolean("active", false)
      if (!active) {
        clear(appCtx)
        return
      }
      synchronized(lock) {
        pendingPayload = parsed
      }
      mainHandler.post {
        synchronized(lock) {
          val current = pendingPayload ?: return@synchronized
          if (!current.optBoolean("active", false)) return@post
        }
        val running = synchronized(lock) { activeService?.get() }
        if (running != null && !running.destroyed) {
          val snapshot = synchronized(lock) { pendingPayload } ?: return@post
          running.applyPayload(snapshot, forceForeground = false)
          return@post
        }
        val intent = Intent(appCtx, OfflineDownloadService::class.java)
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent.putExtra(EXTRA_FOREGROUND_START, true)
            appCtx.startForegroundService(intent)
          } else {
            appCtx.startService(intent)
          }
        } catch (_: IllegalStateException) {
          // Foreground start not permitted (Android 12+ background restriction); degrade silently.
        } catch (_: SecurityException) {
        } catch (_: Throwable) {}
      }
    }

    fun clear(context: Context) {
      val appCtx = context.applicationContext
      synchronized(lock) {
        pendingPayload = null
      }
      mainHandler.post {
        val running = synchronized(lock) { activeService?.get() }
        if (running != null && !running.destroyed) {
          running.teardownAndStop()
          return@post
        }
        try {
          appCtx.stopService(Intent(appCtx, OfflineDownloadService::class.java))
        } catch (_: Throwable) {}
        try {
          val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
          nm?.cancel(NOTIFICATION_ID)
        } catch (_: Throwable) {}
      }
    }
  }

  private var resolvedChannelName = ""

  override fun onBind(intent: Intent?): IBinder? = null
}
