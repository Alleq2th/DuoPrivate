const duoConfig = window.DUO_CONFIG || {};
const duoServerUrl = String(duoConfig.serverUrl || '').replace(/\/+$/, '');
const socket = duoServerUrl
  ? io(duoServerUrl, { autoConnect: false })
  : io({ autoConnect: false });
const $ = id => document.getElementById(id);
let me = null;
let authToken = '';
let presence = [];
let notifications = [];
let selectedAvatar = '';
let ytPlayer = null;
let videoEl = null;
let suppressSync = false;
let statuses = [];
let recorder = null;
let voiceStream = null;
let voiceChunks = [];
let recordingTimer = null;
let recordingSeconds = 0;
let discardRecording = false;
let replyToMessage = null;
let outgoingCallKind = null;
let outgoingCallId = null;
let incomingCall = null;

function apiUrl(path) {
  return new URL(path, duoServerUrl || location.origin).toString();
}

async function loadProtectedMedia(element, path) {
  const response = await fetch(apiUrl(path), {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  if (!response.ok) throw new Error(`Could not load media (${response.status}).`);
  const objectUrl = URL.createObjectURL(await response.blob());
  if (element.dataset.objectUrl) URL.revokeObjectURL(element.dataset.objectUrl);
  element.dataset.objectUrl = objectUrl;
  element.src = objectUrl;
}

function show(id) {
  ['loginView','homeView','statusView','callsView','statusViewer','notificationView','personView','profileView','chatView','callView','watchView'].forEach(name => $(name)?.classList.add('hidden'));
  $(id)?.classList.remove('hidden');
  document.querySelectorAll('.navItem').forEach(item => item.classList.toggle('active', item.dataset.view === id));
}

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = String(value ?? '');
  return span.innerHTML;
}

async function login() {
  const email = $('emailInput').value.trim().toLowerCase();
  const name = $('nameInput').value.trim();
  if (!email || !name) {
    $('loginError').textContent = 'Enter your registered email and username.';
    return;
  }
  try {
    const res = await fetch(apiUrl('/api/login'), {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({email, name})
    });
    const data = await res.json();
    if (!res.ok) {
      $('loginError').textContent = data.error || 'Login failed.';
      return;
    }
    me = data.user;
    authToken = data.token;
    localStorage.setItem('duoUser', JSON.stringify(me));
    localStorage.setItem('duoToken', authToken);
    socket.auth = { token: authToken };
    socket.connect();
    enterApp();
  } catch (error) {
    $('loginError').textContent = 'Could not connect. Check your connection and try again.';
    console.error('DuoPrivate login failed:', error);
  }
}

function enterApp() {
  const myProfile = presence.find(profile => profile.email === me.email);
  if (myProfile) {
    me.name = myProfile.name || me.name;
    me.avatar = myProfile.avatar || '';
  }
  selectedAvatar = me.avatar || '';
  $('profileName').value = me.name;
  setAvatar($('myAvatarPreview'), me.avatar, 'DP');
  renderPartner();
  show('homeView');
  setupPushNotifications().catch(error => console.error('DuoPrivate push setup failed:', error));
}

function urlBase64ToUint8Array(value) {
  const padding = '='.repeat((4 - value.length % 4) % 4);
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

async function setupPushNotifications() {
  const panel = $('pushSetupPanel');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    if ($('pushSetupText')) $('pushSetupText').textContent = 'This browser does not support background notifications. Open DuoPrivate in Chrome.';
    panel?.classList.remove('hidden');
    return;
  }
  if (Notification.permission === 'denied') {
    $('pushSetupText').textContent = 'Chrome is blocking notifications. Open the site settings for DuoPrivate, change Notifications to Allow, then reload this page.';
    $('enablePushNotifications').textContent = 'Try again';
    panel?.classList.remove('hidden');
    return;
  }
  if (Notification.permission === 'granted') {
    try {
      await registerPushSubscription();
      panel?.classList.add('hidden');
    } catch (error) {
      $('pushSetupText').textContent = 'Chrome permission is allowed, but DuoPrivate could not register this device: ' + error.message;
      $('enablePushNotifications').textContent = 'Retry setup';
      panel?.classList.remove('hidden');
      $('enablePushNotifications').onclick = enablePushNotifications;
    }
  } else {
    $('pushSetupText').textContent = 'Allow notifications so DuoPrivate can alert you about new messages, photos, videos, voice notes, and calls when the app is closed.';
    $('enablePushNotifications').textContent = 'Enable notifications';
    panel?.classList.remove('hidden');
    $('enablePushNotifications').onclick = enablePushNotifications;
  }
}

async function registerPushSubscription() {
  const keyResponse = await fetch(apiUrl('/api/push/public-key'), { cache: 'no-store' });
  const config = await keyResponse.json();
  if (!keyResponse.ok || !config.enabled || !config.publicKey) throw new Error('Server VAPID keys are missing or the new server deployment is not live.');
  const registration = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
  await registration.update();
  await navigator.serviceWorker.ready;
  const applicationServerKey = urlBase64ToUint8Array(config.publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    const existingKey = subscription.options?.applicationServerKey;
    const existingBytes = existingKey ? new Uint8Array(existingKey) : new Uint8Array();
    const sameKey = existingBytes.length === applicationServerKey.length && existingBytes.every((byte, index) => byte === applicationServerKey[index]);
    if (!sameKey) { await subscription.unsubscribe(); subscription = null; }
  }
  if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const response = await fetch(apiUrl('/api/push/subscribe'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + authToken }, body: JSON.stringify({ subscription: subscription.toJSON ? subscription.toJSON() : subscription }) });
  if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.error || 'Could not save this device subscription.'); }
  return subscription;
}

