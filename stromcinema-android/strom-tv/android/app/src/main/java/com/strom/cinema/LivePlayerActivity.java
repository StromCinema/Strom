package com.strom.cinema;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.ActionBar;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Live TV on Android TV: ExoPlayer plays one channel at a time, with a small on-screen display (number, name, clock).
 * Started by StromPlayerPlugin.play() when the shelf sends { live: { channels, index, apiBase } } (the film player,
 * PlayerActivity, is not involved).
 *
 *   Up / Page up / CH-   the channel before            Down / Page down / CH+   the next one (the same as in the Windows app)
 *   OK                   shows the display; pressed again while it is shown: favourite on / off (yellow does it at once)
 *   Back / Stop          leave
 *
 * A channel has a list of addresses that are tried one after the other: when ExoPlayer cannot open the first (the source needs
 * a certificate this TV does not know ...) the next is used; the last one is the Strøm server's own relay, which sends the
 * referrer / user agent the channel wants. Every channel that played, or did not, is reported to the server, which learns from
 * it which channels work.
 */
@UnstableApi
public class LivePlayerActivity extends AppCompatActivity {

    private static final String TAG = "LivePlayer";
    private static final long OPEN_TIMEOUT_MS = 20_000;   // an address that has no picture by then is given up on
    private static final long KEY_GAP_MS      = 350;      // a held channel key changes channel at most this often
    private static final long OSD_MS          = 4_000;

    /** The channel list is handed over here (not in the Intent: thousands of channels would be too big for it). */
    static volatile String pendingChannels = null;

    private static final class Channel {
        String id = "", name = "", format = "hls";
        boolean fav = false;
        final List<String> streams = new ArrayList<>();
    }

    private ExoPlayer player;
    private PlayerView playerView;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private final SimpleDateFormat clockFormat = new SimpleDateFormat("HH:mm", Locale.getDefault());

    private final List<Channel> channels = new ArrayList<>();
    private String apiBase = "";
    private int index = 0, streamNo = 0, restarts = 0;
    private boolean playing = false, seenReported = false, finished = false, osdOn = false;
    private long lastKey = 0;

    private View topBar;
    private TextView numView, nameView, starView, clockView, msgView;

    private final Runnable hideOsd = () -> { osdOn = false; if (topBar != null) topBar.animate().alpha(0f).setDuration(250).start(); };
    private final Runnable openTimeout = () -> nextAddress("no picture after " + (OPEN_TIMEOUT_MS / 1000) + " s");
    private final Runnable clockTick = new Runnable() {
        @Override public void run() {
            if (clockView != null) clockView.setText(clockFormat.format(new Date()));
            ui.postDelayed(this, 10_000);
        }
    };
    private Runnable clearMsg = () -> { if (msgView != null) msgView.setVisibility(View.GONE); };

