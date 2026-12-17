package net.zathu.majestictab

import android.app.Activity
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.util.Consumer
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo
import androidx.window.layout.WindowMetricsCalculator
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToInt

// The fold of a foldable Android phone, handed to the page (src/foldState.js) in the same shape the iPhone Duo plugin
// sends: { type: 'fold', pose, hinge, angle, x, y, w, h, winW, winH }, frames in CSS pixels. The pose comes from the
// fold's state and direction, never from a device name:
//   none      no fold in this window
//   flat      a fold that is open flat (or whose half-open posture does not split this window)
//   tabletop  half open, the crease across the window (content above, controls below)
//   book      half open, the crease up and down
//
// Most foldables report the half-open state through Jetpack WindowManager. Some do not: the Galaxy Z Fold 8 holds the
// system in "fully open" at any angle past closed, and its hinge sensor reads only 0 (closed), 90 (anywhere between)
// or 180 (open). For those, when the sensor reads 90 while the system still says open, this asks the system for the
// half-open device state (an override that lasts while the hinge stays at 90 and the app is in front), which is what
// makes the system report Flex mode. It does nothing in every other case (opening up from closed, a tent or stand
// posture) and leaves it to the system, because an app cannot tell those from a fold-down there.
//
// The device state manager is not in the public SDK, so the override is reached by reflection and every step can fail
// quietly: where it does, the page just keeps the normal layout.
class FoldMonitor(
  private val activity: Activity,
  private val deliver: (String) -> Unit
) : SensorEventListener {
  private val executor = ContextCompat.getMainExecutor(activity)
  private val adapter = WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(activity))
  private val layoutListener = Consumer<WindowLayoutInfo> { info -> onLayout(info) }
  private var listening = false
  private var resumed = false
  private var sensorOn = false
  private var feature: FoldingFeature? = null
  private var lastKey = ""
  private var lastJson = ""
  private var hingeAngle = -1f
  private var overrideActive = false
  private var overrideBroken = false
  private var lastResult = "no attempt yet"

  // The page asks for the fold; it hears the current state again if it asks twice (a reload).
  fun start() {
    lastKey = ""
    if (!listening) {
      listening = true
      adapter.addWindowLayoutInfoListener(activity, executor, layoutListener)
    } else if (lastJson.isNotEmpty()) {
      deliver(lastJson)
    }
    if (resumed) startSensor()
  }

  fun stop() {
    if (listening) {
      listening = false
      adapter.removeWindowLayoutInfoListener(layoutListener)
    }
    stopSensor()
  }

  fun resume() {
    resumed = true
    if (listening) startSensor()
  }

  fun pause() {
    resumed = false
    stopSensor()
  }

  private fun onLayout(info: WindowLayoutInfo) {
    feature = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
    emit()
  }

  private fun emit() {
    val density = activity.resources.displayMetrics.density
    val window = WindowMetricsCalculator.getOrCreate().computeCurrentWindowMetrics(activity).bounds
    val f = feature
    var pose = "none"
    var hinge = "unknown"
    var x = 0
    var y = 0
    var w = 0
    var h = 0
    if (f != null) {
      val b = f.bounds
      x = (b.left / density).roundToInt()
      y = (b.top / density).roundToInt()
      w = (b.width() / density).roundToInt()
      h = (b.height() / density).roundToInt()
      if (f.state == FoldingFeature.State.HALF_OPENED) {
        hinge = "partial"
        pose = if (f.orientation == FoldingFeature.Orientation.HORIZONTAL) "tabletop" else "book"
      } else {
        hinge = "open"
        pose = "flat"
      }
    }
    val winW = (window.width() / density).roundToInt()
    val winH = (window.height() / density).roundToInt()
    // A repeat is not sent, and a hinge angle change alone is not worth a message
    val key = listOf(pose, hinge, x, y, w, h, winW, winH).joinToString(",")
    if (key == lastKey) return
    lastKey = key
    val json = JSONObject()
      .put("type", "fold").put("pose", pose).put("hinge", hinge)
      .put("angle", if (hingeAngle >= 0f) hingeAngle.roundToInt() else -1)
      .put("x", x).put("y", y).put("w", w).put("h", h)
      .put("winW", winW).put("winH", winH)
      .toString()
    lastJson = json
    deliver(json)
  }

  // ---- The hinge sensor, for devices that never report half open ----

  private fun startSensor() {
    if (sensorOn || android.os.Build.VERSION.SDK_INT < 30) return
    val manager = activity.getSystemService(Activity.SENSOR_SERVICE) as? SensorManager ?: return
    val sensor = manager.getDefaultSensor(Sensor.TYPE_HINGE_ANGLE) ?: return
    sensorOn = manager.registerListener(this, sensor, SensorManager.SENSOR_DELAY_NORMAL)
  }

  private fun stopSensor() {
    if (sensorOn) {
      (activity.getSystemService(Activity.SENSOR_SERVICE) as? SensorManager)?.unregisterListener(this)
      sensorOn = false
    }
    releaseOverride()
    hingeAngle = -1f
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  override fun onSensorChanged(event: SensorEvent) {
    hingeAngle = event.values[0]
    if (abs(hingeAngle - 90f) <= 1f) {
      // Just folded down from open: the system still says fully open. Anything else is the system's to decide.
      if (!overrideActive && feature?.state == FoldingFeature.State.FLAT) requestHalfOpen()
    } else {
      releaseOverride()
    }
  }

  private fun deviceStateManager(): Any? = activity.getSystemService("device_state")

  // For the debug overlay (FoldSpike)
  fun status(): String =
    "feature=${feature?.let { "${it.state}/${it.orientation}" }} hinge=$hingeAngle sensorOn=$sensorOn active=$overrideActive broken=$overrideBroken last=$lastResult"

  fun debugRequestHalfOpen(): String {
    overrideBroken = false
    overrideActive = false
    requestHalfOpen()
    return lastResult
  }

  fun debugRelease() = releaseOverride()

  private fun why(t: Throwable): String {
    val c = if (t is java.lang.reflect.InvocationTargetException) (t.targetException ?: t) else t
    return c.javaClass.simpleName + ": " + (c.message ?: "").take(200)
  }

  private fun requestHalfOpen() {
    if (overrideBroken) return
    try {
      val manager = deviceStateManager() ?: run { overrideBroken = true; lastResult = "no device_state service"; return }
      val stateClass = Class.forName("android.hardware.devicestate.DeviceState")
      val halfOpen = stateClass.getField("PROPERTY_FOLDABLE_HARDWARE_CONFIGURATION_FOLD_IN_HALF_OPEN").getInt(null)
      val supported = manager.javaClass.getMethod("getSupportedDeviceStates").invoke(manager) as List<*>
      val hasProperty = stateClass.getMethod("hasProperty", Int::class.javaPrimitiveType)
      val identifier = stateClass.getMethod("getIdentifier")
      val id = supported.firstOrNull { it != null && hasProperty.invoke(it, halfOpen) as Boolean }
        ?.let { identifier.invoke(it) as Int }
        ?: run { overrideBroken = true; lastResult = "no supported state has the half-open property"; return }
      val requestClass = Class.forName("android.hardware.devicestate.DeviceStateRequest")
      val callbackClass = Class.forName("android.hardware.devicestate.DeviceStateRequest\$Callback")
      val builder = requestClass.getMethod("newBuilder", Int::class.javaPrimitiveType).invoke(null, id)
      // Ends by itself if the app is no longer in front
      runCatching {
        val flag = requestClass.getField("FLAG_CANCEL_WHEN_REQUESTER_NOT_ON_TOP").getInt(null)
        builder.javaClass.getMethod("setFlags", Int::class.javaPrimitiveType).invoke(builder, flag)
      }
      val request = builder.javaClass.getMethod("build").invoke(builder)
      manager.javaClass.getMethod("requestState", requestClass, java.util.concurrent.Executor::class.java, callbackClass)
        .invoke(manager, request, executor, null)
      overrideActive = true
      lastResult = "requested state $id"
    } catch (t: Throwable) {
      overrideBroken = true
      lastResult = "failed: ${why(t)}"
      Log.w("FoldMonitor", "half-open override unavailable: $t")
    }
  }

  private fun releaseOverride() {
    if (!overrideActive) return
    overrideActive = false
    try {
      val manager = deviceStateManager() ?: return
      manager.javaClass.getMethod("cancelStateRequest").invoke(manager)
    } catch (t: Throwable) {
      Log.w("FoldMonitor", "could not release the half-open override: $t")
    }
  }
}
