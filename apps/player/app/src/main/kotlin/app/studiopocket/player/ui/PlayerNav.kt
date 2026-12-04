// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

/**
 * Pure navigation model for the ring + buttons. The activity feeds it key names and
 * applies the returned action. Kept free of Android types so it is unit-tested on the JVM.
 *
 * Groups: ring/arrows move between the squares (Recent, the user's groups, All), stopping at
 * either end; centre opens the selected group's cover flow, except an empty one (Recent before
 * anything has been played). In flat mode (nobody has made a group yet) there is no groups
 * screen and Home is All's cover flow, exactly as before groups existed.
 *
 * Home: the open group's cover flow. Ring/arrows move between its playlists, stopping at either
 * end rather than wrapping, since the ring overshoots easily. Centre opens the selected playlist's
 * track list; play starts it straight away; back returns to the groups screen on the same square.
 * Each group remembers its position while its key is still there.
 *
 * Tracks: the selected playlist's rows, a Resume or Play row first and then every track. The ring
 * moves between them, stopping at either end; centre (or play, when nothing is loaded) starts the
 * row and shows the player; back returns to the cover flow. While that playlist is playing its
 * first row is Pause: centre there pauses it and stays on the list. The arrow buttons do nothing here.
 *
 * Player: the arrow buttons skip tracks, stopping at the first and last. The ring only browses: it
 * moves a cursor over the playlist's tracks (stopping at either end) and the screen shows that
 * track; centre plays it. Centre with nothing browsed toggles pause. A browse ends when centre picks
 * the track, an arrow skips, back is pressed, or the activity's idle timeout calls [endBrowse]; the
 * screen then shows the playing track again. Back with no browse returns to the track list of the
 * playlist it came from while playback continues. Turning the ring is too easy to do by accident for it to change
 * what is playing.
 *
 * Back pressed twice quickly on the groups screen, a cover flow or a track list jumps to Now Playing ([BackDouble],
 * [showPlayer]) when something is playing or paused.
 *
 * Settings (opened by holding Back on the root screen, see [BackHold]) is driven by its own
 * controller; the nav only passes play/pause through so playback stays controllable. Diagnostics
 * hangs off Settings.
 *
 * The play/pause button (and headset/media keys) pauses or resumes whatever is loaded from any
 * screen, without moving; only when nothing is loaded does it act as centre. Centre always navigates.
 */
class PlayerNav(playlistCount: Int) {
    enum class Screen { GROUPS, HOME, TRACKS, PLAYER, SETTINGS, DIAGNOSTICS }

    /**
     * Everything a key can move: compared before and after a key to tell whether it did anything, so a
     * key at the end of a list does not click.
     */
    data class Position(val screen: Screen, val group: Int, val selected: Int, val browsing: Int?, val row: Int = 0)

    /** What navigation needs to know about one square: a stable key and how many playlists it opens onto. */
    data class Group(val key: String, val size: Int)

    sealed class Action {
        object None : Action()
        data class PlaySelected(val index: Int) : Action()
        data class OpenedGroup(val group: Int) : Action()
        object BackToGroups : Action()
        object TogglePause : Action()
        object NextTrack : Action()
        object PreviousTrack : Action()
        /** Play track [index] of the loaded playlist: centre after browsing to it with the ring. */
        data class PlayTrack(val index: Int) : Action()
        /** Start playlist [index] of the open group at its track [track], from that track's beginning: a row of the track list. */
        data class PlayFrom(val index: Int, val track: Int) : Action()
        object Redraw : Action()
    }

    var screen = Screen.HOME; private set
    var groups: List<Group> = emptyList(); private set
    var flat = true; private set
    /** The selected square on the groups screen, and the group whose cover flow is open. */
    var group = 0; private set
    /** Position in the open cover flow. */
    var selected = 0; private set
    /** On the player screen: the track the ring has browsed to, or null when it shows the playing track. */
    var browsing: Int? = null; private set
    /** On the track list: 0 is the Resume or Play row, n is track n - 1. */
    var row = 0; private set
    private val positions = HashMap<String, Int>()

