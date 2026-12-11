'use strict';

const state = { csrfToken: '', user: null, notes: [], users: [], weeklyNoteLimit: 100, attachments: [], attachmentsLoading: false, accountFiles: [], accountFilesLoading: false, accountStorageUsedBytes: 0, accountStorageLimitBytes: 50 * 1024 * 1024, activeId: null, notesGeneration: 0, newNoteClientId: '', captchaChallengeId: '', passwordResetToken: '', sessionReady: false };
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const notesMobileMedia = window.matchMedia('(max-width: 680px)');
const byId = (id) => document.getElementById(id);
const authView = byId('auth-view');
const appLoading = byId('app-loading');
const notesView = byId('notes-view');
const adminView = byId('admin-view');
const accountView = byId('account-view');
const loginForm = byId('login-panel');
const registerForm = byId('register-panel');
const passwordResetRequestForm = byId('password-reset-request-form');
const passwordResetCompleteForm = byId('password-reset-complete-form');
const appBasePath = document.querySelector('meta[name="app-base-path"]')?.content || '';
const appUrl = (url) => `${appBasePath}${url.startsWith('/') ? url : `/${url}`}`;

function showMobileNotesList() {
  if (notesMobileMedia.matches) {
    notesView.classList.add('mobile-list-only');
    notesView.classList.remove('mobile-note-open');
  } else {
    notesView.classList.remove('mobile-list-only', 'mobile-note-open');
  }
}

function showMobileNoteContent() {
  if (notesMobileMedia.matches) {
    notesView.classList.add('mobile-note-open');
    notesView.classList.remove('mobile-list-only');
  } else {
    notesView.classList.remove('mobile-list-only', 'mobile-note-open');
  }
}

notesMobileMedia.addEventListener('change', (event) => {
  if (notesView.hidden) return;
  if (!event.matches) notesView.classList.remove('mobile-list-only', 'mobile-note-open');
  else if (byId('note-editor').hidden) showMobileNotesList();
  else showMobileNoteContent();
});

function restoreMobileNotesLayout() {
  if (!notesMobileMedia.matches) {
    notesView.classList.remove('mobile-list-only', 'mobile-note-open');
    return;
  }
  if (byId('note-editor').hidden) showMobileNotesList();
  else showMobileNoteContent();
}

for (const id of ['login-tab', 'register-tab']) byId(id).disabled = true;
for (const form of [loginForm, registerForm]) form.querySelector('button[type="submit"]').disabled = true;

function setSessionReady(ready) {
  state.sessionReady = ready;
  byId('login-tab').disabled = !ready;
  byId('register-tab').disabled = !ready;
  loginForm.querySelector('button[type="submit"]').disabled = !ready;
  registerForm.querySelector('button[type="submit"]').disabled = !ready;
}

async function api(url, options = {}) {
  const method = options.method || 'GET';
  const send = () => {
    const headers = new Headers(options.headers || {});
    if (options.body !== undefined && !(options.body instanceof Blob)) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) headers.set('X-CSRF-Token', state.csrfToken);
    return fetch(appUrl(url), { ...options, method, headers, credentials: 'same-origin', cache: 'no-store' });
  };
  const parse = async (response) => {
    try { return await response.json(); } catch { return {}; }
  };

  let response = await send();
  let data = await parse(response);
  if (!response.ok && ['SESSION_EXPIRED', 'CSRF_MISMATCH'].includes(data.code) && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
    let sessionResponse;
    let current;
    try {
      sessionResponse = await fetch(appUrl('/api/session'), { credentials: 'same-origin', cache: 'no-store' });
      current = await parse(sessionResponse);
    } catch (error) {
      throw new Error('Не удалось обновить сессию. Проверьте подключение и повторите действие.');
    }
    if (!sessionResponse.ok || !current.csrfToken) throw new Error('Не удалось обновить сессию. Повторите действие.');

    const previousUserId = Number(state.user?.id) || null;
    state.csrfToken = current.csrfToken;
    if (previousUserId && (!current.authenticated || Number(current.user?.id) !== previousUserId)) {
      if (current.authenticated && current.user) await enterWorkspace(current.user, current.csrfToken);
      else {
        await enterAuth(current.csrfToken);
        setMessage('login-message', 'Сессия закончилась. Войдите снова.');
      }
      throw Object.assign(new Error('Сессия обновлена. Повторите действие.'), { status: 409 });
    }
    if (!previousUserId && current.authenticated && current.user) {
      await enterWorkspace(current.user, current.csrfToken);
      throw Object.assign(new Error('Выполнен вход в другой вкладке. Рабочее пространство обновлено.'), { status: 409 });
    }
    response = await send();
    data = await parse(response);
  }
  if (!response.ok) throw Object.assign(new Error(data.error || 'Не удалось выполнить запрос.'), { status: response.status });
  return data;
}

function setMessage(id, text = '', error = true) {
  const element = byId(id);
  element.textContent = text;
  element.classList.toggle('is-success', Boolean(text) && !error);
}

function setBusy(form, busy, label) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = busy;
  if (busy) {
    button.dataset.originalText = button.querySelector('span')?.textContent || '';
    if (button.querySelector('span')) button.querySelector('span').textContent = label;
  } else if (button.dataset.originalText && button.querySelector('span')) {
    button.querySelector('span').textContent = button.dataset.originalText;
  }
}

function selectAuthMode(mode) {
  const isRegister = mode === 'register';
  byId('auth-tabs').hidden = false;
  byId('login-tab').classList.toggle('is-active', !isRegister);
  byId('register-tab').classList.toggle('is-active', isRegister);
  byId('login-tab').setAttribute('aria-selected', String(!isRegister));
  byId('register-tab').setAttribute('aria-selected', String(isRegister));
  loginForm.hidden = isRegister;
  registerForm.hidden = !isRegister;
  passwordResetRequestForm.hidden = true;
  passwordResetCompleteForm.hidden = true;
  byId('forgot-password-button').hidden = isRegister;
  byId('auth-label').textContent = isRegister ? 'НОВОЕ ПРОСТРАНСТВО' : 'ВАШЕ ПРОСТРАНСТВО';
  byId('auth-heading').textContent = isRegister ? 'Начнём с малого.' : 'С возвращением.';
  setMessage('login-message');
  setMessage('register-message');
  if (isRegister) loadCaptcha();
}

