# Regras do modo campeonato (configuradas no aplicativo)

Fonte: Manual Tênis de Mesa Brasil (CBTM) enviado pelo Alex em 24/12/2026,
item 1.9.1 — sistema de competição individual. Resumo operacional, sem
transcrever o manual.

## Formato conforme o número de atletas

| Atletas | Formato |
|---|---|
| 0 a 2 | Categoria cancelada ou atletas alocados em outra categoria |
| 3 a 5 | Grupo único, todos contra todos; classificação final pela posição no grupo |
| 6 a 48 | Grupos de 3 ou 4 atletas; os 2 primeiros de cada grupo avançam à eliminatória simples |
| 49 a 64 | 16 cabeças de chave + grupos de 3/4 com os demais atletas |
| 65 a 128 | 32 cabeças de chave + grupos de 3/4 com os demais atletas |
| 129 ou mais | Eliminatória simples, sem fase de grupos, 32 cabeças de chave |

Byes ajustam a chave eliminatória para a potência de 2 seguinte e vão para
os classificados mais fortes.

## Grupos

- Alocação pelo sistema COBRA (serpente por ranking): os atletas ordenados
  por força são distribuídos 1, 2, 3... até o último grupo e depois de
  volta, equilibrando os grupos.
- Atletas do mesmo clube no mesmo grupo devem ser remanejados sempre que
  possível (grupos de 3 com 2 do mesmo clube; grupos de 4 com 3 do mesmo
  clube). Havendo 2 do mesmo clube, o primeiro confronto é entre eles.
- Pontuação no grupo: vitória 2 pontos, derrota 1, W.O. 0.
- Desempate entre 2 atletas: confronto direto.
- Desempate entre 3 ou mais: razão de partidas (pró / pró+contra), depois
  razão de sets, depois razão de pontos — contando somente os jogos entre
  os empatados — e, por último, sorteio.

## Partidas e classificação final

- Melhor de sets ímpares de 11 pontos (melhor de 3, 5, 7...), definido
  conforme o número de inscritos e a fase.
- W.O. elimina o atleta da categoria: na fase de grupos os resultados
  anteriores são anulados; na eliminatória, não.
- Classificação final: 1º vencedor da final; 2º perdedor da final; 3º
  perdedores das semifinais; 5º perdedores das quartas; 9º perdedores das
  oitavas. Em grupo único, vale a posição final no grupo.

## Adaptações do clube (configuráveis)

O manual não fixa o formato para até 48 atletas; adotamos grupos de 3/4
com 2 avançando por grupo, ajustável em `CHAMPIONSHIP_RULES`
(`assets/core.js`). Categorias por idade do manual (Sub-7 até Sub-11,
Sub-13, Sub-15, Sub-19, Sub-21, Adulto, Masters) entram quando
cadastrarmos data de nascimento dos atletas.