async function sendPushTest() {
  const button = $('enablePushNotifications');
  button.disabled = true;
  try {
    const response = await fetch(apiUrl('/api/push/test'), { method: 'POST', headers: { Authorization: 'Bearer ' + authToken } });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Test notification failed.');
    $('pushSetupText').textContent = 'Test sent. Check your notification shade, including while DuoPrivate is in the background.';
  } catch (error) { $('pushSetupText').textContent = error.message; }
  finally { button.disabled = false; }
}

async function enablePushNotifications() {
  const button = $('enablePushNotifications');
  button.disabled = true;
  try {
    if (Notification.permission === 'denied') throw new Error('Open Chrome site settings, allow Notifications for DuoPrivate, then reload.');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Notification permission was not granted.');
    await registerPushSubscription();
    $('pushSetupText').textContent = 'Notifications are enabled. Sending a test now…';
    $('enablePushNotifications').textContent = 'Send test notification';
    $('enablePushNotifications').onclick = sendPushTest;
    await sendPushTest();
  } catch (error) {
    $('pushSetupText').textContent = error.message;
  } finally { button.disabled = false; }
}
$('enablePushNotifications').onclick = enablePushNotifications;

$('enablePushNotifications').onclick = async () => {
  const button = $('enablePushNotifications');
  button.disabled = true;
  try {
    if (Notification.permission === 'denied') throw new Error('Open your browser site settings, allow Notifications for DuoPrivate, then reopen the app.');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Notification permission was not granted. You can enable it later in browser settings.');
    await registerPushSubscription();
    $('pushSetupPanel').classList.add('hidden');
    $('pushSetupText').textContent = 'Notifications are enabled on this device.';
  } catch (error) {
    $('pushSetupText').textContent = error.message;
  } finally { button.disabled = false; }
};

navigator.serviceWorker?.addEventListener('message', event => {
  if (event.data?.type === 'DUO_PUSH_OPEN') {
    if (event.data.kind === 'voice_call' || event.data.kind === 'video_call') show('homeView');
    else show('chatView');
  }
});

$('loginBtn').onclick = login;
$('emailInput').onkeydown = e => { if (e.key === 'Enter') login(); };
$('nameInput').onkeydown = e => { if (e.key === 'Enter') login(); };

try {
  const saved = JSON.parse(localStorage.getItem('duoUser') || 'null');
  authToken = localStorage.getItem('duoToken') || '';
  if (saved?.email) {
    me = saved;
    $('emailInput').value = saved.email;
    $('nameInput').value = saved.name || '';
  }
} catch {}

function partnerProfile() {
  return presence.find(profile => profile.email !== me?.email) || null;
}

function renderPartner() {
  const partner = partnerProfile();
  const name = partner?.name || 'Your person';
  $('contactName').textContent = name;
  $('chatName').textContent = name;
  $('personName').textContent = name;
  setAvatar($('partnerAvatar'), partner?.avatar, 'DP');
  setAvatar($('personAvatar'), partner?.avatar, 'DP');
  setAvatar($('chatAvatar'), partner?.avatar, 'DP');
  const status = partner?.online ? 'Online now' : formatLastSeen(partner?.lastSeen);
  $('partnerStatus').textContent = status;
  $('personStatus').textContent = status;
  $('chatPresence').textContent = status;
  $('partnerStatus').classList.toggle('onlineStatus', Boolean(partner?.online));
  $('personStatus').classList.toggle('onlineStatus', Boolean(partner?.online));
}

function setAvatar(element, url, fallback) {
  element.replaceChildren();
  if (!url) {
    element.textContent = fallback;
    return;
  }
  const image = document.createElement('img');
  image.alt = '';
  element.appendChild(image);
  if (url.startsWith('/')) {
    loadProtectedMedia(image, url).catch(error => {
      console.error('DuoPrivate avatar load failed:', error);
      image.remove();
      element.textContent = fallback;
    });
  }
}

function formatLastSeen(timestamp) {
  if (!timestamp) return 'Offline';
  return `Last seen ${new Date(timestamp).toLocaleString([], {dateStyle:'medium', timeStyle:'short'})}`;
}

