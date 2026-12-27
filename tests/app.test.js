'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createApp, loadConfig, validateUploadMeta, videoKind } = require('../server');

let server, base, store;
const ADMIN_PIN = 'test-admin-pin-123';

before(async () => {
  const app = createApp(loadConfig({
    DEMO_MODE: 'true', ADMIN_PIN, SESSION_SECRET: 'test-secret', PORT: '0',
  }));
  store = app.locals.store;
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  let cookie = '';
  async function req(path, opts = {}) {
    const res = await fetch(base + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
                 ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
  return { req, get cookie() { return cookie; } };
}

const TINY_MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64),
]);

async function uploadVideo(c, title) {
  const sign = await c.req('/api/uploads/sign', {
    method: 'POST',
    body: { filename: 'clip.mp4', mimeType: 'video/mp4', size: TINY_MP4.length },
  });
  assert.equal(sign.status, 200, JSON.stringify(sign.data));
  const put = await fetch(base + sign.data.uploadUrl, {
    method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: TINY_MP4,
  });
  assert.equal(put.status, 200);
  return sign.data.storagePath;
}

test('showcase and jobs start empty (no seeded content)', async () => {
  assert.deepEqual((await client().req('/api/showcase')).data, []);
  assert.deepEqual((await client().req('/api/jobs')).data, []);
});

