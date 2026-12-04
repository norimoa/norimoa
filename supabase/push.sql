-- 놀이모아 푸시 알림 설정 (Supabase → SQL Editor에 통째로 붙여 넣고 Run · 한 번만)
-- 여러 번 실행해도 괜찮아요.

create extension if not exists pg_net;

-- 1) 서버 전용 설정 (비밀값·발송 키) — 사이트에서는 읽을 수 없어요
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  secret text not null default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  vapid_public text,
  vapid_private jsonb
);
insert into public.push_config (id) values (1) on conflict (id) do nothing;
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;

-- 2) 알림을 받겠다고 한 기기 목록 — 사이트에서는 아래 함수로만 넣고 뺄 수 있어요
create table if not exists public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;

create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into push_subscriptions (endpoint, user_id, p256dh, auth)
  values (p_endpoint, auth.uid(), p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
end;
$$;

create or replace function public.push_unsubscribe(p_endpoint text)
returns void language sql security definer set search_path = public as $$
  delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
$$;

revoke all on function public.push_subscribe(text, text, text) from public, anon;
revoke all on function public.push_unsubscribe(text) from public, anon;
grant execute on function public.push_subscribe(text, text, text) to authenticated;
grant execute on function public.push_unsubscribe(text) to authenticated;

-- 3) 발송 요청 — 데이터베이스 안에서만 부를 수 있어요 (사이트에서 직접 호출 불가)
create or replace function public.push_send(p_user uuid, p_title text, p_body text, p_url text, p_tag text)
returns void language plpgsql security definer set search_path = public as $$
declare s text;
begin
  if p_user is null then return; end if;
  if not exists (select 1 from push_subscriptions where user_id = p_user) then return; end if;
  select secret into s from push_config where id = 1;
  perform net.http_post(
    url := 'https://hcjdvojhfvihiicnbzaz.supabase.co/functions/v1/push',
    body := jsonb_build_object('op', 'send', 'user_id', p_user, 'title', p_title, 'body', p_body, 'url', p_url, 'tag', p_tag),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhjamR2b2poZnZpaGlpY25iemF6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUyMjI3ODEsImV4cCI6MjEwMDc5ODc4MX0.Xc8gPd619zbH5RpEutEAznJVa35MHlwea0oHdNatgso',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhjamR2b2poZnZpaGlpY25iemF6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUyMjI3ODEsImV4cCI6MjEwMDc5ODc4MX0.Xc8gPd619zbH5RpEutEAznJVa35MHlwea0oHdNatgso',
      'x-push-secret', s),
    timeout_milliseconds := 10000
  );
exception when others then null;   -- 알림 발송이 실패해도 좋아요·댓글 저장은 그대로 되도록
end;
$$;
revoke all on function public.push_send(uuid, text, text, text, text) from public, anon, authenticated;

-- 4) 좋아요
create or replace function public.push_on_like()
returns trigger language plpgsql security definer set search_path = public as $$
declare owner uuid; ttl text; nm text;
begin
  select user_id, title into owner, ttl from posts where id = new.post_id;
  if owner is null or owner = new.user_id then return new; end if;
  select nickname into nm from profiles where id = new.user_id;
  perform push_send(owner, '놀이모아',
    coalesce(nullif(nm, ''), '선생님') || '님이 ''' || coalesce(nullif(regexp_replace(ttl, '^#', ''), ''), '놀이') || ''' 놀이를 좋아합니다',
    '/#play=' || new.post_id, 'like-' || new.post_id || '-' || new.user_id);
  return new;
exception when others then return new;
end;
$$;
drop trigger if exists push_on_like on public.likes;
create trigger push_on_like after insert on public.likes
  for each row execute function public.push_on_like();

-- 5) 댓글·답글
create or replace function public.push_on_comment()
returns trigger language plpgsql security definer set search_path = public as $$
declare owner uuid; ttl text; nm text; parent_user uuid; cut text;
begin
  select user_id, title into owner, ttl from posts where id = new.post_id;
  nm := coalesce(nullif(new.author_name, ''), (select nickname from profiles where id = new.user_id), '선생님');
  ttl := coalesce(nullif(regexp_replace(ttl, '^#', ''), ''), '놀이');
  cut := left(coalesce(new.text, ''), 80);
  if owner is not null and owner <> new.user_id then
    perform push_send(owner, '놀이모아', nm || '님이 ''' || ttl || '''에 댓글: "' || cut || '"',
      '/#play=' || new.post_id, 'comment-' || new.id);
  end if;
  if new.parent_id is not null then
    select user_id into parent_user from comments where id = new.parent_id;
    if parent_user is not null and parent_user <> new.user_id and parent_user is distinct from owner then
      perform push_send(parent_user, '놀이모아', nm || '님이 ''' || ttl || '''에서 답글: "' || cut || '"',
        '/#play=' || new.post_id, 'comment-' || new.id);
    end if;
  end if;
  return new;
exception when others then return new;
end;
$$;
drop trigger if exists push_on_comment on public.comments;
create trigger push_on_comment after insert on public.comments
  for each row execute function public.push_on_comment();

-- 6) 팔로우
create or replace function public.push_on_follow()
returns trigger language plpgsql security definer set search_path = public as $$
declare nm text;
begin
  if new.following_id is null or new.following_id = new.follower_id then return new; end if;
  select nickname into nm from profiles where id = new.follower_id;
  perform push_send(new.following_id, '놀이모아',
    coalesce(nullif(nm, ''), '선생님') || '님이 회원님을 팔로우하기 시작했어요',
    '/#notif', 'follow-' || new.follower_id);
  return new;
exception when others then return new;
end;
$$;
drop trigger if exists push_on_follow on public.follows;
create trigger push_on_follow after insert on public.follows
  for each row execute function public.push_on_follow();