function openCall(kind, notify = true) {
  if (notify) {
    outgoingCallKind = kind;
    outgoingCallId = null;
    $('outgoingCallType').textContent = kind === 'voice' ? 'Calling…' : 'Video calling…';
    $('outgoingCallName').textContent = partnerProfile()?.name || 'Your person';
    $('outgoingCallOverlay').classList.remove('hidden');
    socket.emit('call:start', {kind: kind === 'voice' ? 'voice_call' : 'video_call'});
    return;
  }

  const configuredCallUrl = String(duoConfig.callUrl || '').trim();
  if (!configuredCallUrl) {
    alert('MiroTalk is not configured. Check the call service URL.');
    return;
  }

  let callUrl;
  try {
    callUrl = new URL(configuredCallUrl);
    if (!['https:', 'http:'].includes(callUrl.protocol)) throw new Error('Invalid URL');
  } catch {
    alert('The MiroTalk service URL is invalid.');
    return;
  }

  callUrl.pathname = '/join';
  callUrl.search = new URLSearchParams({
    room: 'duoprivate-room-7f3c9a2e6b4d8f1c5a0e3b9d2c6f8a1e',
    name: me?.name || 'Private',
    audio: '1',
    video: kind === 'voice' ? '0' : '1'
  }).toString();

  const frame = $('callFrame');
  frame.allow = 'camera; microphone; speaker-selection; display-capture; fullscreen; clipboard-read; clipboard-write; web-share; autoplay; picture-in-picture; screen-wake-lock';
  frame.setAttribute('allowfullscreen', '');
  frame.title = 'DuoPrivate voice and video call';
  frame.src = callUrl.toString();
  show('callView');
}
$('closeCall').onclick = () => {
  $('callFrame').src = 'about:blank';
  show('homeView');
};
$('startCallFromWatch').onclick = () => openCall('video');
$('openPerson').onclick = () => show('personView');
$('closePerson').onclick = () => show('homeView');
$('personVoice').onclick = () => openCall('voice');
$('personVideo').onclick = () => openCall('video');
$('personMessage').onclick = () => show('chatView');
$('personWatch').onclick = () => show('watchView');
$('editProfile').onclick = () => show('profileView');
$('closeProfile').onclick = () => show('homeView');
$('chatVoiceCall').onclick = () => openCall('voice');
$('chatVideoCall').onclick = () => openCall('video');
$('notificationsButton').onclick = () => {
  show('notificationView');
  socket.emit('notifications:read');
  notifications = notifications.map(item => ({...item, readAt:item.readAt || Date.now()}));
  updateNotificationBadge();
  renderNotifications();
};
$('closeNotifications').onclick = () => show('homeView');
$('enableNotifications').onclick = async () => {
  if (!('Notification' in window)) {
    alert('This browser does not support notifications.');
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    $('enableNotifications').textContent = permission === 'granted' ? 'Enabled' : 'Not enabled';
  } catch (error) {
    alert('Could not enable notifications: ' + error.message);
  }
};

$('profilePhoto').onchange = event => {
  const file = event.target.files[0];
  if (file) sendFile(file, 'profile').then(uploaded => {
    selectedAvatar = uploaded.url;
    setAvatar($('myAvatarPreview'), selectedAvatar, 'DP');
  }).catch(error => {
    $('profileError').textContent = error.message || 'Photo upload failed.';
  });
};

$('saveProfile').onclick = () => {
  const name = $('profileName').value.trim();
  if (!name) {
    $('profileError').textContent = 'Enter a display name.';
    return;
  }
  me = { ...me, name, avatar: selectedAvatar || me.avatar || '' };
  localStorage.setItem('duoUser', JSON.stringify(me));
  socket.emit('profile:update', { name, avatar: me.avatar });
  $('profileError').textContent = '';
  show('homeView');
};

$('closeChat').onclick = () => show('homeView');
$('closeWatch').onclick = () => show('homeView');
document.querySelectorAll('.navItem').forEach(item => item.addEventListener('click', () => show(item.dataset.view)));
$('callsVoice').onclick = () => openCall('voice');
$('callsVideo').onclick = () => openCall('video');
$('acceptIncomingCall').onclick = () => {
  if (!incomingCall?.callId) return;
  socket.emit('call:accept', {callId: incomingCall.callId});
};
$('declineIncomingCall').onclick = () => {
  if (incomingCall?.callId) socket.emit('call:decline', {callId: incomingCall.callId});
  $('incomingCallOverlay').classList.add('hidden');
  incomingCall = null;
};
$('cancelOutgoingCall').onclick = () => {
  if (outgoingCallId) socket.emit('call:cancel', {callId: outgoingCallId});
  $('outgoingCallOverlay').classList.add('hidden');
  outgoingCallId = null;
  outgoingCallKind = null;
};
$('statusCreateBtn').onclick = () => $('statusFile').click();
$('statusFile').onchange = async event => { const file=event.target.files[0]; if(!file)return; try { const uploaded=await sendFile(file,'status'); socket.emit('status:create',{url:uploaded.url,type:file.type.startsWith('video/')?'video':'image',caption:''}); event.target.value=''; show('statusView'); } catch(error){alert(error.message||'Status upload failed.');} };
$('closeStatusViewer').onclick = () => show('statusView');

