package com.strom.cinema;

/**
 * "Match the TV to the film": which display mode fits a film's frame rate best. Plain Java (no Android classes), the
 * same rules as refresh-rate.cjs in the Windows app:
 *  - exact before close (23.976 Hz for 23.976 fps is exact, 24 Hz is close: one repeated frame every ~40 s)
 *  - films (23.976 / 24 fps) get their own rate; everything else about 50–60 Hz (25 fps -> 50 Hz, 29.97 fps -> 59.94 Hz)
 *  - only modes with the same size as now; no switch when the current mode already fits exactly
 */
final class RefreshMatch {
    private RefreshMatch() {}

    /** 0 = exact, 1 = close, -1 = does not fit; out[0] gets the multiple (refreshes per frame) */
    static int fit(float rate, float fps, int[] out) {
        if (!(rate > 0f && fps > 0f)) return -1;
        double ratio = rate / (double) fps;
        long k = Math.round(ratio);
        if (k < 1 || k > 6) return -1;
        double err = Math.abs(ratio - k) / k;
        if (out != null) out[0] = (int) k;
        if (err < 0.0005) return 0;
        if (err < 0.0015) return 1;
        return -1;
    }

    private static int pref(float fps, float rate, int k) {
        boolean film = fps > 23.5f && fps < 24.5f;
        if (film) return k;
        if (rate < 47f) return 100 + k;
        if (rate <= 61f) return k;
        return 50 + k;
    }

    /**
     * The mode id to ask for, or 0 to stay as it is.
     * ids / widths / heights / rates: the display's modes; cur*: the current mode.
     */
    static int choose(float fps, int curId, int curW, int curH, float curRate, int[] ids, int[] widths, int[] heights, float[] rates) {
        if (!(fps >= 10f && fps <= 121f) || ids == null) return 0;
        int[] k = new int[1];
        int now = fit(curRate, fps, k);
        if (now == 0) return 0;
        int bestId = 0, bestCls = 9, bestPref = Integer.MAX_VALUE;
        for (int i = 0; i < ids.length; i++) {
            if (widths[i] != curW || heights[i] != curH) continue;
            int cls = fit(rates[i], fps, k);
            if (cls < 0) continue;
            int p = pref(fps, rates[i], k[0]);
            if (cls < bestCls || (cls == bestCls && p < bestPref)) { bestId = ids[i]; bestCls = cls; bestPref = p; }
        }
        if (bestId == 0) return 0;
        if (now >= 0 && now <= bestCls) return 0;
        return bestId == curId ? 0 : bestId;
    }
}
