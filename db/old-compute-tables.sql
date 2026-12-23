create table if not exists compute_agent_jobs (
  id uuid default gen_random_uuid() not null,
  user_id uuid,
  kind text,
  payload jsonb,
  status text default 'queued' not null,
  result jsonb,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz default now() not null,
  primary key (id)
);
create table if not exists compute_agent_runs (
  id text not null,
  user_id text,
  integration_id text,
  surface text default 'panel' not null,
  prompt text,
  response text,
  model text,
  status text default 'completed' not null,
  duration_ms bigint,
  created_at bigint,
  primary key (id)
);
create table if not exists compute_cloud_services (
  id text not null,
  owner_id text,
  service_kind text default 'cpanel' not null,
  name text,
  region text default 'auto' not null,
  tier text default 'free' not null,
  status text default 'provisioning' not null,
  config jsonb,
  created_at bigint,
  updated_at bigint,
  primary key (id)
);
create table if not exists compute_deployment_logs (
  id bigint not null,
  deployment_id text,
  level text default 'info' not null,
  message text,
  ts bigint,
  primary key (id)
);
create table if not exists compute_deployments (
  id text not null,
  project_id text,
  number integer,
  status text default 'queued' not null,
  commit_message text,
  branch text default 'main' not null,
  target text default 'production' not null,
  trigger text default 'manual' not null,
  build_duration_ms bigint,
  artifact_path text,
  artifact_file_count integer,
  error text,
  created_by text,
  created_at bigint,
  finished_at bigint,
  primary key (id)
);
create table if not exists compute_gpu_instances (
  id text not null,
  owner_id text,
  gpu_model text,
  gpu_count integer default 1 not null,
  region text default 'auto' not null,
  hourly_rate_cents integer default 0 not null,
  status text default 'pending' not null,
  provider_ref text,
  order_id text,
  source text default 'compute' not null,
  created_at bigint,
  updated_at bigint,
  primary key (id)
);
create table if not exists compute_invites (
  id uuid default gen_random_uuid() not null,
  user_id uuid,
  email text,
  role text default 'user' not null,
  accepted_at timestamptz,
  created_at timestamptz default now() not null,
  primary key (id)
);
create table if not exists compute_orders (
  id text not null,
  user_id text,
  product text,
  description text,
  amount_cents integer,
  currency text default 'usd' not null,
  interval text,
  status text default 'pending' not null,
  stripe_session_id text,
  stripe_payment_intent text,
  resource_type text,
  resource_id text,
  metadata jsonb,
  created_at bigint,
  paid_at bigint,
  primary key (id)
);
create table if not exists compute_security_rules (
  id text not null,
  kind text default 'rate_limit' not null,
  pattern text,
  action text default 'block' not null,
  scope text default 'global' not null,
  enabled boolean default true not null,
  hits bigint default 0 not null,
  note text,
  created_at bigint,
  primary key (id)
);
create table if not exists compute_sessions (
  id text not null,
  user_id text,
  token_hash text,
  ip text,
  user_agent text,
  revoked boolean default false not null,
  expires_at bigint,
  created_at bigint,
  primary key (id)
);
create table if not exists compute_settings (
  key text not null,
  value text,
  updated_at bigint,
  primary key (key)
);
create table if not exists compute_usage_counters (
  id text not null,
  user_id text,
  product text,
  period text,
  metric text default 'units' not null,
  used double precision default 0 not null,
  quota double precision default 0 not null,
  updated_at bigint,
  primary key (id)
);
grant select, insert, update, delete on compute_agent_jobs, compute_agent_runs, compute_cloud_services, compute_deployment_logs, compute_deployments, compute_gpu_instances, compute_invites, compute_orders, compute_security_rules, compute_sessions, compute_settings, compute_usage_counters to anon, authenticated, service_role;
notify pgrst, 'reload schema';
