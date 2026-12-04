// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class ListWindowTest {
    @Test fun aListThatFitsNeverScrolls() {
        assertEquals(0, ListWindow.top(0, 3, visible = 6, count = 4))
        assertEquals(0, ListWindow.top(2, 5, visible = 6, count = 6))
    }

    @Test fun theWindowMovesOnlyWhenTheSelectionWouldLeaveIt() {
        // Rows 0..3 showing of 10: moving within them leaves the window alone.
        assertEquals(0, ListWindow.top(0, 3, visible = 4, count = 10))
        // One past the bottom scrolls by one row.
        assertEquals(1, ListWindow.top(0, 4, visible = 4, count = 10))
        // Back up inside the window: it stays.
        assertEquals(1, ListWindow.top(1, 2, visible = 4, count = 10))
        // Above the top scrolls up to it.
        assertEquals(0, ListWindow.top(1, 0, visible = 4, count = 10))
    }

    @Test fun aJumpBringsTheSelectionToTheNearestEdge() {
        assertEquals(6, ListWindow.top(0, 9, visible = 4, count = 10))
        assertEquals(2, ListWindow.top(6, 2, visible = 4, count = 10))
    }

    @Test fun fewerVisibleRowsKeepTheSelectionOnScreen() {
        // The bar along the bottom appears: six rows become four, and the selected row 5 must still show.
        assertEquals(2, ListWindow.top(0, 5, visible = 4, count = 10))
        // And the window never runs past the end when the list shrinks.
        assertEquals(1, ListWindow.top(6, 4, visible = 4, count = 5))
    }
}