    init {
        setGroups(listOf(Group(ALL_KEY, playlistCount)), flat = true)
    }

    val position: Position get() = Position(screen, group, selected, browsing, row)

    /** All is always the last group. */
    val isAllOpen: Boolean get() = group == groups.lastIndex
    /** The open group's playlists. */
    val itemCount: Int get() = groups[group].size
    /** Where settings opens from and closes to: the groups screen, or the cover flow in flat mode. */
    val isRoot: Boolean get() = screen == if (flat) Screen.HOME else Screen.GROUPS

    /**
     * Called whenever the groups are rebuilt (library reload, Recent refreshed). Keeps the
     * selection on the same key, clamps every remembered position, and goes back to the groups
     * screen if the open group has gone. Switching between flat and grouped goes to the new home.
     */
    fun setGroups(next: List<Group>, flat: Boolean) {
        require(next.isNotEmpty()) { "there is always an All group" }
        val openKey = groups.getOrNull(group)?.key
        val modeChanged = groups.isEmpty() || flat != this.flat
        // [selected] belongs to the open group in a cover flow, a track list or the player, and always in
        // flat mode (settings opens from the cover flow there); on the groups screen and settings it is stale.
        val selectionLive = this.flat || screen == Screen.HOME || screen == Screen.TRACKS || screen == Screen.PLAYER
        if (selectionLive && openKey != null) positions[openKey] = selected
        groups = next
        this.flat = flat
        positions.keys.retainAll(next.map { it.key }.toSet())
        next.forEach { g -> positions[g.key]?.let { positions[g.key] = it.coerceIn(0, maxOf(0, g.size - 1)) } }
        val same = if (modeChanged) -1 else next.indexOfFirst { it.key == openKey }
        when {
            flat -> { group = next.lastIndex; if (screen == Screen.GROUPS) screen = Screen.HOME }
            same >= 0 -> group = same
            else -> { group = initialGroup(); if (screen == Screen.HOME || screen == Screen.TRACKS) { screen = Screen.GROUPS; row = 0 } }
        }
        // An empty Recent has no items: clamp to 0 rather than to an empty range.
        selected = (positions[groups[group].key] ?: 0).coerceIn(0, maxOf(0, itemCount - 1))
        // A track list needs a playlist to show.
        if (screen == Screen.TRACKS && itemCount == 0) { screen = Screen.HOME; row = 0 }
    }

    /**
     * [hasPlayback]: a playlist is loaded (playing or paused), so the play/pause button toggles it in place.
     * [playingTrack] and [trackCount] describe the loaded playlist, for browsing it with the ring.
     * [openTrackCount] is how many tracks the selected playlist has, for its track list, and
     * [openPlaying] whether it is the one playing right now (not paused): its first row is then Pause.
     */
    fun onKey(keyName: String, hasPlayback: Boolean = false, playingTrack: Int = 0, trackCount: Int = 0, openTrackCount: Int = 0, openPlaying: Boolean = false): Action =
        if (hasPlayback && keyName in MEDIA_KEYS) Action.TogglePause else navigate(keyName, playingTrack, trackCount, openTrackCount, openPlaying)

    /** Ends a browse (the idle timeout); true when the screen has to go back to the playing track. */
    fun endBrowse(): Boolean {
        if (browsing == null) return false
        browsing = null
        return true
    }

