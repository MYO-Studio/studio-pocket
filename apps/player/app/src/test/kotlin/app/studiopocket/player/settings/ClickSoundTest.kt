// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ClickSoundTest {
    @Test fun mapsTheSettingToOffOrOn() {
        assertEquals("Off", ClickSound.LABELS[ClickSound.toIndex(false)])
        assertEquals("On", ClickSound.LABELS[ClickSound.toIndex(true)])
        assertFalse(ClickSound.fromIndex(0))
        assertTrue(ClickSound.fromIndex(1))
    }

    @Test fun theFirstStartKeepsTheSystemValue() {
        assertTrue(ClickSound.migrate(null, 1))
        assertFalse(ClickSound.migrate(null, 0))
    }

    @Test fun anyNonZeroSystemValueWasOn() {
        assertTrue(ClickSound.migrate(null, 2))
        assertTrue(ClickSound.migrate(null, -1))
    }

    @Test fun onceStoredTheSystemValueNoLongerCounts() {
        // After the take-over the system value is held at 0; that must not turn the click off.
        assertTrue(ClickSound.migrate(true, 0))
        assertFalse(ClickSound.migrate(false, 1))
    }

    @Test fun theVolumeAsksForTheSystemClickLevel() {
        assertTrue(ClickSound.SYSTEM_VOLUME < 0f)
    }
}
