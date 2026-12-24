import assert from 'node:assert/strict';
import {
  activeLocation,
  adminAddToQueue,
  adminAssignPlayers,
  adminDefineWinner,
  adminRemoveFromQueue,
  adminSetSetsToWin,
  adminSetTableModule,
  createInitialState,
  decideContinueQueue,
  declinePendingDecision,
  DEMO_PLAYERS,
  identifyPlayer,
  joinQueue,
  leaveQueue,
  playerFromToken,
  recordOwnSetWinner,
  undoOwnLast,
  recordSetWinner,
  startMatch,
  tableByNumber,
  undoLast,
  computeStats,
  recordPoint,
  undoPoint,
  planChampionship,
  generateChampionship,
  computeGroupStandings,
  createChampionship,
  recordChampionshipGroupResult,
  recordChampionshipBracketResult,
  championshipStandings,
  clearChampionshipGames,
  restartChampionship,
  championshipSeedCount,
  orderPlayersForChampionship,
  recordChampionshipPoint,
  undoChampionshipPoint,
} from '../assets/core.js';

function setupMatch(queueIds = []) {
  const state = createInitialState();
  joinQueue(state, 'p01', 1);
  joinQueue(state, 'p02', 1);
  for (const id of queueIds) joinQueue(state, id, 1);
  startMatch(state, 1);
  return state;
}

// Com dois jogadores na mesa, a partida começa automaticamente.
{
  const state = createInitialState();
  joinQueue(state, 'p01', 1);
  assert.equal(tableByNumber(state, 1).status, 'aguardando');
  joinQueue(state, 'p02', 1);
  assert.equal(tableByNumber(state, 1).status, 'jogando');
  assert.equal(activeLocation(state, 'p01').type, 'jogando');
  assert.equal(activeLocation(state, 'p02').type, 'jogando');
}

// Base de teste com 20 atletas acessíveis por nome + PIN.
assert.equal(DEMO_PLAYERS.length, 20);
assert.equal(new Set(DEMO_PLAYERS.map(([, name]) => name)).size, 20);
assert.equal(new Set(DEMO_PLAYERS.map(([, , pin]) => pin)).size, 20);

// Identificação rápida e token do celular.
{
  const state = createInitialState();
  assert.throws(() => identifyPlayer(state, 'p01', '0000'), /incorreto/);
  const { token, player } = identifyPlayer(state, 'p01', '1111');
  assert.equal(player.name, 'Ana Clara');
  assert.equal(playerFromToken(state, token).id, 'p01');
}

// Trava de uma única fila e transferência.
{
  const state = createInitialState();
  joinQueue(state, 'p01', 1);
  joinQueue(state, 'p02', 1);
  joinQueue(state, 'p03', 1);
  assert.equal(activeLocation(state, 'p03').position, 1);
  assert.throws(() => joinQueue(state, 'p03', 2), (error) => error.code === 'ACTIVE_ELSEWHERE');
  joinQueue(state, 'p03', 2, { transfer: true });
  assert.equal(tableByNumber(state, 1).queue.includes('p03'), false);
  assert.equal(activeLocation(state, 'p03').tableNumber, 2);
  leaveQueue(state, 'p03');
  assert.equal(activeLocation(state, 'p03'), null);
}

// 2 a 0: vencedor fica, perdedor sai e próximo entra.
{
  const state = setupMatch(['p03', 'p04']);
  recordSetWinner(state, 1, 'left');
  const result = recordSetWinner(state, 1, 'left');
  const table = tableByNumber(state, 1);
  assert.equal(result.finished, true);
  assert.equal(result.bothLeave, false);
  assert.equal(table.leftPlayerId, 'p01');
  assert.equal(table.rightPlayerId, 'p03');
  assert.deepEqual(table.queue, ['p04']);
  assert.equal(activeLocation(state, 'p02').type, 'decidindo');
  assert.equal(table.status, 'jogando'); // próximo entra e a partida já recomeça
}