    private fun navigate(keyName: String, playingTrack: Int, trackCount: Int, openTrackCount: Int, openPlaying: Boolean): Action = when (screen) {
        Screen.GROUPS -> when (keyName) {
            "KEYCODE_DPAD_UP", "KEYCODE_DPAD_LEFT" -> moveGroup(-1)
            "KEYCODE_DPAD_DOWN", "KEYCODE_DPAD_RIGHT" -> moveGroup(1)
            "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER", "KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_HEADSETHOOK" -> openGroup()
            else -> Action.None
        }
        Screen.HOME -> when (keyName) {
            "KEYCODE_DPAD_UP", "KEYCODE_DPAD_LEFT" -> moveSelection(-1)
            "KEYCODE_DPAD_DOWN", "KEYCODE_DPAD_RIGHT" -> moveSelection(1)
            // Centre opens the playlist's track list; play (only reached with nothing loaded) starts it straight away.
            "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER" ->
                if (groups[group].size == 0) Action.None else { screen = Screen.TRACKS; row = 0; Action.Redraw }
            "KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_HEADSETHOOK" ->
                if (groups[group].size == 0) Action.None else { screen = Screen.PLAYER; browsing = null; Action.PlaySelected(selected) }
            "KEYCODE_BACK" -> if (flat) Action.None else { leaveCoverFlow(); Action.BackToGroups }
            else -> Action.None
        }
        Screen.TRACKS -> when (keyName) {
            "KEYCODE_DPAD_UP" -> moveRow(-1, openTrackCount)
            "KEYCODE_DPAD_DOWN" -> moveRow(1, openTrackCount)
            "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER", "KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_HEADSETHOOK" -> startRow(openTrackCount, openPlaying)
            "KEYCODE_BACK" -> { screen = Screen.HOME; row = 0; Action.Redraw }
            else -> Action.None
        }
        Screen.PLAYER -> when (keyName) {
            "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER" -> {
                val picked = browsing
                browsing = null
                if (picked != null && picked != playingTrack) Action.PlayTrack(picked) else Action.TogglePause
            }
            "KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_MEDIA_PAUSE", "KEYCODE_HEADSETHOOK" -> Action.TogglePause
            "KEYCODE_DPAD_UP" -> browse(-1, playingTrack, trackCount)
            "KEYCODE_DPAD_DOWN" -> browse(1, playingTrack, trackCount)
            "KEYCODE_DPAD_RIGHT", "KEYCODE_MEDIA_NEXT" -> { browsing = null; Action.NextTrack }
            "KEYCODE_DPAD_LEFT", "KEYCODE_MEDIA_PREVIOUS" -> { browsing = null; Action.PreviousTrack }
            // Up one level: the track list of the playlist it came from ([showTracks] then puts the highlight on the playing track).
            "KEYCODE_BACK" -> if (browsing != null) { browsing = null; Action.Redraw } else { screen = Screen.TRACKS; row = 0; Action.Redraw }
            else -> Action.None
        }
        Screen.SETTINGS -> when (keyName) {
            "KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_MEDIA_PAUSE", "KEYCODE_HEADSETHOOK" -> Action.TogglePause
            else -> Action.None
        }
        Screen.DIAGNOSTICS -> when (keyName) {
            "KEYCODE_BACK", "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER" -> { screen = Screen.SETTINGS; Action.Redraw }
            else -> Action.None
        }
    }

    /** After [Action.OpenedGroup]: start on the playing playlist when it is in the group. */
    fun focusPlaylist(index: Int) {
        if (screen == Screen.HOME && index in 0 until groups[group].size) selected = index
    }

    /** Home for this mode: the groups screen, or the flat cover flow. Used when storage goes away and when settings closes. */
    fun showRoot() {
        browsing = null
        row = 0
        if (flat) { screen = Screen.HOME; return }
        if (screen == Screen.HOME || screen == Screen.TRACKS) leaveCoverFlow() else screen = Screen.GROUPS
    }

    /** On the track list: moves the highlight to [row] (0 is Resume or Play, n is track n - 1) of a playlist with [trackCount] tracks. */
    fun showTracks(row: Int, trackCount: Int) {
        if (screen == Screen.TRACKS) this.row = row.coerceIn(0, maxOf(0, trackCount))
    }

    /** The track list's playlist was reloaded and now has [trackCount] tracks: keeps the highlight on a row that exists. */
    fun clampRow(trackCount: Int) { row = row.coerceIn(0, maxOf(0, trackCount)) }

