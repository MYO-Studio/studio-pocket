// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import app.studiopocket.player.ui.PlayerNav.Group
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerNavTest {
    private val CENTRE = "KEYCODE_DPAD_CENTER"
    private val NEXT = "KEYCODE_DPAD_DOWN"
    private val PREV = "KEYCODE_DPAD_UP"
    private val BACK = "KEYCODE_BACK"
    private val PLAY_PAUSE = "KEYCODE_MEDIA_PLAY_PAUSE"

    /** Recent (with [recent] playlists), two user groups of 2 and 1, and All of 5. */
    private fun grouped(recent: Int = 2): PlayerNav = PlayerNav(0).apply {
        setGroups(listOf(Group("recent", recent), Group("g-a", 2), Group("g-b", 1), Group("all", 5)), flat = false)
    }

    // --- flat mode: no groups yet, the cover flow as it always was ---

    @Test
    fun ringMovesThroughPlaylistsAndStopsAtEitherEnd() {
        val nav = PlayerNav(2)
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(2, nav.itemCount)
        assertEquals(PlayerNav.Action.None, nav.onKey(PREV)); assertEquals(0, nav.selected)
        nav.onKey(NEXT); assertEquals(1, nav.selected)
        assertEquals(PlayerNav.Action.None, nav.onKey(NEXT)); assertEquals(1, nav.selected)
        nav.onKey(PREV); assertEquals(0, nav.selected)
    }

    // --- player screen: the ring browses tracks, the arrows skip, centre plays the browsed track ---

    /** On the player screen; [key] presses a key with track [playing] of 4 loaded. */
    /** On the player screen: centre opens the first playlist's track list, centre again starts it. */
    private fun playingNav(): PlayerNav = PlayerNav(2).apply { onKey(CENTRE); onKey(CENTRE) }
    private fun PlayerNav.key(name: String, playing: Int) = onKey(name, hasPlayback = true, playingTrack = playing, trackCount = 4)

    @Test
    fun ringBrowsesTracksWithoutChangingThemAndStopsAtTheLast() {
        val nav = playingNav()
        assertEquals(PlayerNav.Action.Redraw, nav.key(NEXT, playing = 1)); assertEquals(2, nav.browsing)
        assertEquals(PlayerNav.Action.Redraw, nav.key(NEXT, playing = 1)); assertEquals(3, nav.browsing)
        assertEquals(PlayerNav.Action.None, nav.key(NEXT, playing = 1)); assertEquals(3, nav.browsing)
        assertEquals(PlayerNav.Action.PlayTrack(3), nav.key(CENTRE, playing = 1))
        assertEquals(null, nav.browsing)
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
    }

    @Test
    fun ringStopsAtTheFirstTrack() {
        val nav = playingNav()
        assertEquals(PlayerNav.Action.None, nav.key(PREV, playing = 0)); assertEquals(null, nav.browsing)
        nav.key(PREV, playing = 2); nav.key(PREV, playing = 2)
        assertEquals(0, nav.browsing)
        assertEquals(PlayerNav.Action.None, nav.key(PREV, playing = 2)); assertEquals(0, nav.browsing)
    }

    @Test
    fun ringBackOntoThePlayingTrackEndsTheBrowseAndCentreThenPauses() {
        val nav = playingNav()
        nav.key(NEXT, playing = 1)
        assertEquals(PlayerNav.Action.Redraw, nav.key(PREV, playing = 1)); assertEquals(null, nav.browsing)
        assertEquals(PlayerNav.Action.TogglePause, nav.key(CENTRE, playing = 1))
        assertEquals(PlayerNav.Action.TogglePause, nav.key("KEYCODE_ENTER", playing = 1))
    }

    @Test
    fun arrowButtonsSkipTracksAndEndABrowse() {
        val nav = playingNav()
        nav.key(NEXT, playing = 1)
        assertEquals(PlayerNav.Action.NextTrack, nav.key("KEYCODE_DPAD_RIGHT", playing = 1)); assertEquals(null, nav.browsing)
        nav.key(NEXT, playing = 1)
        assertEquals(PlayerNav.Action.PreviousTrack, nav.key("KEYCODE_DPAD_LEFT", playing = 1)); assertEquals(null, nav.browsing)
        assertEquals(PlayerNav.Action.NextTrack, nav.key("KEYCODE_MEDIA_NEXT", playing = 1))
    }

    @Test
    fun backEndsABrowseBeforeItLeavesThePlayer() {
        val nav = playingNav()
        nav.key(NEXT, playing = 0)
        assertEquals(PlayerNav.Action.Redraw, nav.key(BACK, playing = 0))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen); assertEquals(null, nav.browsing)
        nav.key(BACK, playing = 0)
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
    }

    @Test
    fun theIdleTimeoutEndsABrowseOnce() {
        val nav = playingNav()
        assertFalse(nav.endBrowse())
        nav.key(NEXT, playing = 0)
        assertTrue(nav.endBrowse()); assertEquals(null, nav.browsing)
        assertFalse(nav.endBrowse())
    }

    @Test
    fun playPauseButtonStillTogglesWhileBrowsing() {
        val nav = playingNav()
        nav.key(NEXT, playing = 0)
        assertEquals(PlayerNav.Action.TogglePause, nav.key(PLAY_PAUSE, playing = 0))
    }

    @Test
    fun anEmptyPlaylistHasNothingToBrowse() {
        val nav = playingNav()
        assertEquals(PlayerNav.Action.None, nav.onKey(NEXT, hasPlayback = true, playingTrack = 0, trackCount = 0))
        assertEquals(null, nav.browsing)
    }

    @Test
    fun centreOpensTheTrackListThenPlaysAndBackClimbsOutALevelAtATime() {
        val nav = PlayerNav(2)
        nav.onKey("KEYCODE_DPAD_RIGHT")
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(CENTRE))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
        assertEquals(0, nav.row)
        assertEquals(PlayerNav.Action.PlaySelected(1), nav.onKey(CENTRE))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey("KEYCODE_MEDIA_PLAY_PAUSE"))
        assertEquals(PlayerNav.Action.NextTrack, nav.onKey("KEYCODE_DPAD_RIGHT"))
        assertEquals(PlayerNav.Action.PreviousTrack, nav.onKey("KEYCODE_DPAD_LEFT"))
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(1, nav.selected)
        assertEquals(PlayerNav.Action.None, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
    }

    @Test
    fun emptyLibraryHasNoItemsAndCentreDoesNothing() {
        val nav = PlayerNav(0)
        assertEquals(0, nav.itemCount)
        assertEquals(PlayerNav.Action.None, nav.onKey(NEXT))
        assertEquals(PlayerNav.Action.None, nav.onKey("KEYCODE_ENTER"))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        nav.setGroups(listOf(Group("all", 0)), flat = true)   // must not throw
    }

    @Test
    fun settingsPassesPlayPauseAndDiagnosticsReturnsToSettings() {
        val nav = PlayerNav(1)
        nav.openSettings(); assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey("KEYCODE_MEDIA_PLAY_PAUSE"))
        assertEquals(PlayerNav.Action.None, nav.onKey("KEYCODE_DPAD_DOWN"))
        nav.showDiagnostics(); nav.onKey("KEYCODE_BACK")
        assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
        nav.closeSettings(); assertEquals(PlayerNav.Screen.HOME, nav.screen)
    }

    @Test
    fun aReloadInSettingsKeepsTheFlatSelection() {
        val nav = PlayerNav(3)
        repeat(2) { nav.onKey(NEXT) }
        nav.openSettings()
        nav.setGroups(listOf(Group("all", 3)), flat = true)
        nav.closeSettings()
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(2, nav.selected)
    }

    @Test
    fun selectionSurvivesALibraryShrinking() {
        val nav = PlayerNav(3)
        repeat(3) { nav.onKey(NEXT) }
        assertEquals(2, nav.selected)
        nav.setGroups(listOf(Group("all", 1)), flat = true)
        assertEquals(0, nav.selected)
        nav.setGroups(listOf(Group("all", 0)), flat = true)
        assertEquals(0, nav.selected)
        assertEquals(PlayerNav.Action.None, nav.onKey(CENTRE))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
    }

    // --- groups ---

    @Test
    fun theGroupsScreenMovesBetweenSquaresAndStopsAtTheEnds() {
        val nav = grouped()
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(0, nav.group)
        assertEquals(PlayerNav.Action.None, nav.onKey(PREV))
        repeat(3) { assertEquals(PlayerNav.Action.Redraw, nav.onKey(NEXT)) }
        assertEquals(3, nav.group)
        assertEquals(PlayerNav.Action.None, nav.onKey(NEXT))
        assertEquals(PlayerNav.Action.None, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
    }

    @Test
    fun centreOpensAGroupAndBackReturnsToTheSameSquare() {
        val nav = grouped()
        nav.onKey(NEXT)
        assertEquals(PlayerNav.Action.OpenedGroup(1), nav.onKey(CENTRE))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(0, nav.selected)
        nav.onKey(NEXT)
        nav.onKey(CENTRE)
        assertEquals(PlayerNav.Action.PlaySelected(1), nav.onKey(CENTRE))
        nav.onKey(BACK)
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(1, nav.group)
        assertEquals(1, nav.selected)
        assertEquals(PlayerNav.Action.BackToGroups, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(1, nav.group)
    }

    @Test
    fun aCoverFlowHoldsOnlyItsGroupsPlaylists() {
        val nav = grouped()
        nav.onKey(NEXT); nav.onKey(CENTRE)
        assertEquals(2, nav.itemCount)
        nav.onKey(NEXT)
        assertEquals(PlayerNav.Action.None, nav.onKey(NEXT))
        nav.onKey(BACK)
        repeat(2) { nav.onKey(NEXT) }
        nav.onKey(CENTRE)
        assertEquals(3, nav.group)
        assertEquals(5, nav.itemCount)
        repeat(5) { nav.onKey(NEXT) }
        assertEquals(4, nav.selected)
        nav.onKey(CENTRE)
        assertEquals(PlayerNav.Action.PlaySelected(4), nav.onKey(CENTRE))
    }

    // --- settings with groups: opens from the groups screen and closes back to it ---

    @Test
    fun settingsOpensOnlyFromTheGroupsScreenAndClosesBackToIt() {
        val nav = grouped()
        assertTrue(nav.isRoot)
        nav.onKey(CENTRE)
        assertFalse(nav.isRoot)
        nav.openSettings(); assertEquals(PlayerNav.Screen.HOME, nav.screen)
        nav.onKey(CENTRE)
        nav.openSettings(); assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
        nav.onKey(CENTRE)
        nav.openSettings(); assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        nav.onKey(BACK); nav.onKey(BACK); nav.onKey(BACK); nav.onKey(NEXT)
        nav.openSettings(); assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
        assertEquals(PlayerNav.Action.None, nav.onKey(BACK))
        nav.showDiagnostics(); nav.onKey(BACK)
        assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
        nav.closeSettings()
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(1, nav.group)
    }

    @Test
    fun aReloadInSettingsLeavesTheSquaresPositionsAlone() {
        // The selection left over from All's cover flow must not land on g-a's remembered position.
        val nav = grouped()
        repeat(3) { nav.onKey(NEXT) }
        nav.onKey(CENTRE); repeat(3) { nav.onKey(NEXT) }; nav.onKey(BACK)
        nav.onKey(PREV); nav.onKey(PREV)
        nav.openSettings()
        nav.setGroups(listOf(Group("recent", 2), Group("g-a", 2), Group("g-b", 1), Group("all", 5)), flat = false)
        nav.closeSettings()
        assertEquals(1, nav.group)
        nav.onKey(CENTRE)
        assertEquals(0, nav.selected)
    }

    @Test
    fun anEmptyRecentIsInertAndNotTheFirstSelection() {
        val nav = grouped(recent = 0)
        assertEquals(1, nav.group)
        nav.onKey(PREV)
        assertEquals(0, nav.group)
        assertEquals(PlayerNav.Action.None, nav.onKey(CENTRE))
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(0, grouped(recent = 3).group)
    }

    @Test
    fun aReloadWhileOnAnEmptyRecentKeepsItSelected() {
        // The screen times out on the dimmed Recent; the resume reloads the same groups.
        val nav = grouped(recent = 0)
        nav.onKey(PREV)
        nav.setGroups(listOf(Group("recent", 0), Group("g-a", 2), Group("g-b", 1), Group("all", 5)), flat = false)
        assertEquals(0, nav.group)
        assertEquals(0, nav.selected)
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
    }

    @Test
    fun settingsClosesToTheNewRootAfterTheModeChanges() {
        // Flat until the first group is saved; the reload comes while diagnostics is open.
        val nav = PlayerNav(2)
        nav.openSettings(); nav.showDiagnostics()
        nav.setGroups(listOf(Group("recent", 0), Group("g-a", 1), Group("all", 2)), flat = false)
        assertEquals(PlayerNav.Screen.DIAGNOSTICS, nav.screen)
        nav.onKey(BACK)
        assertEquals(PlayerNav.Screen.SETTINGS, nav.screen)
        nav.closeSettings()
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(1, nav.group)
    }

    @Test
    fun eachGroupRemembersItsPositionAndOpensOnThePlayingPlaylist() {
        val nav = grouped()
        nav.onKey(NEXT); nav.onKey(CENTRE); nav.onKey(NEXT)
        nav.onKey(BACK); nav.onKey(NEXT); nav.onKey(NEXT)
        nav.onKey(CENTRE)
        assertEquals(0, nav.selected)
        repeat(3) { nav.onKey(NEXT) }
        assertEquals(3, nav.selected)
        nav.onKey(BACK); nav.onKey(PREV); nav.onKey(PREV)
        nav.onKey(CENTRE)
        assertEquals(1, nav.selected)
        nav.focusPlaylist(0)
        assertEquals(0, nav.selected)
        nav.focusPlaylist(7)
        assertEquals(0, nav.selected)
    }

    @Test
    fun aReloadClampsPositionsAndLeavesAGroupThatHasGone() {
        val nav = grouped()
        repeat(3) { nav.onKey(NEXT) }
        nav.onKey(CENTRE)
        repeat(5) { nav.onKey(NEXT) }
        nav.setGroups(listOf(Group("recent", 2), Group("g-a", 2), Group("g-b", 1), Group("all", 3)), flat = false)
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(2, nav.selected)

        nav.onKey(BACK); nav.onKey(PREV); nav.onKey(PREV); nav.onKey(CENTRE)
        nav.onKey(NEXT)
        nav.setGroups(listOf(Group("recent", 2), Group("g-b", 1), Group("all", 3)), flat = false)
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(0, nav.group)
    }

    @Test
    fun recentGrowingOrShrinkingKeepsTheSelectedSquare() {
        val nav = grouped(recent = 0)
        nav.onKey(NEXT)
        assertEquals(2, nav.group)
        nav.setGroups(listOf(Group("recent", 1), Group("g-a", 2), Group("g-b", 1), Group("all", 5)), flat = false)
        assertEquals(2, nav.group)
    }

    @Test
    fun switchingBetweenFlatAndGroupsGoesToTheNewHome() {
        val nav = PlayerNav(5)
        nav.onKey(NEXT)
        nav.setGroups(listOf(Group("recent", 0), Group("g-a", 2), Group("all", 5)), flat = false)
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertEquals(1, nav.group)
        nav.setGroups(listOf(Group("all", 5)), flat = true)
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(0, nav.group)
        assertTrue(nav.selected in 0 until nav.itemCount)
    }

    @Test
    fun showRootLeavesThePlayerForTheRightHome() {
        val nav = grouped()
        nav.onKey(CENTRE); nav.onKey(CENTRE); nav.onKey(CENTRE)
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        nav.showRoot()
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        val flat = PlayerNav(2)
        flat.onKey(CENTRE)
        flat.showRoot()
        assertEquals(PlayerNav.Screen.HOME, flat.screen)
    }

    // --- the play/pause button: pauses what is loaded from anywhere, otherwise acts as centre ---

    @Test
    fun playPauseTogglesLoadedPlaybackWithoutMovingFromGroupsOrCoverFlow() {
        val nav = grouped()
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey(PLAY_PAUSE, hasPlayback = true))
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        nav.onKey(CENTRE)
        nav.onKey(NEXT)
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey(PLAY_PAUSE, hasPlayback = true))
        assertEquals(PlayerNav.Screen.HOME, nav.screen)
        assertEquals(1, nav.selected)
        val flat = PlayerNav(2)
        assertEquals(PlayerNav.Action.TogglePause, flat.onKey(PLAY_PAUSE, hasPlayback = true))
        assertEquals(PlayerNav.Screen.HOME, flat.screen)
    }

    @Test
    fun playPauseActsAsCentreWhenNothingIsLoaded() {
        val nav = grouped()
        assertEquals(PlayerNav.Action.OpenedGroup(0), nav.onKey(PLAY_PAUSE))
        assertEquals(PlayerNav.Action.PlaySelected(0), nav.onKey(PLAY_PAUSE))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey(PLAY_PAUSE))
    }

    @Test
    fun centreStillNavigatesWhilePlaying() {
        val nav = grouped()
        assertEquals(PlayerNav.Action.OpenedGroup(0), nav.onKey(CENTRE, hasPlayback = true))
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(CENTRE, hasPlayback = true))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)
        assertEquals(PlayerNav.Action.PlaySelected(0), nav.onKey(CENTRE, hasPlayback = true))
    }

    @Test
    fun showPlayerOpensNowPlayingOverTheGivenCoverFlow() {
        val nav = PlayerNav(0)
        nav.setGroups(listOf(PlayerNav.Group("recent", 2), PlayerNav.Group("bedtime", 3), PlayerNav.Group("all", 5)), flat = false)
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen)
        assertTrue(nav.showPlayer(2, 4))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        assertEquals(2, nav.group)
        assertEquals(4, nav.selected)
        nav.onKey("KEYCODE_BACK")
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen)   // Back from Now Playing: that playlist's track list
        nav.onKey("KEYCODE_BACK")
        assertEquals(PlayerNav.Screen.HOME, nav.screen)     // and then its cover flow
        assertEquals(4, nav.selected)
    }

    @Test
    fun showPlayerOnlyFromTheGroupsScreenOrACoverFlow() {
        val nav = PlayerNav(0)
        nav.setGroups(listOf(PlayerNav.Group("all", 3)), flat = true)
        assertFalse(nav.showPlayer(0, 3))                   // no such playlist
        assertTrue(nav.showPlayer(0, 1))
        assertFalse(nav.showPlayer(0, 2))                   // already on Now Playing
    }

    // --- the track list: a Resume or Play row, then the playlist's tracks ---

    /** On the track list of the first of two playlists, which has [tracks] tracks. */
    private fun PlayerNav.row(key: String, tracks: Int = 3, playing: Boolean = false) = onKey(key, hasPlayback = playing, openTrackCount = tracks)

    @Test
    fun theRingMovesOverTheFirstRowAndEveryTrackAndStopsAtEitherEnd() {
        val nav = PlayerNav(2).apply { onKey(CENTRE) }
        assertEquals(PlayerNav.Action.None, nav.row(PREV)); assertEquals(0, nav.row)
        assertEquals(PlayerNav.Action.Redraw, nav.row(NEXT)); assertEquals(1, nav.row)
        nav.row(NEXT); nav.row(NEXT); assertEquals(3, nav.row)
        assertEquals(PlayerNav.Action.None, nav.row(NEXT)); assertEquals(3, nav.row)
        assertEquals(PlayerNav.Action.Redraw, nav.row(PREV)); assertEquals(2, nav.row)
        // The arrow buttons are for skipping tracks on the player; here they do nothing.
        assertEquals(PlayerNav.Action.None, nav.row("KEYCODE_DPAD_LEFT")); assertEquals(PlayerNav.Action.None, nav.row("KEYCODE_DPAD_RIGHT"))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen); assertEquals(2, nav.row)
    }

    @Test
    fun centreOnATrackRowStartsThatTrackAndOnTheFirstRowCarriesOn() {
        val nav = PlayerNav(2).apply { onKey(NEXT); onKey(CENTRE) }
        nav.row(NEXT); nav.row(NEXT)
        assertEquals(PlayerNav.Action.PlayFrom(1, 1), nav.row("KEYCODE_ENTER"))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen); assertEquals(null, nav.browsing)
        nav.onKey(BACK)
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen); assertEquals(0, nav.row)
        assertEquals(PlayerNav.Action.PlaySelected(1), nav.row(CENTRE))
    }

    @Test
    fun playOnTheTrackListStartsTheRowOnlyWhenNothingIsLoaded() {
        val nav = PlayerNav(2).apply { onKey(CENTRE) }
        nav.row(NEXT)
        // Something is playing: Play pauses it, and the list stays where it is.
        assertEquals(PlayerNav.Action.TogglePause, nav.row(PLAY_PAUSE, playing = true))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen); assertEquals(1, nav.row)
        assertEquals(PlayerNav.Action.PlayFrom(0, 0), nav.row(PLAY_PAUSE))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
    }

    @Test
    fun theFirstRowOfThePlaylistThatIsPlayingPausesAndStaysOnTheList() {
        val nav = PlayerNav(2).apply { onKey(CENTRE) }
        assertEquals(PlayerNav.Action.TogglePause, nav.onKey(CENTRE, hasPlayback = true, openTrackCount = 3, openPlaying = true))
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen); assertEquals(0, nav.row)
        // Paused, it is Resume again: centre carries on and shows the player.
        assertEquals(PlayerNav.Action.PlaySelected(0), nav.onKey(CENTRE, hasPlayback = true, openTrackCount = 3, openPlaying = false))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
        // A track row starts its track whether or not the playlist is playing.
        nav.onKey(BACK); nav.row(NEXT); nav.row(NEXT)
        assertEquals(PlayerNav.Action.PlayFrom(0, 1), nav.onKey(CENTRE, hasPlayback = true, openTrackCount = 3, openPlaying = true))
    }

    @Test
    fun playOnACoverStartsItWithoutTheTrackList() {
        val nav = PlayerNav(2)
        assertEquals(PlayerNav.Action.PlaySelected(0), nav.onKey(PLAY_PAUSE))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen)
    }

    @Test
    fun backFromTheTrackListReturnsToTheSameCoverAndTheNextVisitStartsAtTheTop() {
        val nav = grouped()
        nav.onKey(NEXT); nav.onKey(CENTRE); nav.onKey(NEXT); nav.onKey(CENTRE)
        nav.row(NEXT, tracks = 5); nav.row(NEXT, tracks = 5)
        assertEquals(PlayerNav.Action.Redraw, nav.onKey(BACK))
        assertEquals(PlayerNav.Screen.HOME, nav.screen); assertEquals(1, nav.group); assertEquals(1, nav.selected)
        nav.onKey(CENTRE)
        assertEquals(0, nav.row)
    }

    @Test
    fun showTracksPutsTheHighlightOnARowThatExists() {
        val nav = PlayerNav(2).apply { onKey(CENTRE) }
        nav.showTracks(3, trackCount = 5); assertEquals(3, nav.row)
        nav.showTracks(9, trackCount = 5); assertEquals(5, nav.row)
        nav.showTracks(-1, trackCount = 5); assertEquals(0, nav.row)
        nav.showTracks(4, trackCount = 5)
        nav.clampRow(2); assertEquals(2, nav.row)
        // Only on the track list: elsewhere it changes nothing.
        nav.onKey(BACK)
        nav.showTracks(3, trackCount = 5); assertEquals(0, nav.row)
    }

    @Test
    fun aTrackListSurvivesAReloadThatKeepsItsGroupAndClosesWhenItCannotStay() {
        val nav = grouped()
        nav.onKey(NEXT); nav.onKey(CENTRE); nav.onKey(NEXT); nav.onKey(CENTRE)
        nav.row(NEXT)
        nav.setGroups(listOf(Group("recent", 2), Group("g-a", 2), Group("g-b", 1), Group("all", 5)), flat = false)
        assertEquals(PlayerNav.Screen.TRACKS, nav.screen); assertEquals(1, nav.selected); assertEquals(1, nav.row)
        // Its group has gone: the groups screen.
        nav.setGroups(listOf(Group("recent", 2), Group("g-b", 1), Group("all", 5)), flat = false)
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen); assertEquals(0, nav.row)
        // The activity closes it when the playlist itself has gone.
        val flat = PlayerNav(2).apply { onKey(CENTRE) }
        flat.closeTracks()
        assertEquals(PlayerNav.Screen.HOME, flat.screen)
        // An emptied library leaves nothing to list.
        val emptied = PlayerNav(2).apply { onKey(CENTRE) }
        emptied.setGroups(listOf(Group("all", 0)), flat = true)
        assertEquals(PlayerNav.Screen.HOME, emptied.screen)
    }

    @Test
    fun showRootAndShowPlayerWorkFromTheTrackList() {
        val nav = grouped()
        nav.onKey(NEXT); nav.onKey(CENTRE); nav.onKey(NEXT); nav.onKey(CENTRE)
        assertTrue(nav.showPlayer(3, 4))
        assertEquals(PlayerNav.Screen.PLAYER, nav.screen); assertEquals(3, nav.group); assertEquals(4, nav.selected)
        nav.onKey(BACK); nav.onKey(BACK); nav.onKey(BACK)
        // The cover flow it was on when Back was pressed twice kept its place.
        nav.onKey(PREV); nav.onKey(PREV); nav.onKey(CENTRE)
        assertEquals(1, nav.group); assertEquals(1, nav.selected)
        nav.onKey(CENTRE)
        nav.showRoot()
        assertEquals(PlayerNav.Screen.GROUPS, nav.screen); assertEquals(1, nav.group)
    }
}
