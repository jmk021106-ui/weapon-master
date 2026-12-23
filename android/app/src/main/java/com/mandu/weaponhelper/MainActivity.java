package com.mandu.weaponhelper;

import android.app.Activity;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

/**
 * 합성 사이트를 그대로 보여 주는 화면.
 * 사이트에서 window.AndroidRec.startRecord() 를 부르면 녹화를 시작하고,
 * 녹화가 끝나 저장되면 window.onRecordSaved(파일이름) 을 불러 줍니다.
 */
public class MainActivity extends Activity {

    static final String SITE_URL = "https://jmk021106-ui.github.io/weapon-master/";
    private static final int REQ_PROJECTION = 1001;

    private static MainActivity current;
    private WebView web;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new Bridge(), "AndroidRec");
        web.loadUrl(SITE_URL);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (current == this) current = null;
    }

    /** 녹화 시작 전에 화면 녹화 허용창을 띄웁니다. */
    void requestRecord() {
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "다른 앱 위에 표시 권한을 허용한 뒤 다시 눌러 주세요", Toast.LENGTH_LONG).show();
            startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())));
            return;
        }
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_PROJECTION);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PROJECTION) return;
        if (resultCode == RESULT_OK && data != null) {
            RecordService.start(this, resultCode, data);
        } else {
            notifyWeb("window.onRecordSaved && window.onRecordSaved(null)");
        }
    }

    /** 녹화 서비스가 저장을 끝내면 사이트에 알려 줍니다. */
    static void notifyWeb(String js) {
        MainActivity a = current;
        if (a == null) return;
        a.runOnUiThread(() -> a.web.evaluateJavascript(js, null));
    }

    class Bridge {
        @JavascriptInterface
        public void startRecord() {
            runOnUiThread(MainActivity.this::requestRecord);
        }

        @JavascriptInterface
        public void stopRecord() {
            RecordService.stop(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isRecording() {
            return RecordService.isRunning();
        }
    }
}
