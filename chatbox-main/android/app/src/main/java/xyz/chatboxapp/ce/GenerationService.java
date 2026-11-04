package xyz.chatboxapp.ce;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.util.HashSet;
import java.util.Set;

/** Keeps user-initiated generations alive while the activity is in the background. */
public class GenerationService extends Service {
    private static final String CHANNEL_ID = "model_generation";
    private static final int NOTIFICATION_ID = 1001;
    private static final long MAX_DURATION_MS = 6 * 60 * 60 * 1000L;
    // Main-thread only. Multiple chats share one service and one wake lock.
    private static final Set<String> requests = new HashSet<>();
    private static GenerationService instance;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeout = this::finish;
    private PowerManager.WakeLock wakeLock;

    static void acquire(Context context, String id) {
        requests.add(id);
        try {
            if (instance == null) {
                ContextCompat.startForegroundService(context, new Intent(context, GenerationService.class));
            }
        } catch (RuntimeException error) {
            requests.remove(id);
            throw error;
        }
    }

    static void release(String id) {
        requests.remove(id);
        if (requests.isEmpty() && instance != null) {
            instance.finish();
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, getString(R.string.generation_channel), NotificationManager.IMPORTANCE_LOW);
            channel.setSound(null, null);
            manager.createNotificationChannel(channel);
        }
        Intent openChat = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
            this, 0, openChat, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_generation)
            .setContentTitle(getString(R.string.generation_title))
            .setContentText(getString(R.string.generation_text))
            .setContentIntent(contentIntent)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setSilent(true)
            .build();
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification,
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC : 0);
        } catch (RuntimeException error) {
            // A quota or background-start restriction must not crash the chat.
            Log.w("GenerationService", "Background generation protection unavailable", error);
            finish();
            return;
        }
        PowerManager power = getSystemService(PowerManager.class);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, getPackageName() + ":generation");
        wakeLock.acquire(MAX_DURATION_MS);
        // Also bound lifetime on older Android versions and if the renderer dies.
        handler.postDelayed(timeout, MAX_DURATION_MS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Completion can race with the first queued service start.
        if (requests.isEmpty()) finish();
        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId, int foregroundServiceType) {
        // Required for Android 15+ dataSync limits; stopping prevents an ANR.
        finish();
    }

    private void finish() {
        requests.clear();
        handler.removeCallbacks(timeout);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        instance = null;
        stopSelf();
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(timeout);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (instance == this) {
            instance = null;
            requests.clear();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
