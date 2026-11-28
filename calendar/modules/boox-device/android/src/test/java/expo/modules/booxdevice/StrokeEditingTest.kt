package expo.modules.booxdevice

import org.junit.Assert.*
import org.junit.Test

class StrokeEditingTest {
  @Test fun sweptContactIncludesCrossingsDotsAndCollinearEndpoints() {
    assertTrue(segmentsTouch(0f, 5f, 10f, 5f, 5f, 0f, 5f, 10f, 0.1f))
    assertTrue(segmentsTouch(0f, 0f, 10f, 0f, 5f, 0f, 15f, 0f, 0.1f))
    assertTrue(segmentsTouch(5f, 0f, 5f, 0f, 0f, 0f, 10f, 0f, 0.1f))
    assertTrue(segmentsTouch(5f, 0f, 5f, 0f, 5.1f, 0f, 5.1f, 0f, 0.2f))
    assertFalse(segmentsTouch(0f, 0f, 10f, 0f, 0f, 2f, 10f, 2f, 1f))
    assertFalse(segmentsTouch(0f, 0f, 1f, 0f, 3f, 0f, 4f, 0f, 1f))
  }

  @Test fun historyWalksActionsAndNewEditClearsRedo() {
    val history = RecentInkHistory<String> { 1 }
    history.record("write A"); history.record("erase B and D")
    assertEquals("erase B and D", history.undo())
    assertEquals("write A", history.undo())
    assertNull(history.undo())
    assertEquals("write A", history.redo())
    history.record("write C")
    assertFalse(history.canRedo)
    history.clear()
    assertFalse(history.canUndo)
    assertFalse(history.canRedo)
  }

  @Test fun actionAndSampleLimitsReleaseOldHistory() {
    val history = RecentInkHistory<Int> { it }
    repeat(40) { history.record(1) }
    repeat(30) { assertEquals(1, history.undo()) }
    assertNull(history.undo())
    history.clear()
    history.record(15_000); history.record(10_000)
    assertEquals(10_000, history.undo())
    assertNull(history.undo())
    history.record(20_001)
    assertFalse(history.canUndo)
    assertFalse(history.canRedo)
  }
}