function showPasswordResetRequest() {
  byId('auth-tabs').hidden = true;
  loginForm.hidden = true;
  registerForm.hidden = true;
  passwordResetCompleteForm.hidden = true;
  passwordResetRequestForm.hidden = false;
  byId('forgot-password-button').hidden = true;
  byId('auth-label').textContent = 'ВОССТАНОВЛЕНИЕ ДОСТУПА';
  byId('auth-heading').textContent = 'Вернём доступ.';
  const loginValue = byId('login-identifier').value.trim();
  byId('password-reset-email').value = loginValue.includes('@') ? loginValue : '';
  setMessage('password-reset-request-message');
  byId('password-reset-email').focus();
}

function showPasswordResetComplete(token) {
  state.passwordResetToken = token;
  byId('auth-tabs').hidden = true;
  loginForm.hidden = true;
  registerForm.hidden = true;
  passwordResetRequestForm.hidden = true;
  passwordResetCompleteForm.hidden = false;
  byId('forgot-password-button').hidden = true;
  byId('auth-label').textContent = 'ВОССТАНОВЛЕНИЕ ДОСТУПА';
  byId('auth-heading').textContent = 'Новый пароль.';
  setMessage('password-reset-complete-message');
  byId('password-reset-password').value = '';
  byId('password-reset-confirmation').value = '';
}

function consumePasswordResetToken() {
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const token = hashParams.get('reset') || '';
  if (hashParams.has('reset')) history.replaceState(null, '', `${location.pathname}${location.search}`);
  return token;
}

function setCaptchaStatus(message, error = false) {
  const status = byId('captcha-status');
  status.textContent = message;
  status.classList.toggle('is-error', error);
}

async function loadCaptcha() {
  const refresh = byId('captcha-refresh');
  refresh.disabled = true;
  setCaptchaStatus('Получаем новую задачу…');
  try {
    const data = await api('/api/captcha');
    state.captchaChallengeId = data.challengeId;
    state.csrfToken = data.csrfToken || state.csrfToken;
    byId('captcha-question').textContent = data.question;
    byId('captcha-answer').value = '';
    setCaptchaStatus('Задача действует 5 минут и принимается один раз.');
  } catch (error) {
    state.captchaChallengeId = '';
    byId('captcha-question').textContent = 'Не удалось получить задачу';
    setCaptchaStatus(error.message, true);
  } finally {
    refresh.disabled = false;
  }
}

function noteDate(timestamp, includeTime = false) {
  if (!timestamp) return '';
  const options = includeTime ? { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' };
  return new Intl.DateTimeFormat('ru-RU', options).format(new Date(Number(timestamp)));
}

function statsUrl(endpoint) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Khartoum';
  return `${endpoint}?timeZone=${encodeURIComponent(timeZone)}`;
}

function formatCount(value) {
  return new Intl.NumberFormat('ru-RU').format(Number(value) || 0);
}

async function loadPublicStats() {
  try {
    const stats = await api(statsUrl('/api/stats'));
    byId('public-users-count').textContent = formatCount(stats.userCount);
    byId('public-notes-today').textContent = formatCount(stats.notesCreatedToday);
    byId('public-notes-total').textContent = formatCount(stats.notesTotal);
  } catch {
    byId('public-users-count').textContent = '—';
    byId('public-notes-today').textContent = '—';
    byId('public-notes-total').textContent = '—';
  }
}

async function loadPersonalStats() {
  if (!state.user) return;
  try {
    const stats = await api(statsUrl('/api/stats/personal'));
    byId('personal-notes-total').textContent = formatCount(stats.notesTotal);
    byId('personal-notes-today').textContent = formatCount(stats.notesCreatedToday);
    byId('personal-notes-edited').textContent = formatCount(stats.notesEditedToday);
  } catch {
    byId('personal-notes-total').textContent = '—';
    byId('personal-notes-today').textContent = '—';
    byId('personal-notes-edited').textContent = '—';
  }
}

function localDateValue(timestamp) {
  const date = new Date(Number(timestamp));
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function noteDateGroupLabel(dateValue) {
  const now = new Date();
  if (dateValue === localDateValue(now.getTime())) return 'Сегодня';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dateValue === localDateValue(yesterday.getTime())) return 'Вчера';
  const [year, month, day] = dateValue.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  const options = { day: 'numeric', month: 'long' };
  if (year !== now.getFullYear()) options.year = 'numeric';
  return new Intl.DateTimeFormat('ru-RU', options).format(date);
}

function countLabel(count) {
  const last = count % 10;
  const lastTwo = count % 100;
  if (last === 1 && lastTwo !== 11) return `${count} заметка`;
  if ([2, 3, 4].includes(last) && ![12, 13, 14].includes(lastTwo)) return `${count} заметки`;
  return `${count} заметок`;
}

function userCountLabel(count) {
  const last = count % 10;
  const lastTwo = count % 100;
  const noun = last === 1 && lastTwo !== 11 ? 'пользователь' : ([2, 3, 4].includes(last) && ![12, 13, 14].includes(lastTwo) ? 'пользователя' : 'пользователей');
  return `${count} ${noun}`;
}

function registrationCountryName(user) {
  const code = user.registrationCountryCode;
  if (typeof code === 'string' && /^[A-Z]{2}$/.test(code)) {
    try {
      return new Intl.DisplayNames(['ru'], { type: 'region' }).of(code) || user.registrationCountry || 'Не определена';
    } catch {}
  }
  return user.registrationCountry || 'Не определена';
}

