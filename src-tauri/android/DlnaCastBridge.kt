package com.hghubz.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.TimeUnit

/**
 * Android 原生 DLNA / UPnP 投屏桥（仅标准版）：SSDP 扫描 MediaRenderer、
 * AVTransport SOAP 控制（SetAVTransportURI / Play / Pause / Seek / Stop / GetPositionInfo），
 * 以及按需启动的局域网防盗链 HTTP 代理（透传 Referer / User-Agent / Origin，支持 Range
 * 与 m3u8 分片地址重写）。零额外 Gradle/Maven 依赖，仅使用系统框架。
 *
 * 事件经宿主 `dispatch` 闭包以 `hg:dlna` CustomEvent 派发回 WebView；所有网络都在
 * 本类自有线程执行，绝不阻塞 JavaBridge 调用线程以外的主线程以外的同步等待。
 */
object DlnaCastBridge {

  private const val SSDP_MULTICAST = "239.255.255.250"
  private const val SSDP_PORT = 1900
  private const val SCAN_WINDOW_MS = 8_000L
  private const val CONNECT_TIMEOUT_MS = 8_000
  private const val READ_TIMEOUT_MS = 15_000
  private const val SOAP_TIMEOUT_MS = 8_000
  private const val MAX_DEVICE_XML_BYTES = 512 * 1024
  private const val MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
  private const val MAX_PROXY_CONNECTIONS = 32
  private const val POLL_INTERVAL_MS = 1_500L
  private const val AV_TRANSPORT_SERVICE = "urn:schemas-upnp-org:service:AVTransport:1"
  private const val RENDERING_CONTROL_SERVICE = "urn:schemas-upnp-org:service:RenderingControl:1"

  private val workers = Executors.newFixedThreadPool(4)
  private val deviceLock = Any()
  private val devices = HashMap<String, JSONObject>()
  private val scanning = AtomicBoolean(false)
  private val scanGeneration = AtomicInteger(0)
  private val sessionSeq = AtomicInteger(0)
  private val sessions = ConcurrentHashMap<Int, Session>()
  private val tokenRandom = SecureRandom()

  @Volatile
  var dispatcher: ((String) -> Unit)? = null

  @Volatile
  private var appContext: Context? = null

  private val proxyLock = Any()
  private var proxyServer: ServerSocket? = null
  private var proxyThread: Thread? = null
  private var proxyBase = ""
  private var proxyToken = ""
  private val proxySemaphore = Semaphore(MAX_PROXY_CONNECTIONS)

  private class Session(
    val id: Int,
    val controlUrl: String,
    val deviceName: String,
    val sourceUrl: String,
    val headers: Map<String, String>,
    val title: String,
    val alive: AtomicBoolean = AtomicBoolean(true),
    var lastState: String = "",
    var positionMs: Long = 0L,
    var durationMs: Long = 0L,
    @Volatile var lastSeekAt: Long = 0L,
    val renderingControlUrl: String = "",
    val renderingService: String = "",
    var volume: Int = -1,
  )

  fun attach(context: Context, dispatch: (String) -> Unit) {
    appContext = context.applicationContext
    dispatcher = dispatch
  }

  fun detach() {
    releaseAll()
    dispatcher = null
    appContext = null
  }

  private fun emit(detail: JSONObject) {
    try {
      dispatcher?.invoke(detail.toString())
    } catch (_: Throwable) {}
  }

  @Volatile
  private var currentScanId = 0

  /** 投屏诊断日志：经 hg:dlna 事件转发前端 logLine，最终由 Rust debug_log 落 debug.log
   *  （每行自动带 RFC3339 时间戳，环形/轮转/导出复用现有上限）。
   *  脱敏：不记录 token、Cookie、鉴权头与 URL 查询参数；异常仅记类名与截断消息。 */
  private fun log(event: String, vararg kv: Any?) {
    val sb = StringBuilder(event).append(" scan=").append(currentScanId)
    var i = 0
    while (i + 1 < kv.size) {
      val value = kv[i + 1]
      if (value != null) sb.append(' ').append(kv[i]).append('=').append(value)
      i += 2
    }
    val line = sb.toString().take(480)
    // 同时写系统日志：便于 adb/shizuku 侧直接抓取，不依赖前端导出。
    try { android.util.Log.i("HGDLNA", line) } catch (_: Throwable) {}
    emit(JSONObject().put("type", "log").put("msg", line))
  }

  /** 异常标准化输出：类名 + 截断单行消息，杜绝静默吞异常。 */
  private fun errOf(t: Throwable): Array<Any?> =
    arrayOf("errClass", t.javaClass.simpleName, "errMsg", t.message?.replace('\n', ' ')?.replace('\r', ' ')?.take(120))

  private fun hash8(raw: String): String = raw.hashCode().toUInt().toString(16)

  /** URL 脱敏：仅保留 scheme://host[:port]/path，去掉查询与片段。 */
  private fun hostPath(url: String): String = url.substringBefore('#').substringBefore('?')

  private fun deviceMetaKv(): Array<Any?> {
    var version = "?"
    var wifi: Any = "?"
    try {
      val ctx = appContext
      if (ctx != null) {
        version = ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "?"
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
        val caps = cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        wifi = if (caps != null && caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) 1 else 0
      }
    } catch (_: Throwable) {}
    return arrayOf("appVersion", version, "sdkInt", android.os.Build.VERSION.SDK_INT, "hasActiveWifi", wifi)
  }

  // ---------------------------------------------------------------- 扫描

