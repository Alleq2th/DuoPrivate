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
}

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
  if (notify) socket.emit('call:start', {kind: kind === 'voice' ? 'voice_call' : 'video_call'});
  const fallbackCallUrl = new URL(location.origin);
  if (fallbackCallUrl.port === '8090') fallbackCallUrl.port = '8080';
  else fallbackCallUrl.hostname = fallbackCallUrl.hostname.replace(/-8090(?=\.|$)/, '-8080');
  const callUrl = new URL(duoConfig.callUrl || fallbackCallUrl.origin);
  callUrl.pathname = '/';
  callUrl.search = new URLSearchParams({
    room: 'duo-private-room',
    name: me?.name || 'Private',
    audio: '1',
    video: kind === 'voice' ? '0' : '1'
  }).toString();
  $('callFrame').src = callUrl.toString();
  show('callView');
}
$('closeCall').onclick = () => show('homeView');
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
$('statusCreateBtn').onclick = () => $('statusFile').click();
$('statusFile').onchange = async event => { const file=event.target.files[0]; if(!file)return; try { const uploaded=await sendFile(file,'status'); socket.emit('status:create',{url:uploaded.url,type:file.type.startsWith('video/')?'video':'image',caption:''}); event.target.value=''; show('statusView'); } catch(error){alert(error.message||'Status upload failed.');} };
$('closeStatusViewer').onclick = () => show('statusView');

function addChatMessage(m) {
  const mine = me && m.user?.email === me.email;
  const row = document.createElement('div');
  row.className = `chatBubble ${mine ? 'mine' : 'theirs'}`;
  const name = escapeHtml(m.user?.name || 'Private');
  if (m.type === 'image' && m.url && m.viewOnce && !mine && m.viewedBy?.includes(me?.email)) row.innerHTML = `<span class="chatName">${name}</span><span class="viewOnceSent">Photo already viewed</span>`;
  else if (m.type === 'image' && m.url && m.viewOnce && !mine) row.innerHTML = `<span class="chatName">${name}</span><button class="viewOnceOpen" type="button">Open photo once</button>`;
  else if (m.type === 'image' && m.url && m.viewOnce && mine) row.innerHTML = `<span class="chatName">${name}</span><span class="viewOnceSent">View-once photo sent</span>`;
  else if (m.type === 'image' && m.url) row.innerHTML = `<span class="chatName">${name}</span><img alt="Photo">`;
  else if (m.type === 'video' && m.url) row.innerHTML = `<span class="chatName">${name}</span><video controls playsinline></video>`;
  else if (m.type === 'audio' && m.url) row.innerHTML = `<span class="chatName">${name}</span><audio controls></audio>`;
  else row.innerHTML = `<span class="chatName">${name}</span>${escapeHtml(m.text || '')}`;
  if (m.url && m.viewOnce && !mine) {
    const openOnce=row.querySelector('.viewOnceOpen');
    openOnce.onclick=async()=>{openOnce.disabled=true;try{const img=document.createElement('img');img.alt='View-once photo';openOnce.replaceWith(img);await loadProtectedMedia(img,m.url);img.onclick=()=>{img.remove();const note=document.createElement('span');note.className='viewOnceSent';note.textContent='Photo viewed';row.insertBefore(note,row.querySelector('.chatTime'));};setTimeout(()=>{if(img.isConnected){img.remove();const note=document.createElement('span');note.className='viewOnceSent';note.textContent='Photo expired';row.insertBefore(note,row.querySelector('.chatTime'));}},10000);fetch(apiUrl(`/api/messages/${encodeURIComponent(m.id)}/view-once`),{method:'POST',headers:{Authorization:`Bearer ${authToken}`}}).catch(()=>{});}catch(error){openOnce.disabled=false;alert(error.message);}};
  }
  if (m.url && !(m.viewOnce && !mine)) {
    const mediaElement = row.querySelector('img, video, audio');
    if (mediaElement) {
      loadProtectedMedia(mediaElement, m.url).catch(error => {
        console.error('DuoPrivate message media load failed:', error);
        mediaElement.replaceWith(document.createTextNode('Media could not be loaded.'));
      });
    }
    const save = document.createElement('a');
    save.className = 'mediaDownload';
    save.href = '#';
    save.textContent = '⬇ Download / Save';
    save.onclick = async event => {
      event.preventDefault();
      try {
        const response = await fetch(apiUrl(m.url), {
          headers: { Authorization: `Bearer ${authToken}` }
        });
        if (!response.ok) throw new Error(`Download failed (${response.status}).`);
        const objectUrl = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = m.fileName || 'duoprivate-media';
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      } catch (error) {
        alert(error.message || 'Could not download this media.');
      }
    };
    if (!m.viewOnce) row.appendChild(save);
  }
  const sentAt = document.createElement('span');
  sentAt.className = 'chatTime';
  sentAt.textContent = m.at ? new Date(m.at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '';
  row.appendChild(sentAt);
  $('chatMessages').appendChild(row);
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
  $('contactPreview').textContent = m.type === 'image' ? (m.viewOnce ? 'View-once photo' : 'Photo')
    : m.type === 'video' ? 'Video'
      : m.type === 'audio' ? 'Voice message'
        : m.text || 'Message';
}

function sendChatText() {
  const text = $('chatInput').value.trim();
  if (!text) return;
  socket.emit('chat:msg', {type:'text', text});
  $('chatInput').value = '';
}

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
$('chatImageBtn').onclick = () => $('chatImage').click();
$('chatVideoBtn').onclick = () => $('chatVideo').click();
$('chatVideo').onchange = e => e.target.files[0] && sendFile(e.target.files[0], 'video').catch(error => alert(error.message));
$('chatImage').onchange = e => e.target.files[0] && sendFile(e.target.files[0], 'image').catch(error => alert(error.message));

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
    socket.emit('chat:msg', {type, url:uploaded.url, fileName:uploaded.fileName, viewOnce});
  } else if (type === 'audio') {
    socket.emit('chat:msg', {type, url:uploaded.url, fileName:uploaded.fileName});
  }
  return uploaded;
}