function renderAdminUsers() {
  const list = byId('admin-user-list');
  list.replaceChildren();
  byId('admin-user-count').textContent = userCountLabel(state.users.length).toLocaleUpperCase('ru');
  if (state.users.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'admin-empty';
    empty.textContent = 'Пользователей пока нет.';
    list.append(empty);
    return;
  }

  const sortMode = byId('admin-user-sort').value;
  const sortedUsers = [...state.users].sort((a, b) => {
    const usernameOrder = a.username.localeCompare(b.username, 'ru', { sensitivity: 'base' });
    const countryA = registrationCountryName(a);
    const countryB = registrationCountryName(b);
    const countryOrder = countryA === 'Не определена' ? (countryB === 'Не определена' ? 0 : 1) : (countryB === 'Не определена' ? -1 : countryA.localeCompare(countryB, 'ru', { sensitivity: 'base' }));
    if (sortMode === 'joined-asc') return Number(a.createdAt) - Number(b.createdAt);
    if (sortMode === 'username-asc') return usernameOrder;
    if (sortMode === 'username-desc') return -usernameOrder;
    if (sortMode === 'country-asc') return countryOrder || usernameOrder;
    if (sortMode === 'active-first') return Number(Boolean(a.bannedAt)) - Number(Boolean(b.bannedAt)) || Number(b.createdAt) - Number(a.createdAt);
    if (sortMode === 'banned-first') return Number(Boolean(b.bannedAt)) - Number(Boolean(a.bannedAt)) || Number(b.createdAt) - Number(a.createdAt);
    return Number(b.createdAt) - Number(a.createdAt);
  });

  for (const user of sortedUsers) {
    const row = document.createElement('article');
    row.className = `admin-user-row${user.bannedAt ? ' is-banned' : ''}`;
    const identity = document.createElement('div');
    identity.className = 'admin-user-identity';
    const username = document.createElement('strong');
    username.className = 'admin-username';
    username.textContent = user.username;
    const email = document.createElement('span');
    email.className = 'admin-email';
    email.textContent = user.email;
    identity.append(username, email);

    const role = document.createElement('span');
    role.className = `admin-role${user.role === 'superadmin' ? ' is-admin' : ''}`;
    role.textContent = user.role === 'superadmin' ? 'Суперадмин' : 'Пользователь';
    const location = document.createElement('div');
    location.className = 'admin-location';
    const country = document.createElement('span');
    country.className = 'admin-country';
    country.textContent = `Страна · ${registrationCountryName(user)}`;
    const registrationIp = document.createElement('span');
    registrationIp.className = 'admin-ip';
    registrationIp.textContent = `IP регистрации · ${user.registrationIP || 'не записан'}`;
    const lastLoginIp = document.createElement('span');
    lastLoginIp.className = 'admin-ip';
    lastLoginIp.textContent = `Последний вход · ${user.lastLoginIP || 'не записан'}`;
    location.append(country, registrationIp, lastLoginIp);
    const status = document.createElement('span');
    status.className = `admin-status${user.bannedAt ? ' is-banned' : ''}`;
    status.textContent = user.bannedAt ? `Заблокирован · ${noteDate(user.bannedAt, true)}` : 'Активен';
    const created = document.createElement('span');
    created.className = 'admin-created';
    created.textContent = `Регистрация · ${noteDate(user.createdAt, true)}`;

    const actions = document.createElement('div');
    actions.className = 'admin-user-actions';
    if (user.role === 'superadmin') {
      const permission = document.createElement('span');
      permission.className = 'admin-upload-badge';
      permission.textContent = 'Вложения доступны';
      actions.append(permission);
    } else {
      const permission = document.createElement('button');
      permission.type = 'button';
      permission.className = `admin-action-button admin-upload-button${user.canUploadFiles ? ' is-upload-enabled' : ''}`;
      permission.textContent = user.canUploadFiles ? 'Запретить файлы' : 'Разрешить файлы';
      permission.setAttribute('aria-label', `${user.canUploadFiles ? 'Запретить' : 'Разрешить'} прикрепление файлов для ${user.username}`);
      permission.addEventListener('click', () => changeUserFilePermission(user, permission));
      actions.append(permission);
    }

    const action = document.createElement('button');
    action.type = 'button';
    action.className = `admin-action-button${user.bannedAt ? ' is-unban' : ''}`;
    const isSelf = Number(user.id) === Number(state.user?.id);
    action.textContent = isSelf ? 'Это вы' : (user.bannedAt ? 'Снять бан' : 'Забанить');
    action.disabled = isSelf;
    action.setAttribute('aria-label', isSelf ? 'Нельзя заблокировать собственный аккаунт' : `${user.bannedAt ? 'Снять бан с' : 'Забанить'} пользователя ${user.username}`);
    if (!isSelf) action.addEventListener('click', () => changeUserBan(user, action));
    actions.append(action);
    row.append(identity, role, location, status, created, actions);
    list.append(row);
  }
}

