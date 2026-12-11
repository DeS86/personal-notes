package ru.des.notes;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class SyncManager {
    private SyncManager() { }

    public static synchronized SyncResult sync(Context context) throws Exception {
        ApiClient api = new ApiClient(context);
        if (api.cookie().isEmpty()) throw new ApiClient.ApiException(401, "Войдите в приложение, чтобы синхронизировать заметки.");
        LocalStore store = new LocalStore(context);
        int changed = 0;
        int conflicts = 0;

        JSONObject notesResponse = api.get("/api/notes");
        int notesGeneration = Math.max(0, notesResponse.optInt("notesGeneration", 0));
        JSONArray serverNotes = notesResponse.optJSONArray("notes");
        if (serverNotes == null) serverNotes = new JSONArray();
        for (String path : store.applyNotesGeneration(notesGeneration)) deleteLocalFile(path);
        Map<Long, JSONObject> remote = new HashMap<>();
        for (int i = 0; i < serverNotes.length(); i++) {
            JSONObject item = serverNotes.getJSONObject(i);
            remote.put(item.optLong("id"), item);
        }
        Set<Long> localServerIds = new HashSet<>();
        for (LocalStore.Note note : store.notesForSync()) if (note.serverId != null) localServerIds.add(note.serverId);
        Set<Long> remoteServerIds = new HashSet<>(remote.keySet());
        Set<Long> missingRemoteIds = new HashSet<>(remoteServerIds);
        missingRemoteIds.removeAll(localServerIds);

        for (LocalStore.Note note : store.notesForSync()) {
            if ("LOCAL_NEW".equals(note.syncState)) {
                if (note.title.trim().isEmpty() && note.body.trim().isEmpty()) continue;
                JSONObject payload = new JSONObject().put("title", note.title).put("body", note.body)
                        .put("clientId", note.clientId).put("notesGeneration", notesGeneration);
                JSONObject result = api.post("/api/notes", payload).optJSONObject("note");
                if (result != null) { store.markSynced(note, result); remote.remove(note.serverId); changed++; }
                continue;
            }
            if (note.serverId == null) continue;
            JSONObject server = remote.remove(note.serverId);
            if ("DELETE".equals(note.syncState)) {
                if (server == null) {
                    store.removeNotePermanently(note.localId);
                } else if (server.optLong("updatedAt") > note.serverUpdatedAt && remoteDiffersFromBase(note, server)) {
                    store.updateFromRemote(note, server);
                    conflicts++;
                } else {
                    api.delete("/api/notes/" + note.serverId);
                    store.removeNotePermanently(note.localId);
                }
                changed++;
                continue;
            }
            if (server == null) {
                if ("DIRTY".equals(note.syncState)) {
                    store.makeLocalConflictCopy(note);
                    conflicts++;
                }
                store.removeNotePermanently(note.localId);
                changed++;
                continue;
            }
            if ("CLEAN".equals(note.syncState)) {
                if (remoteDiffersFromLocal(note, server)) store.updateFromRemote(note, server);
                continue;
            }
            if ("DIRTY".equals(note.syncState)) {
                if (server.optLong("updatedAt") > note.serverUpdatedAt && remoteDiffersFromBase(note, server)) {
                    store.makeLocalConflictCopy(note);
                    store.updateFromRemote(note, server);
                    conflicts++;
                    changed++;
                } else {
                    JSONObject saved = api.put("/api/notes/" + note.serverId,
                            new JSONObject().put("title", note.title).put("body", note.body)).optJSONObject("note");
                    if (saved != null) store.markSynced(note, saved);
                    changed++;
                }
            }
        }

        for (Map.Entry<Long, JSONObject> entry : remote.entrySet()) {
            if (missingRemoteIds.contains(entry.getKey())) store.addRemoteNote(entry.getValue());
        }
        syncAttachments(context, api, store);
        return new SyncResult(changed, conflicts, store.allNotes().size());
    }

    private static boolean remoteDiffersFromBase(LocalStore.Note local, JSONObject remote) {
        return !local.baseTitle.equals(remote.optString("title", "")) || !local.baseBody.equals(remote.optString("body", ""));
    }

    private static boolean remoteDiffersFromLocal(LocalStore.Note local, JSONObject remote) {
        return !local.title.equals(remote.optString("title", "")) || !local.body.equals(remote.optString("body", ""))
                || local.updatedAt != remote.optLong("updatedAt", local.updatedAt);
    }

    private static void syncAttachments(Context context, ApiClient api, LocalStore store) throws Exception {
        for (LocalStore.Attachment removed : store.deletedAttachments()) {
            LocalStore.Note note = store.note(removed.noteLocalId);
            if (note != null && note.serverId != null && removed.serverId != null) {
                try { api.delete("/api/notes/" + note.serverId + "/attachments/" + removed.serverId); }
                catch (ApiClient.ApiException e) { if (e.status != 404) throw e; }
            }
            deleteLocalFile(removed.localPath);
            store.removeAttachment(removed.localId);
        }

        for (LocalStore.Attachment pending : store.attachmentsForSync()) {
            LocalStore.Note note = store.note(pending.noteLocalId);
            if (note == null || note.serverId == null || !new File(pending.localPath).isFile()) continue;
            JSONObject response = api.upload("/api/notes/" + note.serverId + "/attachments", new File(pending.localPath), pending.displayName);
            JSONObject attachment = response.optJSONObject("attachment");
            if (attachment != null) store.markAttachmentSynced(pending, attachment.optLong("id"), attachment.optLong("uploadedAt", System.currentTimeMillis()));
        }

        File directory = store.attachmentDirectory();
        if (!directory.exists()) directory.mkdirs();
        for (LocalStore.Note note : store.allNotes()) {
            if (note.serverId == null) continue;
            JSONArray attachments = api.get("/api/notes/" + note.serverId + "/attachments").optJSONArray("attachments");
            if (attachments == null) continue;
            for (int i = 0; i < attachments.length(); i++) {
                JSONObject remote = attachments.getJSONObject(i);
                long id = remote.optLong("id");
                LocalStore.Attachment local = store.attachmentByServerId(id);
                if (local != null && new File(local.localPath).isFile()) continue;
                String fileName = "remote_" + id + ".bin";
                File file = new File(directory, fileName);
                if (!file.isFile() || file.length() != remote.optLong("sizeBytes")) {
                    byte[] content = api.download("/api/notes/" + note.serverId + "/attachments/" + id, 10L * 1024 * 1024);
                    try (FileOutputStream out = new FileOutputStream(file)) { out.write(content); }
                }
                if (local == null) store.addRemoteAttachment(note.localId, remote, file.getAbsolutePath());
            }
        }
    }

    private static void deleteLocalFile(String path) {
        if (path == null || path.isEmpty()) return;
        try { new File(path).delete(); } catch (Exception ignored) { }
    }

    public static final class SyncResult {
        public final int changed;
        public final int conflicts;
        public final int noteCount;
        public SyncResult(int changed, int conflicts, int noteCount) {
            this.changed = changed; this.conflicts = conflicts; this.noteCount = noteCount;
        }
    }
}