// 1 a 1 com fila grande: terceiro set, ambos saem, próximos entram.
{
  const state = setupMatch(['p03', 'p04', 'p05', 'p06']);
  recordSetWinner(state, 1, 'left');
  const tie = recordSetWinner(state, 1, 'right');
  assert.equal(tie.bothLeaveAfterDecider, true);
  const result = recordSetWinner(state, 1, 'left'); // Ana vence Bruno por 2 a 1
  const table = tableByNumber(state, 1);
  assert.equal(result.bothLeave, true);
  assert.equal(table.leftPlayerId, 'p03');
  assert.equal(table.rightPlayerId, 'p04');
  assert.deepEqual(table.queue, ['p05', 'p06']);

  // Perdedor volta primeiro; vencedor volta depois, atrás de quem já esperava,
  // mas imediatamente antes do perdedor.
  joinQueue(state, 'p02', 1);
  joinQueue(state, 'p01', 1);
  assert.deepEqual(table.queue, ['p05', 'p06', 'p01', 'p02']);
}

// 1 a 1 com fila pequena: vencedor do terceiro permanece.
{
  const state = setupMatch(['p03']);
  recordSetWinner(state, 1, 'left');
  const tie = recordSetWinner(state, 1, 'right');
  assert.equal(tie.bothLeaveAfterDecider, false);
  const result = recordSetWinner(state, 1, 'right');
  const table = tableByNumber(state, 1);
  assert.equal(result.bothLeave, false);
  assert.equal(table.rightPlayerId, 'p02');
  assert.equal(table.leftPlayerId, 'p03');
}

// Desfazer restaura o placar.
{
  const state = setupMatch([]);
  recordSetWinner(state, 1, 'left');
  assert.equal(tableByNumber(state, 1).leftSets, 1);
  undoLast(state);
  assert.equal(tableByNumber(state, 1).leftSets, 0);
  assert.equal(tableByNumber(state, 1).status, 'jogando');
}

// Administrador escolhe atletas, coloca na mesa e define vencedor/perdedor.
{
  const state = createInitialState();
  joinQueue(state, 'p01', 1);
  joinQueue(state, 'p02', 1);
  joinQueue(state, 'p03', 1);
  joinQueue(state, 'p04', 1);
  adminAssignPlayers(state, 2, 'p03', 'p04');
  const table = tableByNumber(state, 2);
  assert.equal(table.leftPlayerId, 'p03');
  assert.equal(table.rightPlayerId, 'p04');
  assert.deepEqual(tableByNumber(state, 1).queue, []);
  assert.equal(activeLocation(state, 'p03').tableNumber, 2);
  const result = adminDefineWinner(state, 2, 'right', 1);
  assert.equal(result.winnerId, 'p04');
  assert.equal(result.loserId, 'p03');
  assert.equal(result.score, '1 a 2'); // placar esquerda a direita
  assert.equal(table.rightPlayerId, 'p04');
  assert.equal(table.leftPlayerId, null);
  assert.equal(activeLocation(state, 'p03').type, 'decidindo');
}

// Administrador coloca outras pessoas na fila e pode retirá-las.
{
  const state = createInitialState();
  adminAssignPlayers(state, 1, 'p01', 'p02');
  adminAddToQueue(state, 1, 'p03');
  adminAddToQueue(state, 1, 'p04');
  assert.deepEqual(tableByNumber(state, 1).queue, ['p03', 'p04']);
  adminAddToQueue(state, 2, 'p03'); // transfere sem duplicar
  assert.deepEqual(tableByNumber(state, 1).queue, ['p04']);
  assert.equal(activeLocation(state, 'p03').tableNumber, 2);
  adminRemoveFromQueue(state, 'p04');
  assert.deepEqual(tableByNumber(state, 1).queue, []);
  assert.equal(activeLocation(state, 'p04'), null);
}