    // ======================================================================
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ActionBar ab = getSupportActionBar();
        if (ab != null) ab.hide();
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        String json = pendingChannels;
        pendingChannels = null;
        apiBase = getIntent().getStringExtra("apiBase");
        if (apiBase == null) apiBase = "";
        index = getIntent().getIntExtra("index", 0);
        try {
            JSONArray arr = new JSONArray(json == null ? "[]" : json);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Channel c = new Channel();
                c.id = o.optString("id", "");
                c.name = o.optString("name", "");
                c.format = o.optString("format", "hls");
                c.fav = o.optBoolean("fav", false);
                JSONArray s = o.optJSONArray("streams");
                if (s != null) for (int k = 0; k < s.length(); k++) { String u = s.optString(k, ""); if (u.startsWith("http")) c.streams.add(u); }
                if (!c.id.isEmpty() && !c.streams.isEmpty()) channels.add(c);
            }
        } catch (Exception e) {
            android.util.Log.w(TAG, "bad channel list: " + e);
        }
        if (channels.isEmpty()) { finish(); return; }
        index = Math.max(0, Math.min(index, channels.size() - 1));

        player = new ExoPlayer.Builder(this).build();
        player.addListener(new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_READY) started();
                else if (state == Player.STATE_BUFFERING) say(playing ? "Buffering…" : "Loading…", 0);
                else if (state == Player.STATE_ENDED) nextAddress("the stream ended");
            }
            @Override public void onPlayerError(PlaybackException error) {
                nextAddress("player error " + error.getErrorCodeName());
            }
        });

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        playerView = new PlayerView(this);
        playerView.setPlayer(player);
        playerView.setUseController(false);
        playerView.setKeepScreenOn(true);
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(buildOverlay(), new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WindowInsetsControllerCompat wic = new WindowInsetsControllerCompat(getWindow(), root);
        wic.hide(WindowInsetsCompat.Type.systemBars());
        wic.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { finishLive(); }
        });

        ui.post(clockTick);
        tune(index);
    }

    // ======================================================================
    //  Screen
    // ======================================================================
    private int dp(float v) { return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics())); }

    private TextView text(float sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        t.setTypeface(Typeface.DEFAULT, bold ? Typeface.BOLD : Typeface.NORMAL);
        t.setSingleLine(true);
        return t;
    }

    private View buildOverlay() {
        FrameLayout layer = new FrameLayout(this);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.VERTICAL);
        bar.setPadding(dp(48), dp(28), dp(48), dp(56));
        bar.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[]{0xC8000000, 0x00000000}));
        bar.setAlpha(0f);
        topBar = bar;

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        TextView live = text(14, Color.WHITE, true);
        live.setText("LIVE");
        live.setLetterSpacing(0.12f);
        live.setPadding(dp(10), dp(3), dp(10), dp(3));
        GradientDrawable red = new GradientDrawable();
        red.setColor(0xFFE5484D);
        red.setCornerRadius(dp(5));
        live.setBackground(red);
        row.addView(live);
        numView = text(24, 0xFFB3A8D4, true);
        numView.setPadding(dp(16), 0, dp(16), 0);
        row.addView(numView);
        nameView = text(28, Color.WHITE, true);
        nameView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        nameView.setMaxWidth(dp(760));
        row.addView(nameView);
        starView = text(24, 0xFFFFD45C, true);
        starView.setPadding(dp(12), 0, 0, 0);
        row.addView(starView);
        bar.addView(row);

        TextView hint = text(15, 0xFFB3A8D4, false);
        hint.setText("Up / Down or CH+ / CH-: change channel   ·   OK: favourite   ·   Back: leave");
        hint.setPadding(0, dp(8), 0, 0);
        bar.addView(hint);
        layer.addView(bar, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        clockView = text(22, Color.WHITE, true);
        clockView.setText(clockFormat.format(new Date()));
        FrameLayout.LayoutParams cp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END);
        cp.setMargins(0, dp(28), dp(48), 0);
        layer.addView(clockView, cp);

        msgView = text(20, Color.WHITE, true);
        msgView.setSingleLine(false);
        msgView.setGravity(Gravity.CENTER);
        msgView.setPadding(dp(24), dp(12), dp(24), dp(12));
        GradientDrawable box = new GradientDrawable();
        box.setColor(0xB8000000);
        box.setCornerRadius(dp(8));
        msgView.setBackground(box);
        msgView.setVisibility(View.GONE);
        layer.addView(msgView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        return layer;
    }

    private void say(String t, long ms) {
        if (msgView == null) return;
        ui.removeCallbacks(clearMsg);
        if (t == null || t.isEmpty()) { msgView.setVisibility(View.GONE); return; }
        msgView.setText(t);
        msgView.setVisibility(View.VISIBLE);
        if (ms > 0) ui.postDelayed(clearMsg, ms);
    }

    private void paintChannel() {
        Channel c = channels.get(index);
        numView.setText((index + 1) + " / " + channels.size());
        nameView.setText(c.name);
        starView.setText(c.fav ? "★" : "");
        clockView.setText(clockFormat.format(new Date()));
    }

    private void showOsd() {
        paintChannel();
        osdOn = true;
        topBar.animate().cancel();
        topBar.setAlpha(1f);
        ui.removeCallbacks(hideOsd);
        ui.postDelayed(hideOsd, OSD_MS);
    }

    // ======================================================================
    //  One channel
    // ======================================================================
    private void tune(int i) {
        int n = channels.size();
        index = ((i % n) + n) % n;
        streamNo = 0;
        restarts = 0;
        playing = false;
        seenReported = false;
        ui.removeCallbacks(openTimeout);
        say("Loading…", 0);
        showOsd();
        openAddress();
    }

    private void openAddress() {
        if (finished) return;
        Channel c = channels.get(index);
        String url = c.streams.get(streamNo);
        android.util.Log.d(TAG, "open " + c.name + " address " + (streamNo + 1) + "/" + c.streams.size());
        ui.removeCallbacks(openTimeout);
        ui.postDelayed(openTimeout, OPEN_TIMEOUT_MS);
        MediaItem.Builder b = new MediaItem.Builder().setUri(url);
        if (!"other".equals(c.format)) b.setMimeType(MimeTypes.APPLICATION_M3U8);
        player.stop();
        player.clearMediaItems();
        player.setMediaItem(b.build());
        player.setPlayWhenReady(true);
        player.prepare();
    }

    private void started() {
        if (finished || playing) return;
        playing = true;
        ui.removeCallbacks(openTimeout);
        say("", 0);
        if (!seenReported) { seenReported = true; reportSeen(channels.get(index).id, true); }
    }

    private void nextAddress(String why) {
        if (finished) return;
        ui.removeCallbacks(openTimeout);
        Channel c = channels.get(index);
        android.util.Log.d(TAG, "address " + (streamNo + 1) + " of " + c.name + " failed: " + why);
        if (playing && restarts < 3) {
            // it was playing and then broke: start over from the first address (a few times)
            restarts++;
            playing = false;
            streamNo = 0;
            openAddress();
            return;
        }
        playing = false;
        streamNo++;
        if (streamNo < c.streams.size()) { openAddress(); return; }
        streamNo = c.streams.size() - 1;
        player.stop();
        if (!seenReported) { seenReported = true; reportSeen(c.id, false); }
        say("This channel does not work right now.\nPress Up / Down to change channel.", 0);
        showOsd();
    }

    // ======================================================================
    //  Keys
    // ======================================================================
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int kc = event.getKeyCode();
        int step = 0;
        if (kc == KeyEvent.KEYCODE_DPAD_UP || kc == KeyEvent.KEYCODE_PAGE_UP || kc == KeyEvent.KEYCODE_CHANNEL_DOWN) step = -1;
        else if (kc == KeyEvent.KEYCODE_DPAD_DOWN || kc == KeyEvent.KEYCODE_PAGE_DOWN || kc == KeyEvent.KEYCODE_CHANNEL_UP) step = 1;
        boolean ours = step != 0
            || kc == KeyEvent.KEYCODE_DPAD_CENTER || kc == KeyEvent.KEYCODE_ENTER || kc == KeyEvent.KEYCODE_BUTTON_A
            || kc == KeyEvent.KEYCODE_DPAD_LEFT || kc == KeyEvent.KEYCODE_DPAD_RIGHT
            || kc == KeyEvent.KEYCODE_PROG_YELLOW || kc == KeyEvent.KEYCODE_MEDIA_STOP;
        if (!ours) return super.dispatchKeyEvent(event);
        if (event.getAction() != KeyEvent.ACTION_DOWN) return true;

        if (kc == KeyEvent.KEYCODE_MEDIA_STOP) { if (event.getRepeatCount() == 0) finishLive(); return true; }
        if (step != 0) {
            long now = System.currentTimeMillis();
            if (now - lastKey >= KEY_GAP_MS) { lastKey = now; tune(index + step); }
            return true;
        }
        if (event.getRepeatCount() > 0) return true;
        if (kc == KeyEvent.KEYCODE_PROG_YELLOW) { toggleFavourite(); return true; }
        if (kc == KeyEvent.KEYCODE_DPAD_CENTER || kc == KeyEvent.KEYCODE_ENTER || kc == KeyEvent.KEYCODE_BUTTON_A) {
            if (osdOn) toggleFavourite(); else showOsd();
            return true;
        }
        showOsd();
        return true;
    }

    // ======================================================================
    //  Server calls (small, on a worker thread)
    // ======================================================================
    private void reportSeen(String id, boolean ok) {
        final String url = apiBase + "/api/livetv/seen/" + id + "/" + (ok ? "ok" : "fail");
        net.execute(() -> { post(url); });
    }

    private void toggleFavourite() {
        final Channel c = channels.get(index);
        final String url = apiBase + "/api/livetv/favorite/" + c.id;
        net.execute(() -> {
            String body = post(url);
            if (body == null) return;
            try {
                final boolean fav = new JSONObject(body).getBoolean("fav");
                ui.post(() -> {
                    if (finished) return;
                    c.fav = fav;
                    say(fav ? "★ Added to favourites" : "Removed from favourites", 1800);
                    showOsd();
                });
            } catch (Exception ignored) { /* not the answer we know */ }
        });
    }

    /** POST with no body; the answer as text, or null */
    private static String post(String address) {
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(address).openConnection();
            con.setRequestMethod("POST");
            con.setConnectTimeout(4000);
            con.setReadTimeout(4000);
            con.setDoOutput(true);
            con.setFixedLengthStreamingMode(0);
            if (con.getResponseCode() != 200) return null;
            InputStream in = con.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int n;
            while ((n = in.read(buf)) > 0 && out.size() < 65536) out.write(buf, 0, n);
            return out.toString("UTF-8");
        } catch (Exception e) {
            return null;
        } finally {
            if (con != null) con.disconnect();
        }
    }

    // ======================================================================
    //  Lifecycle
    // ======================================================================
    private void finishLive() {
        if (finished) return;
        Intent result = new Intent();
        result.putExtra("index", index);
        result.putExtra("channelId", channels.get(index).id);
        setResult(RESULT_OK, result);
        finished = true;
        finish();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (player != null) player.pause();      // Home pressed or screen off
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (player != null && !finished) player.play();
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        finished = true;
        ui.removeCallbacksAndMessages(null);
        net.shutdown();                          // lets a last report finish
        if (player != null) { player.release(); player = null; }
    }
}