async function loadAdminUsers() {
  const button = byId('admin-refresh-button');
  button.disabled = true;
  setMessage('admin-message', '');
  byId('admin-user-list').replaceChildren(Object.assign(document.createElement('p'), { className: 'admin-empty', textContent: 'Загружаем пользователей…' }));
  try {
    const [data, settings] = await Promise.all([api('/api/admin/users'), api('/api/admin/settings')]);
    state.users = data.users;
    state.weeklyNoteLimit = Number(settings.weeklyNoteLimit);
    byId('weekly-note-limit').value = String(state.weeklyNoteLimit);
    renderAdminUsers();
  } catch (error) {
    state.users = [];
    renderAdminUsers();
    setMessage('admin-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function saveWeeklyNoteLimit() {
  const input = byId('weekly-note-limit');
  const weeklyNoteLimit = input.valueAsNumber;
  if (!Number.isSafeInteger(weeklyNoteLimit) || weeklyNoteLimit < 0 || weeklyNoteLimit > 100000) {
    setMessage('admin-message', 'Введите целое число от 0 до 100000.');
    input.focus();
    return;
  }

  const button = byId('save-weekly-note-limit');
  button.disabled = true;
  setMessage('admin-message', '');
  try {
    const data = await api('/api/admin/settings/weekly-note-limit', {
      method: 'PUT',
      body: JSON.stringify({ weeklyNoteLimit })
    });
    state.weeklyNoteLimit = Number(data.weeklyNoteLimit);
    input.value = String(state.weeklyNoteLimit);
    setMessage('admin-message', state.weeklyNoteLimit === 0 ? 'Лимит заметок отключён.' : `Новый лимит: ${state.weeklyNoteLimit} заметок за 7 дней.`, false);
  } catch (error) {
    setMessage('admin-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function changeUserBan(user, button) {
  button.disabled = true;
  setMessage('admin-message', '');
  try {
    await api(`/api/admin/users/${user.id}/ban`, { method: user.bannedAt ? 'DELETE' : 'POST', body: '{}' });
    setMessage('admin-message', user.bannedAt ? `Доступ пользователя ${user.username} восстановлен.` : `Пользователь ${user.username} заблокирован.`, false);
    await loadAdminUsers();
  } catch (error) {
    setMessage('admin-message', error.message);
    button.disabled = false;
  }
}

async function changeUserFilePermission(user, button) {
  button.disabled = true;
  setMessage('admin-message', '');
  try {
    const allowed = !user.canUploadFiles;
    await api(`/api/admin/users/${user.id}/file-access`, { method: allowed ? 'POST' : 'DELETE', body: '{}' });
    setMessage('admin-message', allowed ? `Пользователю ${user.username} разрешено прикреплять файлы.` : `Право прикреплять файлы отозвано у ${user.username}.`, false);
    await loadAdminUsers();
  } catch (error) {
    setMessage('admin-message', error.message);
    button.disabled = false;
  }
}

function renderNotes() {
  const list = byId('note-list');
  list.replaceChildren();
  byId('notes-count').textContent = countLabel(state.notes.length);
  byId('note-count-label').textContent = countLabel(state.notes.length).toLocaleUpperCase('ru');
  const query = byId('note-search').value.trim().toLocaleLowerCase('ru');
  const from = byId('created-from').value;
  const to = byId('created-to').value;
  const invalidRange = Boolean(from && to && from > to);
  byId('date-filter-label').textContent = invalidRange ? 'Проверьте диапазон' : (from || to ? `${from || '…'} — ${to || '…'}` : 'Все даты');
  const sortMode = byId('note-sort').value;
  const filtered = state.notes.filter((note) => {
    const matchesSearch = `${note.title} ${note.body}`.toLocaleLowerCase('ru').includes(query);
    const createdDate = localDateValue(note.createdAt);
    return matchesSearch && !invalidRange && (!from || createdDate >= from) && (!to || createdDate <= to);
  });
  const titleOrder = (a, b) => (a.title || 'Без названия').localeCompare(b.title || 'Без названия', 'ru', { sensitivity: 'base' });
  const noteOrder = (a, b) => {
    if (sortMode === 'title-asc') return titleOrder(a, b);
    if (sortMode === 'title-desc') return titleOrder(b, a);
    if (sortMode === 'created-asc') return Number(a.createdAt) - Number(b.createdAt);
    if (sortMode === 'created-desc') return Number(b.createdAt) - Number(a.createdAt);
    return Number(b.updatedAt) - Number(a.updatedAt);
  };
  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'list-empty';
    empty.textContent = state.notes.length ? 'Ничего не найдено.' : 'Здесь появятся ваши записи.';
    list.append(empty);
    return;
  }
  const groups = new Map();
  for (const note of filtered) {
    const date = localDateValue(note.createdAt);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(note);
  }
  const dates = [...groups.keys()].sort((a, b) => sortMode === 'created-asc' ? a.localeCompare(b) : b.localeCompare(a));
  for (const date of dates) {
    const group = document.createElement('section');
    group.className = 'note-date-group';
    const heading = document.createElement('h3');
    heading.className = 'note-date-heading';
    heading.textContent = noteDateGroupLabel(date);
    group.append(heading);
    for (const note of groups.get(date).sort(noteOrder)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `note-item${Number(note.id) === Number(state.activeId) ? ' is-active' : ''}`;
      item.setAttribute('aria-current', Number(note.id) === Number(state.activeId) ? 'true' : 'false');
      const title = document.createElement('span');
      title.className = 'note-item-title';
      title.textContent = note.title || 'Без названия';
      const created = document.createElement('span');
      created.className = 'note-item-date';
      created.textContent = `Создана · ${noteDate(note.createdAt, true)}`;
      const updated = document.createElement('span');
      updated.className = 'note-item-date';
      updated.textContent = `Изменена · ${noteDate(note.updatedAt, true)}`;
      item.append(title, created, updated);
      item.addEventListener('click', () => {
        if (notesMobileMedia.matches && Number(state.activeId) === Number(note.id) && !byId('note-editor').hidden) {
          showMobileNoteContent();
          return;
        }
        openNote(note);
      });
      group.append(item);
    }
    list.append(group);
  }
}

function showEmptyEditor() {
  state.activeId = null;
  state.newNoteClientId = '';
  state.attachments = [];
  state.attachmentsLoading = false;
  byId('attachments-panel').open = false;
  byId('share-panel').open = false;
  byId('editor-empty').hidden = false;
  byId('note-editor').hidden = true;
  byId('share-panel').hidden = true;
  renderAttachments();
  renderNotes();
  showMobileNotesList();
}

function createDraft() {
  if (notesMobileMedia.matches && state.activeId === null && !byId('note-editor').hidden) {
    showMobileNoteContent();
    byId('note-title').focus();
    return;
  }
  state.activeId = null;
  if (!state.newNoteClientId) state.newNoteClientId = crypto.randomUUID();
  state.attachments = [];
  state.attachmentsLoading = false;
  byId('attachments-panel').open = false;
  byId('share-panel').open = false;
  byId('editor-empty').hidden = true;
  byId('note-editor').hidden = false;
  byId('note-title').value = '';
  byId('note-body').value = '';
  byId('updated-at').textContent = 'Новая заметка';
  byId('delete-note-button').hidden = true;
  byId('saved-indicator').innerHTML = '<i></i> ЛОКАЛЬНОЕ ХРАНЕНИЕ';
  byId('share-panel').hidden = true;
  byId('attachment-input').value = '';
  byId('attachments-message').textContent = '';
  renderAttachments();
  showMobileNoteContent();
  setMessage('editor-message', '');
  renderNotes();
  byId('note-title').focus();
}

function openNote(note) {
  state.activeId = Number(note.id);
  state.newNoteClientId = '';
  byId('attachments-panel').open = false;
  byId('share-panel').open = false;
  byId('editor-empty').hidden = true;
  byId('note-editor').hidden = false;
  byId('note-title').value = note.title;
  byId('note-body').value = note.body;
  byId('updated-at').textContent = `Изменено ${noteDate(note.updatedAt, true)}`;
  byId('delete-note-button').hidden = false;
  byId('saved-indicator').innerHTML = '<i></i> СОХРАНЕНО В SQLITE';
  showMobileNoteContent();
  renderSharePanel(note);
  byId('attachments-message').textContent = '';
  void loadAttachments(state.activeId);
  setMessage('editor-message', '');
  renderNotes();
}

function renderSharePanel(note) {
  const panel = byId('share-panel');
  panel.hidden = !note || state.activeId === null;
  if (panel.hidden) return;
  const shared = Boolean(note.shareToken);
  byId('share-status').textContent = shared ? 'Ссылка активна' : 'Ссылка не создана';
  byId('share-create-button').hidden = shared;
  byId('share-link-row').hidden = !shared;
  byId('share-link').value = shared ? `${location.origin}${appUrl(`/s/${note.shareToken}`)}` : '';
  byId('share-message').textContent = '';
}

function formatFileSize(size) {
  const bytes = Number(size) || 0;
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function renderAccountFiles() {
  const used = Math.max(0, Number(state.accountStorageUsedBytes) || 0);
  const limit = Math.max(1, Number(state.accountStorageLimitBytes) || 50 * 1024 * 1024);
  const percent = Math.min(100, used / limit * 100);
  byId('account-storage-used').textContent = `${formatFileSize(used)} из ${formatFileSize(limit)}`;
  byId('account-storage-track').setAttribute('aria-valuemax', String(limit));
  byId('account-storage-track').setAttribute('aria-valuenow', String(Math.min(used, limit)));
  byId('account-storage-fill').style.width = `${percent}%`;

  const list = byId('account-file-list');
  list.replaceChildren();
  if (state.accountFilesLoading) {
    list.append(Object.assign(document.createElement('li'), { className: 'account-file-empty', textContent: 'Загружаем ваши файлы…' }));
    return;
  }
  if (state.accountFiles.length === 0) {
    list.append(Object.assign(document.createElement('li'), { className: 'account-file-empty', textContent: 'Файлов пока нет. Прикреплённые к заметкам файлы появятся здесь.' }));
    return;
  }
  for (const file of state.accountFiles) {
    const item = document.createElement('li');
    item.className = 'account-file-item';
    const info = document.createElement('div');
    info.className = 'account-file-info';
    const link = document.createElement('a');
    link.className = 'attachment-link';
    link.href = appUrl(`/api/notes/${file.noteId}/attachments/${file.id}`);
    link.download = file.originalName;
    link.textContent = file.originalName;
    const meta = document.createElement('span');
    meta.className = 'attachment-meta';
    const noteTitle = (file.noteTitle || '').trim() || 'Без названия';
    meta.textContent = `Заметка: ${noteTitle} · ${formatFileSize(file.sizeBytes)} · ${noteDate(file.uploadedAt, true)}`;
    info.append(link, meta);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'account-file-delete';
    remove.textContent = 'Удалить';
    remove.setAttribute('aria-label', `Удалить файл ${file.originalName}`);
    remove.addEventListener('click', () => void deleteAccountFile(file, remove));
    item.append(info, remove);
    list.append(item);
  }
}

async function loadAccountFiles() {
  state.accountFilesLoading = true;
  byId('account-message').textContent = '';
  renderAccountFiles();
  try {
    const data = await api('/api/account/files');
    state.accountFiles = data.files;
    state.accountStorageUsedBytes = Number(data.storageUsedBytes) || 0;
    state.accountStorageLimitBytes = Number(data.storageLimitBytes) || 50 * 1024 * 1024;
    renderAttachments();
  } catch (error) {
    byId('account-message').textContent = error.message;
  } finally {
    state.accountFilesLoading = false;
    renderAccountFiles();
  }
}

async function deleteAccountFile(file, button) {
  if (!window.confirm(`Удалить файл «${file.originalName}»? Он будет удалён из всех ссылок на эту заметку.`)) return;
  button.disabled = true;
  byId('account-message').textContent = '';
  try {
    const data = await api(`/api/account/files/${file.id}`, { method: 'DELETE', body: '{}' });
    state.accountFiles = state.accountFiles.filter((item) => Number(item.id) !== Number(file.id));
    state.accountStorageUsedBytes = Number(data.storageUsedBytes) || 0;
    if (Number(state.activeId) === Number(file.noteId)) {
      state.attachments = state.attachments.filter((item) => Number(item.id) !== Number(file.id));
      renderAttachments();
    }
    byId('account-message').textContent = 'Файл удалён. Место освобождено.';
    renderAccountFiles();
  } catch (error) {
    byId('account-message').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function renderAttachments() {
  const panel = byId('attachments-panel');
  const canUpload = Boolean(state.user && (state.user.role === 'superadmin' || state.user.canUploadFiles));
  const hasSavedNote = state.activeId !== null;
  panel.hidden = !canUpload && !state.attachmentsLoading && state.attachments.length === 0;
  byId('attachment-add-button').hidden = !canUpload;
  byId('attachment-add-button').disabled = !hasSavedNote || state.attachmentsLoading;
  byId('attachments-help').textContent = canUpload
    ? `${hasSavedNote ? '' : 'Сначала сохраните заметку, чтобы прикрепить файл · '}До 10 МБ на файл · занято ${formatFileSize(state.accountStorageUsedBytes)} из ${formatFileSize(state.accountStorageLimitBytes)}.`
    : 'Просмотр файлов доступен владельцу заметки.';
  const list = byId('attachment-list');
  list.replaceChildren();
  if (state.attachmentsLoading) {
    list.append(Object.assign(document.createElement('li'), { className: 'attachment-empty', textContent: 'Загружаем список файлов…' }));
    return;
  }
  if (state.attachments.length === 0) {
    if (canUpload) list.append(Object.assign(document.createElement('li'), { className: 'attachment-empty', textContent: hasSavedNote ? 'Пока нет прикреплённых файлов.' : 'Сохраните заметку, чтобы добавить первый файл.' }));
    return;
  }
  for (const attachment of state.attachments) {
    const item = document.createElement('li');
    item.className = 'attachment-item';
    const info = document.createElement('div');
    info.className = 'attachment-info';
    const link = document.createElement('a');
    link.className = 'attachment-link';
    link.href = appUrl(`/api/notes/${state.activeId}/attachments/${attachment.id}`);
    link.download = attachment.originalName;
    link.textContent = attachment.originalName;
    const meta = document.createElement('span');
    meta.className = 'attachment-meta';
    meta.textContent = `${formatFileSize(attachment.sizeBytes)} · ${noteDate(attachment.uploadedAt, true)}`;
    info.append(link, meta);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'attachment-remove-button';
    remove.textContent = 'Удалить';
    remove.setAttribute('aria-label', `Удалить файл ${attachment.originalName}`);
    remove.addEventListener('click', () => void deleteAttachment(attachment));
    item.append(info, remove);
    list.append(item);
  }
}

async function loadAttachments(noteId) {
  const selectedNoteId = Number(noteId);
  state.attachments = [];
  state.attachmentsLoading = true;
  renderAttachments();
  try {
    const data = await api(`/api/notes/${selectedNoteId}/attachments`);
    if (Number(state.activeId) !== selectedNoteId) return;
    state.attachments = data.attachments;
  } catch (error) {
    if (Number(state.activeId) === selectedNoteId) byId('attachments-message').textContent = error.message;
  } finally {
    if (Number(state.activeId) === selectedNoteId) {
      state.attachmentsLoading = false;
      renderAttachments();
    }
  }
}

async function deleteAttachment(attachment) {
  const noteId = Number(state.activeId);
  if (!noteId || !window.confirm(`Удалить файл «${attachment.originalName}»?`)) return;
  try {
    const data = await api(`/api/notes/${noteId}/attachments/${attachment.id}`, { method: 'DELETE', body: '{}' });
    state.accountStorageUsedBytes = Number(data.storageUsedBytes) || 0;
    state.accountFiles = state.accountFiles.filter((item) => Number(item.id) !== Number(attachment.id));
    renderAccountFiles();
    if (Number(state.activeId) === noteId) {
      state.attachments = state.attachments.filter((item) => Number(item.id) !== Number(attachment.id));
      byId('attachments-message').textContent = 'Файл удалён.';
      renderAttachments();
    }
  } catch (error) {
    if (Number(state.activeId) === noteId) byId('attachments-message').textContent = error.message;
  }
}

function activeNote() {
  return state.notes.find((note) => Number(note.id) === Number(state.activeId));
}

byId('share-create-button').addEventListener('click', async () => {
  if (state.activeId === null) return;
  const button = byId('share-create-button');
  button.disabled = true;
  byId('share-message').textContent = '';
  try {
    const data = await api(`/api/notes/${state.activeId}/share`, { method: 'POST' });
    const note = activeNote();
    if (note) note.shareToken = data.shareToken;
    renderSharePanel(note);
    byId('share-message').textContent = 'Ссылку можно отправить другим — они смогут только читать заметку.';
  } catch (error) {
    byId('share-message').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

byId('share-copy-button').addEventListener('click', async () => {
  const link = byId('share-link').value;
  try {
    await navigator.clipboard.writeText(link);
    byId('share-message').textContent = 'Ссылка скопирована.';
  } catch {
    byId('share-link').focus();
    byId('share-link').select();
    byId('share-message').textContent = 'Выделите ссылку и скопируйте её.';
  }
});

byId('share-revoke-button').addEventListener('click', async () => {
  if (state.activeId === null) return;
  const button = byId('share-revoke-button');
  button.disabled = true;
  byId('share-message').textContent = '';
  try {
    await api(`/api/notes/${state.activeId}/share`, { method: 'DELETE' });
    const note = activeNote();
    if (note) note.shareToken = null;
    renderSharePanel(note);
    byId('share-message').textContent = 'Ссылка отключена. По старой ссылке заметка больше не откроется.';
  } catch (error) {
    byId('share-message').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function enterWorkspace(user, csrfToken) {
  state.user = user;
  state.csrfToken = csrfToken;
  state.accountFiles = [];
  state.accountStorageUsedBytes = 0;
  state.accountStorageLimitBytes = 50 * 1024 * 1024;
  setSessionReady(true);
  authView.hidden = true;
  adminView.hidden = true;
  accountView.hidden = true;
  notesView.hidden = true;
  byId('topbar-account').hidden = true;
  byId('header-username').textContent = user.username;
  byId('header-role').hidden = user.role !== 'superadmin';
  byId('admin-button').hidden = user.role !== 'superadmin';
  void loadAccountFiles();
  byId('note-search').value = '';
  void loadPersonalStats();
  try {
    const data = await api('/api/notes');
    state.notes = data.notes;
    state.notesGeneration = Number(data.notesGeneration) || 0;
    renderNotes();
    const first = state.notes[0];
    if (first && !notesMobileMedia.matches) openNote(first);
    else if (first) showMobileNotesList();
    else showEmptyEditor();
  } catch (error) {
    byId('editor-empty').hidden = false;
    byId('note-editor').hidden = true;
    byId('editor-empty').querySelector('h2').textContent = error.message;
  }
  notesView.hidden = false;
  byId('topbar-account').hidden = false;
}

async function enterAuth(csrfToken) {
  state.csrfToken = csrfToken;
  state.user = null;
  setSessionReady(true);
  state.notes = [];
  state.attachments = [];
  state.attachmentsLoading = false;
  state.accountFiles = [];
  state.accountFilesLoading = false;
  state.accountStorageUsedBytes = 0;
  state.activeId = null;
  state.notesGeneration = 0;
  state.newNoteClientId = '';
  notesView.classList.remove('mobile-list-only', 'mobile-note-open');
  notesView.hidden = true;
  adminView.hidden = true;
  accountView.hidden = true;
  byId('admin-button').hidden = true;
  authView.hidden = false;
  byId('topbar-account').hidden = true;
  selectAuthMode('login');
  void loadPublicStats();
}

byId('admin-button').addEventListener('click', async () => {
  if (state.user?.role !== 'superadmin') return;
  notesView.hidden = true;
  accountView.hidden = true;
  adminView.hidden = false;
  await loadAdminUsers();
});

byId('admin-back-button').addEventListener('click', () => {
  adminView.hidden = true;
  notesView.hidden = false;
  restoreMobileNotesLayout();
});

byId('account-button').addEventListener('click', async () => {
  if (!state.user) return;
  notesView.hidden = true;
  adminView.hidden = true;
  accountView.hidden = false;
  await loadAccountFiles();
});

byId('account-back-button').addEventListener('click', () => {
  accountView.hidden = true;
  notesView.hidden = false;
  restoreMobileNotesLayout();
});

byId('account-files-refresh').addEventListener('click', () => void loadAccountFiles());

byId('mobile-list-button').addEventListener('click', showMobileNotesList);

byId('admin-refresh-button').addEventListener('click', () => void loadAdminUsers());
byId('admin-user-sort').addEventListener('change', renderAdminUsers);
byId('save-weekly-note-limit').addEventListener('click', () => void saveWeeklyNoteLimit());

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('login-message', '');
  if (!loginForm.reportValidity()) return;
  setBusy(loginForm, true, 'Проверяем…');
  try {
    const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ identifier: byId('login-identifier').value, password: byId('login-password').value }) });
    await enterWorkspace(data.user, data.csrfToken);
  } catch (error) {
    setMessage('login-message', error.message);
  } finally {
    setBusy(loginForm, false);
  }
});

registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('register-message', '');
  if (!registerForm.reportValidity()) return;
  const password = byId('register-password').value;
  const passwordConfirmation = byId('register-password-confirm').value;
  if (password !== passwordConfirmation) {
    setMessage('register-message', 'Пароли не совпадают.');
    return;
  }
  const captchaAnswer = byId('captcha-answer').value.trim();
  if (!state.captchaChallengeId || !captchaAnswer) {
    setMessage('register-message', 'Ответьте на контрольную задачу.');
    return;
  }
  setBusy(registerForm, true, 'Создаём…');
  try {
    const data = await api('/api/register', { method: 'POST', body: JSON.stringify({ email: byId('register-email').value, username: byId('register-username').value, password, passwordConfirmation, captchaChallengeId: state.captchaChallengeId, captchaAnswer }) });
    await enterWorkspace(data.user, data.csrfToken);
  } catch (error) {
    setMessage('register-message', error.message);
    void loadCaptcha();
  } finally {
    setBusy(registerForm, false);
  }
});

byId('login-tab').addEventListener('click', () => selectAuthMode('login'));
byId('register-tab').addEventListener('click', () => selectAuthMode('register'));
byId('forgot-password-button').addEventListener('click', showPasswordResetRequest);
byId('password-reset-request-back').addEventListener('click', () => selectAuthMode('login'));
byId('password-reset-complete-back').addEventListener('click', () => selectAuthMode('login'));
byId('captcha-refresh').addEventListener('click', () => void loadCaptcha());

passwordResetRequestForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const emailInput = byId('password-reset-email');
  if (!emailInput.value.trim() || !emailInput.checkValidity()) {
    setMessage('password-reset-request-message', 'Введите корректный email.');
    return;
  }
  setBusy(passwordResetRequestForm, true, 'Отправляем…');
  setMessage('password-reset-request-message');
  try {
    const data = await api('/api/password-reset/request', { method: 'POST', body: JSON.stringify({ email: emailInput.value.trim() }) });
    setMessage('password-reset-request-message', data.message, false);
  } catch (error) {
    setMessage('password-reset-request-message', error.message);
  } finally {
    setBusy(passwordResetRequestForm, false);
  }
});

passwordResetCompleteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = byId('password-reset-password').value;
  const passwordConfirmation = byId('password-reset-confirmation').value;
  if (password.length < 8 || password.length > 256) {
    setMessage('password-reset-complete-message', 'Пароль должен содержать от 8 до 256 символов.');
    return;
  }
  if (password !== passwordConfirmation) {
    setMessage('password-reset-complete-message', 'Пароли не совпадают.');
    return;
  }
  if (!state.passwordResetToken) {
    setMessage('password-reset-complete-message', 'Ссылка восстановления недействительна или истекла.');
    return;
  }
  setBusy(passwordResetCompleteForm, true, 'Сохраняем…');
  setMessage('password-reset-complete-message');
  try {
    const data = await api('/api/password-reset/complete', { method: 'POST', body: JSON.stringify({ token: state.passwordResetToken, password, passwordConfirmation }) });
    state.csrfToken = data.csrfToken;
    state.passwordResetToken = '';
    byId('login-password').value = '';
    selectAuthMode('login');
    setMessage('login-message', 'Пароль изменён. Теперь войдите с новым паролем.', false);
  } catch (error) {
    setMessage('password-reset-complete-message', error.message);
  } finally {
    setBusy(passwordResetCompleteForm, false);
  }
});

