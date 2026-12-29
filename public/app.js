'use strict';
const $ = id => document.getElementById(id);
let MAX_UPLOAD_MB = 100;
let MAX_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
let me = { username: null, isAdmin: false };
let currentFilter = 'all';
let modalAction = null; // async (storagePath) => void

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = d => d ? new Date(d).toLocaleDateString('en-GB',
  { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const fmtDuration = sec => {
  if (sec == null) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
               : `${m}:${String(s).padStart(2, '0')}`;
};
const kindOf = v => v.kind || (v.duration_seconds == null ? null
  : (v.duration_seconds <= 60 ? 'short' : 'long'));
const jobKindBadge = job => {
  const label = job.video_kind === 'long' ? 'Long video needed'
    : job.video_kind === 'short' ? 'Short video needed' : 'Any length';
  return `<span class="status kind-${job.video_kind === 'long' ? 'long' : job.video_kind === 'short' ? 'short' : 'any'}">${label}</span>` +
    (job.target_duration ? ` <span class="muted">Target: ${esc(job.target_duration)}</span>` : '');
};
const statusLabel = s => ({ under_review: 'Under Review', approved: 'Approved',
  rejected: 'Rejected', open: 'Open', claimed: 'Claimed', completed: 'Completed' }[s] || s);

/* ---------- navigation ---------- */
function showPage(page) {
  if (!me.username && ['my', 'submit', 'support'].includes(page)) page = 'login';
  if (page === 'admin' && !me.isAdmin) page = 'showcase';
  document.querySelectorAll('.page').forEach(p => p.classList.add('hidden'));
  $('page-' + page).classList.remove('hidden');
  document.querySelectorAll('.navbtn').forEach(b =>
    b.classList.toggle('active', b.dataset.page === page));
  $('notifPanel').classList.add('hidden');
  if (page === 'showcase') loadShowcase();
  if (page === 'my') loadMy();
  if (page === 'jobs') loadJobs();
  if (page === 'support') loadSupport();
  if (page === 'admin') loadAdmin();
}
document.querySelectorAll('.navbtn').forEach(b =>
  b.addEventListener('click', () => showPage(b.dataset.page)));
$('brand').addEventListener('click', () => showPage('showcase'));
$('loginBtn').addEventListener('click', () => showPage('login'));

/* ---------- auth ---------- */
async function refreshMe() {
  me = await api('/api/me');
  $('whoami').textContent = me.username || '';
  $('logoutBtn').classList.toggle('hidden', !me.username);
  $('loginBtn').classList.toggle('hidden', !!me.username);
  $('bell').classList.toggle('hidden', !me.username || me.isAdmin);
  $('adminNav').classList.toggle('hidden', !me.isAdmin);
  $('demoBanner').classList.toggle('hidden', !me.demo);
  if (me.maxUploadMb) {
    MAX_UPLOAD_MB = me.maxUploadMb;
    MAX_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
    document.querySelectorAll('.max-size-hint').forEach(el =>
      el.textContent = `Short and long videos welcome. MP4/WebM, max ${MAX_UPLOAD_MB} MB.`);
  }
  if (me.username && !me.isAdmin) refreshNotifications();
  loadAnnouncements();
}
$('doLogin').addEventListener('click', async () => {
  $('loginError').textContent = '';
  const username = $('loginUsername').value.trim();
  try {
    const body = { username };
    const result = await api('/api/login', { method: 'POST', body });
    await refreshMe(); showPage(result.isAdmin ? 'admin' : 'showcase');
  } catch (e) { $('loginError').textContent = e.message; }
});
$('loginUsername').addEventListener('keydown', e => { if (e.key === 'Enter') $('doLogin').click(); });
$('logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  await refreshMe(); showPage('showcase');
});

/* ---------- notifications ---------- */
async function refreshNotifications() {
  const list = await api('/api/notifications').catch(() => []);
  const unread = list.filter(n => !n.is_read).length;
  $('bellBadge').textContent = unread;
  $('bellBadge').classList.toggle('hidden', unread === 0);
  $('notifPanel').innerHTML = list.length
    ? list.map(n => `<div class="notif-item ${n.is_read ? '' : 'unread'}" data-id="${n.id}" data-page="${esc(n.link_page)}">${esc(n.message)}<div class="muted">${fmtDate(n.created_at)}</div></div>`).join('')
    : '<div class="notif-item">No notifications.</div>';
  document.querySelectorAll('.notif-item[data-id]').forEach(el =>
    el.addEventListener('click', async () => {
      await api(`/api/notifications/${el.dataset.id}/read`, { method: 'POST' }).catch(() => {});
      await refreshNotifications();
      showPage(el.dataset.page || 'my'); // opens relevant page, badge cleared
    }));
}
$('bell').addEventListener('click', async () => {
  await refreshNotifications();
  $('notifPanel').classList.toggle('hidden');
});

/* ---------- video cards ---------- */
function videoCard(v, extra = '') {
  return `<div class="vcard">
    <video src="${esc(v.video_url || '')}" controls preload="metadata" playsinline></video>
    <div class="body">
      <div class="title">${esc(v.title || v.job_title || 'Video')}</div>
      <div class="meta">${v.owner_username ? 'by ' + esc(v.owner_username) + ' · ' : ''}${v.username ? 'by ' + esc(v.username) + ' · ' : ''}${fmtDate(v.created_at)}</div>
      ${v.status ? `<span class="status ${esc(v.status)}">${statusLabel(v.status)}</span>` : ''}
      ${kindOf(v) ? `<span class="status kind-${kindOf(v)}">${kindOf(v) === 'long' ? 'Long' : 'Short'}${v.duration_seconds != null ? ' · ' + fmtDuration(v.duration_seconds) : ''}</span>` : ''}
      ${v.status === 'rejected' && v.rejection_reason
        ? `<div class="reason"><strong>Rejection reason:</strong> ${esc(v.rejection_reason)}</div>` : ''}
      ${extra}
    </div></div>`;
}

/* ---------- showcase ---------- */
async function loadShowcase() {
  const videos = await api('/api/showcase').catch(() => []);
  $('showcaseGrid').innerHTML = videos.map(v => videoCard({ ...v, status: null })).join('');
  $('showcaseEmpty').classList.toggle('hidden', videos.length > 0);
}

/* ---------- my submissions ---------- */
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  currentFilter = t.dataset.filter; loadMy();
}));
async function loadMy() {
  const videos = await api(`/api/my/videos?filter=${currentFilter}`).catch(() => []);
  $('myGrid').innerHTML = videos.map(v => videoCard(v,
    v.status === 'rejected'
      ? `<div class="row"><button class="btn small" data-resubmit="${v.id}">Resubmit</button></div>` : ''
  )).join('');
  $('myEmpty').classList.toggle('hidden', videos.length > 0);
  document.querySelectorAll('[data-resubmit]').forEach(b =>
    b.addEventListener('click', () => openUploadModal('Resubmit Fixed Video', async (storagePath, durationSeconds) => {
      await api(`/api/videos/${b.dataset.resubmit}/resubmit`, { method: 'POST', body: { storagePath, durationSeconds } });
      loadMy();
    })));
}

