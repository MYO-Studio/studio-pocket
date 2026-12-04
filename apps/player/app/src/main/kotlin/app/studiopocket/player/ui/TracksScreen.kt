// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Ashworth Digital Ltd
// This file is part of Studio Pocket. It is licensed under GPL-3.0-only, or under a
// commercial licence from Ashworth Digital Ltd (see COPYING.commercial).

package app.studiopocket.player.ui

import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import app.studiopocket.player.library.LoadedPlaylist
import java.io.File

/**
 * A playlist's track list, between its cover and Now Playing. The playlist's title and length at
 * the top; then a first row that carries on where it was left (or plays from the start), and every
 * track with its pixel icon, number, title and length. The ring moves the outline over the rows;
 * [PlayerNav] owns which row is selected. The track playing now is written in the accent colour.
 *
 * While anything is playing or paused, a bar along the bottom says what: the track's icon and
 * title, whether it is playing, and how far through it is. It is only a readout (the ring never
 * lands on it) and it takes the room of two rows.
 */
class TracksScreen : Screen(), PixelIcon.Listener {
    /** The bar along the bottom for whatever is loaded, which may be another playlist's track. */
    class Mini(
        val icon: File?,
        /** "3. Wilbur". */
        val title: String,
        /** Under the title: "Now Playing", "Paused", or either followed by the other playlist's title. */
        val line: String,
        val playing: Boolean,
        val positionMs: Long,
        val durationMs: Long,
    )

    class State(
        val playlist: LoadedPlaylist?,
        /** "24 tracks • 3 hr 55 min". */
        val subtitle: String,
        /** The first row: "Resume Listening", "Play", or "Pause" while this playlist is playing. */
        val firstLabel: String,
        /** The first row pauses (this playlist is playing): its button shows pause bars, not a play triangle. */
        val firstPauses: Boolean = false,
        /** At the right of the first row: "Track 3", or null. */
        val firstDetail: String?,
        /** 0 is the first row, n is track n - 1. */
        val selected: Int,
        /** This playlist's track that is playing or paused right now, or null. */
        val playingTrack: Int? = null,
        val mini: Mini? = null,
        val batteryPercent: Int = -1,
        val charging: Boolean = false,
        val clock: String? = null,
    )

