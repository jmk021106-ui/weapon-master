package com.mandu.weaponhelper;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.IBinder;
import android.provider.MediaStore;
import android.util.DisplayMetrics;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 화면을 mp4로 녹화합니다. 녹화 중에는 아래쪽 정보창(OverlayPanel)을 띄우고,
 * 끝나면 갤러리의 Movies/무기마스터 폴더에 저장한 뒤 사이트에 알려 줍니다.
 */
public class RecordService extends Service {

    private static final String EXTRA_CODE = "code";
    private static final String EXTRA_DATA = "data";
    private static final String ACTION_STOP = "stop";
    private static final String CHANNEL_ID = "record";
    private static final int NOTI_ID = 1;

    private static volatile boolean running = false;
    private static volatile RecordService instance;

    private MediaProjection projection;
    private MediaRecorder recorder;
    private VirtualDisplay display;
    private File tempFile;
    private OverlayPanel panel;

    static boolean isRunning() {
        return running;
    }

    static void start(Context c, int resultCode, Intent data) {
        Intent i = new Intent(c, RecordService.class);
        i.putExtra(EXTRA_CODE, resultCode);
        i.putExtra(EXTRA_DATA, data);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
        else c.startService(i);
    }

    static void stop(Context c) {
        RecordService s = instance;
        if (s != null) {
            s.stopOnMain();
        } else {
            c.startService(new Intent(c, RecordService.class).setAction(ACTION_STOP));
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        if (ACTION_STOP.equals(intent.getAction())) {
            stopOnMain();
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;

        createChannel();
        startAsForeground();

        int code = intent.getIntExtra(EXTRA_CODE, 0);
        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        projection = mpm.getMediaProjection(code, data);
        if (projection == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // Android 14 이상은 가상 디스플레이를 만들기 전에 콜백을 등록해야 합니다.
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                stopOnMain();
            }
        }, null);

        try {
            startRecording();
        } catch (Exception e) {
            cleanup();
            stopSelf();
            return START_NOT_STICKY;
        }

        instance = this;
        running = true;
        panel = new OverlayPanel(this, this::stopOnMain);
        panel.show("● 녹화 중 · 무기 화면을 보여 주세요");
        return START_NOT_STICKY;
    }

    private void startRecording() throws IOException {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int w = dm.widthPixels - dm.widthPixels % 2;
        int h = dm.heightPixels - dm.heightPixels % 2;
        int dpi = dm.densityDpi;

        File dir = getExternalFilesDir(null);
        String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.KOREA).format(new Date());
        tempFile = new File(dir, "rec_" + stamp + ".mp4");

        recorder = new MediaRecorder();
        recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE);
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
        recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264);
        recorder.setVideoSize(w, h);
        recorder.setVideoFrameRate(30);
        recorder.setVideoEncodingBitRate(8_000_000);
        recorder.setOutputFile(tempFile.getAbsolutePath());
        recorder.prepare();

        display = projection.createVirtualDisplay(
                "weapon-rec", w, h, dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                recorder.getSurface(), null, null);
        recorder.start();
    }

    /** 녹화를 끝내고 파일을 저장합니다. 메인 스레드에서 호출합니다. */
    private void stopOnMain() {
        if (!running) {
            stopSelf();
            return;
        }
        running = false;
        File saved = tempFile;
        try {
            recorder.stop();
        } catch (RuntimeException ignored) {
            // 너무 짧게 녹화하면 stop 이 실패합니다. 그래도 파일은 정리합니다.
        }
        cleanup();
        if (panel != null) {
            panel.hide();
            panel = null;
        }
        stopForeground(true);
        stopSelf();

        final File src = saved;
        new Thread(() -> {
            String name = null;
            try {
                name = publish(this, src);
            } catch (IOException ignored) {
            }
            MainActivity.notifyWeb(name == null
                    ? "window.onRecordSaved && window.onRecordSaved(null)"
                    : "window.onRecordSaved && window.onRecordSaved('" + name + "')");
        }).start();
        instance = null;
    }

    private void cleanup() {
        try {
            if (recorder != null) recorder.release();
        } catch (RuntimeException ignored) {
        }
        recorder = null;
        if (display != null) display.release();
        display = null;
        if (projection != null) projection.stop();
        projection = null;
    }

    /** 임시 파일을 갤러리(Movies/무기마스터)로 옮기고 저장된 이름을 돌려줍니다. */
    static String publish(Context c, File src) throws IOException {
        if (src == null || !src.exists()) return null;
        String name = src.getName().replace("rec_", "무기등록_");
        ContentValues v = new ContentValues();
        v.put(MediaStore.Video.Media.DISPLAY_NAME, name);
        v.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
        v.put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/무기마스터");
        v.put(MediaStore.Video.Media.IS_PENDING, 1);
        Uri uri = c.getContentResolver().insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, v);
        if (uri == null) return null;
        try (OutputStream os = c.getContentResolver().openOutputStream(uri);
             InputStream is = new FileInputStream(src)) {
            if (os == null) return null;
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
        }
        ContentValues done = new ContentValues();
        done.put(MediaStore.Video.Media.IS_PENDING, 0);
        c.getContentResolver().update(uri, done, null, null);
        src.delete();
        return name;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "화면 녹화", NotificationManager.IMPORTANCE_LOW);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
    }

    private void startAsForeground() {
        Notification n = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("무기합성보조")
                .setContentText("화면을 녹화하고 있어요")
                .setSmallIcon(android.R.drawable.presence_video_online)
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTI_ID, n);
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (running) stopOnMain();
        instance = null;
    }
}
