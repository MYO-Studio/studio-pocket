// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.library

import org.junit.Assert.assertEquals
import org.junit.Test

class PlaylistResumeTest {
    private fun state(track: Int, ms: Long, finished: Boolean = false) = PlaybackState("p", track, ms, "2026-12-04T10:00:00Z", finished)

    @Test fun neverPlayedOffersPlay() {
        assertEquals(PlaylistResume.Play, PlaylistResume.of(null, 5))
    }

    @Test fun aPlaceInsideThePlaylistOffersToCarryOnThere() {
        assertEquals(PlaylistResume.Resume(2), PlaylistResume.of(state(2, 0), 5))
        assertEquals(PlaylistResume.Resume(0), PlaylistResume.of(state(0, 1500), 5))
        assertEquals(PlaylistResume.Resume(4), PlaylistResume.of(state(4, 90_000), 5))
    }

    @Test fun theVeryStartIsNoPlaceToCarryOnFrom() {
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(0, 0), 5))
    }

    @Test fun aPlaylistPlayedToItsEndStartsAgain() {
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(0, 0, finished = true), 5))
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(3, 20_000, finished = true), 5))
    }

    @Test fun aSavedTrackThatNoLongerExistsStartsFromTheTop() {
        // Sent again with fewer tracks: playback falls back to the first, and the row says Play.
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(7, 30_000), 5))
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(-1, 30_000), 5))
        assertEquals(PlaylistResume.Play, PlaylistResume.of(state(0, 30_000), 0))
    }

    @Test fun theLoadedPlaylistsOwnPlaceWorksTheSameWay() {
        assertEquals(PlaylistResume.Resume(1), PlaylistResume.of(1, 0L, finished = false, trackCount = 3))
        assertEquals(PlaylistResume.Play, PlaylistResume.of(0, 0L, finished = false, trackCount = 3))
        assertEquals(PlaylistResume.Play, PlaylistResume.of(null, 5_000L, finished = false, trackCount = 3))
    }
}
