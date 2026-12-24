-- Campeonatos salvos: grupos, resultados, classificação e chave.
-- Execute depois das migrações anteriores (inclui a 010).

create table if not exists public.tournaments (
  id uuid primary key,
  club_id uuid not null references public.clubs(id) on delete cascade,
  name text not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.tournaments enable row level security;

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

notify pgrst, 'reload schema';
