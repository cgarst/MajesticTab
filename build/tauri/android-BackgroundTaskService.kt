package net.zathu.majestictab

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Keeps long-running work (sync, backup/restore, stem splitting, reading a library) alive when the user leaves the app or locks the
 * screen, and shows a determinate or indeterminate progress notification for each active task.
 */
class BackgroundTaskService : Service() {

  companion object {
    const val CHANNEL_PROGRESS = "majestictab_background_progress"
    const val CHANNEL_STATUS = "majestictab_background_status"

    private const val ACTION_BEGIN = "net.zathu.majestictab.bg.BEGIN"
    private const val ACTION_UPDATE = "net.zathu.majestictab.bg.UPDATE"
    private const val ACTION_END = "net.zathu.majestictab.bg.END"
    private const val ACTION_CANCEL = "net.zathu.majestictab.bg.CANCEL"

    private const val EXTRA_ID = "id"
    private const val EXTRA_KIND = "kind"
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_DETAIL = "detail"
    private const val EXTRA_PERCENT = "percent"
    private const val EXTRA_INDETERMINATE = "indeterminate"
    private const val EXTRA_CANCELLABLE = "cancellable"
    private const val EXTRA_OUTCOME = "outcome"
    private const val EXTRA_MESSAGE = "message"

    private const val THROTTLE_MS = 400L
    private const val WAKELOCK_TIMEOUT_MS = 30L * 60L * 1000L

    private val nextNotificationId = AtomicInteger(2100)

    fun begin(
      context: Context,
      id: String,
      kind: String,
      title: String,
      detail: String,
      indeterminate: Boolean,
      cancellable: Boolean
    ) {
      val intent = Intent(context, BackgroundTaskService::class.java).apply {
        action = ACTION_BEGIN
        putExtra(EXTRA_ID, id)
        putExtra(EXTRA_KIND, kind)
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_DETAIL, detail)
        putExtra(EXTRA_INDETERMINATE, indeterminate)
        putExtra(EXTRA_CANCELLABLE, cancellable)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }

    fun update(
      context: Context,
      id: String,
      title: String,
      detail: String,
      percent: Int,
      indeterminate: Boolean
    ) {
      val intent = Intent(context, BackgroundTaskService::class.java).apply {
        action = ACTION_UPDATE
        putExtra(EXTRA_ID, id)
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_DETAIL, detail)
        putExtra(EXTRA_PERCENT, percent)
        putExtra(EXTRA_INDETERMINATE, indeterminate)
      }
      try {
        context.startService(intent)
      } catch (_: IllegalStateException) {
        // Service not yet started or app in background without active foreground service
      }
    }

