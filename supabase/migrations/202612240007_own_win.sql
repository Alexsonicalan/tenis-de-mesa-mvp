-- O atleta pode marcar a própria vitória de set pelo celular vinculado e
-- desfazer o próprio clique por até 2 minutos se tocar sem querer.
-- Ele só consegue marcar/desfazer o próprio lado; o administrador continua
-- podendo registrar qualquer lado. Execute depois das migrações anteriores.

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

revoke all on function public.record_set_winner_internal(uuid, text, text) from public;
revoke all on function public.undo_last_record_internal(text) from public;
grant execute on function public.get_public_state(text) to anon, authenticated;
grant execute on function public.record_set_winner(uuid, text, text) to authenticated;
grant execute on function public.record_own_set_winner(text, text) to anon, authenticated;
grant execute on function public.undo_last_record(text) to authenticated;
grant execute on function public.undo_own_last_record(text) to anon, authenticated;
