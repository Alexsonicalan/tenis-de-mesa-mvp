-- Com dois jogadores inscritos/chamados na mesa, a partida começa automaticamente.
-- Execute depois da migração 202612240004_pending_decision.sql.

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
      insert into public.matches(club_id, table_id, left_player_id, right_player_id, status)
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

-- Inicia automaticamente qualquer mesa que já esteja com dois jogadores.
do $$
declare
  v_table_id uuid;
begin
  for v_table_id in
    select id from public.game_tables
     where left_player_id is not null and right_player_id is not null
  loop
    perform public.refresh_table_status(v_table_id);
  end loop;
end $$;

revoke all on function public.refresh_table_status(uuid) from public;
grant execute on function public.admin_assign_players(uuid, uuid, uuid) to authenticated;
