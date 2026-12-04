// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import app.studiopocket.player.library.Track
import java.util.Locale

/** Lengths of time as the player writes them. Pure, so it is unit-tested on the JVM. */
object Durations {
    /** A position or a track's length: "0:48", "7:05", "1:02:03". */
    fun clock(ms: Long): String {
        val total = maxOf(0L, ms) / 1000
        val h = total / 3600; val m = (total % 3600) / 60; val sec = total % 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, sec) else String.format(Locale.US, "%d:%02d", m, sec)
    }

    /** A playlist's whole length, to the minute: "3 hr 55 min", "2 hr", "48 min", and "1 min" for anything shorter. */
    fun total(ms: Long): String {
        val minutes = maxOf(1L, (maxOf(0L, ms) + 30_000L) / 60_000L)
        val h = minutes / 60; val m = minutes % 60
        return when {
            h > 0 && m > 0 -> "$h hr $m min"
            h > 0 -> "$h hr"
            else -> "$m min"
        }
    }

    /** "24 tracks • 3 hr 55 min"; the length is left out when any track's is unknown (0 in the manifest). */
    fun summary(tracks: List<Track>): String {
        val count = if (tracks.size == 1) "1 track" else "${tracks.size} tracks"
        return if (tracks.isEmpty() || tracks.any { it.durationMs <= 0L }) count else "$count • ${total(tracks.sumOf { it.durationMs })}"
    }
}
