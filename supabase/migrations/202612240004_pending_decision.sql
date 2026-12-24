-- Pergunta pós-partida ao perdedor (e ao vencedor quando os dois saem):
-- continuar na mesma mesa, indo ao final da fila, ou mudar de mesa.
-- Execute depois das migrações anteriores.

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

alter table public.pending_return_decisions enable row level security;
drop policy if exists pending_decisions_public_read on public.pending_return_decisions;
create policy pending_decisions_public_read on public.pending_return_decisions
  for select to anon, authenticated using (true);

do $$
declare
  v_constraint text;
begin
  select conname into v_constraint
    from pg_constraint
   where conrelid = 'public.player_active_states'::regclass
     and contype = 'c'
     and pg_get_constraintdef(oid) like '%state%'
   limit 1;
  if v_constraint is not null then
    execute format('alter table public.player_active_states drop constraint %I', v_constraint);
  end if;
  alter table public.player_active_states
    add constraint player_active_states_state_check
    check (state in ('aguardando','chamado','jogando','decidindo'));
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.pending_return_decisions;
exception when duplicate_object then null;
end $$;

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
          'bothLeave', m.both_leave,
          'createdAt', m.finished_at
        ) order by m.finished_at desc)
        from (
          select * from public.matches
           where club_id = v_club.id and status = 'finished'
           order by finished_at desc limit 50
        ) m
        join public.game_tables t on t.id = m.table_id
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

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
  if not public.is_club_member(v_table.club_id) then raise exception 'Acesso negado.'; end if;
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

  if v_left_sets = 1 and v_right_sets = 1 then
    update public.game_tables
       set left_sets = 1, right_sets = 1,
           both_leave_after_decider = v_queue_count >= v_threshold,
           last_message = case when v_queue_count >= v_threshold
             then '1 a 1: haverá set decisivo e depois os dois sairão'
             else '1 a 1: set decisivo' end,
           updated_at = now()
     where id = p_table_id;
    if v_table.current_match_id is not null then
      update public.matches set left_sets = 1, right_sets = 1 where id = v_table.current_match_id;
    end if;
    insert into public.match_events(club_id, table_id, match_id, player_id, event_type, side, event_key, payload)
    values (v_table.club_id, p_table_id, v_table.current_match_id, v_winner_id,
            'set_recorded', p_side, p_event_key,
            jsonb_build_object('snapshot', v_snapshot,
              'result', jsonb_build_object('ok', true, 'finished', false, 'score', '1 a 1',
                'message', 'Set registrado: 1 a 1.')));
    return jsonb_build_object('ok', true, 'finished', false, 'score', '1 a 1',
      'message', 'Set registrado: 1 a 1.');
  end if;

  if (p_side = 'left' and v_left_sets < 2) or (p_side = 'right' and v_right_sets < 2) then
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

  v_both_leave := (v_left_sets + v_right_sets = 3)
    and (v_table.both_leave_after_decider or v_queue_count >= v_threshold);
  v_match_id := v_table.current_match_id;
  if v_match_id is null then
    insert into public.matches(club_id, table_id, left_player_id, right_player_id)
    values (v_table.club_id, p_table_id, v_table.left_player_id, v_table.right_player_id)
    returning id into v_match_id;
  end if;
  update public.matches
     set left_sets = v_left_sets, right_sets = v_right_sets, status = 'finished',
         winner_player_id = v_winner_id, both_leave = v_both_leave, finished_at = now()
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
           left_sets = 0, right_sets = 0, both_leave_after_decider = false,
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

create or replace function public.undo_last_record(p_club_slug text)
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
  if not public.is_club_member(v_club.id) then raise exception 'Acesso negado.'; end if;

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

  insert into public.match_events(club_id, table_id, player_id, event_type, payload)
  values (v_table.club_id, p_table_id, p_left_player_id, 'admin_assign_players',
          jsonb_build_object('leftPlayerId', p_left_player_id, 'rightPlayerId', p_right_player_id));

  return jsonb_build_object(
    'ok', true,
    'message', v_left.name || ' e ' || v_right.name || ' colocados na ' || v_table.name || '.'
  );
end;
$$;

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
             then 'Jogadores chamados para a mesa' else 'Aguardando adversário' end,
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
             then 'Jogadores chamados para a mesa' else 'Aguardando adversário' end,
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

grant execute on function public.get_public_state(text) to anon, authenticated;
grant execute on function public.join_queue(text, uuid, boolean) to anon, authenticated;
grant execute on function public.leave_queue(text) to anon, authenticated;
grant execute on function public.record_set_winner(uuid, text, text) to authenticated;
grant execute on function public.undo_last_record(text) to authenticated;
grant execute on function public.admin_reset_table(uuid) to authenticated;
grant execute on function public.admin_assign_players(uuid, uuid, uuid) to authenticated;
grant execute on function public.admin_add_to_queue(uuid, uuid) to authenticated;
grant execute on function public.admin_remove_from_queue(uuid) to authenticated;
grant execute on function public.decide_continue_queue(text) to anon, authenticated;
grant execute on function public.decline_pending_decision(text) to anon, authenticated;
