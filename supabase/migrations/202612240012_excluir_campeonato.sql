-- Excluir campeonato salvo. Execute depois das migrações anteriores.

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

notify pgrst, 'reload schema';