function addChatMessage(m) {
 const mine=me&&m.user?.email===me.email,row=document.createElement('div');row.className=`chatBubble ${mine?'mine':'theirs'}`;row.dataset.messageId=m.id||'';
 const name=document.createElement('span');name.className='chatName';name.textContent=m.user?.name||'Private';row.appendChild(name);
 if(m.replyTo){const q=document.createElement('div');q.className='replyQuote';const who=document.createElement('b');who.textContent=m.replyTo.sender||'Reply';const what=document.createElement('span');what.textContent=m.replyTo.text||'Message';q.append(who,what);row.appendChild(q);}
 const body=document.createElement('div');body.className='messageBody';
 if(m.type==='image'&&m.url&&m.viewOnce&&!mine&&m.viewedBy?.includes(me?.email)){body.textContent='Photo already viewed';body.className+=' viewOnceSent';}
 else if(m.type==='image'&&m.url&&m.viewOnce&&!mine){const open=document.createElement('button');open.type='button';open.className='viewOnceOpen';open.textContent='Open photo once';open.onclick=async()=>{open.disabled=true;try{const img=document.createElement('img');img.alt='View-once photo';open.replaceWith(img);await loadProtectedMedia(img,m.url);img.onclick=()=>body.textContent='Photo viewed';setTimeout(()=>{if(img.isConnected)body.textContent='Photo expired';},10000);fetch(apiUrl(`/api/messages/${encodeURIComponent(m.id)}/view-once`),{method:'POST',headers:{Authorization:`Bearer ${authToken}`}}).catch(()=>{});}catch(e){open.disabled=false;alert(e.message);}};body.appendChild(open);}
 else if(m.type==='image'&&m.url&&m.viewOnce&&mine){body.textContent='View-once photo sent';body.className+=' viewOnceSent';}
 else if(m.type==='image'&&m.url){const el=document.createElement('img');el.alt='Photo';body.appendChild(el);}
 else if(m.type==='video'&&m.url){const el=document.createElement('video');el.controls=true;el.playsInline=true;body.appendChild(el);}
 else if(m.type==='audio'&&m.url){const el=document.createElement('audio');el.controls=true;body.appendChild(el);}
 else body.textContent=m.text||'';
 row.appendChild(body);
 if(m.url&&!(m.viewOnce&&!mine)){const media=body.querySelector('img,video,audio');if(media)loadProtectedMedia(media,m.url).catch(()=>media.replaceWith(document.createTextNode('Media could not be loaded.')));if(!m.viewOnce){const save=document.createElement('a');save.className='mediaDownload';save.href='#';save.textContent='Download / Save';save.onclick=async e=>{e.preventDefault();try{const r=await fetch(apiUrl(m.url),{headers:{Authorization:`Bearer ${authToken}`}});if(!r.ok)throw Error('Download failed');const u=URL.createObjectURL(await r.blob()),a=document.createElement('a');a.href=u;a.download=m.fileName||'duoprivate-media';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);}catch(e){alert(e.message);}};row.appendChild(save);}}
 const time=document.createElement('span');time.className='chatTime';time.textContent=m.at?new Date(m.at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';if(m.editedAt)time.textContent+=' · edited';row.appendChild(time);
 if(mine&&m.type==='text'&&m.id&&Date.now()-Number(m.at||0)<=900000){const edit=document.createElement('button');edit.type='button';edit.className='messageEditButton';edit.textContent='Edit';edit.onclick=()=>{const v=prompt('Edit your message',m.text||'');if(v&&v.trim()&&v.trim()!==m.text)socket.emit('chat:edit',{id:m.id,text:v.trim()});};row.appendChild(edit);}
 row.addEventListener('click', event => {
   if (event.target.closest('button,a,video,audio,input')) return;
   if (!m.id) return;
   document.querySelectorAll('.messageActionMenu').forEach(menu => menu.remove());
   const menu = document.createElement('div'); menu.className = 'messageActionMenu';
   const reply = document.createElement('button'); reply.type = 'button'; reply.textContent = 'Reply'; reply.onclick = () => { setReplyTo(m); menu.remove(); };
   menu.appendChild(reply);
   if (mine) { const del = document.createElement('button'); del.type = 'button'; del.className = 'dangerAction'; del.textContent = 'Delete'; del.onclick = () => { if (confirm('Delete this message for both of you?')) socket.emit('chat:delete', { id: m.id }); menu.remove(); }; menu.appendChild(del); }
   row.appendChild(menu);
 });
 let p=null;row.addEventListener('pointerdown',e=>p={x:e.clientX,y:e.clientY});row.addEventListener('pointerup',e=>{if(!p)return;const dx=e.clientX-p.x,dy=e.clientY-p.y;p=null;if(dx>55&&Math.abs(dy)<45&&m.id)setReplyTo(m);});
 $('chatMessages').appendChild(row);$('chatMessages').scrollTop=$('chatMessages').scrollHeight;$('contactPreview').textContent=m.type==='image'?(m.viewOnce?'View-once photo':'Photo'):m.type==='video'?'Video':m.type==='audio'?'Voice message':m.text||'Message';
}
function setReplyTo(m){replyToMessage={id:m.id,text:m.text||(m.type==='image'?'Photo':m.type==='video'?'Video':m.type==='audio'?'Voice message':'Message'),sender:m.user?.name||'Private'};$('replyPreviewText').textContent=replyToMessage.text;$('replyPreviewSender').textContent='Replying to '+replyToMessage.sender;$('replyPreview').classList.remove('hidden');$('chatInput').focus();}
function clearReplyTo(){replyToMessage=null;$('replyPreview')?.classList.add('hidden');}
$('cancelReply').onclick=clearReplyTo;
function sendChatText(){const text=$('chatInput').value.trim();if(!text)return;socket.emit('chat:msg',{type:'text',text,replyTo:replyToMessage});$('chatInput').value='';clearReplyTo();}
function updateEditedMessage(d){const row=[...document.querySelectorAll('.chatBubble')].find(x=>x.dataset.messageId===d.id);if(!row)return;const body=row.querySelector('.messageBody');if(body)body.textContent=d.text;const time=row.querySelector('.chatTime');if(time&&!time.textContent.includes('edited'))time.textContent+=' · edited';row.querySelector('.messageEditButton')?.remove();}
socket.on('chat:edited',updateEditedMessage);
socket.on('chat:deleted', d => { const row=[...document.querySelectorAll('.chatBubble')].find(x=>x.dataset.messageId===d.id); row?.remove(); if(replyToMessage?.id===d.id) clearReplyTo(); });