function stopVoiceTracks(){if(voiceStream){voiceStream.getTracks().forEach(track=>track.stop());voiceStream=null;}}
function resetVoiceRecorder(){clearInterval(recordingTimer);recordingTimer=null;recorder=null;voiceChunks=[];recordingSeconds=0;discardRecording=false;stopVoiceTracks();$('voiceRecorderPanel').classList.add('hidden');$('chatMicBtn').classList.remove('recordingActive');$('recordingTime').textContent='00:00';$('pauseRecording').textContent='Pause';}
$('chatMicBtn').onclick=async()=>{if(recorder)return;try{voiceStream=await navigator.mediaDevices.getUserMedia({audio:true});voiceChunks=[];recordingSeconds=0;discardRecording=false;recorder=new MediaRecorder(voiceStream);recorder.ondataavailable=e=>{if(e.data.size)voiceChunks.push(e.data);};recorder.onstop=async()=>{stopVoiceTracks();clearInterval(recordingTimer);recordingTimer=null;if(discardRecording){resetVoiceRecorder();return;}const blob=new Blob(voiceChunks,{type:recorder?.mimeType||'audio/webm'});try{await sendFile(new File([blob],'voice-note.webm',{type:blob.type}),'audio');}catch(error){alert(error.message||'Voice note could not be sent.');}resetVoiceRecorder();};recorder.start(250);$('voiceRecorderPanel').classList.remove('hidden');$('chatMicBtn').classList.add('recordingActive');$('recordingState').textContent='Recording voice note';$('pauseRecording').textContent='Pause';recordingTimer=setInterval(()=>{if(recorder?.state==='recording'){$('recordingTime').textContent=formatTime(++recordingSeconds);}},1000);}catch(error){alert('Microphone unavailable: '+error.message);resetVoiceRecorder();}};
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

function loadYouTube(id, startTime = 0) {
  $('playerBox').innerHTML = '<div id="ytPlayer"></div>';
  const start = () => {
    ytPlayer = new YT.Player('ytPlayer', {
      width:'100%', height:'100%', videoId:id,
      playerVars:{playsinline:1, start:Math.floor(startTime)},
      events:{onStateChange:onYouTubeStateChange}
    });
  };
  if (window.YT?.Player) start();
  else {
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.body.appendChild(tag);
    window.onYouTubeIframeAPIReady = start;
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
});
socket.on('presence:update', users => {
  presence = users;
  renderPartner();
});
socket.on('chat:msg', addChatMessage);
socket.on('status:update', items => { statuses=items||[]; renderStatuses(); });
socket.on('notification:new', receiveNotification);
socket.on('app:error', data => {
  $('activityToastText').textContent = data?.message || 'Something could not be saved.';
  $('activityToastAction').textContent = 'Dismiss';
  $('activityToastAction').onclick = () => $('activityToast').classList.add('hidden');
  $('activityToast').classList.remove('hidden');
});
socket.on('watch:comment', addComment);
socket.on('watch:load', watch => {
  suppressSync = true;
  if (watch.type === 'youtube') {
    const id = extractYouTubeId(watch.url);
    if (id) loadYouTube(id, watch.time || 0);
  } else if (watch.type === 'video') loadDirectVideo(watch.url, watch.time || 0);
  else if (watch.type === 'screen') {
    $('playerBox').innerHTML = '<div class="screenShareHelp"><b>Screen Share Mode</b><p>Start a call and turn on Screen Share. Use this for streaming and social platforms.</p></div>';
  }
  setTimeout(() => suppressSync = false, 600);
});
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
