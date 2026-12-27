'use strict';
/*
 * Video Submissions server.
 * - All Supabase access is server-side with SUPABASE_SERVICE_ROLE_KEY.
 *   The service key never reaches the browser or the repo.
 * - RLS is enabled with no anon/authenticated policies (see supabase/schema.sql),
 *   so direct browser access to Supabase tables/storage is denied.
 * - DEMO_MODE=true swaps Supabase for an in-memory store (local testing only).
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { DemoStore, SupabaseStore } = require('./src/stores');

const DEFAULT_MAX_UPLOAD_MB = 100;
const MAX_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024; // default; MAX_UPLOAD_MB overrides
const ALLOWED = { '.mp4': 'video/mp4', '.webm': 'video/webm' };
const SUPPORT_ALLOWED = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.txt': 'text/plain', '.log': 'text/plain',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};
const SUPPORT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,24}$/;

function loadConfig(env = process.env) {
  const demo = String(env.DEMO_MODE || '').toLowerCase() === 'true';
  const cfg = {
    demo,
    port: Number(env.PORT || 3000),
    supabaseUrl: env.SUPABASE_URL || '',
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || '',
    adminPin: env.ADMIN_PIN || '',
    sessionSecret: env.SESSION_SECRET || '',
    maxUploadMb: Number(env.MAX_UPLOAD_MB || DEFAULT_MAX_UPLOAD_MB),
  };
  if (!Number.isFinite(cfg.maxUploadMb) || cfg.maxUploadMb <= 0) {
    throw new Error('MAX_UPLOAD_MB must be a positive number (megabytes).');
  }
  cfg.maxBytes = Math.floor(cfg.maxUploadMb * 1024 * 1024);
  if (demo) {
    cfg.adminPin = cfg.adminPin || 'demo-admin-pin';
    cfg.sessionSecret = cfg.sessionSecret || 'demo-session-secret-change-me';
    return cfg;
  }
  const missing = [];
  if (!cfg.supabaseUrl) missing.push('SUPABASE_URL');
  if (!cfg.serviceRoleKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!cfg.adminPin) missing.push('ADMIN_PIN');
  if (!cfg.sessionSecret) missing.push('SESSION_SECRET');
  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
      'Set them on your host (see README.md), or set DEMO_MODE=true for local testing only.');
  }
  return cfg;
}

/* ---------- signed session cookie (HMAC, httpOnly) ---------- */
function signSession(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readSession(req, secret) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!match) return null;
  const [body, sig] = decodeURIComponent(match[1]).split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.username || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}
function setSessionCookie(res, payload, secret) {
  const value = signSession({ ...payload, exp: Date.now() + 30 * 24 * 3600 * 1000 }, secret);
  res.setHeader('Set-Cookie',
    `session=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}`);
}

const asyncH = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const cleanTitle = t => String(t || '').trim().slice(0, 120);
// No duration limit: short and long videos are both welcome.
const cleanDuration = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};
const videoKind = durationSeconds =>
  durationSeconds == null ? null : (durationSeconds <= 60 ? 'short' : 'long');

function validateUploadMeta({ filename, mimeType, size }, maxBytes = MAX_BYTES) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ALLOWED[ext]) return 'Only MP4 or WebM video files are allowed.';
  if (mimeType && mimeType !== ALLOWED[ext]) return 'Only MP4 or WebM video files are allowed.';
  if (!Number.isFinite(size) || size <= 0) return 'The file is empty.';
  if (size > maxBytes) return `File is too large. Maximum size is ${Math.round(maxBytes / 1024 / 1024)} MB. Compress the video and try again.`;
  return null;
}

