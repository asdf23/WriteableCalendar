package expo.modules.booxdevice

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.MotionEvent
import android.view.ViewConfiguration
import com.onyx.android.sdk.api.device.epd.EpdController
import com.onyx.android.sdk.data.note.TouchPoint
import com.onyx.android.sdk.pen.RawInputCallback
import com.onyx.android.sdk.pen.TouchHelper
import com.onyx.android.sdk.pen.data.TouchPointList
import com.onyx.android.sdk.rx.RxBaseAction
import com.onyx.android.sdk.utils.ResManager
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.UUID
import kotlin.math.abs
import kotlin.math.hypot

internal data class PenSample(val x: Float, val y: Float, val pressure: Float, val time: Long) {
  fun forJavaScript() = mapOf("x" to x, "y" to y, "pressure" to pressure, "time" to time.toDouble())
}

internal data class InkStroke(val tool: String, val samples: List<PenSample>, val id: String = UUID.randomUUID().toString()) {
  var position: Long? = null
  val bounds = RectF(samples.minOf { it.x }, samples.minOf { it.y }, samples.maxOf { it.x }, samples.maxOf { it.y })
  val isDot = samples.none { it.x != samples[0].x || it.y != samples[0].y }
  val path = Path().apply {
    val first = samples.first()
    moveTo(first.x, first.y)
    for (sample in samples.drop(1)) lineTo(sample.x, sample.y)
  }
}

