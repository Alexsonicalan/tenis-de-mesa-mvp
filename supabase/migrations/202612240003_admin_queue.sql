-- Administrador coloca outras pessoas na fila e pode retirá-las.
-- Execute depois da migração inicial.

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
  if v_active.state = 'jogando' then
    raise exception 'Quem está jogando deve sair pelo resultado da partida.';
  end if;

  select * into v_table from public.game_tables where id = v_active.table_id for update;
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
