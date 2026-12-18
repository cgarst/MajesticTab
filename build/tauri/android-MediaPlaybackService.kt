package net.zathu.majestictab

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import java.net.HttpURLConnection
import java.net.URL

/**
 * The Android counterpart of the iOS lock screen entry: a media session and a media notification for whatever sound the
 * page is playing (the Synth, the Original audio, a stem set). The page owns the sound; this service only describes it
 * (title, artist, cover, bar, times) and sends the buttons back to the page (MainActivity.dispatchMediaAction), which
 * presses the same play button as the reader. The entry exists only while the page says a sound is playing or has
 * just paused; the page calls stop() when it lets go.
 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
class MediaPlaybackService : Service() {

  companion object {
    const val CHANNEL_MEDIA = "majestictab_media_playback"
    private const val NOTIFICATION_ID = 2090
    private const val WAKELOCK_TIMEOUT_MS = 6L * 60L * 60L * 1000L
    private const val SEEK_STEP_MS = 10_000L

    private const val ACTION_UPDATE = "net.zathu.majestictab.media.UPDATE"
    private const val ACTION_STOP = "net.zathu.majestictab.media.STOP"
    private const val ACTION_PLAY = "net.zathu.majestictab.media.PLAY"
    private const val ACTION_PAUSE = "net.zathu.majestictab.media.PAUSE"
    private const val ACTION_BACK = "net.zathu.majestictab.media.BACK"
    private const val ACTION_FORWARD = "net.zathu.majestictab.media.FORWARD"

    private const val EXTRA_TITLE = "title"
    private const val EXTRA_ARTIST = "artist"
    private const val EXTRA_ALBUM = "album"
    private const val EXTRA_COVER = "cover"
    private const val EXTRA_PLAYING = "playing"
    private const val EXTRA_POSITION = "position"
    private const val EXTRA_DURATION = "duration"
    private const val EXTRA_RATE = "rate"

    @Volatile private var instance: MediaPlaybackService? = null

    /** True while the entry shows a sound playing: MainActivity keeps the WebView running then. */
    @Volatile var playing = false
      private set

    private class Info(
      val title: String,
      val artist: String,
      val album: String,
      val cover: String,
      val playing: Boolean,
      val positionMs: Long,
      val durationMs: Long,
      val rate: Float
    )

    fun update(
      context: Context,
      title: String,
      artist: String,
      album: String,
      cover: String,
      playing: Boolean,
      positionMs: Long,
      durationMs: Long,
      rate: Float
    ) {
      val info = Info(title, artist, album, cover, playing, positionMs, durationMs, rate)
      val running = instance
      if (running != null) {
        running.handler.post { running.apply(info) }
        return
      }
      val intent = Intent(context, MediaPlaybackService::class.java).apply {
        action = ACTION_UPDATE
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_ARTIST, artist)
        putExtra(EXTRA_ALBUM, album)
        putExtra(EXTRA_COVER, cover)
        putExtra(EXTRA_PLAYING, playing)
        putExtra(EXTRA_POSITION, positionMs)
        putExtra(EXTRA_DURATION, durationMs)
        putExtra(EXTRA_RATE, rate)
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
        else context.startService(intent)
      } catch (e: Exception) {
        // Android refuses to start a foreground service from the background; the sound still plays, only the entry is missing.
        android.util.Log.w("MajesticTab", "Media entry not started", e)
      }
    }

    fun stop(context: Context) {
      playing = false
      val running = instance ?: return
      running.handler.post { running.release() }
    }
  }

  private val handler = Handler(Looper.getMainLooper())
  private var session: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var info: Info? = null
  private var coverUrl = ""
  private var coverBitmap: Bitmap? = null
  private var coverLoading = ""
  private var foreground = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    ensureChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_UPDATE -> {
        apply(
          Info(
            intent.getStringExtra(EXTRA_TITLE) ?: "MajesticTab",
            intent.getStringExtra(EXTRA_ARTIST) ?: "",
            intent.getStringExtra(EXTRA_ALBUM) ?: "",
            intent.getStringExtra(EXTRA_COVER) ?: "",
            intent.getBooleanExtra(EXTRA_PLAYING, false),
            intent.getLongExtra(EXTRA_POSITION, 0L),
            intent.getLongExtra(EXTRA_DURATION, 0L),
            intent.getFloatExtra(EXTRA_RATE, 1f)
          )
        )
      }
      ACTION_PLAY -> playPressed()
      ACTION_PAUSE -> MainActivity.instance?.dispatchMediaAction("pause", 0.0)
      ACTION_BACK -> MainActivity.instance?.dispatchMediaAction("seekBy", -SEEK_STEP_MS / 1000.0)
      ACTION_FORWARD -> MainActivity.instance?.dispatchMediaAction("seekBy", SEEK_STEP_MS / 1000.0)
      ACTION_STOP -> release()
      else -> if (!foreground) {
        // Restarted by the system with nothing to show, or started without an update: do not hold a foreground slot.
        stopSelf()
      }
    }
    return START_NOT_STICKY
  }

  // Swiped away from the recent apps: the page is gone, so is the entry.
  override fun onTaskRemoved(rootIntent: Intent?) {
    release()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    if (instance == this) instance = null
    playing = false
    releaseWakeLock()
    session?.release()
    session = null
    super.onDestroy()
  }

  private fun apply(next: Info) {
    info = next
    playing = next.playing
    val s = ensureSession()
    if (next.cover != coverUrl) {
      coverUrl = next.cover
      coverBitmap = null
      loadCover(next.cover)
    }
    publishMetadata(s, next)
    s.setPlaybackState(playbackState(next))
    s.isActive = true
    postNotification(next, s)
    if (next.playing) acquireWakeLock() else releaseWakeLock()
  }

  private fun ensureSession(): MediaSession {
    session?.let { return it }
    val s = MediaSession(this, "MajesticTab")
    s.setCallback(object : MediaSession.Callback() {
      override fun onPlay() { handler.post { playPressed() } }
      override fun onPause() { MainActivity.instance?.dispatchMediaAction("pause", 0.0) }
      override fun onStop() { MainActivity.instance?.dispatchMediaAction("pause", 0.0) }
      override fun onSeekTo(pos: Long) { MainActivity.instance?.dispatchMediaAction("seekTo", pos / 1000.0) }
      override fun onRewind() { MainActivity.instance?.dispatchMediaAction("seekBy", -SEEK_STEP_MS / 1000.0) }
      override fun onFastForward() { MainActivity.instance?.dispatchMediaAction("seekBy", SEEK_STEP_MS / 1000.0) }
      override fun onSkipToPrevious() { MainActivity.instance?.dispatchMediaAction("seekBy", -SEEK_STEP_MS / 1000.0) }
      override fun onSkipToNext() { MainActivity.instance?.dispatchMediaAction("seekBy", SEEK_STEP_MS / 1000.0) }
      override fun onCustomAction(action: String, extras: android.os.Bundle?) {
        when (action) {
          ACTION_BACK -> MainActivity.instance?.dispatchMediaAction("seekBy", -SEEK_STEP_MS / 1000.0)
          ACTION_FORWARD -> MainActivity.instance?.dispatchMediaAction("seekBy", SEEK_STEP_MS / 1000.0)
        }
      }
    })
    s.setSessionActivity(launchAppPendingIntent())
    session = s
    return s
  }

  private fun publishMetadata(s: MediaSession, i: Info) {
    val b = MediaMetadata.Builder()
      .putString(MediaMetadata.METADATA_KEY_TITLE, i.title)
      .putString(MediaMetadata.METADATA_KEY_ARTIST, i.artist)
      .putString(MediaMetadata.METADATA_KEY_ALBUM, i.album)
      .putLong(MediaMetadata.METADATA_KEY_DURATION, if (i.durationMs > 0) i.durationMs else -1L)
    coverBitmap?.let { b.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
    s.setMetadata(b.build())
  }

  private fun playbackState(i: Info): PlaybackState {
    val actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
      PlaybackState.ACTION_SEEK_TO or PlaybackState.ACTION_REWIND or PlaybackState.ACTION_FAST_FORWARD or
      PlaybackState.ACTION_STOP
    return PlaybackState.Builder()
      .setActions(actions)
      .setState(
        if (i.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
        i.positionMs,
        if (i.playing) i.rate else 0f,
        SystemClock.elapsedRealtime()
      )
      .addCustomAction(
        PlaybackState.CustomAction.Builder(ACTION_BACK, "Back 10 seconds", android.R.drawable.ic_media_rew).build()
      )
      .addCustomAction(
        PlaybackState.CustomAction.Builder(ACTION_FORWARD, "Forward 10 seconds", android.R.drawable.ic_media_ff).build()
      )
      .build()
  }

  private fun postNotification(i: Info, s: MediaSession) {
    val builder = Notification.Builder(this, CHANNEL_MEDIA)
      .setSmallIcon(smallIconRes())
      .setContentTitle(i.title)
      .setContentText(i.artist.ifBlank { i.album })
      .setContentIntent(launchAppPendingIntent())
      .setDeleteIntent(servicePendingIntent(ACTION_STOP))
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setOngoing(i.playing)
      .setCategory(Notification.CATEGORY_TRANSPORT)
    coverBitmap?.let { builder.setLargeIcon(it) }
    builder.addAction(
      Notification.Action.Builder(
        android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_media_rew),
        "Back 10 seconds",
        servicePendingIntent(ACTION_BACK)
      ).build()
    )
    if (i.playing) {
      builder.addAction(
        Notification.Action.Builder(
          android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_media_pause),
          "Pause",
          servicePendingIntent(ACTION_PAUSE)
        ).build()
      )
    } else {
      builder.addAction(
        Notification.Action.Builder(
          android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_media_play),
          "Play",
          servicePendingIntent(ACTION_PLAY)
        ).build()
      )
    }
    builder.addAction(
      Notification.Action.Builder(
        android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_media_ff),
        "Forward 10 seconds",
        servicePendingIntent(ACTION_FORWARD)
      ).build()
    )
    builder.setStyle(Notification.MediaStyle().setMediaSession(s.sessionToken).setShowActionsInCompactView(0, 1, 2))
    val notification = builder.build()

    if (i.playing) {
      if (!foreground) startForegroundCompat(notification) else notificationManager()?.notify(NOTIFICATION_ID, notification)
    } else {
      // Paused: the entry stays so Play works and it can be swiped away, but the service no longer holds the app up.
      // (A service that was never in the foreground still has to enter it once, then it is let go.)
      if (!foreground) startForegroundCompat(notification)
      stopForeground(STOP_FOREGROUND_DETACH)
      foreground = false
      notificationManager()?.notify(NOTIFICATION_ID, notification)
    }
  }

  // Play pressed on the entry while the service is out of the foreground: it goes back in right away, while the press
  // still lets Android start a foreground service from the background, and the page's own update corrects the position.
  private fun playPressed() {
    info?.let { if (!it.playing) apply(Info(it.title, it.artist, it.album, it.cover, true, it.positionMs, it.durationMs, it.rate)) }
    MainActivity.instance?.dispatchMediaAction("play", 0.0)
  }

  private fun startForegroundCompat(notification: Notification) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      foreground = true
    } catch (e: Exception) {
      // The system refused (the app is in the background): show the entry as an ordinary notification.
      android.util.Log.w("MajesticTab", "Media entry could not go foreground", e)
      notificationManager()?.notify(NOTIFICATION_ID, notification)
    }
  }

  private fun release() {
    playing = false
    releaseWakeLock()
    stopForeground(STOP_FOREGROUND_REMOVE)
    foreground = false
    notificationManager()?.cancel(NOTIFICATION_ID)
    session?.isActive = false
    stopSelf()
  }

  // The cover is a web or data address; it is fetched off the main thread and the entry is redrawn when it arrives.
  private fun loadCover(url: String) {
    if (url.isBlank()) return
    coverLoading = url
    Thread {
      val bitmap = try {
        when {
          url.startsWith("data:") -> {
            val comma = url.indexOf(',')
            val bytes = if (comma > 0 && url.substring(0, comma).contains("base64")) {
              Base64.decode(url.substring(comma + 1), Base64.DEFAULT)
            } else {
              java.net.URLDecoder.decode(url.substring(comma + 1), "UTF-8").toByteArray()
            }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
          }
          url.startsWith("https:") || url.startsWith("http:") -> {
            val connection = URL(url).openConnection() as HttpURLConnection
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            connection.instanceFollowRedirects = true
            try {
              connection.inputStream.use { BitmapFactory.decodeStream(it) }
            } finally {
              connection.disconnect()
            }
          }
          else -> null
        }
      } catch (e: Exception) {
        null
      }
      handler.post {
        if (bitmap == null || coverLoading != url || coverUrl != url) return@post
        coverBitmap = scaled(bitmap)
        val current = info ?: return@post
        val s = session ?: return@post
        publishMetadata(s, current)
        postNotification(current, s)
      }
    }.start()
  }

  private fun scaled(bitmap: Bitmap): Bitmap {
    val longest = maxOf(bitmap.width, bitmap.height)
    if (longest <= 512) return bitmap
    val factor = 512f / longest
    return Bitmap.createScaledBitmap(bitmap, (bitmap.width * factor).toInt(), (bitmap.height * factor).toInt(), true)
  }

  private fun smallIconRes(): Int {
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
    return PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  private fun servicePendingIntent(action: String): PendingIntent {
    val intent = Intent(this, MediaPlaybackService::class.java).apply { this.action = action }
    return PendingIntent.getService(this, action.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  private fun ensureChannel() {
    val nm = notificationManager() ?: return
    if (nm.getNotificationChannel(CHANNEL_MEDIA) == null) {
      val channel = NotificationChannel(CHANNEL_MEDIA, "Playback", NotificationManager.IMPORTANCE_LOW).apply {
        description = "The song that is playing, with play, pause and seek buttons"
        setShowBadge(false)
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      }
      nm.createNotificationChannel(channel)
    }
  }

  private fun notificationManager(): NotificationManager? =
    getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager

  // Keeps the processor running with the screen off while a sound plays.
  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "majestictab:MediaPlayback").apply {
      setReferenceCounted(false)
      acquire(WAKELOCK_TIMEOUT_MS)
    }
  }

  private fun releaseWakeLock() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
  }
}
