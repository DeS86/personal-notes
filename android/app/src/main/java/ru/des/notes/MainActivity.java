package ru.des.notes;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DatePickerDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.database.sqlite.SQLiteConstraintException;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

public final class MainActivity extends Activity {
    private static final int PICK_ATTACHMENT = 4101;
    private static final int EXPORT_ATTACHMENT = 4102;
    private static final int ALLOW_UPDATE_INSTALL = 4103;
    private static final int MAX_FILE_BYTES = 10 * 1024 * 1024;
    private static final long MAX_UPDATE_BYTES = 80L * 1024 * 1024;
    private static final long AUTOMATIC_UPDATE_CHECK_INTERVAL = 12L * 60 * 60 * 1000;
    private static final long MAX_ACCOUNT_BYTES = 50L * 1024 * 1024;
    private static final int BG = 0xff0b0b0b;
    private static final int SURFACE = 0xff171717;
    private static final int LINE = 0xff373737;
    private static final int TEXT = 0xffeeeeee;
    private static final int MUTED = 0xffa0a0a0;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private ApiClient api;
    private LocalStore store;
    private SharedPreferences preferences;
    private JSONObject account;
    private LocalStore.Note selected;
    private LinearLayout root, page;
    private TextView statusText;
    private EditText titleInput, bodyInput;
    private String screen = "notes";
    private String resetToken = "";
    private String sharedToken = "";
    private String pendingExportPath = "";
    private String pendingExportName = "";
    private File pendingUpdateFile;
    private String searchText = "";
    private String sortMode = "Изменено: сначала новые";
    private String createdFrom = "";
    private String createdTo = "";
    private String captchaChallengeId = "";
    private String captchaQuestion = "Загрузите задачу";
    private boolean offlineMode;
    private boolean attachmentsExpanded;
    private boolean shareExpanded;
    private boolean filtersExpanded;
    private boolean updateDialogShowing;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        api = new ApiClient(this);
        store = new LocalStore(this);
        preferences = getSharedPreferences("app_settings", MODE_PRIVATE);
        if (savedInstanceState != null) {
            String updatePath = savedInstanceState.getString("pending_update_path", "");
            if (!updatePath.isEmpty()) pendingUpdateFile = new File(updatePath);
        }
        readResetLink(getIntent());
        readSharedLink(getIntent());
        initializeSession();
        if (sharedToken.isEmpty() && resetToken.isEmpty()) {
            main.postDelayed(this::checkForAppUpdateAutomatically, 1800);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        readResetLink(intent);
        readSharedLink(intent);
        if (!sharedToken.isEmpty()) renderSharedNote();
        if (!resetToken.isEmpty()) renderPasswordResetComplete();
    }

    @Override protected void onResume() {
        super.onResume();
        if (preferences == null) return;
        String pendingUpdate = preferences.getString("pending_update_manifest", "");
        if (pendingUpdate.isEmpty()) return;
        preferences.edit().remove("pending_update_manifest").apply();
        try {
            JSONObject release = new JSONObject(pendingUpdate);
            if (release.optInt("versionCode", 0) > installedVersionCode()) promptAppUpdate(release);
        } catch (Exception ignored) { }
    }

    private void readResetLink(Intent intent) {
        Uri uri = intent == null ? null : intent.getData();
        if (uri == null || uri.getFragment() == null) return;
        String fragment = uri.getFragment();
        if (fragment.startsWith("reset=")) resetToken = fragment.substring("reset=".length());
    }

    @Override protected void onSaveInstanceState(Bundle outState) {
        if (pendingUpdateFile != null) outState.putString("pending_update_path", pendingUpdateFile.getAbsolutePath());
        super.onSaveInstanceState(outState);
    }

    private void readSharedLink(Intent intent) {
        Uri uri = intent == null ? null : intent.getData();
        if (uri == null || !"des.is-pro.dev".equalsIgnoreCase(uri.getHost())) return;
        String path = uri.getPath();
        if (path == null) return;
        java.util.regex.Matcher matcher = java.util.regex.Pattern.compile("(?:^|/)s/([A-Za-z0-9_-]{22})/?$").matcher(path);
        if (matcher.find()) sharedToken = matcher.group(1);
    }

    private void initializeSession() {
        if (!sharedToken.isEmpty()) { renderSharedNote(); return; }
        io.execute(() -> {
            try {
                JSONObject session = api.get("/api/session");
                api.setCsrf(session.optString("csrfToken", ""));
                if (session.optBoolean("authenticated")) {
                    JSONObject user = session.optJSONObject("user");
                    account = user;
                    api.saveAccount(user);
                    offlineMode = false;
                    scheduleConfiguredSync();
                    main.post(this::renderNotes);
                    return;
                }
                if (!resetToken.isEmpty()) main.post(this::renderPasswordResetComplete);
                else main.post(() -> renderAuth(false, ""));
            } catch (Exception e) {
                JSONObject saved = api.savedAccount();
                if (saved != null) {
                    account = saved;
                    offlineMode = true;
                    main.post(this::renderNotes);
                } else {
                    main.post(() -> renderAuth(false, "Нет подключения к сайту. Проверьте интернет и попробуйте снова."));
                }
            }
        });
    }

    private void scheduleConfiguredSync() {
        int interval = preferences.getInt("sync_interval", 60);
        SyncScheduler.schedule(this, interval);
    }

    private void beginPage(String title, boolean workspace) {
        root = column();
        root.setPadding(dp(18), dp(12), dp(18), dp(16));
        root.setBackgroundColor(BG);
        TextView heading = text(title, 22, TEXT);
        heading.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        heading.setPadding(0, dp(5), 0, dp(13));
        root.addView(heading);
        if (workspace) addNavigation();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        page = column();
        page.setPadding(0, dp(10), 0, dp(24));
        scroll.addView(page);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        statusText = text(offlineMode ? "Офлайн · изменения сохраняются на устройстве" : "", 13, MUTED);
        statusText.setPadding(0, dp(8), 0, 0);
        root.addView(statusText);
        setContentView(root);
    }

