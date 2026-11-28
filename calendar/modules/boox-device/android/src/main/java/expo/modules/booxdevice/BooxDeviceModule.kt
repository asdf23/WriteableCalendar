package expo.modules.booxdevice

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Log
import com.onyx.android.sdk.api.device.epd.EpdController
import expo.modules.kotlin.Promise
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.lsposed.hiddenapibypass.HiddenApiBypass
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal val isBoox = listOf(Build.MANUFACTURER, Build.BRAND).any { brand ->
  brand.contains("onyx", ignoreCase = true) || brand.contains("boox", ignoreCase = true)
}

// The Onyx SDK resolves these firmware interfaces on its first EpdController call.
private val onyxDisplayAccess by lazy {
  Build.VERSION.SDK_INT < Build.VERSION_CODES.P || HiddenApiBypass.addHiddenApiExemptions(
    "Landroid/onyx/ViewUpdateHelper;",
    "Landroid/onyx/hardware/DeviceController;",
    "Landroid/view/View;->invalidate(I)V",
    "Landroid/view/View;->invalidate(IIIII)V",
    "Landroid/view/View;->postInvalidate(I)V"
  )
}

internal fun prepareOnyxDisplay() {
  if (!onyxDisplayAccess) Log.w("BooxPenTest", "Could not enable the Onyx display interfaces")
}

class BooxDeviceModule : Module() {
  private val incomingFiles = ArrayDeque<Uri>()
  private var initialIntentRead = false
  private lateinit var saveCalendar: AppContextActivityResultLauncher<String, Uri?>
  private val inkStore get() = MonthInkStore.get(checkNotNull(appContext.reactContext))

  override fun definition() = ModuleDefinition {
    Name("BooxDevice")
    Events("onCalendarReceived", "onCalendarWriting")

    RegisterActivityContracts {
      saveCalendar = registerForActivityResult(SaveCalendarContract())
    }

    Function("newCalendarId") { UUID.randomUUID().toString() }

    AsyncFunction("setInkEditingLocked") { locked: Boolean ->
      inkStore.lockEditing(locked)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("readCalendarInk") { id: String, promise: Promise ->
      inkStore.readDocument(id) { result ->
        result.onSuccess { promise.resolve(it) }.onFailure { promise.reject("ERR_READ_INK", "Could not read handwriting.", it) }
      }
    }

    AsyncFunction("readCalendarStrokeIds") { id: String, promise: Promise ->
      inkStore.readStrokeIds(id) { result ->
        result.onSuccess { promise.resolve(it) }.onFailure { promise.reject("ERR_READ_INK_IDS", "Could not read handwriting identities.", it) }
      }
    }

    AsyncFunction("importCalendarInk") { id: String, ink: String, reconcileOrder: Boolean, promise: Promise ->
      inkStore.importDocument(id, ink, reconcileOrder) { result ->
        result.onSuccess { promise.resolve(null) }.onFailure { promise.reject("ERR_IMPORT_INK", "Could not import handwriting.", it) }
      }
    }

    AsyncFunction("saveCalendarCopy") Coroutine { name: String, text: String ->
      val uri = saveCalendar.launch(name) ?: return@Coroutine false
      sendEvent("onCalendarWriting", emptyMap<String, Any>())
      val resolver = checkNotNull(appContext.reactContext).contentResolver
      withContext(Dispatchers.IO) {
        checkNotNull(resolver.openOutputStream(uri, "wt")) { "Could not write the calendar file." }
          .bufferedWriter(Charsets.UTF_8).use { it.write(text) }
      }
      true
    }

    OnNewIntent { intent ->
      getCalendarUri(intent)?.let {
        incomingFiles.addLast(it)
        sendEvent("onCalendarReceived", emptyMap<String, Any>())
      }
    }

    Function("takeIncomingCalendar") {
      if (!initialIntentRead) {
        initialIntentRead = true
        getCalendarUri(appContext.currentActivity?.intent)?.let { incomingFiles.addFirst(it) }
      }
      incomingFiles.removeFirstOrNull()?.toString()
    }

    AsyncFunction("readIncomingCalendar") { value: String ->
      val uri = Uri.parse(value)
      check(uri.scheme == "content") { "Share a calendar file from a file manager." }
      val resolver = checkNotNull(appContext.reactContext).contentResolver
      val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
      } ?: "Shared calendar.ics"
      val text = checkNotNull(resolver.openInputStream(uri)) { "Could not open the shared file." }
        .bufferedReader(Charsets.UTF_8).use { reader ->
          val text = StringBuilder()
          val chunk = CharArray(8192)
          while (true) {
            val count = reader.read(chunk)
            if (count < 0) break
            check(text.length + count <= 16 * 1024 * 1024) { "This calendar file is too large." }
            text.append(chunk, 0, count)
          }
          text.toString()
        }
      mapOf("name" to name, "text" to text)
    }

    Function("getDeviceInfo") {
      mapOf(
        "manufacturer" to Build.MANUFACTURER,
        "brand" to Build.BRAND,
        "model" to Build.MODEL,
        "androidVersion" to Build.VERSION.RELEASE,
        "isBoox" to isBoox
      )
    }

    AsyncFunction("getMaxTouchPressure") {
      runOnBoox {
        prepareOnyxDisplay()
        EpdController.getMaxTouchPressure().toDouble()
      }
    }.runOnQueue(Queues.MAIN)

    View(BooxPenView::class) {
      Events("onPenStatus", "onStroke", "onViewportChange", "onHistoryChanged", "onInkChanged")
      Prop("eraseMode") { view: BooxPenView, value: Boolean -> view.setEraseMode(value) }
      Prop("historyLocked") { view: BooxPenView, value: Boolean -> view.setHistoryLocked(value) }
      Prop("undoCount") { view: BooxPenView, value: Int -> view.setUndoCount(value) }
      Prop("redoCount") { view: BooxPenView, value: Int -> view.setRedoCount(value) }
      Prop("renderMode") { view: BooxPenView, mode: String -> view.setRenderMode(mode) }
      Prop("clearCount") { view: BooxPenView, count: Int -> view.setClearCount(count) }
      Prop("pageKey") { view: BooxPenView, key: String -> view.setPageKey(key) }
      Prop("inkRevision") { view: BooxPenView, revision: Int -> view.setInkRevision(revision) }
      Prop("viewport") { view: BooxPenView, values: List<Double> -> view.setViewport(values) }
      Prop("pinchZoomLimit") { view: BooxPenView, limit: Double -> view.setPinchZoomLimit(limit) }
    }
  }

  @Suppress("DEPRECATION")
  private fun getCalendarUri(intent: Intent?): Uri? {
    val uri = when (intent?.action) {
      Intent.ACTION_VIEW -> intent.data
      Intent.ACTION_SEND -> intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM) ?: intent.clipData?.getItemAt(0)?.uri
      else -> null
    }
    return uri?.takeIf { it.scheme == "content" }
  }

  private fun <T> runOnBoox(operation: () -> T): T {
    check(isBoox) { "This test requires a BOOX Android device." }
    try {
      return operation()
    } catch (error: LinkageError) {
      throw IllegalStateException("The BOOX SDK is unavailable on this firmware: ${error.message}", error)
    }
  }
}
