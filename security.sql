begin;
-- Additive migration: existing candidates, configuration and logs are preserved.
create table if not exists public.reclu_admissions (
  id uuid primary key, puesto_id text not null, email_hash text not null, phone_hash text not null,
  created_at timestamptz not null default now(),
  unique(puesto_id,email_hash), unique(puesto_id,phone_hash)
);
create table if not exists public.reclu_rate_windows (
  scope text not null, bucket timestamptz not null, n integer not null check(n > 0), primary key(scope,bucket)
);
create table if not exists public.reclu_ai_policy (
  service text primary key, enabled boolean not null default false,
  daily_limit integer not null check(daily_limit between 1 and 100),
  monthly_limit integer not null check(monthly_limit between 1 and 1000),
  concurrent_limit integer not null check(concurrent_limit between 1 and 4)
);
insert into public.reclu_ai_policy values ('reclu',false,10,100,1),('amazon-reviews',false,20,200,1)
on conflict (service) do nothing;
create table if not exists public.reclu_ai_jobs (
  id uuid primary key default gen_random_uuid(), service text not null references public.reclu_ai_policy(service),
  operation text not null, dedupe text not null, actor text not null, subject text,
  model text not null, status text not null default 'reserved' check(status in ('reserved','completed','failed')),
  created_at timestamptz not null default now(), completed_at timestamptz,
  unique(service,dedupe)
);
create table if not exists public.reclu_ai_calls (
  id uuid primary key default gen_random_uuid(), job_id uuid not null references public.reclu_ai_jobs(id),
  provider text not null, operation text not null, model text not null,
  request_id text, status integer not null, usage jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists reclu_ai_jobs_created on public.reclu_ai_jobs(service,created_at);

create or replace function public.reclu_rate(p_scope text,p_max integer,p_seconds integer)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare b timestamptz; n integer;
begin
  if p_max < 1 or p_seconds < 1 or p_seconds > 86400 then raise exception 'invalid rate'; end if;
  b := to_timestamp(floor(extract(epoch from now()) / p_seconds) * p_seconds);
  insert into reclu_rate_windows(scope,bucket,n) values(p_scope,b,1)
  on conflict(scope,bucket) do update set n=reclu_rate_windows.n+1 returning reclu_rate_windows.n into n;
  return n <= p_max;
end $$;
create or replace function public.reclu_ai_reserve(p_service text,p_operation text,p_dedupe text,p_actor text,p_subject text,p_model text)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare p reclu_ai_policy; job uuid;
begin
  select * into p from reclu_ai_policy where service=p_service for update;
  if not found or not p.enabled then raise exception 'AI_PAUSED'; end if;
  if exists(select 1 from reclu_ai_jobs where service=p_service and dedupe=p_dedupe) then raise exception 'AI_DUPLICATE'; end if;
  -- Every attempt counts, including failed/time-out attempts. No automatic retries.
  if (select count(*) from reclu_ai_jobs where service=p_service and created_at >= date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') >= p.daily_limit
     or (select count(*) from reclu_ai_jobs where service=p_service and created_at >= date_trunc('month',now() at time zone 'UTC') at time zone 'UTC') >= p.monthly_limit
     or (select count(*) from reclu_ai_jobs where service=p_service and status='reserved') >= p.concurrent_limit
  then raise exception 'AI_QUOTA'; end if;
  insert into reclu_ai_jobs(service,operation,dedupe,actor,subject,model)
  values(p_service,p_operation,p_dedupe,p_actor,p_subject,p_model) returning id into job;
  return job;
end $$;
-- API clients cannot see secrets, PII, admission hashes or the ledger directly.
alter table public.reclu_admissions enable row level security;
alter table public.reclu_rate_windows enable row level security;
alter table public.reclu_ai_policy enable row level security;
alter table public.reclu_ai_jobs enable row level security;
alter table public.reclu_ai_calls enable row level security;
revoke all on public.reclu_admissions,public.reclu_rate_windows,public.reclu_ai_policy,public.reclu_ai_jobs,public.reclu_ai_calls from anon,authenticated;
revoke all on function public.reclu_rate(text,integer,integer),public.reclu_ai_reserve(text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.reclu_rate(text,integer,integer),public.reclu_ai_reserve(text,text,text,text,text,text) to service_role;
grant all on public.reclu_admissions,public.reclu_rate_windows,public.reclu_ai_policy,public.reclu_ai_jobs,public.reclu_ai_calls to service_role;
commit;
