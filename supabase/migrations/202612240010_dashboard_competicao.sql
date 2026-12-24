-- Dashboard de confrontos + módulos por mesa:
-- jogos nas mesas (normal, clique por set) e competição (ponto a ponto,
-- com os pontos de cada set registrados para o futuro modo campeonato).
-- Execute depois das migrações anteriores.

alter table public.game_tables
  add column if not exists module text not null default 'normal'
    check (module in ('normal','competicao')),
  add column if not exists left_points integer not null default 0 check (left_points >= 0),
  add column if not exists right_points integer not null default 0 check (right_points >= 0),
  add column if not exists set_scores jsonb not null default '[]'::jsonb;

alter table public.matches
  add column if not exists module text not null default 'normal'
    check (module in ('normal','competicao')),
  add column if not exists set_scores jsonb not null default '[]'::jsonb;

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

revoke all on function public.record_set_winner_internal(uuid, text, text) from public;
grant execute on function public.admin_set_table_module(uuid, text) to authenticated;
grant execute on function public.record_point(uuid, text) to authenticated;
grant execute on function public.undo_point(uuid, text) to authenticated;

notify pgrst, 'reload schema';
