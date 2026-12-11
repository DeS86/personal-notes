'use strict';

const appBasePath = document.querySelector('meta[name="app-base-path"]')?.content || '';
const sharedPath = location.pathname.slice(appBasePath.length) || '/';
const token = sharedPath.match(/^\/s\/([A-Za-z0-9_-]{22})$/)?.[1];
const loading = document.getElementById('shared-loading');
const article = document.getElementById('shared-note');
const error = document.getElementById('shared-error');

function displayUnavailable() {
  loading.hidden = true;
  article.hidden = true;
  error.hidden = false;
}

function formatDate(timestamp) {
  return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(Number(timestamp)));
}

function formatFileSize(size) {
  const bytes = Number(size) || 0;
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function renderSharedAttachments(attachments) {
  const section = document.getElementById('shared-attachments');
  const list = document.getElementById('shared-attachment-list');
  list.replaceChildren();
  section.hidden = !Array.isArray(attachments) || attachments.length === 0;
  if (section.hidden) return;
  for (const attachment of attachments) {
    const item = document.createElement('li');
    item.className = 'attachment-item';
    const info = document.createElement('div');
    info.className = 'attachment-info';
    const link = document.createElement('a');
    link.className = 'attachment-link';
    link.href = `${appBasePath}/api/shared/${token}/attachments/${encodeURIComponent(String(attachment.id))}`;
    link.download = attachment.originalName;
    link.textContent = attachment.originalName;
    const meta = document.createElement('span');
    meta.className = 'attachment-meta';
    meta.textContent = `${formatFileSize(attachment.sizeBytes)} · ${formatDate(attachment.uploadedAt)}`;
    info.append(link, meta);
    item.append(info);
    list.append(item);
  }
}

async function loadSharedNote() {
  if (!token) return displayUnavailable();
  try {
    const response = await fetch(`${appBasePath}/api/shared/${token}`, { credentials: 'omit', cache: 'no-store' });
    if (!response.ok) return displayUnavailable();
    const { note } = await response.json();
    document.title = `${note.title || 'Заметка'} · Личные заметки`;
    document.getElementById('shared-attribution').textContent = `ДОСТУП ПО ССЫЛКЕ предоставил ${note.sharedBy || 'пользователь'}`;
    document.getElementById('shared-title').textContent = note.title || 'Без названия';
    document.getElementById('shared-meta').textContent = `Изменена · ${formatDate(note.updatedAt)}`;
    document.getElementById('shared-content').textContent = note.body;
    renderSharedAttachments(note.attachments);
    loading.hidden = true;
    article.hidden = false;
  } catch {
    displayUnavailable();
  }
}

loadSharedNote();
