-- Placar manual aberto ao definir o vencedor, inclusive partidas oficiais
-- em melhor de 7 sets. Execute depois das migrações anteriores.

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

  v_both_leave := ((p_side = 'left' and v_right_sets = v_left_sets - 1)
                    or (p_side = 'right' and v_left_sets = v_right_sets - 1))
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

revoke all on function public.record_set_winner_internal(uuid, text, text) from public;
grant execute on function public.admin_define_winner(uuid, text, integer, integer) to authenticated;