/* ---------- upload helper (signed URL + progress) ---------- */
function validateFile(file) {
  if (!file) return 'Please choose a video file.';
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!['mp4', 'webm'].includes(ext) || !['video/mp4', 'video/webm'].includes(file.type)) {
    return 'Only MP4 or WebM video files are allowed.';
  }
  if (file.size > MAX_BYTES) return `File is too large. Maximum size is ${MAX_UPLOAD_MB} MB. Compress the video and try again.`;
  if (file.size === 0) return 'The file is empty.';
  return null;
}
// Read duration from file metadata. No duration limit — long videos welcome.
function readDuration(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    const done = value => { URL.revokeObjectURL(url); resolve(value); };
    video.preload = 'metadata';
    video.onloadedmetadata = () =>
      done(Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : null);
    video.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    video.src = url;
  });
}
async function uploadFile(file, onProgress) {
  const err = validateFile(file);
  if (err) throw new Error(err);
  const durationSeconds = await readDuration(file);
  const signed = await api('/api/uploads/sign', {
    method: 'POST',
    body: { filename: file.name, mimeType: file.type, size: file.size },
  });
  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', signed.uploadUrl);
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      // Surface storage size rejections clearly, never a raw failure.
      let serverMsg = '';
      try { serverMsg = JSON.parse(xhr.responseText).message || JSON.parse(xhr.responseText).error || ''; } catch {}
      if (xhr.status === 413 || /too large|payload|file size|exceeded/i.test(serverMsg)) {
        return reject(new Error(
          `Storage rejected this file as too large. Maximum size is ${MAX_UPLOAD_MB} MB ` +
          '(on the Supabase Free plan a single file is capped at 50 MB). ' +
          'Compress the video to a smaller size and try again.'));
      }
      reject(new Error(serverMsg || 'Upload failed. Please try again.'));
    };
    xhr.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
    if (signed.uploadMode === 'supabase-form') {
      const form = new FormData();
      form.append('cacheControl', '3600');
      form.append('', file);
      xhr.send(form);
    } else {
      xhr.setRequestHeader('Content-Type', file.type);
      xhr.send(file);
    }
  });
  onProgress(100);
  return { storagePath: signed.storagePath, durationSeconds };
}
function progressUI(wrapId, barId, textId) {
  return pct => {
    $(wrapId).classList.remove('hidden');
    $(barId).style.width = pct + '%';
    $(textId).textContent = pct + '%';
  };
}

