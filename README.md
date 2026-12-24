# Tênis de Mesa — MVP GitHub Pages + Supabase

Base local do sistema de mesas, filas por QR Code e rodízio de tênis de mesa.

> Estado atual: código local pronto para teste e publicação. Nenhum repositório GitHub, projeto Supabase ou credencial foi criado por este pacote.

## O que já funciona

- Site estático, sem etapa de build, pronto para GitHub Pages.
- Quatro mesas com tela de TV.
- Controle com dois botões grandes por mesa.
- Fila por QR Code/link individual de cada mesa.
- Primeira identificação por nome cadastrado + código pessoal de 4 números.
- Celular lembrado por token.
- Trava de um único estado ativo por aluno: aguardando, chamado ou jogando.
- Transferência de mesa sem duplicação.
- Tela exclusiva do atleta em partida, no celular vinculado ao nome dele, para ele mesmo marcar **“Venci este set”** (somente o próprio lado), com botão **“Desfazer clique sem querer”** disponível por 2 minutos.
- Início automático da partida assim que os dois jogadores estão na mesa.
- Rodízio melhor de 3 sets, registrando o vencedor de cada set.
- Vitória por 2 a 0: vencedor permanece e perdedor sai.
- Empate em 1 a 1 com fila igual ou maior que o limite configurável (padrão: 2): joga-se o terceiro set e os dois saem.
- Retorno à mesma fila com vencedor antes do perdedor, atrás de quem já esperava.
- Ao fim da partida, o celular do perdedor pergunta se ele continua na mesma mesa ou muda: continuando, entra automaticamente no final da fila; mudando, vê as outras mesas com quantidade e nomes dos inscritos em cada fila. Quando os dois saem após o set decisivo, vencedor e perdedor recebem a mesma pergunta.
- Tela própria de login do administrador (`#/login`), com recuperação de senha e proteção das telas de Administração e Controle; a aba Administração fica oculta para o usuário comum e só aparece após login de administrador do clube.
- Administração simples: escolher atletas e colocá-los manualmente nas mesas, colocar outras pessoas nas filas e retirá-las, definir vencedor/perdedor digitando livremente os sets de cada atleta, inclusive partidas oficiais em melhor de 7 sets, cadastrar jogadores, ajustar a regra do 1 a 1, QR Codes, reinício de mesa e histórico.
- Modo demonstração completo no navegador quando o Supabase não está configurado.
- Integração Supabase preparada por configuração pública, RPCs e Realtime.
- Migração SQL com tabelas, RLS, trava no banco, RPCs essenciais e seed de demonstração.
- Testes automatizados da lógica principal.

## Testar localmente

Na pasta do projeto:

```bash
python3 -m http.server 8000
```

Abra:

- TV: <http://localhost:8000/#/tv>
- Controle: <http://localhost:8000/#/controle>
- Fila da Mesa 1: <http://localhost:8000/#/fila?mesa=1>
- Administração/QR Codes: <http://localhost:8000/#/admin>

Sem preencher `assets/config.js`, o site entra em **demonstração local**. Os dados ficam no `localStorage` daquele navegador e sincronizam entre abas do mesmo aparelho. Não é uma base compartilhada entre celulares diferentes.

Jogadores/PINs da demonstração:

| Jogador | PIN |
|---|---:|
| Ana Clara | 1111 |
| Bruno | 2222 |
| Carla | 3333 |
| Diego | 4444 |
| Eduarda | 5555 |
| Felipe | 6666 |
| Gabriela | 7777 |
| Henrique | 8888 |
| Isabela | 9999 |
| João Pedro | 1010 |
| Larissa | 1112 |
| Miguel | 1212 |
| Natália | 1313 |
| Otávio | 1414 |
| Paula | 1515 |
| Rafael | 1616 |
| Sofia | 1717 |
| Thiago | 1818 |
| Valentina | 1919 |
| William | 2020 |

## Rodar os testes

Requer Node.js:

```bash
node tests/core.test.mjs
node --check assets/core.js
node --check assets/app.js
```

Os testes cobrem identificação, trava de fila, transferência, 2 a 0, 1 a 1 com fila grande, retorno vencedor/perdedor, 1 a 1 com fila pequena e desfazer.

## Publicar no GitHub Pages

1. Crie um repositório no GitHub.
2. Envie o conteúdo desta pasta para a branch principal.
3. No repositório, abra **Settings → Pages**.
4. Em **Build and deployment**, escolha **GitHub Actions**.
5. O workflow `.github/workflows/pages.yml` publicará a raiz do repositório.
6. Depois da publicação, abra a Administração do site e imprima os QR Codes. Eles usarão automaticamente o endereço público.

