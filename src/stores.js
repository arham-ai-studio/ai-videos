'use strict';
const crypto = require('crypto');

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const byNewest = (a, b) => new Date(b.created_at) - new Date(a.created_at);

/* ---------------- Demo (in-memory) store ---------------- */
class DemoStore {
  constructor() {
    this.demo = true;
    this.users = new Map();
    this.videos = [];
    this.jobs = [];
    this.jobSubmissions = [];
    this.notifications = [];
    this.supportTickets = [];
    this.announcements = [];
    this.supportMessages = [];
    this.files = new Map(); // storagePath -> {buffer, mimeType}
    this.uploadTokens = new Map(); // token -> {storagePath, owner, expires}
  }
  async getOrCreateUser(username) {
    if (!this.users.has(username)) this.users.set(username, { username, created_at: now() });
    return this.users.get(username);
  }
  async createVideo(v) {
    const row = { id: id(), rejection_reason: null, reviewed_at: null, created_at: now(), ...v };
    this.videos.push(row); return row;
  }
  async getVideo(videoId) { return this.videos.find(v => v.id === videoId) || null; }
  async updateVideo(videoId, patch) {
    const v = await this.getVideo(videoId); if (!v) return null;
    Object.assign(v, patch); return v;
  }
  async listShowcase(limit = 15) {
    return this.videos.filter(v => v.status === 'approved').sort(byNewest).slice(0, limit);
  }
  async listMyVideos(owner, filter) {
    let rows = this.videos.filter(v => v.owner_username === owner).sort(byNewest);
    if (filter && filter !== 'all') rows = rows.filter(v => v.status === filter);
    if (filter === 'rejected') rows = rows.slice(0, 15); // LIMIT 15, newest first
    return rows;
  }
  async listVideosByStatus(status) {
    return this.videos.filter(v => v.status === status).sort(byNewest).slice(0, 100);
  }
  async createJob(j) {
    const row = { id: id(), status: 'open', claimed_by: null, created_at: now(), ...j };
    this.jobs.push(row); return row;
  }
  async listJobs() { return [...this.jobs].sort(byNewest); }
  async getJob(jobId) { return this.jobs.find(j => j.id === jobId) || null; }
  async claimJob(jobId, username) {
    // Atomic in single-process demo: check-and-set with no await in between.
    const job = this.jobs.find(j => j.id === jobId);
    if (!job || job.status !== 'open') return null;
    job.status = 'claimed'; job.claimed_by = username; return job;
  }
  async updateJob(jobId, patch) {
    const j = await this.getJob(jobId); if (!j) return null;
    Object.assign(j, patch); return j;
  }
  async deleteJob(jobId) {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter(j => j.id !== jobId);
    this.jobSubmissions = this.jobSubmissions.filter(s => s.job_id !== jobId);
    return this.jobs.length < before;
  }
  async createJobSubmission(s) {
    const row = { id: id(), rejection_reason: null, reviewed_at: null, created_at: now(), ...s };
    this.jobSubmissions.push(row); return row;
  }
  async getJobSubmission(subId) { return this.jobSubmissions.find(s => s.id === subId) || null; }
  async updateJobSubmission(subId, patch) {
    const s = await this.getJobSubmission(subId); if (!s) return null;
    Object.assign(s, patch); return s;
  }
  async listJobSubmissionsByStatus(status) {
    return this.jobSubmissions.filter(s => s.status === status).sort(byNewest).slice(0, 100);
  }
  async latestJobSubmission(jobId) {
    return this.jobSubmissions.filter(s => s.job_id === jobId).sort(byNewest)[0] || null;
  }
  async createNotification(n) {
    const row = { id: id(), is_read: false, created_at: now(), ...n };
    this.notifications.push(row); return row;
  }
  async listNotifications(username) {
    return this.notifications.filter(n => n.username === username).sort(byNewest).slice(0, 50);
  }
  async markNotificationRead(notifId, username) {
    const n = this.notifications.find(x => x.id === notifId && x.username === username);
    if (!n) return null; n.is_read = true; return n;
  }
  async createSupportTicket(ticket) {
    return this.unwrap(await this.db.from('support_tickets').insert(ticket).select().single());
  }
  async getSupportTicket(ticketId) {
    return this.unwrap(await this.db.from('support_tickets').select('*').eq('id', ticketId).maybeSingle());
  }
  async listMySupportTickets(username) {
    return this.unwrap(await this.db.from('support_tickets').select('*').eq('username', username)
      .order('created_at', { ascending: false }).limit(100));
  }
  async listAllSupportTickets() {
    return this.unwrap(await this.db.from('support_tickets').select('*')
      .order('created_at', { ascending: false }).limit(200));
  }
  async updateSupportTicket(ticketId, patch) {
    return this.unwrap(await this.db.from('support_tickets')
      .update({ ...patch, updated_at: now() }).eq('id', ticketId).select().maybeSingle());
  }
  async createSupportMessage(message) {
    return this.unwrap(await this.db.from('support_messages').insert(message).select().single());
  }
  async listSupportMessages(ticketId) {
    return this.unwrap(await this.db.from('support_messages').select('*').eq('ticket_id', ticketId)
      .order('created_at', { ascending: true }).limit(200));
  }
  async createAnnouncement(a) {
    const row = { id: id(), is_active: true, created_at: now(), updated_at: now(), ...a };
    this.announcements.push(row); return row;
  }
  async getAnnouncement(announcementId) {
    return this.announcements.find(x => x.id === announcementId) || null;
  }
  async listActiveAnnouncements() {
    return this.announcements.filter(x => x.is_active).sort(byNewest);
  }
  async listAllAnnouncements() { return [...this.announcements].sort(byNewest); }
  async updateAnnouncement(announcementId, patch) {
    const row = await this.getAnnouncement(announcementId); if (!row) return null;
    Object.assign(row, patch, { updated_at: now() }); return row;
  }
  async deleteAnnouncement(announcementId) {
    const before = this.announcements.length;
    this.announcements = this.announcements.filter(x => x.id !== announcementId);
    return this.announcements.length < before;
  }
  async signUpload(storagePath, owner, bucket = 'videos') {
    const token = crypto.randomBytes(24).toString('hex');
    this.uploadTokens.set(token, { storagePath, owner, bucket, expires: Date.now() + 15 * 60 * 1000 });
    return { uploadUrl: `/api/demo-upload/${token}`, uploadMode: 'raw', storagePath };
  }
  async createSupportTicket(ticket) {
    const row = { id: id(), status: 'open', created_at: now(), updated_at: now(), ...ticket };
    this.supportTickets.push(row); return row;
  }
  async getSupportTicket(ticketId) {
    return this.supportTickets.find(x => x.id === ticketId) || null;
  }
  async listMySupportTickets(username) {
    return this.supportTickets.filter(x => x.username === username).sort(byNewest);
  }
  async listAllSupportTickets() { return [...this.supportTickets].sort(byNewest); }
  async updateSupportTicket(ticketId, patch) {
    const row = await this.getSupportTicket(ticketId); if (!row) return null;
    Object.assign(row, patch, { updated_at: now() }); return row;
  }
  async createSupportMessage(message) {
    const row = { id: id(), created_at: now(), ...message };
    this.supportMessages.push(row); return row;
  }
  async listSupportMessages(ticketId) {
    return this.supportMessages.filter(m => m.ticket_id === ticketId)
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  }
  async verifyObject(storagePath) {
    const f = this.files.get(storagePath);
    return f ? { size: f.buffer.length, mimeType: f.mimeType } : null;
  }
  async playbackUrl(storagePath) {
    return `/api/demo-file/${storagePath.split('/').map(encodeURIComponent).join('/')}`;
  }
  findByStoragePath(storagePath) {
    const v = this.videos.find(x => x.storage_path === storagePath);
    if (v) return { owner: v.owner_username, status: v.status };
    const s = this.jobSubmissions.find(x => x.storage_path === storagePath);
    if (s) return { owner: s.username, status: s.status };
    const ticket = this.supportTickets.find(x => x.attachment_path === storagePath);
    if (ticket) return { owner: ticket.username, status: 'private' };
    return null;
  }
}