/* ---------- submit page (single + bulk queue) ---------- */
let queue = []; // {id,file,title,status,progress,error}
let queueSeq = 0, submitting = false;
const dz = $('dropzone');
const titleFromFile = name => name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120) || 'Video';
$('chooseFile').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
dz.addEventListener('drop', e => {
  e.preventDefault(); dz.classList.remove('drag');
  addFiles(e.dataTransfer.files);
});
function addFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const file of files) {
    const err = validateFile(file);
    queue.push({ id: ++queueSeq, file, title: titleFromFile(file.name),
      status: err ? 'failed' : 'waiting', progress: 0, error: err || '' });
  }
  $('submitError').textContent = ''; $('submitSuccess').textContent = '';
  renderQueue();
}
function renderQueue() {
  const totalMb = queue.reduce((s, q) => s + q.file.size, 0) / 1024 / 1024;
  $('fileName').textContent = queue.length
    ? `${queue.length} file(s) selected (${totalMb.toFixed(1)} MB total)` : '';
  $('bulkQueue').innerHTML = queue.map(q => `
    <div class="queue-item" data-qid="${q.id}">
      <div class="queue-head">
        <span class="queue-name">${esc(q.file.name)}</span>
        <span class="muted">${(q.file.size / 1024 / 1024).toFixed(1)} MB</span>
        <span class="status ${q.status === 'done' ? 'approved' : q.status === 'failed' ? 'rejected' : 'under_review'}">${
          { waiting: 'Waiting', uploading: 'Uploading ' + q.progress + '%', done: 'Submitted ✓', failed: 'Failed' }[q.status]}</span>
        ${q.status === 'failed' && !validateFile(q.file) ? `<button class="btn small" data-retry="${q.id}">Retry</button>` : ''}
        ${!submitting && q.status !== 'done' ? `<button class="btn small ghost" data-remove="${q.id}">Remove</button>` : ''}
      </div>
      <div class="progress queue-progress"><div style="width:${q.status === 'done' ? 100 : q.progress}%"></div></div>
      ${q.error ? `<p class="error">${esc(q.error)}</p>` : ''}
    </div>`).join('');
  document.querySelectorAll('[data-retry]').forEach(b =>
    b.addEventListener('click', () => {
      const q = queue.find(x => x.id == b.dataset.retry);
      if (q) { q.status = 'waiting'; q.error = ''; q.progress = 0; renderQueue(); runQueue(); }
    }));
  document.querySelectorAll('[data-remove]').forEach(b =>
    b.addEventListener('click', () => {
      queue = queue.filter(x => x.id != b.dataset.remove); renderQueue();
    }));
  const failedRetryable = queue.some(q => q.status === 'failed' && !validateFile(q.file));
  $('retryFailed').classList.toggle('hidden', !failedRetryable || submitting);
  const done = queue.filter(q => q.status === 'done').length;
  if (queue.length) {
    $('progressWrap').classList.remove('hidden');
    const pct = Math.round((done / queue.length) * 100);
    $('progressBar').style.width = pct + '%';
    $('progressText').textContent = `${done}/${queue.length} submitted`;
  } else $('progressWrap').classList.add('hidden');
}
async function runQueue() {
  if (submitting) return;
  submitting = true; $('doSubmit').disabled = true; renderQueue();
  for (const q of queue) {
    if (q.status !== 'waiting') continue;
    q.status = 'uploading'; q.progress = 0; q.error = ''; renderQueue();
    try {
      const singleTitle = queue.length === 1 ? $('submitTitle').value.trim() : '';
      const { storagePath, durationSeconds } = await uploadFile(q.file, pct => {
        q.progress = pct; renderQueue();
      });
      await api('/api/videos', { method: 'POST',
        body: { title: singleTitle || q.title, storagePath, durationSeconds } });
      q.status = 'done'; q.progress = 100;
    } catch (e) {
      q.status = 'failed'; q.error = e.message;
    }
    renderQueue();
  }
  submitting = false; $('doSubmit').disabled = false;
  const done = queue.filter(q => q.status === 'done').length;
  const failed = queue.filter(q => q.status === 'failed').length;
  if (done) $('submitSuccess').textContent =
    `${done} video(s) submitted! Now Under Review.${failed ? ` ${failed} failed — retry below.` : ''}`;
  if (done && !failed) { queue = []; $('submitTitle').value = ''; }
  renderQueue();
}
$('doSubmit').addEventListener('click', () => {
  $('submitError').textContent = ''; $('submitSuccess').textContent = '';
  if (!queue.length) { $('submitError').textContent = 'Please choose at least one video file.'; return; }
  if (queue.length === 1 && !$('submitTitle').value.trim()) {
    $('submitError').textContent = 'Please enter a video title (or add more files for bulk — title comes from filename).';
    return;
  }
  runQueue();
});
$('retryFailed').addEventListener('click', () => {
  queue.forEach(q => { if (q.status === 'failed' && !validateFile(q.file)) {
    q.status = 'waiting'; q.error = ''; q.progress = 0; } });
  renderQueue(); runQueue();
});

