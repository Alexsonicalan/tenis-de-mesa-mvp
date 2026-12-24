-- MVP Tênis de Mesa — esquema inicial para Supabase/PostgreSQL.
-- Execute esta migração antes de supabase/seed.sql.
-- Nenhum segredo deve ser colocado neste arquivo.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.clubs (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  settings jsonb not null default '{"queueThreshold":2,"bestOf":3}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.club_members (
  club_id uuid not null references public.clubs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('admin','organizer','referee')),
  created_at timestamptz not null default now(),
  primary key (club_id, user_id)
);

create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  name text not null,
  pin_hash text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (club_id, name)
);

create table if not exists public.player_devices (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  token_hash text not null unique,
  revoked_at timestamptz,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists public.game_tables (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  number integer not null check (number > 0),
  name text not null,
  left_player_id uuid references public.players(id) on delete set null,
  right_player_id uuid references public.players(id) on delete set null,
  left_sets integer not null default 0 check (left_sets >= 0),
  right_sets integer not null default 0 check (right_sets >= 0),
  status text not null default 'livre' check (status in ('livre','aguardando','chamados','jogando')),
  both_leave_after_decider boolean not null default false,
  sets_to_win integer not null default 2 check (sets_to_win between 1 and 7),
  module text not null default 'normal' check (module in ('normal','competicao')),
  left_points integer not null default 0 check (left_points >= 0),
  right_points integer not null default 0 check (right_points >= 0),
  set_scores jsonb not null default '[]'::jsonb,
  last_message text not null default 'Mesa livre',
  current_match_id uuid,
  updated_at timestamptz not null default now(),
  unique (club_id, number),
  check (left_player_id is null or right_player_id is null or left_player_id <> right_player_id)
);

create table if not exists public.matches (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  table_id uuid not null references public.game_tables(id) on delete cascade,
  left_player_id uuid not null references public.players(id),
  right_player_id uuid not null references public.players(id),
  left_sets integer not null default 0,
  right_sets integer not null default 0,
  status text not null default 'jogando' check (status in ('jogando','finished','cancelled')),
  winner_player_id uuid references public.players(id),
  both_leave boolean not null default false,
  module text not null default 'normal' check (module in ('normal','competicao')),
  set_scores jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

alter table public.game_tables
  add constraint game_tables_current_match_fk
  foreign key (current_match_id) references public.matches(id) on delete set null;

create table if not exists public.queue_entries (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  table_id uuid not null references public.game_tables(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  position numeric not null,
  status text not null default 'waiting' check (status in ('waiting','done','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists queue_entries_one_waiting_per_player
  on public.queue_entries(player_id) where status = 'waiting';
create index if not exists queue_entries_table_position_idx
  on public.queue_entries(table_id, status, position);

-- Esta é a trava central: um jogador só pode ter um estado ativo.
create table if not exists public.player_active_states (
  player_id uuid primary key references public.players(id) on delete cascade,
  club_id uuid not null references public.clubs(id) on delete cascade,
  state text not null check (state in ('aguardando','chamado','jogando','decidindo')),
  table_id uuid not null references public.game_tables(id) on delete cascade,
  queue_entry_id uuid references public.queue_entries(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.return_groups (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  table_id uuid not null references public.game_tables(id) on delete cascade,
  winner_player_id uuid not null references public.players(id) on delete cascade,
  loser_player_id uuid not null references public.players(id) on delete cascade,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.pending_return_decisions (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  table_id uuid not null references public.game_tables(id) on delete cascade,
  player_id uuid not null unique references public.players(id) on delete cascade,
  winner_player_id uuid not null references public.players(id) on delete cascade,
  loser_player_id uuid not null references public.players(id) on delete cascade,
  role text not null check (role in ('vencedor','perdedor')),
  score text not null,
  both_leave boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.tournaments (
  id uuid primary key,
  club_id uuid not null references public.clubs(id) on delete cascade,
  name text not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.tournaments enable row level security;

create table if not exists public.match_events (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs(id) on delete cascade,
  table_id uuid references public.game_tables(id) on delete set null,
  match_id uuid references public.matches(id) on delete set null,
  player_id uuid references public.players(id) on delete set null,
  event_type text not null,
  side text check (side in ('left','right')),
  event_key text unique,
  payload jsonb not null default '{}'::jsonb,
  undone_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists match_events_club_created_idx
  on public.match_events(club_id, created_at desc);

-- RLS -----------------------------------------------------------------------
alter table public.clubs enable row level security;
alter table public.club_members enable row level security;
alter table public.players enable row level security;
alter table public.player_devices enable row level security;
alter table public.game_tables enable row level security;
alter table public.matches enable row level security;
alter table public.queue_entries enable row level security;
alter table public.player_active_states enable row level security;
alter table public.return_groups enable row level security;
alter table public.pending_return_decisions enable row level security;
alter table public.match_events enable row level security;

create or replace function public.is_club_member(p_club_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.club_members
    where club_id = p_club_id and user_id = auth.uid()
  );
$$;

-- Leitura pública apenas do estado operacional necessário para TV/Realtime.
-- players.pin_hash e player_devices.token_hash NÃO são expostos ao anon.
drop policy if exists clubs_public_read on public.clubs;
create policy clubs_public_read on public.clubs for select to anon, authenticated using (true);
drop policy if exists game_tables_public_read on public.game_tables;
create policy game_tables_public_read on public.game_tables for select to anon, authenticated using (true);
drop policy if exists queue_public_read on public.queue_entries;
create policy queue_public_read on public.queue_entries for select to anon, authenticated using (true);
drop policy if exists active_public_read on public.player_active_states;
create policy active_public_read on public.player_active_states for select to anon, authenticated using (true);
drop policy if exists matches_public_read on public.matches;
create policy matches_public_read on public.matches for select to anon, authenticated using (true);

drop policy if exists members_read_own_clubs on public.club_members;
create policy members_read_own_clubs on public.club_members
  for select to authenticated using (user_id = auth.uid() or public.is_club_member(club_id));

drop policy if exists players_member_all on public.players;
create policy players_member_all on public.players
  for all to authenticated
  using (public.is_club_member(club_id))
  with check (public.is_club_member(club_id));

drop policy if exists tables_member_write on public.game_tables;
create policy tables_member_write on public.game_tables
  for insert to authenticated with check (public.is_club_member(club_id));
drop policy if exists tables_member_update on public.game_tables;
create policy tables_member_update on public.game_tables
  for update to authenticated
  using (public.is_club_member(club_id))
  with check (public.is_club_member(club_id));

drop policy if exists pending_decisions_public_read on public.pending_return_decisions;
create policy pending_decisions_public_read on public.pending_return_decisions
  for select to anon, authenticated using (true);
drop policy if exists return_groups_member_read on public.return_groups;
create policy return_groups_member_read on public.return_groups
  for select to authenticated using (public.is_club_member(club_id));
drop policy if exists events_member_read on public.match_events;
create policy events_member_read on public.match_events
  for select to authenticated using (public.is_club_member(club_id));

-- Funções auxiliares ---------------------------------------------------------
create or replace function public.refresh_table_status(p_table_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_occupied integer;
  v_match_id uuid;
begin
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then return; end if;
  v_occupied := (v_table.left_player_id is not null)::integer
              + (v_table.right_player_id is not null)::integer;

  if v_occupied = 2 then
    v_match_id := v_table.current_match_id;
    if v_match_id is null then
      insert into public.matches(club_id, table_id, left_player_id, right_player_id, status, module)
      values (v_table.club_id, p_table_id, v_table.left_player_id, v_table.right_player_id, 'jogando')
      returning id into v_match_id;
    else
      update public.matches set status = 'jogando'
       where id = v_match_id and status <> 'finished';
    end if;
    update public.player_active_states
       set state = 'jogando', table_id = p_table_id, queue_entry_id = null, updated_at = now()
     where player_id in (v_table.left_player_id, v_table.right_player_id);
    update public.game_tables
       set status = 'jogando',
           current_match_id = v_match_id,
           last_message = case when v_table.status = 'jogando' and v_table.current_match_id is not null
             then last_message else 'Partida iniciada automaticamente' end,
           updated_at = now()
     where id = p_table_id;
  else
    update public.game_tables
       set status = case when v_occupied = 1 then 'aguardando' else 'livre' end,
           updated_at = now()
     where id = p_table_id;
  end if;
end;
$$;

create or replace function public.fill_table_from_queue(p_table_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_entry public.queue_entries%rowtype;
begin
  loop
    select * into v_table from public.game_tables where id = p_table_id for update;
    exit when v_table.left_player_id is not null and v_table.right_player_id is not null;

    select * into v_entry
      from public.queue_entries
     where table_id = p_table_id and status = 'waiting'
     order by position, created_at
     limit 1
     for update skip locked;
    exit when not found;

    update public.queue_entries
       set status = 'done', updated_at = now()
     where id = v_entry.id;

    if v_table.left_player_id is null then
      update public.game_tables set left_player_id = v_entry.player_id, updated_at = now() where id = p_table_id;
    else
      update public.game_tables set right_player_id = v_entry.player_id, updated_at = now() where id = p_table_id;
    end if;

    update public.player_active_states
       set state = 'chamado', table_id = p_table_id, queue_entry_id = null, updated_at = now()
     where player_id = v_entry.player_id;
  end loop;
  perform public.refresh_table_status(p_table_id);
end;
$$;

create or replace function public.player_id_from_token(p_token text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select d.player_id
    from public.player_devices d
    join public.players p on p.id = d.player_id
   where d.token_hash = encode(extensions.digest(coalesce(p_token,''), 'sha256'), 'hex')
     and d.revoked_at is null
     and p.active;
$$;

-- Estado público no mesmo formato consumido pelo frontend -------------------
create or replace function public.get_public_state(p_club_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
  v_result jsonb;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;

  select jsonb_build_object(
    'version', 1,
    'club', jsonb_build_object('id', v_club.id, 'name', v_club.name, 'slug', v_club.slug),
    'settings', v_club.settings,
    'viewerIsAdmin', exists (
      select 1 from public.club_members
       where club_id = v_club.id and user_id = auth.uid()
         and role in ('admin','professor','arbitro')
    ),
    'players', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'active', p.active)
                       order by p.name)
        from public.players p
       where p.club_id = v_club.id and p.active
    ), '[]'::jsonb),
    'tables', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', t.id,
          'number', t.number,
          'name', t.name,
          'leftPlayerId', t.left_player_id,
          'rightPlayerId', t.right_player_id,
          'leftSets', t.left_sets,
          'rightSets', t.right_sets,
          'status', t.status,
          'bothLeaveAfterDecider', t.both_leave_after_decider,
          'setsToWin', t.sets_to_win,
          'module', t.module,
          'leftPoints', t.left_points,
          'rightPoints', t.right_points,
          'setScores', t.set_scores,
          'lastMessage', t.last_message,
          'queue', coalesce((
            select jsonb_agg(q.player_id order by q.position, q.created_at)
              from public.queue_entries q
             where q.table_id = t.id and q.status = 'waiting'
          ), '[]'::jsonb)
        ) order by t.number)
        from public.game_tables t
       where t.club_id = v_club.id
    ), '[]'::jsonb),
    'lastSetEvent', (
      select jsonb_build_object(
        'playerId', e.player_id,
        'tableId', e.table_id,
        'createdAt', e.created_at
      )
        from public.match_events e
       where e.club_id = v_club.id and e.event_type = 'set_recorded' and e.undone_at is null
       order by e.created_at desc limit 1
    ),
    'pendingDecisions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', d.id,
        'tableId', d.table_id,
        'tableNumber', t.number,
        'playerId', d.player_id,
        'winnerId', d.winner_player_id,
        'loserId', d.loser_player_id,
        'role', d.role,
        'score', d.score,
        'bothLeave', d.both_leave,
        'createdAt', d.created_at
      ) order by d.created_at)
        from public.pending_return_decisions d
        join public.game_tables t on t.id = d.table_id
       where d.club_id = v_club.id
    ), '[]'::jsonb),
    'championships', coalesce((
      select jsonb_agg(t.data order by t.updated_at desc)
        from public.tournaments t where t.club_id = v_club.id
    ), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', m.id,
          'tableNumber', t.number,
          'leftId', m.left_player_id,
          'rightId', m.right_player_id,
          'winnerId', m.winner_player_id,
          'loserId', case when m.winner_player_id = m.left_player_id
                           then m.right_player_id else m.left_player_id end,
          'score', m.left_sets || ' a ' || m.right_sets,
          'leftSets', m.left_sets,
          'rightSets', m.right_sets,
          'module', m.module,
          'setScores', m.set_scores,
          'bothLeave', m.both_leave,
          'createdAt', m.finished_at
        ) order by m.finished_at desc)
        from (
          select * from public.matches
           where club_id = v_club.id and status = 'finished'
           order by finished_at desc limit 200
        ) m
        join public.game_tables t on t.id = m.table_id
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- Identificação rápida: nome cadastrado + PIN de 4 números ------------------
create or replace function public.identify_player(
  p_club_slug text,
  p_player_id uuid,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player public.players%rowtype;
  v_token text;
begin
  if p_pin !~ '^[0-9]{4}$' then raise exception 'Informe o código pessoal de 4 números.'; end if;

  select p.* into v_player
    from public.players p
    join public.clubs c on c.id = p.club_id
   where c.slug = p_club_slug and p.id = p_player_id and p.active;
  if not found then raise exception 'Jogador não encontrado.'; end if;
  if extensions.crypt(p_pin, v_player.pin_hash) <> v_player.pin_hash then
    raise exception 'Código pessoal incorreto.';
  end if;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.player_devices(player_id, token_hash)
  values (v_player.id, encode(extensions.digest(v_token, 'sha256'), 'hex'));

  return jsonb_build_object(
    'token', v_token,
    'player', jsonb_build_object('id', v_player.id, 'name', v_player.name)
  );
end;
$$;

-- Fila com trava de um único estado ativo ------------------------------------
create or replace function public.join_queue(
  p_token text,
  p_table_id uuid,
  p_transfer boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_player public.players%rowtype;
  v_table public.game_tables%rowtype;
  v_active public.player_active_states%rowtype;
  v_entry_id uuid;
  v_position numeric;
  v_group public.return_groups%rowtype;
  v_loser_position numeric;
  v_previous_position numeric;
  v_queue_count integer;
  v_message text;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado. Identifique-se novamente.'; end if;

  perform pg_advisory_xact_lock(hashtext(v_player_id::text));
  select * into v_player from public.players where id = v_player_id;
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found or v_table.club_id <> v_player.club_id then raise exception 'Mesa não encontrada.'; end if;

  select * into v_active from public.player_active_states where player_id = v_player_id for update;
  if found and v_active.state = 'decidindo' and v_active.table_id = p_table_id then
    return public.decide_continue_queue(p_token);
  end if;
  if found and v_active.table_id = p_table_id then
    return jsonb_build_object('ok', true, 'alreadyActive', true,
      'message', 'Você já está nesta mesa ou na fila dela.');
  end if;
  if found and v_active.state <> 'decidindo' and not p_transfer then
    raise exception 'Você já está em outra mesa. Confirme a transferência para trocar.';
  end if;
  if found and v_active.state not in ('aguardando','decidindo') then
    raise exception 'Quem já foi chamado ou está jogando não pode transferir de mesa.';
  end if;
  if found then
    update public.queue_entries set status = 'cancelled', updated_at = now()
     where id = v_active.queue_entry_id;
    delete from public.pending_return_decisions where player_id = v_player_id;
    delete from public.player_active_states where player_id = v_player_id;
  end if;

  update public.return_groups set active = false
   where active and table_id <> p_table_id
     and (winner_player_id = v_player_id or loser_player_id = v_player_id);

  select count(*) into v_queue_count
    from public.queue_entries where table_id = p_table_id and status = 'waiting';

  if (v_table.left_player_id is null or v_table.right_player_id is null) and v_queue_count = 0 then
    if v_table.left_player_id is null then
      update public.game_tables set left_player_id = v_player_id where id = p_table_id;
    else
      update public.game_tables set right_player_id = v_player_id where id = p_table_id;
    end if;
    insert into public.player_active_states(player_id, club_id, state, table_id)
    values (v_player_id, v_player.club_id, 'chamado', p_table_id);
    perform public.refresh_table_status(p_table_id);
    v_message := 'Você foi chamado para a ' || v_table.name || '.';
  else
    select coalesce(max(position), 0) + 1000 into v_position
      from public.queue_entries where table_id = p_table_id and status = 'waiting';

    select * into v_group
      from public.return_groups
     where active and table_id = p_table_id
       and (winner_player_id = v_player_id or loser_player_id = v_player_id)
     order by created_at desc limit 1;

    if found and v_group.winner_player_id = v_player_id then
      select position into v_loser_position
        from public.queue_entries
       where table_id = p_table_id and player_id = v_group.loser_player_id and status = 'waiting';
      if v_loser_position is not null then
        select max(position) into v_previous_position
          from public.queue_entries
         where table_id = p_table_id and status = 'waiting' and position < v_loser_position;
        v_position := case when v_previous_position is null
                           then v_loser_position - 500
                           else (v_previous_position + v_loser_position) / 2 end;
        update public.return_groups set active = false where id = v_group.id;
      end if;
    end if;

    insert into public.queue_entries(club_id, table_id, player_id, position)
    values (v_player.club_id, p_table_id, v_player_id, v_position)
    returning id into v_entry_id;

    insert into public.player_active_states(player_id, club_id, state, table_id, queue_entry_id)
    values (v_player_id, v_player.club_id, 'aguardando', p_table_id, v_entry_id);

    if v_group.id is not null and v_group.loser_player_id = v_player_id and exists (
      select 1 from public.queue_entries
       where table_id = p_table_id and player_id = v_group.winner_player_id and status = 'waiting'
    ) then
      update public.return_groups set active = false where id = v_group.id;
    end if;

    select count(*) into v_queue_count
      from public.queue_entries
     where table_id = p_table_id and status = 'waiting' and position <= v_position;
    v_message := 'Você entrou na fila da ' || v_table.name || ', posição ' || v_queue_count || '.';
  end if;

  update public.player_devices set last_seen_at = now()
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
  return jsonb_build_object('ok', true, 'message', v_message);
end;
$$;

create or replace function public.leave_queue(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_active public.player_active_states%rowtype;
  v_table public.game_tables%rowtype;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado.'; end if;
  perform pg_advisory_xact_lock(hashtext(v_player_id::text));

  select * into v_active from public.player_active_states where player_id = v_player_id for update;
  if not found then return jsonb_build_object('ok', true, 'message', 'Você não está em nenhuma fila.'); end if;
  if v_active.state = 'jogando' then raise exception 'Quem está jogando não pode sair pela tela da fila.'; end if;
  if v_active.state = 'decidindo' then return public.decline_pending_decision(p_token); end if;

  select * into v_table from public.game_tables where id = v_active.table_id for update;
  if v_active.state = 'aguardando' then
    update public.queue_entries set status = 'cancelled', updated_at = now()
     where id = v_active.queue_entry_id;
  else
    update public.game_tables
       set left_player_id = case when left_player_id = v_player_id then null else left_player_id end,
           right_player_id = case when right_player_id = v_player_id then null else right_player_id end,
           left_sets = 0, right_sets = 0, both_leave_after_decider = false,
           status = 'livre', updated_at = now()
     where id = v_active.table_id;
  end if;

  delete from public.player_active_states where player_id = v_player_id;
  update public.return_groups set active = false
   where winner_player_id = v_player_id or loser_player_id = v_player_id;
  if v_active.state = 'chamado' then perform public.fill_table_from_queue(v_active.table_id); end if;

  return jsonb_build_object('ok', true, 'message', 'Você saiu da ' || v_table.name || '.');
end;
$$;

-- Controle autenticado --------------------------------------------------------
create or replace function public.start_match(p_table_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_match_id uuid;
begin
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  if v_table.left_player_id is null or v_table.right_player_id is null then
    raise exception 'A mesa ainda não tem dois jogadores.';
  end if;

  if v_table.current_match_id is null then
    insert into public.matches(club_id, table_id, left_player_id, right_player_id)
    values (v_table.club_id, v_table.id, v_table.left_player_id, v_table.right_player_id)
    returning id into v_match_id;
  else
    v_match_id := v_table.current_match_id;
  end if;

  update public.game_tables
     set status = 'jogando', current_match_id = v_match_id,
         last_message = 'Partida em andamento', updated_at = now()
   where id = p_table_id;
  update public.player_active_states set state = 'jogando', updated_at = now()
   where table_id = p_table_id and player_id in (v_table.left_player_id, v_table.right_player_id);

  return jsonb_build_object('ok', true, 'message', 'Partida iniciada na ' || v_table.name || '.');
end;
$$;

create or replace function public.record_set_winner_internal(
  p_table_id uuid,
  p_side text,
  p_event_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_club public.clubs%rowtype;
  v_existing public.match_events%rowtype;
  v_snapshot jsonb;
  v_left_sets integer;
  v_right_sets integer;
  v_winner_id uuid;
  v_loser_id uuid;
  v_queue_count integer;
  v_threshold integer;
  v_both_leave boolean;
  v_match_id uuid;
begin
  if p_side not in ('left','right') then raise exception 'Lado inválido.'; end if;
  if coalesce(trim(p_event_key), '') = '' then raise exception 'Chave do evento obrigatória.'; end if;

  select * into v_existing from public.match_events where event_key = p_event_key;
  if found then return v_existing.payload -> 'result'; end if;

  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if v_table.status <> 'jogando' then raise exception 'Inicie a partida antes de registrar o set.'; end if;

  select * into v_club from public.clubs where id = v_table.club_id;
  v_threshold := coalesce((v_club.settings ->> 'queueThreshold')::integer, 2);
  select count(*) into v_queue_count
    from public.queue_entries where table_id = p_table_id and status = 'waiting';

  -- Fotografia para desfazer com segurança.
  select jsonb_build_object(
    'table', to_jsonb(v_table),
    'queue', coalesce((select jsonb_agg(to_jsonb(q) order by q.position)
                         from public.queue_entries q where q.table_id = p_table_id), '[]'::jsonb),
    'active', coalesce((select jsonb_agg(to_jsonb(a))
                          from public.player_active_states a where a.club_id = v_table.club_id), '[]'::jsonb),
    'returnGroups', coalesce((select jsonb_agg(to_jsonb(r))
                                from public.return_groups r where r.table_id = p_table_id), '[]'::jsonb),
    'pendingDecisions', coalesce((select jsonb_agg(to_jsonb(d))
                                    from public.pending_return_decisions d
                                   where d.club_id = v_table.club_id), '[]'::jsonb),
    'matchIds', coalesce((select jsonb_agg(m.id)
                            from public.matches m where m.club_id = v_table.club_id), '[]'::jsonb)
  ) into v_snapshot;

  v_left_sets := v_table.left_sets + case when p_side = 'left' then 1 else 0 end;
  v_right_sets := v_table.right_sets + case when p_side = 'right' then 1 else 0 end;
  v_winner_id := case when p_side = 'left' then v_table.left_player_id else v_table.right_player_id end;
  v_loser_id := case when p_side = 'left' then v_table.right_player_id else v_table.left_player_id end;

  if coalesce(v_table.sets_to_win, 2) > 1
     and v_left_sets = coalesce(v_table.sets_to_win, 2) - 1
     and v_right_sets = coalesce(v_table.sets_to_win, 2) - 1 then
    update public.game_tables
       set left_sets = v_left_sets, right_sets = v_right_sets,
           both_leave_after_decider = v_queue_count >= v_threshold,
           last_message = case when v_queue_count >= v_threshold
             then v_left_sets || ' a ' || v_right_sets || ': haverá set decisivo e depois os dois sairão'
             else v_left_sets || ' a ' || v_right_sets || ': set decisivo' end,
           updated_at = now()
     where id = p_table_id;
    if v_table.current_match_id is not null then
      update public.matches set left_sets = v_left_sets, right_sets = v_right_sets
       where id = v_table.current_match_id;
    end if;
    insert into public.match_events(club_id, table_id, match_id, player_id, event_type, side, event_key, payload)
    values (v_table.club_id, p_table_id, v_table.current_match_id, v_winner_id,
            'set_recorded', p_side, p_event_key,
            jsonb_build_object('snapshot', v_snapshot,
              'result', jsonb_build_object('ok', true, 'finished', false, 'score', '1 a 1',
                'message', 'Set registrado: 1 a 1.')));
    return jsonb_build_object('ok', true, 'finished', false,
      'score', v_left_sets || ' a ' || v_right_sets,
      'message', 'Set registrado: ' || v_left_sets || ' a ' || v_right_sets || '.');
  end if;

  if (p_side = 'left' and v_left_sets < coalesce(v_table.sets_to_win, 2))
     or (p_side = 'right' and v_right_sets < coalesce(v_table.sets_to_win, 2)) then
    update public.game_tables
       set left_sets = v_left_sets, right_sets = v_right_sets,
           last_message = 'Set registrado: ' || v_left_sets || ' a ' || v_right_sets,
           updated_at = now()
     where id = p_table_id;
    if v_table.current_match_id is not null then
      update public.matches set left_sets = v_left_sets, right_sets = v_right_sets
       where id = v_table.current_match_id;
    end if;
    insert into public.match_events(club_id, table_id, match_id, player_id, event_type, side, event_key, payload)
    values (v_table.club_id, p_table_id, v_table.current_match_id, v_winner_id,
            'set_recorded', p_side, p_event_key,
            jsonb_build_object('snapshot', v_snapshot,
              'result', jsonb_build_object('ok', true, 'finished', false,
                'score', v_left_sets || ' a ' || v_right_sets,
                'message', 'Set registrado.')));
    return jsonb_build_object('ok', true, 'finished', false,
      'score', v_left_sets || ' a ' || v_right_sets, 'message', 'Set registrado.');
  end if;

  v_both_leave := ((p_side = 'left' and v_right_sets = v_left_sets - 1)
                    or (p_side = 'right' and v_left_sets = v_right_sets - 1))
    and (v_table.both_leave_after_decider or v_queue_count >= v_threshold);
  v_match_id := v_table.current_match_id;
  if v_match_id is null then
    insert into public.matches(club_id, table_id, left_player_id, right_player_id, module, set_scores)
    values (v_table.club_id, p_table_id, v_table.left_player_id, v_table.right_player_id, v_table.module, v_table.set_scores)
    returning id into v_match_id;
  end if;
  update public.matches
     set left_sets = v_left_sets, right_sets = v_right_sets, status = 'finished',
         winner_player_id = v_winner_id, both_leave = v_both_leave, finished_at = now(),
         module = v_table.module, set_scores = v_table.set_scores
   where id = v_match_id;

  delete from public.pending_return_decisions
   where player_id in (v_winner_id, v_loser_id);
  insert into public.pending_return_decisions(
    club_id, table_id, player_id, winner_player_id, loser_player_id, role, score, both_leave)
  values
    (v_table.club_id, p_table_id, v_loser_id, v_winner_id, v_loser_id, 'perdedor',
     v_left_sets || ' a ' || v_right_sets, v_both_leave);
  if v_both_leave then
    insert into public.pending_return_decisions(
      club_id, table_id, player_id, winner_player_id, loser_player_id, role, score, both_leave)
    values
      (v_table.club_id, p_table_id, v_winner_id, v_winner_id, v_loser_id, 'vencedor',
       v_left_sets || ' a ' || v_right_sets, true);
    update public.player_active_states
       set state = 'decidindo', queue_entry_id = null, updated_at = now()
     where player_id in (v_table.left_player_id, v_table.right_player_id);
    update public.game_tables
       set left_player_id = null, right_player_id = null, left_sets = 0, right_sets = 0,
           left_points = 0, right_points = 0, set_scores = '[]'::jsonb,
           both_leave_after_decider = false, current_match_id = null, status = 'livre',
           last_message = 'Set decisivo encerrado: os dois saíram e os próximos foram chamados',
           updated_at = now()
     where id = p_table_id;
    insert into public.return_groups(club_id, table_id, winner_player_id, loser_player_id)
    values (v_table.club_id, p_table_id, v_winner_id, v_loser_id);
  else
    update public.player_active_states
       set state = 'decidindo', queue_entry_id = null, updated_at = now()
     where player_id = v_loser_id;
    update public.game_tables
       set left_player_id = case when p_side = 'left' then left_player_id else null end,
           right_player_id = case when p_side = 'right' then right_player_id else null end,
           left_sets = 0, right_sets = 0, left_points = 0, right_points = 0,
           set_scores = '[]'::jsonb, both_leave_after_decider = false,
           current_match_id = null, status = 'aguardando',
           last_message = 'Vencedor permaneceu e o próximo foi chamado', updated_at = now()
     where id = p_table_id;
    update public.player_active_states set state = 'chamado', updated_at = now()
     where player_id = v_winner_id;
  end if;

  perform public.fill_table_from_queue(p_table_id);
  insert into public.match_events(club_id, table_id, match_id, player_id, event_type, side, event_key, payload)
  values (v_table.club_id, p_table_id, v_match_id, v_winner_id,
          'set_recorded', p_side, p_event_key,
          jsonb_build_object('snapshot', v_snapshot,
            'result', jsonb_build_object('ok', true, 'finished', true,
              'score', v_left_sets || ' a ' || v_right_sets,
              'bothLeave', v_both_leave,
              'message', case when v_both_leave
                then 'Partida encerrada: os dois saíram.'
                else 'Partida encerrada: vencedor permaneceu.' end)));

  return jsonb_build_object('ok', true, 'finished', true,
    'score', v_left_sets || ' a ' || v_right_sets, 'bothLeave', v_both_leave,
    'message', case when v_both_leave
      then 'Partida encerrada: os dois saíram.'
      else 'Partida encerrada: vencedor permaneceu.' end);
end;
$$;

create or replace function public.undo_last_record_internal(p_club_slug text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
  v_event public.match_events%rowtype;
  v_snapshot jsonb;
  v_table_id uuid;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;

  select * into v_event
    from public.match_events
   where club_id = v_club.id and event_type = 'set_recorded' and undone_at is null
   order by created_at desc limit 1 for update;
  if not found then raise exception 'Não há clique para desfazer.'; end if;

  v_snapshot := v_event.payload -> 'snapshot';
  v_table_id := v_event.table_id;

  delete from public.matches
   where club_id = v_club.id
     and not (id::text = any (select jsonb_array_elements_text(v_snapshot -> 'matchIds')));

  delete from public.queue_entries where table_id = v_table_id;
  insert into public.queue_entries
  select * from jsonb_populate_recordset(null::public.queue_entries, v_snapshot -> 'queue');

  delete from public.player_active_states where club_id = v_club.id;
  insert into public.player_active_states
  select * from jsonb_populate_recordset(null::public.player_active_states, v_snapshot -> 'active');

  delete from public.return_groups where table_id = v_table_id;
  insert into public.return_groups
  select * from jsonb_populate_recordset(null::public.return_groups, v_snapshot -> 'returnGroups');

  delete from public.pending_return_decisions where club_id = v_club.id;
  insert into public.pending_return_decisions
  select * from jsonb_populate_recordset(
    null::public.pending_return_decisions,
    coalesce(v_snapshot -> 'pendingDecisions', '[]'::jsonb));

  update public.game_tables t
     set left_player_id = s.left_player_id,
         right_player_id = s.right_player_id,
         left_sets = s.left_sets,
         right_sets = s.right_sets,
         status = s.status,
         both_leave_after_decider = s.both_leave_after_decider,
         last_message = s.last_message,
         current_match_id = s.current_match_id,
         updated_at = now()
    from jsonb_populate_record(null::public.game_tables, v_snapshot -> 'table') s
   where t.id = s.id;

  update public.match_events set undone_at = now() where id = v_event.id;
  return jsonb_build_object('ok', true, 'message', 'Último registro desfeito.');
end;
$$;

create or replace function public.admin_add_player(
  p_club_slug text,
  p_name text,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
  v_player public.players%rowtype;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;
  if length(trim(coalesce(p_name,''))) < 2 then raise exception 'Informe o nome do jogador.'; end if;
  if p_pin !~ '^[0-9]{4}$' then raise exception 'O código pessoal deve ter 4 números.'; end if;

  insert into public.players(club_id, name, pin_hash)
  values (v_club.id, trim(regexp_replace(p_name, '\s+', ' ', 'g')), extensions.crypt(p_pin, extensions.gen_salt('bf')))
  returning * into v_player;
  return jsonb_build_object('ok', true, 'message', v_player.name || ' cadastrado.',
    'player', jsonb_build_object('id', v_player.id, 'name', v_player.name));
end;
$$;

create or replace function public.admin_update_settings(
  p_club_slug text,
  p_queue_threshold integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_club public.clubs%rowtype;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;
  if p_queue_threshold < 0 or p_queue_threshold > 30 then raise exception 'Limite inválido.'; end if;
  update public.clubs
     set settings = settings || jsonb_build_object('queueThreshold', p_queue_threshold)
   where id = v_club.id;
  return jsonb_build_object('ok', true, 'message', 'Configuração salva.');
end;
$$;

create or replace function public.admin_reset_table(p_table_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_table public.game_tables%rowtype;
begin
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;

  update public.queue_entries set status = 'cancelled', updated_at = now()
   where table_id = p_table_id and status = 'waiting';
  delete from public.pending_return_decisions where table_id = p_table_id;
  delete from public.player_active_states where table_id = p_table_id;
  update public.return_groups set active = false where table_id = p_table_id;
  update public.matches set status = 'cancelled', finished_at = now()
   where id = v_table.current_match_id and status = 'jogando';
  update public.game_tables
     set left_player_id = null, right_player_id = null, left_sets = 0, right_sets = 0,
         status = 'livre', both_leave_after_decider = false, current_match_id = null,
         last_message = 'Mesa livre', updated_at = now()
   where id = p_table_id;
  return jsonb_build_object('ok', true, 'message', v_table.name || ' reiniciada.');
end;
$$;

-- Permissões das RPCs ---------------------------------------------------------
revoke all on function public.is_club_member(uuid) from public;
revoke all on function public.refresh_table_status(uuid) from public;
revoke all on function public.fill_table_from_queue(uuid) from public;
revoke all on function public.player_id_from_token(text) from public;

grant execute on function public.is_club_member(uuid) to authenticated;
grant execute on function public.get_public_state(text) to anon, authenticated;
grant execute on function public.identify_player(text, uuid, text) to anon, authenticated;
grant execute on function public.join_queue(text, uuid, boolean) to anon, authenticated;
grant execute on function public.leave_queue(text) to anon, authenticated;
grant execute on function public.start_match(uuid) to authenticated;
grant execute on function public.record_set_winner(uuid, text, text) to authenticated;
grant execute on function public.undo_last_record(text) to authenticated;
grant execute on function public.admin_add_player(text, text, text) to authenticated;
grant execute on function public.admin_update_settings(text, integer) to authenticated;
grant execute on function public.admin_reset_table(uuid) to authenticated;

-- Realtime para TV/celulares. Se já estiverem na publicação, o bloco ignora.
do $$
begin
  begin
    alter publication supabase_realtime add table public.game_tables;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.queue_entries;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.player_active_states;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.pending_return_decisions;
  exception when duplicate_object then null;
  end;
end $$;

create or replace function public.admin_assign_players(
  p_table_id uuid,
  p_left_player_id uuid,
  p_right_player_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_left public.players%rowtype;
  v_right public.players%rowtype;
  v_other_id uuid;
begin
  if p_left_player_id is null or p_right_player_id is null then
    raise exception 'Escolha os dois atletas.';
  end if;
  if p_left_player_id = p_right_player_id then
    raise exception 'Escolha dois atletas diferentes.';
  end if;

  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;

  select * into v_left from public.players
   where id = p_left_player_id and club_id = v_table.club_id and active;
  if not found then raise exception 'Atleta da esquerda não encontrado.'; end if;
  select * into v_right from public.players
   where id = p_right_player_id and club_id = v_table.club_id and active;
  if not found then raise exception 'Atleta da direita não encontrado.'; end if;

  -- Mantém um único estado ativo: tira os escolhidos de filas e outras mesas.
  update public.queue_entries
     set status = 'cancelled', updated_at = now()
   where player_id in (p_left_player_id, p_right_player_id) and status = 'waiting';
  delete from public.pending_return_decisions where player_id in (p_left_player_id, p_right_player_id);
  delete from public.player_active_states
   where player_id in (p_left_player_id, p_right_player_id);
  update public.return_groups
     set active = false
   where club_id = v_table.club_id
     and (winner_player_id in (p_left_player_id, p_right_player_id)
       or loser_player_id in (p_left_player_id, p_right_player_id));

  for v_other_id in
    select id from public.game_tables
     where club_id = v_table.club_id and id <> p_table_id
       and (left_player_id in (p_left_player_id, p_right_player_id)
         or right_player_id in (p_left_player_id, p_right_player_id))
  loop
    update public.matches m
       set status = 'cancelled', finished_at = now()
      from public.game_tables t
     where t.id = v_other_id and m.id = t.current_match_id and m.status = 'jogando';
    update public.game_tables
       set left_player_id = case when left_player_id in (p_left_player_id, p_right_player_id) then null else left_player_id end,
           right_player_id = case when right_player_id in (p_left_player_id, p_right_player_id) then null else right_player_id end,
           left_sets = 0, right_sets = 0, both_leave_after_decider = false,
           current_match_id = null, updated_at = now()
     where id = v_other_id;
    perform public.fill_table_from_queue(v_other_id);
  end loop;

  update public.matches
     set status = 'cancelled', finished_at = now()
   where id = v_table.current_match_id and status = 'jogando';

  -- Quem estava na mesa alvo e não foi escolhido deixa de estar ativo.
  delete from public.pending_return_decisions where table_id = p_table_id;
  delete from public.player_active_states where table_id = p_table_id;

  update public.game_tables
     set left_player_id = p_left_player_id,
         right_player_id = p_right_player_id,
         left_sets = 0,
         right_sets = 0,
         both_leave_after_decider = false,
         current_match_id = null,
         status = 'chamados',
         last_message = 'Atletas definidos pelo administrador',
         updated_at = now()
   where id = p_table_id;

  insert into public.player_active_states(club_id, player_id, table_id, state)
  values
    (v_table.club_id, p_left_player_id, p_table_id, 'chamado'),
    (v_table.club_id, p_right_player_id, p_table_id, 'chamado')
  on conflict (player_id) do update
    set club_id = excluded.club_id,
        table_id = excluded.table_id,
        queue_entry_id = null,
        state = excluded.state,
        updated_at = now();

  perform public.refresh_table_status(p_table_id);

  insert into public.match_events(club_id, table_id, player_id, event_type, payload)
  values (v_table.club_id, p_table_id, p_left_player_id, 'admin_assign_players',
          jsonb_build_object('leftPlayerId', p_left_player_id, 'rightPlayerId', p_right_player_id));

  return jsonb_build_object(
    'ok', true,
    'message', v_left.name || ' e ' || v_right.name || ' colocados na ' || v_table.name ||
               ' e a partida foi iniciada automaticamente.'
  );
end;
$$;

create or replace function public.admin_define_winner(
  p_table_id uuid,
  p_winner_side text,
  p_loser_sets integer default 0,
  p_winner_sets integer default 2
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_club public.clubs%rowtype;
  v_winner_id uuid;
  v_loser_id uuid;
  v_winner_name text;
  v_loser_name text;
  v_queue_count integer;
  v_threshold integer;
  v_result jsonb;
begin
  if p_winner_side not in ('left', 'right') then raise exception 'Lado inválido.'; end if;
  if p_winner_sets < 1 or p_winner_sets > 7 or p_loser_sets < 0 or p_loser_sets >= p_winner_sets then
    raise exception 'Placar inválido. O vencedor precisa ter mais sets que o perdedor, até 7.';
  end if;

  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  if v_table.left_player_id is null or v_table.right_player_id is null then
    raise exception 'Coloque dois atletas na mesa primeiro.';
  end if;

  v_winner_id := case when p_winner_side = 'left' then v_table.left_player_id else v_table.right_player_id end;
  v_loser_id := case when p_winner_side = 'left' then v_table.right_player_id else v_table.left_player_id end;
  select name into v_winner_name from public.players where id = v_winner_id;
  select name into v_loser_name from public.players where id = v_loser_id;
  select * into v_club from public.clubs where id = v_table.club_id;
  v_threshold := coalesce((v_club.settings ->> 'queueThreshold')::integer, 2);
  select count(*) into v_queue_count
    from public.queue_entries where table_id = p_table_id and status = 'waiting';

  -- Prepara o placar um set antes do fim e reaproveita a regra do rodízio.
  if v_table.current_match_id is not null then
    update public.matches
       set left_player_id = v_table.left_player_id,
           right_player_id = v_table.right_player_id,
           left_sets = case when p_winner_side = 'left' then p_winner_sets - 1 else p_loser_sets end,
           right_sets = case when p_winner_side = 'right' then p_winner_sets - 1 else p_loser_sets end,
           status = 'jogando',
           winner_player_id = null,
           finished_at = null
     where id = v_table.current_match_id;
  end if;

  update public.game_tables
     set left_sets = case when p_winner_side = 'left' then p_winner_sets - 1 else p_loser_sets end,
         right_sets = case when p_winner_side = 'right' then p_winner_sets - 1 else p_loser_sets end,
         both_leave_after_decider = p_loser_sets = p_winner_sets - 1 and v_queue_count >= v_threshold,
         status = 'jogando',
         updated_at = now()
   where id = p_table_id;
  update public.player_active_states
     set state = 'jogando', updated_at = now()
   where table_id = p_table_id and player_id in (v_winner_id, v_loser_id);

  v_result := public.record_set_winner(
    p_table_id,
    p_winner_side,
    'admin-define-winner-' || gen_random_uuid()::text
  );

  return v_result || jsonb_build_object(
    'winnerId', v_winner_id,
    'loserId', v_loser_id,
    'message', v_winner_name || ' ganhou de ' || v_loser_name || ' por ' || p_winner_sets || ' a ' || p_loser_sets || '.'
  );
end;
$$;

grant execute on function public.admin_assign_players(uuid, uuid, uuid) to authenticated;
grant execute on function public.admin_define_winner(uuid, text, integer, integer) to authenticated;


create or replace function public.admin_set_sets_to_win(
  p_table_id uuid,
  p_sets_to_win integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
begin
  if p_sets_to_win < 1 or p_sets_to_win > 7 then
    raise exception 'Informe de 1 a 7 sets para vencer.';
  end if;
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  update public.game_tables
     set sets_to_win = p_sets_to_win,
         last_message = 'Formato da ' || v_table.name || ': vence quem chegar primeiro a '
           || p_sets_to_win || case when p_sets_to_win = 1 then ' set.' else ' sets.' end,
         updated_at = now()
   where id = p_table_id;
  return jsonb_build_object('ok', true,
    'message', 'Formato salvo: vence quem chegar primeiro a ' || p_sets_to_win || ' sets.');
end;
$$;

grant execute on function public.admin_set_sets_to_win(uuid, integer) to authenticated;


create or replace function public.admin_set_table_module(
  p_table_id uuid,
  p_module text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
begin
  if p_module not in ('normal', 'competicao') then raise exception 'Módulo inválido.'; end if;
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  update public.game_tables
     set module = p_module, left_points = 0, right_points = 0, set_scores = '[]'::jsonb,
         last_message = case when p_module = 'competicao'
           then v_table.name || ' no módulo competição: pontos marcados um a um.'
           else v_table.name || ' no módulo jogos nas mesas (rodízio).' end,
         updated_at = now()
   where id = p_table_id;
  return jsonb_build_object('ok', true, 'message',
    case when p_module = 'competicao' then 'Módulo competição salvo nesta mesa.'
         else 'Módulo jogos nas mesas salvo nesta mesa.' end);
end;
$$;

grant execute on function public.admin_set_table_module(uuid, text) to authenticated;

-- Módulo competição: árbitro marca ponto a ponto.
-- Set termina com 11 pontos e vantagem mínima de 2.
create or replace function public.record_point(
  p_table_id uuid,
  p_side text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_left integer;
  v_right integer;
  v_mine integer;
  v_theirs integer;
  v_scores jsonb;
  v_result jsonb;
begin
  if p_side not in ('left', 'right') then raise exception 'Lado inválido.'; end if;
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  if v_table.module <> 'competicao' then
    raise exception 'Esta mesa não está no módulo competição.';
  end if;
  if v_table.status <> 'jogando' then
    raise exception 'Inicie a partida antes de marcar pontos.';
  end if;

  v_left := v_table.left_points + case when p_side = 'left' then 1 else 0 end;
  v_right := v_table.right_points + case when p_side = 'right' then 1 else 0 end;
  v_mine := case when p_side = 'left' then v_left else v_right end;
  v_theirs := case when p_side = 'left' then v_right else v_left end;

  if v_mine >= 11 and v_mine - v_theirs >= 2 then
    v_scores := coalesce(v_table.set_scores, '[]'::jsonb)
      || jsonb_build_array(jsonb_build_object('left', v_left, 'right', v_right));
    update public.game_tables
       set left_points = 0, right_points = 0, set_scores = v_scores, updated_at = now()
     where id = p_table_id;
    if v_table.current_match_id is not null then
      update public.matches set set_scores = v_scores, module = 'competicao'
       where id = v_table.current_match_id;
    end if;
    v_result := public.record_set_winner(
      p_table_id, p_side, 'point-set-' || gen_random_uuid()::text);
    return v_result || jsonb_build_object('setFinished', true,
      'setScore', v_left || ' a ' || v_right);
  end if;

  update public.game_tables
     set left_points = v_left, right_points = v_right,
         last_message = 'Pontos do set: ' || v_left || ' a ' || v_right,
         updated_at = now()
   where id = p_table_id;
  return jsonb_build_object('ok', true, 'finished', false, 'setFinished', false,
    'points', v_left || ' a ' || v_right,
    'message', 'Ponto registrado: ' || v_left || ' a ' || v_right || '.');
end;
$$;

grant execute on function public.record_point(uuid, text) to authenticated;

create or replace function public.undo_point(
  p_table_id uuid,
  p_side text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
begin
  if p_side not in ('left', 'right') then raise exception 'Lado inválido.'; end if;
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  if (p_side = 'left' and v_table.left_points = 0)
     or (p_side = 'right' and v_table.right_points = 0) then
    raise exception 'Não há ponto para desfazer neste lado do set atual.';
  end if;
  update public.game_tables
     set left_points = left_points - case when p_side = 'left' then 1 else 0 end,
         right_points = right_points - case when p_side = 'right' then 1 else 0 end,
         updated_at = now()
   where id = p_table_id;
  return jsonb_build_object('ok', true, 'message', 'Ponto desfeito.');
end;
$$;

grant execute on function public.undo_point(uuid, text) to authenticated;


create or replace function public.admin_save_championship(
  p_club_slug text,
  p_championship jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;
  insert into public.tournaments(id, club_id, name, data)
  values ((p_championship->>'id')::uuid, v_club.id,
          coalesce(p_championship->>'name', 'Campeonato'), p_championship)
  on conflict (id) do update
    set name = excluded.name, data = excluded.data, updated_at = now()
    where public.tournaments.club_id = v_club.id;
  return jsonb_build_object('ok', true, 'message', 'Campeonato salvo.');
end;
$$;

grant execute on function public.admin_save_championship(text, jsonb) to authenticated;


create or replace function public.admin_delete_championship(
  p_club_slug text,
  p_championship_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;
  delete from public.tournaments
   where id = p_championship_id and club_id = v_club.id;
  return jsonb_build_object('ok', true, 'message', 'Campeonato excluído.');
end;
$$;

grant execute on function public.admin_delete_championship(text, uuid) to authenticated;

create or replace function public.admin_add_to_queue(
  p_table_id uuid,
  p_player_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
  v_player public.players%rowtype;
  v_active public.player_active_states%rowtype;
  v_other_id uuid;
  v_queue_count integer;
  v_position numeric;
  v_entry_id uuid;
begin
  select * into v_table from public.game_tables where id = p_table_id for update;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;

  select * into v_player from public.players
   where id = p_player_id and club_id = v_table.club_id and active;
  if not found then raise exception 'Escolha um atleta.'; end if;

  select * into v_active from public.player_active_states where player_id = p_player_id;
  if found and v_active.table_id = p_table_id then
    return jsonb_build_object(
      'ok', true,
      'message', case when v_active.state = 'aguardando'
        then v_player.name || ' já está na fila da ' || v_table.name || '.'
        else v_player.name || ' já está na ' || v_table.name || '.' end
    );
  end if;

  -- Transfere sem duplicar: cancela fila anterior e libera outra mesa.
  update public.queue_entries
     set status = 'cancelled', updated_at = now()
   where player_id = p_player_id and status = 'waiting';
  delete from public.pending_return_decisions where player_id = p_player_id;
  delete from public.player_active_states where player_id = p_player_id;
  update public.return_groups
     set active = false
   where club_id = v_table.club_id
     and (winner_player_id = p_player_id or loser_player_id = p_player_id);

  for v_other_id in
    select id from public.game_tables
     where club_id = v_table.club_id and id <> p_table_id
       and (left_player_id = p_player_id or right_player_id = p_player_id)
  loop
    update public.matches m
       set status = 'cancelled', finished_at = now()
      from public.game_tables t
     where t.id = v_other_id and m.id = t.current_match_id and m.status = 'jogando';
    update public.game_tables
       set left_player_id = case when left_player_id = p_player_id then null else left_player_id end,
           right_player_id = case when right_player_id = p_player_id then null else right_player_id end,
           left_sets = 0, right_sets = 0, both_leave_after_decider = false,
           current_match_id = null, updated_at = now()
     where id = v_other_id;
    perform public.fill_table_from_queue(v_other_id);
  end loop;

  select * into v_table from public.game_tables where id = p_table_id for update;
  select count(*) into v_queue_count
    from public.queue_entries where table_id = p_table_id and status = 'waiting';

  if (v_table.left_player_id is null or v_table.right_player_id is null) and v_queue_count = 0 then
    update public.game_tables
       set left_player_id = case when left_player_id is null then p_player_id else left_player_id end,
           right_player_id = case when left_player_id is not null and right_player_id is null then p_player_id else right_player_id end,
           last_message = case when left_player_id is not null
             then 'Partida iniciada automaticamente' else 'Aguardando adversário' end,
           updated_at = now()
     where id = p_table_id;
    insert into public.player_active_states(club_id, player_id, table_id, state)
    values (v_table.club_id, p_player_id, p_table_id, 'chamado')
    on conflict (player_id) do update
      set club_id = excluded.club_id, table_id = excluded.table_id,
          queue_entry_id = null, state = excluded.state, updated_at = now();
    perform public.refresh_table_status(p_table_id);
    return jsonb_build_object('ok', true,
      'message', v_player.name || ' foi chamado para a ' || v_table.name || '.');
  end if;

  select coalesce(max(position), 0) + 1 into v_position
    from public.queue_entries where table_id = p_table_id and status = 'waiting';
  insert into public.queue_entries(club_id, table_id, player_id, position)
  values (v_table.club_id, p_table_id, p_player_id, v_position)
  returning id into v_entry_id;
  insert into public.player_active_states(club_id, player_id, table_id, queue_entry_id, state)
  values (v_table.club_id, p_player_id, p_table_id, v_entry_id, 'aguardando')
  on conflict (player_id) do update
    set club_id = excluded.club_id, table_id = excluded.table_id,
        queue_entry_id = excluded.queue_entry_id, state = excluded.state, updated_at = now();

  insert into public.match_events(club_id, table_id, player_id, event_type, payload)
  values (v_table.club_id, p_table_id, p_player_id, 'admin_add_to_queue',
          jsonb_build_object('position', v_position));

  return jsonb_build_object('ok', true,
    'message', v_player.name || ' colocado na fila da ' || v_table.name ||
               ', posição ' || (v_queue_count + 1) || '.');
end;
$$;

create or replace function public.admin_remove_from_queue(p_player_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player public.players%rowtype;
  v_active public.player_active_states%rowtype;
  v_table public.game_tables%rowtype;
begin
  select * into v_player from public.players where id = p_player_id;
  if not found then raise exception 'Atleta não encontrado.'; end if;
  if not public.is_club_member(v_player.club_id) then raise exception 'Acesso negado.'; end if;

  select * into v_active from public.player_active_states where player_id = p_player_id;
  if not found then
    return jsonb_build_object('ok', true,
      'message', v_player.name || ' não está em nenhuma fila.');
  end if;
  select * into v_table from public.game_tables where id = v_active.table_id for update;
  if v_active.state = 'decidindo' then
    delete from public.pending_return_decisions where player_id = p_player_id;
    delete from public.player_active_states where player_id = p_player_id;
    update public.return_groups set active = false where winner_player_id = p_player_id or loser_player_id = p_player_id;
    return jsonb_build_object('ok', true, 'message', v_player.name || ' retirado da ' || v_table.name || '.');
  end if;
  if v_active.state = 'jogando' then
    raise exception 'Quem está jogando deve sair pelo resultado da partida.';
  end if;
  update public.queue_entries
     set status = 'cancelled', updated_at = now()
   where player_id = p_player_id and status = 'waiting';
  delete from public.player_active_states where player_id = p_player_id;
  update public.return_groups
     set active = false
   where club_id = v_player.club_id
     and (winner_player_id = p_player_id or loser_player_id = p_player_id);

  if v_active.state = 'chamado' then
    update public.game_tables
       set left_player_id = case when left_player_id = p_player_id then null else left_player_id end,
           right_player_id = case when right_player_id = p_player_id then null else right_player_id end,
           left_sets = 0, right_sets = 0, both_leave_after_decider = false,
           current_match_id = null, updated_at = now()
     where id = v_table.id;
    perform public.fill_table_from_queue(v_table.id);
  end if;

  return jsonb_build_object('ok', true,
    'message', v_player.name || ' retirado da ' || v_table.name || '.');
end;
$$;

grant execute on function public.admin_add_to_queue(uuid, uuid) to authenticated;
grant execute on function public.admin_remove_from_queue(uuid) to authenticated;

-- Decisão pós-partida: continuar na mesma mesa ou mudar ----------------------
create or replace function public.decide_continue_queue(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_player public.players%rowtype;
  v_pending public.pending_return_decisions%rowtype;
  v_table public.game_tables%rowtype;
  v_queue_count integer;
  v_position numeric;
  v_entry_id uuid;
  v_group public.return_groups%rowtype;
  v_loser_position numeric;
  v_previous_position numeric;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado.'; end if;
  perform pg_advisory_xact_lock(hashtext(v_player_id::text));

  select * into v_pending from public.pending_return_decisions
   where player_id = v_player_id for update;
  if not found then raise exception 'Não há decisão pendente para este atleta.'; end if;
  select * into v_player from public.players where id = v_player_id;
  select * into v_table from public.game_tables where id = v_pending.table_id for update;

  delete from public.pending_return_decisions where id = v_pending.id;
  delete from public.player_active_states where player_id = v_player_id;

  select count(*) into v_queue_count
    from public.queue_entries where table_id = v_table.id and status = 'waiting';

  if (v_table.left_player_id is null or v_table.right_player_id is null) and v_queue_count = 0 then
    update public.game_tables
       set left_player_id = case when left_player_id is null then v_player_id else left_player_id end,
           right_player_id = case when left_player_id is not null and right_player_id is null then v_player_id else right_player_id end,
           last_message = case when left_player_id is not null
             then 'Partida iniciada automaticamente' else 'Aguardando adversário' end,
           updated_at = now()
     where id = v_table.id;
    insert into public.player_active_states(player_id, club_id, state, table_id)
    values (v_player_id, v_player.club_id, 'chamado', v_table.id);
    perform public.refresh_table_status(v_table.id);
    return jsonb_build_object('ok', true,
      'message', 'Você continua na ' || v_table.name || ' e foi chamado para a mesa.');
  end if;

  select coalesce(max(position), 0) + 1000 into v_position
    from public.queue_entries where table_id = v_table.id and status = 'waiting';

  select * into v_group
    from public.return_groups
   where active and table_id = v_table.id
     and (winner_player_id = v_player_id or loser_player_id = v_player_id)
   order by created_at desc limit 1;

  if found and v_group.winner_player_id = v_player_id then
    select position into v_loser_position
      from public.queue_entries
     where table_id = v_table.id and player_id = v_group.loser_player_id and status = 'waiting';
    if v_loser_position is not null then
      select max(position) into v_previous_position
        from public.queue_entries
       where table_id = v_table.id and status = 'waiting' and position < v_loser_position;
      v_position := case when v_previous_position is null
                         then v_loser_position - 500
                         else (v_previous_position + v_loser_position) / 2 end;
      update public.return_groups set active = false where id = v_group.id;
    end if;
  end if;

  insert into public.queue_entries(club_id, table_id, player_id, position)
  values (v_player.club_id, v_table.id, v_player_id, v_position)
  returning id into v_entry_id;
  insert into public.player_active_states(player_id, club_id, state, table_id, queue_entry_id)
  values (v_player_id, v_player.club_id, 'aguardando', v_table.id, v_entry_id);

  if v_group.id is not null and v_group.loser_player_id = v_player_id and exists (
    select 1 from public.queue_entries
     where table_id = v_table.id and player_id = v_group.winner_player_id and status = 'waiting'
  ) then
    update public.return_groups set active = false where id = v_group.id;
  end if;

  select count(*) into v_queue_count
    from public.queue_entries
   where table_id = v_table.id and status = 'waiting' and position <= v_position;
  return jsonb_build_object('ok', true,
    'message', 'Você continua na ' || v_table.name ||
               ', no final da fila, posição ' || v_queue_count || '.');
end;
$$;

create or replace function public.decline_pending_decision(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_pending public.pending_return_decisions%rowtype;
  v_table public.game_tables%rowtype;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado.'; end if;
  perform pg_advisory_xact_lock(hashtext(v_player_id::text));

  select * into v_pending from public.pending_return_decisions
   where player_id = v_player_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'message', 'Você não está em nenhuma fila.');
  end if;
  select * into v_table from public.game_tables where id = v_pending.table_id;
  delete from public.pending_return_decisions where id = v_pending.id;
  delete from public.player_active_states where player_id = v_player_id;
  update public.return_groups set active = false
   where winner_player_id = v_player_id or loser_player_id = v_player_id;
  return jsonb_build_object('ok', true,
    'message', 'Você saiu da ' || coalesce(v_table.name, 'mesa') || '.');
end;
$$;

grant execute on function public.decide_continue_queue(text) to anon, authenticated;
grant execute on function public.decline_pending_decision(text) to anon, authenticated;


-- Vitória marcada pelo administrador ou pelo próprio atleta -------------------
create or replace function public.record_set_winner(
  p_table_id uuid,
  p_side text,
  p_event_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table public.game_tables%rowtype;
begin
  select * into v_table from public.game_tables where id = p_table_id;
  if not found then raise exception 'Mesa não encontrada.'; end if;
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
  return public.record_set_winner_internal(p_table_id, p_side, p_event_key);
end;
$$;

create or replace function public.record_own_set_winner(
  p_token text,
  p_event_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_active public.player_active_states%rowtype;
  v_table public.game_tables%rowtype;
  v_side text;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado.'; end if;
  perform pg_advisory_xact_lock(hashtext(v_player_id::text));

  select * into v_active from public.player_active_states where player_id = v_player_id;
  if not found or v_active.state <> 'jogando' then
    raise exception 'Você não está em uma partida agora.';
  end if;
  select * into v_table from public.game_tables where id = v_active.table_id;
  if v_table.left_player_id = v_player_id then
    v_side := 'left';
  elsif v_table.right_player_id = v_player_id then
    v_side := 'right';
  else
    raise exception 'Você não está nesta mesa.';
  end if;

  return public.record_set_winner_internal(v_table.id, v_side, p_event_key);
end;
$$;

revoke all on function public.record_set_winner_internal(uuid, text, text) from public;
grant execute on function public.record_set_winner(uuid, text, text) to authenticated;
grant execute on function public.record_own_set_winner(text, text) to anon, authenticated;


create or replace function public.undo_last_record(p_club_slug text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_club public.clubs%rowtype;
begin
  select * into v_club from public.clubs where slug = p_club_slug;
  if not found then raise exception 'Clube não encontrado.'; end if;
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;
  return public.undo_last_record_internal(p_club_slug);
end;
$$;

create or replace function public.undo_own_last_record(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player_id uuid;
  v_player public.players%rowtype;
  v_club public.clubs%rowtype;
  v_event public.match_events%rowtype;
begin
  v_player_id := public.player_id_from_token(p_token);
  if v_player_id is null then raise exception 'Este celular não está vinculado.'; end if;
  perform pg_advisory_xact_lock(hashtext(v_player_id::text));

  select * into v_player from public.players where id = v_player_id;
  select * into v_club from public.clubs where id = v_player.club_id;
  select * into v_event
    from public.match_events
   where club_id = v_club.id and event_type = 'set_recorded' and undone_at is null
   order by created_at desc limit 1 for update;
  if not found or v_event.player_id <> v_player_id then
    raise exception 'Não há clique seu para desfazer.';
  end if;
  if v_event.created_at < now() - interval '2 minutes' then
    raise exception 'O prazo para desfazer terminou. Peça ajuda ao administrador.';
  end if;

  return public.undo_last_record_internal(v_club.slug);
end;
$$;

revoke all on function public.undo_last_record_internal(text) from public;
grant execute on function public.undo_last_record(text) to authenticated;
grant execute on function public.undo_own_last_record(text) to anon, authenticated;
