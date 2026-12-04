// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

/**
 * Which rows of a list are on screen. The window only moves when the selected row would leave it,
 * so stepping through a list scrolls a row at a time at the edges and not at all in between. Pure,
 * so it is unit-tested on the JVM.
 */
object ListWindow {
    /**
     * The first visible row, given the one that was first ([top]), the [selected] row, how many rows
     * are [visible] and how many there are ([count]).
     */
    fun top(top: Int, selected: Int, visible: Int, count: Int): Int {
        if (visible <= 0 || count <= visible) return 0
        var t = top
        if (selected < t) t = selected
        if (selected >= t + visible) t = selected - visible + 1
        return t.coerceIn(0, count - visible)
    }
}
