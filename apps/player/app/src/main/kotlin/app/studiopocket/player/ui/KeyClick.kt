// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

/**
 * Which key presses click ([app.studiopocket.player.settings.ClickPlayer]). The keys are the ones the
 * Y2's window policy used to click on: the ring and arrows, Centre, Back and Play/Pause. Volume,
 * power and headset or Bluetooth media keys never click. A key clicks only when it did something: the
 * selection or screen moved, or an action ran. A ring step at the end of a list, or Back on the root
 * screen, is silent. Pure, so it is unit-tested on the JVM.
 */
object KeyClick {
    private val KEYS = setOf(
        "KEYCODE_DPAD_UP", "KEYCODE_DPAD_DOWN", "KEYCODE_DPAD_LEFT", "KEYCODE_DPAD_RIGHT",
        "KEYCODE_DPAD_CENTER", "KEYCODE_ENTER", "KEYCODE_BACK", "KEYCODE_MEDIA_PLAY_PAUSE",
    )

    fun isClickKey(keyName: String): Boolean = keyName in KEYS

    /** [keyName] made something happen ([acted]). */
    fun clicks(keyName: String, acted: Boolean): Boolean = acted && isClickKey(keyName)

    /** [keyName] moved the navigation from [before] to [after], or made something else happen ([acted]). */
    fun clicks(keyName: String, before: PlayerNav.Position, after: PlayerNav.Position, acted: Boolean): Boolean =
        clicks(keyName, acted || before != after)
}
