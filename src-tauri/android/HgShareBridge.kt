package com.hghubx.app

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.File
import java.lang.ref.WeakReference

/**
 * 离线单文件外播 / 系统分享。
 *
 * 分享交互与「设置 > 导出诊断日志」的 AppBridge.shareFile 一致：
 * FileProvider content:// + FLAG_GRANT_READ_URI_PERMISSION + ClipData + createChooser，
 * 并在主线程 startActivity，避免从 Rust JNI 附加线程直接启动 Activity 崩溃。
 *
 * register() 在 MainActivity.onCreate 调用，同时 System.loadLibrary("ffmpegkit")
 * 触发 ffmpegkit 的 JNI_OnLoad（FfmpegKitConfigStub.kt 提供最小 Java 类面）。
 */
object HgShareBridge {
  private var appContext: Context? = null
  private var activityRef: WeakReference<MainActivity>? = null

  @JvmStatic
  fun register(activity: MainActivity) {
    appContext = activity.applicationContext
    activityRef = WeakReference(activity)
    try {
      System.loadLibrary("ffmpegkit")
    } catch (_: Throwable) {
    }
    try {
      nativeRegister(this)
    } catch (_: Throwable) {
    }
  }

  private external fun nativeRegister(bridge: Any)

  @JvmStatic
  fun openOrShare(mode: String, path: String, mime: String, title: String): String {
    val ctx = appContext ?: return ""
    val file = File(path)
    if (!file.isFile || file.length() <= 0L) return ""
    val type = mime.ifEmpty { guessMime(file) }
    return try {
      when (mode) {
        "play", "share" -> {
          val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
          val intent = if (mode == "play") {
            Intent(Intent.ACTION_VIEW).apply {
              setDataAndType(uri, type)
              putExtra(Intent.EXTRA_SUBJECT, title)
              clipData = ClipData.newRawUri(title, uri)
            }
          } else {
            Intent(Intent.ACTION_SEND).apply {
              this.type = type
              putExtra(Intent.EXTRA_STREAM, uri)
              putExtra(Intent.EXTRA_SUBJECT, title)
              clipData = ClipData.newRawUri(title, uri)
            }
          }
          intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          val chooser = Intent.createChooser(intent, title).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
          val activity = activityRef?.get()
          if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
            activity.runOnUiThread {
              try {
                activity.startActivity(chooser)
              } catch (_: Throwable) {
              }
            }
          } else {
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(chooser)
          }
          file.absolutePath
        }
        else -> ""
      }
    } catch (_: Throwable) {
      ""
    }
  }

  private fun guessMime(file: File): String {
    val ext = file.extension.lowercase()
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "video/mp4"
  }
}
