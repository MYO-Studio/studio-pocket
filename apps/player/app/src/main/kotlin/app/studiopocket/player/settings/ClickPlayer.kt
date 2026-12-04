// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.settings

import android.content.Context
import android.media.AudioManager
import android.provider.Settings
import android.util.Log

/**
 * Plays the key click for keys that did something ([ClickSound]). [takeOver] moves the setting from
 * Settings.System.SOUND_EFFECTS_ENABLED into [store] the first time and then keeps the system value at
 * 0, so the window policy stops clicking on every key. The click itself is
 * AudioManager.playSoundEffect(FX_KEY_CLICK, volume): in Android 4.4 the two-argument form does not
 * look at SOUND_EFFECTS_ENABLED, only the one-argument form the policy uses does.
 *
 * If the player is not running, or crashed, the system value stays 0 and nothing clicks. If the system
 * value cannot be written, the policy still clicks on every key and this plays nothing, so a key never
 * clicks twice. Safe to construct before the context is attached.
 */
class ClickPlayer(private val context: Context, private val store: SettingsStore) {
    private val audio: AudioManager by lazy { context.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
    /** True once the system value is known to be 0, so the policy is not clicking too. */
    private var owned = false

    /** The setting; turning it on loads the click sounds, as the stock Settings app does. */
    var enabled: Boolean
        get() = store.clickSound == true
        set(value) {
            if (store.clickSound == value) return
            store.clickSound = value
            if (value) audio.loadSoundEffects()
        }

    /** On start and each resume: migrate the setting once, then keep the system value at 0. */
    fun takeOver() {
        val system = readSystem()
        if (store.clickSound == null) {
            store.clickSound = ClickSound.migrate(null, system)
            Log.i(TAG, "click sound taken over from the system value $system: ${if (enabled) "on" else "off"}")
        }
        if (system != 0) {
            try {
                Settings.System.putInt(context.contentResolver, Settings.System.SOUND_EFFECTS_ENABLED, 0)
            } catch (e: SecurityException) {
                Log.w(TAG, "cannot turn the system click off: $e")
            }
        }
        owned = readSystem() == 0
    }

    /** One click, when the setting is on and the system is not clicking itself. */
    fun play() {
        if (owned && enabled) audio.playSoundEffect(AudioManager.FX_KEY_CLICK, ClickSound.SYSTEM_VOLUME)
    }

    private fun readSystem(): Int = Settings.System.getInt(context.contentResolver, Settings.System.SOUND_EFFECTS_ENABLED, 0)

    companion object {
        private const val TAG = "StudioPocket"
    }
}
