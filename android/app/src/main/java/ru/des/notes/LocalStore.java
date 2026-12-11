package ru.des.notes;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.security.MessageDigest;

/** Private, offline-first SQLite cache. The app sandbox protects this database from other apps. */
public final class LocalStore extends SQLiteOpenHelper {
    private static final String DB_NAME = "personal-notes-local.db";
    private static final int DB_VERSION = 2;
    private final java.io.File attachmentDirectory;

    public LocalStore(Context context) {
        super(context, databaseName(context), null, DB_VERSION);
        attachmentDirectory = new java.io.File(context.getFilesDir(), attachmentDirectoryName(context));
    }

    public java.io.File attachmentDirectory() { return attachmentDirectory; }

    private static String serverSuffix(Context context) {
        String base = ApiClient.configuredBaseUrl(context.getSharedPreferences(ApiClient.SERVER_PREFS, Context.MODE_PRIVATE).getString(ApiClient.SERVER_KEY, ApiClient.DEFAULT_BASE));
        if (ApiClient.DEFAULT_BASE.equals(base)) return "";
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(base.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int i = 0; i < 12; i++) hex.append(String.format(java.util.Locale.ROOT, "%02x", digest[i]));
            return "-" + hex;
        } catch (Exception e) { throw new IllegalStateException("Не удалось подготовить локальное хранилище.", e); }
    }

    private static String databaseName(Context context) {
        String suffix = serverSuffix(context);
        return suffix.isEmpty() ? DB_NAME : "personal-notes-local" + suffix + ".db";
    }

    private static String attachmentDirectoryName(Context context) {
        String suffix = serverSuffix(context);
        return suffix.isEmpty() ? "attachments" : "attachments" + suffix;
    }

    @Override public void onConfigure(SQLiteDatabase db) { db.setForeignKeyConstraintsEnabled(true); }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE notes (local_id TEXT PRIMARY KEY, server_id INTEGER UNIQUE, client_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, server_updated_at INTEGER NOT NULL DEFAULT 0, base_title TEXT NOT NULL DEFAULT '', base_body TEXT NOT NULL DEFAULT '', sync_state TEXT NOT NULL, share_token TEXT)");
        db.execSQL("CREATE INDEX notes_updated_idx ON notes(updated_at DESC)");
        db.execSQL("CREATE TABLE attachments (local_id TEXT PRIMARY KEY, note_local_id TEXT NOT NULL REFERENCES notes(local_id) ON DELETE CASCADE, server_id INTEGER, display_name TEXT NOT NULL, local_path TEXT NOT NULL, size_bytes INTEGER NOT NULL, uploaded_at INTEGER NOT NULL, sync_state TEXT NOT NULL)");
        db.execSQL("CREATE UNIQUE INDEX attachment_remote_idx ON attachments(server_id) WHERE server_id IS NOT NULL");
        db.execSQL("CREATE INDEX attachment_note_idx ON attachments(note_local_id, uploaded_at DESC)");
        db.execSQL("CREATE TABLE local_state (state_key TEXT PRIMARY KEY, state_value TEXT NOT NULL)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE notes ADD COLUMN client_id TEXT");
            db.execSQL("UPDATE notes SET client_id=local_id WHERE client_id IS NULL OR client_id=''");
            db.execSQL("CREATE TABLE local_state (state_key TEXT PRIMARY KEY, state_value TEXT NOT NULL)");
        }
    }

    public synchronized Note createDraft() {
        long now = System.currentTimeMillis();
        Note note = new Note();
        note.localId = UUID.randomUUID().toString();
        note.clientId = note.localId;
        note.title = "";
        note.body = "";
        note.createdAt = now;
        note.updatedAt = now;
        note.syncState = "LOCAL_NEW";
        getWritableDatabase().insertOrThrow("notes", null, values(note));
        return note;
    }

    public synchronized void saveNote(Note note, String title, String body) {
        SQLiteDatabase db = getWritableDatabase();
        Cursor cursor = db.rawQuery("SELECT sync_state FROM notes WHERE local_id=?", new String[]{note.localId});
        String oldState = "LOCAL_NEW";
        try { if (cursor.moveToFirst()) oldState = cursor.getString(0); } finally { cursor.close(); }
        note.title = title;
        note.body = body;
        note.updatedAt = System.currentTimeMillis();
        if (!"LOCAL_NEW".equals(oldState) && !"DELETE".equals(oldState)) note.syncState = "DIRTY";
        else note.syncState = oldState;
        db.update("notes", values(note), "local_id=?", new String[]{note.localId});
    }

    public synchronized void markDeleted(Note note) {
        if (note.serverId == null) {
            getWritableDatabase().delete("notes", "local_id=?", new String[]{note.localId});
        } else {
            ContentValues values = new ContentValues();
            values.put("sync_state", "DELETE");
            values.put("updated_at", System.currentTimeMillis());
            getWritableDatabase().update("notes", values, "local_id=?", new String[]{note.localId});
        }
    }

    public synchronized List<Note> allNotes() {
        List<Note> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM notes WHERE sync_state!='DELETE' ORDER BY updated_at DESC", null)) {
            while (c.moveToNext()) list.add(readNote(c));
        }
        return list;
    }

    public synchronized List<Note> notesForSync() {
        List<Note> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM notes ORDER BY created_at", null)) {
            while (c.moveToNext()) list.add(readNote(c));
        }
        return list;
    }

    public synchronized Note note(String localId) {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM notes WHERE local_id=?", new String[]{localId})) {
            return c.moveToFirst() ? readNote(c) : null;
        }
    }

    public synchronized Note byServerId(long serverId) {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM notes WHERE server_id=?", new String[]{String.valueOf(serverId)})) {
            return c.moveToFirst() ? readNote(c) : null;
        }
    }

    public synchronized void addRemoteNote(JSONObject remote) {
        long serverId = remote.optLong("id");
        Note existing = byServerId(serverId);
        if (existing != null) {
            if ("CLEAN".equals(existing.syncState)) updateFromRemote(existing, remote);
            return;
        }
        Note note = new Note();
        note.localId = UUID.randomUUID().toString();
        note.clientId = note.localId;
        applyRemote(note, remote);
        getWritableDatabase().insertOrThrow("notes", null, values(note));
    }

    public synchronized void updateFromRemote(Note note, JSONObject remote) {
        applyRemote(note, remote);
        note.syncState = "CLEAN";
        getWritableDatabase().update("notes", values(note), "local_id=?", new String[]{note.localId});
    }

    public synchronized void markSynced(Note note, JSONObject remote) {
        applyRemote(note, remote);
        note.syncState = "CLEAN";
        getWritableDatabase().update("notes", values(note), "local_id=?", new String[]{note.localId});
    }

    public synchronized String makeLocalConflictCopy(Note original) {
        Note copy = new Note();
        copy.localId = UUID.randomUUID().toString();
        copy.clientId = copy.localId;
        copy.title = original.title.trim().isEmpty() ? "Локальная версия" : original.title + " (локальная версия)";
        copy.body = original.body;
        copy.createdAt = original.createdAt;
        copy.updatedAt = System.currentTimeMillis();
        copy.syncState = "LOCAL_NEW";
        getWritableDatabase().insertOrThrow("notes", null, values(copy));
        ContentValues movePendingFiles = new ContentValues();
        movePendingFiles.put("note_local_id", copy.localId);
        getWritableDatabase().update("attachments", movePendingFiles, "note_local_id=? AND server_id IS NULL", new String[]{original.localId});
        return copy.localId;
    }

    public synchronized void removeNotePermanently(String localId) {
        getWritableDatabase().delete("notes", "local_id=?", new String[]{localId});
    }

    public synchronized java.util.List<String> applyNotesGeneration(int generation) {
        SQLiteDatabase db = getWritableDatabase();
        int current = 0;
        try (Cursor c = db.rawQuery("SELECT state_value FROM local_state WHERE state_key='notes_generation'", null)) {
            if (c.moveToFirst()) {
                try { current = Integer.parseInt(c.getString(0)); } catch (NumberFormatException ignored) { }
            }
        }
        if (generation <= current) return new ArrayList<>();

        List<String> paths = new ArrayList<>();
        try (Cursor c = db.rawQuery("SELECT local_path FROM attachments", null)) {
            while (c.moveToNext()) paths.add(c.getString(0));
        }
        db.beginTransaction();
        try {
            db.delete("notes", null, null);
            ContentValues values = new ContentValues();
            values.put("state_key", "notes_generation");
            values.put("state_value", String.valueOf(generation));
            db.insertWithOnConflict("local_state", null, values, SQLiteDatabase.CONFLICT_REPLACE);
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        return paths;
    }

    public synchronized void setShareToken(String localId, String token) {
        ContentValues values = new ContentValues();
        if (token == null || token.isEmpty()) values.putNull("share_token"); else values.put("share_token", token);
        getWritableDatabase().update("notes", values, "local_id=?", new String[]{localId});
    }

    public synchronized Attachment addAttachment(String noteLocalId, String name, String filePath, long size) {
        Attachment a = new Attachment();
        a.localId = UUID.randomUUID().toString();
        a.noteLocalId = noteLocalId;
        a.displayName = name;
        a.localPath = filePath;
        a.sizeBytes = size;
        a.uploadedAt = System.currentTimeMillis();
        a.syncState = "LOCAL_NEW";
        getWritableDatabase().insertOrThrow("attachments", null, attachmentValues(a));
        return a;
    }

    public synchronized List<Attachment> attachments(String noteLocalId) {
        List<Attachment> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM attachments WHERE note_local_id=? AND sync_state!='DELETE' ORDER BY uploaded_at DESC", new String[]{noteLocalId})) {
            while (c.moveToNext()) list.add(readAttachment(c));
        }
        return list;
    }

    public synchronized List<Attachment> attachmentsForSync() {
        List<Attachment> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM attachments WHERE sync_state='LOCAL_NEW' OR sync_state='DIRTY'", null)) {
            while (c.moveToNext()) list.add(readAttachment(c));
        }
        return list;
    }

    public synchronized List<Attachment> allAttachments() {
        List<Attachment> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM attachments WHERE sync_state!='DELETE' ORDER BY uploaded_at DESC", null)) {
            while (c.moveToNext()) list.add(readAttachment(c));
        }
        return list;
    }

    public synchronized Attachment attachmentByServerId(long serverId) {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM attachments WHERE server_id=?", new String[]{String.valueOf(serverId)})) {
            return c.moveToFirst() ? readAttachment(c) : null;
        }
    }

    public synchronized void markAttachmentSynced(Attachment a, long serverId, long uploadedAt) {
        a.serverId = serverId;
        a.uploadedAt = uploadedAt;
        a.syncState = "CLEAN";
        getWritableDatabase().update("attachments", attachmentValues(a), "local_id=?", new String[]{a.localId});
    }

    public synchronized void addRemoteAttachment(String noteLocalId, JSONObject remote, String path) {
        Attachment a = new Attachment();
        a.localId = UUID.randomUUID().toString();
        a.noteLocalId = noteLocalId;
        a.serverId = remote.optLong("id");
        a.displayName = remote.optString("originalName", "Файл");
        a.localPath = path;
        a.sizeBytes = remote.optLong("sizeBytes");
        a.uploadedAt = remote.optLong("uploadedAt", System.currentTimeMillis());
        a.syncState = "CLEAN";
        getWritableDatabase().insertWithOnConflict("attachments", null, attachmentValues(a), SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized void markAttachmentDeleted(Attachment a) {
        if (a.serverId == null) getWritableDatabase().delete("attachments", "local_id=?", new String[]{a.localId});
        else {
            ContentValues values = new ContentValues();
            values.put("sync_state", "DELETE");
            getWritableDatabase().update("attachments", values, "local_id=?", new String[]{a.localId});
        }
    }

    public synchronized List<Attachment> deletedAttachments() {
        List<Attachment> list = new ArrayList<>();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM attachments WHERE sync_state='DELETE' AND server_id IS NOT NULL", null)) {
            while (c.moveToNext()) list.add(readAttachment(c));
        }
        return list;
    }

    public synchronized void removeAttachment(String localId) {
        getWritableDatabase().delete("attachments", "local_id=?", new String[]{localId});
    }

    public synchronized long localAttachmentBytes() {
        try (Cursor c = getReadableDatabase().rawQuery("SELECT COALESCE(SUM(size_bytes),0) FROM attachments WHERE sync_state!='DELETE'", null)) {
            return c.moveToFirst() ? c.getLong(0) : 0;
        }
    }

    private ContentValues values(Note n) {
        ContentValues v = new ContentValues();
        v.put("local_id", n.localId);
        if (n.serverId == null) v.putNull("server_id"); else v.put("server_id", n.serverId);
        v.put("client_id", n.clientId);
        v.put("title", n.title); v.put("body", n.body); v.put("created_at", n.createdAt); v.put("updated_at", n.updatedAt);
        v.put("server_updated_at", n.serverUpdatedAt); v.put("base_title", n.baseTitle); v.put("base_body", n.baseBody);
        v.put("sync_state", n.syncState); v.put("share_token", n.shareToken);
        return v;
    }

    private ContentValues attachmentValues(Attachment a) {
        ContentValues v = new ContentValues();
        v.put("local_id", a.localId); v.put("note_local_id", a.noteLocalId);
        if (a.serverId == null) v.putNull("server_id"); else v.put("server_id", a.serverId);
        v.put("display_name", a.displayName); v.put("local_path", a.localPath); v.put("size_bytes", a.sizeBytes);
        v.put("uploaded_at", a.uploadedAt); v.put("sync_state", a.syncState);
        return v;
    }

    private Note readNote(Cursor c) {
        Note n = new Note();
        n.localId = c.getString(c.getColumnIndexOrThrow("local_id"));
        int id = c.getColumnIndexOrThrow("server_id"); n.serverId = c.isNull(id) ? null : c.getLong(id);
        n.clientId = c.getString(c.getColumnIndexOrThrow("client_id"));
        n.title = c.getString(c.getColumnIndexOrThrow("title")); n.body = c.getString(c.getColumnIndexOrThrow("body"));
        n.createdAt = c.getLong(c.getColumnIndexOrThrow("created_at")); n.updatedAt = c.getLong(c.getColumnIndexOrThrow("updated_at"));
        n.serverUpdatedAt = c.getLong(c.getColumnIndexOrThrow("server_updated_at"));
        n.baseTitle = c.getString(c.getColumnIndexOrThrow("base_title")); n.baseBody = c.getString(c.getColumnIndexOrThrow("base_body"));
        n.syncState = c.getString(c.getColumnIndexOrThrow("sync_state")); n.shareToken = c.getString(c.getColumnIndexOrThrow("share_token"));
        return n;
    }

    private Attachment readAttachment(Cursor c) {
        Attachment a = new Attachment();
        a.localId = c.getString(c.getColumnIndexOrThrow("local_id")); a.noteLocalId = c.getString(c.getColumnIndexOrThrow("note_local_id"));
        int id = c.getColumnIndexOrThrow("server_id"); a.serverId = c.isNull(id) ? null : c.getLong(id);
        a.displayName = c.getString(c.getColumnIndexOrThrow("display_name")); a.localPath = c.getString(c.getColumnIndexOrThrow("local_path"));
        a.sizeBytes = c.getLong(c.getColumnIndexOrThrow("size_bytes")); a.uploadedAt = c.getLong(c.getColumnIndexOrThrow("uploaded_at"));
        a.syncState = c.getString(c.getColumnIndexOrThrow("sync_state"));
        return a;
    }

    private void applyRemote(Note n, JSONObject remote) {
        n.serverId = remote.optLong("id");
        String clientId = remote.optString("clientId", "");
        if (!clientId.isEmpty()) n.clientId = clientId;
        if (n.clientId == null || n.clientId.isEmpty()) n.clientId = n.localId;
        n.title = remote.optString("title", ""); n.body = remote.optString("body", "");
        n.createdAt = remote.optLong("createdAt", n.createdAt);
        n.updatedAt = remote.optLong("updatedAt", n.updatedAt);
        n.serverUpdatedAt = n.updatedAt;
        n.baseTitle = n.title; n.baseBody = n.body;
        n.shareToken = remote.isNull("shareToken") ? null : remote.optString("shareToken", null);
    }

    public static final class Note {
        public String localId, clientId, title = "", body = "", baseTitle = "", baseBody = "", syncState = "LOCAL_NEW", shareToken;
        public Long serverId;
        public long createdAt, updatedAt, serverUpdatedAt;
    }

    public static final class Attachment {
        public String localId, noteLocalId, displayName, localPath, syncState;
        public Long serverId;
        public long sizeBytes, uploadedAt;
    }
}
