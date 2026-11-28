package expo.modules.booxdevice

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

internal class MonthInkStore private constructor(context: Context) :
  SQLiteOpenHelper(context.applicationContext, "landscape-calendar-ink.db", null, 2) {
  private val executor = Executors.newSingleThreadExecutor()
  @Volatile var editingLocked = false
    private set
  @Volatile var historyGeneration = 0
    private set

  fun lockEditing(locked: Boolean) {
    editingLocked = locked
    if (locked) historyGeneration++
  }

  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL("CREATE TABLE strokes (position INTEGER PRIMARY KEY, page TEXT NOT NULL, stroke_id TEXT NOT NULL, tool TEXT NOT NULL, samples TEXT NOT NULL, UNIQUE (page, stroke_id))")
    db.execSQL("CREATE INDEX strokes_by_page ON strokes(page, position)")
    createDeletions(db)
  }

  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    if (oldVersion < 2) createDeletions(db)
  }

  private fun createDeletions(db: SQLiteDatabase) {
    db.execSQL("CREATE TABLE deleted_strokes (page TEXT NOT NULL, stroke_id TEXT NOT NULL, PRIMARY KEY (page, stroke_id))")
  }

  fun load(page: String, complete: (Result<List<InkStroke>>) -> Unit) {
    executor.execute {
      complete(runCatching {
        readableDatabase.query("strokes", arrayOf("stroke_id", "tool", "samples", "position"), "page = ?", arrayOf(page),
          null, null, "position ASC").use { cursor ->
          buildList {
            while (cursor.moveToNext()) {
              val encoded = JSONArray(cursor.getString(2))
              val samples = (0 until encoded.length()).step(4).map { index ->
                PenSample(encoded.getDouble(index).toFloat(), encoded.getDouble(index + 1).toFloat(),
                  encoded.getDouble(index + 2).toFloat(), encoded.getLong(index + 3))
              }
              add(InkStroke(cursor.getString(1), samples, cursor.getString(0)).also { it.position = cursor.getLong(3) })
            }
          }
        }
      })
    }
  }

  fun append(page: String, stroke: InkStroke, onError: (Throwable) -> Unit) {
    edit(page, listOf(stroke), emptyList(), onError)
  }

  // One transaction per gesture/history action, queued with reads/imports.
  // Original SQLite positions survive Undo, including strokes in the middle.
  fun edit(page: String, added: List<InkStroke>, removed: List<InkStroke>, onError: (Throwable) -> Unit) {
    executor.execute {
      runCatching {
        val db = writableDatabase
        db.beginTransaction()
        try {
          for (stroke in removed) {
            db.delete("strokes", "page = ? AND stroke_id = ?", arrayOf(page, stroke.id))
            db.insertWithOnConflict("deleted_strokes", null, ContentValues().apply {
              put("page", page); put("stroke_id", stroke.id)
            }, SQLiteDatabase.CONFLICT_IGNORE)
          }
          for (stroke in added) {
            val samples = JSONArray()
            for (point in stroke.samples) {
              samples.put(point.x.toDouble()).put(point.y.toDouble())
                .put(point.pressure.toDouble()).put(point.time)
            }
            db.delete("deleted_strokes", "page = ? AND stroke_id = ?", arrayOf(page, stroke.id))
            val values = strokeValues(page, stroke.id, stroke.tool, samples)
            stroke.position?.let { values.put("position", it) }
            stroke.position = db.insertOrThrow("strokes", null, values)
          }
          db.setTransactionSuccessful()
        } finally {
          db.endTransaction()
        }
      }.onFailure(onError)
    }
  }

  fun readDocument(id: String, complete: (Result<String>) -> Unit) {
    executor.execute {
      complete(runCatching {
        val pages = linkedMapOf<String, JSONArray>()
        readableDatabase.query("strokes", arrayOf("page", "stroke_id", "tool", "samples"), "page LIKE ?",
          arrayOf("$id/%"), null, null, "position ASC").use { cursor ->
          while (cursor.moveToNext()) {
            pages.getOrPut(cursor.getString(0).substringAfter('/'), ::JSONArray).put(JSONObject()
              .put("id", cursor.getString(1)).put("tool", cursor.getString(2))
              .put("samples", JSONArray(cursor.getString(3))))
          }
        }
        val deletions = linkedMapOf<String, JSONArray>()
        readableDatabase.query("deleted_strokes", arrayOf("page", "stroke_id"), "page LIKE ?",
          arrayOf("$id/%"), null, null, "page, stroke_id").use { cursor ->
          while (cursor.moveToNext()) deletions.getOrPut(cursor.getString(0).substringAfter('/'), ::JSONArray).put(cursor.getString(1))
        }
        JSONArray((pages.keys + deletions.keys).map { month ->
          JSONObject().put("month", month).put("strokes", pages[month] ?: JSONArray())
            .put("deletedStrokeIds", deletions[month] ?: JSONArray())
        }).toString()
      })
    }
  }

  // Identity-only lookup for StrokeBridge label suppression after restart.
  // Never select, decode or encode the potentially large samples column.
  fun readStrokeIds(id: String, complete: (Result<Map<String, List<String>>>) -> Unit) {
    executor.execute {
      complete(runCatching {
        val pages = linkedMapOf<String, MutableList<String>>()
        readableDatabase.query("strokes", arrayOf("page", "stroke_id"), "page LIKE ? AND tool != ?",
          arrayOf("$id/%", "eraser"), null, null, "position ASC").use { cursor ->
          while (cursor.moveToNext()) {
            pages.getOrPut(cursor.getString(0).substringAfter('/')) { mutableListOf() }.add(cursor.getString(1))
          }
        }
        pages.mapValues { it.value.toList() }
      })
    }
  }

  fun importDocument(id: String, json: String, reconcileOrder: Boolean, complete: (Result<Unit>) -> Unit) {
    executor.execute {
      complete(runCatching {
        val pages = JSONArray(json)
        val db = writableDatabase
        db.beginTransaction()
        try {
          for (index in 0 until pages.length()) {
            val page = pages.getJSONObject(index)
            val key = "$id/${page.getString("month")}"
            val strokes = page.getJSONArray("strokes")
            val incomingDeleted = page.optJSONArray("deletedStrokeIds") ?: JSONArray()
            for (i in 0 until incomingDeleted.length()) {
              val strokeId = incomingDeleted.getString(i)
              check(strokeId.matches(Regex("[a-zA-Z0-9-]{1,80}"))) { "Invalid deleted stroke ID." }
              db.insertWithOnConflict("deleted_strokes", null, ContentValues().apply {
                put("page", key); put("stroke_id", strokeId)
              }, SQLiteDatabase.CONFLICT_IGNORE)
            }
            val deleted = db.query("deleted_strokes", arrayOf("stroke_id"), "page = ?", arrayOf(key), null, null, null).use { cursor ->
              buildSet { while (cursor.moveToNext()) add(cursor.getString(0)) }
            }
            db.execSQL("DELETE FROM strokes WHERE page = ? AND stroke_id IN (SELECT stroke_id FROM deleted_strokes WHERE page = ?)", arrayOf(key, key))
            val concurrent = if (reconcileOrder) {
              val incomingIds = (0 until strokes.length()).map { strokes.getJSONObject(it).getString("id") }.toSet()
              val pending = db.query("strokes", arrayOf("stroke_id", "tool", "samples"), "page = ?", arrayOf(key),
                null, null, "position ASC").use { cursor ->
                buildList {
                  while (cursor.moveToNext()) {
                    if (cursor.getString(0) !in incomingIds) {
                      add(strokeValues(key, cursor.getString(0), cursor.getString(1), JSONArray(cursor.getString(2))))
                    }
                  }
                }
              }
              db.delete("strokes", "page = ?", arrayOf(key))
              pending
            } else emptyList()
            for (strokeIndex in 0 until strokes.length()) {
              val stroke = strokes.getJSONObject(strokeIndex)
              if (stroke.getString("id") in deleted) continue
              // Opening an exported copy again must not duplicate its existing strokes.
              db.insertWithOnConflict("strokes", null,
                strokeValues(key, stroke.getString("id"), stroke.getString("tool"), stroke.getJSONArray("samples")),
                SQLiteDatabase.CONFLICT_IGNORE)
            }
            for (stroke in concurrent) db.insertOrThrow("strokes", null, stroke)
          }
          db.setTransactionSuccessful()
        } finally {
          db.endTransaction()
        }
      })
    }
  }

  private fun strokeValues(page: String, id: String, tool: String, samples: JSONArray) = ContentValues().apply {
    put("page", page)
    put("stroke_id", id)
    put("tool", tool)
    put("samples", samples.toString())
  }

  companion object {
    private var instance: MonthInkStore? = null

    @Synchronized
    fun get(context: Context): MonthInkStore = instance ?: MonthInkStore(context).also { instance = it }
  }
}
