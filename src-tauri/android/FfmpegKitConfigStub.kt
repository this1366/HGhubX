package com.arthenica.ffmpegkit

/**
 * 随包 libffmpegkit.so 的 JNI_OnLoad 所需最小 Java 类面。
 *
 * 我们只调用其导出的 ffmpeg_execute(int argc, char **argv) 做 -c copy 无损转封装，
 * 不需要 ffmpeg-kit 的 Java 会话/回调 API；这里提供 JNI_OnLoad 的 FindClass、
 * GetStaticMethodID 与 RegisterNatives（14 个 native 方法声明）所需的完整最小签名，
 * 避免引入第三方 classes.jar 触发 AGP ExtractJniTransform 失败。
 */
object FFmpegKitConfig {
  @JvmStatic
  fun log(sessionId: Long, level: Int, data: ByteArray) {}

  @JvmStatic
  fun statistics(
    sessionId: Long,
    frameNumber: Int,
    fps: Float,
    quality: Float,
    size: Long,
    time: Double,
    bitrate: Double,
    speed: Double,
  ) {}

  @JvmStatic
  fun safOpen(fd: Int): Int = -1

  @JvmStatic
  fun safClose(fd: Int): Int = -1

  @JvmStatic external fun enableNativeRedirection()
  @JvmStatic external fun disableNativeRedirection()
  @JvmStatic external fun setNativeLogLevel(level: Int)
  @JvmStatic external fun getNativeLogLevel(): Int
  @JvmStatic external fun getNativeFFmpegVersion(): String
  @JvmStatic external fun getNativeVersion(): String
  @JvmStatic external fun nativeFFmpegExecute(sessionId: Long, arguments: Array<String>): Int
  @JvmStatic external fun nativeFFmpegCancel(sessionId: Long)
  @JvmStatic external fun nativeFFprobeExecute(sessionId: Long, arguments: Array<String>): Int
  @JvmStatic external fun registerNewNativeFFmpegPipe(path: String): Int
  @JvmStatic external fun getNativeBuildDate(): String
  @JvmStatic external fun setNativeEnvironmentVariable(name: String, value: String): Int
  @JvmStatic external fun ignoreNativeSignal(flag: Int)
  @JvmStatic external fun messagesInTransmit(sessionId: Long): Int
}