function updateNotificationBadge() {
  const unread = notifications.filter(item => !item.readAt).length;
  const badge = $('notificationBadge');
  badge.textContent = unread > 99 ? '99+' : String(unread);
  badge.classList.toggle('hidden', unread === 0);
}

function renderNotifications() {
  const list = $('notificationsList');
  list.replaceChildren();
  if (!notifications.length) {
    const empty = document.createElement('p');
    empty.className = 'notificationEmpty';
    empty.textContent = 'You’re all caught up.';
    list.appendChild(empty);
    return;
  }
  notifications.forEach(item => {
    const button = document.createElement('button');
    button.className = `notificationItem ${item.readAt ? '' : 'unread'}`;
    const sender = escapeHtml(item.senderName || 'Your person');
    const label = item.kind === 'voice_call' ? 'Voice call'
      : item.kind === 'video_call' ? 'Video call'
        : 'Message';
    const body = escapeHtml(item.body || label);
    const time = new Date(item.at || Date.now()).toLocaleString([], {dateStyle:'short', timeStyle:'short'});
    button.innerHTML = `<span class="notificationIcon">${item.kind.includes('call') ? 'Call' : '▤'}</span><span class="notificationCopy"><b>${sender}</b><span>${body}</span><small>${label} · ${time}</small></span>`;
    button.onclick = () => {
      show('homeView');
      if (item.kind === 'voice_call' || item.kind === 'video_call') {
        openCall(item.kind === 'voice_call' ? 'voice' : 'video', false);
      } else {
        show('chatView');
      }
    };
    list.appendChild(button);
  });
}

function receiveNotification(item) {
  if (notifications.some(existing => existing.id === item.id)) return;
  notifications.unshift(item);
  updateNotificationBadge();
  renderNotifications();
  const isCall = item.kind === 'voice_call' || item.kind === 'video_call';
  $('activityToastText').textContent = isCall ? item.body : `New message from ${item.senderName || 'your person'}`;
  $('activityToastAction').textContent = isCall ? 'Answer' : 'Open';
  $('activityToastAction').onclick = () => {
    $('activityToast').classList.add('hidden');
    if (isCall) openCall(item.kind === 'voice_call' ? 'voice' : 'video', false);
    else show('chatView');
  };
  $('activityToast').classList.remove('hidden');
  $('activityToastClose').onclick = () => $('activityToast').classList.add('hidden');
  if (document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
    const alert = new Notification(item.senderName || 'DuoPrivate', {body:item.body || 'New activity'});
    alert.onclick = () => {
      window.focus();
      show('notificationView');
      renderNotifications();
    };
  }
}
$('chatSendBtn').onclick = sendChatText;
$('chatInput').onkeydown = e => { if (e.key === 'Enter') sendChatText(); };
$('chatImageBtn').onclick = () => $('mediaOptions').classList.remove('hidden');
$('chatVideoBtn').onclick = () => $('mediaOptions').classList.remove('hidden');
$('closeMediaOptions').onclick = () => $('mediaOptions').classList.add('hidden');
$('takePhotoOption').onclick = () => { $('mediaOptions').classList.add('hidden'); $('chatCameraPhoto').click(); };
$('recordVideoOption').onclick = () => { $('mediaOptions').classList.add('hidden'); $('chatCameraVideo').click(); };
$('choosePhotoOption').onclick = () => { $('mediaOptions').classList.add('hidden'); $('chatImage').click(); };
$('chooseVideoOption').onclick = () => { $('mediaOptions').classList.add('hidden'); $('chatVideo').click(); };
$('chatVideo').onchange = e => { if(e.target.files[0]) sendFile(e.target.files[0], 'video').catch(error => alert(error.message)); e.target.value=''; };
$('chatImage').onchange = e => { if(e.target.files[0]) sendFile(e.target.files[0], 'image').catch(error => alert(error.message)); e.target.value=''; };
$('chatCameraPhoto').onchange = e => { if(e.target.files[0]) sendFile(e.target.files[0], 'image').catch(error => alert(error.message)); e.target.value=''; };
$('chatCameraVideo').onchange = e => { if(e.target.files[0]) sendFile(e.target.files[0], 'video').catch(error => alert(error.message)); e.target.value=''; };