/* ---------- upload modal (resubmit / job work) ---------- */
function openUploadModal(title, action) {
  $('modalTitle').textContent = title;
  $('modalError').textContent = '';
  $('modalFile').value = '';
  $('modalProgressWrap').classList.add('hidden');
  modalAction = action;
  $('uploadModal').classList.remove('hidden');
}
$('modalCancel').addEventListener('click', () => $('uploadModal').classList.add('hidden'));
$('modalUpload').addEventListener('click', async () => {
  $('modalError').textContent = '';
  const file = $('modalFile').files[0];
  const err = validateFile(file);
  if (err) { $('modalError').textContent = err; return; }
  $('modalUpload').disabled = true;
  try {
    const { storagePath, durationSeconds } = await uploadFile(file,
      progressUI('modalProgressWrap', 'modalProgressBar', 'modalProgressText'));
    await modalAction(storagePath, durationSeconds);
    $('uploadModal').classList.add('hidden');
  } catch (e) { $('modalError').textContent = e.message; }
  $('modalUpload').disabled = false;
});

/* ---------- jobs ---------- */
async function loadJobs() {
  const jobs = await api('/api/jobs').catch(() => []);
  $('jobsList').innerHTML = jobs.map(job => {
    const mine = me.username && job.claimed_by === me.username;
    const latest = job.latest_submission;
    let actions = '';
    if (job.status === 'open' && me.username && !me.isAdmin) {
      actions = `<button class="btn small" data-claim="${job.id}">Claim Job</button>`;
    } else if (job.status === 'open' && !me.username) {
      actions = '<span class="muted">Log in to claim this job.</span>';
    }
    if (mine && job.status === 'claimed') {
      actions += `<button class="btn small" data-jobwork="${job.id}">Upload Work</button>`;
    }
    if (mine && latest && latest.status === 'rejected' && job.status === 'claimed') {
      actions += `<div class="reason"><strong>Work rejected:</strong> ${esc(latest.rejection_reason || '')}<br>Fix it and upload again.</div>`;
    }
    if (mine && job.status === 'under_review') {
      actions += '<span class="muted">Your work is under review.</span>';
    }
    return `<div class="jobcard">
      <h3>${esc(job.title)}</h3>
      <span class="status ${esc(job.status)}">${statusLabel(job.status)}</span>
      ${jobKindBadge(job)}
      ${job.claimed_by ? `<span class="muted"> Claimed by ${esc(job.claimed_by)}</span>` : ''}
      <p class="desc">${esc(job.description)}</p>
      ${job.deadline ? `<p class="muted">Deadline: ${fmtDate(job.deadline)}</p>` : ''}
      <div class="row">${actions}</div>
    </div>`;
  }).join('');
  $('jobsEmpty').classList.toggle('hidden', jobs.length > 0);
  document.querySelectorAll('[data-claim]').forEach(b =>
    b.addEventListener('click', async () => {
      try { await api(`/api/jobs/${b.dataset.claim}/claim`, { method: 'POST' }); loadJobs(); }
      catch (e) { alert(e.message); loadJobs(); }
    }));
  document.querySelectorAll('[data-jobwork]').forEach(b =>
    b.addEventListener('click', () => openUploadModal('Upload Job Work', async (storagePath, durationSeconds) => {
      await api(`/api/jobs/${b.dataset.jobwork}/submit`, { method: 'POST', body: { storagePath, durationSeconds } });
      loadJobs();
    })));
}


