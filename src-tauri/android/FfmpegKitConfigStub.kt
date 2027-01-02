package com.arthenica.ffmpegkit

/**
 * 随包 libffmpegkit.so 的 JNI_OnLoad 所需最小 Java 类面。
 *
 * 我们只调用其导出的 ffmpeg_execute(int argc, char **argv) 做 -c copy 无损转封装，
 * 不需要 ffmpeg-kit 的 Java 会话/回调 API；提供空实现以满足 JNI_OnLoad 的
 * FindClass / GetStaticMethodID 校验，同时避免把第三方 classes.jar 放进 app/libs
 * （会触发 AGP ExtractJniTransform 失败）。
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
}
