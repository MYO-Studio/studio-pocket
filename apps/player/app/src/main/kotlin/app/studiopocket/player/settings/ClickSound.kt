// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.settings

/**
 * The click on each ring step and button press. The Y2's window policy
 * (PhoneWindowManager.interceptKeyBeforeQueueing in the stock 3.2.0 android.policy.jar) calls
 * AudioManager.playSoundEffect(FX_KEY_CLICK) on every DPAD, Centre, Back, Home, Menu and Play key down,
 * before the app sees the key, and AudioManager only plays it while Settings.System.SOUND_EFFECTS_ENABLED
 * is non-zero. That clicked at the end of a list too, where nothing moves. So the player owns the click:
 * it keeps the system value at 0, keeps the on/off setting itself, and clicks only for a key that did
 * something ([ClickPlayer]). Pure, so it is unit-tested on the JVM.
 */
object ClickSound {
    val LABELS = listOf("Off", "On")

    /** The volume [ClickPlayer] passes to the two-argument playSoundEffect: below 0 is the system's own click level. */
    const val SYSTEM_VOLUME = -1f

    /** The row index for the setting. */
    fun toIndex(on: Boolean): Int = if (on) 1 else 0

    /** The setting for row [index]. */
    fun fromIndex(index: Int): Boolean = index == 1

    /**
     * The player's setting at start: the one it stored, or, the first time (nothing stored yet), the
     * system value the setting used to be (absent reads as 0, as AudioManager does), so an update keeps
     * the choice.
     */
    fun migrate(stored: Boolean?, systemValue: Int): Boolean = stored ?: (systemValue != 0)
}