/* ---------- support (messages + bug tickets to admin) ---------- */
const ticketStatusLabel = s => ({ open: 'Open', answered: 'Answered', closed: 'Closed' }[s] || s);
function ticketCard(ticket, isAdminView) {
  const msgs = (ticket.messages || []).map(m => `
    <div class="thread-msg ${m.is_admin ? 'from-admin' : ''}">
      <div class="meta"><strong>${m.is_admin ? 'Admin' : esc(m.sender)}</strong> · ${fmtDate(m.created_at)}</div>
      <div class="thread-body">${esc(m.body)}</div>
    </div>`).join('');
  const attachment = ticket.attachment_url
    ? `<p><a class="attach-link" href="${esc(ticket.attachment_url)}" target="_blank" rel="noopener">📎 ${esc(ticket.attachment_name || 'Attachment')}</a></p>` : '';
  const bugBits = [
    ticket.error_text ? `<div class="reason"><strong>Error:</strong><br>${esc(ticket.error_text)}</div>` : '',
    ticket.tried ? `<p class="desc"><strong>Tried:</strong> ${esc(ticket.tried)}</p>` : '',
  ].join('');
  const actions = isAdminView ? `
    <label>Reply to ${esc(ticket.username)}
      <textarea rows="3" data-admin-reply="${ticket.id}" placeholder="Write your reply..."></textarea>
    </label>
    <div class="row">
      <button class="btn small green" data-admin-reply-send="${ticket.id}">Send Reply</button>
      ${ticket.status !== 'closed'
        ? `<button class="btn small ghost" data-admin-close="${ticket.id}">Close</button>`
        : `<button class="btn small ghost" data-admin-reopen="${ticket.id}">Reopen</button>`}
    </div>` : `
    <label>Add a follow-up message
      <textarea rows="2" data-followup="${ticket.id}" placeholder="Write a follow-up..."></textarea>
    </label>
    <div class="row"><button class="btn small" data-followup-send="${ticket.id}">Send</button></div>`;
  return `<div class="jobcard ticket">
    <h3>${esc(ticket.title)}</h3>
    <span class="status ${ticket.status === 'closed' ? 'rejected' : ticket.status === 'answered' ? 'approved' : 'under_review'}">${ticketStatusLabel(ticket.status)}</span>
    <span class="status kind-any">${ticket.message_type === 'bug' ? 'Bug report' : 'General message'}</span>
    <span class="muted"> by ${esc(ticket.username)} · ${fmtDate(ticket.created_at)}</span>
    <p class="desc">${esc(ticket.description)}</p>
    ${bugBits}${attachment}
    <div class="thread">${msgs || '<p class="muted">No replies yet.</p>'}</div>
    ${actions}
  </div>`;
}
async function loadSupport() {
  const tickets = await api('/api/support/tickets').catch(() => []);
  $('myTickets').innerHTML = tickets.map(x => ticketCard(x, false)).join('');
  $('myTicketsEmpty').classList.toggle('hidden', tickets.length > 0);
  document.querySelectorAll('[data-followup-send]').forEach(b =>
    b.addEventListener('click', async () => {
      const area = document.querySelector(`[data-followup="${b.dataset.followupSend}"]`);
      if (!area.value.trim()) { area.focus(); return; }
      await api(`/api/support/tickets/${b.dataset.followupSend}/messages`,
        { method: 'POST', body: { body: area.value } });
      loadSupport();
    }));
}
$('supportType').addEventListener('change', () =>
  $('supportBugFields').classList.toggle('hidden', $('supportType').value !== 'bug'));
