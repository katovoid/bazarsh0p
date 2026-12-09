'use strict';

/**
 * Базар Shop — общий сервер объявлений.
 * Раздаёт index.html и REST API, данные хранит в JSON-файле.
 * Запуск: node server.js (порт из PORT, по умолчанию 3000).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'listings.json');
const MAX_BODY = 25 * 1024 * 1024;
const MAX_PHOTOS = 10;

const MODERATORS = new Set(
  String(process.env.MODERATOR_PHONES || '+79506909549,+79092415983')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean)
);

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D+/g, '');
  if (!digits) return '';
  let d = digits;
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return '+' + d;
}

let listings = [];
let messages = [];
let saveTimer = null;

function load() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    listings = Array.isArray(parsed.listings) ? parsed.listings : [];
    messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch (err) {
    listings = [];
    messages = [];
  }
}

function saveNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    if (messages.length > 5000) {
      messages = messages.slice(messages.length - 5000);
    }
    fs.writeFileSync(tmp, JSON.stringify({ listings: listings, messages: messages }, null, 0), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Не удалось сохранить данные:', err.message);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(function () {
    saveTimer = null;
    saveNow();
  }, 200);
}

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-phone',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  });
  res.end(data);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (!chunks.length) { resolve({}); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function requesterPhone(req, body) {
  const header = req.headers['x-phone'];
  return normalizePhone(body && body.phone ? body.phone : header);
}

function findListing(id) {
  for (let i = 0; i < listings.length; i += 1) {
    if (listings[i].id === id) return listings[i];
  }
  return null;
}

function cleanListing(input, fallbackPhone) {
  const id = String(input.id || '').trim();
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(id)) throw new Error('Некорректный ID объявления');
  const title = String(input.title || '').trim().slice(0, 200);
  if (title.length < 3) throw new Error('Слишком короткое название');
  const ownerPhone = normalizePhone(input.ownerPhone || fallbackPhone);
  if (!ownerPhone) throw new Error('Не указан телефон владельца');
  const photos = Array.isArray(input.photos)
    ? input.photos.filter(function (src) { return typeof src === 'string' && src.slice(0, 11) === 'data:image/'; }).slice(0, MAX_PHOTOS)
    : [];
  return {
    id: id,
    title: title,
    price: Math.max(0, Number(input.price) || 0),
    category: String(input.category || 'other').slice(0, 40),
    description: String(input.description || '').slice(0, 5000),
    photos: photos,
    ownerPhone: ownerPhone,
    ownerName: String(input.ownerName || '').slice(0, 80),
    contactPhone: normalizePhone(input.contactPhone || ownerPhone),
    contactName: String(input.contactName || '').slice(0, 80),
    city: String(input.city || 'Брянск').slice(0, 60),
    createdAt: Number(input.createdAt) || Date.now(),
    status: 'active',
    views: Math.max(0, Number(input.views) || 0),
    updatedAt: Date.now()
  };
}

function cleanMessage(input, fallbackPhone) {
  const id = String(input.id || '').trim();
  if (!/^[A-Za-z0-9_-]{3,60}$/.test(id)) throw new Error('Некорректный ID сообщения');
  const from = normalizePhone(input.from || fallbackPhone);
  if (!from) throw new Error('Не указан отправитель');
  const to = normalizePhone(input.to);
  if (!to) throw new Error('Не указан получатель');
  const photos = Array.isArray(input.photos)
    ? input.photos.filter(function (src) {
        return typeof src === 'string' && src.slice(0, 11) === 'data:image/';
      }).slice(0, 4)
    : [];
  const text = String(input.text || '').slice(0, 4000);
  if (!text && !photos.length) throw new Error('Пустое сообщение');
  const threadId = String(input.threadId || [from, to].sort().join('|')).slice(0, 160);
  return {
    id: id,
    threadId: threadId,
    from: from,
    to: to,
    text: text,
    photos: photos,
    createdAt: Number(input.createdAt) || Date.now(),
    read: !!input.read,
    forwarded: !!input.forwarded
  };
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // api, listings, id, action

  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {});
    return true;
  }

  if (parts[1] === 'health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, count: listings.length, messages: messages.length, moderators: MODERATORS.size });
    return true;
  }

  if (parts[1] === 'messages') {
    const queryPhone = normalizePhone(url.searchParams.get('phone') || req.headers['x-phone']);

    if (!parts[2] && req.method === 'GET') {
      if (!queryPhone) {
        sendJson(res, 400, { error: 'Не указан телефон' });
        return true;
      }
      const own = messages
        .filter(function (m) { return m.from === queryPhone || m.to === queryPhone; })
        .sort(function (a, b) { return a.createdAt - b.createdAt; });
      sendJson(res, 200, { messages: own });
      return true;
    }

    if (!parts[2] && req.method === 'POST') {
      const body = await readBody(req);
      const requester = requesterPhone(req, body) || queryPhone;
      let item;
      try {
        item = cleanMessage(body.message || body, requester);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      if (requester && item.from !== requester) {
        sendJson(res, 403, { error: 'Отправлять сообщения можно только от своего номера' });
        return true;
      }
      if (!messages.some(function (m) { return m.id === item.id; })) {
        messages.push(item);
        scheduleSave();
      }
      sendJson(res, 200, { message: item });
      return true;
    }

    if (parts[2] === 'read' && req.method === 'POST') {
      const body = await readBody(req);
      const requester = requesterPhone(req, body);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      if (!requester || !ids.length) {
        sendJson(res, 200, { updated: 0 });
        return true;
      }
      let updated = 0;
      messages.forEach(function (m) {
        if (m.to === requester && !m.read && ids.indexOf(m.id) !== -1) {
          m.read = true;
          updated += 1;
        }
      });
      if (updated) scheduleSave();
      sendJson(res, 200, { updated: updated });
      return true;
    }

    sendJson(res, 404, { error: 'Неизвестный метод API' });
    return true;
  }

  if (parts[1] !== 'listings') return false;

  if (!parts[2] && req.method === 'GET') {
    sendJson(res, 200, { listings: listings });
    return true;
  }

  if (!parts[2] && req.method === 'POST') {
    const body = await readBody(req);
    const phone = requesterPhone(req, body);
    let item;
    try {
      item = cleanListing(body.listing || body, phone);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
    const existing = findListing(item.id);
    if (existing && existing.ownerPhone !== item.ownerPhone) {
      sendJson(res, 403, { error: 'Чужое объявление изменить нельзя' });
      return true;
    }
    if (existing) item.views = existing.views || 0;
    listings = listings.filter(function (l) { return l.id !== item.id; });
    listings.unshift(item);
    scheduleSave();
    sendJson(res, 200, { listing: item });
    return true;
  }

  const id = parts[2];
  const action = parts[3];

  if (id && action === 'view' && req.method === 'POST') {
    const item = findListing(id);
    if (!item) { sendJson(res, 404, { error: 'Объявление не найдено' }); return true; }
    item.views = (item.views || 0) + 1;
    item.updatedAt = item.updatedAt || Date.now();
    scheduleSave();
    sendJson(res, 200, { views: item.views });
    return true;
  }

  if (id && (action === 'remove' || action === 'restore') && req.method === 'POST') {
    const body = await readBody(req);
    const phone = requesterPhone(req, body);
    const item = findListing(id);
    if (!item) { sendJson(res, 404, { error: 'Объявление не найдено' }); return true; }
    const isModerator = MODERATORS.has(phone);
    const isOwner = phone && item.ownerPhone === phone;
    if (!isModerator && !isOwner) {
      sendJson(res, 403, { error: 'Удалять объявления могут только автор и модераторы' });
      return true;
    }
    if (action === 'remove') {
      item.status = 'removed';
      item.removedReason = String(body.reason || 'Нарушение правил').slice(0, 300);
      item.removedBy = phone || 'неизвестно';
      item.removedAt = Date.now();
      if (body.comment) item.removedComment = String(body.comment).slice(0, 500);
    } else {
      if (!isModerator) {
        sendJson(res, 403, { error: 'Восстанавливать объявления могут только модераторы' });
        return true;
      }
      item.status = 'active';
      delete item.removedReason;
      delete item.removedBy;
      delete item.removedAt;
      delete item.removedComment;
    }
    item.updatedAt = Date.now();
    scheduleSave();
    sendJson(res, 200, { listing: item });
    return true;
  }

  sendJson(res, 404, { error: 'Не найдено' });
  return true;
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }
  const name = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.join(ROOT, decodeURIComponent(name));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, function (err, data) {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Не найдено');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.txt': 'text/plain; charset=utf-8'
    };
    res.writeHead(200, {
      'content-type': types[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600'
    });
    res.end(req.method === 'HEAD' ? '' : data);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  try {
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApi(req, res, url);
      if (!handled) sendJson(res, 404, { error: 'Неизвестный метод API' });
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Ошибка сервера' });
  }
}

function createApp() {
  load();
  return http.createServer(handle);
}

if (require.main === module) {
  createApp().listen(PORT, function () {
    console.log('Базар Shop API слушает порт ' + PORT);
    console.log('Модераторы: ' + Array.from(MODERATORS).join(', '));
  });
}

module.exports = { createApp: createApp, normalizePhone: normalizePhone, MODERATORS: MODERATORS };
