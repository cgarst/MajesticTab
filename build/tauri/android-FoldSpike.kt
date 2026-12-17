package net.zathu.majestictab

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.util.Consumer
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy

// SPIKE, debuggable builds only (MainActivity starts it when the app is debuggable): an overlay that shows what a
// foldable really reports, to find out how to tell the Galaxy Z Fold 8 is half open. It lists, live and in logcat
// (tag FoldSpike): every hinge/fold/posture sensor and its values, what Jetpack WindowManager reports, the hidden
// device state manager (supported states and their properties, the current state, what an override request does),
// the displays, and what the web view itself reports (Device Posture, viewport segments). "Copy" puts it all on the
// clipboard. Remove this file and its lines in MainActivity.kt and build-tauri.mjs when the spike is done.
class FoldSpike(
  private val activity: Activity,
  private val root: FrameLayout,
  private val monitor: () -> FoldMonitor?,
  private val evalJs: (String, (String) -> Unit) -> Unit
) : SensorEventListener {
  private val tag = "FoldSpike"
  private val handler = Handler(Looper.getMainLooper())
  private val executor = ContextCompat.getMainExecutor(activity)
  private val fields = java.util.TreeMap<String, String>()
  private val events = ArrayDeque<String>()
  private var panel: LinearLayout? = null
  private var text: TextView? = null
  private var running = false
  private var dsm: Any? = null
  private var dsmCallback: Any? = null
  private val adapter = WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(activity))
  private val layoutListener = Consumer<WindowLayoutInfo> { info -> onLayout(info) }
  private val ticker = object : Runnable {
    override fun run() {
      if (!running) return
      pollDisplays()
      pollWeb()
      render()
      handler.postDelayed(this, 1000)
    }
  }

  fun start() {
    if (running) return
    running = true
    buildPanel()
    dumpSensors()
    adapter.addWindowLayoutInfoListener(activity, executor, layoutListener)
    dumpDeviceState()
    handler.post(ticker)
  }

  fun stop() {
    if (!running) return
    running = false
    handler.removeCallbacksAndMessages(null)
    adapter.removeWindowLayoutInfoListener(layoutListener)
    (activity.getSystemService(Activity.SENSOR_SERVICE) as? SensorManager)?.unregisterListener(this)
    val manager = dsm
    val cb = dsmCallback
    if (manager != null && cb != null) {
      try {
        manager.javaClass.methods.firstOrNull { it.name == "unregisterCallback" }?.invoke(manager, cb)
      } catch (_: Throwable) {}
    }
    dsmCallback = null
    panel?.let { root.removeView(it) }
    panel = null
  }

  private fun note(key: String, value: String) {
    if (fields[key] != value) {
      fields[key] = value
      Log.i(tag, "$key: $value")
    }
  }

  private fun event(line: String) {
    Log.i(tag, "event: $line")
    events.addFirst(line)
    while (events.size > 14) events.removeLast()
  }

  private fun why(t: Throwable): String {
    val c = if (t is InvocationTargetException) (t.targetException ?: t) else t
    return c.javaClass.simpleName + ": " + (c.message ?: "").take(160)
  }

  // ---- Sensors ----

  private fun dumpSensors() {
    val manager = activity.getSystemService(Activity.SENSOR_SERVICE) as? SensorManager ?: return
    val all = manager.getSensorList(Sensor.TYPE_ALL)
    Log.i(tag, "all sensors (${all.size}):")
    for (s in all) Log.i(tag, "  type=${s.type} '${s.stringType}' name='${s.name}' vendor='${s.vendor}'")
    val interesting = all.filter {
      val k = (it.stringType + " " + it.name).lowercase()
      it.type == Sensor.TYPE_HINGE_ANGLE || k.contains("hinge") || k.contains("fold") || k.contains("posture") ||
        k.contains("flex") || k.contains("angle")
    }
    note("sensors seen", "${all.size} total, ${interesting.size} fold-like: " + interesting.joinToString { "${it.name} (${it.stringType})" })
    for (s in interesting) manager.registerListener(this, s, SensorManager.SENSOR_DELAY_NORMAL)
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  override fun onSensorChanged(e: SensorEvent) {
    val v = e.values.joinToString(", ") { String.format("%.1f", it) }
    val key = "sensor ${e.sensor.name}"
    if (fields[key] != v) event("${e.sensor.name} = $v")
    note(key, v)
  }

  // ---- Jetpack WindowManager ----

  private fun onLayout(info: WindowLayoutInfo) {
    val line = if (info.displayFeatures.isEmpty()) "no display features" else info.displayFeatures.joinToString(" | ") { f ->
      if (f is FoldingFeature) "${f.javaClass.simpleName} state=${f.state} orient=${f.orientation} occlusion=${f.occlusionType} separating=${f.isSeparating} bounds=${f.bounds.toShortString()}"
      else "${f.javaClass.simpleName} bounds=${f.bounds.toShortString()}"
    }
    if (fields["jetpack layout"] != line) event("jetpack: $line")
    note("jetpack layout", line)
  }

  // ---- The hidden device state manager ----

  private fun dump(o: Any?): String {
    if (o == null) return "null"
    if (o is List<*>) return "[" + o.joinToString("; ") { dump(it) } + "]"
    if (o is IntArray) return o.joinToString(",", "[", "]")
    val parts = mutableListOf(o.toString())
    for (name in listOf("getIdentifier", "getName", "getSystemProperties", "getPhysicalProperties", "getProperties")) {
      try {
        val r = o.javaClass.getMethod(name).invoke(o)
        parts.add("$name=${if (r is Collection<*>) r.joinToString(",", "{", "}") else r}")
      } catch (_: Throwable) {}
    }
    return parts.joinToString(" ")
  }

  private fun dumpDeviceState() {
    val manager = activity.getSystemService("device_state")
    dsm = manager
    if (manager == null) {
      note("devicestate manager", "getSystemService(\"device_state\") returned null")
      return
    }
    note("devicestate manager", manager.javaClass.name)
    try {
      val names = manager.javaClass.methods.map { it.name }.distinct().sorted()
      note("devicestate public methods", names.joinToString(" "))
      val declared = manager.javaClass.declaredMethods.map { it.name }.distinct().sorted()
      note("devicestate declared methods", declared.joinToString(" "))
    } catch (t: Throwable) {
      note("devicestate methods", "failed: ${why(t)}")
    }
    for (name in listOf("getSupportedDeviceStates", "getSupportedStates", "getDeviceStateInfo")) {
      try {
        note("devicestate $name", dump(manager.javaClass.getMethod(name).invoke(manager)))
      } catch (t: Throwable) {
        note("devicestate $name", "failed: ${why(t)}")
      }
    }
    try {
      val stateClass = Class.forName("android.hardware.devicestate.DeviceState")
      val props = stateClass.fields.filter { it.name.startsWith("PROPERTY_") }.joinToString(" ") { "${it.name}=${runCatching { it.get(null) }.getOrNull()}" }
      note("DeviceState constants", props.ifEmpty { "none visible" })
    } catch (t: Throwable) {
      note("DeviceState constants", "failed: ${why(t)}")
    }
    // The current state, as the system reports it to any app that listens
    try {
      val cbClass = Class.forName("android.hardware.devicestate.DeviceStateManager\$DeviceStateCallback")
      val proxy = Proxy.newProxyInstance(cbClass.classLoader, arrayOf(cbClass)) { p, m, args ->
        when (m.name) {
          "toString" -> "FoldSpike callback"
          "hashCode" -> System.identityHashCode(p)
          "equals" -> p === args?.getOrNull(0)
          else -> {
            val d = args?.joinToString(", ") { dump(it) } ?: ""
            handler.post {
              note("devicestate last callback", "${m.name}($d)")
              event("devicestate ${m.name}($d)")
            }
            null
          }
        }
      }
      dsmCallback = proxy
      manager.javaClass.getMethod("registerCallback", java.util.concurrent.Executor::class.java, cbClass).invoke(manager, executor, proxy)
      note("devicestate registerCallback", "ok")
    } catch (t: Throwable) {
      note("devicestate registerCallback", "failed: ${why(t)}")
    }
  }

  // ---- Displays, window and the web view ----

  private fun pollDisplays() {
    val dm = activity.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
    if (dm != null) {
      note("displays", dm.displays.joinToString(" | ") { "#${it.displayId} '${it.name}' state=${it.state} ${it.width}x${it.height}" })
    }
    val c = activity.resources.configuration
    note("window", "${c.screenWidthDp}x${c.screenHeightDp}dp smallest=${c.smallestScreenWidthDp} density=${activity.resources.displayMetrics.density} orientation=${c.orientation} displayId=${activity.display?.displayId}")
    val m = monitor()
    note("FoldMonitor", m?.status() ?: "not started by the page")
  }

  private fun pollWeb() {
    evalJs(
      "JSON.stringify({devicePosture: (navigator.devicePosture||{}).type, folded: matchMedia('(device-posture: folded)').matches, " +
        "foldedOver: matchMedia('(device-posture: folded-over)').matches, hsegs: matchMedia('(horizontal-viewport-segments: 2)').matches, " +
        "vsegs: matchMedia('(vertical-viewport-segments: 2)').matches, pose: document.documentElement.dataset.foldPose, " +
        "w: innerWidth, h: innerHeight})"
    ) { r -> handler.post { note("web view", r) } }
  }

  // ---- The panel ----

  private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), activity.resources.displayMetrics).toInt()

  private fun fullText(): String {
    val sb = StringBuilder()
    for ((k, v) in fields) sb.append(k).append(": ").append(v).append('\n')
    sb.append("\nrecent events (newest first):\n")
    for (e in events) sb.append("  ").append(e).append('\n')
    return sb.toString()
  }

  private fun render() {
    text?.text = fullText()
  }

  private fun buildPanel() {
    val bar = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
    fun button(label: String, action: () -> Unit) = Button(activity).apply {
      this.text = label
      textSize = 10f
      isAllCaps = false
      setOnClickListener { action() }
      bar.addView(this, LinearLayout.LayoutParams(0, dp(40), 1f))
    }
    val body = TextView(activity).apply {
      setTextColor(Color.WHITE)
      typeface = Typeface.MONOSPACE
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 9f)
      setTextIsSelectable(true)
      setPadding(dp(6), dp(2), dp(6), dp(2))
    }
    text = body
    val scroll = ScrollView(activity).apply { addView(body) }
    val box = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(0xDD000000.toInt())
      addView(bar)
      addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
    }
    button("Copy") {
      val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
      cm.setPrimaryClip(ClipData.newPlainText("FoldSpike", fullText()))
      Log.i(tag, "---- copied ----\n" + fullText())
    }
    button("Try override") {
      val r = monitor()?.debugRequestHalfOpen() ?: "the page has not started the fold monitor"
      event("override: $r")
    }
    button("Release") {
      monitor()?.debugRelease()
      event("override released")
    }
    button("Hide") {
      val show = scroll.visibility != android.view.View.VISIBLE
      scroll.visibility = if (show) android.view.View.VISIBLE else android.view.View.GONE
      box.layoutParams = box.layoutParams.apply { height = if (show) dp(330) else FrameLayout.LayoutParams.WRAP_CONTENT }
    }
    panel = box
    root.addView(box, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, dp(330), Gravity.TOP))
  }
}
