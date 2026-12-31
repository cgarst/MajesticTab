package net.zathu.majestictab

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Bundle
import android.util.Base64
import android.view.View
import android.webkit.JavascriptInterface
import android.os.Build
import android.webkit.WebView
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  companion object {
    @Volatile
    var instance: MainActivity? = null
      private set
  }

  private var container: FrameLayout? = null
  private var mainWebView: WebView? = null
  private var webViewsConfigured = 0
  private var multicastLock: WifiManager.MulticastLock? = null
  private var pendingOpenUrl: String? = null
  private var pendingFile: java.io.File? = null
  private var pendingFileName: String? = null
  private var foldMonitor: FoldMonitor? = null
  @Volatile
  var isInForeground: Boolean = false
    private set

  // @stemSplit:begin (removed by build-tauri.mjs on channels that do not split stems)
  private var splitter: android.content.ServiceConnection? = null

  /** Starts StemService on one split. Called from the app's Rust code (src/stem_split.rs), on the main thread. */
  @androidx.annotation.Keep
  fun startSplit(device: String, model: String, dir: String, cache: String, heard: String) {
    stopSplit()
    val intent = android.content.Intent(this, StemService::class.java)
    for ((name, value) in listOf("device" to device, "model" to model, "dir" to dir, "cache" to cache, "heard" to heard)) {
      intent.putExtra(name, value)
    }
    val connection = object : android.content.ServiceConnection {
      override fun onServiceConnected(name: android.content.ComponentName?, service: android.os.IBinder?) {}
      // The system calls this when the service's process dies; unbinding does not. The app reads the line as the end.
      override fun onServiceDisconnected(name: android.content.ComponentName?) {
        try {
          java.io.File(heard).appendText("died\n")
        } catch (e: Exception) {
          android.util.Log.e("StemService", "could not record the end", e)
        }
      }
    }
    val flags = android.content.Context.BIND_AUTO_CREATE or android.content.Context.BIND_IMPORTANT
    check(bindService(intent, connection, flags)) { "StemService could not be bound" }
    splitter = connection
  }

  /** Lets StemService go, which ends its process. */
  @androidx.annotation.Keep
  fun stopSplit() {
    val connection = splitter ?: return
    splitter = null
    unbindService(connection)
  }
  // @stemSplit:end

  // Songs being read by the page (src/utils/songLoadHold.js). The page does that read itself, so it must go on running (onPause).
  private val songLoads = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

  // The native library read (src-tauri/src/library_task.rs) keeps its foreground service going through these four calls, which Rust makes
  // over JNI on the main thread. The page may be frozen while the app is left, so the progress does not go through it.
  private val libraryCancelled = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

  @androidx.annotation.Keep
  fun libraryTaskBegin(id: String, title: String, detail: String) {
    libraryCancelled.remove(id)
    // not cancellable, as the page's own task of the first read is not: a read stopped half way would leave an empty list
    BackgroundTaskService.begin(this, id, "library", title, detail, true, false)
  }

  @androidx.annotation.Keep
  fun libraryTaskUpdate(id: String, detail: String, percent: Int, indeterminate: Boolean) {
    BackgroundTaskService.update(this, id, "", detail, percent, indeterminate)
  }

  @androidx.annotation.Keep
  fun libraryTaskEnd(id: String, outcome: String, message: String) {
    BackgroundTaskService.end(this, id, outcome, message)
    libraryCancelled.remove(id)
  }

  /** Whether Cancel was tapped on the task's notification. */
  @androidx.annotation.Keep
  fun libraryTaskCancelled(id: String): Boolean = libraryCancelled.contains(id)

  // Saving backups and exports (AndroidSave.save): the system's save screen for one file, its folder picker for several, then a
  // copy to what was made there. The page hears "saved" only when every byte is written. The sources have a fixed folder, so a
  // result that reaches a new activity still finds them.
  private val saveSources: java.io.File get() = java.io.File(cacheDir, "save-source")

  private val saveDocument = registerForActivityResult(
    androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult()
  ) { result ->
    val uri = if (result.resultCode == RESULT_OK) result.data?.data else null
    if (uri == null) {
      saveSources.deleteRecursively()
      reportSave("cancelled")
    } else {
      Thread {
        val made = ArrayList<android.net.Uri>()
        try {
          val sources = saveSources.listFiles().orEmpty()
          if (sources.isEmpty()) throw java.io.IOException("Nothing to save")
          val folder = if (sources.size > 1) android.provider.DocumentsContract.buildDocumentUriUsingTree(uri, android.provider.DocumentsContract.getTreeDocumentId(uri)) else null
          for (source in sources) {
            val target = if (folder == null) uri
              else android.provider.DocumentsContract.createDocument(contentResolver, folder, "application/octet-stream", source.name)
                ?: throw java.io.IOException("No document in the folder")
            made.add(target)
            source.inputStream().use { input ->
              contentResolver.openOutputStream(target, "wt")?.use { output -> input.copyTo(output) }
                ?: throw java.io.IOException("No stream for the document")
            }
          }
          reportSave("saved")
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Save failed", e)
          // no half-written files left behind
          for (document in made) try { android.provider.DocumentsContract.deleteDocument(contentResolver, document) } catch (_: Exception) {}
          reportSave("error")
        } finally {
          saveSources.deleteRecursively()
        }
      }.start()
    }
  }

  // NAM Rig opens its streams in Rust (rig/src/live/aaudio.rs); permission and the devices are asked for here.
  private val rigPermission = registerForActivityResult(
    androidx.activity.result.contract.ActivityResultContracts.RequestPermission()
  ) { granted -> reportRigPermission(granted) }

  private fun reportRigPermission(granted: Boolean) {
    runOnUiThread {
      mainWebView?.evaluateJavascript("window.__onAndroidRigPermission && window.__onAndroidRigPermission($granted);", null)
    }
  }

  // The inputs and outputs NAM Rig can be given, best first. An id names a device by its kind and product, which
  // stays the same when it is plugged in again; `device` is AAudio's id for it now. The phone's own microphone and
  // Bluetooth inputs are left out: they would howl, or lag too far to play through.
  private fun rigDevices(): String {
    val audio = getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
    fun list(direction: Int, kinds: Map<Int, String?>): org.json.JSONArray {
      val order = kinds.keys.toList()
      val usb = setOf(android.media.AudioDeviceInfo.TYPE_USB_DEVICE, android.media.AudioDeviceInfo.TYPE_USB_HEADSET)
      return org.json.JSONArray(audio.getDevices(direction).filter { it.type in kinds }.sortedBy { order.indexOf(it.type) }
        // A built-in or wired device's product name is the phone's model: its kind says more
        .distinctBy { "${it.type}:${it.productName}" }
        .map { d ->
          org.json.JSONObject().put("id", "${d.type}:${d.productName}").put("name", kinds[d.type] ?: d.productName.toString())
            .put("device", d.id.toString()).put("usb", d.type in usb)
        })
    }
    return org.json.JSONObject()
      .put("inputs", list(android.media.AudioManager.GET_DEVICES_INPUTS, mapOf(
        android.media.AudioDeviceInfo.TYPE_USB_DEVICE to null,
        android.media.AudioDeviceInfo.TYPE_USB_HEADSET to null,
        android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET to "Wired headset",
      )))
      .put("outputs", list(android.media.AudioManager.GET_DEVICES_OUTPUTS, mapOf(
        android.media.AudioDeviceInfo.TYPE_USB_DEVICE to null,
        android.media.AudioDeviceInfo.TYPE_USB_HEADSET to null,
        android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET to "Wired headset",
        android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES to "Wired headphones",
        android.media.AudioDeviceInfo.TYPE_LINE_ANALOG to "Line out",
        android.media.AudioDeviceInfo.TYPE_HDMI to null,
        android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER to "Speaker",
        android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP to null,
      )))
      .toString()
  }

  // Android scales USB audio by the media volume, so anything below full reaches an interface quieter
  private fun mediaVolumeFull(): Boolean {
    val audio = getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
    val music = android.media.AudioManager.STREAM_MUSIC
    return audio.getStreamVolume(music) >= audio.getStreamMaxVolume(music)
  }

  // With the system's slider shown, and its own warning where it has one for loud headphones
  private fun fillMediaVolume() {
    val audio = getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager
    val music = android.media.AudioManager.STREAM_MUSIC
    audio.setStreamVolume(music, audio.getStreamMaxVolume(music), android.media.AudioManager.FLAG_SHOW_UI)
  }

  private fun reportSave(outcome: String) {
    runOnUiThread {
      mainWebView?.evaluateJavascript("window.__onAndroidSave && window.__onAndroidSave('$outcome');", null)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    instance = this
    WebView.setWebContentsDebuggingEnabled(
      (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
    )
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = mainWebView
        if (wv == null) {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
          return
        }
        wv.evaluateJavascript("Boolean(window.__majesticAppBack && window.__majesticAppBack())") { result ->
          if (result != "true") {
            runOnUiThread {
              isEnabled = false
              onBackPressedDispatcher.onBackPressed()
              isEnabled = true
            }
          }
        }
      }
    })
    val root = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    handleIncomingIntent(intent)
  }

  override fun onNewIntent(intent: android.content.Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  private fun queryUriDisplayName(uri: android.net.Uri): String {
    if (uri.scheme == "content") {
      try {
        contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst()) {
            val idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) {
              val n = c.getString(idx)
              if (!n.isNullOrBlank()) return n
            }
          }
        }
      } catch (_: Exception) {}
    }
    return uri.lastPathSegment?.substringAfterLast('/') ?: "file"
  }

  private fun handleIncomingIntent(intent: android.content.Intent?) {
    // Open with sends VIEW; the share sheet sends SEND or SEND_MULTIPLE (only the first file is opened)
    val uri = when (intent?.action) {
      android.content.Intent.ACTION_VIEW -> intent.data
      android.content.Intent.ACTION_SEND ->
        androidx.core.content.IntentCompat.getParcelableExtra(intent, android.content.Intent.EXTRA_STREAM, android.net.Uri::class.java)
      android.content.Intent.ACTION_SEND_MULTIPLE ->
        androidx.core.content.IntentCompat.getParcelableArrayListExtra(intent, android.content.Intent.EXTRA_STREAM, android.net.Uri::class.java)?.firstOrNull()
      else -> return
    }
    if (uri == null) {
      // Shared text or a link, with no file
      showCannotOpen()
      return
    }
    // Only a link opened with VIEW is a link to the app
    if (uri.scheme == "majestictab" && intent.action != android.content.Intent.ACTION_VIEW) return
    if (uri.scheme == "majestictab") {
      val urlStr = uri.toString()
      pendingOpenUrl = urlStr
      runOnUiThread {
        mainWebView?.evaluateJavascript(
          "window.__onAppOpenUrl && window.__onAppOpenUrl(" + org.json.JSONObject.quote(urlStr) + ");",
          null
        )
      }
      return
    }
    if (uri.scheme == "content" || uri.scheme == "file") {
      Thread {
        try {
          val rawName = queryUriDisplayName(uri)
          val dest = java.io.File(cacheDir, "opened-intent")
          contentResolver.openInputStream(uri)?.use { input ->
            dest.outputStream().use { output -> input.copyTo(output) }
          } ?: throw java.io.IOException("No stream for the file")
          val head = ByteArray(64)
          val n = dest.inputStream().use { it.read(head) }
          val displayName = openableName(rawName, intent.type, String(head, 0, maxOf(0, n), Charsets.ISO_8859_1))
          if (displayName == null) {
            showCannotOpen()
            return@Thread
          }
          pendingFile = dest
          pendingFileName = displayName
          val meta = org.json.JSONObject()
            .put("name", displayName)
            .put("size", dest.length())
            .toString()
          runOnUiThread {
            mainWebView?.evaluateJavascript(
              "window.__onAndroidOpenFile && window.__onAndroidOpenFile(" + meta + ");",
              null
            )
          }
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Failed to read incoming file intent", e)
          showCannotOpen()
        }
      }.start()
    }
  }

  // Jam mode mDNS discovery and advertising need multicast packets, which Android filters by default.
  fun setJamMulticast(on: Boolean) {
    if (on) {
      // Android 17 blocks local network traffic, multicast included, until the user allows it (asked once, when a search starts)
      if (android.os.Build.VERSION.SDK_INT >= 37) {
        val perm = "android.permission.ACCESS_LOCAL_NETWORK"
        if (androidx.core.content.ContextCompat.checkSelfPermission(this, perm) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
          runOnUiThread {
            try {
              requestPermissions(arrayOf(perm)) { _ -> }
            } catch (_: Exception) {}
          }
        }
      }
      if (multicastLock == null) {
        val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        multicastLock = wifi?.createMulticastLock("majestictab-jam")?.apply {
          setReferenceCounted(false)
        }
      }
      multicastLock?.acquire()
    } else {
      multicastLock?.let { if (it.isHeld) it.release() }
    }
  }

  override fun onDestroy() {
    if (isFinishing) MediaPlaybackService.stop(applicationContext)
    foldMonitor?.stop()
    foldMonitor = null
    setJamMulticast(false)
    if (instance == this) {
      instance = null
    }
    super.onDestroy()
  }

  override fun setContentView(view: View?) {
    if (view == null) {
      super.setContentView(view)
      return
    }

    if (container == null) {
      container = FrameLayout(this)
      super.setContentView(container)
    }

    if (mainWebView == null) {
      mainWebView = view as? WebView
      container?.addView(view, FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      ))
    }
  }

  private fun reportUpdate(state: String, percent: Int) {
    runOnUiThread {
      mainWebView?.evaluateJavascript(
        "window.__onAndroidUpdate && window.__onAndroidUpdate(" +
          org.json.JSONObject.quote(state) + ", " + percent + ");",
        null
      )
    }
  }

  // The WebView's requestFullscreen only covers video; the app's immersive mode is toggled natively.
  override fun onWebViewCreate(webView: WebView) {
    // Only the app's own webview is configured; it must not pinch zoom.
    if (webViewsConfigured++ != 0) return
    webView.settings.apply {
      useWideViewPort = true
      loadWithOverviewMode = true
      setSupportZoom(false)
      builtInZoomControls = false
      displayZoomControls = false
    }
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setImmersive(on: Boolean) {
        runOnUiThread {
          val controller = WindowInsetsControllerCompat(window, window.decorView)
          controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
          if (on) controller.hide(WindowInsetsCompat.Type.systemBars())
          else controller.show(WindowInsetsCompat.Type.systemBars())
        }
      }

      // Paints the window behind the transparent system bars with the app theme and picks icon contrast.
      @JavascriptInterface
      fun setSystemBars(color: String, lightBackground: Boolean) {
        runOnUiThread {
          try {
            window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.parseColor(color)))
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.isAppearanceLightStatusBars = lightBackground
            controller.isAppearanceLightNavigationBars = lightBackground
          } catch (e: Exception) {
            android.util.Log.w("MajesticTab", "setSystemBars failed", e)
          }
        }
      }

      // Holds the screen on during playback (src/utils/screenAwake.js). Applies only while the app is in front.
      @JavascriptInterface
      fun setKeepScreenOn(on: Boolean) {
        runOnUiThread {
          if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      }
    }, "AndroidImmersive")

    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun takePendingUrl(): String? {
        val url = pendingOpenUrl
        pendingOpenUrl = null
        return url
      }

      @JavascriptInterface
      fun takePendingFile(): String? {
        val file = pendingFile ?: return null
        val name = pendingFileName ?: return null
        pendingFileName = null
        if (!file.isFile) return null
        return org.json.JSONObject()
          .put("name", name)
          .put("size", file.length())
          .toString()
      }

      @JavascriptInterface
      fun readOpenedFileRange(offset: Long, length: Int): String? {
        val file = pendingFile ?: return null
        if (!file.isFile || offset < 0 || length <= 0) return null
        return try {
          java.io.RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            val remaining = (file.length() - offset).coerceAtLeast(0L)
            val toRead = minOf(length.toLong(), remaining).toInt()
            if (toRead <= 0) return ""
            val buf = ByteArray(toRead)
            raf.readFully(buf)
            Base64.encodeToString(buf, Base64.NO_WRAP)
          }
        } catch (_: Exception) {
          null
        }
      }
    }, "AndroidOpen")

    // @selfUpdate:begin
    // In-app updates: download the release APK, then hand it to the system package installer.
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun install(url: String) {
        if (!url.startsWith("https://github.com/cgarst/MajesticTab/releases/")) {
          reportUpdate("error", 0)
          return
        }
        if (!packageManager.canRequestPackageInstalls()) {
          // The user must allow installs from this app once; send them to that settings page.
          runOnUiThread {
            startActivity(
              android.content.Intent(
                android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                android.net.Uri.parse("package:$packageName")
              )
            )
          }
          reportUpdate("permission", 0)
          return
        }
        Thread {
          try {
            val dir = java.io.File(cacheDir, "updates").apply { mkdirs() }
            val apk = java.io.File(dir, "MajesticTab-update.apk")
            val connection = java.net.URL(url).openConnection() as java.net.HttpURLConnection
            connection.connectTimeout = 15000
            connection.readTimeout = 30000
            connection.instanceFollowRedirects = true
            val total = connection.contentLengthLong
            var done = 0L
            var lastPercent = -1
            connection.inputStream.use { input ->
              apk.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                  val read = input.read(buffer)
                  if (read < 0) break
                  output.write(buffer, 0, read)
                  done += read
                  val percent = if (total > 0) (done * 100 / total).toInt() else 0
                  if (percent != lastPercent) {
                    lastPercent = percent
                    reportUpdate("downloading", percent)
                  }
                }
              }
            }
            // A cut-off download would leave the installer with a corrupt APK, so fail here with the sizes logged.
            if (total > 0 && done != total) {
              android.util.Log.e("MajesticTab", "APK download incomplete: got $done of $total bytes")
              apk.delete()
              reportUpdate("error", 0)
              return@Thread
            }
            android.util.Log.i("MajesticTab", "APK downloaded: $done bytes (expected $total), file ${apk.length()}")
            val uri = androidx.core.content.FileProvider.getUriForFile(
              this@MainActivity, "$packageName.updateprovider", apk
            )
            // ACTION_INSTALL_PACKAGE is the dedicated installer intent; a plain ACTION_VIEW can be swallowed
            // silently on some devices. Launch from the UI thread and report real failures.
            val intent = android.content.Intent(android.content.Intent.ACTION_INSTALL_PACKAGE).apply {
              setDataAndType(uri, "application/vnd.android.package-archive")
              putExtra(android.content.Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
              addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            runOnUiThread {
              try {
                startActivity(intent)
                reportUpdate("installing", 100)
              } catch (e: Exception) {
                android.util.Log.e("MajesticTab", "Could not open the package installer", e)
                reportUpdate("error", 0)
              }
            }
          } catch (e: Exception) {
            android.util.Log.e("MajesticTab", "APK update failed", e)
            reportUpdate("error", 0)
          }
        }.start()
      }
    }, "AndroidUpdater")
    // @selfUpdate:end

    // Saving files: the page streams a file in pieces (add() starts each further one), then save() asks where to put them.
    webView.addJavascriptInterface(object {
      private var out: java.io.OutputStream? = null
      private var file: java.io.File? = null
      private val earlier = ArrayList<java.io.File>()

      @JavascriptInterface
      @Synchronized
      fun begin(name: String): Boolean {
        return try {
          out?.close()
          java.io.File(cacheDir, "saving").deleteRecursively()
          earlier.clear()
          open(name)
          true
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Save could not start", e)
          false
        }
      }

      @JavascriptInterface
      @Synchronized
      fun add(name: String): Boolean {
        return try {
          out?.close()
          file?.let { earlier.add(it) }
          open(name)
          true
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Save could not add a file", e)
          false
        }
      }

      private fun open(name: String) {
        val dir = java.io.File(cacheDir, "saving")
        dir.mkdirs()
        val f = java.io.File(dir, name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifBlank { "song" })
        file = f
        out = java.io.FileOutputStream(f)
      }

      @JavascriptInterface
      @Synchronized
      fun append(base64: String): Boolean {
        return try {
          out?.write(Base64.decode(base64, Base64.DEFAULT)) ?: return false
          true
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Save could not write", e)
          false
        }
      }

      /** Opens the share sheet for the one text file just sent. False when it could not. */
      @JavascriptInterface
      @Synchronized
      fun share(): Boolean {
        val last = file ?: return false
        return try {
          out?.close()
          out = null
          // out of the staging folder, which the next begin() empties while the other app may still be reading
          val dir = java.io.File(cacheDir, "sharing")
          dir.deleteRecursively()
          dir.mkdirs()
          val shared = java.io.File(dir, last.name)
          if (!last.renameTo(shared)) return false
          val uri = androidx.core.content.FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", shared)
          val send = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(android.content.Intent.EXTRA_STREAM, uri)
            clipData = android.content.ClipData.newRawUri(last.name, uri)
            addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
          runOnUiThread {
            try {
              startActivity(android.content.Intent.createChooser(send, null))
            } catch (e: Exception) {
              android.util.Log.w("MajesticTab", "No share sheet", e)
            }
          }
          true
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Share could not start", e)
          false
        }
      }

      /** Saves what was just sent (begin, add, append) where the person chooses. False when no screen could open. */
      @JavascriptInterface
      @Synchronized
      fun save(): Boolean {
        val last = file ?: return false
        return try {
          out?.close()
          out = null
          val files = earlier + last
          // out of the staging folder, which the next begin() empties
          saveSources.deleteRecursively()
          saveSources.mkdirs()
          if (!files.all { it.renameTo(java.io.File(saveSources, it.name)) }) return false
          val ask = if (files.size > 1) android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT_TREE) else
            android.content.Intent(android.content.Intent.ACTION_CREATE_DOCUMENT).apply {
              addCategory(android.content.Intent.CATEGORY_OPENABLE)
              type = "application/octet-stream" // keeps the file's own extension
              putExtra(android.content.Intent.EXTRA_TITLE, last.name)
            }
          runOnUiThread {
            try {
              saveDocument.launch(ask)
            } catch (e: Exception) {
              android.util.Log.w("MajesticTab", "No save screen", e)
              saveSources.deleteRecursively()
              reportSave("error")
            }
          }
          true
        } catch (e: Exception) {
          android.util.Log.w("MajesticTab", "Save could not start", e)
          false
        }
      }
    }, "AndroidSave")

    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setMulticast(on: Boolean) {
        setJamMulticast(on)
      }

      // False while Android 17 is still waiting for the user to allow local network access (see setJamMulticast)
      @JavascriptInterface
      fun hasLocalNetwork(): Boolean {
        if (android.os.Build.VERSION.SDK_INT < 37) return true
        return androidx.core.content.ContextCompat.checkSelfPermission(
          this@MainActivity,
          "android.permission.ACCESS_LOCAL_NETWORK"
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
      }
    }, "AndroidJam")

    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun isAvailable(): Boolean {
        val uiMode = getSystemService(Context.UI_MODE_SERVICE) as? android.app.UiModeManager
        return uiMode?.currentModeType != android.content.res.Configuration.UI_MODE_TYPE_TELEVISION
      }

      // Answered through window.__onAndroidRigPermission
      @JavascriptInterface
      fun requestPermission() {
        runOnUiThread {
          val permission = android.Manifest.permission.RECORD_AUDIO
          if (checkSelfPermission(permission) == android.content.pm.PackageManager.PERMISSION_GRANTED) reportRigPermission(true)
          else rigPermission.launch(permission)
        }
      }

      @JavascriptInterface
      fun devices(): String = rigDevices()

      @JavascriptInterface
      fun volumeFull(): Boolean = mediaVolumeFull()

      @JavascriptInterface
      fun fillVolume() = fillMediaVolume()
    }, "AndroidRig")

    // Android TV launches the same APK, so the page asks whether it is running on a television.
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun isTelevision(): Boolean {
        val uiMode = getSystemService(Context.UI_MODE_SERVICE) as? android.app.UiModeManager
        return uiMode?.currentModeType == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION
      }
    }, "AndroidTv")

    // The fold of a foldable phone (FoldMonitor.kt): the page starts it and hears each change as window.__onAndroidFold.
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun start() {
        runOnUiThread {
          val monitor = foldMonitor ?: FoldMonitor(this@MainActivity, {
            mainWebView?.let { wv ->
              val at = IntArray(2)
              wv.getLocationInWindow(at)
              intArrayOf(at[0], at[1], wv.width, wv.height)
            }
          }) { json ->
            mainWebView?.evaluateJavascript(
              "window.__onAndroidFold && window.__onAndroidFold($json);", null
            )
          }.also { foldMonitor = it }
          monitor.resume()
          monitor.start()
        }
      }
    }, "AndroidFold")

    // The library folder in the Files app (LibraryDocumentsProvider.kt): the page says where the folder is and whether the setting is on.
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun configure(root: String, on: Boolean): Boolean {
        return try {
          // only the app's own private folder is ever shared, whatever the page asks for
          val dir = java.io.File(root).canonicalFile
          val own = dataDir.canonicalFile
          if (!dir.path.startsWith(own.path + java.io.File.separator)) return false
          LibraryFiles.saveRoot(this@MainActivity, dir.path)
          packageManager.setComponentEnabledSetting(
            android.content.ComponentName(this@MainActivity, LibraryDocumentsProvider::class.java),
            if (on) android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED else android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            android.content.pm.PackageManager.DONT_KILL_APP
          )
          contentResolver.notifyChange(android.provider.DocumentsContract.buildRootsUri(LibraryFiles.authority(this@MainActivity)), null)
          true
        } catch (_: Exception) { false }
      }
    }, "AndroidLibraryFiles")

    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun begin(id: String, kind: String, title: String, detail: String, indeterminate: Boolean, cancellable: Boolean) {
        if (kind == "song") songLoads.add(id)
        BackgroundTaskService.begin(this@MainActivity, id, kind, title, detail, indeterminate, cancellable)
      }

      @JavascriptInterface
      fun update(id: String, title: String, detail: String, percent: Int, indeterminate: Boolean) {
        BackgroundTaskService.update(this@MainActivity, id, title, detail, percent, indeterminate)
      }

      @JavascriptInterface
      fun end(id: String, outcome: String, message: String) {
        songLoads.remove(id)
        BackgroundTaskService.end(this@MainActivity, id, outcome, message)
      }

      @JavascriptInterface
      fun canRequestNotificationPermission(): Boolean {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.TIRAMISU) return false
        return androidx.core.content.ContextCompat.checkSelfPermission(
          this@MainActivity,
          android.Manifest.permission.POST_NOTIFICATIONS
        ) != android.content.pm.PackageManager.PERMISSION_GRANTED
      }

      @JavascriptInterface
      fun requestNotificationPermission() {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.TIRAMISU) return
        val perm = android.Manifest.permission.POST_NOTIFICATIONS
        if (androidx.core.content.ContextCompat.checkSelfPermission(this@MainActivity, perm) == android.content.pm.PackageManager.PERMISSION_GRANTED) return
        runOnUiThread {
          try {
            requestPermissions(arrayOf(perm)) { _ -> }
          } catch (_: Exception) {}
        }
      }
    }, "AndroidBackgroundTasks")

    // The media entry (notification, lock screen, headset buttons) for whatever sound the page plays: src/utils/androidMediaSession.js.
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun isAvailable(): Boolean = true

      @JavascriptInterface
      fun update(
        title: String, artist: String, album: String, cover: String,
        playing: Boolean, positionMs: Double, durationMs: Double, rate: Double
      ) {
        MediaPlaybackService.update(
          applicationContext, title, artist, album, cover, playing,
          positionMs.toLong(), durationMs.toLong(), rate.toFloat()
        )
      }

      @JavascriptInterface
      fun release() {
        MediaPlaybackService.stop(applicationContext)
      }
    }, "AndroidMediaSession")
  }

  // A button on the media entry, sent to the page (it presses the reader's own play button).
  fun dispatchMediaAction(action: String, value: Double) {
    val wv = mainWebView ?: return
    val js = "window.__onAndroidMediaAction && window.__onAndroidMediaAction(" +
      org.json.JSONObject.quote(action) + "," + value + ");"
    runOnUiThread { wv.evaluateJavascript(js, null) }
  }

  override fun onResume() {
    super.onResume()
    isInForeground = true
    foldMonitor?.resume()
  }

  // Back from another app or the lock screen, the WebView can stay blank until a touch makes it draw. Focus arrives after
  // onResume (and only once the device is unlocked). invalidate() redraws the view; making it one pixel shorter for a
  // moment also has the page produce a new frame, which a redraw of the view does not ask of it.
  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) return
    val wv = mainWebView ?: return
    wv.post {
      wv.invalidate()
      val params = wv.layoutParams as? FrameLayout.LayoutParams ?: return@post
      // Already short: focus came again before the height was put back.
      if (params.bottomMargin != 0) return@post
      params.bottomMargin = 1
      wv.layoutParams = params
      wv.postDelayed({
        params.bottomMargin = 0
        wv.layoutParams = params
      }, 100)
    }
  }

  override fun onPause() {
    isInForeground = false
    foldMonitor?.pause()
    super.onPause()
    // The generated activity pauses the WebView with the activity, which can stop a sound that is still playing. While
    // the media entry shows one, the WebView and its timers keep running (the entry's service holds the app up). The
    // same while a song is loading (BackgroundTaskService holds the app up then).
    if (songLoads.isNotEmpty() || MediaPlaybackService.playing) {
      mainWebView?.onResume()
      mainWebView?.resumeTimers()
    }
  }

  fun dispatchBackgroundTaskCancel(id: String) {
    libraryCancelled.add(id)
    val wv = mainWebView ?: return
    val js = "window.__onBackgroundTaskCancel && window.__onBackgroundTaskCancel(" +
      org.json.JSONObject.quote(id) + ");"
    runOnUiThread { wv.evaluateJavascript(js, null) }
  }

  // The name the app opens a file by, which picks the reader by its extension. A name without a usable one gets it
  // from the first bytes or the type; null is a file the app cannot read.
  private fun openableName(name: String, type: String?, head: String): String? {
    if (Regex("\\.(gp|gp3|gp4|gp5|gpx|mpak|pdf|txt|mp3|m4a|aac|ogg|opus|flac|wav)$", RegexOption.IGNORE_CASE).containsMatchIn(name)) return name
    val ext = when {
      type?.startsWith("audio/") == true -> when (type) {
        "audio/mpeg" -> "mp3"
        "audio/mp4", "audio/x-m4a" -> "m4a"
        "audio/aac" -> "aac"
        "audio/ogg" -> "ogg"
        "audio/flac", "audio/x-flac" -> "flac"
        "audio/wav", "audio/x-wav" -> "wav"
        else -> return null
      }
      looksLikeMpak(head) || type == "application/vnd.mpak+zip" || type == "application/x-majestictab-song" -> "mpak"
      head.startsWith("%PDF") || type == "application/pdf" -> "pdf"
      head.startsWith("BCFZ") || head.startsWith("BCFS") -> "gpx"
      head.startsWith("FICHIER GUITAR PRO", 1) || type == "application/x-guitar-pro" -> "gp5"
      type == "text/plain" -> "txt"
      else -> return null
    }
    return "$name.$ext"
  }

  private fun showCannotOpen() {
    runOnUiThread {
      android.widget.Toast.makeText(this, "MajesticTab can't open this file", android.widget.Toast.LENGTH_LONG).show()
    }
  }

  // A .mpak has no magic number and no rule on entry order, so this only guesses a name from a leading manifest; the app
  // itself decides from the manifest.
  private fun looksLikeMpak(head: String): Boolean =
    head.startsWith("PK\u0003\u0004") && head.length >= 43 &&
      head.startsWith("manifest.json", 30)

  override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
    if (event.action == android.view.KeyEvent.ACTION_DOWN) {
      val keyName = when (event.keyCode) {
        android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> "MediaPlayPause"
        android.view.KeyEvent.KEYCODE_MEDIA_PLAY -> "MediaPlay"
        android.view.KeyEvent.KEYCODE_MEDIA_PAUSE -> "MediaPause"
        android.view.KeyEvent.KEYCODE_MENU -> "ContextMenu"
        else -> null
      }
      if (keyName != null && mainWebView != null) {
        val js = "window.dispatchEvent(new KeyboardEvent('keydown',{key:" +
          org.json.JSONObject.quote(keyName) + ",bubbles:true,cancelable:true}));"
        mainWebView?.evaluateJavascript(js, null)
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }
}
