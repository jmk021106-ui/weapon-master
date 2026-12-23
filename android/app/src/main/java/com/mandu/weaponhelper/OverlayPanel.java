package com.mandu.weaponhelper;

import android.content.Context;
import android.graphics.PixelFormat;
import android.os.Build;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** 게임 화면 아래쪽에 뜨는 정보창. 지금은 녹화 상태와 중지 버튼만 있습니다. */
class OverlayPanel {

    interface OnStop {
        void run();
    }

    private final Context ctx;
    private final WindowManager wm;
    private final OnStop onStop;
    private LinearLayout view;

    OverlayPanel(Context c, OnStop onStop) {
        this.ctx = c;
        this.onStop = onStop;
        this.wm = (WindowManager) c.getSystemService(Context.WINDOW_SERVICE);
    }

    void show(String status) {
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(32, 24, 32, 24);
        row.setBackgroundColor(0xEE1B1730);

        TextView t = new TextView(ctx);
        t.setText(status);
        t.setTextColor(0xFFFFFFFF);
        t.setTextSize(16);
        row.addView(t, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        Button stop = new Button(ctx);
        stop.setText("■ 중지");
        stop.setOnClickListener(v -> onStop.run());
        row.addView(stop);

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                Build.VERSION.SDK_INT >= 26
                        ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                        : WindowManager.LayoutParams.TYPE_PHONE,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.BOTTOM;

        view = row;
        wm.addView(view, lp);
    }

    void hide() {
        if (view == null) return;
        try {
            wm.removeView(view);
        } catch (RuntimeException ignored) {
        }
        view = null;
    }
}