async function sendFile(file, type) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const res = await fetch(apiUrl('/api/upload'), {
    method:'POST',
    headers:{'Content-Type':'application/json', 'Authorization':`Bearer ${authToken}`},
    body: JSON.stringify({dataUrl, fileName:file.name})
  });
  const uploaded = await res.json();
  if (!res.ok) throw new Error(uploaded.error || 'Upload failed');
  if (type === 'image' || type === 'video') {
    const viewOnce = type === 'image' && $('viewOnceToggle')?.checked;
    if (type === 'image' && $('viewOnceToggle')) $('viewOnceToggle').checked = false;
    socket.emit('chat:msg', {type, url:uploaded.url, fileName:uploaded.fileName, viewOnce, replyTo: replyToMessage});
    clearReplyTo();
  } else if (type === 'audio') {
    socket.emit('chat:msg', {type, url:uploaded.url, fileName:uploaded.fileName, replyTo: replyToMessage});
    clearReplyTo();
  }
  return uploaded;
}

function stopVoiceTracks(){if(voiceStream){voiceStream.getTracks().forEach(track=>track.stop());voiceStream=null;}}
function resetVoiceRecorder(){clearInterval(recordingTimer);recordingTimer=null;recorder=null;voiceChunks=[];recordingSeconds=0;discardRecording=false;stopVoiceTracks();$('voiceRecorderPanel').classList.add('hidden');$('chatMicBtn').classList.remove('recordingActive');$('recordingTime').textContent='00:00';$('pauseRecording').textContent='Pause';}
$('chatMicBtn').onclick=async()=>{if(recorder)return;try{voiceStream=await navigator.mediaDevices.getUserMedia({audio:true});voiceChunks=[];recordingSeconds=0;discardRecording=false;recorder=new MediaRecorder(voiceStream);recorder.ondataavailable=e=>{if(e.data.size)voiceChunks.push(e.data);};recorder.onstop=async()=>{stopVoiceTracks();clearInterval(recordingTimer);recordingTimer=null;if(discardRecording){resetVoiceRecorder();return;}const mime=recorder?.mimeType||voiceChunks[0]?.type||'audio/webm';const blob=new Blob(voiceChunks,{type:mime});const ext=mime.includes('mp4')?'m4a':mime.includes('ogg')?'ogg':mime.includes('wav')?'wav':'webm';try{await sendFile(new File([blob],`voice-note.${ext}`,{type:mime}),'audio');}catch(error){alert(error.message||'Voice note could not be sent.');}resetVoiceRecorder();};recorder.start(250);$('voiceRecorderPanel').classList.remove('hidden');$('chatMicBtn').classList.add('recordingActive');$('recordingState').textContent='Recording voice note';$('pauseRecording').textContent='Pause';recordingTimer=setInterval(()=>{if(recorder?.state==='recording'){$('recordingTime').textContent=formatTime(++recordingSeconds);}},1000);}catch(error){alert('Microphone unavailable: '+error.message);resetVoiceRecorder();}};
$('pauseRecording').onclick=()=>{if(!recorder)return;if(recorder.state==='recording'){recorder.pause();$('pauseRecording').textContent='Resume';$('recordingState').textContent='Recording paused';}else if(recorder.state==='paused'){recorder.resume();$('pauseRecording').textContent='Pause';$('recordingState').textContent='Recording voice note';}};
$('deleteRecording').onclick=()=>{if(!recorder)return;discardRecording=true;recorder.stop();};
$('sendRecording').onclick=()=>{if(recorder&&recorder.state!=='inactive')recorder.stop();};

function renderStatuses(){
 const list=$('statusList');if(!list)return;list.replaceChildren();
 const active=statuses.filter(item=>new Date(item.expiresAt||item.expires_at||Date.now()+1).getTime()>Date.now()).sort((a,b)=>(b.at||0)-(a.at||0));
 if(!active.length){const p=document.createElement('p');p.className='emptyState';p.textContent='No status updates yet.';list.appendChild(p);return;}
 active.forEach(item=>{const btn=document.createElement('button');btn.className='statusItem';const thumb=document.createElement(item.type==='video'?'span':'img');thumb.className='statusThumb'+(item.type==='video'?' videoThumb':'');if(item.type==='video')thumb.textContent='▷';btn.appendChild(thumb);const copy=document.createElement('span');const title=document.createElement('b');title.textContent=item.user?.email===me?.email?'My status':item.user?.name||'Your person';const time=document.createElement('small');time.textContent=new Date(item.at||Date.now()).toLocaleString([],{dateStyle:'medium',timeStyle:'short'});copy.append(title,time);btn.appendChild(copy);if(item.type!=='video'&&item.url)loadProtectedMedia(thumb,item.url).catch(()=>{});btn.onclick=()=>openStatus(item);list.appendChild(btn);});
}
function openStatus(item){const host=$('statusViewerMedia');host.replaceChildren();const media=document.createElement(item.type==='video'?'video':'img');if(item.type==='video'){media.controls=true;media.autoplay=true;media.playsInline=true;}else media.alt='Status update';host.appendChild(media);loadProtectedMedia(media,item.url).catch(()=>{media.replaceWith(document.createTextNode('This status is unavailable.'));});$('statusViewerCaption').textContent=item.caption||'';show('statusViewer');}
$('closeStatusViewer').onclick=()=>show('statusView');
function extractYouTubeId(url) {
  const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/);
  return match ? match[1] : null;
}

