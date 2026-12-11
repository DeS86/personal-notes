package ru.des.notes;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.net.NetworkCapabilities;
import android.os.PersistableBundle;

public final class SyncScheduler {
    public static final int JOB_ID = 48105;
    private SyncScheduler() { }

    public static int schedule(Context context, int intervalMinutes) {
        int minutes = Math.max(15, Math.min(1440, intervalMinutes));
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        PersistableBundle extras = new PersistableBundle();
        extras.putInt("intervalMinutes", minutes);
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, SyncJobService.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .setPeriodic(minutes * 60_000L)
                .setExtras(extras)
                .build();
        scheduler.schedule(job);
        return minutes;
    }

    public static void cancel(Context context) {
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler != null) scheduler.cancel(JOB_ID);
    }
}
