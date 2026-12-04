// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import app.studiopocket.player.settings.RowValue
import app.studiopocket.player.settings.SettingsNav
import app.studiopocket.player.settings.SettingsRow
import app.studiopocket.player.ui.PlayerNav.Group
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyClickTest {
    private val RING_LEFT = "KEYCODE_DPAD_UP"
    private val RING_RIGHT = "KEYCODE_DPAD_DOWN"
    private val ARROW_BACK = "KEYCODE_DPAD_LEFT"
    private val ARROW_FWD = "KEYCODE_DPAD_RIGHT"
    private val CENTRE = "KEYCODE_ENTER"
    private val BACK = "KEYCODE_BACK"
    private val PLAY_PAUSE = "KEYCODE_MEDIA_PLAY_PAUSE"

    /** Presses [key] on [nav] as the activity does: true when it clicks. [acted] stands in for playback's answer. */
    private fun PlayerNav.press(key: String, acted: Boolean = false, playing: Int = 0, tracks: Int = 0): Boolean {
        val before = position
        onKey(key, hasPlayback = tracks > 0, playingTrack = playing, trackCount = tracks)
        return KeyClick.clicks(key, before, position, acted)
    }

    private fun grouped(): PlayerNav = PlayerNav(0).apply {
        setGroups(listOf(Group("recent", 0), Group("g-a", 2), Group("all", 3)), flat = false)
    }

    @Test fun onlyThePolicyKeysClick() {
        listOf(RING_LEFT, RING_RIGHT, ARROW_BACK, ARROW_FWD, CENTRE, "KEYCODE_DPAD_CENTER", BACK, PLAY_PAUSE)
            .forEach { assertTrue(it, KeyClick.isClickKey(it)) }
        listOf("KEYCODE_VOLUME_UP", "KEYCODE_VOLUME_DOWN", "KEYCODE_POWER", "KEYCODE_HEADSETHOOK", "KEYCODE_MEDIA_NEXT")
            .forEach { assertFalse(it, KeyClick.isClickKey(it)) }
        assertFalse(KeyClick.clicks("KEYCODE_HEADSETHOOK", acted = true))
        assertFalse(KeyClick.clicks(CENTRE, acted = false))
        assertTrue(KeyClick.clicks(CENTRE, acted = true))
    }

    @Test fun theCoverFlowClicksUntilItsEnds() {
        val nav = PlayerNav(3)
        assertFalse(nav.press(RING_LEFT))
        assertFalse(nav.press(ARROW_BACK))
        assertTrue(nav.press(RING_RIGHT))
        assertTrue(nav.press(ARROW_FWD))
        assertFalse(nav.press(RING_RIGHT))
        assertFalse(nav.press(ARROW_FWD))
        assertTrue(nav.press(RING_LEFT))
    }

    @Test fun anEmptyCoverFlowNeverClicks() {
        val nav = PlayerNav(0)
        assertFalse(nav.press(RING_RIGHT))
        assertFalse(nav.press(RING_LEFT))
        assertFalse(nav.press(CENTRE))
    }

    @Test fun theGroupsScreenClicksUntilItsEnds() {
        val nav = grouped()
        assertEquals(1, nav.group)   // an empty Recent is skipped
        assertTrue(nav.press(RING_LEFT))
        assertFalse(nav.press(RING_LEFT))
        // Centre on the empty Recent opens nothing.
        assertFalse(nav.press(CENTRE))
        assertTrue(nav.press(RING_RIGHT)); assertTrue(nav.press(RING_RIGHT))
        assertFalse(nav.press(RING_RIGHT))
        assertTrue(nav.press(CENTRE))   // opens All
    }

    @Test fun backClicksOnlyWhenItGoesSomewhere() {
        val flat = PlayerNav(2)
        assertFalse(flat.press(BACK))   // the flat cover flow is the root
        val nav = grouped()
        assertFalse(nav.press(BACK))    // the groups screen is the root
        nav.press(CENTRE)
        assertTrue(nav.press(BACK))     // cover flow back to the groups
        assertFalse(nav.press(BACK))
    }

    @Test fun thePlayerRingStopsClickingAtTheFirstAndLastTrack() {
        val nav = PlayerNav(2)
        nav.press(CENTRE); nav.press(CENTRE)
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertFalse(nav.press(RING_LEFT, playing = 0, tracks = 3))
        assertTrue(nav.press(RING_RIGHT, playing = 0, tracks = 3))
        assertTrue(nav.press(RING_RIGHT, playing = 0, tracks = 3))
        assertFalse(nav.press(RING_RIGHT, playing = 0, tracks = 3))
    }

    @Test fun thePlayerArrowsClickOnlyWhenPlaybackSkipped() {
        val nav = PlayerNav(2)
        nav.press(CENTRE); nav.press(CENTRE)
        // The nav does not move for a skip: the click follows the service's answer.
        assertFalse(nav.press(ARROW_FWD, acted = false, playing = 2, tracks = 3))
        assertTrue(nav.press(ARROW_FWD, acted = true, playing = 1, tracks = 3))
        assertFalse(nav.press(ARROW_BACK, acted = false, playing = 0, tracks = 3))
    }

    @Test fun backOnThePlayerEndsABrowseThenLeaves() {
        val nav = PlayerNav(2)
        nav.press(CENTRE); nav.press(CENTRE)
        nav.press(RING_RIGHT, playing = 0, tracks = 3)
        assertTrue(nav.press(BACK, playing = 0, tracks = 3))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertTrue(nav.press(BACK, playing = 0, tracks = 3))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
    }

    /** A press on the track list of a playlist with [listed] tracks, as the activity does it. */
    private fun PlayerNav.pressRow(key: String, listed: Int = 2): Boolean {
        val before = position
        onKey(key, openTrackCount = listed)
        return KeyClick.clicks(key, before, position, acted = false)
    }

    @Test fun theTrackListRingStopsClickingAtTheFirstAndLastRow() {
        val nav = PlayerNav(2)
        assertTrue(nav.press(CENTRE))               // the cover opens its track list
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
        assertFalse(nav.pressRow(RING_LEFT))        // already on the first row
        assertTrue(nav.pressRow(RING_RIGHT))
        assertTrue(nav.pressRow(RING_RIGHT))
        assertFalse(nav.pressRow(RING_RIGHT))       // two tracks: the last row
        assertFalse(nav.pressRow(ARROW_FWD))        // the arrows do nothing here
        assertFalse(nav.pressRow(ARROW_BACK))
    }

    @Test fun startingARowAndLeavingTheTrackListClick() {
        val nav = PlayerNav(2)
        nav.press(CENTRE)
        nav.pressRow(RING_RIGHT)
        assertTrue(nav.pressRow(CENTRE))            // starts the track: on to the player
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertTrue(nav.press(BACK))
        assertTrue(nav.pressRow(BACK))              // track list back to the covers
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
    }

    @Test fun diagnosticsClicksOnlyOnTheWayOut() {
        val nav = PlayerNav(2)
        nav.openSettings(); nav.showDiagnostics()
        assertFalse(nav.press(RING_RIGHT))
        assertFalse(nav.press(ARROW_FWD))
        assertTrue(nav.press(BACK))
        assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
    }

    // --- settings rows: SettingsNav.Action.None is the silent case ---

    private val rows = listOf(
        SettingsRow("a", "A"),
        SettingsRow("b", "B", RowValue(0, listOf("Off", "On"))),
        SettingsRow("c", "C", enabled = false),
    )

    @Test fun settingsRowsStopClickingAtTheEnds() {
        val nav = SettingsNav()
        assertEquals(SettingsNav.Action.None, nav.onKey(RING_LEFT, rows))
        assertEquals(SettingsNav.Action.Redraw, nav.onKey(RING_RIGHT, rows))
        assertEquals(SettingsNav.Action.Redraw, nav.onKey(RING_RIGHT, rows))
        assertEquals(SettingsNav.Action.None, nav.onKey(RING_RIGHT, rows))
        assertEquals(SettingsNav.Action.None, nav.onKey(CENTRE, rows))   // a disabled info row
    }

    @Test fun aValueStopsClickingAtItsEnds() {
        val nav = SettingsNav()
        nav.onKey(RING_RIGHT, rows)
        assertEquals(SettingsNav.Action.Redraw, nav.onKey(CENTRE, rows))
        assertEquals(SettingsNav.Action.None, nav.onKey(RING_LEFT, rows))
        assertEquals(SettingsNav.Action.Preview("b", 1), nav.onKey(RING_RIGHT, rows))
        assertEquals(SettingsNav.Action.None, nav.onKey(RING_RIGHT, rows))
        assertEquals(SettingsNav.Action.Commit("b", 1), nav.onKey(BACK, rows))
    }

    // --- the play-mode menu: Ignored is the silent case ---

    @Test fun theModeMenuStopsClickingAtItsEnds() {
        val menu = ModeMenu()
        menu.open(app.studiopocket.player.library.PlayMode.NORMAL)
        assertEquals(ModeMenu.Result.Ignored, menu.onKey(RING_LEFT))
        repeat(ModeMenu.OPTIONS.lastIndex) { assertEquals(ModeMenu.Result.Moved, menu.onKey(RING_RIGHT)) }
        assertEquals(ModeMenu.Result.Ignored, menu.onKey(RING_RIGHT))
        assertEquals(ModeMenu.Result.Closed, menu.onKey(BACK))
    }
}