test('username login auto-creates account and persists via cookie', async () => {
  const c = client();
  const login = await c.req('/api/login', { method: 'POST', body: { username: 'alice' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.username, 'alice');
  const me = await c.req('/api/me');
  assert.equal(me.data.username, 'alice'); // cookie persisted
  const again = client();
  const relogin = await again.req('/api/login', { method: 'POST', body: { username: 'alice' } });
  assert.equal(relogin.status, 200); // existing username logs in
  // Username "admin" without PIN must not log in; PIN is asked for.
  const noPin = await client().req('/api/login', { method: 'POST', body: { username: 'admin' } });
  assert.equal(noPin.status, 401);
  assert.equal(noPin.data.requiresPin, true);
});

test('upload -> under review, hidden from showcase; wrong format/oversized rejected', async () => {
  const c = client();
  await c.req('/api/login', { method: 'POST', body: { username: 'bob' } });

  const badFormat = await c.req('/api/uploads/sign', {
    method: 'POST', body: { filename: 'clip.mov', mimeType: 'video/quicktime', size: 1000 },
  });
  assert.equal(badFormat.status, 400);
  const tooBig = await c.req('/api/uploads/sign', {
    method: 'POST',
    body: { filename: 'clip.mp4', mimeType: 'video/mp4', size: 101 * 1024 * 1024 },
  });
  assert.equal(tooBig.status, 400);

  const storagePath = await uploadVideo(c);
  const created = await c.req('/api/videos', {
    method: 'POST', body: { title: 'Bob First Video', storagePath },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.status, 'under_review');

  const showcase = await client().req('/api/showcase');
  assert.ok(!showcase.data.some(v => v.id === created.data.id),
    'under_review video must not be in showcase');

  const mine = await c.req('/api/my/videos?filter=under_review');
  assert.ok(mine.data.some(v => v.id === created.data.id));
});

test('admin PIN wrong rejected, right accepted; normal user gets 403 on admin API', async () => {
  const user = client();
  await user.req('/api/login', { method: 'POST', body: { username: 'carol' } });
  assert.equal((await user.req('/api/admin/overview')).status, 403);
  assert.equal((await user.req('/api/admin/jobs', {
    method: 'POST', body: { title: 'x', description: 'y' },
  })).status, 403);

  const admin = client();
  // Admin logs in via the normal login: username "admin" + PIN.
  assert.equal((await admin.req('/api/login', {
    method: 'POST', body: { username: 'admin', pin: 'wrong-pin' },
  })).status, 401);
  assert.equal((await admin.req('/api/admin/overview')).status, 401); // still not logged in
  const ok = await admin.req('/api/login', {
    method: 'POST', body: { username: 'admin', pin: ADMIN_PIN },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.isAdmin, true);
  assert.equal((await admin.req('/api/me')).data.isAdmin, true);
  assert.equal((await admin.req('/api/admin/overview')).status, 200);
  // Old separate admin-login route is gone.
  assert.equal((await client().req('/api/admin/login', {
    method: 'POST', body: { pin: ADMIN_PIN },
  })).status, 404);
});

test('admin approve -> showcase; reject needs reason, owner sees it, resubmit works', async () => {
  const user = client();
  await user.req('/api/login', { method: 'POST', body: { username: 'dave' } });
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });

  const p1 = await uploadVideo(user);
  const v1 = (await user.req('/api/videos', {
    method: 'POST', body: { title: 'Dave Approved', storagePath: p1 },
  })).data;
  await admin.req(`/api/admin/videos/${v1.id}/approve`, { method: 'POST' });
  const showcase = await client().req('/api/showcase');
  assert.ok(showcase.data.some(v => v.id === v1.id), 'approved video in showcase');

  const p2 = await uploadVideo(user);
  const v2 = (await user.req('/api/videos', {
    method: 'POST', body: { title: 'Dave Rejected', storagePath: p2 },
  })).data;
  const noReason = await admin.req(`/api/admin/videos/${v2.id}/reject`, {
    method: 'POST', body: { reason: '  ' },
  });
  assert.equal(noReason.status, 400);
  await admin.req(`/api/admin/videos/${v2.id}/reject`, {
    method: 'POST', body: { reason: 'Audio is missing.' },
  });
  const rejected = await user.req('/api/my/videos?filter=rejected');
  const row = rejected.data.find(v => v.id === v2.id);
  assert.equal(row.rejection_reason, 'Audio is missing.');

  // Another user cannot see dave's rejected video.
  const other = client();
  await other.req('/api/login', { method: 'POST', body: { username: 'erin' } });
  const otherMine = await other.req('/api/my/videos?filter=all');
  assert.ok(!otherMine.data.some(v => v.id === v2.id));

  // Notification created, then cleared by marking read.
  let notifs = await user.req('/api/notifications');
  const rejectionNotif = notifs.data.find(n => n.type === 'video_rejected' && !n.is_read);
  assert.ok(rejectionNotif);
  await user.req(`/api/notifications/${rejectionNotif.id}/read`, { method: 'POST' });
  notifs = await user.req('/api/notifications');
  assert.equal(notifs.data.find(n => n.id === rejectionNotif.id).is_read, true);

  // Resubmit fixed version -> back to under review.
  const p3 = await uploadVideo(user);
  const resub = await user.req(`/api/videos/${v2.id}/resubmit`, {
    method: 'POST', body: { storagePath: p3 },
  });
  assert.equal(resub.data.status, 'under_review');
  assert.equal(resub.data.rejection_reason, null);
});

test('job flow: post -> claim -> double claim fails -> work -> approve -> completed', async () => {
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });
  const job = (await admin.req('/api/admin/jobs', {
    method: 'POST',
    body: { title: 'Make a town story', description: '60s story video', deadline: '2027-01-15', video_kind: 'any' },
  })).data;
  assert.equal(job.status, 'open');

  const frank = client();
  await frank.req('/api/login', { method: 'POST', body: { username: 'frank' } });
  const grace = client();
  await grace.req('/api/login', { method: 'POST', body: { username: 'grace' } });

  assert.equal((await frank.req(`/api/jobs/${job.id}/claim`, { method: 'POST' })).status, 200);
  assert.equal((await grace.req(`/api/jobs/${job.id}/claim`, { method: 'POST' })).status, 409);

  const jobs = await client().req('/api/jobs');
  assert.equal(jobs.data.find(j => j.id === job.id).claimed_by, 'frank');

  const p = await uploadVideo(frank);
  const sub = await frank.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: p },
  });
  assert.equal(sub.status, 201);
  let current = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(current.status, 'under_review');

  // Reject without reason fails; with reason -> back to claimed, user can resubmit.
  assert.equal((await admin.req(`/api/admin/job-submissions/${sub.data.id}/reject`, {
    method: 'POST', body: {},
  })).status, 400);
  await admin.req(`/api/admin/job-submissions/${sub.data.id}/reject`, {
    method: 'POST', body: { reason: 'Ending is cut off.' },
  });
  current = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(current.status, 'claimed');
  assert.equal(current.latest_submission.rejection_reason, 'Ending is cut off.');

  const p2 = await uploadVideo(frank);
  const sub2 = await frank.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: p2 },
  });
  await admin.req(`/api/admin/job-submissions/${sub2.data.id}/approve`, { method: 'POST' });
  current = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(current.status, 'completed');

  const notifs = await frank.req('/api/notifications');
  assert.ok(notifs.data.some(n => n.type === 'job_completed'));
});