    private void addNavigation() {
        HorizontalScrollView horizontal = new HorizontalScrollView(this);
        horizontal.setHorizontalScrollBarEnabled(false);
        LinearLayout nav = row();
        nav.addView(navButton("Заметки", () -> renderNotes()));
        nav.addView(navButton("Файлы", () -> renderAccountFiles()));
        nav.addView(navButton("Настройки", () -> renderSettings()));
        if (isSuperadmin()) nav.addView(navButton("Админка", () -> renderAdmin()));
        nav.addView(navButton("Выйти", this::logout));
        horizontal.addView(nav);
        root.addView(horizontal);
        View divider = new View(this);
        divider.setBackgroundColor(LINE);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(1));
        lp.topMargin = dp(8);
        root.addView(divider, lp);
    }

    private void renderAuth(boolean register, String message) {
        screen = "auth";
        offlineMode = false;
        beginPage("Личные заметки", false);
        addText(page, "Ваши заметки остаются на сервере и синхронизируются с приложением.", 14, MUTED);
        TextView serverLabel = addText(page, "Сервер: " + api.baseUrl(), 11, MUTED);
        serverLabel.setTextIsSelectable(true);
        page.addView(button("Изменить адрес сервера", this::editServerAddress));
        page.addView(button("Проверить обновления приложения", this::checkForAppUpdate));
        addSpace(page, 14);
        LinearLayout tabs = row();
        Button loginTab = button("Войти", () -> renderAuth(false, ""));
        Button registerTab = button("Регистрация", () -> renderAuth(true, ""));
        setEqualRowButton(loginTab); setEqualRowButton(registerTab);
        tabs.addView(loginTab); tabs.addView(registerTab);
        page.addView(tabs);
        addSpace(page, 12);
        if (register) renderRegistrationForm(); else renderLoginForm();
        if (!message.isEmpty()) addText(page, message, 13, 0xffff9a9a);
    }

    private void renderLoginForm() {
        EditText identifier = input("Логин или email");
        EditText password = input("Пароль");
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        page.addView(identifier); page.addView(password);
        Button submit = button("Войти", null);
        submit.setOnClickListener(v -> {
            submit.setEnabled(false);
            io.execute(() -> {
                try {
                    JSONObject session = api.get("/api/session");
                    api.setCsrf(session.optString("csrfToken", ""));
                    JSONObject body = new JSONObject().put("identifier", identifier.getText().toString().trim()).put("password", password.getText().toString());
                    JSONObject response = api.post("/api/login", body);
                    completeLogin(response.optJSONObject("user"), response.optString("csrfToken", ""));
                } catch (Exception e) { main.post(() -> { submit.setEnabled(true); showError(e); }); }
            });
        });
        page.addView(submit);
        addSpace(page, 6);
        page.addView(button("Забыли пароль?", this::renderPasswordResetRequest));
    }

    private void renderRegistrationForm() {
        EditText email = input("Email"); email.setInputType(InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText username = input("Логин");
        EditText password = input("Пароль · от 8 символов"); password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        EditText confirm = input("Повторите пароль"); confirm.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView captcha = addText(page, captchaQuestion, 14, TEXT);
        page.addView(button("Обновить задачу", () -> fetchCaptcha(captcha)));
        EditText captchaAnswer = input("Ответ на задачу");
        page.addView(email); page.addView(username); page.addView(password); page.addView(confirm); page.addView(captchaAnswer);
        fetchCaptcha(captcha);
        Button submit = button("Создать аккаунт", null);
        submit.setOnClickListener(v -> {
            if (password.getText().length() < 8 || !password.getText().toString().equals(confirm.getText().toString())) {
                showMessage("Проверьте пароль и подтверждение."); return;
            }
            submit.setEnabled(false);
            io.execute(() -> {
                try {
                    JSONObject session = api.get("/api/session");
                    api.setCsrf(session.optString("csrfToken", ""));
                    JSONObject body = new JSONObject().put("email", email.getText().toString().trim())
                            .put("username", username.getText().toString().trim()).put("password", password.getText().toString())
                            .put("passwordConfirmation", confirm.getText().toString()).put("captchaChallengeId", captchaChallengeId)
                            .put("captchaAnswer", captchaAnswer.getText().toString().trim());
                    JSONObject response = api.post("/api/register", body);
                    completeLogin(response.optJSONObject("user"), response.optString("csrfToken", ""));
                } catch (Exception e) { main.post(() -> { submit.setEnabled(true); showError(e); fetchCaptcha(captcha); }); }
            });
        });
        page.addView(submit);
    }

    private void fetchCaptcha(TextView target) {
        target.setText("Загружаю задачу…");
        io.execute(() -> {
            try {
                JSONObject session = api.get("/api/session");
                api.setCsrf(session.optString("csrfToken", ""));
                JSONObject data = api.get("/api/captcha");
                captchaChallengeId = data.optString("challengeId", "");
                captchaQuestion = data.optString("question", "Ответьте на задачу");
                api.setCsrf(data.optString("csrfToken", api.csrf()));
                main.post(() -> target.setText(captchaQuestion));
            } catch (Exception e) { main.post(() -> target.setText("Не удалось получить капчу. Нажмите «Обновить задачу».")); }
        });
    }

    private void completeLogin(JSONObject user, String csrf) {
        if (user == null) { main.post(() -> showMessage("Сервер не вернул данные аккаунта.")); return; }
        account = user;
        offlineMode = false;
        api.setCsrf(csrf);
        api.saveAccount(user);
        scheduleConfiguredSync();
        main.post(this::renderNotes);
        io.execute(() -> { try { SyncManager.sync(getApplicationContext()); checkForAppUpdate(false); } catch (Exception ignored) { } });
    }

    private void renderPasswordResetRequest() {
        beginPage("Восстановление пароля", false);
        addText(page, "На email придёт одноразовая ссылка. Она действует 30 минут.", 14, MUTED);
        EditText email = input("Email аккаунта"); email.setInputType(InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS); page.addView(email);
        Button send = button("Отправить ссылку", () -> io.execute(() -> {
            try {
                JSONObject session = api.get("/api/session"); api.setCsrf(session.optString("csrfToken", ""));
                JSONObject result = api.post("/api/password-reset/request", new JSONObject().put("email", email.getText().toString().trim()));
                main.post(() -> showMessage(result.optString("message", "Если аккаунт существует, ссылка отправлена.")));
            } catch (Exception e) { main.post(() -> showError(e)); }
        }));
        page.addView(send); page.addView(button("Назад ко входу", () -> renderAuth(false, "")));
    }

    private void renderPasswordResetComplete() {
        screen = "reset";
        beginPage("Новый пароль", false);
        if (resetToken.isEmpty()) { addText(page, "Ссылка восстановления недействительна.", 14, MUTED); return; }
        EditText password = input("Новый пароль · от 8 символов"); password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        EditText confirmation = input("Повторите пароль"); confirmation.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        page.addView(password); page.addView(confirmation);
        page.addView(button("Сохранить пароль", () -> {
            if (password.getText().length() < 8 || !password.getText().toString().equals(confirmation.getText().toString())) { showMessage("Пароли не совпадают или короче 8 символов."); return; }
            io.execute(() -> {
                try {
                    JSONObject session = api.get("/api/session"); api.setCsrf(session.optString("csrfToken", ""));
                    JSONObject result = api.post("/api/password-reset/complete", new JSONObject().put("token", resetToken).put("password", password.getText().toString()).put("passwordConfirmation", confirmation.getText().toString()));
                    api.setCsrf(result.optString("csrfToken", "")); resetToken = "";
                    main.post(() -> renderAuth(false, "Пароль изменён. Войдите с новым паролем."));
                } catch (Exception e) { main.post(() -> showError(e)); }
            });
        }));
    }

    private void renderSharedNote() {
        screen = "shared";
        offlineMode = false;
        beginPage("Просмотр заметки", false);
        addText(page, "Загружаю заметку по ссылке…", 14, MUTED);
        io.execute(() -> {
            try {
                JSONObject result = api.get("/api/shared/" + sharedToken);
                JSONObject note = result.optJSONObject("note");
                if (note == null) throw new IllegalStateException("Заметка по этой ссылке не найдена.");
                main.post(() -> {
                    beginPage("Личные заметки", false);
                    addText(page, "ДОСТУП ПО ССЫЛКЕ предоставил " + note.optString("sharedBy", "пользователь"), 12, MUTED);
                    addSpace(page, 8);
                    TextView title = addText(page, note.optString("title", "Без названия"), 20, TEXT);
                    title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
                    addText(page, "Создано " + dateTime(note.optLong("createdAt")) + " · Изменено " + dateTime(note.optLong("updatedAt")), 11, MUTED);
                    TextView body = addText(page, note.optString("body", ""), 16, TEXT);
                    body.setTextIsSelectable(true);
                    JSONArray attachments = note.optJSONArray("attachments");
                    if (attachments != null && attachments.length() > 0) {
                        addSpace(page, 12);
                        addText(page, "Файлы к заметке", 14, TEXT);
                        for (int i = 0; i < attachments.length(); i++) {
                            JSONObject file = attachments.optJSONObject(i);
                            if (file == null) continue;
                            LinearLayout item = row();
                            TextView label = addText(item, file.optString("originalName") + " · " + formatBytes(file.optLong("sizeBytes")), 12, MUTED);
                            label.setLayoutParams(new LinearLayout.LayoutParams(0, -2, 1));
                            label.setMaxLines(2);
                            label.setEllipsize(android.text.TextUtils.TruncateAt.END);
                            item.addView(button("Скачать", () -> downloadSharedAttachment(file)));
                            page.addView(item);
                        }
                    }
                    addSpace(page, 12);
                    addText(page, "Для редактирования и личных заметок войдите в аккаунт.", 13, MUTED);
                    page.addView(button("Открыть вход", () -> renderAuth(false, "")));
                });
            } catch (Exception e) { main.post(() -> {
                beginPage("Просмотр заметки", false);
                addText(page, e.getMessage() == null ? "Не удалось открыть ссылку." : e.getMessage(), 14, MUTED);
                page.addView(button("Войти", () -> renderAuth(false, "")));
            }); }
        });
    }

    private void downloadSharedAttachment(JSONObject attachment) {
        long id = attachment.optLong("id");
        String name = attachment.optString("originalName", "attachment");
        io.execute(() -> {
            File temp = null;
            try {
                byte[] content = api.download("/api/shared/" + sharedToken + "/attachments/" + id, MAX_FILE_BYTES);
                temp = File.createTempFile("shared-note-", ".bin", getCacheDir());
                try (FileOutputStream out = new FileOutputStream(temp)) { out.write(content); }
                File ready = temp;
                main.post(() -> {
                    pendingExportPath = ready.getAbsolutePath();
                    pendingExportName = name;
                    openExportPicker();
                });
            } catch (Exception e) {
                if (temp != null) temp.delete();
                main.post(() -> showError(e));
            }
        });
    }

    private void logout() {
        io.execute(() -> {
            try { api.post("/api/logout", new JSONObject()); } catch (Exception ignored) { }
            api.clearSession();
            account = null; selected = null;
            main.post(() -> renderAuth(false, "Вы вышли из аккаунта."));
        });
    }

    private boolean isSuperadmin() { return account != null && "superadmin".equals(account.optString("role")); }

    private void renderNotes() {
        screen = "notes";
        beginPage("Личные заметки · " + (account == null ? "" : account.optString("username")), true);
        TextView statistics = addText(page, "Личная статистика загружается…", 13, MUTED);
        loadPersonalStats(statistics);

        HorizontalScrollView actionScroll = new HorizontalScrollView(this);
        actionScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout actions = row();
        actions.addView(button("+ Новая заметка", this::newNote));
        actions.addView(button(filtersExpanded ? "Поиск и фильтр ▲" : "Поиск и фильтр ▼", () -> {
            filtersExpanded = !filtersExpanded;
            renderNotes();
        }));
        actions.addView(button("Синхронизировать", this::requestSync));
        actionScroll.addView(actions);
        page.addView(actionScroll);

        if (filtersExpanded) {
            LinearLayout filterPanel = column();
            filterPanel.setPadding(dp(10), dp(9), dp(10), dp(5));
            filterPanel.setBackgroundColor(SURFACE);
            EditText search = input("Поиск по заголовку и тексту");
            search.setText(searchText);
            Spinner sort = spinner(new String[]{"Изменено: сначала новые", "Создано: сначала новые", "Создано: сначала старые", "По алфавиту"});
            int sortIndex = sortMode.equals("Создано: сначала новые") ? 1 : sortMode.equals("Создано: сначала старые") ? 2 : sortMode.equals("По алфавиту") ? 3 : 0;
            sort.setSelection(sortIndex);
            EditText from = input("Создано с · YYYY-MM-DD"); from.setText(createdFrom);
            EditText to = input("Создано по · YYYY-MM-DD"); to.setText(createdTo);
            Button apply = button("Применить фильтр", () -> {
                searchText = search.getText().toString().trim();
                sortMode = String.valueOf(sort.getSelectedItem());
                createdFrom = from.getText().toString().trim();
                createdTo = to.getText().toString().trim();
                renderNotes();
            });
            filterPanel.addView(search); filterPanel.addView(sort); filterPanel.addView(from); filterPanel.addView(to); filterPanel.addView(apply);
            page.addView(filterPanel);
        }
        addSpace(page, 8);

        List<LocalStore.Note> notes = new ArrayList<>(store.allNotes());
        String q = searchText.toLowerCase(Locale.ROOT);
        notes.removeIf(n -> !q.isEmpty() && !(n.title + " " + n.body).toLowerCase(Locale.ROOT).contains(q));
        long fromMs = dateBound(createdFrom, false), toMs = dateBound(createdTo, true);
        notes.removeIf(n -> n.createdAt < fromMs || n.createdAt > toMs);
        if ("По алфавиту".equals(sortMode)) notes.sort(Comparator.comparing(n -> n.title.toLowerCase(Locale.ROOT)));
        else if ("Создано: сначала старые".equals(sortMode)) notes.sort(Comparator.comparingLong(n -> n.createdAt));
        else if ("Создано: сначала новые".equals(sortMode)) notes.sort((a, b) -> Long.compare(b.createdAt, a.createdAt));
        else notes.sort((a, b) -> Long.compare(b.updatedAt, a.updatedAt));

        if (notes.isEmpty()) addText(page, "Заметок пока нет. Нажмите «Новая заметка», чтобы создать первую.", 14, MUTED);
        String lastDay = "";
        for (LocalStore.Note note : notes) {
            String day = dateOnly(note.createdAt);
            if (!day.equals(lastDay)) {
                TextView dayHeader = addText(page, day, 11, MUTED);
                dayHeader.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                dayHeader.setPadding(0, dp(10), 0, dp(4));
                lastDay = day;
            }
            LinearLayout card = column();
            card.setPadding(dp(13), dp(11), dp(13), dp(11));
            card.setBackgroundColor(SURFACE);
            TextView name = addText(card, note.title.trim().isEmpty() ? "Без названия" : note.title, 16, TEXT);
            name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
            addText(card, "Создано " + dateTime(note.createdAt) + " · Изменено " + dateTime(note.updatedAt) + syncMark(note), 10, MUTED);
            card.setOnClickListener(v -> { selected = store.note(note.localId); renderEditor(); });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
            lp.bottomMargin = dp(8);
            page.addView(card, lp);
        }
    }

    private void loadPersonalStats(TextView target) {
        io.execute(() -> {
            try {
                JSONObject stats = api.get("/api/stats/personal?timeZone=Africa/Khartoum");
                String label = "Мои заметки: " + stats.optInt("notesTotal") + " всего · " + stats.optInt("notesCreatedToday") + " создано сегодня · " + stats.optInt("notesEditedToday") + " изменено сегодня";
                main.post(() -> target.setText(label));
            } catch (Exception e) { main.post(() -> target.setText("Личная статистика появится после подключения к сайту.")); }
        });
    }

    private void newNote() {
        selected = store.createDraft();
        attachmentsExpanded = false;
        shareExpanded = false;
        renderEditor();
    }

    private void renderEditor() {
        if (selected == null) { renderNotes(); return; }
        screen = "editor";
        beginPage("Заметка", true);
        LinearLayout editorNavigation = row();
        Button backButton = button("← Заметки", () -> { saveCurrentLocal(); renderNotes(); });
        Button deleteButton = dangerButton("Удалить", this::confirmDeleteNote);
        setEqualRowButton(backButton);
        setEqualRowButton(deleteButton);
        editorNavigation.addView(backButton);
        editorNavigation.addView(deleteButton);
        page.addView(editorNavigation);
        addText(page, "Создано " + dateTime(selected.createdAt) + "\nИзменено " + dateTime(selected.updatedAt) + syncMark(selected), 11, MUTED);
        titleInput = input("Заголовок заметки");
        titleInput.setText(selected.title);
        bodyInput = input("Текст заметки");
        bodyInput.setMinLines(8);
        bodyInput.setGravity(Gravity.TOP | Gravity.START);
        bodyInput.setText(selected.body);
        page.addView(titleInput); page.addView(bodyInput);
        Button saveButton = button("Сохранить", this::saveCurrentAndSync);
        saveButton.setLayoutParams(new LinearLayout.LayoutParams(-1, -2));
        page.addView(saveButton);

        View editorSectionDivider = new View(this);
        editorSectionDivider.setBackgroundColor(LINE);
        LinearLayout.LayoutParams editorDividerParams = new LinearLayout.LayoutParams(-1, dp(1));
        editorDividerParams.topMargin = dp(10);
        editorDividerParams.bottomMargin = dp(10);
        page.addView(editorSectionDivider, editorDividerParams);

        Button attachmentToggle = compactButton(attachmentsExpanded ? "ФАЙЛЫ К ЗАМЕТКЕ  ▲" : "ФАЙЛЫ К ЗАМЕТКЕ  ▼", () -> {
            saveCurrentLocal(); attachmentsExpanded = !attachmentsExpanded; renderEditor();
        });
        page.addView(attachmentToggle);
        if (attachmentsExpanded) renderAttachments();

        Button shareToggle = compactButton(shareExpanded ? "ОБЩИЙ ДОСТУП  ▲" : "ОБЩИЙ ДОСТУП  ▼", () -> {
            saveCurrentLocal(); shareExpanded = !shareExpanded; renderEditor();
        });
        page.addView(shareToggle);
        if (shareExpanded) renderShareControls();
    }

    private void renderAttachments() {
        LinearLayout panel = column();
        panel.setPadding(dp(11), dp(8), dp(11), dp(8));
        panel.setBackgroundColor(SURFACE);
        boolean allowed = account != null && (isSuperadmin() || account.optBoolean("canUploadFiles"));
        if (allowed) {
            long used = store.localAttachmentBytes();
            addText(panel, "До 10 МБ на файл · локально занято " + formatBytes(used) + " из 50 МБ.", 12, MUTED);
            page.addView(button("Прикрепить файл", this::pickAttachment));
        } else addText(panel, "Прикрепление файлов не разрешено для этого аккаунта.", 12, MUTED);

        List<LocalStore.Attachment> files = store.attachments(selected.localId);
        if (files.isEmpty()) addText(panel, "Файлов пока нет.", 12, MUTED);
        for (LocalStore.Attachment file : files) {
            LinearLayout item = column();
            addText(item, file.displayName + " · " + formatBytes(file.sizeBytes) + ("CLEAN".equals(file.syncState) ? "" : " · ждёт синхронизации"), 12, TEXT);
            LinearLayout actions = row();
            Button download = button("Скачать", () -> exportAttachment(file));
            Button remove = button("Удалить", () -> deleteAttachment(file));
            setEqualRowButton(download); setEqualRowButton(remove);
            actions.addView(download); actions.addView(remove);
            item.addView(actions);
            panel.addView(item);
        }
        page.addView(panel);
    }

    private void renderShareControls() {
        LinearLayout panel = column();
        panel.setPadding(dp(11), dp(8), dp(11), dp(8));
        panel.setBackgroundColor(SURFACE);
        if (selected.shareToken == null || selected.shareToken.isEmpty()) {
            page.addView(button("Создать ссылку для чтения", () -> createShareLink()));
        } else {
            String link = api.baseUrl() + "/s/" + selected.shareToken;
            addText(panel, link, 12, TEXT);
            panel.addView(button("Поделиться ссылкой", () -> shareText(link)));
            panel.addView(button("Отключить ссылку", () -> revokeShareLink()));
        }
        page.addView(panel);
    }

    private void saveCurrentAndSync() {
        if (saveCurrentLocal()) requestSync();
    }

    private boolean saveCurrentLocal() {
        if (selected == null || titleInput == null || bodyInput == null) return false;
        String title = titleInput.getText().toString().trim();
        String body = bodyInput.getText().toString();
        if (title.isEmpty() && body.trim().isEmpty()) {
            showMessage("Добавьте заголовок или текст заметки перед сохранением.");
            return false;
        }
        if (!title.equals(selected.title) || !body.equals(selected.body)) {
            store.saveNote(selected, title, body);
            selected = store.note(selected.localId);
        }
        return true;
    }

    private void confirmDeleteNote() {
        new AlertDialog.Builder(this).setTitle("Удалить заметку?")
                .setMessage("Удаление сохранится на устройстве и будет синхронизировано с сайтом.")
                .setNegativeButton("Отмена", null).setPositiveButton("Удалить", (d, w) -> {
                    String localId = selected.localId;
                    store.markDeleted(selected);
                    selected = null;
                    requestSync();
                    renderNotes();
                }).show();
    }

    private void pickAttachment() {
        if (!saveCurrentLocal()) return;
        if (account == null || (!isSuperadmin() && !account.optBoolean("canUploadFiles"))) { showMessage("Нет права прикреплять файлы."); return; }
        if (store.localAttachmentBytes() >= MAX_ACCOUNT_BYTES) { showMessage("Лимит 50 МБ исчерпан. Удалите файл в настройках аккаунта."); return; }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        startActivityForResult(intent, PICK_ATTACHMENT);
    }

    private void exportAttachment(LocalStore.Attachment attachment) {
        if (attachment.localPath == null || !new File(attachment.localPath).isFile()) { showMessage("Файл ещё не загружен на устройство. Синхронизируйте заметки."); return; }
        pendingExportPath = attachment.localPath;
        pendingExportName = attachment.displayName;
        openExportPicker();
    }

    private void openExportPicker() {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/octet-stream");
        intent.putExtra(Intent.EXTRA_TITLE, pendingExportName);
        startActivityForResult(intent, EXPORT_ATTACHMENT);
    }

    private void deleteAttachment(LocalStore.Attachment attachment) {
        new AlertDialog.Builder(this).setTitle("Удалить файл?").setMessage(attachment.displayName)
                .setNegativeButton("Отмена", null).setPositiveButton("Удалить", (d, w) -> {
                    store.markAttachmentDeleted(attachment);
                    if ("LOCAL_NEW".equals(attachment.syncState) || attachment.serverId == null) {
                        try { new File(attachment.localPath).delete(); } catch (Exception ignored) { }
                    }
                    renderEditor();
                    requestSync();
                }).show();
    }

    private void createShareLink() {
        if (!saveCurrentLocal()) return;
        requestSyncThen(() -> {
            if (selected == null || selected.serverId == null) { showMessage("Сначала синхронизируйте заметку."); return; }
            io.execute(() -> {
                try {
                    JSONObject result = api.post("/api/notes/" + selected.serverId + "/share", new JSONObject());
                    store.setShareToken(selected.localId, result.optString("shareToken", ""));
                    main.post(() -> { selected = store.note(selected.localId); renderEditor(); });
                } catch (Exception e) { main.post(() -> showError(e)); }
            });
        });
    }

    private void revokeShareLink() {
        if (selected == null || selected.serverId == null) return;
        io.execute(() -> {
            try {
                api.delete("/api/notes/" + selected.serverId + "/share");
                store.setShareToken(selected.localId, null);
                main.post(() -> { selected = store.note(selected.localId); renderEditor(); });
            } catch (Exception e) { main.post(() -> showError(e)); }
        });
    }

    private void shareText(String value) {
        Intent intent = new Intent(Intent.ACTION_SEND);
        intent.setType("text/plain"); intent.putExtra(Intent.EXTRA_TEXT, value);
        startActivity(Intent.createChooser(intent, "Поделиться ссылкой"));
    }

    private void requestSyncThen(Runnable after) {
        if (!saveCurrentLocal()) return;
        io.execute(() -> {
            try { SyncManager.sync(getApplicationContext()); checkForAppUpdate(false); main.post(after); }
            catch (Exception e) { main.post(() -> showError(e)); }
        });
    }

    private void requestSync() {
        if ("editor".equals(screen) && selected != null) saveCurrentLocal();
        if (statusText != null) statusText.setText("Синхронизация…");
        io.execute(() -> {
            try {
                SyncManager.SyncResult result = SyncManager.sync(getApplicationContext());
                checkForAppUpdate(false);
                offlineMode = false;
                main.post(() -> {
                    if ("editor".equals(screen) && selected != null) { selected = store.note(selected.localId); renderEditor(); }
                    else if ("notes".equals(screen)) renderNotes();
                    else if ("files".equals(screen)) renderAccountFiles();
                    if (statusText != null) statusText.setText(result.conflicts > 0
                            ? "Синхронизация завершена. Сохранены обе версии конфликтных заметок: " + result.conflicts
                            : "Синхронизировано · заметок: " + result.noteCount);
                });
            } catch (Exception e) {
                offlineMode = true;
                main.post(() -> { if (statusText != null) statusText.setText("Офлайн · изменения сохранены на устройстве и ждут синхронизации."); });
            }
        });
    }

    private void renderAccountFiles() {
        screen = "files";
        beginPage("Файлы аккаунта", true);
        long used = store.localAttachmentBytes();
        addText(page, "Лимит хранилища: " + formatBytes(used) + " из 50 МБ. Файлы доступны офлайн после синхронизации.", 13, MUTED);
        page.addView(button("Синхронизировать файлы", this::requestSync));
        List<LocalStore.Attachment> files = store.allAttachments();
        if (files.isEmpty()) addText(page, "Прикреплённых файлов пока нет.", 14, MUTED);
        for (LocalStore.Attachment file : files) {
            LinearLayout card = column();
            card.setPadding(dp(12), dp(10), dp(12), dp(10));
            card.setBackgroundColor(SURFACE);
            addText(card, file.displayName, 14, TEXT);
            LocalStore.Note note = store.note(file.noteLocalId);
            addText(card, "Заметка: " + (note == null || note.title.trim().isEmpty() ? "Без названия" : note.title)
                    + " · " + formatBytes(file.sizeBytes) + " · " + dateTime(file.uploadedAt), 11, MUTED);
            LinearLayout actions = row();
            Button download = button("Скачать", () -> exportAttachment(file));
            Button remove = button("Удалить", () -> deleteAccountFile(file));
            setEqualRowButton(download); setEqualRowButton(remove);
            actions.addView(download); actions.addView(remove);
            card.addView(actions);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
            lp.bottomMargin = dp(8);
            page.addView(card, lp);
        }
    }

    private void deleteAccountFile(LocalStore.Attachment file) {
        new AlertDialog.Builder(this).setTitle("Удалить файл?").setMessage("Файл будет удалён с сайта при следующей синхронизации.")
                .setNegativeButton("Отмена", null).setPositiveButton("Удалить", (d, w) -> {
                    store.markAttachmentDeleted(file);
                    renderAccountFiles();
                    requestSync();
                }).show();
    }

    private void renderSettings() {
        screen = "settings";
        beginPage("Настройки приложения", true);
        addText(page, "Адрес сервера: " + api.baseUrl(), 12, MUTED);
        page.addView(button("Изменить сервер", this::editServerAddress));
        page.addView(button("Проверить обновления приложения", this::checkForAppUpdate));
        addSpace(page, 8);
        addText(page, "Интервал фоновой синхронизации. Android выполняет периодические фоновые задачи с минимальным интервалом 15 минут.", 14, MUTED);
        Spinner interval = spinner(new String[]{"15 минут", "30 минут", "1 час", "2 часа", "6 часов", "12 часов", "24 часа"});
        int saved = preferences.getInt("sync_interval", 60);
        int selectedIndex = saved <= 15 ? 0 : saved <= 30 ? 1 : saved <= 60 ? 2 : saved <= 120 ? 3 : saved <= 360 ? 4 : saved <= 720 ? 5 : 6;
        interval.setSelection(selectedIndex);
        page.addView(interval);
        page.addView(button("Сохранить интервал", () -> {
            int[] minutes = {15, 30, 60, 120, 360, 720, 1440};
            int actual = SyncScheduler.schedule(this, minutes[interval.getSelectedItemPosition()]);
            preferences.edit().putInt("sync_interval", actual).apply();
            showMessage("Синхронизация будет выполняться примерно каждые " + interval.getSelectedItem() + ".");
        }));
        addSpace(page, 12);
        page.addView(button("Синхронизировать сейчас", this::requestSync));
        addText(page, "Заметки хранятся в локальной базе SQLite. Сессия приложения сохраняется в Android Keystore. При одновременном изменении офлайн и на сайте сохраняются обе версии.", 13, MUTED);
        page.addView(button("Выйти из аккаунта", this::logout));
    }

    private void renderAdmin() {
        if (!isSuperadmin()) { renderNotes(); return; }
        screen = "admin";
        beginPage("Администрирование", true);
        EditText limitInput = input("Недельный лимит заметок · 0 = без лимита");
        page.addView(limitInput);
        TextView adminStatus = addText(page, "Загружаю настройки…", 12, MUTED);
        Spinner userSort = spinner(new String[]{"Регистрация: новые", "Регистрация: старые", "По логину", "По стране", "Сначала заблокированные"});
        page.addView(userSort);
        LinearLayout usersList = column();
        page.addView(usersList);
        io.execute(() -> {
            try {
                JSONObject settings = api.get("/api/admin/settings");
                JSONObject response = api.get("/api/admin/users");
                JSONArray users = response.optJSONArray("users");
                main.post(() -> {
                    limitInput.setText(String.valueOf(settings.optInt("weeklyNoteLimit", 100)));
                    adminStatus.setText("Изменения применяются ко всем пользователям, кроме суперадмина.");
                    page.addView(button("Сохранить лимит", () -> {
                        try {
                            int limit = Integer.parseInt(limitInput.getText().toString().trim());
                            io.execute(() -> {
                                try { api.put("/api/admin/settings/weekly-note-limit", new JSONObject().put("weeklyNoteLimit", limit)); main.post(() -> showMessage("Лимит сохранён.")); }
                                catch (Exception e) { main.post(() -> showError(e)); }
                            });
                        } catch (Exception e) { showMessage("Введите целое число от 0 до 100000."); }
                    }), 2);
                    drawAdminUsers(usersList, users, userSort.getSelectedItemPosition());
                    userSort.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
                        @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) { drawAdminUsers(usersList, users, position); }
                        @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
                    });
                });
            } catch (Exception e) { main.post(() -> adminStatus.setText(e.getMessage())); }
        });
    }

    private void drawAdminUsers(LinearLayout target, JSONArray source, int sort) {
        target.removeAllViews();
        if (source == null) { addText(target, "Пользователей нет.", 13, MUTED); return; }
        List<JSONObject> users = new ArrayList<>();
        for (int i = 0; i < source.length(); i++) users.add(source.optJSONObject(i));
        Comparator<JSONObject> byName = Comparator.comparing(u -> u.optString("username").toLowerCase(Locale.ROOT));
        if (sort == 1) users.sort(Comparator.comparingLong(u -> u.optLong("createdAt")));
        else if (sort == 2) users.sort(byName);
        else if (sort == 3) users.sort(Comparator.comparing(u -> u.optString("registrationCountry", "").toLowerCase(Locale.ROOT)));
        else if (sort == 4) users.sort((a, b) -> Boolean.compare(b.optLong("bannedAt") > 0, a.optLong("bannedAt") > 0));
        else users.sort((a, b) -> Long.compare(b.optLong("createdAt"), a.optLong("createdAt")));
        for (JSONObject user : users) {
            if (user == null) continue;
            long id = user.optLong("id");
            boolean banned = !user.isNull("bannedAt") && user.optLong("bannedAt") > 0;
            LinearLayout card = column(); card.setPadding(dp(11), dp(10), dp(11), dp(10)); card.setBackgroundColor(SURFACE);
            addText(card, user.optString("username") + ("superadmin".equals(user.optString("role")) ? " · Суперадмин" : ""), 15, TEXT);
            addText(card, user.optString("email") + " · " + dateTime(user.optLong("createdAt")), 11, MUTED);
            addText(card, "Страна: " + user.optString("registrationCountry", "Не определена") + " · Регистрация IP: " + user.optString("registrationIP", "—")
                    + " · Последний IP: " + user.optString("lastLoginIP", "—"), 10, MUTED);
            LinearLayout actions = row();
            if (!"superadmin".equals(user.optString("role")) && id != account.optLong("id")) {
                Button ban = button(banned ? "Снять бан" : "Забанить", () -> changeBan(id, banned));
                Button files = button(user.optBoolean("canUploadFiles") ? "Запретить файлы" : "Разрешить файлы", () -> changeFileAccess(id, user.optBoolean("canUploadFiles")));
                setEqualRowButton(ban); setEqualRowButton(files);
                actions.addView(ban); actions.addView(files);
            }
            card.addView(actions);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2); lp.bottomMargin = dp(8); target.addView(card, lp);
        }
    }

    private void changeBan(long id, boolean banned) {
        io.execute(() -> {
            try {
                if (banned) api.delete("/api/admin/users/" + id + "/ban"); else api.post("/api/admin/users/" + id + "/ban", new JSONObject());
                main.post(() -> { showMessage(banned ? "Бан снят." : "Пользователь заблокирован."); renderAdmin(); });
            } catch (Exception e) { main.post(() -> showError(e)); }
        });
    }

    private void changeFileAccess(long id, boolean allowed) {
        io.execute(() -> {
            try {
                if (allowed) api.delete("/api/admin/users/" + id + "/file-access"); else api.post("/api/admin/users/" + id + "/file-access", new JSONObject());
                main.post(() -> { showMessage(allowed ? "Право прикреплять файлы отозвано." : "Право прикреплять файлы выдано."); renderAdmin(); });
            } catch (Exception e) { main.post(() -> showError(e)); }
        });
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == ALLOW_UPDATE_INSTALL) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().canRequestPackageInstalls()) launchUpdateInstaller();
            else showMessage("Разрешение не выдано. Установка обновления отменена.");
            return;
        }
        if (resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (requestCode == PICK_ATTACHMENT) copyPickedAttachment(uri);
        else if (requestCode == EXPORT_ATTACHMENT) exportToUri(uri);
    }

    private void copyPickedAttachment(Uri uri) {
        io.execute(() -> {
            File target = null;
            try {
                String name = displayName(uri);
                long current = store.localAttachmentBytes();
                if (current >= MAX_ACCOUNT_BYTES) throw new IllegalStateException("Лимит хранилища 50 МБ исчерпан.");
                File directory = store.attachmentDirectory();
                if (!directory.exists() && !directory.mkdirs()) throw new IllegalStateException("Не удалось создать папку вложений.");
                target = new File(directory, java.util.UUID.randomUUID().toString() + ".bin");
                long total = 0;
                try (InputStream in = getContentResolver().openInputStream(uri); FileOutputStream out = new FileOutputStream(target)) {
                    if (in == null) throw new IllegalStateException("Не удалось прочитать выбранный файл.");
                    byte[] buffer = new byte[32 * 1024]; int read;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > MAX_FILE_BYTES) throw new IllegalStateException("Размер одного файла не должен превышать 10 МБ.");
                        if (current + total > MAX_ACCOUNT_BYTES) throw new IllegalStateException("Не хватает места в лимите 50 МБ.");
                        out.write(buffer, 0, read);
                    }
                }
                if (selected == null) throw new IllegalStateException("Сначала откройте заметку.");
                store.addAttachment(selected.localId, name, target.getAbsolutePath(), total);
                main.post(() -> {
                    if ("editor".equals(screen)) renderEditor();
                    showMessage("Файл сохранён на устройстве.");
                    requestSync();
                });
            } catch (Exception e) {
                if (target != null) target.delete();
                main.post(() -> showError(e));
            }
        });
    }

    private void exportToUri(Uri uri) {
        String source = pendingExportPath;
        pendingExportPath = "";
        io.execute(() -> {
            try (InputStream in = new java.io.FileInputStream(source); OutputStream out = getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("Не удалось создать файл.");
                byte[] buffer = new byte[32 * 1024]; int read;
                while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
                main.post(() -> showMessage("Файл сохранён."));
            } catch (Exception e) { main.post(() -> showError(e)); }
        });
    }

    private String displayName(Uri uri) {
        String result = "attachment";
        try (Cursor cursor = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) result = cursor.getString(0);
        } catch (Exception ignored) { }
        return result == null || result.trim().isEmpty() ? "attachment" : result.replaceAll("[\\r\\n\\p{Cntrl}]", "_");
    }

    private void checkForAppUpdate() {
        checkForAppUpdate(true);
    }

    private void checkForAppUpdateAutomatically() {
        long now = System.currentTimeMillis();
        long lastCheck = preferences.getLong("last_automatic_update_check", 0L);
        if (now - lastCheck < AUTOMATIC_UPDATE_CHECK_INTERVAL) return;
        preferences.edit().putLong("last_automatic_update_check", now).apply();
        checkForAppUpdate(false);
    }

    private void checkForAppUpdate(boolean showStatus) {
        if (showStatus) showMessage("Проверяю наличие обновлений…");
        io.execute(() -> {
            try {
                JSONObject release = fetchUpdateManifest();
                int installed = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
                int latest = release.optInt("versionCode", 0);
                String apkName = release.optString("apkFile", "");
                String hash = release.optString("sha256", "").toLowerCase(Locale.ROOT);
                if (latest <= 0 || !apkName.matches("personal-notes-android-v[0-9]+\\.[0-9]+\\.[0-9]+\\.apk") || !hash.matches("[a-f0-9]{64}"))
                    throw new IllegalStateException("Сервер обновлений вернул неверные данные.");
                if (latest <= installed) {
                    if (showStatus) main.post(() -> showMessage("Установлена последняя версия приложения."));
                    return;
                }
                main.post(() -> { if (!isFinishing()) promptAppUpdate(release); });
            } catch (Exception e) { if (showStatus) main.post(() -> showError(e)); }
        });
    }

    private JSONObject fetchUpdateManifest() throws Exception {
        URL url = new URL(ApiClient.DEFAULT_BASE + "/android-update.json?check=" + System.currentTimeMillis());
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(20000);
        connection.setUseCaches(false);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Cache-Control", "no-cache");
        int status = connection.getResponseCode();
        if (status < 200 || status >= 300) {
            connection.disconnect();
            throw new IllegalStateException("Не удалось проверить обновления: HTTP " + status + ".");
        }
        try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (out.size() + read > 64 * 1024) throw new IllegalStateException("Файл обновлений слишком большой.");
                out.write(buffer, 0, read);
            }
            return new JSONObject(out.toString("UTF-8"));
        } finally { connection.disconnect(); }
    }

    private void promptAppUpdate(JSONObject release) {
        if (updateDialogShowing || isFinishing()) return;
        updateDialogShowing = true;
        String version = release.optString("versionName", "новая версия");
        String notes = release.optString("releaseNotes", "Исправления и улучшения.");
        new AlertDialog.Builder(this)
                .setTitle("Доступно обновление " + version)
                .setMessage(notes + "\n\nОбновление сохранит приложение, заметки и настройки.")
                .setNegativeButton("Позже", null)
                .setPositiveButton("Скачать и обновить", (dialog, which) -> downloadAppUpdate(release))
                .setOnDismissListener(dialog -> updateDialogShowing = false)
                .show();
    }

    private int installedVersionCode() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode; }
        catch (Exception ignored) { return Integer.MAX_VALUE; }
    }

    private void downloadAppUpdate(JSONObject release) {
        showMessage("Скачиваю обновление…");
        io.execute(() -> {
            File temporary = null;
            try {
                String apkName = release.getString("apkFile");
                File directory = new File(getCacheDir(), "updates");
                if (!directory.exists() && !directory.mkdirs()) throw new IllegalStateException("Не удалось создать папку обновлений.");
                temporary = new File(directory, "pending-update.apk.tmp");
                File destination = new File(directory, "pending-update.apk");
                URL url = new URL(ApiClient.DEFAULT_BASE + "/" + apkName);
                HttpURLConnection connection = (HttpURLConnection) url.openConnection();
                connection.setRequestMethod("GET");
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(60000);
                connection.setUseCaches(false);
                connection.setRequestProperty("Accept", "application/vnd.android.package-archive");
                connection.setRequestProperty("Cache-Control", "no-cache");
                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) {
                    connection.disconnect();
                    throw new IllegalStateException("Не удалось скачать APK: HTTP " + status + ".");
                }
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long total = 0;
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(temporary)) {
                    byte[] buffer = new byte[32 * 1024];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > MAX_UPDATE_BYTES) throw new IllegalStateException("Размер обновления превышает 80 МБ.");
                        digest.update(buffer, 0, read);
                        out.write(buffer, 0, read);
                    }
                } finally { connection.disconnect(); }
                String actualHash = toHex(digest.digest());
                String expectedHash = release.getString("sha256").toLowerCase(Locale.ROOT);
                if (!MessageDigest.isEqual(actualHash.getBytes(java.nio.charset.StandardCharsets.US_ASCII), expectedHash.getBytes(java.nio.charset.StandardCharsets.US_ASCII)))
                    throw new IllegalStateException("Контрольная сумма APK не совпала. Обновление отменено.");
                if (destination.exists() && !destination.delete()) throw new IllegalStateException("Не удалось заменить временный APK.");
                if (!temporary.renameTo(destination)) throw new IllegalStateException("Не удалось подготовить APK к установке.");
                File ready = destination;
                main.post(() -> {
                    pendingUpdateFile = ready;
                    prepareUpdateInstall();
                });
            } catch (Exception e) {
                if (temporary != null) temporary.delete();
                main.post(() -> showError(e));
            }
        });
    }

    private String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) result.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return result.toString();
    }

    private void prepareUpdateInstall() {
        if (pendingUpdateFile == null || !pendingUpdateFile.isFile()) { showMessage("APK обновления не найден."); return; }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(this)
                    .setTitle("Разрешите установку обновления")
                    .setMessage("Android попросит разрешить приложению «Личные заметки» запуск системной установки. После разрешения вернитесь сюда.")
                    .setNegativeButton("Отмена", null)
                    .setPositiveButton("Открыть настройки", (dialog, which) -> {
                        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()));
                        startActivityForResult(intent, ALLOW_UPDATE_INSTALL);
                    }).show();
            return;
        }
        launchUpdateInstaller();
    }

    private void launchUpdateInstaller() {
        if (pendingUpdateFile == null || !pendingUpdateFile.isFile()) { showMessage("Сначала скачайте обновление."); return; }
        Uri uri = new Uri.Builder().scheme("content").authority(getPackageName() + ".updatefiles").appendPath("pending-update.apk").build();
        Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE);
        install.setDataAndType(uri, "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try { startActivity(install); }
        catch (Exception e) { showError(e); }
    }

    private void editServerAddress() {
        EditText address = input("https://example.com/notes");
        address.setSingleLine(true);
        address.setText(api.baseUrl());
        new AlertDialog.Builder(this)
                .setTitle("Адрес сервера")
                .setMessage("Введите HTTPS-адрес сайта, например https://des.is-pro.dev/notes. После смены адреса войдите в аккаунт этого сервера.")
                .setView(address)
                .setNegativeButton("Отмена", null)
                .setPositiveButton("Сохранить", (dialog, which) -> saveServerAddress(address.getText().toString()))
                .show();
    }

    private void saveServerAddress(String value) {
        final String normalized;
        try { normalized = ApiClient.normalizeBaseUrl(value); }
        catch (IllegalArgumentException e) { showMessage(e.getMessage()); return; }
        if (normalized.equals(api.baseUrl())) { showMessage("Этот сервер уже выбран."); return; }
        io.execute(() -> {
            api.setBaseUrl(normalized);
            api.clearSession();
            SyncScheduler.cancel(getApplicationContext());
            if (store != null) store.close();
            store = new LocalStore(getApplicationContext());
            account = null;
            selected = null;
            offlineMode = false;
            main.post(() -> renderAuth(false, "Адрес сервера сохранён. Войдите в аккаунт."));
        });
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private LinearLayout row() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        return layout;
    }

    private TextView text(String value, int size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    private TextView addText(LinearLayout parent, String value, int size, int color) {
        TextView view = text(value, size, color);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(6);
        parent.addView(view, params);
        return view;
    }

    private Button button(String label, Runnable action) {
        Button view = new Button(this);
        view.setText(label);
        view.setAllCaps(false);
        view.setTextColor(TEXT);
        view.setMinHeight(dp(44));
        view.setPadding(dp(13), dp(7), dp(13), dp(7));
        int color = label.startsWith("+ Новая заметка") ? 0xff7b2026 : 0xff292929;
        GradientDrawable background = new GradientDrawable();
        background.setColor(color);
        background.setCornerRadius(dp(8));
        background.setStroke(dp(1), label.startsWith("+ Новая заметка") ? 0xffa63b42 : LINE);
        view.setBackground(background);
        if (action != null) view.setOnClickListener(v -> action.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-2, -2);
        params.rightMargin = dp(6);
        params.bottomMargin = dp(5);
        view.setLayoutParams(params);
        return view;
    }

    private void setEqualRowButton(Button view) {
        view.setTextSize(12);
        view.setSingleLine(true);
        view.setEllipsize(android.text.TextUtils.TruncateAt.END);
        view.setPadding(dp(5), dp(6), dp(5), dp(6));
        view.setLayoutParams(new LinearLayout.LayoutParams(0, -2, 1));
    }

    private Button dangerButton(String label, Runnable action) {
        Button view = button(label, action);
        view.setTextColor(0xffffdddd);
        GradientDrawable background = new GradientDrawable();
        background.setColor(0xff4a2023);
        background.setCornerRadius(dp(8));
        background.setStroke(dp(1), 0xffb83a42);
        view.setBackground(background);
        return view;
    }

    private Button compactButton(String label, Runnable action) {
        Button view = button(label, action);
        view.setTextSize(11);
        view.setMinHeight(dp(36));
        view.setMinimumHeight(dp(36));
        view.setPadding(dp(10), dp(3), dp(10), dp(3));
        return view;
    }

    private Button navButton(String label, Runnable action) { return button(label, action); }

    private EditText input(String hint) {
        EditText view = new EditText(this);
        view.setHint(hint);
        view.setTextColor(TEXT);
        view.setHintTextColor(MUTED);
        view.setTextSize(15);
        view.setPadding(dp(12), dp(9), dp(12), dp(9));
        view.setSingleLine(hint.startsWith("Поиск") || hint.startsWith("Email") || hint.startsWith("Логин") || hint.startsWith("Ответ"));
        GradientDrawable background = new GradientDrawable();
        background.setColor(SURFACE);
        background.setCornerRadius(dp(8));
        background.setStroke(dp(1), LINE);
        view.setBackground(background);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(8);
        view.setLayoutParams(params);
        return view;
    }

    private Spinner spinner(String[] values) {
        Spinner view = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, values);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        view.setAdapter(adapter);
        view.setBackgroundColor(SURFACE);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, dp(48));
        params.bottomMargin = dp(7);
        view.setLayoutParams(params);
        return view;
    }

    private void addSpace(LinearLayout parent, int heightDp) {
        View space = new View(this);
        parent.addView(space, new LinearLayout.LayoutParams(1, dp(heightDp)));
    }

    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    private String formatBytes(long bytes) {
        if (bytes < 1024) return bytes + " Б";
        if (bytes < 1024L * 1024) return String.format(Locale.ROOT, "%.1f КБ", bytes / 1024.0);
        return String.format(Locale.ROOT, "%.1f МБ", bytes / (1024.0 * 1024.0));
    }

    private String dateTime(long millis) {
        if (millis <= 0) return "—";
        return new SimpleDateFormat("dd.MM.yyyy HH:mm", Locale.getDefault()).format(new Date(millis));
    }

    private String dateOnly(long millis) {
        if (millis <= 0) return "Без даты";
        return new SimpleDateFormat("dd MMMM yyyy", Locale.getDefault()).format(new Date(millis));
    }

    private long dateBound(String value, boolean endOfDay) {
        if (value == null || value.trim().isEmpty()) return endOfDay ? Long.MAX_VALUE : 0;
        try {
            java.util.Date date = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).parse(value.trim());
            if (date == null) return endOfDay ? Long.MAX_VALUE : 0;
            Calendar calendar = Calendar.getInstance();
            calendar.setTime(date);
            if (endOfDay) calendar.set(Calendar.HOUR_OF_DAY, 23);
            else calendar.set(Calendar.HOUR_OF_DAY, 0);
            calendar.set(Calendar.MINUTE, endOfDay ? 59 : 0);
            calendar.set(Calendar.SECOND, endOfDay ? 59 : 0);
            calendar.set(Calendar.MILLISECOND, endOfDay ? 999 : 0);
            return calendar.getTimeInMillis();
        } catch (Exception ignored) { return endOfDay ? Long.MAX_VALUE : 0; }
    }

    private String preview(String value) {
        if (value == null) return "";
        String clean = value.trim().replaceAll("\\s+", " ");
        return clean.length() > 120 ? clean.substring(0, 117) + "…" : clean;
    }

    private String syncMark(LocalStore.Note note) {
        if ("LOCAL_NEW".equals(note.syncState)) return " · локально";
        if ("DIRTY".equals(note.syncState)) return " · ждёт синхронизации";
        if ("DELETE".equals(note.syncState)) return " · удаляется";
        return "";
    }

    private void showMessage(String message) {
        Toast.makeText(this, message == null || message.isEmpty() ? "Готово." : message, Toast.LENGTH_LONG).show();
    }

    private void showError(Exception error) {
        showMessage(error == null ? "Неизвестная ошибка." : error.getMessage());
    }

    @Override protected void onDestroy() {
        super.onDestroy();
        io.shutdown();
    }
}