// Perdedor decide continuar na mesma mesa ou mudar para outra.
{
  const state = setupMatch(['p03', 'p04']);
  recordSetWinner(state, 1, 'left');
  recordSetWinner(state, 1, 'left'); // Bruno perde por 2 a 0
  assert.equal(activeLocation(state, 'p02').type, 'decidindo');
  const continued = decideContinueQueue(state, 'p02');
  assert.deepEqual(tableByNumber(state, 1).queue, ['p04', 'p02']);
  assert.equal(continued.active.position, 2);
}
{
  const state = setupMatch(['p03', 'p04']);
  recordSetWinner(state, 1, 'left');
  recordSetWinner(state, 1, 'left');
  joinQueue(state, 'p02', 2, { transfer: true }); // escolhe mudar de mesa
  assert.equal(activeLocation(state, 'p02').tableNumber, 2);
  assert.deepEqual(tableByNumber(state, 1).queue, ['p04']);
}
{
  const state = setupMatch(['p03', 'p04', 'p05', 'p06']);
  recordSetWinner(state, 1, 'left');
  recordSetWinner(state, 1, 'right');
  recordSetWinner(state, 1, 'left'); // Ana vence 2 a 1; os dois decidem
  assert.equal(activeLocation(state, 'p01').type, 'decidindo');
  assert.equal(activeLocation(state, 'p02').type, 'decidindo');
  decideContinueQueue(state, 'p02');
  decideContinueQueue(state, 'p01');
  assert.deepEqual(tableByNumber(state, 1).queue, ['p05', 'p06', 'p01', 'p02']);
  declinePendingDecision(state, 'p01'); // já entrou na fila; sem decisão pendente
}

// Atleta marca a própria vitória pelo celular.
{
  const state = setupMatch(['p03']);
  const result = recordOwnSetWinner(state, 'p02');
  assert.equal(result.score, '0 a 1');
  assert.equal(tableByNumber(state, 1).rightSets, 1);
  assert.throws(() => recordOwnSetWinner(state, 'p03'));
  assert.throws(() => undoOwnLast(state, 'p01'));
  undoOwnLast(state, 'p02');
  assert.equal(tableByNumber(state, 1).rightSets, 0);
}

// Administrador pode definir placar oficial aberto, inclusive 4 a 3.
{
  const state = createInitialState();
  adminAssignPlayers(state, 1, 'p01', 'p02');
  const result = adminDefineWinner(state, 1, 'right', 3, 4);
  assert.equal(result.score, '3 a 4');
  assert.equal(result.winnerId, 'p02');
  assert.equal(result.loserId, 'p01');
  assert.throws(() => adminDefineWinner(state, 1, 'left', 4, 4));
}

// Formato melhor de 7: vence quem chegar primeiro a 4; nunca 4 a 4.
{
  const state = createInitialState();
  adminAssignPlayers(state, 1, 'p01', 'p02');
  adminSetSetsToWin(state, 1, 4);
  for (const side of ['left','right','left','right','left','right']) {
    assert.equal(recordSetWinner(state, 1, side).finished, false);
  }
  assert.equal(state.tables[0].leftSets, 3);
  assert.equal(state.tables[0].rightSets, 3);
  const result = recordSetWinner(state, 1, 'left');
  assert.equal(result.finished, true);
  assert.equal(result.score, '4 a 3');
  assert.equal(result.winnerId, 'p01');
}