    fun end(context: Context, id: String, outcome: String, message: String) {
      val intent = Intent(context, BackgroundTaskService::class.java).apply {
        action = ACTION_END
        putExtra(EXTRA_ID, id)
        putExtra(EXTRA_OUTCOME, outcome)
        putExtra(EXTRA_MESSAGE, message)
      }
      try {
        context.startService(intent)
      } catch (_: IllegalStateException) {
        // Already stopped
      }
    }
  }

  private data class TaskInfo(
    val id: String,
    val kind: String,
    val notificationId: Int,
    var title: String,
    var detail: String,
    var percent: Int,
    var indeterminate: Boolean,
    var cancellable: Boolean,
    var lastPostedAt: Long = 0L,
    var lastPostedPercent: Int = -1,
    var lastPostedDetail: String = "",
    var lastPostedTitle: String = ""
  )

  private val tasks = ConcurrentHashMap<String, TaskInfo>()
  private var foregroundTaskId: String? = null
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onCreate() {
    super.onCreate()
    ensureChannels()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_BEGIN -> handleBegin(intent)
      ACTION_UPDATE -> handleUpdate(intent)
      ACTION_END -> handleEnd(intent)
      ACTION_CANCEL -> handleCancel(intent)
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    // Android 15+ foreground service time limit reached: cancel active tasks cleanly and stop.
    for (id in tasks.keys.toList()) {
      MainActivity.instance?.dispatchBackgroundTaskCancel(id)
    }
    tasks.clear()
    releaseWakeLock()
    stopForegroundCompat(removeNotification = true)
    stopSelf()
  }

  override fun onDestroy() {
    tasks.clear()
    releaseWakeLock()
    super.onDestroy()
  }

  private fun handleBegin(intent: Intent) {
    val id = intent.getStringExtra(EXTRA_ID)?.takeIf { it.isNotBlank() } ?: return
    val kind = intent.getStringExtra(EXTRA_KIND).orEmpty()
    val title = intent.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "Working" }
    val detail = intent.getStringExtra(EXTRA_DETAIL).orEmpty()
    val indeterminate = intent.getBooleanExtra(EXTRA_INDETERMINATE, true)
    val cancellable = intent.getBooleanExtra(EXTRA_CANCELLABLE, false)

    val existing = tasks[id]
    val info = if (existing != null) {
      existing.title = title
      existing.detail = detail
      existing.indeterminate = indeterminate
      existing.cancellable = cancellable
      existing
    } else {
      TaskInfo(
        id = id,
        kind = kind,
        notificationId = nextNotificationId.getAndIncrement(),
        title = title,
        detail = detail,
        percent = 0,
        indeterminate = indeterminate,
        cancellable = cancellable
      ).also { tasks[id] = it }
    }

    acquireWakeLock()
    val notification = buildProgressNotification(info)
    markPosted(info)
    if (foregroundTaskId == null || foregroundTaskId == id) {
      foregroundTaskId = id
      startForegroundCompat(info.notificationId, notification, info.kind)
    } else {
      notificationManager()?.notify(info.notificationId, notification)
    }
  }

  private fun handleUpdate(intent: Intent) {
    val id = intent.getStringExtra(EXTRA_ID) ?: return
    val info = tasks[id] ?: return
    val title = intent.getStringExtra(EXTRA_TITLE)
    val detail = intent.getStringExtra(EXTRA_DETAIL)
    val percent = intent.getIntExtra(EXTRA_PERCENT, info.percent).coerceIn(0, 100)
    val indeterminate = intent.getBooleanExtra(EXTRA_INDETERMINATE, info.indeterminate)

    if (!title.isNullOrBlank()) info.title = title
    if (detail != null) info.detail = detail
    info.percent = percent
    info.indeterminate = indeterminate

    val now = SystemClock.elapsedRealtime()
    val changedMeaningfully = info.title != info.lastPostedTitle ||
      info.detail != info.lastPostedDetail ||
      info.percent != info.lastPostedPercent
    if (!changedMeaningfully) return
    if (now - info.lastPostedAt < THROTTLE_MS && info.percent < 100) return

    val notification = buildProgressNotification(info)
    markPosted(info)
    notificationManager()?.notify(info.notificationId, notification)
  }

  private fun handleEnd(intent: Intent) {
    val id = intent.getStringExtra(EXTRA_ID) ?: return
    val outcome = intent.getStringExtra(EXTRA_OUTCOME).orEmpty()
    val message = intent.getStringExtra(EXTRA_MESSAGE).orEmpty()
    val finished = tasks.remove(id) ?: return

    val next = tasks.values.firstOrNull()
    if (next != null) {
      if (foregroundTaskId == id) {
        foregroundTaskId = next.id
        startForegroundCompat(next.notificationId, buildProgressNotification(next), next.kind)
      }
      notificationManager()?.cancel(finished.notificationId)
    } else {
      foregroundTaskId = null
      releaseWakeLock()
      stopForegroundCompat(removeNotification = true)
      notificationManager()?.cancel(finished.notificationId)
      stopSelf()
    }

    // If the user is away from the app and the task failed or finished with a summary message, post a one-shot notice.
    val appInBackground = MainActivity.instance?.isInForeground != true
    if (appInBackground && message.isNotBlank() && (outcome == "error" || outcome == "done")) {
      postStatusNotification(finished.notificationId + 1000, finished.title, message)
    }
  }

  private fun handleCancel(intent: Intent) {
    val id = intent.getStringExtra(EXTRA_ID) ?: return
    val info = tasks[id]
    if (info != null) {
      info.detail = "Cancelling…"
      info.indeterminate = true
      info.cancellable = false
      notificationManager()?.notify(info.notificationId, buildProgressNotification(info))
    }
    MainActivity.instance?.dispatchBackgroundTaskCancel(id)
  }

  private fun markPosted(info: TaskInfo) {
    info.lastPostedAt = SystemClock.elapsedRealtime()
    info.lastPostedPercent = info.percent
    info.lastPostedDetail = info.detail
    info.lastPostedTitle = info.title
  }

  private fun smallIconRes(): Int {
    // The themed-icon art at full size (generate-icons.mjs); the launcher layer itself is padded and looks small at 24dp.
    val stat = resources.getIdentifier("ic_stat_majestictab", "drawable", packageName)
    if (stat != 0) return stat
    val mono = resources.getIdentifier("ic_launcher_monochrome", "mipmap", packageName)
    if (mono != 0) return mono
    return applicationInfo.icon
  }

  private fun launchAppPendingIntent(): PendingIntent {
    val launch = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    return PendingIntent.getActivity(
      this,
      0,
      launch,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun buildProgressNotification(info: TaskInfo): Notification {
    val builder = NotificationCompat.Builder(this, CHANNEL_PROGRESS)
      .setSmallIcon(smallIconRes())
      .setContentTitle(info.title)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setContentIntent(launchAppPendingIntent())
      .setProgress(100, info.percent, info.indeterminate)

    if (info.detail.isNotBlank()) {
      builder.setContentText(info.detail)
    }
    if (!info.indeterminate) {
      builder.setSubText("${info.percent}%")
    }
    if (info.cancellable) {
      val cancelIntent = Intent(this, BackgroundTaskService::class.java).apply {
        action = ACTION_CANCEL
        putExtra(EXTRA_ID, info.id)
      }
      val cancelPending = PendingIntent.getService(
        this,
        info.notificationId,
        cancelIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      builder.addAction(0, "Cancel", cancelPending)
    }
    return builder.build()
  }

  private fun postStatusNotification(notificationId: Int, title: String, message: String) {
    val notification = NotificationCompat.Builder(this, CHANNEL_STATUS)
      .setSmallIcon(smallIconRes())
      .setContentTitle(title)
      .setContentText(message)
      .setAutoCancel(true)
      .setContentIntent(launchAppPendingIntent())
      .build()
    notificationManager()?.notify(notificationId, notification)
  }

  private fun startForegroundCompat(notificationId: Int, notification: Notification, kind: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM && kind == "split") {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING
      } else {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
      }
      startForeground(notificationId, notification, type)
    } else {
      startForeground(notificationId, notification)
    }
  }

  private fun stopForegroundCompat(removeNotification: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(if (removeNotification) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(removeNotification)
    }
  }

  private fun ensureChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = notificationManager() ?: return
    if (nm.getNotificationChannel(CHANNEL_PROGRESS) == null) {
      val progressChannel = NotificationChannel(
        CHANNEL_PROGRESS,
        "Background tasks",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Progress for library sync, backups, and stem splitting"
        setShowBadge(false)
      }
      nm.createNotificationChannel(progressChannel)
    }
    if (nm.getNotificationChannel(CHANNEL_STATUS) == null) {
      val statusChannel = NotificationChannel(
        CHANNEL_STATUS,
        "Task results",
        NotificationManager.IMPORTANCE_DEFAULT
      ).apply {
        description = "Completion and error notices for background tasks"
      }
      nm.createNotificationChannel(statusChannel)
    }
  }

  private fun notificationManager(): NotificationManager? =
    getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager

  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "majestictab:BackgroundTask").apply {
      setReferenceCounted(false)
      acquire(WAKELOCK_TIMEOUT_MS)
    }
  }

  private fun releaseWakeLock() {
    val wl = wakeLock ?: return
    wakeLock = null
    if (wl.isHeld) {
      try { wl.release() } catch (_: Exception) {}
    }
  }
}