  /** 从前端 JSON {limit?} 启动一轮 SSDP 扫描；设备经 {type:"device"} 事件回传。 */
  fun startScan(@Suppress("UNUSED_PARAMETER") json: String) {
    val context = appContext ?: return
    if (!scanning.compareAndSet(false, true)) return
    val generation = scanGeneration.incrementAndGet()
    currentScanId = generation
    synchronized(deviceLock) { devices.clear() }
    emit(JSONObject().put("type", "scan-started"))
    // 组播收窗（8s）与网段单播探测（约 10-12s）时长不同：必须等两条路径都结束再发 scan-done，
    // 否则前端在收到 scan-done 的瞬间就渲染「未发现设备」，晚到的单播命中被静默丢弃。
    val sweepLatch = java.util.concurrent.CountDownLatch(1)
    log("dlna.scan.start", *deviceMetaKv(), "st", "MediaRenderer:1", "round", 0, "timeoutMs", SCAN_WINDOW_MS)
    workers.execute {
      var multicastLock: Any? = null
      var recvLogged = 0
      var droppedNotOk = 0
      var droppedNoLoc = 0
      var kept = 0
      try {
        val lan = pickLanIpv4(context) ?: run {
          emit(JSONObject().put("type", "scan-error").put("error", "no-lan"))
          log("dlna.scan.start", "lanIp", "none", "ifaceName", "none")
          return@execute
        }
        val lanIp = lan.first
        log("dlna.scan.start", "lanIp", lanIp, "ifaceName", lan.second)
        // 网段单播探测与组播监听并行：部分 AP 开启「组播转单播」隔离后只放行单播，
        // 国产投屏器（puffer2s/Mebox/无线投屏器）也常在收到直达本机的 M-SEARCH 时才回应。
        workers.execute {
          try {
            subnetSweep(lanIp, generation)
          } finally {
            sweepLatch.countDown()
          }
        }
        try {
          val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE)
          if (wifi != null) {
            // Android 16 stub 仅暴露 createMulticastLock(tag)，存量设备为 getMulticastLock：双通道反射获取。
            val lock = try {
              wifi.javaClass.getMethod("createMulticastLock", String::class.java).invoke(wifi, "hghubx-ssdp") to "create"
            } catch (e: Throwable) {
              log("dlna.lock", "stage", "create", *errOf(e))
              try { wifi.javaClass.getMethod("getMulticastLock").invoke(wifi) to "legacy" }
              catch (e2: Throwable) {
                log("dlna.lock", "stage", "legacy", *errOf(e2))
                null
              }
            }
            if (lock != null) {
              val target = lock.first
              try { target.javaClass.getMethod("setReferenceCounted", Boolean::class.javaPrimitiveType).invoke(target, false) } catch (e: Throwable) { log("dlna.lock", "stage", "refcnt", *errOf(e)) }
              val acquired = try { target.javaClass.getMethod("acquire", Int::class.javaPrimitiveType).invoke(target, 30_000); true }
              catch (e: Throwable) {
                log("dlna.lock", "stage", "acquire30s", *errOf(e))
                try { target.javaClass.getMethod("acquire").invoke(target); true } catch (e2: Throwable) { log("dlna.lock", "stage", "acquire", *errOf(e2)); false }
              }
              multicastLock = target
              log("dlna.lock", "lockMode", lock.second, "acquireOk", if (acquired) 1 else 0)
            } else {
              emit(JSONObject().put("type", "scan-error").put("error", "lock"))
              // 部分 ROM 隐藏开关兜底：独立 try/catch，失败不阻断后续扫描。
              try { wifi.javaClass.getMethod("setMulticastEnabled", Boolean::class.javaPrimitiveType).invoke(wifi, true); log("dlna.lock", "lockMode", "fallback-mcast-enabled", "acquireOk", 1) }
              catch (e: Throwable) { log("dlna.lock", "stage", "fallback", *errOf(e)) }
            }
          } else {
            log("dlna.lock", "lockMode", "no-wifi-service", "acquireOk", 0)
          }
        } catch (e: Throwable) {
          log("dlna.lock", "stage", "outer", *errOf(e))
          emit(JSONObject().put("type", "scan-error").put("error", "lock"))
        }
        // 关键修复：绝不能 bind(1900)。
        // 实测该设备上被腾讯/系统投屏服务等 12 个 socket 共享 1900（SO_REUSEADDR），
        // 内核只把组播报文投给其中一部分，我们的 socket 收不到 → 表现为「发出去了但 0 应答」。
        // 标准做法：用临时端口发 M-SEARCH，设备会把应答单播回我们的源端口，彻底绕开端口争用。
        val socket = try {
          val s = DatagramSocket(null)
          s.reuseAddress = true
          s.bind(InetSocketAddress(0))
          s.soTimeout = 1_000
          log("dlna.bind", "boundIp", lanIp, "port", s.localPort, "mode", "ephemeral")
          s
        } catch (e: Throwable) {
          log("dlna.bind", "boundIp", lanIp, *errOf(e))
          emit(JSONObject().put("type", "scan-error").put("error", "bind"))
          return@execute
        }
        var sends = 0
        var received = 0
        var hits = 0
        try {
          val searches = listOf(
            "urn:schemas-upnp-org:device:MediaRenderer:1",
            "urn:schemas-upnp-org:device:MediaServer:1",
            "ssdp:all",
          )
          fun searchPacket(st: String): ByteArray = ("M-SEARCH * HTTP/1.1\r\n" +
            "HOST: $SSDP_MULTICAST:$SSDP_PORT\r\n" +
            "MAN: \"ssdp:discover\"\r\n" +
            "MX: 3\r\n" +
            "ST: $st\r\n\r\n").toByteArray(Charsets.US_ASCII)
          val group = InetAddress.getByName(SSDP_MULTICAST)
          val buf = ByteArray(8 * 1024)
          val deadline = System.currentTimeMillis() + SCAN_WINDOW_MS
          var round = 0
          while (System.currentTimeMillis() < deadline) {
            if (generation != scanGeneration.get()) return@execute
            // 首轮立刻把三种 ST 各发一次（每 2.5s 重发一轮），覆盖只认 ssdp:all 的国产投屏器。
            if (round < 2 && System.currentTimeMillis() - (deadline - SCAN_WINDOW_MS) > round * 2_500L) {
              for (st in searches) {
                val query = searchPacket(st)
                try {
                  socket.send(DatagramPacket(query, query.size, InetSocketAddress(group, SSDP_PORT)))
                  ++sends
                  log("dlna.send", "seq", sends, "target", "$SSDP_MULTICAST:$SSDP_PORT", "st", st, "bytes", query.size)
                } catch (e: Throwable) {
                  log("dlna.send", "seq", sends + 1, "st", st, *errOf(e))
                }
              }
              ++round
            }
            val reply = DatagramPacket(buf, buf.size)
            try {
              socket.receive(reply)
              ++received
            } catch (e: java.net.SocketTimeoutException) {
              continue
            } catch (e: Throwable) {
              if (recvLogged < 24) log("dlna.recv", "src", "err", *errOf(e))
              if (recvLogged < 24) ++recvLogged
              continue
            }
            val truncated = reply.length >= buf.size
            val text = String(reply.data, 0, reply.length, Charsets.ISO_8859_1)
            val firstLine = text.lineSequence().firstOrNull()?.take(24) ?: ""
            val hasLocation = Regex("(?im)^LOCATION\\s*:\\s*(\\S+)").containsMatchIn(text)
            if (recvLogged < 24) {
              ++recvLogged
              log("dlna.recv", "src", reply.address.hostAddress + ":" + reply.port, "first", firstLine,
                "loc", if (hasLocation) 1 else 0, "trunc", if (truncated) 1 else 0)
            }
            if (!text.contains("200 OK") && !text.contains("NOTIFY")) {
              ++droppedNotOk
              if (recvLogged < 24) log("dlna.parse_filter", "kept", 0, "dropReason", "not-200")
              continue
            }
            val location = Regex("(?im)^LOCATION\\s*:\\s*(\\S+)").find(text)?.groupValues?.getOrNull(1)
            if (location == null) {
              ++droppedNoLoc
              if (recvLogged < 24) log("dlna.parse_filter", "kept", 0, "dropReason", "no-location")
              continue
            }
            ++hits
            if (registerDevice(location.trim(), generation)) ++kept
          }
        } finally {
          try { socket.close() } catch (e: Throwable) { log("dlna.bind", "stage", "close", *errOf(e)) }
          try { multicastLock?.let { it.javaClass.getMethod("release").invoke(it) } } catch (e: Throwable) { log("dlna.lock", "stage", "release", *errOf(e)) }
          log("dlna.scan.done", "sent", sends, "received", received, "locations", hits, "kept", kept,
            "dropNot200", droppedNotOk, "dropNoLoc", droppedNoLoc)
        }
      } catch (e: Throwable) {
        log("dlna.scan.crash", *errOf(e))
      } finally {
        finishScan(generation, sweepLatch)
      }
    }
    // 兜底：即便接收循环与探测都卡住也按时收窗（等待上限 16s）。
    workers.execute {
      try {
        sweepLatch.await(16, TimeUnit.SECONDS)
      } catch (_: Throwable) {}
      finishScan(generation, sweepLatch)
    }
  }

  /**
   * 幂等收窗：组播循环与兜底线程都会调用，只有第一个到达者真正发出 scan-done。
   * 同时确保「设备事件」一定先于 scan-done 到达前端，避免 UI 在末尾把列表清空。
   */
  private fun finishScan(generation: Int, sweepLatch: java.util.concurrent.CountDownLatch) {
    if (generation != scanGeneration.get()) return
    if (!scanning.compareAndSet(true, false)) return
    try {
      // 兜底线程已完成等待；组播循环提前到达时这里补一次短等待，确保单播命中先入库。
      sweepLatch.await(200, TimeUnit.MILLISECONDS)
    } catch (_: Throwable) {}
    if (generation != scanGeneration.get()) return
    synchronized(deviceLock) {
      log("dlna.scan.done", "devices", devices.size, "gen", generation)
    }
    emit(JSONObject().put("type", "scan-done"))
  }

  fun stopScan() {
    scanGeneration.incrementAndGet()
    scanning.set(false)
  }

  private fun registerDevice(location: String, generation: Int): Boolean {
    if (generation != scanGeneration.get()) return false
    val key = canonicalLocation(location) ?: run {
      log("dlna.parse_filter", "kept", 0, "dropReason", "bad-location", "locHash", hash8(location))
      return false
    }
    synchronized(deviceLock) {
      // 组播与网段单播并行会重复命中同一设备；失败/抓取中的占位也保留，
      // 杜绝「失败→撤销→后续包再触发→再失败」的重试风暴（实测同一死 URL 被拉 4 次刷屏）。
      if (devices.containsKey(key)) return false
      devices[key] = JSONObject().put("name", "").put("controlUrl", "")
    }
    var counted = false
    fun drop(reason: String, deviceType: String? = null, e: Throwable? = null) {
      if (!counted) {
        counted = true
        val kv = mutableListOf<Any?>("loc", hash8(key), "kept", 0, "dropReason", reason)
        if (deviceType != null) kv.addAll(listOf("deviceType", deviceType))
        if (e != null) kv.addAll(errOf(e))
        log("dlna.parse_filter", *kv.toTypedArray())
      }
    }
    workers.execute {
      val xml = try {
        fetchText(key, MAX_DEVICE_XML_BYTES)
      } catch (e: Throwable) {
        drop("desc-fetch-error", e = e)
        return@execute
      }
      if (xml == null) {
        drop("desc-fetch-fail")
        emit(JSONObject().put("type", "device-error").put("id", key).put("hash", key.hashCode()))
        return@execute
      }
      if (generation != scanGeneration.get()) return@execute
      val deviceType = Regex("(?is)<deviceType[^>]*>(.*?)</deviceType>").find(xml)?.groupValues?.getOrNull(1)?.trim()?.take(80)
      val control = findAvTransportControlUrl(xml)
      if (control == null) {
        // 无 AVTransport 服务即无法投屏，无论设备类型标签如何。
        drop("no-avtransport", deviceType)
        return@execute
      }
      if (!xml.contains("MediaRenderer")) {
        // 国产投屏器常声明为 MediaServer/dialreceiver 甚至缺 deviceType，但实现 AVTransport 仍可投屏。
        log("dlna.parse_filter", "loc", hash8(key), "deviceType", deviceType, "note", "non-renderer-with-avtransport")
      }
      val name = Regex("(?is)<friendlyName[^>]*>(.*?)</friendlyName>").find(xml)
        ?.groupValues?.getOrNull(1)?.trim()?.let { unescapeXml(it) }
        ?: "DLNA"
      val controlUrl = resolveUrl(key, control)
      val rcService = findRenderingControlService(xml)
      val rcUrl = rcService?.second?.let { resolveUrl(key, it) } ?: ""
      val rcType = rcService?.first ?: RENDERING_CONTROL_SERVICE
      if (controlUrl == null) {
        drop("bad-control-url")
        return@execute
      }
      // 先探测该设备 SCPD 声明的参数拼写再登记：脆弱固件（Mebox/ZTE）对错误拼写
      // 回一次 501 后服务即失联，必须首发命中。探测失败保持标准小写。
      var metaArg = "CurrentURIMetadata"
      val scpd = findAvTransportScpdUrl(xml)
      if (scpd != null) {
        val detected = detectMetaArg(resolveUrl(key, scpd) ?: scpd)
        if (detected != null) metaArg = detected
      }
      log("dlna.meta.arg", "loc", hash8(key), "arg", if (metaArg == "CurrentURIMetaData") "Data" else "data")
      synchronized(deviceLock) {
        if (generation != scanGeneration.get()) { devices.remove(key); return@execute }
        devices[key] = JSONObject().put("name", name.take(80)).put("controlUrl", controlUrl)
          .put("metaArg", metaArg).put("rcUrl", rcUrl).put("rcService", if (rcUrl.isNotEmpty()) rcType else "")
      }
      log("dlna.parse_filter", "loc", hash8(key), "deviceType", deviceType, "kept", 1)
      emit(JSONObject().put("type", "device")
        .put("id", key).put("name", name.take(80)).put("controlUrl", controlUrl).put("rcUrl", rcUrl)
        .put("rcService", if (rcUrl.isNotEmpty()) rcType else ""))
    }
    return true
  }

  private fun canonicalLocation(raw: String): String? = try {
    val uri = URI(raw)
    if (uri.scheme != "http" && uri.scheme != "https") null else uri.toString()
  } catch (_: Throwable) {
    null
  }

  /** 提取 RenderingControl 服务的 serviceType（含版本号）与 controlURL；音量命令必须带本服务标识而非 AVTransport。 */
  private fun findRenderingControlService(xml: String): Pair<String, String>? {
    val serviceRe = Regex("(?is)<service[^>]*>(.*?)</service>")
    for (match in serviceRe.findAll(xml)) {
      val block = match.groupValues[1]
      if (!block.contains("service:RenderingControl:")) continue
      val control = Regex("(?is)<controlURL[^>]*>(.*?)</controlURL>").find(block)?.groupValues?.getOrNull(1)?.trim()
      if (control.isNullOrEmpty()) continue
      val type = Regex("(?is)<serviceType[^>]*>(.*?)</serviceType>").find(block)?.groupValues?.getOrNull(1)?.trim()?.take(120)
        ?.takeIf { it.matches(Regex("urn:[A-Za-z0-9()+,*\\-.:%]+")) }
        ?: RENDERING_CONTROL_SERVICE
      return type to control
    }
    return null
  }

  private fun findAvTransportControlUrl(xml: String): String? {
    val serviceRe = Regex("(?is)<service[^>]*>(.*?)</service>")
    for (match in serviceRe.findAll(xml)) {
      val block = match.groupValues[1]
      if (block.contains("urn:schemas-upnp-org:service:AVTransport")) {
        return Regex("(?is)<controlURL[^>]*>(.*?)</controlURL>").find(block)?.groupValues?.getOrNull(1)?.trim()
      }
    }
    return null
  }

  private fun findAvTransportScpdUrl(xml: String): String? {
    val serviceRe = Regex("(?is)<service[^>]*>(.*?)</service>")
    for (match in serviceRe.findAll(xml)) {
      val block = match.groupValues[1]
      if (block.contains("urn:schemas-upnp-org:service:AVTransport")) {
        return Regex("(?is)<SCPDURL[^>]*>(.*?)</SCPDURL>").find(block)?.groupValues?.getOrNull(1)?.trim()
      }
    }
    return null
  }

  /** 从服务 SCPD 读取 SetAVTransportURI 的 metadata 参数拼写（大写 D / 小写 d）。
   *  中兴 INMPR03 等脆弱固件对错误拼写只给一次机会（501 后服务即失联），必须首发命中。 */
  private fun detectMetaArg(scpdUrl: String): String? = try {
    val xml = fetchText(scpdUrl, MAX_DEVICE_XML_BYTES)
    if (xml == null) null
    else Regex("(?is)<name>(CurrentURIMeta[Dd]ata)</name>").find(xml)?.groupValues?.getOrNull(1)
  } catch (_: Throwable) {
    null
  }

  // ---------------------------------------------------------------- 投屏会话

  /**
   * 前端 JSON：{deviceId, url, title, mime?, headers:{Referer,User-Agent,Origin}}。
   * 同步返回 {ok, sessionId}；SetAVTransportURI + Play 的结果经 {type:"cast-result"} 事件回传。
   */
  fun cast(json: String): String {
    val obj = try { JSONObject(json) } catch (e: Throwable) {
      log("dlna.cast.sync", "reason", "bad-json", *errOf(e)); return JSONObject().put("ok", false).toString()
    }
    val context = appContext ?: run {
      log("dlna.cast.sync", "reason", "no-ctx"); return JSONObject().put("ok", false).toString()
    }
    val deviceId = obj.optString("deviceId", "")
    val url = obj.optString("url", "").trim()
    if (deviceId.isEmpty() || (!url.startsWith("http://") && !url.startsWith("https://"))) {
      log("dlna.cast.sync", "reason", "bad-url", "dev", hash8(deviceId)); return JSONObject().put("ok", false).toString()
    }
    val device = synchronized(deviceLock) { devices[deviceId] } ?: run {
      // 常见成因：新一轮 scan-started 已清空注册表（点按与扫描竞态），或该设备占位失败。
      log("dlna.cast.sync", "reason", "no-device", "dev", hash8(deviceId), "known", devices.size)
      return JSONObject().put("ok", false).toString()
    }
    val headers = HashMap<String, String>()
    val rawHeaders = obj.optJSONObject("headers")
    if (rawHeaders != null) {
      for (key in arrayOf("Referer", "User-Agent", "Origin", "Cookie")) {
        val value = rawHeaders.optString(key, "").trim()
        if (value.isNotEmpty() && value.length <= 1024) headers[key] = value
      }
    }
    val proxyBase = ensureProxy(context) ?: run {
      log("dlna.cast.sync", "reason", "proxy-start-fail"); return JSONObject().put("ok", false).toString()
    }
    val proxiedUrl = buildProxyUrl(url) ?: run {
      log("dlna.cast.sync", "reason", "proxy-url-fail"); return JSONObject().put("ok", false).toString()
    }
    val sessionId = sessionSeq.incrementAndGet()
    val prefix = url.substringBefore('#').substringBefore('?').substringBeforeLast('/') + "/"
    if (headers.isNotEmpty()) {
      synchronized(headerRules) {
        headerRules.removeAll { it.first == prefix }
        headerRules.add(prefix to headers.toMap())
      }
    }
    val session = Session(
      id = sessionId,
      controlUrl = device.getString("controlUrl"),
      renderingControlUrl = device.optString("rcUrl", ""),
      renderingService = device.optString("rcService", ""),
      deviceName = device.getString("name"),
      sourceUrl = url,
      headers = headers,
      title = obj.optString("title", "").take(120),
    )
    // 新会话接管时释放旧会话（同一时刻只保留一路投屏）。
    for ((_, old) in sessions) { old.alive.set(false) }
    sessions.clear()
    sessions[sessionId] = session
    val mime = obj.optString("mime", guessMime(url))
    workers.execute {
      val safeTitle = toAsciiEntities(escapeXml(session.title.ifEmpty { "HGhubX" }))
      val didl = "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
        "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
        "<item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
        "<dc:title>" + safeTitle + "</dc:title>" +
        "<res protocolInfo=\"http-get:*:$mime:*\">" + escapeXml(proxiedUrl) + "</res>" +
        "<upnp:class>object.item.videoItem</upnp:class>" +
        "</item></DIDL-Lite>"
      var error: String? = null
      try {
        // 设备对 DIDL 元数据宽容度差异很大（Mebox 类缺 upnp:class 或 res 属性即回 501），
        // 依次降级尝试：完整 DIDL → 极简 DIDL → 空 metadata（纯 URI 直投）。
        val uriXml = escapeXml(proxiedUrl)
        val minimalDidl = "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
          "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
          "<item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
          "<dc:title>" + safeTitle + "</dc:title>" +
          "<upnp:class>object.item.videoItem</upnp:class>" +
          "<res protocolInfo=\"http-get:*:video/mp4:*\">" + uriXml + "</res>" +
          "</item></DIDL-Lite>"
        val variants = listOf(
          "full-esc" to escapeXmlText(didl),
          "minimal-esc" to escapeXmlText(minimalDidl),
          "full" to didl,
          "minimal" to minimalDidl,
          "none" to "",
        )
        // 个别设备（Mebox 类）连空 CurrentURIMetadata 参数都拒绝，最后试完全不带该参数。
        val bareArgs = "<InstanceID>0</InstanceID><CurrentURI>" + uriXml + "</CurrentURI>"
        var lastErr: Throwable? = null
        var accepted = false
        // 国产设备（中兴 INMPR03 机顶盒、无线投屏器-570 等）的 SCPD 把参数名定义为
        // CurrentURIMetaData（大写 D），SOAP 参数区分大小写，严格固件对标准小写写法直接回
        // 501/400。实测两台设备 SCPD 均为大写 D，故每种元数据都先试标准拼写再试大写 D 拼写。
        val deviceArg = try { device.optString("metaArg", "CurrentURIMetadata") } catch (_: Throwable) { "CurrentURIMetadata" }
        val argOrder = if (deviceArg == "CurrentURIMetaData") listOf("CurrentURIMetaData", "CurrentURIMetadata") else listOf("CurrentURIMetadata", "CurrentURIMetaData")
        for ((name, meta) in variants) {
          for (argName in argOrder) {
            try {
              soap(session.controlUrl, "SetAVTransportURI",
                "<InstanceID>0</InstanceID><CurrentURI>" + uriXml + "</CurrentURI>" +
                  "<" + argName + ">" + meta + "</" + argName + ">")
              log("dlna.cast.uri", "sid", sessionId, "variant", name, "arg", if (argName == "CurrentURIMetaData") "Data" else "data", "ok", 1)
              accepted = true
              break
            } catch (e: Throwable) {
              lastErr = e
              log("dlna.cast.uri", "sid", sessionId, "variant", name, "arg", if (argName == "CurrentURIMetaData") "Data" else "data", "ok", 0, *errOf(e))
            }
          }
          if (accepted) break
        }
        if (!accepted) {
          try {
            soap(session.controlUrl, "SetAVTransportURI", bareArgs)
            log("dlna.cast.uri", "sid", sessionId, "variant", "bare", "ok", 1)
            accepted = true
          } catch (e: Throwable) {
            lastErr = e
            log("dlna.cast.uri", "sid", sessionId, "variant", "bare", "ok", 0, *errOf(e))
          }
        }
        if (!accepted) throw lastErr ?: java.io.IOException("set-uri-all-failed")
        // 部分设备（Mebox 类）在 SetAVTransportURI 后立刻 Play 会回 701，需要短暂落位间隔。
        TimeUnit.MILLISECONDS.sleep(400)
        soap(session.controlUrl, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>")
      } catch (e: Throwable) {
        error = "cast-failed"
        log("dlna.cast.soap", "sid", sessionId, *errOf(e))
      }
      if (!session.alive.get()) return@execute
      val ok = error == null
      log("dlna.cast.result", "sid", sessionId, "ok", if (ok) 1 else 0)
      emit(JSONObject().put("type", "cast-result").put("sessionId", sessionId).put("ok", ok)
        .put("deviceName", session.deviceName).let { if (error != null) it.put("error", error) else it })
      if (ok) pollLoop(session) else {
        sessions.remove(sessionId)
        maybeStopProxy()
      }
    }
    return JSONObject().put("ok", true).put("sessionId", sessionId).put("proxyBase", proxyBase).toString()
  }

  /** 前端 JSON：{sessionId, op:play|pause|seek|stop, positionMs?}；结果以状态事件回传。 */
  fun command(json: String) {
    val obj = try { JSONObject(json) } catch (_: Throwable) { return }
    val sessionId = obj.optInt("sessionId", -1)
    val session = sessions[sessionId] ?: return
    if (!session.alive.get()) return
    when (obj.optString("op", "")) {
      "play" -> workers.execute {
        runCatching { soap(session.controlUrl, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>") }
        refreshStatus(session)
      }
      "pause" -> workers.execute {
        runCatching { soap(session.controlUrl, "Pause", "<InstanceID>0</InstanceID>") }
        refreshStatus(session)
      }
      "seek" -> {
        val positionMs = obj.optLong("positionMs", -1L)
        if (positionMs < 0) {
          log("dlna.seek", "ok", 0, "reason", "bad-pos")
        } else {
          // 乐观更新：立即把进度推到目标并开启 4s 防回退窗，避免轮询旧位置把进度条拽回去。
          session.positionMs = positionMs
          session.lastSeekAt = System.currentTimeMillis()
          emit(JSONObject().put("type", "status").put("sessionId", session.id)
            .put("state", session.lastState).put("positionMs", positionMs).put("durationMs", session.durationMs))
          workers.execute {
            try {
              soap(session.controlUrl, "Seek",
                "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>" + formatTime(positionMs) + "</Target>")
              log("dlna.seek", "ok", 1, "targetMs", positionMs)
            } catch (e: Throwable) {
              log("dlna.seek", "ok", 0, *errOf(e))
            }
            refreshStatus(session)
          }
        }
      }
      "volume" -> {
        val target = obj.optInt("volume", -1)
        if (target < 0 || session.renderingControlUrl.isEmpty()) {
          log("dlna.volume", "ok", 0, "hasRc", if (session.renderingControlUrl.isEmpty()) 0 else 1)
        } else {
          val clamped = target.coerceIn(0, 100)
          session.volume = clamped
          emit(JSONObject().put("type", "status").put("sessionId", session.id)
            .put("state", session.lastState).put("positionMs", session.positionMs)
            .put("durationMs", session.durationMs).put("volume", clamped))
          workers.execute {
            try {
              // SetVolume 属 RenderingControl 服务：envelope 命名空间与 SOAPAction 必须用
              // 设备声明的 RenderingControl serviceType，沿用 AVTransport 会被设备判为非法动作而静默失败。
              soap(session.renderingControlUrl, "SetVolume",
                "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>" + clamped + "</DesiredVolume>",
                session.renderingService.ifEmpty { RENDERING_CONTROL_SERVICE })
              log("dlna.volume", "ok", 1, "v", clamped)
            } catch (e: Throwable) {
              log("dlna.volume", "ok", 0, *errOf(e))
            }
          }
        }
      }
      "stop" -> workers.execute {
        session.alive.set(false)
        runCatching { soap(session.controlUrl, "Stop", "<InstanceID>0</InstanceID>") }
        sessions.remove(sessionId)
        emit(JSONObject().put("type", "cast-stopped").put("sessionId", sessionId).put("reason", "user"))
        maybeStopProxy()
      }
    }
  }

  /** 前端 JSON：{sessionId}；断开会话并（如无其它会话）释放代理。 */
  fun release(json: String) {
    val obj = try { JSONObject(json) } catch (_: Throwable) { return }
    val sessionId = obj.optInt("sessionId", -1)
    val session = sessions.remove(sessionId) ?: return
    session.alive.set(false)
    workers.execute {
      runCatching { soap(session.controlUrl, "Stop", "<InstanceID>0</InstanceID>") }
    }
    emit(JSONObject().put("type", "cast-stopped").put("sessionId", sessionId).put("reason", "release"))
    maybeStopProxy()
  }

  fun statusJson(json: String): String {
    val obj = try { JSONObject(json) } catch (_: Throwable) { return "{}" }
    val session = sessions[obj.optInt("sessionId", -1)] ?: return "{}"
    return JSONObject()
      .put("sessionId", session.id)
      .put("state", session.lastState)
      .put("positionMs", session.positionMs)
      .put("durationMs", session.durationMs)
      .put("deviceName", session.deviceName)
      .toString()
  }

  fun devicesJson(): String = synchronized(deviceLock) {
    val arr = JSONArray()
    for ((id, value) in devices) {
      if (value.optString("controlUrl", "").isEmpty()) continue
      arr.put(JSONObject(value.toString()).put("id", id))
    }
    arr.toString()
  }

  private fun pollLoop(session: Session) {
    var pollErrs = 0
    var pollLogged = false
    while (session.alive.get() && sessions.containsKey(session.id)) {
      try {
        TimeUnit.MILLISECONDS.sleep(POLL_INTERVAL_MS)
      } catch (_: Throwable) {
        return
      }
      if (!session.alive.get() || !sessions.containsKey(session.id)) return
      val body = try {
        soapResult(session.controlUrl, "GetPositionInfo", "<InstanceID>0</InstanceID>")
      } catch (e: Throwable) {
        // 轮询失败限频记录：前 3 次与此后每 20 次一条，避免刷屏又不至于静默。
        if (pollErrs < 3 || pollErrs % 20 == 0) log("dlna.poll.err", "sid", session.id, "n", pollErrs, *errOf(e))
        pollErrs++
        continue
      }
      val state = Regex("(?is)<TransportState>([^<]+)</TransportState>").find(body)?.groupValues?.getOrNull(1)?.trim()
        ?: Regex("(?is)TransportState=\\\"([^\\\"]+)\\\"").find(body)?.groupValues?.getOrNull(1)?.trim()
        ?: session.lastState
      val position = parseTimeMs(Regex("(?is)<CurrentPosition>([^<]+)</CurrentPosition>").find(body)?.groupValues?.getOrNull(1))
      val duration = parseTimeMs(Regex("(?is)<TrackDuration>([^<]+)</TrackDuration>").find(body)?.groupValues?.getOrNull(1))
      if (position != null && !inSeekGrace(session, position)) session.positionMs = position
      if (duration != null && duration > 0) session.durationMs = duration
      val changed = state != session.lastState
      session.lastState = state
      if (!pollLogged && (position != null || state.isNotEmpty())) {
        pollLogged = true
        log("dlna.poll.ok", "sid", session.id, "state", state, "posMs", session.positionMs, "durMs", session.durationMs)
      }
      if (changed || position != null) {
        emit(JSONObject().put("type", "status").put("sessionId", session.id)
          .put("state", state).put("positionMs", session.positionMs).put("durationMs", session.durationMs))
      }
      if (state == "STOPPED" || state == "NO_MEDIA_PRESENT") {
        if (session.alive.get() && sessions.containsKey(session.id)) {
          session.alive.set(false)
          sessions.remove(session.id)
          emit(JSONObject().put("type", "cast-stopped").put("sessionId", session.id).put("reason", "tv"))
          maybeStopProxy()
        }
        return
      }
    }
  }

  private fun refreshStatus(session: Session) {
    if (!session.alive.get()) return
    val body = try {
      soapResult(session.controlUrl, "GetPositionInfo", "<InstanceID>0</InstanceID>")
    } catch (_: Throwable) {
      return
    }
    val state = Regex("(?is)<TransportState>([^<]+)</TransportState>").find(body)?.groupValues?.getOrNull(1)?.trim()
      ?: session.lastState
    val position = parseTimeMs(Regex("(?is)<CurrentPosition>([^<]+)</CurrentPosition>").find(body)?.groupValues?.getOrNull(1))
    if (position != null && !inSeekGrace(session, position)) session.positionMs = position
    session.lastState = state
    emit(JSONObject().put("type", "status").put("sessionId", session.id)
      .put("state", state).put("positionMs", session.positionMs).put("durationMs", session.durationMs))
  }

  // ---------------------------------------------------------------- SOAP

  private fun soap(controlUrl: String, action: String, args: String, service: String = AV_TRANSPORT_SERVICE) {
    soapResult(controlUrl, action, args, service)
  }

  private fun soapResult(controlUrl: String, action: String, args: String, service: String = AV_TRANSPORT_SERVICE): String {
    val envelope = ("<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
      "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
      "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
      "<s:Body><u:" + action + " xmlns:u=\"" + service + "\">" + args +
      "</u:" + action + "></s:Body></s:Envelope>")
    return try {
      soapViaHttpClient(controlUrl, action, envelope, service)
    } catch (e: Throwable) {
      // 廉价投屏器两类典型故障都必须走裸 socket，不能只兜 ProtocolException：
      //  1) 畸形状态行（HTTP/0.0 400/200）→ ProtocolException；
      //  2) 连接池复用登错 / 单连接服务踢连接 → "unexpected end of stream"、"Socket is closed"、
      //     以及随后的 ConnectException（Mebox 实测：首次断流后 HttpURLConnection 池内的连接
      //     全部作废，后续 6 次变体重试全部连不上，而同一端口用裸 socket 每次都能连上）。
      // 并把动作语义（4xx/5xx 的 UPnP 错误码）与传输层故障区分开：前者不应重试裸 socket。
      val code = (e as? java.io.IOException)?.message?.let {
        Regex("soap-(\\d{3})").find(it)?.groupValues?.getOrNull(1)?.toIntOrNull()
      }
      if (code != null) throw e
      log("dlna.soap.raw", "action", action, "reason", "transport",
        "errClass", e.javaClass.simpleName, "errMsg", (e.message ?: "").replace('\n', ' ').take(100))
      soapViaRawSocket(controlUrl, action, envelope, service)
    }
  }

  /** 裸 socket SOAP：兼容 HTTP/0.0 等畸形响应的设备。 */
  private fun soapViaRawSocket(controlUrl: String, action: String, envelope: String, service: String): String {
    val uri = URI(controlUrl)
    val host = uri.host
    val port = if (uri.port > 0) uri.port else 80
    val path = (uri.rawPath?.takeIf { it.isNotEmpty() } ?: "/") +
      (uri.rawQuery?.let { "?$it" } ?: "")
    val bytes = envelope.toByteArray(Charsets.UTF_8)
    val head = ("POST $path HTTP/1.1\r\n" +
      "Host: $host:$port\r\n" +
      "Content-Type: text/xml; charset=\"utf-8\"\r\n" +
      "SOAPACTION: \"" + service + "#" + action + "\"\r\n" +
      "Content-Length: " + bytes.size + "\r\n" +
      "Connection: close\r\n\r\n").toByteArray(Charsets.US_ASCII)
    return java.net.Socket().use { sock ->
      sock.connect(java.net.InetSocketAddress(host, port), SOAP_TIMEOUT_MS)
      sock.soTimeout = SOAP_TIMEOUT_MS
      // 注意：输出流绝不能 use{}——关闭输出流会连带关闭 socket，
      // 导致随后 getInputStream 报 "Socket is closed"。只写不关，读完由外层 use 统一关闭。
      log("dlna.soap.raw.send", "action", action, "path", path.take(64),
        "headBytes", head.size, "bodyBytes", bytes.size, "host", host, "port", port)
      val out = sock.getOutputStream()
      out.write(head)
      out.write(bytes)
      out.flush()
      val raw = sock.getInputStream().use { String(readLimited(it, 64 * 1024), Charsets.ISO_8859_1) }
      log("dlna.soap.raw.recv", "action", action, "bytes", raw.length,
        "first", raw.lineSequence().firstOrNull()?.take(40) ?: "")
      val code = Regex("^HTTP/[\\d.]*\\s+(\\d{3})").find(raw)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 0
      val body = raw.substringAfter("\r\n\r\n", "")
      if (code !in 200..299) {
        val upnp = Regex("(?is)<errorCode>(\\d+)</errorCode>").find(body)?.groupValues?.getOrNull(1)
        val desc = Regex("(?is)<errorDescription>([^<]+)</errorDescription>").find(body)?.groupValues?.getOrNull(1)?.trim()?.take(60)
        throw java.io.IOException(("soap-raw-$code upnp=" + (upnp ?: "?") + " " + (desc ?: "")).trim())
      }
      body
    }
  }

  private fun soapViaHttpClient(controlUrl: String, action: String, envelope: String, service: String): String {
    val conn = openHttp(URI(controlUrl).toURL())
    conn.connectTimeout = SOAP_TIMEOUT_MS
    conn.readTimeout = SOAP_TIMEOUT_MS
    conn.requestMethod = "POST"
    conn.doOutput = true
    conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"")
    conn.setRequestProperty("SOAPACTION", "\"" + service + "#" + action + "\"")
    val bytes = envelope.toByteArray(Charsets.UTF_8)
    conn.setRequestProperty("Content-Length", bytes.size.toString())
    // 单连接型廉价渲染器（Mebox）在连接被复用/复写后会拒连后续请求，
    // 禁用 keep-alive 让每次 SOAP 都走全新连接。
    conn.setRequestProperty("Connection", "close")
    conn.outputStream.use { it.write(bytes) }
    val code = conn.responseCode
    val stream = if (code in 200..299) conn.inputStream else conn.errorStream ?: conn.inputStream
    val body = stream?.use { readLimited(it, 64 * 1024) } ?: ByteArray(0)
    conn.disconnect()
    val bodyText = String(body, Charsets.UTF_8)
    if (code !in 200..299) {
      val upnp = Regex("(?is)<errorCode>(\\d+)</errorCode>").find(bodyText)?.groupValues?.getOrNull(1)
      val desc = Regex("(?is)<errorDescription>([^<]+)</errorDescription>").find(bodyText)?.groupValues?.getOrNull(1)?.trim()?.take(60)
      throw java.io.IOException(("soap-$code upnp=" + (upnp ?: "?") + " " + (desc ?: "")).trim())
    }
    return bodyText
  }

  // ---------------------------------------------------------------- LAN 代理

  /**
   * 网段单播 M-SEARCH 探测（/24 共 254 台）。
   *
   * 为什么需要：大量家用 AP 默认开启「组播转单播」（IGMP snooping / multicast-to-unicast），
   * 组播报文根本到不了手机；此时只有直发到设备 IP 的单播查询才会被应答。
   * 腾讯「本地加速模式」正是此策略。并发 32 路、单包 1.2s 超时，整体约 10s 内完成。
   */
  private fun subnetSweep(lanIp: String, generation: Int) {
    val prefix = lanIp.substringBeforeLast('.', missingDelimiterValue = "")
    if (prefix.isEmpty()) return
    val bx = ByteArray(16)
    tokenRandom.nextBytes(bx)
    val tid = "uuid:" + bx.joinToString("") { "%02x".format(it) }
    val queries = listOf(
      "urn:schemas-upnp-org:device:MediaRenderer:1",
      "ssdp:all",
    )
    var probes = 0
    var answered = 0
    val pool = Executors.newFixedThreadPool(32)
    val selfIp = lanIp
    try {
      for (host in 1..254) {
        if (generation != scanGeneration.get()) break
        val target = "$prefix.$host"
        if (target == selfIp) continue
        for (st in queries) {
          pool.execute {
            if (generation != scanGeneration.get()) return@execute
            try {
              DatagramSocket().use { s ->
                s.soTimeout = 1200
                val body = ("M-SEARCH * HTTP/1.1\r\n" +
                  "HOST: $target:$SSDP_PORT\r\n" +
                  "MAN: \"ssdp:discover\"\r\n" +
                  "MX: 2\r\n" +
                  "ST: $st\r\n" +
                  "_USN: $tid\r\n\r\n").toByteArray(Charsets.US_ASCII)
                s.send(DatagramPacket(body, body.size, InetSocketAddress(InetAddress.getByName(target), SSDP_PORT)))
                val buf = ByteArray(4 * 1024)
                val reply = DatagramPacket(buf, buf.size)
                s.receive(reply)
                val text = String(reply.data, 0, reply.length, Charsets.ISO_8859_1)
                if (!text.contains("200 OK") && !text.contains("NOTIFY")) return@execute
                val location = Regex("(?im)^LOCATION\\s*:\\s*(\\S+)").find(text)?.groupValues?.getOrNull(1)
                  ?: return@execute
                synchronized(probeStat) {
                  ++probes
                  ++answered
                }
                log("dlna.sweep.hit", "ip", target, "loc", hash8(location))
                registerDevice(location.trim(), generation)
              }
            } catch (_: Throwable) {
              // 单播探测对绝大多数无服务主机必然超时，属预期路径，不产生日志噪音。
            }
          }
        }
      }
    } catch (e: Throwable) {
      log("dlna.sweep", *errOf(e))
    } finally {
      pool.shutdown()
      try {
        pool.awaitTermination(14, TimeUnit.SECONDS)
      } catch (_: Throwable) {}
      log("dlna.sweep.done", "probes", probes, "answered", answered)
    }
  }

  private val probeStat = Any()

  private fun pickLanIpv4(context: Context): Pair<String, String?>? {    val fallback: Pair<String, String?>? = try {
      val arr = JSONArray(LanNetworkBridge.getLanInterfacesJson(context))
      var picked: Pair<String, String?>? = null
      for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        val ip = o.optString("ip", "")
        val name = o.optString("name", "")
        if (ip.isEmpty()) continue
        if (name.startsWith("p2p") || name.startsWith("tun") || name.startsWith("rmnet") ||
          name.startsWith("ap") || name.startsWith("sw")) continue
        if (o.optString("transport", "") == "wifi" && o.optBoolean("hasGateway")) return Pair(ip, name)
        if (picked == null) picked = Pair(ip, name.ifEmpty { null })
      }
      picked
    } catch (_: Throwable) {
      null
    }
    return fallback ?: lanIpv4FromNetworkInterfaces()
  }

  /** NetworkInterface 兜底：仅接受 up、非回环、非虚拟且站点内网的 IPv4。 */
  private fun lanIpv4FromNetworkInterfaces(): Pair<String, String?>? {
    return try {
      val interfaces = Collections.list(NetworkInterface.getNetworkInterfaces())
      var result: Pair<String, String?>? = null
      for (n in interfaces) {
        if (result != null) break
        try {
          if (!n.isUp || n.isLoopback || n.isVirtual) continue
          val addresses = n.inetAddresses
          while (addresses.hasMoreElements()) {
            val a = addresses.nextElement()
            if (a is Inet4Address && !a.isLoopbackAddress && !a.isLinkLocalAddress && a.isSiteLocalAddress) {
              val ip = a.hostAddress?.takeIf { it.isNotEmpty() }
              if (ip != null) { result = Pair(ip, n.name); break }
            }
          }
        } catch (_: Throwable) {}
      }
      result
    } catch (_: Throwable) {
      null
    }
  }

  private fun ensureProxy(context: Context): String? = synchronized(proxyLock) {
    if (proxyServer?.isClosed == false && proxyBase.isNotEmpty()) return@synchronized proxyBase
    val ip = pickLanIpv4(context)?.first ?: return@synchronized null
    val server = try {
      ServerSocket().also {
        it.reuseAddress = false
        it.bind(InetSocketAddress(ip, 0))
      }
    } catch (_: Throwable) {
      return@synchronized null
    }
    val token = ByteArray(16).also { tokenRandom.nextBytes(it) }.joinToString("") { "%02x".format(it) }
    proxyServer = server
    proxyToken = token
    proxyBase = "http://$ip:${server.localPort}/$token"
    log("dlna.proxy", "evt", "start", "port", server.localPort)
    val thread = Thread({ acceptLoop(server, token) }, "hghubx-dlna-proxy")
    thread.isDaemon = true
    proxyThread = thread
    thread.start()
    proxyBase
  }

  private fun maybeStopProxy() {
    synchronized(proxyLock) {
      if (sessions.isNotEmpty()) return
      val server = proxyServer ?: return
      proxyServer = null
      proxyThread = null
      proxyBase = ""
      proxyToken = ""
      try { server.close() } catch (_: Throwable) {}
    }
  }

  private fun releaseAll() {
    stopScan()
    for ((_, session) in sessions) session.alive.set(false)
    sessions.clear()
    maybeStopProxy()
    synchronized(headerRules) { headerRules.clear() }
  }

  private fun buildProxyUrl(target: String): String? = synchronized(proxyLock) {
    if (proxyServer?.isClosed != false || proxyToken.isEmpty()) null
    else {
      // 部分渲染器（Mebox 类）对无扩展名 URI 直接回 501 Action Failed，
      // 在代理路径末尾补上与内容一致的扩展名。
      val path = target.substringBefore('#').substringBefore('?').lowercase()
      val ext = when {
        path.endsWith(".m3u8") || path.endsWith(".m3u") -> ".m3u8"
        path.endsWith(".mp4") || path.endsWith(".m4v") -> ".mp4"
        path.endsWith(".mkv") -> ".mkv"
        path.endsWith(".ts") -> ".ts"
        path.endsWith(".flv") -> ".flv"
        else -> ".mp4"
      }
      proxyBase + "/u/" + java.net.URLEncoder.encode(target, "UTF-8") + ext
    }
  }

  private fun acceptLoop(server: ServerSocket, token: String) {
    while (!server.isClosed) {
      val socket = try {
        server.accept()
      } catch (_: Throwable) {
        break
      }
      workers.execute {
        try {
          handleProxyRequest(socket, token)
        } catch (_: Throwable) {
        } finally {
          try { socket.close() } catch (_: Throwable) {}
        }
      }
    }
  }

  private fun handleProxyRequest(client: Socket, token: String) {
    if (!proxySemaphore.tryAcquire(3, TimeUnit.SECONDS)) {
      writeStatus(client, 503, "Service Unavailable")
      return
    }
    try {
      client.soTimeout = READ_TIMEOUT_MS
        val input = client.getInputStream()
        val requestLine = readLine(input) ?: return
        val parts = requestLine.split(" ")
        if (parts.size < 2 || (parts[0] != "GET" && parts[0] != "HEAD")) {
          writeStatus(client, 405, "Method Not Allowed")
          return
        }
        val path = parts[1]
        val expectedPrefix = "/" + token + "/u/"
        if (!path.startsWith(expectedPrefix)) {
          writeStatus(client, 403, "Forbidden")
          return
        }
        val encoded = path.substring(expectedPrefix.length).substringBefore("?")
          .replace(Regex("\\.(?:m3u8|m3u|mp4|m4v|mkv|ts|flv)$", RegexOption.IGNORE_CASE), "")
        val target = try {
          java.net.URLDecoder.decode(encoded, "UTF-8")
        } catch (_: Throwable) {
          writeStatus(client, 400, "Bad Request")
          return
        }
        if (!target.startsWith("http://") && !target.startsWith("https://")) {
          writeStatus(client, 400, "Bad Request")
          return
        }
        var range: String? = null
        while (true) {
          val line = readLine(input) ?: break
          if (line.isEmpty()) break
          val index = line.indexOf(':')
          if (index <= 0) continue
          val name = line.substring(0, index).trim().lowercase()
          if (name == "range") range = line.substring(index + 1).trim()
        }
        // 绑定到当前会话头（首见会话按前缀登记，后续分片自动复用）。
        val headers = linkedHeaders(target)
        val conn = openHttp(URI(target).toURL())
        conn.connectTimeout = CONNECT_TIMEOUT_MS
        // 拉流场景上游响应慢于探测场景，沿用 15s 会让中途停顿误判断流。
        conn.readTimeout = 30_000
        conn.instanceFollowRedirects = true
        conn.requestMethod = parts[0]
        for ((name, value) in headers) conn.setRequestProperty(name, value)
        if (range != null) conn.setRequestProperty("Range", range)
        conn.setRequestProperty("Accept", "*/*")
        val code = try { conn.responseCode } catch (_: Throwable) {
          conn.disconnect()
          writeStatus(client, 502, "Bad Gateway")
          return
        }
        val contentType = conn.contentType ?: "application/octet-stream"
        val isPlaylist = isLikelyPlaylist(target, contentType, code in 200..299)
        val out = client.getOutputStream()
        val builder = StringBuilder()
        builder.append("HTTP/1.1 ").append(code).append(' ').append(reason(code)).append("\r\n")
        builder.append("Content-Type: ").append(contentType).append("\r\n")
        builder.append("Accept-Ranges: bytes\r\n")
        builder.append("Connection: close\r\n")
        if (isPlaylist) {
          val raw = conn.inputStream?.use { readLimited(it, MAX_PLAYLIST_BYTES) } ?: ByteArray(0)
          val rewritten = rewritePlaylist(String(raw, Charsets.UTF_8), target)
            .toByteArray(Charsets.UTF_8)
          builder.append("Content-Length: ").append(rewritten.size).append("\r\n")
          builder.append("\r\n")
          out.write(builder.toString().toByteArray(Charsets.US_ASCII))
          if (parts[0] == "GET") out.write(rewritten)
        } else {
          val length = conn.contentLength
          if (length >= 0) builder.append("Content-Length: ").append(length).append("\r\n")
          val contentRange = conn.getHeaderField("Content-Range")
          if (contentRange != null) builder.append("Content-Range: ").append(contentRange).append("\r\n")
          builder.append("\r\n")
          out.write(builder.toString().toByteArray(Charsets.US_ASCII))
          if (parts[0] == "GET" && length != 0) {
            conn.inputStream?.use { stream ->
              // 卡顿根因：此前攒满 32KB 才写、且只在最后 flush 一次，
              // 电视端迟迟收不到首字节 → 表现为「播一分钟就开始缓冲」。
              // 改为小块边读边写并立即 flush，保证低首字节延迟与稳定码率。
              val buffer = ByteArray(8 * 1024)
              while (true) {
                val read = try { stream.read(buffer) } catch (_: Throwable) { break }
                if (read < 0) break
                try {
                  out.write(buffer, 0, read)
                  out.flush()
                } catch (_: Throwable) { break }
              }
            }
          }
        }
        out.flush()
        conn.disconnect()
    } finally {
      proxySemaphore.release()
    }
  }

  /** 记录投屏源头的防盗链头，按 URL 前缀匹配复用（同一剧集的分片共享头部）。 */
  private val headerRules = Collections.synchronizedList(mutableListOf<Pair<String, Map<String, String>>>())

  private fun linkedHeaders(target: String): Map<String, String> {
    var best: Map<String, String> = emptyMap()
    var bestLen = -1
    synchronized(headerRules) {
      for ((prefix, headers) in headerRules) {
        if (target.startsWith(prefix) && prefix.length > bestLen) {
          best = headers
          bestLen = prefix.length
        }
      }
    }
    return best
  }

  private fun isLikelyPlaylist(url: String, contentType: String, ok: Boolean): Boolean {
    if (!ok) return false
    if (contentType.contains("mpegurl", true) || contentType.contains("m3u", true)) return true
    val path = url.substringBefore('#').substringBefore('?')
    return path.endsWith(".m3u8", true) || path.endsWith(".m3u", true)
  }

  private fun rewritePlaylist(text: String, baseUrl: String): String {
    val lines = text.split('\n')
    val builder = StringBuilder(text.length + 64)
    for (rawLine in lines) {
      val line = rawLine.trimEnd('\r')
      if (line.isEmpty() || line.startsWith("#EXT")) {
        if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP") || line.startsWith("#EXT-X-MEDIA")) {
          builder.append(rewriteUriAttr(line, baseUrl))
        } else {
          builder.append(line)
        }
      } else if (line.startsWith("#")) {
        builder.append(line)
      } else {
        val resolved = resolveUrl(baseUrl, line.trim())
        builder.append(resolved?.let { buildProxyUrl(it) ?: it } ?: line)
      }
      builder.append('\n')
    }
    return builder.toString()
  }

  private fun rewriteUriAttr(line: String, baseUrl: String): String {
    val match = Regex("URI=\"([^\"]+)\"").find(line) ?: return line
    val resolved = resolveUrl(baseUrl, match.groupValues[1]) ?: return line
    val proxied = buildProxyUrl(resolved) ?: return line
    return line.replaceRange(match.range.first, match.range.last + 1, "URI=\"" + proxied + "\"")
  }

  // ---------------------------------------------------------------- 工具

  /**
   * 明文放行护栏：manifest 的 base-config 已允许 cleartext（Android 的 <domain> 不支持 IP 通配符，
   * 无法只针对 RFC1918 声明），因此在出口统一校验目标主机必须是私网/链路本地地址。
   * 这保证明文只用于局域网投屏端点，公网明文仍被拒绝。
   */
  private fun isPrivateHost(host: String): Boolean {
    val h = host.trim().removeSurrounding("[", "]")
    if (h.equals("localhost", ignoreCase = true)) return true
    val v4 = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").find(h)
    if (v4 != null) {
      val a = v4.groupValues[1].toIntOrNull() ?: return false
      val b = v4.groupValues[2].toIntOrNull() ?: return false
      return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
    }
    // IPv6 链路本地 / 唯一本地地址
    val lower = h.lowercase()
    return lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")
  }

  private fun openHttp(url: java.net.URL): HttpURLConnection {
    if (url.protocol == "http" && !isPrivateHost(url.host)) {
      throw java.io.IOException("cleartext blocked for non-lan host")
    }
    val conn = url.openConnection() as HttpURLConnection
    conn.useCaches = false
    return conn
  }

  private fun fetchText(url: String, maxBytes: Int): String? = try {
    val conn = openHttp(URI(url).toURL())
    conn.connectTimeout = SOAP_TIMEOUT_MS
    conn.readTimeout = SOAP_TIMEOUT_MS
    conn.instanceFollowRedirects = true
    val code = conn.responseCode
    if (code !in 200..299) {
      conn.disconnect()
      log("dlna.desc_http", "url", hostPath(url), "httpCode", code)
      null
    } else {
      val text = conn.inputStream.use { String(readLimited(it, maxBytes), Charsets.UTF_8) }
      conn.disconnect()
      text
    }
  } catch (e: Throwable) {
    log("dlna.desc_http", "url", hostPath(url), *errOf(e))
    null
  }

  private fun readLimited(stream: InputStream, maxBytes: Int): ByteArray {
    val out = ByteArrayOutputStream(8 * 1024)
    val buffer = ByteArray(8 * 1024)
    var total = 0
    while (total < maxBytes) {
      val read = try { stream.read(buffer, 0, minOf(buffer.size, maxBytes - total)) } catch (_: Throwable) { break }
      if (read < 0) break
      out.write(buffer, 0, read)
      total += read
    }
    return out.toByteArray()
  }

  private fun readLine(input: InputStream): String? {
    val builder = StringBuilder()
    while (true) {
      val value = input.read()
      if (value < 0) return if (builder.isEmpty()) null else builder.toString()
      if (value == 10) break
      if (value != 13) builder.append(value.toInt().toChar())
      if (builder.length > 8 * 1024) return builder.toString()
    }
    return builder.toString()
  }

  private fun writeStatus(client: Socket, code: Int, reason: String) {
    try {
      val body = "".toByteArray(Charsets.UTF_8)
      val header = ("HTTP/1.1 $code $reason\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n")
        .toByteArray(Charsets.US_ASCII)
      client.getOutputStream().use {
        it.write(header)
        it.write(body)
        it.flush()
      }
    } catch (_: Throwable) {}
  }

  private fun reason(code: Int): String = when (code) {
    200 -> "OK"
    206 -> "Partial Content"
    400 -> "Bad Request"
    403 -> "Forbidden"
    405 -> "Method Not Allowed"
    404 -> "Not Found"
    429 -> "Too Many Requests"
    502 -> "Bad Gateway"
    503 -> "Service Unavailable"
    else -> "Status"
  }

  /**
   * 解析 device description 内的相对 controlURL。
   *
   * 注意：国内设备的 controlURL 常写成 `_urn:schemas-upnp-org:service:AVTransport_control`
   * 这种以 `_` 开头的形式，`_` 是合法 scheme 起始字符，Java 的 URI.resolve 会把它当成
   * scheme 并抛 IllegalArgumentException（实测 570/Mebox 均如此）；早先的兜底拼接又会生成
   * `//_urn...` 双斜杠路径，设备直接回 400。这里统一按 RFC 3986 语义手工拼接：
   * 以 `/` 开头取绝对路径，否则相对 description 所在目录解析，并折叠多余斜杠。
   */
  private fun resolveUrl(base: String, ref: String): String? = try {
    val trimmed = ref.trim()
    when {
      trimmed.startsWith("http://") || trimmed.startsWith("https://") -> trimmed
      else -> {
        val baseUri = URI(base)
        val basePath = baseUri.rawPath?.takeIf { it.isNotEmpty() } ?: "/"
        val joined = if (trimmed.startsWith("/")) {
          trimmed
        } else {
          val dir = basePath.substringBeforeLast('/', "")   // "/description.xml" -> ""
          "$dir/$trimmed"
        }
        // 折叠重复斜杠（保留 scheme 后的 "//"）
        val normalized = joined.replace(Regex("/{2,}"), "/")
        val defaultPort = when (baseUri.scheme) { "http" -> 80; "https" -> 443; else -> -1 }
        val portPart = if (baseUri.port > 0 && baseUri.port != defaultPort) ":" + baseUri.port else ""
        "${baseUri.scheme}://${baseUri.host}$portPart$normalized"
      }
    }
  } catch (_: Throwable) {
    null
  }

  private fun guessMime(url: String): String {
    val path = url.substringBefore('#').substringBefore('?').lowercase()
    return when {
      path.endsWith(".m3u8") || path.endsWith(".m3u") -> "application/x-mpegURL"
      path.endsWith(".mp4") || path.endsWith(".m4v") || path.endsWith(".mov") -> "video/mp4"
      path.endsWith(".mkv") -> "video/x-matroska"
      path.endsWith(".ts") -> "video/mp2t"
      else -> "video/mpeg"
    }
  }

  /** Seek 宽限期：设备落位前的旧位置回报不得覆盖乐观位置（回退超过 15s 视为设备拒绝跳转）。 */
  private fun inSeekGrace(session: Session, reportedMs: Long): Boolean =
    System.currentTimeMillis() - session.lastSeekAt < 4_000L && reportedMs < session.positionMs - 15_000L

  private fun formatTime(ms: Long): String {
    val totalSeconds = ms / 1000
    val hours = totalSeconds / 3600
    val minutes = (totalSeconds % 3600) / 60
    val seconds = totalSeconds % 60
    return "%02d:%02d:%02d.%03d".format(hours, minutes, seconds, ms % 1000)
  }

  private fun parseTimeMs(raw: String?): Long? {
    val text = raw?.trim().takeUnless { it.isNullOrEmpty() } ?: return null
    val parts = text.split(':')
    if (parts.size != 3) return null
    return try {
      val hours = parts[0].toInt()
      val minutes = parts[1].toInt()
      val seconds = parts[2].toDouble()
      ((hours * 3600L + minutes * 60L) * 1000L) + (seconds * 1000L).toLong()
    } catch (_: Throwable) {
      null
    }
  }

  /** 非 ASCII 字符转数字实体：兼容只吃 ASCII 的严格 SOAP 解析器。 */
  private fun toAsciiEntities(raw: String): String {
    val sb = StringBuilder(raw.length + 16)
    for (ch in raw) {
      if (ch.code <= 0x7f) sb.append(ch) else sb.append("&#").append(ch.code).append(';')
    }
    return sb.toString()
  }

  /** 整段 DIDL 作为文本嵌入 CurrentURIMetaData 时的 XML 转义（标准 UPnP 做法）。 */
  private fun escapeXmlText(raw: String): String = raw
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")

  private fun escapeXml(raw: String): String = raw
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")

  private fun unescapeXml(raw: String): String = raw
    .replace("&lt;", "<")
    .replace("&gt;", ">")
    .replace("&quot;", "\"")
    .replace("&apos;", "'")
    .replace("&amp;", "&")
}