    /** The track list's playlist has gone (a reload, a card pulled out): back to its cover flow. */
    fun closeTracks() {
        if (screen == Screen.TRACKS) { screen = Screen.HOME; row = 0 }
    }

    /**
     * Straight to Now Playing (Back pressed twice), from the groups screen, a cover flow or a track list, with
     * cover flow [group] open on playlist [index] behind it, so Back from Now Playing lands there.
     * False, and nothing changes, from anywhere else or for a group or index that does not exist.
     */
    fun showPlayer(group: Int, index: Int): Boolean {
        if (screen != Screen.GROUPS && screen != Screen.HOME && screen != Screen.TRACKS) return false
        if (group !in groups.indices || index !in 0 until groups[group].size) return false
        if (screen == Screen.HOME || screen == Screen.TRACKS) positions[groups[this.group].key] = selected
        row = 0
        this.group = group
        selected = index
        browsing = null
        screen = Screen.PLAYER
        return true
    }

    fun openSettings() { if (isRoot) screen = Screen.SETTINGS }
    fun closeSettings() = showRoot()
    fun showDiagnostics() { screen = Screen.DIAGNOSTICS }

    private fun openGroup(): Action {
        if (groups[group].size == 0 && !isAllOpen) return Action.None
        screen = Screen.HOME
        selected = (positions[groups[group].key] ?: 0).coerceIn(0, maxOf(0, itemCount - 1))
        return Action.OpenedGroup(group)
    }

    private fun leaveCoverFlow() {
        positions[groups[group].key] = selected
        screen = Screen.GROUPS
    }

    /** Recent first unless it is empty, so the first centre press always does something. */
    private fun initialGroup(): Int = if (groups[0].size > 0 || groups.size == 1) 0 else 1

    private fun moveGroup(delta: Int): Action {
        val target = (group + delta).coerceIn(0, groups.size - 1)
        if (target == group) return Action.None
        group = target
        return Action.Redraw
    }

    /** Moves the browse cursor from where it is (the playing track to start with), stopping at either end. */
    private fun browse(delta: Int, playingTrack: Int, trackCount: Int): Action {
        if (trackCount <= 0) return Action.None
        val from = browsing ?: playingTrack.coerceIn(0, trackCount - 1)
        val target = (from + delta).coerceIn(0, trackCount - 1)
        if (target == from) return Action.None
        // Back on the playing track is no browse at all: the screen shows it as playing again.
        browsing = if (target == playingTrack) null else target
        return Action.Redraw
    }

    /** Moves the track list's highlight over its 1 + [trackCount] rows, stopping at either end. */
    private fun moveRow(delta: Int, trackCount: Int): Action {
        val target = (row + delta).coerceIn(0, maxOf(0, trackCount))
        if (target == row) return Action.None
        row = target
        return Action.Redraw
    }

    /**
     * Starts the highlighted row: the playlist where it left off (row 0), or one of its tracks from
     * the top. Row 0 of the playlist that is playing is Pause: it pauses, and the list stays.
     */
    private fun startRow(trackCount: Int, playing: Boolean): Action {
        if (groups[group].size == 0) return Action.None
        val picked = row.coerceIn(0, maxOf(0, trackCount))
        if (picked == 0 && playing) return Action.TogglePause
        screen = Screen.PLAYER
        browsing = null
        return if (picked == 0) Action.PlaySelected(selected) else Action.PlayFrom(selected, picked - 1)
    }

    private fun moveSelection(delta: Int): Action {
        val target = (selected + delta).coerceIn(0, maxOf(0, itemCount - 1))
        if (target == selected) return Action.None
        selected = target
        return Action.Redraw
    }

    companion object {
        const val ALL_KEY = "all"
        private val MEDIA_KEYS = setOf("KEYCODE_MEDIA_PLAY_PAUSE", "KEYCODE_MEDIA_PLAY", "KEYCODE_MEDIA_PAUSE", "KEYCODE_HEADSETHOOK")
    }
}