function createApp(cfg) {
  const store = cfg.demo ? new DemoStore() : new SupabaseStore(cfg.supabaseUrl, cfg.serviceRoleKey);
  const app = express();
  app.locals.store = store;
  app.locals.cfg = cfg;
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  const auth = (req, res, next) => {
    req.session = readSession(req, cfg.sessionSecret);
    if (!req.session) return res.status(401).json({ error: 'Please log in first.' });
    next();
  };
  const userOnly = (req, res, next) => {
    if (req.session.isAdmin) return res.status(403).json({ error: 'Admin cannot do this. Log in as a user.' });
    next();
  };
  const adminOnly = (req, res, next) => {
    req.session = readSession(req, cfg.sessionSecret);
    if (!req.session) return res.status(401).json({ error: 'Please log in first.' });
    if (!req.session.isAdmin) return res.status(403).json({ error: 'Admin access only.' });
    next();
  };
  const withVideoUrl = async row => ({
    ...row, kind: videoKind(row.duration_seconds),
    video_url: await store.playbackUrl(row.storage_path),
  });
  const withVideoUrls = rows => Promise.all(rows.map(withVideoUrl));
  const notify = (username, type, message, linkPage) =>
    store.createNotification({ username, type, message, link_page: linkPage }).catch(() => {});

  /* ---------- auth ---------- */
  app.post('/api/login', asyncH(async (req, res) => {
    const username = String(req.body.username || '').trim();
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-24 characters: letters, numbers, _ . -' });
    }
    if (username.toLowerCase() === 'admin') {
      // Admin logs in through the normal form: username "admin" + secret PIN.
      const pin = String(req.body.pin || '');
      if (!pin) {
        return res.status(401).json({ error: 'Enter the admin PIN to continue.', requiresPin: true });
      }
      const ok = pin.length === cfg.adminPin.length &&
        crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(cfg.adminPin));
      if (!ok) return res.status(401).json({ error: 'Wrong admin PIN.', requiresPin: true });
      setSessionCookie(res, { username: 'admin', isAdmin: true }, cfg.sessionSecret);
      return res.json({ username: 'admin', isAdmin: true });
    }
    await store.getOrCreateUser(username); // new username = auto-create, existing = log in
    setSessionCookie(res, { username, isAdmin: false }, cfg.sessionSecret);
    res.json({ username, isAdmin: false });
  }));

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => {
    const s = readSession(req, cfg.sessionSecret);
    res.json(s ? { username: s.username, isAdmin: !!s.isAdmin, demo: cfg.demo, maxUploadMb: cfg.maxUploadMb }
               : { username: null, isAdmin: false, demo: cfg.demo, maxUploadMb: cfg.maxUploadMb });
  });

  /* ---------- uploads (signed URL -> direct to storage -> confirm) ---------- */
  app.post('/api/uploads/sign', auth, userOnly, asyncH(async (req, res) => {
    const { filename, mimeType, size } = req.body;
    const err = validateUploadMeta({ filename, mimeType, size: Number(size) }, cfg.maxBytes);
    if (err) return res.status(400).json({ error: err });
    const ext = path.extname(filename).toLowerCase();
    const storagePath = `${req.session.username}/${crypto.randomUUID()}${ext}`;
    res.json(await store.signUpload(storagePath, req.session.username));
  }));

  // Demo-only raw upload target (production uploads go straight to Supabase).
  app.put('/api/demo-upload/:token',
    express.raw({ type: '*/*', limit: cfg.maxBytes + 1024 * 1024 }),
    (req, res) => {
      if (!cfg.demo) return res.status(404).json({ error: 'Not found.' });
      const entry = store.uploadTokens.get(req.params.token);
      if (!entry || entry.expires < Date.now()) {
        return res.status(403).json({ error: 'Upload link expired. Try again.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'The file is empty.' });
      }
      const cap = entry.bucket === 'support' ? SUPPORT_MAX_BYTES : cfg.maxBytes;
      if (req.body.length > cap) {
        return res.status(400).json({ error: `File is too large. Maximum size is ${Math.round(cap / 1024 / 1024)} MB. Compress it and try again.` });
      }
      const ext = path.extname(entry.storagePath).toLowerCase();
      store.files.set(entry.storagePath, { buffer: req.body, mimeType: ALLOWED[ext] || SUPPORT_ALLOWED[ext] || 'application/octet-stream' });
      store.uploadTokens.delete(req.params.token);
      res.json({ ok: true });
    });

  // Demo-only playback with the same access rules as production signed URLs.
  app.get('/api/demo-file/*', (req, res) => {
    if (!cfg.demo) return res.status(404).json({ error: 'Not found.' });
    const storagePath = decodeURIComponent(req.params[0]);
    const file = store.files.get(storagePath);
    if (!file) return res.status(404).json({ error: 'Video not found.' });
    const session = readSession(req, cfg.sessionSecret);
    const record = store.findByStoragePath(storagePath);
    const allowed = (record && record.status === 'approved') ||
      (session && (session.isAdmin || (record && record.owner === session.username)));
    if (!allowed) return res.status(403).json({ error: 'This video is private.' });
    res.setHeader('Content-Type', file.mimeType);
    res.send(file.buffer);
  });

  async function confirmOwnedObject(req, storagePath) {
    if (!storagePath || !String(storagePath).startsWith(`${req.session.username}/`)) {
      return 'Invalid upload. Please upload the file again.';
    }
    const ext = path.extname(storagePath).toLowerCase();
    if (!ALLOWED[ext]) return 'Only MP4 or WebM video files are allowed.';
    const obj = await store.verifyObject(storagePath);
    if (!obj) return 'Upload not found. Please upload the file again.';
    if (obj.size != null && obj.size > cfg.maxBytes) return `File is too large. Maximum size is ${cfg.maxUploadMb} MB. Compress the video and try again.`;
    if (obj.mimeType && obj.mimeType !== ALLOWED[ext]) return 'Only MP4 or WebM video files are allowed.';
    return null;
  }

  /* ---------- videos ---------- */
  app.post('/api/videos', auth, userOnly, asyncH(async (req, res) => {
    const title = cleanTitle(req.body.title);
    if (!title) return res.status(400).json({ error: 'Please enter a video title.' });
    const err = await confirmOwnedObject(req, req.body.storagePath);
    if (err) return res.status(400).json({ error: err });
    const video = await store.createVideo({
      owner_username: req.session.username, title,
      storage_path: req.body.storagePath, status: 'under_review',
      duration_seconds: cleanDuration(req.body.durationSeconds ?? req.body.duration_seconds),
    });
    res.status(201).json(await withVideoUrl(video));
  }));

  app.post('/api/videos/:id/resubmit', auth, userOnly, asyncH(async (req, res) => {
    const video = await store.getVideo(req.params.id);
    if (!video || video.owner_username !== req.session.username) {
      return res.status(404).json({ error: 'Video not found.' });
    }
    if (video.status !== 'rejected') {
      return res.status(400).json({ error: 'Only rejected videos can be resubmitted.' });
    }
    const err = await confirmOwnedObject(req, req.body.storagePath);
    if (err) return res.status(400).json({ error: err });
    const updated = await store.updateVideo(video.id, {
      storage_path: req.body.storagePath, status: 'under_review',
      rejection_reason: null, reviewed_at: null,
      duration_seconds: cleanDuration(req.body.durationSeconds ?? req.body.duration_seconds),
    });
    res.json(await withVideoUrl(updated));
  }));

  app.get('/api/showcase', asyncH(async (req, res) => {
    res.json(await withVideoUrls(await store.listShowcase(15))); // LIMIT 15, newest first
  }));

  app.get('/api/my/videos', auth, userOnly, asyncH(async (req, res) => {
    const filter = ['all', 'approved', 'rejected', 'under_review'].includes(req.query.filter)
      ? req.query.filter : 'all';
    res.json(await withVideoUrls(await store.listMyVideos(req.session.username, filter)));
  }));

  /* ---------- jobs ---------- */
  app.get('/api/jobs', asyncH(async (req, res) => {
    const jobs = await store.listJobs();
    const enriched = await Promise.all(jobs.map(async job => {
      const latest = await store.latestJobSubmission(job.id);
      return {
        ...job,
        latest_submission: latest ? {
          id: latest.id, username: latest.username, status: latest.status,
          rejection_reason: latest.rejection_reason, created_at: latest.created_at,
        } : null,
      };
    }));
    res.json(enriched);
  }));

  app.post('/api/jobs/:id/claim', auth, userOnly, asyncH(async (req, res) => {
    const job = await store.claimJob(req.params.id, req.session.username); // atomic
    if (!job) return res.status(409).json({ error: 'This job was already claimed or is not open.' });
    res.json(job);
  }));

  app.post('/api/jobs/:id/submit', auth, userOnly, asyncH(async (req, res) => {
    const job = await store.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    if (job.claimed_by !== req.session.username) {
      return res.status(403).json({ error: 'Only the user who claimed this job can submit work.' });
    }
    if (job.status !== 'claimed') {
      return res.status(400).json({ error: `This job is ${job.status.replace('_', ' ')} and cannot accept work now.` });
    }
    const durationSeconds = cleanDuration(req.body.durationSeconds ?? req.body.duration_seconds);
    if (job.video_kind === 'long' && !(durationSeconds > 60)) {
      return res.status(400).json({ error: 'This job needs a long video (over 1 minute).' });
    }
    if (job.video_kind === 'short' && !(durationSeconds != null && durationSeconds <= 60)) {
      return res.status(400).json({ error: 'This job needs a short video (1 minute or less).' });
    }
    const err = await confirmOwnedObject(req, req.body.storagePath);
    if (err) return res.status(400).json({ error: err });
    const submission = await store.createJobSubmission({
      job_id: job.id, username: req.session.username,
      storage_path: req.body.storagePath, status: 'under_review',
      duration_seconds: durationSeconds,
    });
    await store.updateJob(job.id, { status: 'under_review' });
    res.status(201).json(await withVideoUrl(submission));
  }));

  /* ---------- notifications ---------- */
  app.get('/api/notifications', auth, asyncH(async (req, res) => {
    if (req.session.isAdmin) return res.json([]);
    res.json(await store.listNotifications(req.session.username));
  }));
  app.post('/api/notifications/:id/read', auth, asyncH(async (req, res) => {
    const n = await store.markNotificationRead(req.params.id, req.session.username);
    if (!n) return res.status(404).json({ error: 'Notification not found.' });
    res.json(n);
  }));

  /* ---------- admin ---------- */
  app.get('/api/admin/overview', adminOnly, asyncH(async (req, res) => {
    const [pendingVideos, approvedVideos, rejectedVideos, pendingJobSubs, jobs] =
      await Promise.all([
        store.listVideosByStatus('under_review'),
        store.listVideosByStatus('approved'),
        store.listVideosByStatus('rejected'),
        store.listJobSubmissionsByStatus('under_review'),
        store.listJobs(),
      ]);
    const jobTitle = sub => jobs.find(j => j.id === sub.job_id)?.title || 'Deleted job';
    res.json({
      pendingVideos: await withVideoUrls(pendingVideos),
      approvedVideos: await withVideoUrls(approvedVideos),
      rejectedVideos: await withVideoUrls(rejectedVideos),
      pendingJobSubmissions: await withVideoUrls(
        pendingJobSubs.map(s => ({ ...s, job_title: jobTitle(s) }))),
      jobs,
    });
  }));

  app.post('/api/admin/videos/:id/approve', adminOnly, asyncH(async (req, res) => {
    const video = await store.getVideo(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video not found.' });
    const updated = await store.updateVideo(video.id, {
      status: 'approved', rejection_reason: null, reviewed_at: new Date().toISOString(),
    });
    await notify(video.owner_username, 'video_approved',
      `Your video "${video.title}" was approved and is now in Showcase.`, 'my');
    res.json(updated);
  }));

  app.post('/api/admin/videos/:id/reject', adminOnly, asyncH(async (req, res) => {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A rejection reason is required.' });
    const video = await store.getVideo(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video not found.' });
    const updated = await store.updateVideo(video.id, {
      status: 'rejected', rejection_reason: reason.slice(0, 1000),
      reviewed_at: new Date().toISOString(),
    });
    await notify(video.owner_username, 'video_rejected',
      `Your video "${video.title}" was rejected. Reason: ${reason}`, 'my');
    res.json(updated);
  }));

  app.post('/api/admin/jobs', adminOnly, asyncH(async (req, res) => {
    const title = cleanTitle(req.body.title);
    const description = String(req.body.description || '').trim().slice(0, 5000);
    const deadline = req.body.deadline || null;
    const videoKind = String(req.body.video_kind || req.body.videoKind || '').toLowerCase();
    const targetDuration = String(req.body.target_duration || req.body.targetDuration || '')
      .trim().slice(0, 80) || null;
    if (!title || !description) {
      return res.status(400).json({ error: 'Job title and description are required.' });
    }
    if (!['any', 'short', 'long'].includes(videoKind)) {
      return res.status(400).json({ error: 'Choose the video length needed: any, short, or long.' });
    }
    res.status(201).json(await store.createJob({
      title, description, deadline, video_kind: videoKind, target_duration: targetDuration,
    }));
  }));

  app.put('/api/admin/jobs/:id', adminOnly, asyncH(async (req, res) => {
    const job = await store.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    const patch = {};
    if (req.body.title !== undefined) patch.title = cleanTitle(req.body.title);
    if (req.body.description !== undefined) {
      patch.description = String(req.body.description).trim().slice(0, 5000);
    }
    if (req.body.deadline !== undefined) patch.deadline = req.body.deadline || null;
    const kindInput = req.body.video_kind ?? req.body.videoKind;
    if (kindInput !== undefined) {
      const k = String(kindInput).toLowerCase();
      if (!['any', 'short', 'long'].includes(k)) {
        return res.status(400).json({ error: 'Choose the video length needed: any, short, or long.' });
      }
      patch.video_kind = k;
    }
    const targetInput = req.body.target_duration ?? req.body.targetDuration;
    if (targetInput !== undefined) {
      patch.target_duration = String(targetInput || '').trim().slice(0, 80) || null;
    }
    if (!patch.title && req.body.title !== undefined) {
      return res.status(400).json({ error: 'Job title cannot be empty.' });
    }
    res.json(await store.updateJob(job.id, patch));
  }));

  app.delete('/api/admin/jobs/:id', adminOnly, asyncH(async (req, res) => {
    if (!(await store.deleteJob(req.params.id))) {
      return res.status(404).json({ error: 'Job not found.' });
    }
    res.json({ ok: true });
  }));

  app.post('/api/admin/jobs/:id/reopen', adminOnly, asyncH(async (req, res) => {
    const job = await store.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    if (job.status === 'open') return res.status(400).json({ error: 'This job is already open.' });
    if (job.status === 'completed') {
      return res.status(400).json({ error: 'A completed job cannot be reopened.' });
    }
    const previousClaimer = job.claimed_by;
    const updated = await store.updateJob(job.id, { status: 'open', claimed_by: null });
    if (previousClaimer) {
      await notify(previousClaimer, 'job_reopened',
        `The job "${job.title}" was reopened and is open for anyone to claim.`, 'jobs');
    }
    res.json(updated);
  }));

  app.post('/api/admin/job-submissions/:id/approve', adminOnly, asyncH(async (req, res) => {
    const sub = await store.getJobSubmission(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Job submission not found.' });
    const job = await store.getJob(sub.job_id);
    await store.updateJobSubmission(sub.id, {
      status: 'approved', rejection_reason: null, reviewed_at: new Date().toISOString(),
    });
    if (job) await store.updateJob(job.id, { status: 'completed' });
    await notify(sub.username, 'job_completed',
      `Your work for "${job ? job.title : 'the job'}" was approved. Job completed.`, 'jobs');
    res.json({ ok: true });
  }));

  app.post('/api/admin/job-submissions/:id/reject', adminOnly, asyncH(async (req, res) => {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A rejection reason is required.' });
    const sub = await store.getJobSubmission(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Job submission not found.' });
    const job = await store.getJob(sub.job_id);
    await store.updateJobSubmission(sub.id, {
      status: 'rejected', rejection_reason: reason.slice(0, 1000),
      reviewed_at: new Date().toISOString(),
    });
    // Back to 'claimed' so the same user can resubmit fixed work.
    if (job && job.status === 'under_review') {
      await store.updateJob(job.id, { status: 'claimed' });
    }
    await notify(sub.username, 'job_rejected',
      `Your work for "${job ? job.title : 'the job'}" was rejected. Reason: ${reason}. You can resubmit.`,
      'jobs');
    res.json({ ok: true });
  }));


  /* ---------- AI Support (tickets + plain messages to admin) ---------- */
  const withTicketThread = async ticket => ({
    ...ticket,
    messages: await store.listSupportMessages(ticket.id),
    attachment_url: ticket.attachment_path
      ? await store.playbackUrl(ticket.attachment_path, 'support') : null,
  });

  app.post('/api/support/uploads/sign', auth, userOnly, asyncH(async (req, res) => {
    const { filename, mimeType, size } = req.body;
    const ext = path.extname(String(filename || '')).toLowerCase();
    if (!SUPPORT_ALLOWED[ext] || (mimeType && mimeType !== SUPPORT_ALLOWED[ext] &&
        !(ext === '.log' && mimeType === 'application/octet-stream'))) {
      return res.status(400).json({ error: 'Attachment must be PNG, JPG, WebP, TXT/LOG, MP4, or WebM.' });
    }
    if (!Number.isFinite(Number(size)) || Number(size) <= 0) {
      return res.status(400).json({ error: 'The file is empty.' });
    }
    if (Number(size) > SUPPORT_MAX_BYTES) {
      return res.status(400).json({ error: 'Attachment is too large. Maximum size is 20 MB.' });
    }
    const storagePath = `support/${req.session.username}/${crypto.randomUUID()}${ext}`;
    res.json(await store.signUpload(storagePath, req.session.username, 'support'));
  }));

  app.post('/api/support/tickets', auth, userOnly, asyncH(async (req, res) => {
    const messageType = String(req.body.messageType || req.body.message_type || 'general').toLowerCase();
    if (!['general', 'bug'].includes(messageType)) {
      return res.status(400).json({ error: 'Message type must be general or bug.' });
    }
    const title = String(req.body.title || '').trim().slice(0, 160) ||
      (messageType === 'bug' ? 'Bug report' : 'General message');
    const description = String(req.body.description || req.body.message || '').trim().slice(0, 10000);
    if (!description) return res.status(400).json({ error: 'Please write your message.' });
    let attachmentPath = null, attachmentName = null;
    if (req.body.attachmentPath) {
      attachmentPath = String(req.body.attachmentPath);
      if (!attachmentPath.startsWith(`support/${req.session.username}/`)) {
        return res.status(400).json({ error: 'Invalid attachment. Please upload it again.' });
      }
      const ext = path.extname(attachmentPath).toLowerCase();
      if (!SUPPORT_ALLOWED[ext]) {
        return res.status(400).json({ error: 'Attachment must be PNG, JPG, WebP, TXT/LOG, MP4, or WebM.' });
      }
      const obj = await store.verifyObject(attachmentPath, 'support');
      if (!obj) return res.status(400).json({ error: 'Attachment not found. Please upload it again.' });
      if (obj.size != null && obj.size > SUPPORT_MAX_BYTES) {
        return res.status(400).json({ error: 'Attachment is too large. Maximum size is 20 MB.' });
      }
      attachmentName = String(req.body.attachmentName || path.basename(attachmentPath)).slice(0, 160);
    }
    const ticket = await store.createSupportTicket({
      username: req.session.username, title, message_type: messageType, description,
      error_text: String(req.body.errorText || req.body.error_text || '').trim().slice(0, 10000) || null,
      tried: String(req.body.tried || '').trim().slice(0, 10000) || null,
      attachment_path: attachmentPath, attachment_name: attachmentName,
    });
    res.status(201).json(await withTicketThread(ticket));
  }));

  app.get('/api/support/tickets', auth, userOnly, asyncH(async (req, res) => {
    const tickets = await store.listMySupportTickets(req.session.username);
    res.json(await Promise.all(tickets.map(withTicketThread)));
  }));

  app.get('/api/support/tickets/:id', auth, userOnly, asyncH(async (req, res) => {
    const ticket = await store.getSupportTicket(req.params.id);
    if (!ticket || ticket.username !== req.session.username) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }
    res.json(await withTicketThread(ticket));
  }));

  app.post('/api/support/tickets/:id/messages', auth, userOnly, asyncH(async (req, res) => {
    const ticket = await store.getSupportTicket(req.params.id);
    if (!ticket || ticket.username !== req.session.username) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }
    const body = String(req.body.body || req.body.message || '').trim().slice(0, 10000);
    if (!body) return res.status(400).json({ error: 'Please write a message.' });
    await store.createSupportMessage({
      ticket_id: ticket.id, sender: req.session.username, is_admin: false, body,
    });
    const updated = await store.updateSupportTicket(ticket.id, { status: 'open' });
    res.status(201).json(await withTicketThread(updated));
  }));

  /* ---------- admin support inbox ---------- */
  app.get('/api/admin/support', adminOnly, asyncH(async (req, res) => {
    const tickets = await store.listAllSupportTickets();
    res.json({
      openCount: tickets.filter(x => x.status === 'open').length,
      tickets: await Promise.all(tickets.map(withTicketThread)),
    });
  }));

  app.post('/api/admin/support/:id/reply', adminOnly, asyncH(async (req, res) => {
    const ticket = await store.getSupportTicket(req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const body = String(req.body.body || req.body.message || '').trim().slice(0, 10000);
    if (!body) return res.status(400).json({ error: 'Please write a reply.' });
    await store.createSupportMessage({
      ticket_id: ticket.id, sender: 'admin', is_admin: true, body,
    });
    const updated = await store.updateSupportTicket(ticket.id, { status: 'answered' });
    await notify(ticket.username, 'support_reply',
      `Admin replied to your support message "${ticket.title}".`, 'support');
    res.status(201).json(await withTicketThread(updated));
  }));

  app.post('/api/admin/support/:id/close', adminOnly, asyncH(async (req, res) => {
    const ticket = await store.getSupportTicket(req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const updated = await store.updateSupportTicket(ticket.id, { status: 'closed' });
    await notify(ticket.username, 'support_closed',
      `Your support message "${ticket.title}" was closed.`, 'support');
    res.json(await withTicketThread(updated));
  }));

  app.post('/api/admin/support/:id/reopen', adminOnly, asyncH(async (req, res) => {
    const ticket = await store.getSupportTicket(req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const updated = await store.updateSupportTicket(ticket.id, { status: 'open' });
    await notify(ticket.username, 'support_reopened',
      `Your support message "${ticket.title}" was reopened.`, 'support');
    res.json(await withTicketThread(updated));
  }));


  /* ---------- announcements (admin posts, every logged-in user sees) ---------- */
  app.get('/api/announcements', auth, asyncH(async (req, res) => {
    res.json(await store.listActiveAnnouncements()); // newest first, active only
  }));
  app.get('/api/admin/announcements', adminOnly, asyncH(async (req, res) => {
    res.json(await store.listAllAnnouncements());
  }));
  app.post('/api/admin/announcements', adminOnly, asyncH(async (req, res) => {
    const title = String(req.body.title || '').trim().slice(0, 160);
    const body = String(req.body.body || '').trim().slice(0, 10000);
    if (!title || !body) {
      return res.status(400).json({ error: 'Announcement title and body are required.' });
    }
    res.status(201).json(await store.createAnnouncement({
      title, body, is_active: req.body.is_active !== false,
    }));
  }));
  app.put('/api/admin/announcements/:id', adminOnly, asyncH(async (req, res) => {
    const existing = await store.getAnnouncement(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Announcement not found.' });
    const patch = {};
    if (req.body.title !== undefined) patch.title = String(req.body.title).trim().slice(0, 160);
    if (req.body.body !== undefined) patch.body = String(req.body.body).trim().slice(0, 10000);
    if (req.body.is_active !== undefined) patch.is_active = !!req.body.is_active;
    if ((patch.title !== undefined && !patch.title) ||
        (patch.body !== undefined && !patch.body)) {
      return res.status(400).json({ error: 'Announcement title and body cannot be empty.' });
    }
    res.json(await store.updateAnnouncement(existing.id, patch));
  }));
  app.post('/api/admin/announcements/:id/toggle', adminOnly, asyncH(async (req, res) => {
    const existing = await store.getAnnouncement(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Announcement not found.' });
    const isActive = req.body.is_active !== undefined ? !!req.body.is_active : !existing.is_active;
    res.json(await store.updateAnnouncement(existing.id, { is_active: isActive }));
  }));
  app.delete('/api/admin/announcements/:id', adminOnly, asyncH(async (req, res) => {
    if (!(await store.deleteAnnouncement(req.params.id))) {
      return res.status(404).json({ error: 'Announcement not found.' });
    }
    res.json({ ok: true });
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Server error.' });
  });
  return app;
}

if (require.main === module) {
  const cfg = loadConfig();
  createApp(cfg).listen(cfg.port, () => {
    console.log(`Video Submissions running on http://localhost:${cfg.port}` +
      (cfg.demo ? ' (DEMO_MODE: in-memory data, admin PIN = ADMIN_PIN or "demo-admin-pin")' : ''));
  });
}

module.exports = { createApp, loadConfig, validateUploadMeta, MAX_BYTES, cleanDuration, videoKind };
