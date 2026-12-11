package ru.des.notes;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public final class ApiClient {
    public static final String DEFAULT_BASE = "https://des.is-pro.dev/notes";
    static final String SERVER_PREFS = "server_settings";
    static final String SERVER_KEY = "base_url";
    private final SecureSession session;
    private final SharedPreferences serverPreferences;

    public ApiClient(Context context) {
        Context app = context.getApplicationContext();
        session = new SecureSession(app);
        serverPreferences = app.getSharedPreferences(SERVER_PREFS, Context.MODE_PRIVATE);
    }

    public String baseUrl() { return configuredBaseUrl(serverPreferences.getString(SERVER_KEY, DEFAULT_BASE)); }

    public void setBaseUrl(String value) {
        serverPreferences.edit().putString(SERVER_KEY, normalizeBaseUrl(value)).apply();
    }

    static String configuredBaseUrl(String value) {
        try { return normalizeBaseUrl(value); }
        catch (IllegalArgumentException ignored) { return DEFAULT_BASE; }
    }

    public static String normalizeBaseUrl(String value) {
        String input = value == null ? "" : value.trim();
        if (input.isEmpty()) throw new IllegalArgumentException("Введите адрес сервера.");
        if (!input.contains("://")) input = "https://" + input;
        try {
            URI uri = new URI(input);
            if (!"https".equalsIgnoreCase(uri.getScheme())) throw new IllegalArgumentException("Используйте адрес с HTTPS для защиты пароля и сессии.");
            if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null)
                throw new IllegalArgumentException("Введите адрес сервера без логина, параметров или фрагмента.");
            if (uri.getPort() > 65535) throw new IllegalArgumentException("Неверный порт сервера.");
            String normalized = uri.toASCIIString();
            while (normalized.endsWith("/")) normalized = normalized.substring(0, normalized.length() - 1);
            return normalized;
        } catch (java.net.URISyntaxException e) {
            throw new IllegalArgumentException("Проверьте формат адреса сервера.");
        }
    }

    public JSONObject get(String path) throws Exception { return request("GET", path, null); }
    public JSONObject post(String path, JSONObject body) throws Exception { return request("POST", path, body); }
    public JSONObject put(String path, JSONObject body) throws Exception { return request("PUT", path, body); }
    public JSONObject delete(String path) throws Exception { return request("DELETE", path, new JSONObject()); }

    public JSONObject request(String method, String path, JSONObject body) throws Exception {
        HttpURLConnection connection = open(method, path);
        if (body != null) {
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setDoOutput(true);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = connection.getOutputStream()) { out.write(bytes); }
        }
        return readJson(connection);
    }

    public JSONObject upload(String path, File file, String displayName) throws Exception {
        HttpURLConnection connection = open("POST", path);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/octet-stream");
        connection.setRequestProperty("X-File-Name", Uri.encode(displayName));
        connection.setFixedLengthStreamingMode(file.length());
        try (InputStream in = new java.io.FileInputStream(file); OutputStream out = connection.getOutputStream()) {
            byte[] buffer = new byte[32 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
        }
        return readJson(connection);
    }

    public byte[] download(String path, long maximumBytes) throws Exception {
        HttpURLConnection connection = open("GET", path);
        int code = connection.getResponseCode();
        saveCookie(connection);
        if (code < 200 || code >= 300) throw error(connection, code);
        try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[32 * 1024];
            int read;
            long total = 0;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > maximumBytes) throw new IOException("Файл превышает допустимый размер.");
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        } finally {
            connection.disconnect();
        }
    }

    public String cookie() { return session.get("cookie"); }
    public String csrf() { return session.get("csrf"); }
    public void setCsrf(String csrf) { session.put("csrf", csrf); }
    public void clearSession() { session.clear(); }
    public void saveAccount(JSONObject user) { session.put("user", user == null ? "" : user.toString()); }
    public JSONObject savedAccount() {
        String value = session.get("user");
        try { return value.isEmpty() ? null : new JSONObject(value); } catch (Exception ignored) { return null; }
    }

    private HttpURLConnection open(String method, String path) throws Exception {
        URL url = new URL(baseUrl() + (path.startsWith("/") ? path : "/" + path));
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(30000);
        connection.setUseCaches(false);
        connection.setRequestProperty("Accept", "application/json");
        String cookie = session.get("cookie");
        if (!cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        if (!method.equals("GET")) {
            String csrf = session.get("csrf");
            if (!csrf.isEmpty()) connection.setRequestProperty("X-CSRF-Token", csrf);
        }
        return connection;
    }

    private JSONObject readJson(HttpURLConnection connection) throws Exception {
        int code = connection.getResponseCode();
        saveCookie(connection);
        InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
        String body = "";
        if (stream != null) {
            try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
                body = out.toString(StandardCharsets.UTF_8.name());
            }
        }
        connection.disconnect();
        if (code < 200 || code >= 300) {
            String message = "Ошибка соединения: " + code;
            try { message = new JSONObject(body).optString("error", message); } catch (Exception ignored) { }
            throw new ApiException(code, message);
        }
        return body.trim().isEmpty() ? new JSONObject() : new JSONObject(body);
    }

    private ApiException error(HttpURLConnection connection, int code) throws IOException {
        String message = "Ошибка соединения: " + code;
        InputStream stream = connection.getErrorStream();
        if (stream != null) {
            try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096];
                int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
                try { message = new JSONObject(out.toString(StandardCharsets.UTF_8.name())).optString("error", message); } catch (Exception ignored) { }
            }
        }
        return new ApiException(code, message);
    }

    private void saveCookie(HttpURLConnection connection) {
        String setCookie = connection.getHeaderField("Set-Cookie");
        if (setCookie == null) return;
        String first = setCookie.split(";", 2)[0].trim();
        if (first.startsWith("notes_session=")) {
            String value = first.substring("notes_session=".length());
            session.put("cookie", value.isEmpty() ? "" : first);
        }
    }

    public static final class ApiException extends IOException {
        public final int status;
        public ApiException(int status, String message) { super(message); this.status = status; }
    }
}
