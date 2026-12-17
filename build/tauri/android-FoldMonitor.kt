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
// Most foldables report the half-open state through Jetpack WindowManager. The Galaxy Z Fold 8 does not: its system
// state stays OPENED (Jetpack: FLAT) at any angle past closed, and its hinge sensor reads only 0 (closed), 90 (anywhere
// in between) or 180 (open). Measured on the device: the half-open device state exists but is not app accessible, so an
// app cannot ask the system for it. So when the sensor reads 90 while Jetpack still says FLAT, this reports half open
// itself, with the crease line Jetpack gives (it follows the rotation). Opening up from closed passes 90 for a moment,
// which the page's settle time absorbs.
class FoldMonitor(
  private val activity: Activity,
  // Where the page sits in the window, in pixels: left, top, width, height. The fold's bounds are in window
  // coordinates and the page starts below the status bar, so the crease is moved by that offset.
  private val pageBox: () -> IntArray?,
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
    val box = pageBox()
    val offX = box?.get(0) ?: 0
    val offY = box?.get(1) ?: 0
    var pose = "none"
    var hinge = "unknown"
    var x = 0
    var y = 0
    var w = 0
    var h = 0
    if (f != null) {
      val b = f.bounds
      x = ((b.left - offX) / density).roundToInt()
      y = ((b.top - offY) / density).roundToInt()
      w = (b.width() / density).roundToInt()
      h = (b.height() / density).roundToInt()
      if (f.state == FoldingFeature.State.HALF_OPENED || (f.state == FoldingFeature.State.FLAT && atNinety())) {
        hinge = "partial"
        pose = if (f.orientation == FoldingFeature.Orientation.HORIZONTAL) "tabletop" else "book"
      } else {
        hinge = "open"
        pose = "flat"
      }
    }
    val winW = ((box?.get(2) ?: window.width()) / density).roundToInt()
    val winH = ((box?.get(3) ?: window.height()) / density).roundToInt()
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
    hingeAngle = -1f
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  private fun atNinety() = abs(hingeAngle - 90f) <= 1f

  override fun onSensorChanged(event: SensorEvent) {
    hingeAngle = event.values[0]
    emit()
  }

  // For the debug overlay (FoldSpike)
  fun status(): String = "feature=${feature?.let { "${it.state}/${it.orientation}" }} hinge=$hingeAngle sensorOn=$sensorOn"
}
