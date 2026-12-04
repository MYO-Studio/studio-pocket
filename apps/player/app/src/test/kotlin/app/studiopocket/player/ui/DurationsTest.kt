// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import app.studiopocket.player.library.Track
import org.junit.Assert.assertEquals
import org.junit.Test

class DurationsTest {
    private fun track(ms: Long) = Track("t", "T", "tracks/t.mp3", ms, 1L, "0".repeat(64), "audio/mpeg")

    @Test fun clockWritesMinutesAndSecondsAndHoursOnlyWhenThereAreAny() {
        assertEquals("0:00", Durations.clock(0))
        assertEquals("0:48", Durations.clock(48_000))
        assertEquals("7:05", Durations.clock(425_999))
        assertEquals("59:59", Durations.clock(3_599_000))
        assertEquals("1:02:03", Durations.clock(3_723_000))
        assertEquals("0:00", Durations.clock(-5))
    }

    @Test fun totalIsToTheMinute() {
        assertEquals("3 hr 55 min", Durations.total((3 * 60 + 55) * 60_000L))
        assertEquals("2 hr", Durations.total(120 * 60_000L))
        assertEquals("48 min", Durations.total(48 * 60_000L + 20_000L))
        assertEquals("49 min", Durations.total(48 * 60_000L + 30_000L))
        assertEquals("1 hr", Durations.total(59 * 60_000L + 45_000L))
        // Never "0 min": a playlist always takes some time.
        assertEquals("1 min", Durations.total(4_000L))
    }

    @Test fun summaryCountsTheTracksAndAddsTheLengthWhenEveryTrackHasOne() {
        assertEquals("1 track • 1 min", Durations.summary(listOf(track(48_000))))
        assertEquals("3 tracks • 14 min", Durations.summary(listOf(track(48_000), track(425_000), track(367_000))))
        assertEquals("2 tracks", Durations.summary(listOf(track(48_000), track(0))))
        assertEquals("0 tracks", Durations.summary(emptyList()))
    }
}