$('doSupportSend').addEventListener('click', async () => {
  $('supportError').textContent = ''; $('supportSuccess').textContent = '';
  const description = $('supportDesc').value.trim();
  if (!description) { $('supportError').textContent = 'Please write your message.'; return; }
  const file = $('supportFile').files[0];
  $('doSupportSend').disabled = true;
  try {
    let attachmentPath = null, attachmentName = null;
    if (file) {
      if (file.size > 20 * 1024 * 1024) throw new Error('Attachment is too large. Maximum size is 20 MB.');
      const signed = await api('/api/support/uploads/sign', {
        method: 'POST',
        body: { filename: file.name, mimeType: file.type || 'text/plain', size: file.size },
      });
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', signed.uploadUrl);
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
          ? resolve() : reject(new Error('Attachment upload failed. Maximum size is 20 MB — compress it and try again.'));
        xhr.onerror = () => reject(new Error('Attachment upload failed. Check your connection.'));
        if (signed.uploadMode === 'supabase-form') {
          const form = new FormData();
          form.append('cacheControl', '3600');
          form.append('', file);
          xhr.send(form);
        } else {
          xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
          xhr.send(file);
        }
      });
      attachmentPath = signed.storagePath;
      attachmentName = file.name;
    }
    await api('/api/support/tickets', {
      method: 'POST',
      body: {
        messageType: $('supportType').value,
        title: $('supportTitle').value,
        description,
        errorText: $('supportErrorText').value,
        tried: $('supportTried').value,
        attachmentPath, attachmentName,
      },
    });
    $('supportSuccess').textContent = 'Sent to admin. Replies will appear here.';
    $('supportTitle').value = ''; $('supportDesc').value = '';
    $('supportErrorText').value = ''; $('supportTried').value = '';
    $('supportFile').value = '';
    loadSupport();
  } catch (e) { $('supportError').textContent = e.message; }
  $('doSupportSend').disabled = false;
});
async function loadAdminSupport() {
  const data = await api('/api/admin/support').catch(() => null);
  if (!data) return;
  $('adminTickets').innerHTML = data.tickets.map(x => ticketCard(x, true)).join('');
  $('adminTicketsEmpty').classList.toggle('hidden', data.tickets.length > 0);
  const count = $('adminSupportCount');
  count.textContent = data.openCount + ' open';
  count.classList.toggle('hidden', data.openCount === 0);
  const badge = $('adminSupportBadge');
  badge.textContent = data.openCount;
  badge.classList.toggle('hidden', data.openCount === 0);
  document.querySelectorAll('[data-admin-reply-send]').forEach(b =>
    b.addEventListener('click', async () => {
      const area = document.querySelector(`[data-admin-reply="${b.dataset.adminReplySend}"]`);
      if (!area.value.trim()) { area.focus(); return; }
      await api(`/api/admin/support/${b.dataset.adminReplySend}/reply`,
        { method: 'POST', body: { body: area.value } });
      loadAdminSupport();
    }));
  document.querySelectorAll('[data-admin-close]').forEach(b =>
    b.addEventListener('click', async () => {
      await api(`/api/admin/support/${b.dataset.adminClose}/close`, { method: 'POST' });
      loadAdminSupport();
    }));
  document.querySelectorAll('[data-admin-reopen]').forEach(b =>
    b.addEventListener('click', async () => {
      await api(`/api/admin/support/${b.dataset.adminReopen}/reopen`, { method: 'POST' });
      loadAdminSupport();
    }));
}


/* ---------- announcements banner (all logged-in users, every page) ---------- */
function dismissedAnnouncements() {
  try { return JSON.parse(localStorage.getItem('dismissedAnnouncements_' + me.username) || '{}'); }
  catch { return {}; }
}
async function loadAnnouncements() {
  const bar = $('announcementBar');
  if (!me.username) { bar.innerHTML = ''; return; }
  const list = await api('/api/announcements').catch(() => []);
  const dismissed = dismissedAnnouncements();
  const visible = list.filter(a => dismissed[a.id] !== a.updated_at);
  bar.innerHTML = visible.map(a => `
    <div class="announcement">
      <div class="announcement-main">
        <strong>📢 ${esc(a.title)}</strong>
        <span class="announcement-date">${fmtDate(a.updated_at || a.created_at)}</span>
        <div class="announcement-body">${esc(a.body)}</div>
      </div>
      <button class="btn ghost small" data-dismiss-ann="${a.id}" data-ann-version="${esc(a.updated_at)}">Dismiss</button>
    </div>`).join('');
  document.querySelectorAll('[data-dismiss-ann]').forEach(b =>
    b.addEventListener('click', () => {
      const map = dismissedAnnouncements();
      map[b.dataset.dismissAnn] = b.dataset.annVersion; // edited version reappears
      localStorage.setItem('dismissedAnnouncements_' + me.username, JSON.stringify(map));
      loadAnnouncements();
    }));
}
async function loadAdminAnnouncements() {
  const list = await api('/api/admin/announcements').catch(() => []);
  $('adminAnnouncements').innerHTML = list.map(a => `
    <div class="jobcard ticket">
      <h3>${esc(a.title)}</h3>
      <span class="status ${a.is_active ? 'approved' : 'rejected'}">${a.is_active ? 'Active' : 'Inactive'}</span>
      <span class="muted"> ${fmtDate(a.updated_at || a.created_at)}</span>
      <p class="desc">${esc(a.body)}</p>
      <div class="row">
        <button class="btn small ghost" data-ann-edit="${a.id}">Edit</button>
        ${a.is_active
          ? `<button class="btn small" data-ann-toggle="${a.id}">Deactivate</button>`
          : `<button class="btn small green" data-ann-toggle="${a.id}">Reactivate</button>`}
        <button class="btn small ghost" data-ann-delete="${a.id}">Delete</button>
      </div>
    </div>`).join('');
  $('adminAnnouncementsEmpty').classList.toggle('hidden', list.length > 0);
  document.querySelectorAll('[data-ann-edit]').forEach(b =>
    b.addEventListener('click', async () => {
      const a = list.find(x => x.id === b.dataset.annEdit);
      const title = prompt('Announcement title:', a.title); if (title === null) return;
      const body = prompt('Announcement message:', a.body); if (body === null) return;
      await api(`/api/admin/announcements/${a.id}`, { method: 'PUT', body: { title, body } });
      loadAdminAnnouncements(); loadAnnouncements();
    }));
  document.querySelectorAll('[data-ann-toggle]').forEach(b =>
    b.addEventListener('click', async () => {
      await api(`/api/admin/announcements/${b.dataset.annToggle}/toggle`, { method: 'POST', body: {} });
      loadAdminAnnouncements(); loadAnnouncements();
    }));
  document.querySelectorAll('[data-ann-delete]').forEach(b =>
    b.addEventListener('click', async () => {
      if (!confirm('Delete this announcement permanently?')) return;
      await api(`/api/admin/announcements/${b.dataset.annDelete}`, { method: 'DELETE' });
      loadAdminAnnouncements(); loadAnnouncements();
    }));
}
$('doPostAnnouncement').addEventListener('click', async () => {
  $('annError').textContent = ''; $('annSuccess').textContent = '';
  try {
    await api('/api/admin/announcements', {
      method: 'POST',
      body: { title: $('annTitle').value, body: $('annBody').value },
    });
    $('annSuccess').textContent = 'Announcement posted. Every logged-in user sees it at the top.';
    $('annTitle').value = ''; $('annBody').value = '';
    loadAdminAnnouncements(); loadAnnouncements();
  } catch (e) { $('annError').textContent = e.message; }
});

