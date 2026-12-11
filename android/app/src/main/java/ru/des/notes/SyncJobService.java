package ru.des.notes;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class SyncJobService extends JobService {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override public boolean onStartJob(JobParameters params) {
        executor.execute(() -> {
            try {
                SyncManager.sync(getApplicationContext());
                checkAndStoreAvailableUpdate(getApplicationContext());
            }
            catch (Exception ignored) { }
            jobFinished(params, false);
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) { return true; }

    private void checkAndStoreAvailableUpdate(Context context) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(ApiClient.DEFAULT_BASE + "/android-update.json?sync=" + System.currentTimeMillis());
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(20000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Cache-Control", "no-cache");
            if (connection.getResponseCode() < 200 || connection.getResponseCode() >= 300) return;
            try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (out.size() + read > 64 * 1024) return;
                    out.write(buffer, 0, read);
                }
                JSONObject release = new JSONObject(out.toString("UTF-8"));
                android.content.SharedPreferences preferences = context.getSharedPreferences("app_settings", Context.MODE_PRIVATE);
                int installedVersion = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionCode;
                if (release.optInt("versionCode", 0) > installedVersion)
                    preferences.edit().putString("pending_update_manifest", release.toString()).apply();
                else preferences.edit().remove("pending_update_manifest").apply();
            }
        } catch (Exception ignored) {
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    @Override public void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }
}
