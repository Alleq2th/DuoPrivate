const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const webpush = require('web-push');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const server = http.createServer(app);
const allowedOrigins = String(process.env.DUO_ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST']
  }
});
const upDir = path.join(__dirname, 'uploads');
const dataFile = process.env.DUO_DATA_FILE
  ? path.resolve(process.env.DUO_DATA_FILE)
  : path.join(__dirname, 'data.json');
const duoMembers = [
  { email: String(process.env.DUO_MEMBER_1_EMAIL || '').trim().toLowerCase(), name: String(process.env.DUO_MEMBER_1_NAME || '').trim() },
  { email: String(process.env.DUO_MEMBER_2_EMAIL || '').trim().toLowerCase(), name: String(process.env.DUO_MEMBER_2_NAME || '').trim() }
].filter(member => member.email && member.name);
const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const sessionSecret = process.env.DUO_SESSION_SECRET || (supabaseServiceKey
  ? crypto.createHash('sha256').update(`DuoPrivate:${supabaseServiceKey}`).digest('hex')
  : '');
const supabaseEnabled = Boolean(supabaseUrl && supabaseServiceKey);
const vapidPublicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
const vapidPrivateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
const vapidSubject = String(process.env.VAPID_SUBJECT || 'mailto:admin@duoprivate.app').trim();
const pushEnabled = Boolean(vapidPublicKey && vapidPrivateKey);
if (pushEnabled) webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

fs.mkdirSync(upDir, { recursive: true });
app.use((req, res, next) => {
  const origin = String(req.get('Origin') || '').replace(/\/+$/, '');
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '160mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', requireAuth, (req, res, next) => {
  const requestedPath = '/uploads/' + String(req.path || '').replace(/^\/+/, '');
  const oneTimeMessage = (state.chat || []).find(item => item.url === requestedPath && item.viewOnce);
  if (oneTimeMessage?.viewedBy?.includes(req.user.email)) return res.status(410).json({ error: 'This view-once photo has expired.' });
  next();
}, express.static(upDir));
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
app.get('/api/push/public-key', (_req, res) => res.json({ enabled: pushEnabled, publicKey: pushEnabled ? vapidPublicKey : '' }));
app.get('/api/push/status', requireAuth, async (req, res) => {
  try {
    const query = new URLSearchParams({ select: 'endpoint', member_email: 'eq.' + req.user.email });
    const rows = await supabaseRequest('duo_push_subscriptions?' + query);
    res.json({ enabled: pushEnabled && supabaseEnabled, vapidConfigured: pushEnabled, databaseConfigured: supabaseEnabled, subscriptions: rows.length });
  } catch (error) {
    console.error('DuoPrivate push status failed:', error.message);
    res.status(503).json({ enabled: false, error: 'Could not check notification storage.' });
  }
});
app.post('/api/push/test', requireAuth, async (req, res) => {
  if (!pushEnabled || !supabaseEnabled) return res.status(503).json({ error: 'Push keys or Supabase are not configured.' });
  try {
    const query = new URLSearchParams({ select: 'subscription', member_email: 'eq.' + req.user.email });
    const rows = await supabaseRequest('duo_push_subscriptions?' + query);
    if (!rows.length) return res.status(404).json({ error: 'This device is not subscribed yet. Enable notifications first.' });
    const results = await Promise.all(rows.map(async row => {
      try {
        await webpush.sendNotification(row.subscription, JSON.stringify({ title: 'DuoPrivate test', body: 'Notifications are working on this device.', url: '/?openChat=1', tag: 'duo-test', kind: 'test' }));
        return true;
      } catch (error) {
        console.error('DuoPrivate test push failed:', error.statusCode, error.message);
        if (error.statusCode === 404 || error.statusCode === 410) await supabaseRequest('duo_push_subscriptions?endpoint=eq.' + encodeURIComponent(row.subscription.endpoint), { method: 'DELETE' });
        return false;
      }
    }));
    if (!results.some(Boolean)) return res.status(502).json({ error: 'The push provider rejected this device subscription. Re-enable notifications.' });
    res.json({ ok: true, sent: results.filter(Boolean).length });
  } catch (error) {
    console.error('DuoPrivate test push failed:', error.message);
    res.status(503).json({ error: 'The test notification could not be sent.' });
  }
});
app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  if (!pushEnabled || !supabaseEnabled) return res.status(503).json({ error: 'Background notifications are not configured yet.' });
  const subscription = req.body?.subscription;
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) return res.status(400).json({ error: 'Invalid push subscription.' });
  try {
    await supabaseRequest('duo_push_subscriptions?on_conflict=endpoint', { method: 'POST', body: { member_email: req.user.email, endpoint: subscription.endpoint, subscription, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
    res.json({ ok: true });
  } catch (error) {
    console.error('DuoPrivate push subscription save failed:', error.message);
    res.status(503).json({ error: 'Could not save this device notification subscription.' });
  }
});
app.delete('/api/push/subscribe', requireAuth, async (req, res) => {
  try {
    const filter = new URLSearchParams({ member_email: 'eq.' + req.user.email, endpoint: 'eq.' + String(req.body?.endpoint || '') });
    await supabaseRequest('duo_push_subscriptions?' + filter, { method: 'DELETE' });
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: 'Could not remove this device subscription.' }); }
});

