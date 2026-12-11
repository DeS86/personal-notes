package ru.des.notes;

import android.app.job.JobParameters;
import android.app.job.JobService;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class SyncJobService extends JobService {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override public boolean onStartJob(JobParameters params) {
        executor.execute(() -> {
            try { SyncManager.sync(getApplicationContext()); }
            catch (Exception ignored) { }
            jobFinished(params, false);
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) { return true; }

    @Override public void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }
}