Também é possível publicar pela branch, sem Actions, porque o site é estático e não precisa de build.

## Criar e ligar o Supabase

1. Crie um projeto no Supabase.
2. Abra o **SQL Editor**.
3. Execute `supabase/migrations/202612240001_initial.sql`.
4. Execute `supabase/seed.sql` (cria 4 mesas e 20 atletas de teste).
5. Se o banco tiver sido criado antes do controle manual, execute também `supabase/migrations/202612240002_admin_manual.sql`, `supabase/migrations/202612240003_admin_queue.sql` e `supabase/migrations/202612240004_pending_decision.sql` e `supabase/migrations/202612240005_auto_start.sql` e `supabase/migrations/202612240006_hide_admin.sql` e `supabase/migrations/202612240007_own_win.sql` e `supabase/migrations/202612240008_open_score.sql` e `supabase/migrations/202612240009_sets_to_win.sql` e `supabase/migrations/202612240010_dashboard_competicao.sql` e `supabase/migrations/202612240011_campeonatos.sql`.
6. Em **Project Settings → API**, copie:
   - Project URL;
   - chave pública `anon`/`publishable`.
7. Preencha `assets/config.js`:

```js
window.APP_CONFIG = {
  supabaseUrl: 'https://SEU-PROJETO.supabase.co',
  supabaseAnonKey: 'SUA-CHAVE-PUBLICA-ANON',
  clubSlug: 'demo',
};
```

Nunca coloque no GitHub a chave `service_role`, senha do banco ou senha de usuário.

### Criar o administrador

1. No Supabase, abra **Authentication → Users** e crie o usuário administrador/árbitro.
2. Copie o UUID desse usuário.
3. No SQL Editor, vincule o usuário ao clube:

```sql
insert into public.club_members (club_id, user_id, role)
select id, 'UUID-DO-USUARIO'::uuid, 'admin'
from public.clubs
where slug = 'demo'
on conflict do nothing;
```

4. No site publicado, entre em **Administração** com e-mail e senha desse usuário.
5. O controle de sets, cadastro de jogadores, configurações e reinício de mesa exigem esse login no modo Supabase.

Jogadores não usam e-mail/senha: eles usam nome cadastrado + PIN de 4 números na primeira vez e token do celular depois.

## Estrutura

```text
.
├── index.html
├── assets/
│   ├── app.js          # telas e integração
│   ├── config.js       # configuração pública
│   ├── core.js         # regras puras/testáveis do rodízio
│   └── styles.css
├── supabase/
│   ├── migrations/
│   │   └── 202612240001_initial.sql
│   └── seed.sql
├── tests/
│   └── core.test.mjs
└── .github/workflows/pages.yml
```

## Segurança e limitações reais

- O PIN de 4 números é uma identificação rápida para ambiente de clube, não uma senha forte. Ele deve ser combinado com lista cadastrada, token do celular, trava no banco e supervisão do professor.
- Ainda falta limitar tentativas repetidas de PIN por jogador/IP/dispositivo antes do uso público amplo.
- QR Code impresso pode ser fotografado. Se houver inscrição de fora do clube, ativar código de presença na TV ou QR Code dinâmico.
- O modo demonstração não compartilha dados entre aparelhos e não deve ser usado como sistema oficial.
- A migração SQL foi preparada e revisada localmente, mas ainda precisa ser executada em um projeto Supabase real para validar RLS, Realtime, Auth e RPCs de ponta a ponta.
- O controle no modo Supabase exige login administrativo. A caixa ESP32 ainda não está integrada; ela deverá chamar uma Edge Function própria com credencial revogável por caixa, nunca a chave `service_role`.
- GitHub Pages é adequado para protótipo/uso interno. Se virar SaaS comercial, migrar o frontend para hospedagem apropriada; o Supabase e o código podem ser reaproveitados.
- O plano gratuito do Supabase pode pausar por inatividade e possui limites. Para uso essencial/comercial, avaliar plano pago e rotina de backup.

## Próximos passos recomendados

1. Publicar o site e testar o fluxo completo com dados de demonstração.
2. Criar Supabase, executar migração/seed e validar dois celulares + TV em tempo real.
3. Cadastrar jogadores reais e trocar/remover os jogadores/PINs de demonstração.
4. Adicionar limite de tentativas de PIN e tela para revogar celular perdido.
5. Testar a caixa ESP32 fora da caixa, enviando cliques para uma Edge Function idempotente.
6. Fazer piloto em uma mesa e ajustar regras pequenas.
7. Depois, módulo de campeonato ponto a ponto, grupos e mata-mata.
