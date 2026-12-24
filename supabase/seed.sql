-- Seed de demonstração. Execute depois da migração inicial.
-- PINs de demonstração: Ana Clara 1111, Bruno 2222, Carla 3333, Diego 4444,
-- Eduarda 5555, Felipe 6666, Gabriela 7777, Henrique 8888, Isabela 9999,
-- João Pedro 1010, Larissa 1112, Miguel 1212, Natália 1313, Otávio 1414,
-- Paula 1515, Rafael 1616, Sofia 1717, Thiago 1818, Valentina 1919 e William 2020.
-- Troque/remova estes jogadores antes do uso real.

insert into public.clubs(slug, name, settings)
values ('demo', 'Clube Demonstração', '{"queueThreshold":2,"bestOf":3}'::jsonb)
on conflict (slug) do update
set name = excluded.name,
    settings = excluded.settings;

insert into public.game_tables(club_id, number, name)
select c.id, n, 'Mesa ' || n
from public.clubs c
cross join generate_series(1, 4) as n
where c.slug = 'demo'
on conflict (club_id, number) do update set name = excluded.name;

insert into public.players(club_id, name, pin_hash)
select c.id, v.name, extensions.crypt(v.pin, extensions.gen_salt('bf'))
from public.clubs c
cross join (values
  ('Ana Clara', '1111'),
  ('Bruno', '2222'),
  ('Carla', '3333'),
  ('Diego', '4444'),
  ('Eduarda', '5555'),
  ('Felipe', '6666'),
  ('Gabriela', '7777'),
  ('Henrique', '8888'),
  ('Isabela', '9999'),
  ('João Pedro', '1010'),
  ('Larissa', '1112'),
  ('Miguel', '1212'),
  ('Natália', '1313'),
  ('Otávio', '1414'),
  ('Paula', '1515'),
  ('Rafael', '1616'),
  ('Sofia', '1717'),
  ('Thiago', '1818'),
  ('Valentina', '1919'),
  ('William', '2020')
) as v(name, pin)
where c.slug = 'demo'
on conflict (club_id, name) do update
set pin_hash = excluded.pin_hash,
    active = true;