test('admin reopen claimed job -> open again + notification to claimer', async () => {
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });
  const job = (await admin.req('/api/admin/jobs', {
    method: 'POST', body: { title: 'Reopen me', description: 'desc', video_kind: 'any' },
  })).data;
  const heidi = client();
  await heidi.req('/api/login', { method: 'POST', body: { username: 'heidi' } });
  await heidi.req(`/api/jobs/${job.id}/claim`, { method: 'POST' });
  const reopened = await admin.req(`/api/admin/jobs/${job.id}/reopen`, { method: 'POST' });
  assert.equal(reopened.data.status, 'open');
  assert.equal(reopened.data.claimed_by, null);
  const notifs = await heidi.req('/api/notifications');
  assert.ok(notifs.data.some(n => n.type === 'job_reopened' && !n.is_read));
});

test('removed feature routes return 404', async () => {
  assert.equal((await client().req('/api/guidelines')).status, 404);
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });
  assert.equal((await admin.req('/api/admin/guidelines', {
    method: 'PUT', body: { text: 'x' },
  })).status, 404);
  const overview = await admin.req('/api/admin/overview');
  assert.equal(overview.data.guidelines, undefined);
});

test('long videos: no duration limit, kind badge data, approve and reject paths', async () => {
  assert.equal(videoKind(60), 'short');
  assert.equal(videoKind(61), 'long');
  assert.equal(videoKind(7200), 'long');
  const user = client();
  await user.req('/api/login', { method: 'POST', body: { username: 'longuser' } });
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });

  // 2-hour long video -> approve -> showcase with kind=long
  const p1 = await uploadVideo(user);
  const v1 = (await user.req('/api/videos', {
    method: 'POST',
    body: { title: 'Two Hour Story', storagePath: p1, durationSeconds: 7200 },
  })).data;
  assert.equal(v1.duration_seconds, 7200);
  assert.equal(v1.kind, 'long');
  const pending = await admin.req('/api/admin/overview');
  const pendingRow = pending.data.pendingVideos.find(v => v.id === v1.id);
  assert.equal(pendingRow.kind, 'long');
  assert.equal(pendingRow.duration_seconds, 7200);
  await admin.req(`/api/admin/videos/${v1.id}/approve`, { method: 'POST' });
  const showcase = await client().req('/api/showcase');
  const shown = showcase.data.find(v => v.id === v1.id);
  assert.ok(shown, 'approved long video in showcase');
  assert.equal(shown.kind, 'long');

  // 45-minute long video -> reject needs reason, owner sees it, resubmit long again
  const p2 = await uploadVideo(user);
  const v2 = (await user.req('/api/videos', {
    method: 'POST',
    body: { title: 'Long Rejected', storagePath: p2, durationSeconds: 2700 },
  })).data;
  assert.equal((await admin.req(`/api/admin/videos/${v2.id}/reject`, {
    method: 'POST', body: {},
  })).status, 400);
  await admin.req(`/api/admin/videos/${v2.id}/reject`, {
    method: 'POST', body: { reason: 'Sound drops at 20 minutes.' },
  });
  const mine = await user.req('/api/my/videos?filter=rejected');
  const row = mine.data.find(v => v.id === v2.id);
  assert.equal(row.kind, 'long');
  assert.equal(row.rejection_reason, 'Sound drops at 20 minutes.');
  const p3 = await uploadVideo(user);
  const resub = await user.req(`/api/videos/${v2.id}/resubmit`, {
    method: 'POST', body: { storagePath: p3, durationSeconds: 2705 },
  });
  assert.equal(resub.data.status, 'under_review');
  assert.equal(resub.data.kind, 'long');
  assert.equal(resub.data.duration_seconds, 2705);

  // Short stays short; MAX_UPLOAD_MB config + size message
  const p4 = await uploadVideo(user);
  const v4 = (await user.req('/api/videos', {
    method: 'POST', body: { title: 'Short One', storagePath: p4, durationSeconds: 45 },
  })).data;
  assert.equal(v4.kind, 'short');
  assert.equal(loadConfig({ DEMO_MODE: 'true' }).maxUploadMb, 100);
  assert.equal(loadConfig({ DEMO_MODE: 'true', MAX_UPLOAD_MB: '500' }).maxBytes, 500 * 1024 * 1024);
  assert.match(validateUploadMeta(
    { filename: 'a.mp4', mimeType: 'video/mp4', size: 101 * 1024 * 1024 }),
    /Maximum size is 100 MB/);
});


