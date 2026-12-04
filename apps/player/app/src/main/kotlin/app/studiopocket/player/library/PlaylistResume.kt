// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.library

/**
 * What the first row of a playlist's track list offers: carry on from the saved place, or start.
 * There is a place to carry on from when the playlist has been played, did not last play through to
 * its end, and is not sitting at the very start (the same test [PlaylistProgress.fraction] uses for
 * "nothing to show"). A saved track that no longer exists (the playlist was sent again with fewer
 * tracks) is no place at all: playback starts at the top then, and the row says so. Pure, so it is
 * unit-tested on the JVM.
 */
sealed class PlaylistResume {
    /** Nothing to carry on from: the row says Play. */
    object Play : PlaylistResume()
    /** Carry on in track [trackIndex] (0-based). */
    data class Resume(val trackIndex: Int) : PlaylistResume()

    companion object {
        /** For a saved [state] (null: never played) of a playlist with [trackCount] tracks. */
        fun of(state: PlaybackState?, trackCount: Int): PlaylistResume = of(state?.trackIndex, state?.positionMs ?: 0L, state?.finished ?: false, trackCount)

        /** For a place given directly: the service's own, for the playlist it has loaded. [trackIndex] null: no place. */
        fun of(trackIndex: Int?, positionMs: Long, finished: Boolean, trackCount: Int): PlaylistResume = when {
            trackIndex == null || finished -> Play
            trackIndex !in 0 until trackCount -> Play
            trackIndex == 0 && positionMs <= 0L -> Play
            else -> Resume(trackIndex)
        }
    }
}
