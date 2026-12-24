-- Controle manual do administrador: escolher atletas, colocar nas mesas e
-- definir vencedor/perdedor. Execute depois da migração inicial.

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

create or replace function public.admin_define_winner(
  p_table_id uuid,
  p_winner_side text,
  p_loser_sets integer default 0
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
  if p_loser_sets not in (0, 1) then raise exception 'Placar inválido. Use 2 a 0 ou 2 a 1.'; end if;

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

  -- Prepara 1 a 0 ou 1 a 1 e reaproveita a regra oficial do rodízio.
  if v_table.current_match_id is not null then
    update public.matches
       set left_player_id = v_table.left_player_id,
           right_player_id = v_table.right_player_id,
           left_sets = case when p_winner_side = 'left' then 1 else p_loser_sets end,
           right_sets = case when p_winner_side = 'right' then 1 else p_loser_sets end,
           status = 'jogando',
           winner_player_id = null,
           finished_at = null
     where id = v_table.current_match_id;
  end if;

  update public.game_tables
     set left_sets = case when p_winner_side = 'left' then 1 else p_loser_sets end,
         right_sets = case when p_winner_side = 'right' then 1 else p_loser_sets end,
         both_leave_after_decider = p_loser_sets = 1 and v_queue_count >= v_threshold,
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
    'message', v_winner_name || ' ganhou de ' || v_loser_name || ' por 2 a ' || p_loser_sets || '.'
  );
end;
$$;

grant execute on function public.admin_assign_players(uuid, uuid, uuid) to authenticated;
grant execute on function public.admin_define_winner(uuid, text, integer) to authenticated;