test('long job flow: kind required, duration enforced, reject/resubmit/approve', async () => {
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });
  // video_kind is required
  assert.equal((await admin.req('/api/admin/jobs', {
    method: 'POST', body: { title: 'No kind', description: 'x' },
  })).status, 400);
  const job = (await admin.req('/api/admin/jobs', {
    method: 'POST',
    body: { title: 'Long town story', description: 'Full story please',
            video_kind: 'long', target_duration: '2-3 minutes', deadline: '2027-02-01' },
  })).data;
  assert.equal(job.video_kind, 'long');
  assert.equal(job.target_duration, '2-3 minutes');

  const worker = client();
  await worker.req('/api/login', { method: 'POST', body: { username: 'worker1' } });
  const other = client();
  await other.req('/api/login', { method: 'POST', body: { username: 'worker2' } });
  assert.equal((await worker.req(`/api/jobs/${job.id}/claim`, { method: 'POST' })).status, 200);
  assert.equal((await other.req(`/api/jobs/${job.id}/claim`, { method: 'POST' })).status, 409);
  let listed = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(listed.claimed_by, 'worker1');
  assert.equal(listed.video_kind, 'long');

  // Short work on a long job is rejected with the clear error
  const pShort = await uploadVideo(worker);
  const tooShort = await worker.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: pShort, durationSeconds: 45 },
  });
  assert.equal(tooShort.status, 400);
  assert.match(tooShort.data.error, /needs a long video \(over 1 minute\)/);
  listed = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(listed.status, 'claimed'); // unchanged

  // Long work accepted -> admin rejects with reason -> resubmit long -> approve
  const pLong = await uploadVideo(worker);
  const sub = await worker.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: pLong, durationSeconds: 150 },
  });
  assert.equal(sub.status, 201);
  assert.equal(sub.data.kind, 'long');
  await admin.req(`/api/admin/job-submissions/${sub.data.id}/reject`, {
    method: 'POST', body: { reason: 'Middle part is silent.' },
  });
  const notifs = await worker.req('/api/notifications');
  assert.ok(notifs.data.some(n => /Middle part is silent/.test(n.message)));
  // Resubmit must still be long
  const pShort2 = await uploadVideo(worker);
  assert.equal((await worker.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: pShort2, durationSeconds: 30 },
  })).status, 400);
  const pLong2 = await uploadVideo(worker);
  const sub2 = await worker.req(`/api/jobs/${job.id}/submit`, {
    method: 'POST', body: { storagePath: pLong2, durationSeconds: 165 },
  });
  assert.equal(sub2.status, 201);
  await admin.req(`/api/admin/job-submissions/${sub2.data.id}/approve`, { method: 'POST' });
  listed = (await client().req('/api/jobs')).data.find(j => j.id === job.id);
  assert.equal(listed.status, 'completed');
});