let youtubeApiLoading = false;
let pendingYouTubeStart = null;

function loadYouTube(id, startTime = 0, shouldPlay = false) {
  pendingYouTubeStart = () => {
    $('playerBox').innerHTML = '<div id="ytPlayer"></div>';
    ytPlayer = new YT.Player('ytPlayer', {
      width:'100%', height:'100%', videoId:id,
      playerVars:{playsinline:1, start:Math.floor(startTime), rel:0},
      events:{
        onReady: event => {
          if (shouldPlay) event.target.playVideo();
        },
        onStateChange:onYouTubeStateChange,
        onError: event => {
          $('playerBox').innerHTML = '<p class="muted">This YouTube video cannot be embedded. Try another video.</p>';
          console.error('YouTube player error:', event.data);
        }
      }
    });
  };

  if (window.YT?.Player) {
    pendingYouTubeStart();
    return;
  }
  if (youtubeApiLoading) return;
  youtubeApiLoading = true;
  window.onYouTubeIframeAPIReady = () => {
    youtubeApiLoading = false;
    pendingYouTubeStart?.();
  };
  if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => {
      youtubeApiLoading = false;
      $('playerBox').innerHTML = '<p class="muted">YouTube player could not load. Check your connection and try again.</p>';
    };
    document.head.appendChild(tag);
  }
}

function onYouTubeStateChange(event) {
  if (suppressSync || !ytPlayer) return;
  if (event.data === YT.PlayerState.PLAYING) socket.emit('watch:sync', {time:ytPlayer.getCurrentTime(), playing:true});
  if (event.data === YT.PlayerState.PAUSED) socket.emit('watch:sync', {time:ytPlayer.getCurrentTime(), playing:false});
}

function loadDirectVideo(url, startTime = 0) {
  $('playerBox').innerHTML = `<video id="directVideo" controls playsinline src="${escapeHtml(url)}"></video>`;
  videoEl = $('directVideo');
  videoEl.currentTime = startTime;
  videoEl.onplay = () => !suppressSync && socket.emit('watch:sync', {time:videoEl.currentTime, playing:true});
  videoEl.onpause = () => !suppressSync && socket.emit('watch:sync', {time:videoEl.currentTime, playing:false});
  videoEl.onseeked = () => !suppressSync && socket.emit('watch:sync', {time:videoEl.currentTime, playing:!videoEl.paused});
}

$('loadWatchBtn').onclick = () => {
  const type = $('watchType').value;
  const url = $('watchUrl').value.trim();
  if (type === 'screen') {
    socket.emit('watch:load', {url:'', type});
    return;
  }
  if (url) socket.emit('watch:load', {url, type});
};

$('syncPlayPause').onclick = () => {
  if (ytPlayer?.getPlayerState) {
    const playing = ytPlayer.getPlayerState() === YT.PlayerState.PLAYING;
    if (playing) ytPlayer.pauseVideo(); else ytPlayer.playVideo();
    socket.emit('watch:sync', {time:ytPlayer.getCurrentTime(), playing:!playing});
  } else if (videoEl) {
    if (videoEl.paused) videoEl.play(); else videoEl.pause();
  }
};
$('syncSendTime').onclick = () => {
  const time = ytPlayer?.getCurrentTime?.() ?? videoEl?.currentTime ?? 0;
  socket.emit('watch:sync', {time, playing:true});
};
$('toggleComments').onclick = () => {
  const drawer = $('commentsDrawer');
  drawer.style.display = drawer.style.display === 'none' ? 'flex' : 'none';
};

function currentVideoTime() {
  return Math.floor(ytPlayer?.getCurrentTime?.() ?? videoEl?.currentTime ?? 0);
}
function formatTime(time) {
  time = Math.floor(time || 0);
  return `${String(Math.floor(time/60)).padStart(2,'0')}:${String(time%60).padStart(2,'0')}`;
}
function addComment(comment) {
  $('commentsList').querySelector('.commentsEmpty')?.remove();
  const row = document.createElement('div');
  row.className = 'commentItem';
  row.innerHTML = `<span class="commentTime">[${formatTime(comment.videoTime)}]</span> <b>${escapeHtml(comment.user?.name || 'Private')}:</b> ${escapeHtml(comment.text || '')}`;
  $('commentsList').appendChild(row);
  $('commentsList').scrollTop = $('commentsList').scrollHeight;
  $('commentCount').textContent = $('commentsList').children.length;
}
function sendComment() {
  const text = $('commentInput').value.trim();
  if (!text) return;
  socket.emit('watch:comment', {text, videoTime:currentVideoTime()});
  $('commentInput').value = '';
}
$('sendCommentBtn').onclick = sendComment;
$('commentInput').onkeydown = e => { if (e.key === 'Enter') sendComment(); };