byId('new-note-button').addEventListener('click', createDraft);
byId('note-tools-toggle').addEventListener('click', () => {
  const button = byId('note-tools-toggle');
  const panel = byId('note-tools-panel');
  const expanded = button.getAttribute('aria-expanded') === 'true';
  panel.hidden = expanded;
  button.setAttribute('aria-expanded', String(!expanded));
});
byId('empty-create-button').addEventListener('click', createDraft);
byId('note-search').addEventListener('input', renderNotes);
byId('note-sort').addEventListener('change', renderNotes);
byId('created-from').addEventListener('change', renderNotes);
byId('created-to').addEventListener('change', renderNotes);
byId('clear-date-filter').addEventListener('click', () => {
  byId('created-from').value = '';
  byId('created-to').value = '';
  renderNotes();
});

byId('attachment-add-button').addEventListener('click', () => byId('attachment-input').click());
byId('attachment-input').addEventListener('change', async (event) => {
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!state.user || (state.user.role !== 'superadmin' && !state.user.canUploadFiles)) {
    byId('attachments-message').textContent = 'У вас нет права прикреплять файлы.';
    return;
  }
  const noteId = Number(state.activeId);
  if (!noteId) {
    byId('attachments-message').textContent = 'Сначала сохраните заметку.';
    return;
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    byId('attachments-message').textContent = 'Файл больше 10 МБ.';
    return;
  }
  const availableBytes = Math.max(0, state.accountStorageLimitBytes - state.accountStorageUsedBytes);
  if (file.size > availableBytes) {
    byId('attachments-message').textContent = 'Файл не помещается в оставшийся лимит 50 МБ. Удалите ненужное вложение в настройках аккаунта.';
    return;
  }
  const button = byId('attachment-add-button');
  button.disabled = true;
  byId('attachments-message').textContent = 'Загружаем файл…';
  try {
    const data = await api(`/api/notes/${noteId}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      body: file
    });
    state.accountStorageUsedBytes = Number(data.storageUsedBytes) || state.accountStorageUsedBytes;
    if (Number(state.activeId) === noteId) {
      state.attachments.unshift(data.attachment);
      state.accountFiles.unshift({
        ...data.attachment,
        noteId,
        noteTitle: activeNote()?.title || ''
      });
      byId('attachments-message').textContent = 'Файл прикреплён.';
      renderAttachments();
      renderAccountFiles();
    }
  } catch (error) {
    if (Number(state.activeId) === noteId) byId('attachments-message').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

byId('note-editor').addEventListener('submit', async (event) => {
  event.preventDefault();
  const title = byId('note-title').value.trim();
  const body = byId('note-body').value;
  if (!title && !body.trim()) {
    setMessage('editor-message', 'Добавьте заголовок или текст заметки.');
    return;
  }
  const button = byId('save-note-button');
  button.disabled = true;
  setMessage('editor-message', '');
  try {
    const isNew = state.activeId === null;
    const url = isNew ? '/api/notes' : `/api/notes/${state.activeId}`;
    const payload = isNew
      ? { title, body, clientId: state.newNoteClientId || crypto.randomUUID(), notesGeneration: state.notesGeneration }
      : { title, body };
    if (isNew && !state.newNoteClientId) state.newNoteClientId = payload.clientId;
    const data = await api(url, { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(payload) });
    const note = data.note;
    if (isNew) state.newNoteClientId = '';
    state.activeId = Number(note.id);
    const existingIndex = state.notes.findIndex((item) => Number(item.id) === state.activeId);
    if (existingIndex < 0) state.notes.unshift(note);
    else state.notes[existingIndex] = note;
    if (isNew) void loadAttachments(state.activeId);
    state.notes.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
    byId('delete-note-button').hidden = false;
    byId('updated-at').textContent = `Изменено ${noteDate(note.updatedAt, true)}`;
    byId('saved-indicator').innerHTML = '<i></i> СОХРАНЕНО В SQLITE';
    renderSharePanel(note);
    renderNotes();
    void loadPersonalStats();
    setMessage('editor-message', 'Заметка сохранена.', false);
  } catch (error) {
    setMessage('editor-message', error.message);
  } finally {
    button.disabled = false;
  }
});

byId('delete-note-button').addEventListener('click', async () => {
  if (state.activeId === null || !window.confirm('Удалить эту заметку?')) return;
  const button = byId('delete-note-button');
  button.disabled = true;
  try {
    const noteId = Number(state.activeId);
    const data = await api(`/api/notes/${noteId}`, { method: 'DELETE' });
    state.notes = state.notes.filter((note) => Number(note.id) !== noteId);
    state.accountFiles = state.accountFiles.filter((file) => Number(file.noteId) !== noteId);
    state.accountStorageUsedBytes = Number(data.storageUsedBytes) || 0;
    renderAccountFiles();
    showEmptyEditor();
    void loadPersonalStats();
  } catch (error) {
    setMessage('editor-message', error.message);
  } finally {
    button.disabled = false;
  }
});

byId('logout-button').addEventListener('click', async () => {
  try {
    const data = await api('/api/logout', { method: 'POST', body: '{}' });
    await enterAuth(data.csrfToken);
  } catch (error) {
    byId('header-username').textContent = error.message;
  }
});

async function init() {
  const passwordResetToken = consumePasswordResetToken();
  try {
    const session = await api('/api/session');
    state.csrfToken = session.csrfToken;
    if (passwordResetToken) {
      await enterAuth(session.csrfToken);
      showPasswordResetComplete(passwordResetToken);
    } else if (session.authenticated) await enterWorkspace(session.user, session.csrfToken);
    else await enterAuth(session.csrfToken);
  } catch {
    notesView.hidden = true;
    authView.hidden = false;
    setSessionReady(true);
    setMessage('login-message', 'Не удалось подключиться к приложению. Обновите страницу.');
  } finally {
    appLoading.hidden = true;
  }
}

init();
