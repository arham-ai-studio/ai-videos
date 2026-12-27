-- Video Submissions — Supabase schema
-- Run this whole file once in Supabase Dashboard > SQL Editor > New query > Run.
--
-- SECURITY MODEL (read this):
-- The browser NEVER talks to Supabase directly. Only the Node server does,
-- using SUPABASE_SERVICE_ROLE_KEY (which bypasses RLS). RLS is enabled on
-- every table with NO anon/authenticated policies, so direct access with
-- the public anon key is denied for everything. The storage bucket is
-- private with no public policies; playback uses server-signed URLs and
-- uploads use server-issued signed upload URLs.

create extension if not exists pgcrypto;

create table if not exists public.users (
  username   text primary key check (char_length(username) between 3 and 24),
  created_at timestamptz not null default now()
);

create table if not exists public.videos (
  id               uuid primary key default gen_random_uuid(),
  owner_username   text not null references public.users(username) on delete cascade,
  title            text not null check (char_length(title) between 1 and 120),
  storage_path     text not null,
  duration_seconds int check (duration_seconds is null or duration_seconds >= 0),
  status           text not null default 'under_review'
                     check (status in ('under_review', 'approved', 'rejected')),
  rejection_reason text,
  created_at       timestamptz not null default now(),
  reviewed_at      timestamptz
);
create index if not exists videos_status_created_idx
  on public.videos (status, created_at desc);
create index if not exists videos_owner_created_idx
  on public.videos (owner_username, created_at desc);

create table if not exists public.jobs (
  id          uuid primary key default gen_random_uuid(),
  title       text not null check (char_length(title) between 1 and 120),
  description text not null,
  deadline    date,
  video_kind  text not null default 'any'
                check (video_kind in ('any', 'short', 'long')),
  target_duration text,
  status      text not null default 'open'
                check (status in ('open', 'claimed', 'under_review', 'completed')),
  claimed_by  text references public.users(username) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists jobs_status_created_idx
  on public.jobs (status, created_at desc);

create table if not exists public.job_submissions (
  id               uuid primary key default gen_random_uuid(),
  job_id           uuid not null references public.jobs(id) on delete cascade,
  username         text not null references public.users(username) on delete cascade,
  storage_path     text not null,
  duration_seconds int check (duration_seconds is null or duration_seconds >= 0),
  status           text not null default 'under_review'
                     check (status in ('under_review', 'approved', 'rejected')),
  rejection_reason text,
  created_at       timestamptz not null default now(),
  reviewed_at      timestamptz
);
create index if not exists job_submissions_job_created_idx
  on public.job_submissions (job_id, created_at desc);
create index if not exists job_submissions_status_idx
  on public.job_submissions (status, created_at desc);

create table if not exists public.notifications (
  id         uuid primary key default gen_random_uuid(),
  username   text not null references public.users(username) on delete cascade,
  type       text not null,
  message    text not null,
  link_page  text not null default 'my',
  is_read    boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_created_idx
  on public.notifications (username, created_at desc);

create table if not exists public.support_tickets (
  id              uuid primary key default gen_random_uuid(),
  username        text not null references public.users(username) on delete cascade,
  title           text not null default 'General message'
                    check (char_length(title) between 1 and 160),
  message_type    text not null default 'general'
                    check (message_type in ('general', 'bug')),
  description     text not null,
  error_text      text,
  tried           text,
  attachment_path text,
  attachment_name text,
  status          text not null default 'open'
                    check (status in ('open', 'answered', 'closed')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists support_tickets_user_created_idx
  on public.support_tickets (username, created_at desc);
create index if not exists support_tickets_status_created_idx
  on public.support_tickets (status, created_at desc);

create table if not exists public.support_messages (
  id         uuid primary key default gen_random_uuid(),
  ticket_id  uuid not null references public.support_tickets(id) on delete cascade,
  sender     text not null,
  is_admin   boolean not null default false,
  body       text not null,
  created_at timestamptz not null default now()
);
create index if not exists support_messages_ticket_created_idx
  on public.support_messages (ticket_id, created_at asc);

create table if not exists public.announcements (
  id         uuid primary key default gen_random_uuid(),
  title      text not null check (char_length(title) between 1 and 160),
  body       text not null,
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists announcements_active_created_idx
  on public.announcements (is_active, created_at desc);

-- Row Level Security: enabled, with NO policies for anon/authenticated.
-- That denies all direct browser access. Only the server's service-role
-- key (which bypasses RLS) can read/write. Do not add public policies.
alter table public.users           enable row level security;
alter table public.videos          enable row level security;
alter table public.jobs            enable row level security;
alter table public.job_submissions enable row level security;
alter table public.notifications   enable row level security;
alter table public.support_tickets enable row level security;
alter table public.support_messages enable row level security;
alter table public.announcements   enable row level security;

-- Private storage bucket for uploaded videos: 100 MB max, MP4/WebM only.
-- No storage policies are created, so anon/authenticated access is denied;
-- the server issues signed upload/playback URLs with the service-role key.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('videos', 'videos', false, 104857600, array['video/mp4', 'video/webm'])
on conflict (id) do update
  set public = false,
      file_size_limit = 104857600,
      allowed_mime_types = array['video/mp4', 'video/webm'];

-- Private storage bucket for support attachments: 20 MB max,
-- images, text/log files, and MP4/WebM. No public policies;
-- the server issues signed upload/view URLs with the service-role key.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('support', 'support', false, 20971520,
        array['image/png', 'image/jpeg', 'image/webp', 'text/plain',
              'video/mp4', 'video/webm'])
on conflict (id) do update
  set public = false,
      file_size_limit = 20971520,
      allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp',
                                 'text/plain', 'video/mp4', 'video/webm'];

-- Server (service_role) table access; RLS still denies anon/authenticated.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