    private val iconPaint = Paint().apply { isFilterBitmap = false; isAntiAlias = false; isDither = false }
    private val titlePaint = Ui.text(TITLE_SIZE, Ui.ink, bold = true)
    private val subtitlePaint = Ui.text(Ui.TEXT, Ui.inkDim)
    private val rowPaint = Ui.text(ROW_SIZE, Ui.ink)
    private val firstPaint = Ui.text(ROW_SIZE, Ui.ink, bold = true)
    private val dimPaint = Ui.text(Ui.TEXT, Ui.inkDim)
    private val miniTitlePaint = Ui.text(Ui.TEXT, Ui.ink, bold = true)
    private val miniLinePaint = Ui.text(Ui.TEXT, Ui.accent)
    private val accent = Ui.fill(Ui.accent)
    private val ink = Ui.fill(Ui.ink)
    private val onAccent = Ui.fill(Ui.bg)
    private val dim = Ui.fill(Ui.inkDim)
    private val panel = Ui.fill(Ui.blend(Ui.bg, Ui.ink, PANEL_TINT))
    private val outline = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = OUTLINE_W; color = Ui.accent }
    private val panelEdge = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 1f; color = Ui.blend(Ui.bg, Ui.ink, PANEL_EDGE_TINT) }
    private val chevron = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE; strokeWidth = CHEVRON_W; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND; color = Ui.ink
    }
    private val rect = RectF()
    private val path = Path()
    private val chrome = CardRenderer()

    private var state = State(playlist = null, subtitle = "", firstLabel = "", firstDetail = null, selected = 0)
    /** The first row on screen. */
    private var top = 0
    private var shownId: String? = null

    override fun onShow() { PixelIcon.addListener(this) }
    override fun onHide() { PixelIcon.removeListener(this) }
    override fun onIconDecoded(path: String) = invalidate()

    fun update(next: State) {
        // Another playlist's list starts from its top; the same one keeps its place as the bar comes and goes.
        if (next.playlist?.id != shownId) { shownId = next.playlist?.id; top = 0 }
        state = next
        top = ListWindow.top(top, next.selected, visibleRows(next), rowCount(next))
        invalidate()
    }

    private fun rowCount(s: State): Int = 1 + (s.playlist?.manifest?.tracks?.size ?: 0)
    private fun visibleRows(s: State): Int = if (s.mini == null) ROWS else ROWS_WITH_MINI

    override fun draw(c: Canvas, w: Int, h: Int) {
        val s = state
        chrome.clock(c, s.clock)
        if (s.batteryPercent >= 0) chrome.battery(c, w, s.batteryPercent, s.charging)

        // The Back button's own mark (an arrow that turns back on itself) for "Back goes up", then the playlist.
        backArrow(c)
        val headerW = w - HEADER_X - Ui.MARGIN
        c.drawText(Ui.ellipsize(titlePaint, s.playlist?.title ?: "", headerW), HEADER_X, TITLE_BASELINE, titlePaint)
        c.drawText(Ui.ellipsize(subtitlePaint, s.subtitle, headerW), HEADER_X, SUBTITLE_BASELINE, subtitlePaint)

        val visible = visibleRows(s)
        val count = rowCount(s)
        val scrolls = count > visible
        val right = w - SIDE - if (scrolls) SCROLL_ROOM else 0f
        for (i in top until minOf(count, top + visible)) {
            val rowTop = LIST_TOP + (i - top) * ROW_H
            if (i == 0) firstRow(c, s, rowTop, right) else trackRow(c, s, i - 1, rowTop, right)
            if (i == s.selected) {
                rect.set(SIDE, rowTop + OUTLINE_INSET, right, rowTop + ROW_H - OUTLINE_INSET)
                c.drawRoundRect(rect, ROW_RADIUS, ROW_RADIUS, outline)
            }
        }
        if (scrolls) scrollBar(c, w, visible, count)
        s.mini?.let { mini(c, w, it) }
    }

    /**
     * The mark printed on the Y2's Back button: a line that runs right along the bottom, turns round
     * and comes back left along the top to an arrowhead. Level with the middle of the title's letters.
     */
    private fun backArrow(c: Canvas) {
        val mid = TITLE_BASELINE + (titlePaint.ascent() + titlePaint.descent()) / 2f
        val left = BACK_X; val right = BACK_X + BACK_W
        val upper = mid - BACK_H / 2f; val lower = mid + BACK_H / 2f
        val r = BACK_H / 2f
        path.reset()
        path.moveTo(left + BACK_HEAD, lower)
        path.lineTo(right - r, lower)
        rect.set(right - 2 * r, upper, right, lower)
        path.arcTo(rect, 90f, -180f)
        path.lineTo(left, upper)
        path.moveTo(left + BACK_HEAD, upper - BACK_HEAD); path.lineTo(left, upper); path.lineTo(left + BACK_HEAD, upper + BACK_HEAD)
        c.drawPath(path, chevron)
    }

    private fun baseline(p: Paint, mid: Float): Float = mid - (p.ascent() + p.descent()) / 2f

    /** "Resume Listening … Track 3", "Play" or "Pause … Track 3", behind a round play or pause button. */
    private fun firstRow(c: Canvas, s: State, rowTop: Float, right: Float) {
        val mid = rowTop + ROW_H / 2f
        val cx = ICON_X + ICON / 2f
        c.drawCircle(cx, mid, DISC_R, accent)
        if (s.firstPauses) {
            c.drawRect(cx - DISC_PAUSE_GAP / 2f - DISC_PAUSE_W, mid - DISC_PAUSE_H / 2f, cx - DISC_PAUSE_GAP / 2f, mid + DISC_PAUSE_H / 2f, onAccent)
            c.drawRect(cx + DISC_PAUSE_GAP / 2f, mid - DISC_PAUSE_H / 2f, cx + DISC_PAUSE_GAP / 2f + DISC_PAUSE_W, mid + DISC_PAUSE_H / 2f, onAccent)
        } else {
            path.reset()
            path.moveTo(cx - PLAY_W / 3f, mid - PLAY_H / 2f); path.lineTo(cx + PLAY_W * 2f / 3f, mid); path.lineTo(cx - PLAY_W / 3f, mid + PLAY_H / 2f); path.close()
            c.drawPath(path, onAccent)
        }
        var textRight = right - TEXT_PAD
        s.firstDetail?.let { detail ->
            val x = textRight - dimPaint.measureText(detail)
            c.drawText(detail, x, baseline(dimPaint, mid), dimPaint)
            textRight = x - GAP
        }
        c.drawText(Ui.ellipsize(firstPaint, s.firstLabel, textRight - TEXT_X), TEXT_X, baseline(firstPaint, mid), firstPaint)
    }

    private fun trackRow(c: Canvas, s: State, index: Int, rowTop: Float, right: Float) {
        val p = s.playlist ?: return
        val track = p.manifest.tracks.getOrNull(index) ?: return
        val mid = rowTop + ROW_H / 2f
        PixelIcon.bitmap(p.trackIconFile(index))?.let { b ->
            iconPaint.alpha = 255
            rect.set(ICON_X, mid - ICON / 2f, ICON_X + ICON, mid + ICON / 2f)
            c.drawBitmap(b, null, rect, iconPaint)
        }
        var textRight = right - TEXT_PAD
        if (track.durationMs > 0L) {
            val length = Durations.clock(track.durationMs)
            val x = textRight - dimPaint.measureText(length)
            c.drawText(length, x, baseline(dimPaint, mid), dimPaint)
            textRight = x - GAP
        }
        rowPaint.color = if (index == s.playingTrack) Ui.accent else Ui.ink
        c.drawText(Ui.ellipsize(rowPaint, "${index + 1}. ${track.title}", textRight - TEXT_X), TEXT_X, baseline(rowPaint, mid), rowPaint)
    }

    /** Where the window is in the list: a thin thumb down the right edge. */
    private fun scrollBar(c: Canvas, w: Int, visible: Int, count: Int) {
        val x = w - SIDE - SCROLL_W
        val height = visible * ROW_H - 2 * SCROLL_INSET
        val barTop = LIST_TOP + SCROLL_INSET
        dim.alpha = SCROLL_TRACK_ALPHA
        rect.set(x, barTop, x + SCROLL_W, barTop + height)
        c.drawRoundRect(rect, SCROLL_W / 2f, SCROLL_W / 2f, dim)
        val thumb = maxOf(SCROLL_MIN_THUMB, height * visible / count)
        val travel = height - thumb
        val at = if (count > visible) top / (count - visible).toFloat() else 0f
        rect.set(x, barTop + travel * at, x + SCROLL_W, barTop + travel * at + thumb)
        c.drawRoundRect(rect, SCROLL_W / 2f, SCROLL_W / 2f, accent)
    }

    /** The bar for what is loaded: icon (dimmed, with pause bars, when paused), title, state, length and progress. */
    private fun mini(c: Canvas, w: Int, m: Mini) {
        val left = SIDE; val right = w - SIDE; val barTop = MINI_TOP
        rect.set(left, barTop, right, barTop + MINI_H)
        c.drawRoundRect(rect, MINI_RADIUS, MINI_RADIUS, panel)
        c.drawRoundRect(rect, MINI_RADIUS, MINI_RADIUS, panelEdge)

        val iconLeft = left + MINI_PAD
        val iconTop = barTop + (MINI_H - MINI_ICON) / 2f
        PixelIcon.bitmap(m.icon)?.let { b ->
            iconPaint.alpha = if (m.playing) 255 else PAUSED_ALPHA
            rect.set(iconLeft, iconTop, iconLeft + MINI_ICON, iconTop + MINI_ICON)
            c.drawBitmap(b, null, rect, iconPaint)
        }
        if (!m.playing) {
            val cx = iconLeft + MINI_ICON / 2f; val cy = iconTop + MINI_ICON / 2f
            c.drawRect(cx - PAUSE_GAP / 2f - PAUSE_W, cy - PAUSE_H / 2f, cx - PAUSE_GAP / 2f, cy + PAUSE_H / 2f, ink)
            c.drawRect(cx + PAUSE_GAP / 2f, cy - PAUSE_H / 2f, cx + PAUSE_GAP / 2f + PAUSE_W, cy + PAUSE_H / 2f, ink)
        }

        val textX = iconLeft + MINI_ICON + MINI_PAD
        var textRight = right - MINI_PAD
        if (m.durationMs > 0L) {
            val length = Durations.clock(m.durationMs)
            val x = textRight - dimPaint.measureText(length)
            c.drawText(length, x, barTop + MINI_TITLE_BASELINE, dimPaint)
            textRight = x - GAP
        }
        c.drawText(Ui.ellipsize(miniTitlePaint, m.title, textRight - textX), textX, barTop + MINI_TITLE_BASELINE, miniTitlePaint)
        miniLinePaint.color = if (m.playing) Ui.accent else Ui.inkDim
        c.drawText(Ui.ellipsize(miniLinePaint, m.line, right - MINI_PAD - textX), textX, barTop + MINI_LINE_BASELINE, miniLinePaint)

        // The same bar as Now Playing's: a rounded track, and a fill never narrower than its height.
        val barY = barTop + MINI_BAR_Y
        dim.alpha = BAR_TRACK_ALPHA
        rect.set(textX, barY, right - MINI_PAD, barY + BAR_H)
        c.drawRoundRect(rect, BAR_H / 2f, BAR_H / 2f, dim)
        val fraction = if (m.durationMs > 0L) (m.positionMs / m.durationMs.toFloat()).coerceIn(0f, 1f) else 0f
        if (fraction > 0f) {
            rect.right = textX + maxOf(BAR_H, (right - MINI_PAD - textX) * fraction)
            c.drawRoundRect(rect, BAR_H / 2f, BAR_H / 2f, accent)
        }
    }

    companion object {
        /** Rows on screen without the bar along the bottom, and with it. */
        const val ROWS = 6
        const val ROWS_WITH_MINI = 4

        private const val TITLE_SIZE = 26f
        private const val ROW_SIZE = 20f
        private const val SIDE = 8f
        private const val HEADER_X = 44f
        private const val TITLE_BASELINE = 58f
        private const val SUBTITLE_BASELINE = 82f
        private const val BACK_X = 14f
        private const val BACK_W = 18.7f
        private const val BACK_H = 11f
        private const val BACK_HEAD = 5.1f
        private const val CHEVRON_W = 2.55f
        private const val DISC_PAUSE_W = 4f
        private const val DISC_PAUSE_H = 13f
        private const val DISC_PAUSE_GAP = 4f
        private const val LIST_TOP = 94f
        private const val ROW_H = 44f
        private const val ROW_RADIUS = 12f
        private const val OUTLINE_W = 2.5f
        private const val OUTLINE_INSET = 2f
        private const val ICON_X = 22f
        private const val ICON = 32f
        private const val TEXT_X = 66f
        private const val TEXT_PAD = 14f
        private const val GAP = 10f
        private const val DISC_R = 14f
        private const val PLAY_W = 13f
        private const val PLAY_H = 15f
        private const val SCROLL_ROOM = 10f
        private const val SCROLL_W = 4f
        private const val SCROLL_INSET = 4f
        private const val SCROLL_MIN_THUMB = 18f
        private const val SCROLL_TRACK_ALPHA = 70
        private const val MINI_TOP = 286f
        private const val MINI_H = 68f
        private const val MINI_RADIUS = 14f
        private const val MINI_PAD = 12f
        private const val MINI_ICON = 40f
        private const val MINI_TITLE_BASELINE = 25f
        private const val MINI_LINE_BASELINE = 46f
        private const val MINI_BAR_Y = 55f
        private const val BAR_H = 5f
        private const val BAR_TRACK_ALPHA = 110
        private const val PAUSED_ALPHA = 128
        private const val PAUSE_W = 5f
        private const val PAUSE_H = 18f
        private const val PAUSE_GAP = 6f
        private const val PANEL_TINT = 0.12f
        private const val PANEL_EDGE_TINT = 0.28f
    }
}