// Módulo competição: pontos por set, 11 com vantagem de 2, dashboard.
{
  const state = createInitialState();
  adminAssignPlayers(state, 1, 'p01', 'p02');
  adminSetTableModule(state, 1, 'competicao');
  adminSetSetsToWin(state, 1, 2);
  for (let i = 0; i < 9; i++) recordPoint(state, 1, 'right');
  for (let i = 0; i < 10; i++) recordPoint(state, 1, 'left');
  let result = recordPoint(state, 1, 'left'); // 11 a 9 fecha o set
  assert.equal(result.setFinished, true);
  assert.equal(result.setScore, '11 a 9');
  for (let i = 0; i < 10; i++) { recordPoint(state, 1, 'left'); recordPoint(state, 1, 'right'); }
  result = recordPoint(state, 1, 'left'); // 11 a 10 não fecha
  assert.equal(result.setFinished, false);
  result = recordPoint(state, 1, 'left'); // 12 a 10 fecha e encerra 2 a 0
  assert.equal(result.finished, true);
  assert.equal(result.score, '2 a 0');
  const stats = computeStats(state.history, state.players, 'competicao');
  assert.equal(stats.totalMatches, 1);
  const ana = stats.ranking.find((row) => row.id === 'p01');
  assert.equal(ana.wins, 1);
  assert.equal(ana.setsWon, 2);
  assert.equal(ana.pointsWon, 23);
  assert.equal(ana.pointsLost, 19);
  assert.equal(stats.pairs[0].aWins + stats.pairs[0].bWins, 1);
}

// Campeonato CBTM: formato por número de atletas, grupos COBRA e chave.
{
  assert.equal(planChampionship(2).format, 'cancelada');
  assert.equal(planChampionship(5).format, 'grupo-unico');
  const plan16 = planChampionship(16);
  assert.equal(plan16.groupCount, 4);
  assert.deepEqual(plan16.groupSizes, [4, 4, 4, 4]);
  assert.equal(plan16.qualifiers, 8);
  assert.equal(plan16.bracketSize, 8);
  assert.equal(plan16.byes, 0);
  const plan20 = planChampionship(20);
  assert.equal(plan20.groupCount, 5);
  assert.equal(plan20.qualifiers, 10);
  assert.equal(plan20.bracketSize, 16);
  assert.equal(plan20.byes, 6);
  assert.equal(planChampionship(60).seeds, 16);
  assert.equal(planChampionship(100).seeds, 32);
  const plan200 = planChampionship(200);
  assert.equal(plan200.format, 'eliminatoria');
  assert.equal(plan200.bracketSize, 256);
  assert.equal(plan200.byes, 56);

  const players = Array.from({ length: 16 }, (_, i) => ({ id: `a${i + 1}`, name: `Atleta ${i + 1}` }));
  const generated = generateChampionship(players);
  assert.equal(generated.groups.length, 4);
  assert.equal(generated.groups[0].players[0].name, 'Atleta 1');
  assert.equal(generated.groups[0].players[1].name, 'Atleta 8'); // serpente COBRA
  assert.equal(generated.matches.length, 24);
  assert.equal(generated.bracket.rounds[0].phase, 'Quartas de final');
  assert.equal(generated.bracket.rounds.at(-1).phase, 'Final');

  const standings = computeGroupStandings(
    [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }, { id: 'z', name: 'Z' }],
    [
      { leftId: 'x', rightId: 'y', winnerId: 'x', leftSets: 3, rightSets: 1, setScores: [{ left: 11, right: 5 }] },
      { leftId: 'y', rightId: 'z', winnerId: 'y', leftSets: 3, rightSets: 0, setScores: [] },
      { leftId: 'z', rightId: 'x', winnerId: 'z', leftSets: 3, rightSets: 2, setScores: [] },
    ],
  );
  assert.equal(standings[0].id, 'y'); // empate triplo: razão de sets decide
}