/* ---------------- Supabase store (server-side, service role) ---------------- */
class SupabaseStore {
  constructor(url, serviceRoleKey) {
    this.demo = false;
    const { createClient } = require('@supabase/supabase-js');
    this.db = createClient(url, serviceRoleKey, { auth: { persistSession: false } });
    this.bucket = 'videos';
  }
  unwrap({ data, error }) { if (error) throw new Error(error.message); return data; }
  async getOrCreateUser(username) {
    const existing = this.unwrap(await this.db.from('users').select('*').eq('username', username).maybeSingle());
    if (existing) return existing;
    const { data, error } = await this.db.from('users').insert({ username }).select().single();
    if (error) { // race: another request created it
      return this.unwrap(await this.db.from('users').select('*').eq('username', username).single());
    }
    return data;
  }
  async createVideo(v) { return this.unwrap(await this.db.from('videos').insert(v).select().single()); }
  async getVideo(videoId) { return this.unwrap(await this.db.from('videos').select('*').eq('id', videoId).maybeSingle()); }
  async updateVideo(videoId, patch) {
    return this.unwrap(await this.db.from('videos').update(patch).eq('id', videoId).select().maybeSingle());
  }
  async listShowcase(limit = 15) {
    return this.unwrap(await this.db.from('videos').select('*')
      .eq('status', 'approved').order('created_at', { ascending: false }).limit(limit));
  }
  async listMyVideos(owner, filter) {
    let q = this.db.from('videos').select('*').eq('owner_username', owner)
      .order('created_at', { ascending: false });
    if (filter && filter !== 'all') q = q.eq('status', filter);
    if (filter === 'rejected') q = q.limit(15); // LIMIT 15, newest first
    return this.unwrap(await q);
  }
  async listVideosByStatus(status) {
    return this.unwrap(await this.db.from('videos').select('*').eq('status', status)
      .order('created_at', { ascending: false }).limit(100));
  }
  async createJob(j) { return this.unwrap(await this.db.from('jobs').insert(j).select().single()); }
  async listJobs() {
    return this.unwrap(await this.db.from('jobs').select('*').order('created_at', { ascending: false }));
  }
  async getJob(jobId) { return this.unwrap(await this.db.from('jobs').select('*').eq('id', jobId).maybeSingle()); }
  async claimJob(jobId, username) {
    // Atomic claim: only succeeds while status is still 'open'.
    const rows = this.unwrap(await this.db.from('jobs')
      .update({ status: 'claimed', claimed_by: username })
      .eq('id', jobId).eq('status', 'open').select());
    return rows[0] || null;
  }
  async updateJob(jobId, patch) {
    return this.unwrap(await this.db.from('jobs').update(patch).eq('id', jobId).select().maybeSingle());
  }
  async deleteJob(jobId) {
    const rows = this.unwrap(await this.db.from('jobs').delete().eq('id', jobId).select());
    return rows.length > 0;
  }
  async createJobSubmission(s) {
    return this.unwrap(await this.db.from('job_submissions').insert(s).select().single());
  }
  async getJobSubmission(subId) {
    return this.unwrap(await this.db.from('job_submissions').select('*').eq('id', subId).maybeSingle());
  }
  async updateJobSubmission(subId, patch) {
    return this.unwrap(await this.db.from('job_submissions').update(patch).eq('id', subId).select().maybeSingle());
  }
  async listJobSubmissionsByStatus(status) {
    return this.unwrap(await this.db.from('job_submissions').select('*').eq('status', status)
      .order('created_at', { ascending: false }).limit(100));
  }
  async latestJobSubmission(jobId) {
    const rows = this.unwrap(await this.db.from('job_submissions').select('*').eq('job_id', jobId)
      .order('created_at', { ascending: false }).limit(1));
    return rows[0] || null;
  }
  async createNotification(n) {
    return this.unwrap(await this.db.from('notifications').insert(n).select().single());
  }
  async listNotifications(username) {
    return this.unwrap(await this.db.from('notifications').select('*').eq('username', username)
      .order('created_at', { ascending: false }).limit(50));
  }
  async markNotificationRead(notifId, username) {
    return this.unwrap(await this.db.from('notifications').update({ is_read: true })
      .eq('id', notifId).eq('username', username).select().maybeSingle());
  }
  async createAnnouncement(a) {
    return this.unwrap(await this.db.from('announcements').insert(a).select().single());
  }
  async getAnnouncement(announcementId) {
    return this.unwrap(await this.db.from('announcements').select('*').eq('id', announcementId).maybeSingle());
  }
  async listActiveAnnouncements() {
    return this.unwrap(await this.db.from('announcements').select('*').eq('is_active', true)
      .order('created_at', { ascending: false }).limit(50));
  }
  async listAllAnnouncements() {
    return this.unwrap(await this.db.from('announcements').select('*')
      .order('created_at', { ascending: false }).limit(100));
  }
  async updateAnnouncement(announcementId, patch) {
    return this.unwrap(await this.db.from('announcements')
      .update({ ...patch, updated_at: now() }).eq('id', announcementId).select().maybeSingle());
  }
  async deleteAnnouncement(announcementId) {
    const rows = this.unwrap(await this.db.from('announcements').delete().eq('id', announcementId).select());
    return rows.length > 0;
  }
  async signUpload(storagePath, owner, bucket = 'videos') {
    const { data, error } = await this.db.storage.from(bucket)
      .createSignedUploadUrl(storagePath);
    if (error) throw new Error(error.message);
    // Browser PUTs multipart FormData (file field '') to this signed URL.
    return { uploadUrl: data.signedUrl, uploadMode: 'supabase-form', storagePath };
  }
  async verifyObject(storagePath, bucket = 'videos') {
    const slash = storagePath.lastIndexOf('/');
    const dir = storagePath.slice(0, slash), name = storagePath.slice(slash + 1);
    const { data, error } = await this.db.storage.from(bucket)
      .list(dir, { search: name, limit: 10 });
    if (error) throw new Error(error.message);
    const found = (data || []).find(f => f.name === name);
    if (!found) return null;
    return { size: found.metadata?.size ?? null, mimeType: found.metadata?.mimetype ?? null };
  }
  async playbackUrl(storagePath, bucket = 'videos') {
    const { data, error } = await this.db.storage.from(bucket)
      .createSignedUrl(storagePath, 3600);
    if (error) return null;
    return data.signedUrl;
  }
}

module.exports = { DemoStore, SupabaseStore };