test('support: plain message + bug ticket with attachment, privacy, admin reply/close/reopen', async () => {
  const worker = client();
  await worker.req('/api/login', { method: 'POST', body: { username: 'supportworker' } });
  const other = client();
  await other.req('/api/login', { method: 'POST', body: { username: 'nosyuser' } });
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });

  // Plain message, title optional
  const plain = await worker.req('/api/support/tickets', {
    method: 'POST', body: { messageType: 'general', description: 'Hello admin, job 3 is done.' },
  });
  assert.equal(plain.status, 201);
  assert.equal(plain.data.title, 'General message');
  assert.equal(plain.data.status, 'open');

  // Bug ticket with screenshot attachment
  const sign = await worker.req('/api/support/uploads/sign', {
    method: 'POST', body: { filename: 'error.png', mimeType: 'image/png', size: 8 },
  });
  assert.equal(sign.status, 200);
  assert.ok(sign.data.storagePath.startsWith('support/supportworker/'));
  const put = await fetch(base + sign.data.uploadUrl, {
    method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: Buffer.from([137,80,78,71,13,10,26,10]),
  });
  assert.equal(put.status, 200);
  const bug = await worker.req('/api/support/tickets', {
    method: 'POST',
    body: { messageType: 'bug', title: 'Upload stuck at 90%',
            description: 'Video upload stops at 90 percent.',
            errorText: 'Network error', tried: 'Retried twice',
            attachmentPath: sign.data.storagePath, attachmentName: 'error.png' },
  });
  assert.equal(bug.status, 201);
  assert.equal(bug.data.attachment_name, 'error.png');
  assert.ok(bug.data.attachment_url);

  // Oversized attachment sign rejected
  assert.equal((await worker.req('/api/support/uploads/sign', {
    method: 'POST', body: { filename: 'big.png', mimeType: 'image/png', size: 21 * 1024 * 1024 },
  })).status, 400);

  // Privacy: other user sees none, cannot read ticket; normal user 403 on admin support
  assert.deepEqual((await other.req('/api/support/tickets')).data, []);
  assert.equal((await other.req(`/api/support/tickets/${bug.data.id}`)).status, 404);
  assert.equal((await worker.req('/api/admin/support')).status, 403);
  assert.equal((await worker.req(`/api/admin/support/${bug.data.id}/reply`, {
    method: 'POST', body: { body: 'fake admin' },
  })).status, 403);

  // Admin inbox newest first with open count
  const inbox = await admin.req('/api/admin/support');
  assert.equal(inbox.status, 200);
  assert.ok(inbox.data.openCount >= 2);
  assert.equal(inbox.data.tickets[0].id, bug.data.id);
  assert.ok(inbox.data.tickets[0].attachment_url);

  // Admin reply -> answered, owner notified and sees reply
  const replied = await admin.req(`/api/admin/support/${bug.data.id}/reply`, {
    method: 'POST', body: { body: 'Fixed. Please retry the upload.' },
  });
  assert.equal(replied.data.status, 'answered');
  let mine = await worker.req('/api/support/tickets');
  const myBug = mine.data.find(x => x.id === bug.data.id);
  assert.equal(myBug.status, 'answered');
  assert.ok(myBug.messages.some(m => m.is_admin && /Fixed/.test(m.body)));
  let notifs = await worker.req('/api/notifications');
  assert.ok(notifs.data.some(n => n.type === 'support_reply' && n.link_page === 'support'));

  // User follow-up reopens thread
  const follow = await worker.req(`/api/support/tickets/${bug.data.id}/messages`, {
    method: 'POST', body: { body: 'Works now, thanks!' },
  });
  assert.equal(follow.data.status, 'open');
  assert.ok(follow.data.messages.some(m => !m.is_admin && /Works now/.test(m.body)));

  // Admin close -> notified; reopen -> notified
  const closed = await admin.req(`/api/admin/support/${bug.data.id}/close`, { method: 'POST' });
  assert.equal(closed.data.status, 'closed');
  notifs = await worker.req('/api/notifications');
  assert.ok(notifs.data.some(n => n.type === 'support_closed'));
  const reopened = await admin.req(`/api/admin/support/${bug.data.id}/reopen`, { method: 'POST' });
  assert.equal(reopened.data.status, 'open');
  notifs = await worker.req('/api/notifications');
  assert.ok(notifs.data.some(n => n.type === 'support_reopened'));
});