/* ---------- admin ---------- */
async function loadAdmin() {
  loadAdminAnnouncements();
  loadAdminSupport();
  const data = await api('/api/admin/overview').catch(() => null);
  if (!data) return;
  const reviewButtons = (kind, v) => `<div class="review-actions">
      <button class="btn green review-btn" data-approve="${kind}:${v.id}">✓ Approve</button>
      <button class="btn review-btn" data-reject-toggle="${kind}:${v.id}">✕ Reject</button>
      <div class="reject-box hidden" id="reject-${kind}-${v.id}">
        <label>Rejection reason (required — shown to ${esc(v.owner_username || v.username || 'the user')})
          <textarea rows="3" placeholder="Write why this video is rejected..." data-reject-reason="${kind}:${v.id}"></textarea>
        </label>
        <p class="error" data-reject-error="${kind}:${v.id}"></p>
        <div class="row">
          <button class="btn" data-reject-confirm="${kind}:${v.id}" disabled>Confirm Reject</button>
          <button class="btn ghost" data-reject-cancel="${kind}:${v.id}">Cancel</button>
        </div>
      </div></div>`;
  $('adminPendingVideos').innerHTML =
    data.pendingVideos.map(v => videoCard(v, reviewButtons('video', v))).join('');
  $('adminPendingEmpty').classList.toggle('hidden', data.pendingVideos.length > 0);
  $('adminPendingJobs').innerHTML =
    data.pendingJobSubmissions.map(v => videoCard(v, reviewButtons('jobsub', v))).join('');
  $('adminPendingJobsEmpty').classList.toggle('hidden', data.pendingJobSubmissions.length > 0);
  $('adminApproved').innerHTML = data.approvedVideos.map(v => videoCard(v)).join('') ||
    '<p class="empty">No approved videos.</p>';
  $('adminRejected').innerHTML = data.rejectedVideos.map(v => videoCard(v)).join('') ||
    '<p class="empty">No rejected videos.</p>';
  $('adminJobs').innerHTML = data.jobs.map(job => `<div class="jobcard">
      <h3>${esc(job.title)}</h3>
      <span class="status ${esc(job.status)}">${statusLabel(job.status)}</span>
      ${jobKindBadge(job)}
      ${job.claimed_by ? `<span class="muted"> Claimed by ${esc(job.claimed_by)}</span>` : ''}
      <p class="desc">${esc(job.description)}</p>
      ${job.deadline ? `<p class="muted">Deadline: ${fmtDate(job.deadline)}</p>` : ''}
      <div class="row">
        <button class="btn small ghost" data-editjob="${job.id}">Edit</button>
        ${['claimed', 'under_review'].includes(job.status)
          ? `<button class="btn small ghost" data-reopen="${job.id}">Reopen</button>` : ''}
        <button class="btn small" data-deletejob="${job.id}">Delete</button>
      </div></div>`).join('') || '<p class="empty">No jobs yet.</p>';

  document.querySelectorAll('[data-approve]').forEach(b =>
    b.addEventListener('click', async () => {
      const [kind, id] = b.dataset.approve.split(':');
      await api(kind === 'video' ? `/api/admin/videos/${id}/approve`
        : `/api/admin/job-submissions/${id}/approve`, { method: 'POST' });
      loadAdmin();
    }));
  document.querySelectorAll('[data-reject-toggle]').forEach(b =>
    b.addEventListener('click', () => {
      const [kind, id] = b.dataset.rejectToggle.split(':');
      const box = $('reject-' + kind + '-' + id);
      box.classList.toggle('hidden');
      if (!box.classList.contains('hidden')) {
        box.querySelector('textarea').focus();
      }
    }));
  document.querySelectorAll('[data-reject-reason]').forEach(area =>
    area.addEventListener('input', () => {
      const key = area.dataset.rejectReason;
      document.querySelector(`[data-reject-confirm="${key}"]`).disabled = !area.value.trim();
      document.querySelector(`[data-reject-error="${key}"]`).textContent = '';
    }));
  document.querySelectorAll('[data-reject-cancel]').forEach(b =>
    b.addEventListener('click', () => {
      const [kind, id] = b.dataset.rejectCancel.split(':');
      $('reject-' + kind + '-' + id).classList.add('hidden');
    }));
  document.querySelectorAll('[data-reject-confirm]').forEach(b =>
    b.addEventListener('click', async () => {
      const [kind, id] = b.dataset.rejectConfirm.split(':');
      const area = document.querySelector(`[data-reject-reason="${kind}:${id}"]`);
      const reason = area.value.trim();
      if (!reason) {
        document.querySelector(`[data-reject-error="${kind}:${id}"]`).textContent =
          'A rejection reason is required.';
        area.focus();
        return;
      }
      b.disabled = true;
      try {
        await api(kind === 'video' ? `/api/admin/videos/${id}/reject`
          : `/api/admin/job-submissions/${id}/reject`, { method: 'POST', body: { reason } });
        loadAdmin();
      } catch (e) {
        document.querySelector(`[data-reject-error="${kind}:${id}"]`).textContent = e.message;
        b.disabled = false;
      }
    }));
  document.querySelectorAll('[data-reopen]').forEach(b =>
    b.addEventListener('click', async () => {
      await api(`/api/admin/jobs/${b.dataset.reopen}/reopen`, { method: 'POST' });
      loadAdmin();
    }));
  document.querySelectorAll('[data-deletejob]').forEach(b =>
    b.addEventListener('click', async () => {
      if (!confirm('Delete this job permanently?')) return;
      await api(`/api/admin/jobs/${b.dataset.deletejob}`, { method: 'DELETE' });
      loadAdmin();
    }));
  document.querySelectorAll('[data-editjob]').forEach(b =>
    b.addEventListener('click', async () => {
      const job = data.jobs.find(j => j.id === b.dataset.editjob);
      const title = prompt('Job title:', job.title); if (title === null) return;
      const description = prompt('Job description:', job.description); if (description === null) return;
      const deadline = prompt('Deadline (YYYY-MM-DD, blank for none):', job.deadline || '');
      if (deadline === null) return;
      const videoKind = prompt('Video length needed (any / short / long):', job.video_kind || 'any');
      if (videoKind === null) return;
      const targetDuration = prompt('Target duration (optional, e.g. 2-3 minutes):', job.target_duration || '');
      if (targetDuration === null) return;
      await api(`/api/admin/jobs/${job.id}`, {
        method: 'PUT',
        body: { title, description, deadline: deadline || null,
                video_kind: videoKind.trim().toLowerCase(), target_duration: targetDuration },
      });
      loadAdmin();
    }));
}
$('doPostJob').addEventListener('click', async () => {
  $('jobError').textContent = ''; $('jobSuccess').textContent = '';
  try {
    await api('/api/admin/jobs', {
      method: 'POST',
      body: { title: $('jobTitle').value, description: $('jobDesc').value,
              deadline: $('jobDeadline').value || null,
              video_kind: $('jobVideoKind').value,
              target_duration: $('jobTargetDuration').value },
    });
    $('jobSuccess').textContent = 'Job posted.';
    $('jobTitle').value = ''; $('jobDesc').value = ''; $('jobDeadline').value = '';
    $('jobVideoKind').value = 'any'; $('jobTargetDuration').value = '';
    loadAdmin();
  } catch (e) { $('jobError').textContent = e.message; }
});

/* ---------- start ---------- */
refreshMe().then(() => showPage('showcase'));
setInterval(() => { if (me.username && !me.isAdmin) refreshNotifications(); }, 30000);
setInterval(() => { if (me.username) loadAnnouncements(); }, 60000);
