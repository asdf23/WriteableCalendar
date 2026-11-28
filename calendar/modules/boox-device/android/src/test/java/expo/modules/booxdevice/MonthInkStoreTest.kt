package expo.modules.booxdevice

import android.content.Context
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class MonthInkStoreTest {
  @Test fun migrationMiddleStrokeUndoAndDeletionImportsPreserveInk() {
    val context: Context = RuntimeEnvironment.getApplication()
    val samples = "[0.1,0.2,500,1234,0.3,0.4,600,1235]"
    val page = "document/2026-11"
    context.openOrCreateDatabase("landscape-calendar-ink.db", 0, null).use { db ->
      db.execSQL("CREATE TABLE strokes (position INTEGER PRIMARY KEY, page TEXT NOT NULL, stroke_id TEXT NOT NULL, tool TEXT NOT NULL, samples TEXT NOT NULL, UNIQUE (page, stroke_id))")
      db.execSQL("CREATE INDEX strokes_by_page ON strokes(page, position)")
      for (id in listOf("a", "b", "c")) db.execSQL("INSERT INTO strokes (page, stroke_id, tool, samples) VALUES (?, ?, 'pen', ?)", arrayOf(page, id, samples))
      db.version = 1
    }
    val store = MonthInkStore.get(context)
    val failure = AtomicReference<Throwable?>()
    fun load(): List<InkStroke> {
      val future = CompletableFuture<List<InkStroke>>()
      store.load(page) { result -> result.onSuccess { future.complete(it) }.onFailure { future.completeExceptionally(it) } }
      return future.get(20, TimeUnit.SECONDS).also { failure.get()?.let { throw AssertionError(it) } }
    }
    fun document(): String {
      val future = CompletableFuture<String>()
      store.readDocument("document") { result -> result.onSuccess { future.complete(it) }.onFailure { future.completeExceptionally(it) } }
      return future.get(20, TimeUnit.SECONDS)
    }
    fun importInk(json: String, reconcile: Boolean) {
      val future = CompletableFuture<Unit>()
      store.importDocument("document", json, reconcile) { result -> result.onSuccess { future.complete(Unit) }.onFailure { future.completeExceptionally(it) } }
      future.get(20, TimeUnit.SECONDS)
    }
    val original = load()
    assertEquals(listOf("a", "b", "c"), original.map { it.id })
    assertEquals(2, store.readableDatabase.version)
    val stale = document()
    store.edit(page, emptyList(), listOf(original[1])) { failure.set(it) }
    assertEquals(listOf("a", "c"), load().map { it.id })
    assertEquals("b", JSONArray(document()).getJSONObject(0).getJSONArray("deletedStrokeIds").getString(0))
    store.edit(page, listOf(original[1]), emptyList()) { failure.set(it) }
    val restored = load()
    assertEquals(listOf("a", "b", "c"), restored.map { it.id })
    assertEquals(original.map { it.samples }, restored.map { it.samples })
    assertEquals(original.map { it.position }, restored.map { it.position })
    assertEquals(0, JSONArray(document()).getJSONObject(0).getJSONArray("deletedStrokeIds").length())
    store.edit(page, emptyList(), restored) { failure.set(it) }
    assertTrue(load().isEmpty())
    val empty = JSONArray(document()).getJSONObject(0)
    assertEquals("2026-11", empty.getString("month"))
    assertEquals(0, empty.getJSONArray("strokes").length())
    assertEquals(3, empty.getJSONArray("deletedStrokeIds").length())
    importInk(stale, false)
    assertTrue(load().isEmpty())
    importInk(stale, true)
    assertTrue(load().isEmpty())
    val d = InkStroke("pen", original[0].samples, "d")
    store.append(page, d) { failure.set(it) }
    assertEquals(listOf("d"), load().map { it.id })
    // A server result taken before d was written must preserve d on import.
    importInk("[$empty]", true)
    assertEquals(listOf("d"), load().map { it.id })
    // A remote deletion removes d and prevents a subsequent stale import.
    importInk("[{\"month\":\"2026-11\",\"strokes\":[],\"deletedStrokeIds\":[\"d\"]}]", true)
    assertTrue(load().isEmpty())
    importInk(stale, false)
    assertTrue(load().isEmpty())
    store.lockEditing(true)
    assertTrue(store.editingLocked)
    assertEquals(1, store.historyGeneration)
    store.lockEditing(false)
  }
}
