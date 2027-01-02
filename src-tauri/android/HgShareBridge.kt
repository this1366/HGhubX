package com.hghubx.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream

/**
 * 离线单文件外播 / 系统分享 / 公共下载目录降级导出。
 *
 * 由 patch-android-splash.mjs 拷贝到生成工程；register() 在 MainActivity  onCreate 调用，
 * 同时通过 System.loadLibrary("ffmpegkit") 触发 ffmpegkit 的 JNI_OnLoad
 * （FfmpegKitConfigStub.kt 提供 com.arthenica.ffmpegkit.FFmpegKitConfig 类）。
 */
object HgShareBridge {
  private var appContext: Context? = null

  @JvmStatic
  fun register(context: Context) {
    appContext = context.applicationContext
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
    return try {
      when (mode) {
        "export" -> exportToDownloads(ctx, file)
        "play" -> {
          val uri = fileUri(ctx, file)
          val view = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime.ifEmpty { guessMime(file) })
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(Intent.createChooser(view, title).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
          file.absolutePath
        }
        "share" -> {
          val uri = fileUri(ctx, file)
          val send = Intent(Intent.ACTION_SEND).apply {
            type = mime.ifEmpty { guessMime(file) }
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, title)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(Intent.createChooser(send, title).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
          file.absolutePath
        }
        else -> ""
      }
    } catch (_: Throwable) {
      ""
    }
  }

  private fun fileUri(ctx: Context, file: File): Uri =
    FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)

  private fun guessMime(file: File): String {
    val ext = file.extension.lowercase()
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "video/mp4"
  }

  /** 三方 IM / 播放器拒收 content:// 或文件超限时，导出一份可见副本到公共下载目录。 */
  private fun exportToDownloads(ctx: Context, file: File): String {
    val displayName = file.name
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val values = android.content.ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, displayName)
        put(MediaStore.Downloads.MIME_TYPE, guessMime(file))
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/HGhubX")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val resolver = ctx.contentResolver
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: return ""
      resolver.openOutputStream(uri).use { out ->
        if (out == null) return ""
        file.inputStream().use { input -> input.copyTo(out) }
      }
      values.clear()
      values.put(MediaStore.Downloads.IS_PENDING, 0)
      resolver.update(uri, values, null, null)
      "Downloads/HGhubX/$displayName"
    } else {
      val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "HGhubX")
      if (!dir.exists() && !dir.mkdirs()) return ""
      val target = File(dir, displayName)
      FileOutputStream(target).use { out -> file.inputStream().use { input -> input.copyTo(out) } }
      target.absolutePath
    }
  }
}
