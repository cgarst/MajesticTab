// StemService.kt, copied into the generated project by build/build-tauri.mjs on channels that split stems.
package net.zathu.majestictab

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import android.os.Process
import android.util.Log
import androidx.annotation.Keep
import kotlin.concurrent.thread

/**
 * Splits one recording into stems in a process of its own (see the manifest), which ends when the service is let go. The
 * model takes gigabytes, so running out of memory ends this process and leaves the app. The work is the app's own
 * library (src/stem_split.rs), which writes how it goes into a file the app reads.
 */
@Keep
class StemService : Service() {
    private var started = false

    private external fun split(device: String, model: String, dir: String, cache: String, heard: String)

    override fun onBind(intent: Intent): IBinder {
        val args = listOf("device", "model", "dir", "cache", "heard").map { intent.getStringExtra(it).orEmpty() }
        if (!started) {
            started = true
            thread {
                try {
                    System.loadLibrary("majestictab_lib")
                    split(args[0], args[1], args[2], args[3], args[4])
                } catch (e: Throwable) {
                    Log.e("StemService", "could not split", e)
                    Process.killProcess(Process.myPid())
                }
            }
        }
        return Binder()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        Process.killProcess(Process.myPid())
        return false
    }
}