class BooxPenView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onPenStatus by EventDispatcher()
  private val onStroke by EventDispatcher()
  private val onViewportChange by EventDispatcher { pinchSequence }
  private val onHistoryChanged by EventDispatcher()
  private val onInkChanged by EventDispatcher()
  private data class Edit(val entries: List<IndexedValue<InkStroke>>, val removed: Boolean)
  private val history = RecentInkHistory<Edit> { edit -> edit.entries.sumOf { it.value.samples.size } }
  private val expireHistory = Runnable { clearHistory() }
  private var historyGeneration = 0
  private var eraseMode = false
  private var historyLocked = false
  private var undoCount = 0
  private var redoCount = 0
  private val erasedIds = hashSetOf<String>()
  private var mutationRevision = 0
  private var refreshedRevision = 0
  private val density = resources.displayMetrics.density
  private val pinchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val strokes = mutableListOf<InkStroke>()
  private val projectedPath = Path()
  private val pageToView = Matrix()
  private var viewport = Viewport(1f, 0f, 0f)
  private var pinchZoomLimit = 1f
  private var fingerPinch: FingerPinch? = null
  private var pinchSequence: Short = 0
  private val erase = PorterDuffXfermode(PorterDuff.Mode.CLEAR)
  private var hasEraserStroke = false
  private val store by lazy { MonthInkStore.get(context) }
  private var pageKey = ""
  private var pageLoad = 0
  private var pageReady = true
  private var inkRevision: Int? = null
  private var refreshedInk: List<InkStroke>? = null
  private var storageError: String? = null
  private val activeSamples = mutableListOf<PenSample>()
  private val activePath = Path()
  private var activeTool = "pen"
  private var strokeViewport: Viewport? = null
  private var renderMode = "android"
  private var helper: TouchHelper? = null
  private var captureSession = 0
  private var clearCount = 0
  private var stylusPointerId = MotionEvent.INVALID_POINTER_ID
  private var lastRotation: Int? = null
  private val displayManager = context.getSystemService(DisplayManager::class.java)
  private val displayListener = object : DisplayManager.DisplayListener {
    override fun onDisplayAdded(displayId: Int) = Unit
    override fun onDisplayRemoved(displayId: Int) = Unit
    override fun onDisplayChanged(displayId: Int) {
      val current = display ?: return
      if (displayId != current.displayId || current.rotation == lastRotation) return
      lastRotation = current.rotation
      stopCapture()
      scheduleCapture()
    }
  }
  private val capture = Runnable { startCapture() }

  init {
    setWillNotDraw(false)
  }

  private val erasing get() = pageKey.isNotEmpty() && (eraseMode || activeTool == "eraser")
  private val editsLocked get() = historyLocked || store.editingLocked || storageError != null

  fun setEraseMode(value: Boolean) {
    if (eraseMode == value) return
    stopCapture()
    eraseMode = value
    invalidate()
    scheduleCapture()
  }

  fun setHistoryLocked(value: Boolean) {
    if (historyLocked == value) return
    historyLocked = value
    if (value) {
      clearHistory()
      // Cancel an unfinished erase gesture before the sync snapshot.
      if (erasing) { stopCapture(); invalidate(); scheduleCapture() }
    }
    publishHistory()
  }

  fun setUndoCount(value: Int) {
    if (value == undoCount) return
    undoCount = value
    editHistory(false)
  }

  fun setRedoCount(value: Int) {
    if (value == redoCount) return
    redoCount = value
    editHistory(true)
  }

  private fun clearHistory() {
    removeCallbacks(expireHistory)
    history.clear()
    historyGeneration = store.historyGeneration
    publishHistory()
  }

  private fun publishHistory() {
    val available = pageReady && !editsLocked && strokeViewport == null && historyGeneration == store.historyGeneration
    onHistoryChanged(mapOf("pageKey" to pageKey, "canUndo" to (available && history.canUndo),
      "canRedo" to (available && history.canRedo)))
  }

  private fun remember(edit: Edit) {
    if (historyGeneration != store.historyGeneration) clearHistory()
    if (!editsLocked) {
      history.record(edit)
      removeCallbacks(expireHistory)
      postDelayed(expireHistory, 180_000)
    }
    publishHistory()
  }

  private fun inkChanged(added: List<InkStroke>, removed: List<InkStroke>) {
    mutationRevision++
    if (removed.any { it.tool == "eraser" }) hasEraserStroke = strokes.any { it.tool == "eraser" }
    else if (added.any { it.tool == "eraser" }) hasEraserStroke = true
    val key = pageKey
    store.edit(key, added, removed) { error -> post {
      if (pageKey == key) { clearHistory(); reportStorageError("A handwriting edit could not be saved.", error) }
    } }
    onInkChanged(mapOf("pageKey" to key, "addedIds" to added.filter { it.tool != "eraser" }.map { it.id },
      "removedIds" to removed.map { it.id }))
  }

  private fun editHistory(redo: Boolean) {
    if (historyGeneration != store.historyGeneration) clearHistory()
    if (pageKey.isEmpty() || !pageReady || editsLocked || strokeViewport != null) return
    val edit = (if (redo) history.redo() else history.undo()) ?: return
    // Retire pending firmware callbacks and its live ink layer before repainting.
    stopCapture()
    val removing = if (redo) edit.removed else !edit.removed
    val changed = edit.entries.map { it.value }
    if (removing) {
      val ids = changed.mapTo(hashSetOf()) { it.id }
      strokes.removeAll { it.id in ids }
    } else for ((index, stroke) in edit.entries) strokes.add(index.coerceAtMost(strokes.size), stroke)
    inkChanged(if (removing) emptyList() else changed, if (removing) changed else emptyList())
    removeCallbacks(expireHistory)
    postDelayed(expireHistory, 180_000)
    publishHistory()
    invalidate()
    scheduleCapture()
  }

  fun setRenderMode(mode: String) {
    if (mode == renderMode) return
    stopCapture()
    renderMode = mode
    scheduleCapture()
  }

  fun setViewport(values: List<Double>) {
    val next = Viewport(values[0].toFloat(), values[1].toFloat(), values[2].toFloat())
    if (viewport == next) return
    viewport = next
    invalidate()
  }

  fun setPinchZoomLimit(limit: Double) {
    pinchZoomLimit = limit.toFloat().coerceAtLeast(1f)
    if (pinchZoomLimit == 1f) endPinch()
  }

  fun setClearCount(count: Int) {
    if (count == clearCount) return
    clearCount = count
    refreshedInk = null
    // Reopen the SDK so a stroke already in flight cannot repaint the cleared canvas.
    stopCapture()
    strokes.clear()
    hasEraserStroke = false
    invalidate()
    scheduleCapture()
  }

  fun setPageKey(key: String) {
    if (pageKey == key) return
    refreshedInk = null
    endPinch()
    stopCapture()
    pageLoad++
    pageKey = key
    clearHistory()
    pageReady = key.isEmpty()
    storageError = null
    strokes.clear()
    hasEraserStroke = false
    invalidate()
    if (pageReady) {
      scheduleCapture()
      return
    }

    publishStatus("Loading ink…")
    loadPageInk()
  }

  fun setInkRevision(revision: Int) {
    val previous = inkRevision
    inkRevision = revision
    if (previous != null && previous != revision && pageKey.isNotEmpty()) { clearHistory(); loadPageInk() }
  }

  private fun loadPageInk() {
    val load = ++pageLoad
    val revision = mutationRevision
    store.load(pageKey) { result ->
      post {
        if (pageLoad == load) {
          result.onSuccess { saved ->
            val starting = !pageReady
            pageReady = true
            refreshedInk = saved
            refreshedRevision = revision
            applyRefreshedInk()
            if (starting) scheduleCapture()
          }.onFailure { reportStorageError("Could not load this month's ink.", it) }
        }
      }
    }
  }

  private fun applyRefreshedInk() {
    val saved = refreshedInk ?: return
    if (strokeViewport != null) return
    refreshedInk = null
    // An edit can finish after SQLite reads the page. Retry instead of merging
    // old in-memory ink back in (which would resurrect remotely deleted strokes).
    if (refreshedRevision != mutationRevision) { loadPageInk(); return }
    strokes.clear()
    strokes.addAll(saved)
    hasEraserStroke = strokes.any { it.tool == "eraser" }
    invalidate()
    publishHistory()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    lastRotation = display?.rotation
    displayManager?.registerDisplayListener(displayListener, Handler(Looper.getMainLooper()))
    scheduleCapture()
  }

  override fun onDetachedFromWindow() {
    displayManager?.unregisterDisplayListener(displayListener)
    endPinch()
    stopCapture()
    clearHistory()
    super.onDetachedFromWindow()
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) {
      scheduleCapture()
    } else {
      endPinch()
      stopCapture()
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    if (changed) {
      endPinch()
      stopCapture()
      scheduleCapture()
    }
  }

  private fun scheduleCapture() {
    removeCallbacks(capture)
    postOnAnimation(capture)
  }

  private fun startCapture() {
    if (!pageReady || !isAttachedToWindow || !hasWindowFocus() || width == 0 || height == 0 || helper != null
      || fingerPinch?.started == true) return
    if (renderMode == "android") {
      publishStatus("Android input ready")
      return
    }
    if (!isBoox) {
      publishStatus("This mode requires a BOOX device", isError = true)
      return
    }

    try {
      prepareOnyxDisplay()
      ResManager.init(context.applicationContext)
      RxBaseAction.init(context.applicationContext)
      val feature = if (renderMode == "onyx-hardware") {
        TouchHelper.FEATURE_SF_TOUCH_RENDER
      } else {
        TouchHelper.FEATURE_APP_TOUCH_RENDER
      }
      val pen = TouchHelper.create(this, feature, PenCallback(captureSession))
      helper = pen
      val bounds = Rect(0, 0, width, height)
      if (renderMode == "onyx-hardware") {
        val rawBounds = EpdController.mapToRawTouchPoint(this, RectF(bounds))
        check(rawBounds != null && !rawBounds.isEmpty) { "The SDK could not map the writing area." }
        Log.i("BooxPenTest", "Hardware pen area $bounds maps to $rawBounds")
      }
      pen.setLimitRect(bounds, emptyList()).openRawDrawing()
      check(pen.isRawDrawingCreated) { "The SDK did not open a drawing session." }
      pen.enableFingerTouch(false)
      pen.setStrokeStyle(TouchHelper.STROKE_STYLE_PENCIL)
        .setStrokeWidth(2.5f * density)
        .setStrokeColor(Color.BLACK)
      pen.setRawDrawingEnabled(true)
      pen.setRawDrawingRenderEnabled(renderMode == "onyx-hardware" && !eraseMode)
      check(pen.isRawDrawingInputEnabled) { "The SDK did not enable pen input." }
      publishStatus(if (renderMode == "onyx-hardware") "Onyx hardware ready" else "Onyx callbacks ready")
    } catch (error: Exception) {
      reportCaptureError(error)
    } catch (error: LinkageError) {
      reportCaptureError(error)
    }
  }

  private fun reportCaptureError(error: Throwable) {
    stopCapture()
    publishStatus("Onyx input could not start. ${error.message ?: error.javaClass.simpleName}", isError = true)
  }

  private fun publishStatus(message: String, isError: Boolean = false) {
    val error = storageError
    onPenStatus(mapOf("mode" to renderMode, "message" to (error ?: message),
      "isError" to (isError || error != null), "pageKey" to pageKey))
  }

  private fun reportStorageError(message: String, error: Throwable) {
    Log.e("BooxPenTest", message, error)
    storageError = message
    publishStatus(message, isError = true)
  }

  private fun stopCapture() {
    removeCallbacks(capture)
    captureSession++
    val pen = helper
    helper = null
    if (pen != null) {
      runCatching { pen.setRawDrawingEnabled(false) }
      runCatching { pen.closeRawDrawing() }
      setOnTouchListener(null)
    }
    stylusPointerId = MotionEvent.INVALID_POINTER_ID
    resetActiveStroke()
    applyRefreshedInk()
  }

  private fun resetActiveStroke() {
    activeSamples.clear()
    activePath.rewind()
    strokeViewport = null
    erasedIds.clear()
  }

  private fun recordSample(sample: PenSample) {
    if (erasing) {
      if (!editsLocked) eraseContact(activeSamples.lastOrNull() ?: sample, sample)
      activeSamples.add(sample)
      postInvalidateOnAnimation()
      return
    }
    if (activeSamples.isEmpty()) activePath.moveTo(sample.x, sample.y) else activePath.lineTo(sample.x, sample.y)
    activeSamples.add(sample)
    if (renderMode != "onyx-hardware") postInvalidateOnAnimation()
  }

  private fun commitStroke(tool: String, samples: List<PenSample>) {
    if (samples.isEmpty()) return
    if (pageKey.isNotEmpty() && (eraseMode || tool == "eraser")) {
      if (!editsLocked) {
        // Batch callbacks can contain points absent from the live callbacks.
        for (i in samples.indices) eraseContact(samples[if (i == 0) 0 else i - 1], samples[i])
        val removed = strokes.withIndex().filter { it.value.id in erasedIds }
        if (removed.isNotEmpty()) {
          strokes.removeAll { it.id in erasedIds }
          inkChanged(emptyList(), removed.map { it.value })
          remember(Edit(removed, true))
        }
      }
      resetActiveStroke()
      applyRefreshedInk()
      helper?.setRawDrawingRenderEnabled(renderMode == "onyx-hardware" && !eraseMode)
      publishHistory()
      invalidate()
      return
    }
    val key = pageKey
    val (zoom, panX, panY) = strokeViewport ?: viewport
    val stroke = if (key.isEmpty()) InkStroke(tool, samples) else {
      InkStroke(tool, samples.map { it.copy(x = (it.x / width + panX) / zoom, y = (it.y / height + panY) / zoom) })
    }
    strokes.add(stroke)
    if (tool == "eraser") hasEraserStroke = true
    if (key.isNotEmpty()) {
      inkChanged(listOf(stroke), emptyList())
      remember(Edit(listOf(IndexedValue(strokes.lastIndex, stroke)), false))
    }
    resetActiveStroke()
    publishHistory()
    applyRefreshedInk()
    postInvalidateOnAnimation()
    if (key.isEmpty()) {
      onStroke(mapOf("mode" to renderMode, "tool" to tool, "clearCount" to clearCount,
        "samples" to samples.map { it.forJavaScript() }))
    }
  }

  private fun eraseContact(from: PenSample, to: PenSample) {
    if (width == 0 || height == 0) return
    val (zoom, panX, panY) = strokeViewport ?: viewport
    val scaleX = width * zoom; val scaleY = height * zoom
    val ax = from.x + width * panX; val ay = from.y + height * panY
    val bx = to.x + width * panX; val by = to.y + height * panY
    val radius = 6f * density
    for (stroke in strokes) {
      if (stroke.id in erasedIds || stroke.tool == "eraser") continue
      val b = stroke.bounds
      if (b.right * scaleX + radius < minOf(ax, bx) || b.left * scaleX - radius > maxOf(ax, bx)
        || b.bottom * scaleY + radius < minOf(ay, by) || b.top * scaleY - radius > maxOf(ay, by)) continue
      val points = stroke.samples
      for (i in points.indices) {
        val p = points[if (i == 0) 0 else i - 1]; val q = points[i]
        if (segmentsTouch(ax, ay, bx, by, p.x * scaleX, p.y * scaleY, q.x * scaleX, q.y * scaleY, radius)) {
          erasedIds.add(stroke.id)
          break
        }
      }
    }
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val isCalendar = pageKey.isNotEmpty()
    if (!isCalendar) canvas.drawColor(Color.WHITE)
    val layer = if (isCalendar && (hasEraserStroke || (activeTool == "eraser" && activeSamples.isNotEmpty()))) {
      canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(), null)
    } else null
    val (zoom, panX, panY) = viewport
    pageToView.setScale(width * zoom, height * zoom)
    pageToView.postTranslate(-width * panX, -height * panY)
    for (stroke in strokes) {
      if (stroke.id in erasedIds) continue
      val first = stroke.samples.first()
      if (isCalendar) {
        stroke.path.transform(pageToView, projectedPath)
        drawStroke(canvas, stroke.tool, projectedPath, (first.x * zoom - panX) * width,
          (first.y * zoom - panY) * height, stroke.isDot)
      } else drawStroke(canvas, stroke.tool, stroke.path, first.x, first.y, stroke.isDot)
    }
    val first = activeSamples.firstOrNull()
    if (first != null && renderMode != "onyx-hardware" && !erasing) {
      drawStroke(canvas, activeTool, activePath, first.x, first.y, activeSamples.size == 1)
    }
    if (layer != null) canvas.restoreToCount(layer)
  }

  private fun drawStroke(canvas: Canvas, tool: String, path: Path, x: Float, y: Float, isDot: Boolean) {
    paint.color = if (tool == "eraser") Color.WHITE else Color.BLACK
    paint.xfermode = if (tool == "eraser" && pageKey.isNotEmpty()) erase else null
    paint.strokeWidth = (if (tool == "eraser") 18f else 2.5f) * density
    if (isDot || path.isEmpty) {
      paint.style = Paint.Style.FILL
      canvas.drawCircle(x, y, paint.strokeWidth / 2, paint)
    } else {
      paint.style = Paint.Style.STROKE
      canvas.drawPath(path, paint)
    }
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (pinchZoomLimit <= 1f) return super.dispatchTouchEvent(event)
    if (!(0 until event.pointerCount).all { event.getToolType(it) == MotionEvent.TOOL_TYPE_FINGER }) {
      endPinch()
      return super.dispatchTouchEvent(event)
    }
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> endPinch()
      MotionEvent.ACTION_POINTER_DOWN -> {
        if (event.pointerCount == 2 && activeSamples.isEmpty() && stylusPointerId == MotionEvent.INVALID_POINTER_ID) {
          pinchSequence = (pinchSequence + 1).toShort()
          fingerPinch = FingerPinch(event.getPointerId(0), event.getPointerId(1), pinchPosition(event, 0, 1), viewport)
        }
      }
      MotionEvent.ACTION_MOVE -> updatePinch(event)
      MotionEvent.ACTION_POINTER_UP -> {
        val id = event.getPointerId(event.actionIndex)
        val pinch = fingerPinch
        if (pinch != null && (id == pinch.first || id == pinch.second)) {
          if (pinch.started) updatePinch(event)
          endPinch()
        }
      }
    }
    return true
  }

  private fun pinchPosition(event: MotionEvent, first: Int, second: Int): PinchPosition {
    val x = event.getX(first)
    val y = event.getY(first)
    val otherX = event.getX(second)
    val otherY = event.getY(second)
    return PinchPosition((x + otherX) / 2, (y + otherY) / 2, hypot(x - otherX, y - otherY).coerceAtLeast(24 * density))
  }

  private fun updatePinch(event: MotionEvent) {
    val pinch = fingerPinch ?: return
    val first = event.findPointerIndex(pinch.first)
    val second = event.findPointerIndex(pinch.second)
    if (first < 0 || second < 0 || width == 0 || height == 0) return
    val next = pinchPosition(event, first, second)
    val previous = pinch.position
    if (!pinch.started) {
      if (activeSamples.isNotEmpty() || stylusPointerId != MotionEvent.INVALID_POINTER_ID) return
      if (abs(next.span - previous.span) < pinchSlop && hypot(next.x - previous.x, next.y - previous.y) < pinchSlop) return
      pinch.started = true
      stopCapture()
    }
    val current = pinch.viewport
    val zoom = (current.zoom * next.span / previous.span).coerceIn(1f, pinchZoomLimit)
    val scale = zoom / current.zoom
    val panX = ((current.panX + previous.x / width) * scale - next.x / width).coerceIn(0f, zoom - 1f)
    val panY = ((current.panY + previous.y / height) * scale - next.y / height).coerceIn(0f, zoom - 1f)
    val updated = Viewport(zoom, panX, panY)
    pinch.position = next
    pinch.viewport = updated
    if (updated != current) onViewportChange(mapOf("zoom" to zoom, "panX" to panX, "panY" to panY))
  }

  private fun endPinch() {
    val started = fingerPinch?.started == true
    fingerPinch = null
    if (started) scheduleCapture()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!pageReady || renderMode != "android") return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
        val index = event.actionIndex
        val tool = when (event.getToolType(index)) {
          MotionEvent.TOOL_TYPE_STYLUS -> "pen"
          MotionEvent.TOOL_TYPE_ERASER -> "eraser"
          MotionEvent.TOOL_TYPE_MOUSE -> "mouse"
          else -> "finger"
        }
        if (tool == "finger" && (isBoox || pinchZoomLimit > 1f)) return true
        if (stylusPointerId != MotionEvent.INVALID_POINTER_ID) return true
        resetActiveStroke()
        activeTool = tool
        strokeViewport = viewport
        publishHistory()
        stylusPointerId = event.getPointerId(index)
        parent.requestDisallowInterceptTouchEvent(true)
        requestUnbufferedDispatch(event)
        recordSample(event.sample(index))
      }
      MotionEvent.ACTION_MOVE -> {
        val pointerIndex = event.findPointerIndex(stylusPointerId)
        if (pointerIndex < 0) return true
        for (history in 0 until event.historySize) {
          recordSample(PenSample(event.getHistoricalX(pointerIndex, history),
            event.getHistoricalY(pointerIndex, history), event.getHistoricalPressure(pointerIndex, history),
            event.getHistoricalEventTime(history)))
        }
        recordSample(event.sample(pointerIndex))
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
        val index = event.actionIndex
        if (event.getPointerId(index) != stylusPointerId) return true
        recordSample(event.sample(index))
        commitStroke(activeTool, activeSamples.toList())
        stylusPointerId = MotionEvent.INVALID_POINTER_ID
        parent.requestDisallowInterceptTouchEvent(false)
      }
      MotionEvent.ACTION_CANCEL -> {
        stylusPointerId = MotionEvent.INVALID_POINTER_ID
        resetActiveStroke()
        publishHistory()
        applyRefreshedInk()
        postInvalidateOnAnimation()
      }
    }
    return true
  }

  private inner class PenCallback(private val session: Int) : RawInputCallback() {
    private fun onView(action: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        if (session == captureSession) action()
      } else {
        post { if (session == captureSession) action() }
      }
    }

    private fun sampleBatch(points: TouchPointList?, tool: String) {
      val samples = points?.points.orEmpty().map { it.sample() }
      if (samples.isNotEmpty()) onView { commitStroke(tool, samples) }
    }

    private fun begin(point: TouchPoint?, tool: String) {
      val sample = point?.sample()
      onView {
        resetActiveStroke()
        activeTool = tool
        strokeViewport = viewport
        if (erasing) helper?.setRawDrawingRenderEnabled(false)
        publishHistory()
        if (sample != null) recordSample(sample)
      }
    }

    private fun move(point: TouchPoint?) {
      val sample = point?.sample() ?: return
      onView { recordSample(sample) }
    }

    private fun end(point: TouchPoint?, tool: String) {
      val sample = point?.sample()
      onView {
        // Firmware can omit the point-list callback. Keep the samples already received.
        if (activeSamples.isNotEmpty()) {
          if (sample != null) recordSample(sample)
          commitStroke(tool, activeSamples.toList())
        }
      }
    }

    override fun onBeginRawDrawing(isEraser: Boolean, point: TouchPoint?) = begin(point, "pen")
    override fun onEndRawDrawing(isEraser: Boolean, point: TouchPoint?) = end(point, "pen")
    override fun onRawDrawingTouchPointMoveReceived(point: TouchPoint?) = move(point)
    override fun onRawDrawingTouchPointListReceived(points: TouchPointList?) = sampleBatch(points, "pen")
    override fun onBeginRawErasing(isEraser: Boolean, point: TouchPoint?) = begin(point, "eraser")
    override fun onEndRawErasing(isEraser: Boolean, point: TouchPoint?) = end(point, "eraser")
    override fun onRawErasingTouchPointMoveReceived(point: TouchPoint?) = move(point)
    override fun onRawErasingTouchPointListReceived(points: TouchPointList?) = sampleBatch(points, "eraser")
  }
}

private data class Viewport(val zoom: Float, val panX: Float, val panY: Float)
private data class PinchPosition(val x: Float, val y: Float, val span: Float)
private class FingerPinch(
  val first: Int,
  val second: Int,
  var position: PinchPosition,
  var viewport: Viewport,
  var started: Boolean = false,
)

private fun TouchPoint.sample() = PenSample(x, y, pressure, timestamp)

private fun MotionEvent.sample(pointerIndex: Int) =
  PenSample(getX(pointerIndex), getY(pointerIndex), getPressure(pointerIndex), eventTime)