socket.on('init', data => {
  $('chatMessages').innerHTML = '';
  $('commentsList').innerHTML = '';
  statuses = data.statuses || [];
  renderStatuses();
  presence = data.presence || [];
  notifications = data.notifications || [];
  updateNotificationBadge();
  renderPartner();
  renderNotifications();
  (data.chat || []).forEach(addChatMessage);
  (data.comments || []).forEach(addComment);
  if (data.watch) renderWatchState(data.watch, true);
});
socket.on('presence:update', users => {
  presence = users;
  renderPartner();
});
socket.on('chat:msg', addChatMessage);
socket.on('status:update', items => { statuses=items||[]; renderStatuses(); });
socket.on('notification:new', receiveNotification);
socket.on('call:ringing', data => {
  outgoingCallId = data.callId;
  $('outgoingCallType').textContent = outgoingCallKind === 'voice' ? 'Calling…' : 'Video calling…';
});
socket.on('call:incoming', data => {
  incomingCall = data;
  $('incomingCallType').textContent = data.kind === 'voice_call' ? 'Incoming voice call' : 'Incoming video call';
  $('incomingCallName').textContent = data.fromName || 'Your person';
  $('incomingCallOverlay').classList.remove('hidden');
});
socket.on('call:accepted', data => {
  $('incomingCallOverlay').classList.add('hidden');
  $('outgoingCallOverlay').classList.add('hidden');
  const kind = data.kind === 'voice_call' ? 'voice' : 'video';
  outgoingCallId = null;
  incomingCall = null;
  openCall(kind, false);
});
socket.on('call:declined', () => {
  $('outgoingCallOverlay').classList.add('hidden');
  outgoingCallId = null;
  alert('Your call was declined.');
});
socket.on('call:missed', () => {
  $('outgoingCallOverlay').classList.add('hidden');
  outgoingCallId = null;
  alert('No answer. Try again later.');
});
socket.on('call:unavailable', data => {
  $('outgoingCallOverlay').classList.add('hidden');
  outgoingCallId = null;
  alert(data.message || 'They are not online right now.');
});
socket.on('call:ended', () => {
  $('incomingCallOverlay').classList.add('hidden');
  incomingCall = null;
});
socket.on('app:error', data => {
  $('activityToastText').textContent = data?.message || 'Something could not be saved.';
  $('activityToastAction').textContent = 'Dismiss';
  $('activityToastAction').onclick = () => $('activityToast').classList.add('hidden');
  $('activityToast').classList.remove('hidden');
});
socket.on('watch:comment', addComment);
function renderWatchState(watch, fromInitialLoad = false) {
  if (!watch) return;
  $('watchType').value = watch.type || 'youtube';
  $('watchUrl').value = watch.url || '';
  $('syncTime').textContent = formatTime(watch.time || 0);

  if (!watch.url && watch.type !== 'screen') {
    ytPlayer = null;
    videoEl = null;
    $('playerBox').innerHTML = '<p class="muted">Paste a YouTube link and press Load. The same video will appear for both of you.</p>';
    return;
  }

  suppressSync = true;
  if (watch.type === 'youtube') {
    const id = extractYouTubeId(watch.url || '');
    if (!id) {
      $('playerBox').innerHTML = '<p class="muted">That YouTube link is not valid. Paste a standard YouTube video link.</p>';
    } else {
      loadYouTube(id, watch.time || 0, Boolean(watch.playing));
    }
  } else if (watch.type === 'video') {
    loadDirectVideo(watch.url, watch.time || 0);
    if (watch.playing) videoEl.play().catch(() => {});
  } else if (watch.type === 'screen') {
    $('playerBox').innerHTML = '<div class="screenShareHelp"><b>Screen Share Mode</b><p>Start a call and turn on Screen Share. Use this for streaming and social platforms.</p></div>';
  }
  setTimeout(() => suppressSync = false, fromInitialLoad ? 1500 : 800);
}

socket.on('watch:load', watch => renderWatchState(watch));
socket.on('watch:sync', watch => {
  $('syncTime').textContent = formatTime(watch.time);
  suppressSync = true;
  if (ytPlayer?.seekTo) {
    ytPlayer.seekTo(watch.time, true);
    if (watch.playing) ytPlayer.playVideo(); else ytPlayer.pauseVideo();
  } else if (videoEl) {
    videoEl.currentTime = watch.time;
    if (watch.playing) videoEl.play().catch(() => {}); else videoEl.pause();
  }
  setTimeout(() => suppressSync = false, 400);
});

socket.on('connect_error', error => {
  if (error.message === 'Unauthorized') {
    localStorage.removeItem('duoToken');
    authToken = '';
    me = null;
    $('loginError').textContent = 'Your sign-in expired. Enter your registered email and username again.';
    show('loginView');
  } else {
    $('loginError').textContent = 'Unable to connect right now. Try again.';
    console.error('DuoPrivate connection failed:', error);
  }
});

if (me && authToken) {
  socket.auth = { token: authToken };
  socket.connect();
  enterApp();
}