function emptyState() {
  return { chat: [], notifications: [], statuses: [], watch: { url: '', type: 'youtube', time: 0, playing: false }, comments: [], profiles: {} };
}

function loadState() {
  if (!fs.existsSync(dataFile)) return emptyState();
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  return { ...emptyState(), ...saved, profiles: saved.profiles || {} };
}

let state = loadState();
const online = new Map();
const activeCalls = new Map();

function persistState() {
  fs.writeFileSync(dataFile, JSON.stringify(state));
}

async function supabaseRequest(route, { method = 'GET', body, prefer } = {}) {
  const response = await fetch(`${supabaseUrl}/rest/v1/${route}`, {
    method,
    headers: {
      apikey: supabaseServiceKey,
      Authorization: `Bearer ${supabaseServiceKey}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!response.ok) {
    const error = new Error(`Supabase ${method} request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  const responseText = await response.text();
  if (!responseText) return null;
  try { return JSON.parse(responseText); } catch { return responseText; }
}

function mapCloudProfile(row) {
  return {
    name: row.display_name,
    avatar: row.avatar_path || '',
    lastSeen: row.last_seen_at ? Date.parse(row.last_seen_at) : null
  };
}

function mapCloudMessage(row) {
  return {
    id: row.id,
    type: row.message_type,
    text: row.body || '',
    url: row.media_path ? `/media/${encodeURIComponent(row.media_path)}` : '',
    fileName: row.media_name || '',
    replyTo: row.reply_to_id ? { id: row.reply_to_id, text: row.reply_to_body || '', sender: row.reply_to_sender || '' } : null,
    editedAt: row.edited_at ? Date.parse(row.edited_at) : null,
    viewOnce: Boolean(row.view_once),
    viewedBy: row.viewed_by || [],
    user: { email: row.sender_email, name: state.profiles[row.sender_email]?.name || 'Private' },
    at: Date.parse(row.created_at)
  };
}

async function refreshCloudProfiles() {
  if (!supabaseEnabled) return;
  const rows = await supabaseRequest('duo_profiles?select=email,display_name,avatar_path,last_seen_at');
  state.profiles = Object.fromEntries(rows.map(row => [row.email, mapCloudProfile(row)]));
}

async function loadCloudMessages() {
  const query = new URLSearchParams({
    select: 'id,sender_email,message_type,body,media_path,media_name,reply_to_id,reply_to_body,reply_to_sender,edited_at,view_once,viewed_by,created_at',
    order: 'created_at.asc',
    limit: '500'
  });
  const rows = await supabaseRequest(`duo_messages?${query}`);
  return rows.map(mapCloudMessage);
}

async function loadCloudNotifications(email) {
  const query = new URLSearchParams({
    select: 'id,recipient_email,sender_email,kind,body,created_at,read_at',
    recipient_email: `eq.${email}`,
    order: 'created_at.desc',
    limit: '100'
  });
  const rows = await supabaseRequest(`duo_notifications?${query}`);
  return rows.map(row => ({
    id: row.id,
    recipientEmail: row.recipient_email,
    senderEmail: row.sender_email,
    senderName: state.profiles[row.sender_email]?.name || 'Your person',
    kind: row.kind,
    body: row.body,
    at: Date.parse(row.created_at),
    readAt: row.read_at ? Date.parse(row.read_at) : null
  }));
}

async function loadCloudStatuses() {
  const query = new URLSearchParams({
    select: 'id,owner_email,media_type,media_path,caption,created_at,expires_at',
    expires_at: 'gt.' + new Date().toISOString(),
    order: 'created_at.desc',
    limit: '100'
  });
  const rows = await supabaseRequest(`duo_statuses?${query}`);
  return rows.map(row => ({
    id: row.id,
    type: row.media_type,
    url: `/media/${encodeURIComponent(row.media_path)}`,
    caption: row.caption || '',
    at: Date.parse(row.created_at),
    expiresAt: Date.parse(row.expires_at),
    user: { email: row.owner_email, name: state.profiles[row.owner_email]?.name || 'Your person' }
  }));
}

async function loadCloudWatch() {
  const rows = await supabaseRequest('duo_watch_state?id=eq.1&select=media_url,media_type,position_seconds,is_playing,updated_at');
  const row = rows[0];
  return row ? {
    url: row.media_url,
    type: row.media_type,
    time: row.position_seconds,
    playing: row.is_playing,
    updatedAt: Date.parse(row.updated_at)
  } : state.watch;
}

async function loadCloudWatchComments() {
  const query = new URLSearchParams({
    select: 'id,sender_email,body,video_seconds,created_at',
    order: 'created_at.asc',
    limit: '500'
  });
  const rows = await supabaseRequest(`duo_watch_comments?${query}`);
  return rows.map(row => ({
    id: row.id,
    text: row.body,
    videoTime: row.video_seconds,
    user: { email: row.sender_email, name: state.profiles[row.sender_email]?.name || 'Private' },
    at: Date.parse(row.created_at)
  }));
}

function isLegacyPlaceholder(email) {
  return email === 'greg@duo.private' || email === 'her@duo.private';
}

function findNameOwner(name, excludedEmail) {
  const normalizedName = String(name || '').trim().toLocaleLowerCase();
  return Object.entries(state.profiles).find(([email, profile]) =>
    email !== excludedEmail &&
    !isLegacyPlaceholder(email) &&
    String(profile.name || '').trim().toLocaleLowerCase() === normalizedName
  )?.[0] || null;
}

function getPresence() {
  return Object.entries(state.profiles)
    .filter(([email]) => !isLegacyPlaceholder(email))
    .map(([email, profile]) => ({
      email,
      name: profile.name || 'Private',
      avatar: profile.avatar || '',
      online: Boolean(online.get(email)?.size),
      lastSeen: profile.lastSeen || null
    }));
}

function publishPresence() {
  io.emit('presence:update', getPresence());
}

async function sendPushNotification(recipientEmail, item) {
  if (!pushEnabled || !supabaseEnabled) return;
  try {
    const query = new URLSearchParams({ select: 'subscription', member_email: 'eq.' + recipientEmail });
    const rows = await supabaseRequest('duo_push_subscriptions?' + query);
    await Promise.all(rows.map(async row => {
      try {
        await webpush.sendNotification(row.subscription, JSON.stringify({
          title: item.senderName || 'DuoPrivate',
          body: item.body || 'You have a new notification.',
          url: item.kind === 'voice_call' || item.kind === 'video_call' ? '/?incomingCall=1' : '/?openChat=1',
          tag: item.kind === 'voice_call' || item.kind === 'video_call' ? 'duo-incoming-call' : 'duo-message',
          kind: item.kind
        }), { TTL: 3600 });
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) await supabaseRequest('duo_push_subscriptions?endpoint=eq.' + encodeURIComponent(row.subscription.endpoint), { method: 'DELETE' });
        else console.error('DuoPrivate push delivery failed:', error.message);
      }
    }));
  } catch (error) { console.error('DuoPrivate push lookup failed:', error.message); }
}
async function addNotification(recipientEmail, sender, kind, body) {
  const item = {
    id: crypto.randomUUID(),
    recipientEmail,
    senderEmail: sender.email,
    senderName: sender.name,
    kind,
    body: String(body || '').slice(0, 180),
    at: Date.now(),
    readAt: null
  };
  if (supabaseEnabled) {
    const query = new URLSearchParams({ select: 'id,created_at,read_at' });
    const rows = await supabaseRequest(`duo_notifications?${query}`, {
      method: 'POST',
      body: { recipient_email: recipientEmail, sender_email: sender.email, kind, body: item.body },
      prefer: 'return=representation'
    });
    if (rows[0]) {
      item.id = rows[0].id;
      item.at = Date.parse(rows[0].created_at);
      item.readAt = rows[0].read_at ? Date.parse(rows[0].read_at) : null;
    }
  } else {
    state.notifications.push(item);
    persistState();
  }
  io.to(`user:${recipientEmail}`).emit('notification:new', item);
  await sendPushNotification(recipientEmail, item);
}

function createSessionToken(user) {
  const payload = Buffer.from(JSON.stringify({
    email: user.email,
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function getSessionUser(token) {
  if (sessionSecret.length < 32 || typeof token !== 'string') return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const member = duoMembers.find(item => item.email === session.email);
    if (!member || session.expiresAt <= Date.now()) return null;
    return { email: session.email, name: state.profiles[session.email]?.name || member.name };
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  const authorization = String(req.get('Authorization') || '');
  const cookie = String(req.get('Cookie') || '').match(/(?:^|;\s*)duo_session=([^;]+)/);
  const cookieToken = cookie?.[1] || '';
  const token = authorization.replace(/^Bearer\s+/i, '') || cookieToken;
  const user = getSessionUser(token);
  if (!user) return res.status(401).json({ error: 'Sign in again to continue.' });
  req.user = user;
  next();
}

app.post('/api/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!email || !name) return res.status(400).json({ error: 'Enter your registered email and username.' });
  if (duoMembers.length !== 2 || new Set(duoMembers.map(member => member.email)).size !== 2) {
    return res.status(503).json({ error: 'DuoPrivate account settings are not finished yet. Please try again shortly.' });
  }
  const member = duoMembers.find(item => item.email === email && item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  if (!member) return res.status(401).json({ error: 'That email and username combination is not registered for this private space.' });
  try {
    if (supabaseEnabled) await refreshCloudProfiles();
    let profile = state.profiles[email];
    if (!profile) {
      profile = { name: member.name, avatar: '', lastSeen: null };
      if (supabaseEnabled) await supabaseRequest('duo_profiles', { method: 'POST', body: { email, display_name: member.name }, prefer: 'return=minimal' });
      state.profiles[email] = profile;
      if (!supabaseEnabled) persistState();
    } else if (profile.name !== member.name) {
      profile = { ...profile, name: member.name };
      if (supabaseEnabled) {
        const filter = new URLSearchParams({ email: 'eq.' + email });
        await supabaseRequest('duo_profiles?' + filter, { method: 'PATCH', body: { display_name: member.name } });
      }
      state.profiles[email] = profile;
      if (!supabaseEnabled) persistState();
    }
    const user = { email, name: member.name, avatar: profile.avatar || '' };
    const token = createSessionToken(user);
    const secure = req.secure || req.get('x-forwarded-proto') === 'https';
    res.setHeader('Set-Cookie', 'duo_session=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000' + (secure ? '; Secure' : ''));
    res.json({ ok: true, user, token });
  } catch (error) {
    console.error('DuoPrivate login storage failed:', error.message);
    res.status(503).json({ error: 'Could not load your profile. Check the database connection and try again.' });
  }
});

app.post('/api/upload', requireAuth, async (req, res) => {
  const dataUrl = String(req.body.dataUrl || '');
  const match = dataUrl.match(/^data:([^,]+);base64,([\s\S]+)$/);
  if (!match) return res.status(400).json({ error: 'Bad file.' });
  const buffer = Buffer.from(match[2], 'base64');
  const fileName = String(req.body.fileName || 'upload.bin').slice(0, 180);
  const ext = path.extname(fileName).slice(0, 12) || '.bin';
  const storedName = `${crypto.randomUUID()}${ext}`;
  if (supabaseEnabled) {
    try {
      const response = await fetch(`${supabaseUrl}/storage/v1/object/duo-media/${encodeURIComponent(storedName)}`, {
        method: 'POST',
        headers: {
          apikey: supabaseServiceKey,
          Authorization: `Bearer ${supabaseServiceKey}`,
          'Content-Type': match[1],
          'x-upsert': 'false'
        },
        body: buffer
      });
      if (!response.ok) {
        console.error('Supabase media upload failed:', response.status);
        return res.status(502).json({ error: 'Could not save this media to cloud storage.' });
      }
      return res.json({ url: `/media/${storedName}`, fileName, mime: match[1] });
    } catch (error) {
      console.error('Supabase media upload failed:', error.message);
      return res.status(503).json({ error: 'Cloud storage is temporarily unavailable.' });
    }
  }
  fs.writeFileSync(path.join(upDir, storedName), buffer);
  res.json({ url: `/uploads/${storedName}`, fileName, mime: match[1] });
});

app.post('/api/messages/:id/view-once', requireAuth, async (req, res) => {
  try {
    if (supabaseEnabled) {
      const filter = new URLSearchParams({ select: 'id,sender_email,view_once,viewed_by', id: 'eq.' + req.params.id });
      const rows = await supabaseRequest('duo_messages?' + filter);
      const item = rows[0];
      if (!item || !item.view_once || item.sender_email === req.user.email) return res.sendStatus(404);
      const viewedBy = item.viewed_by || [];
      if (!viewedBy.includes(req.user.email)) {
        viewedBy.push(req.user.email);
        await supabaseRequest('duo_messages?id=eq.' + encodeURIComponent(req.params.id), { method: 'PATCH', body: { viewed_by: viewedBy } });
      }
    } else {
      const item = state.chat.find(message => message.id === req.params.id && message.viewOnce && message.user.email !== req.user.email);
      if (!item) return res.sendStatus(404);
      item.viewedBy = item.viewedBy || [];
      if (!item.viewedBy.includes(req.user.email)) item.viewedBy.push(req.user.email);
      persistState();
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('DuoPrivate view-once update failed:', error.message);
    res.status(503).json({ error: 'Could not mark this photo as viewed.' });
  }
});

app.get('/media/:filename', requireAuth, async (req, res) => {
  if (!supabaseEnabled || !/^[\w.-]+$/.test(req.params.filename)) return res.sendStatus(404);
  try {
    const messageFilter = new URLSearchParams({ select: 'id,view_once,viewed_by', media_path: 'eq.' + req.params.filename });
    const linkedMessages = await supabaseRequest('duo_messages?' + messageFilter);
    const viewOnceMessage = linkedMessages.find(message => message.view_once);
    if (viewOnceMessage?.viewed_by?.includes(req.user.email)) return res.status(410).json({ error: 'This view-once photo has expired.' });
    const response = await fetch(`${supabaseUrl}/storage/v1/object/duo-media/${encodeURIComponent(req.params.filename)}`, {
      headers: { apikey: supabaseServiceKey, Authorization: `Bearer ${supabaseServiceKey}` }
    });
    if (!response.ok) return res.sendStatus(response.status === 404 ? 404 : 502);
    res.setHeader('Content-Type', response.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Supabase media download failed:', error.message);
    res.status(503).json({ error: 'Cloud storage is temporarily unavailable.' });
  }
});

io.use((socket, next) => {
  const user = getSessionUser(socket.handshake.auth?.token);
  if (!user) return next(new Error('Unauthorized'));
  socket.data.user = user;
  next();
});

io.on('connection', socket => {
  const email = socket.data.user.email;
  socket.join(`user:${email}`);
  for (const [callId, pending] of activeCalls) {
    if (pending.recipientEmail === email) socket.emit('call:incoming', { callId, kind: pending.kind, fromEmail: pending.callerEmail, fromName: state.profiles[pending.callerEmail]?.name || 'Your person' });
  }
  if (!online.has(email)) online.set(email, new Set());
  online.get(email).add(socket.id);
  publishPresence();
  (async () => {
    try {
      if (supabaseEnabled) {
        await refreshCloudProfiles();
        const [chat, notifications, watch, comments, statuses] = await Promise.all([
          loadCloudMessages(), loadCloudNotifications(email), loadCloudWatch(), loadCloudWatchComments(), loadCloudStatuses()
        ]);
        state.watch = watch; state.comments = comments; state.statuses = statuses;
        if (socket.connected) socket.emit('init', { chat, comments, watch, statuses, presence: getPresence(), notifications });
      } else if (socket.connected) {
        socket.emit('init', {
          chat: state.chat,
          comments: state.comments,
          statuses: (state.statuses || []).filter(item => item.expiresAt > Date.now()),
          watch: state.watch,
          presence: getPresence(),
          notifications: state.notifications.filter(item => item.recipientEmail === email)
        });
      }
      publishPresence();
    } catch (error) {
      console.error('DuoPrivate history load failed:', error.message);
      socket.emit('app:error', { message: 'Your saved chat could not be loaded.' });
    }
  })();

  socket.on('profile:update', async profile => {
    const user = socket.data.user;
    if (!user) return;
    const name = String(profile?.name || '').trim().slice(0, 60);
    if (!name) return;
    const avatar = String(profile?.avatar || '');
    if (avatar && !/^\/(?:uploads|media)\/[\w.-]+$/.test(avatar)) return;
    if (findNameOwner(name, user.email)) {
      socket.emit('app:error', { message: 'That display name is already in use. Choose a different one.' });
      return;
    }
    try {
      if (supabaseEnabled) {
        const filter = new URLSearchParams({ email: `eq.${user.email}` });
        await supabaseRequest(`duo_profiles?${filter}`, {
          method: 'PATCH',
          body: { display_name: name, avatar_path: avatar }
        });
      }
      state.profiles[user.email] = { ...state.profiles[user.email], name, avatar };
      socket.data.user.name = name;
      if (!supabaseEnabled) persistState();
      publishPresence();
    } catch (error) {
      console.error('DuoPrivate profile update failed:', error.message);
      socket.emit('app:error', {
        message: error.status === 409
          ? 'That display name is already in use. Choose a different one.'
          : 'Your profile could not be saved.'
      });
    }
  });

  socket.on('chat:msg', async message => {
    const user = socket.data.user;
    if (!user || !message || typeof message !== 'object') return;
    const type = String(message.type || 'text');
    const url = String(message.url || '');
    if (!['text', 'image', 'video', 'audio'].includes(type)) return;
    if (url && !/^\/(?:uploads|media)\/[\w.-]+$/.test(url)) return;
    const text = String(message.text || '').slice(0, 10000);
    const fileName = String(message.fileName || '').slice(0, 180);
    if (!text && !url) return;
    let item;
    try {
      if (supabaseEnabled) {
        const mediaPath = url.startsWith('/media/') ? decodeURIComponent(url.slice('/media/'.length)) : '';
        const replyTo = message.replyTo && typeof message.replyTo === 'object' ? {
          id: String(message.replyTo.id || '').slice(0, 80),
          text: String(message.replyTo.text || '').slice(0, 500),
          sender: String(message.replyTo.sender || '').slice(0, 80)
        } : null;
        const query = new URLSearchParams({ select: 'id,sender_email,message_type,body,media_path,media_name,reply_to_id,reply_to_body,reply_to_sender,edited_at,view_once,viewed_by,created_at' });
        const rows = await supabaseRequest(`duo_messages?${query}`, {
          method: 'POST',
          body: { sender_email: user.email, message_type: type, body: text, media_path: mediaPath, media_name: fileName, reply_to_id: replyTo?.id || null, reply_to_body: replyTo?.text || null, reply_to_sender: replyTo?.sender || null, view_once: type === 'image' && Boolean(message.viewOnce), viewed_by: [] },
          prefer: 'return=representation'
        });
        item = mapCloudMessage(rows[0]);
      } else {
        item = { id: crypto.randomUUID(), type, text, url, fileName, replyTo: message.replyTo && typeof message.replyTo === 'object' ? { id: String(message.replyTo.id || ''), text: String(message.replyTo.text || '').slice(0,500), sender: String(message.replyTo.sender || '').slice(0,80) } : null, editedAt: null, viewOnce: type === 'image' && Boolean(message.viewOnce), viewedBy: [], user: { ...user }, at: Date.now() };
        state.chat.push(item);
        persistState();
      }
    } catch (error) {
      console.error('DuoPrivate message save failed:', error.message);
      socket.emit('app:error', { message: 'Your message could not be saved.' });
      return;
    }
    if (supabaseEnabled) state.chat.push(item);
    item.user = { email: user.email, name: user.name };
    if (!item.text && !item.url) return;
    io.emit('chat:msg', item);
    const recipient = Object.keys(state.profiles).find(memberEmail => memberEmail !== user.email && !isLegacyPlaceholder(memberEmail));
    if (recipient) {
      const body = item.text || (type === 'image' ? 'Sent a photo' : type === 'video' ? 'Sent a video' : type === 'audio' ? 'Sent a voice message' : 'New message');
      addNotification(recipient, user, 'message', body).catch(error => {
        console.error('DuoPrivate notification save failed:', error.message);
      });
    }
  });

  socket.on('chat:edit', async payload => {
    const user = socket.data.user;
    const id = String(payload?.id || '').slice(0, 80);
    const text = String(payload?.text || '').trim().slice(0, 10000);
    if (!user || !id || !text) return;
    const editedAt = new Date().toISOString();
    try {
      if (supabaseEnabled) {
        const filter = new URLSearchParams({
          id: 'eq.' + id,
          sender_email: 'eq.' + user.email,
          created_at: 'gte.' + new Date(Date.now() - 15 * 60 * 1000).toISOString()
        });
        const rows = await supabaseRequest('duo_messages?' + filter + '&select=id', {
          method: 'PATCH', body: { body: text, edited_at: editedAt }, prefer: 'return=representation'
        });
        if (!rows.length) {
          socket.emit('app:error', { message: 'This message can no longer be edited. Editing is available for 15 minutes after sending.' });
          return;
        }
      } else {
        const item = state.chat.find(message => message.id === id && message.user.email === user.email);
        if (!item || Date.now() - item.at > 15 * 60 * 1000) {
          socket.emit('app:error', { message: 'This message can no longer be edited. Editing is available for 15 minutes after sending.' });
          return;
        }
        item.text = text;
        item.editedAt = Date.parse(editedAt);
        persistState();
      }
      io.emit('chat:edited', { id, text, editedAt: Date.parse(editedAt), email: user.email });
    } catch (error) {
      console.error('DuoPrivate message edit failed:', error.message);
      socket.emit('app:error', { message: 'Your message could not be edited.' });
    }
  });

  socket.on('chat:delete', async payload => {
    const user = socket.data.user;
    const id = String(payload?.id || '').slice(0, 80);
    if (!user || !id) return;
    try {
      if (supabaseEnabled) {
        const filter = new URLSearchParams({ id: 'eq.' + id, sender_email: 'eq.' + user.email });
        const rows = await supabaseRequest('duo_messages?' + filter + '&select=id', { method: 'DELETE', prefer: 'return=representation' });
        if (!rows.length) {
          socket.emit('app:error', { message: 'Only the sender can delete this message.' });
          return;
        }
      } else {
        const index = state.chat.findIndex(message => message.id === id && message.user.email === user.email);
        if (index < 0) {
          socket.emit('app:error', { message: 'Only the sender can delete this message.' });
          return;
        }
        state.chat.splice(index, 1);
        persistState();
      }
      io.emit('chat:deleted', { id, email: user.email });
    } catch (error) {
      console.error('DuoPrivate message delete failed:', error.message);
      socket.emit('app:error', { message: 'This message could not be deleted.' });
    }
  });

  socket.on('status:create', async status => {
    const user = socket.data.user;
    if (!user || !status || !/^\/(?:uploads|media)\/[\w.-]+$/.test(String(status.url || ''))) return;
    const type = status.type === 'video' ? 'video' : 'image';
    const mediaPath = status.url.startsWith('/media/') ? decodeURIComponent(status.url.slice('/media/'.length)) : '';
    const item = { id: crypto.randomUUID(), type, url: status.url, caption: String(status.caption || '').slice(0, 500), at: Date.now(), expiresAt: Date.now() + 24 * 60 * 60 * 1000, user: { email: user.email, name: user.name } };
    try {
      if (supabaseEnabled) {
        if (!mediaPath) throw new Error('Cloud status media must be stored in Supabase.');
        const rows = await supabaseRequest('duo_statuses?select=id,created_at,expires_at', { method: 'POST', body: { owner_email: user.email, media_type: type, media_path: mediaPath, caption: item.caption }, prefer: 'return=representation' });
        if (rows[0]) { item.id = rows[0].id; item.at = Date.parse(rows[0].created_at); item.expiresAt = Date.parse(rows[0].expires_at); }
      }
      state.statuses = (state.statuses || []).filter(entry => entry.expiresAt > Date.now());
      state.statuses.unshift(item);
      if (!supabaseEnabled) persistState();
      io.emit('status:update', state.statuses);
    } catch (error) {
      console.error('DuoPrivate status save failed:', error.message);
      socket.emit('app:error', { message: 'Your status could not be saved. Check the Supabase status table.' });
    }
  });

  socket.on('call:start', call => {
    const user = socket.data.user;
    if (!user || !['voice_call', 'video_call'].includes(call?.kind)) return;
    const recipient = duoMembers.find(member => member.email !== user.email);
    if (!recipient) return;
    if (!online.get(recipient.email)?.size) {
      const callId = crypto.randomUUID();
      const timeout = setTimeout(() => activeCalls.delete(callId), 45000);
      activeCalls.set(callId, { callerEmail: user.email, recipientEmail: recipient.email, callerSocketId: socket.id, kind: call.kind, timeout });
      addNotification(recipient.email, user, call.kind, call.kind === 'voice_call' ? 'Incoming voice call' : 'Incoming video call').catch(error => console.error('Call push failed:', error.message));
      socket.emit('call:ringing', { callId, kind: call.kind, toName: recipient.name, waitingForPush: true });
      return;
    }
    const callId = crypto.randomUUID();
    const payload = {
      callId,
      kind: call.kind,
      fromEmail: user.email,
      fromName: user.name || 'Your person'
    };
    const timeout = setTimeout(() => {
      const pending = activeCalls.get(callId);
      if (!pending) return;
      activeCalls.delete(callId);
      io.to(`user:${pending.callerEmail}`).emit('call:missed', { callId });
      io.to(`user:${pending.recipientEmail}`).emit('call:ended', { callId });
    }, 45000);
    activeCalls.set(callId, {
      callerEmail: user.email,
      recipientEmail: recipient.email,
      callerSocketId: socket.id,
      kind: call.kind,
      timeout
    });
    io.to(`user:${recipient.email}`).emit('call:incoming', payload);
    socket.emit('call:ringing', { callId, kind: call.kind, toName: recipient.name });
  });

  socket.on('call:accept', data => {
    const user = socket.data.user;
    const callId = String(data?.callId || '');
    const pending = activeCalls.get(callId);
    if (!user || !pending || pending.recipientEmail !== user.email) return;
    clearTimeout(pending.timeout);
    activeCalls.delete(callId);
    const payload = { callId, kind: pending.kind };
    io.to(`user:${pending.callerEmail}`).emit('call:accepted', payload);
    io.to(`user:${pending.recipientEmail}`).emit('call:accepted', payload);
  });

  socket.on('call:decline', data => {
    const user = socket.data.user;
    const callId = String(data?.callId || '');
    const pending = activeCalls.get(callId);
    if (!user || !pending || pending.recipientEmail !== user.email) return;
    clearTimeout(pending.timeout);
    activeCalls.delete(callId);
    io.to(`user:${pending.callerEmail}`).emit('call:declined', { callId });
  });

  socket.on('call:cancel', data => {
    const user = socket.data.user;
    const callId = String(data?.callId || '');
    const pending = activeCalls.get(callId);
    if (!user || !pending || pending.callerEmail !== user.email) return;
    clearTimeout(pending.timeout);
    activeCalls.delete(callId);
    io.to(`user:${pending.recipientEmail}`).emit('call:ended', { callId });
  });

  socket.on('notifications:read', async () => {
    const userEmail = socket.data.user.email;
    if (supabaseEnabled) {
      try {
        const filter = new URLSearchParams({ recipient_email: `eq.${userEmail}`, read_at: 'is.null' });
        await supabaseRequest(`duo_notifications?${filter}`, {
          method: 'PATCH',
          body: { read_at: new Date().toISOString() }
        });
      } catch (error) {
        console.error('DuoPrivate notification update failed:', error.message);
        socket.emit('app:error', { message: 'Notifications could not be marked as read.' });
      }
      return;
    }
    let changed = false;
    for (const item of state.notifications) {
      if (item.recipientEmail === userEmail && !item.readAt) {
        item.readAt = Date.now();
        changed = true;
      }
    }
    if (changed) persistState();
  });

  socket.on('watch:load', async watch => {
    if (!socket.data.user || !watch || typeof watch.url !== 'string' || !['youtube', 'video', 'screen'].includes(watch.type)) return;
    state.watch = { ...watch, time: 0, playing: false, updatedAt: Date.now() };
    try {
      if (supabaseEnabled) {
        await supabaseRequest('duo_watch_state?on_conflict=id', {
          method: 'POST',
          body: { id: 1, media_url: watch.url, media_type: watch.type, position_seconds: 0, is_playing: false, updated_by: socket.data.user.email, updated_at: new Date().toISOString() },
          prefer: 'resolution=merge-duplicates,return=minimal'
        });
      } else {
        persistState();
      }
      io.emit('watch:load', state.watch);
    } catch (error) {
      console.error('DuoPrivate watch state save failed:', error.message);
      socket.emit('app:error', { message: 'Watch Together could not be saved.' });
    }
  });

  socket.on('watch:sync', async watch => {
    if (!socket.data.user || !watch || !Number.isFinite(Number(watch.time))) return;
    state.watch = { ...state.watch, ...watch, updatedAt: Date.now() };
    if (supabaseEnabled) {
      try {
        await supabaseRequest('duo_watch_state?on_conflict=id', {
          method: 'POST',
          body: {
            id: 1,
            media_url: state.watch.url || '',
            media_type: state.watch.type || 'youtube',
            position_seconds: Number(state.watch.time) || 0,
            is_playing: Boolean(state.watch.playing),
            updated_by: socket.data.user.email,
            updated_at: new Date().toISOString()
          },
          prefer: 'resolution=merge-duplicates,return=minimal'
        });
      } catch (error) {
        console.error('DuoPrivate watch sync save failed:', error.message);
        socket.emit('app:error', { message: 'Watch progress could not be saved.' });
        return;
      }
    } else {
      persistState();
    }
    socket.broadcast.emit('watch:sync', state.watch);
  });

  socket.on('watch:comment', async comment => {
    const user = socket.data.user;
    if (!user || !comment || typeof comment.text !== 'string' || !comment.text.trim()) return;
    let item = {
      id: crypto.randomUUID(),
      text: comment.text.trim().slice(0, 2000),
      videoTime: Math.max(0, Number(comment.videoTime) || 0),
      user: { ...user },
      at: Date.now()
    };
    if (supabaseEnabled) {
      try {
        const query = new URLSearchParams({ select: 'id,created_at' });
        const rows = await supabaseRequest(`duo_watch_comments?${query}`, {
          method: 'POST',
          body: { sender_email: user.email, body: item.text, video_seconds: item.videoTime },
          prefer: 'return=representation'
        });
        if (!rows[0]) throw new Error('Supabase did not return the saved comment.');
        item.id = rows[0].id;
        item.at = Date.parse(rows[0].created_at);
      } catch (error) {
        console.error('DuoPrivate watch comment save failed:', error.message);
        socket.emit('app:error', { message: 'Your watch comment could not be saved.' });
        return;
      }
    } else {
      state.comments.push(item);
      persistState();
    }
    if (supabaseEnabled) state.comments.push(item);
    io.emit('watch:comment', item);
  });

  socket.on('disconnect', () => {
    const email = socket.data.user?.email;
    if (!email || !online.has(email)) return;
    online.get(email).delete(socket.id);
    if (online.get(email).size === 0) {
      online.delete(email);
      state.profiles[email] = { ...state.profiles[email], lastSeen: Date.now() };
      if (supabaseEnabled) {
        const filter = new URLSearchParams({ email: `eq.${email}` });
        supabaseRequest(`duo_profiles?${filter}`, {
          method: 'PATCH',
          body: { last_seen_at: new Date().toISOString() }
        }).catch(error => console.error('DuoPrivate last-seen update failed:', error.message));
      } else {
        persistState();
      }
    }
    publishPresence();
  });
});

async function startServer() {
  if (supabaseEnabled) await refreshCloudProfiles();
  const port = process.env.PORT || process.env.DUO_PORT || 8090;
  server.listen(port, '0.0.0.0', () => {
    console.log(`DuoPrivate on ${port}`);
    if (duoMembers.length !== 2) console.warn('Configure both DuoPrivate member email/name pairs.');
    if (!supabaseEnabled) console.warn('Supabase is not configured; data is currently stored on this server only.');
    if (!allowedOrigins.length) console.warn('Set DUO_ALLOWED_ORIGINS to the Vercel app origin for cross-origin access.');
  });
}

startServer().catch(error => {
  console.error('DuoPrivate startup failed:', error.message);
  process.exitCode = 1;
});