// Campeonato salvo: grupos, classificação, chave e campeão.
{
  const players = Array.from({ length: 8 }, (_, i) => ({ id: `a${i + 1}`, name: `Atleta ${i + 1}` }));
  const championship = createChampionship(players, { name: 'Teste', setsToWin: 2 });
  assert.equal(championship.groups.length, 2);
  for (const match of championship.groupMatches) {
    recordChampionshipGroupResult(championship, match.id, 2, 0, [{ left: 11, right: 5 }, { left: 11, right: 7 }]);
  }
  assert.equal(championship.status, 'eliminatoria');
  const standings = championshipStandings(championship);
  assert.equal(standings[0].rows[0].wins, 3);
  const semi = championship.bracket.rounds[0];
  assert.equal(semi.phase, 'Semifinais');
  assert.ok(semi.matches.every((match) => match.left.playerId && match.right.playerId));
  recordChampionshipBracketResult(championship, 0, 1, 2, 1, []);
  recordChampionshipBracketResult(championship, 0, 2, 0, 2, []);
  const final = championship.bracket.rounds[1].matches[0];
  assert.ok(final.left.playerId && final.right.playerId);
  recordChampionshipBracketResult(championship, 1, 1, 2, 0, []);
  assert.equal(championship.status, 'encerrado');
  assert.ok(championship.championName);
}

// Limpar jogos e reiniciar campeonato.
{
  const players = Array.from({ length: 8 }, (_, i) => ({ id: `a${i + 1}`, name: `Atleta ${i + 1}` }));
  const championship = createChampionship(players, { name: 'Teste', setsToWin: 2 });
  for (const match of championship.groupMatches) {
    recordChampionshipGroupResult(championship, match.id, 2, 0, []);
  }
  clearChampionshipGames(championship);
  assert.equal(championship.status, 'grupos');
  assert.ok(championship.groupMatches.every((match) => !match.winnerId));
  assert.ok(championship.bracket.rounds[0].matches.every((match) => !match.left.playerId));
  const restarted = restartChampionship(championship);
  assert.equal(restarted.name, 'Teste');
  assert.equal(restarted.groups.length, 2);
  assert.ok(restarted.groupMatches.every((match) => !match.winnerId));
}

// Cabeças de chave escolhidos pelo admin ou sorteio.
{
  assert.equal(championshipSeedCount(20), 5); // 5 grupos, 5 cabeças
  assert.equal(championshipSeedCount(16), 4);
  assert.equal(championshipSeedCount(60), 16);
  assert.equal(championshipSeedCount(5), 0);
  const players = Array.from({ length: 20 }, (_, i) => ({ id: `a${i + 1}`, name: `Atleta ${i + 1}` }));
  const ordered = orderPlayersForChampionship(
    players, ['a1', 'a2', 'a3', 'a4', 'a5'], () => 0.5);
  const generated = generateChampionship(ordered);
  assert.equal(generated.groups.length, 5);
  generated.groups.forEach((group, index) => {
    assert.equal(group.players[0].id, `a${index + 1}`);
  });
  assert.throws(() => orderPlayersForChampionship(players, ['a1', 'a1', 'a3', 'a4', 'a5']));
}

// Arbitragem ponto a ponto no campeonato.
{
  const players = Array.from({ length: 8 }, (_, i) => ({ id: `a${i + 1}`, name: `Atleta ${i + 1}` }));
  const championship = createChampionship(players, { name: 'Teste', setsToWin: 2 });
  const match = championship.groupMatches[0];
  for (let i = 0; i < 9; i++) recordChampionshipPoint(championship, 'group', match.id, 0, 'right');
  for (let i = 0; i < 11; i++) recordChampionshipPoint(championship, 'group', match.id, 0, 'left');
  assert.equal(match.leftSets, 1);
  assert.deepEqual(match.setScores, [{ left: 11, right: 9 }]);
  recordChampionshipPoint(championship, 'group', match.id, 0, 'left');
  undoChampionshipPoint(championship, 'group', match.id, 0, 'left');
  assert.equal(match.currentLeftPoints, 0);
  for (let i = 0; i < 11; i++) recordChampionshipPoint(championship, 'group', match.id, 0, 'left');
  assert.equal(match.winnerId, match.leftId);
  assert.equal(match.setScores.length, 2);
}

console.log('Todos os testes da lógica principal passaram.');
