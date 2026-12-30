package com.subfabric.core

import com.subfabric.core.util.formatAssTime
import com.subfabric.core.util.formatClock
import com.subfabric.core.util.formatSeconds
import com.subfabric.core.util.formatTimestamp
import com.subfabric.core.util.parseTimestamp
import org.junit.Assert.assertEquals
import org.junit.Test

class TimeUtilTest {
    @Test
    fun formatsSrtVttAndAssTimestamps() {
        assertEquals("00:01:23,456", formatTimestamp(83.456, comma = true))
        assertEquals("00:01:23.456", formatTimestamp(83.456, comma = false))
        assertEquals("0:01:23.46", formatAssTime(83.456))
        assertEquals("00:00:00,000", formatTimestamp(-5.0))
        assertEquals("0:00:01.00", formatAssTime(0.999))
    }

    @Test
    fun parsesFlexibleTimestamps() {
        assertEquals(3723.5, parseTimestamp("1:02:03.5"), 1e-6)
        assertEquals(123.5, parseTimestamp("02:03,500"), 1e-6)
        assertEquals(12.34, parseTimestamp(" 12.34 "), 1e-6)
        assertEquals(0.0, parseTimestamp(""), 1e-6)
        assertEquals(0.0, parseTimestamp("-3"), 1e-6)
    }

    @Test
    fun formatsClockAndSeconds() {
        assertEquals("01:23", formatClock(83.4))
        assertEquals("01:23.4", formatClock(83.4, withMs = true))
        assertEquals("12.35", formatSeconds(12.346, 2))
    }
}