test('announcements: admin creates, user sees, edit updates, deactivate hides, user cannot create', async () => {
  const user = client();
  await user.req('/api/login', { method: 'POST', body: { username: 'annworker' } });
  const admin = client();
  await admin.req('/api/login', { method: 'POST', body: { username: 'admin', pin: ADMIN_PIN } });

  // Normal user cannot create/list admin announcements
  assert.equal((await user.req('/api/admin/announcements', {
    method: 'POST', body: { title: 'Fake', body: 'nope' },
  })).status, 403);
  assert.equal((await user.req('/api/admin/announcements')).status, 403);
  // Logged-out cannot read announcements
  assert.equal((await client().req('/api/announcements')).status, 401);

  const created = await admin.req('/api/admin/announcements', {
    method: 'POST',
    body: { title: 'Check jobs every 30 minutes', body: 'Claim long jobs first today.' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.is_active, true);

  let visible = await user.req('/api/announcements');
  assert.ok(visible.data.some(a => a.id === created.data.id && /long jobs/.test(a.body)));

  // Edit shows updated text and bumps updated_at (dismissed banner reappears)
  const edited = await admin.req(`/api/admin/announcements/${created.data.id}`, {
    method: 'PUT', body: { title: 'Updated order', body: 'Short jobs first now.' },
  });
  assert.equal(edited.data.title, 'Updated order');
  visible = await user.req('/api/announcements');
  const row = visible.data.find(a => a.id === created.data.id);
  assert.match(row.body, /Short jobs first/);

  // Deactivate hides from users, still in admin list; reactivate shows again
  const off = await admin.req(`/api/admin/announcements/${created.data.id}/toggle`, {
    method: 'POST', body: {},
  });
  assert.equal(off.data.is_active, false);
  visible = await user.req('/api/announcements');
  assert.ok(!visible.data.some(a => a.id === created.data.id));
  const adminList = await admin.req('/api/admin/announcements');
  assert.ok(adminList.data.some(a => a.id === created.data.id && !a.is_active));
  const on = await admin.req(`/api/admin/announcements/${created.data.id}/toggle`, {
    method: 'POST', body: { is_active: true },
  });
  assert.equal(on.data.is_active, true);
  visible = await user.req('/api/announcements');
  assert.ok(visible.data.some(a => a.id === created.data.id));

  // Delete removes it
  assert.equal((await admin.req(`/api/admin/announcements/${created.data.id}`, {
    method: 'DELETE',
  })).status, 200);
  visible = await user.req('/api/announcements');
  assert.ok(!visible.data.some(a => a.id === created.data.id));
});

test('showcase returns max 15 newest approved', async () => {
  await store.getOrCreateUser('seeduser');
  for (let i = 0; i < 17; i++) {
    const v = await store.createVideo({
      owner_username: 'seeduser', title: `Seed ${i}`,
      storage_path: `seeduser/seed-${i}.mp4`, status: 'approved',
    });
    v.created_at = new Date(Date.now() + i * 1000).toISOString();
  }
  const showcase = await client().req('/api/showcase');
  assert.equal(showcase.data.length, 15);
  assert.equal(showcase.data[0].title, 'Seed 16'); // newest first
  assert.ok(showcase.data.every(v => v.status === 'approved'));
});



test('production config fails clearly when env vars missing', () => {
  assert.throws(() => loadConfig({}), /Missing required environment variables/);
  assert.throws(() => loadConfig({ SUPABASE_URL: 'x' }), /ADMIN_PIN/);
});
