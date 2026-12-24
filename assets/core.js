// Lógica pura do MVP. Usada pela demonstração local e pelos testes automatizados.
// No modo Supabase, as mesmas regras são aplicadas novamente no servidor (RPCs SQL).

export const DEMO_PLAYERS = [
  ['p01', 'Ana Clara', '1111'], ['p02', 'Bruno', '2222'], ['p03', 'Carla', '3333'],
  ['p04', 'Diego', '4444'], ['p05', 'Eduarda', '5555'], ['p06', 'Felipe', '6666'],
  ['p07', 'Gabriela', '7777'], ['p08', 'Henrique', '8888'], ['p09', 'Isabela', '9999'],
  ['p10', 'João Pedro', '1010'], ['p11', 'Larissa', '1112'], ['p12', 'Miguel', '1212'],
  ['p13', 'Natália', '1313'], ['p14', 'Otávio', '1414'], ['p15', 'Paula', '1515'],
  ['p16', 'Rafael', '1616'], ['p17', 'Sofia', '1717'], ['p18', 'Thiago', '1818'],
  ['p19', 'Valentina', '1919'], ['p20', 'William', '2020'],
];

// Hash apenas para não guardar o PIN em texto puro na demonstração local.
// Não é uma proteção criptográfica; no Supabase usa-se bcrypt via pgcrypto.
export function hashPin(pin, salt = '') {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const value = `${salt}:${pin}`;
  for (let i = 0; i < value.length; i += 1) {
    h1 ^= value.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (Math.imul(h2 ^ value.charCodeAt(i), 0x85ebca6b) >>> 0);
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function makeTable(number) {
  return {
    id: number,
    number,
    name: `Mesa ${number}`,
    leftPlayerId: null,
    rightPlayerId: null,
    leftSets: 0,
    rightSets: 0,
    status: 'livre', // livre | aguardando | chamados | jogando
    queue: [],
    bothLeaveAfterDecider: false,
    setsToWin: 2,
    module: 'normal', // normal (jogos nas mesas) | competicao
    leftPoints: 0,
    rightPoints: 0,
    setScores: [],
    lastMessage: 'Mesa livre',
  };
}

export function createInitialState() {
  return {
    version: 1,
    club: { name: 'Clube Demonstração', slug: 'demo' },
    settings: { queueThreshold: 2, bestOf: 3 },
    players: DEMO_PLAYERS.map(([id, name, pin]) => ({ id, name, pinHash: hashPin(pin, id), active: true })),
    tables: [1, 2, 3, 4].map(makeTable),
    devices: {},
    returnGroups: [],
    pendingDecisions: [],
    lastSetEvent: null,
    history: [],
    undoStack: [],
  };
}

export function syncDemoPlayers(state) {
  state.returnGroups ||= [];
  state.pendingDecisions ||= [];
  state.lastSetEvent ||= null;
  state.history ||= [];
  state.undoStack ||= [];
  for (const table of state.tables || []) {
    table.setsToWin ||= 2;
    table.module ||= 'normal';
    table.leftPoints ||= 0;
    table.rightPoints ||= 0;
    table.setScores ||= [];
  }
  const existing = new Set(state.players.map((player) => player.id));
  for (const [id, name, pin] of DEMO_PLAYERS) {
    if (!existing.has(id)) {
      state.players.push({ id, name, pinHash: hashPin(pin, id), active: true });
    }
  }
  state.players.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return state;
}

export function playerById(state, playerId) {
  return state.players.find((player) => player.id === playerId) || null;
}

export function tableById(state, tableId) {
  return state.tables.find((table) => String(table.id) === String(tableId)) || null;
}

export function tableByNumber(state, number) {
  return state.tables.find((table) => Number(table.number) === Number(number)) || null;
}

export function activeLocation(state, playerId) {
  const pending = (state.pendingDecisions || []).find((item) => item.playerId === playerId);
  if (pending) {
    const table = tableById(state, pending.tableId);
    return {
      type: 'decidindo',
      tableId: pending.tableId,
      tableNumber: table?.number,
      pending,
    };
  }
  for (const table of state.tables) {
    if (table.leftPlayerId === playerId || table.rightPlayerId === playerId) {
      return {
        type: table.status === 'jogando' ? 'jogando' : 'chamado',
        tableId: table.id,
        tableNumber: table.number,
        side: table.leftPlayerId === playerId ? 'left' : 'right',
      };
    }
    const queueIndex = table.queue.indexOf(playerId);
    if (queueIndex >= 0) {
      return { type: 'aguardando', tableId: table.id, tableNumber: table.number, position: queueIndex + 1 };
    }
  }
  return null;
}

function refreshTableStatus(table, keepPlaying = false) {
  const occupied = [table.leftPlayerId, table.rightPlayerId].filter(Boolean).length;
  if (keepPlaying && occupied === 2) table.status = 'jogando';
  else if (occupied === 2) table.status = 'jogando';
  else if (occupied === 1) table.status = 'aguardando';
  else table.status = 'livre';
}

function fillTableFromQueue(table) {
  while ((!table.leftPlayerId || !table.rightPlayerId) && table.queue.length > 0) {
    const next = table.queue.shift();
    if (!table.leftPlayerId) table.leftPlayerId = next;
    else table.rightPlayerId = next;
  }
  refreshTableStatus(table);
}

function removeReturnMembership(state, playerId, exceptTableId = null) {
  for (const group of state.returnGroups) {
    if (!group.active || String(group.tableId) === String(exceptTableId)) continue;
    if (group.winnerId === playerId || group.loserId === playerId) group.active = false;
  }
}

function insertIntoQueue(state, table, playerId) {
  const group = state.returnGroups.find((item) => item.active
    && String(item.tableId) === String(table.id)
    && (item.winnerId === playerId || item.loserId === playerId));

  if (group && group.winnerId === playerId) {
    const loserIndex = table.queue.indexOf(group.loserId);
    if (loserIndex >= 0) {
      // Atrás de todos que já esperam, mas imediatamente antes do perdedor.
      table.queue.splice(loserIndex, 0, playerId);
      group.active = false;
      return;
    }
  }
  table.queue.push(playerId);
  if (group && group.loserId === playerId && table.queue.includes(group.winnerId)) group.active = false;
}

export function identifyPlayer(state, playerId, pin) {
  const player = playerById(state, playerId);
  if (!player || !player.active) throw new Error('Jogador não encontrado.');
  if (!/^\d{4}$/.test(String(pin))) throw new Error('Informe o código pessoal de 4 números.');
  if (player.pinHash !== hashPin(String(pin), player.id)) throw new Error('Código pessoal incorreto.');

  const token = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `demo-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.devices[token] = player.id;
  return { token, player: { id: player.id, name: player.name } };
}

export function playerFromToken(state, token) {
  const playerId = token ? state.devices[token] : null;
  return playerId ? playerById(state, playerId) : null;
}

export function joinQueue(state, playerId, tableId, { transfer = false } = {}) {
  const player = playerById(state, playerId);
  const table = tableById(state, tableId);
  if (!player) throw new Error('Jogador não encontrado.');
  if (!table) throw new Error('Mesa não encontrada.');

  const active = activeLocation(state, playerId);
  if (active?.type === 'decidindo' && String(active.tableId) === String(table.id)) {
    return decideContinueQueue(state, playerId);
  }
  if (active?.type === 'decidindo') {
    state.pendingDecisions = state.pendingDecisions.filter((item) => item.playerId !== playerId);
  } else if (active && String(active.tableId) === String(table.id)) {
    return { ok: true, alreadyActive: true, active, message: active.type === 'aguardando'
      ? `Você já está na fila da ${table.name}, posição ${active.position}.`
      : `Você já está na ${table.name}.` };
  }
  if (active && active.type !== 'decidindo' && !transfer) {
    const error = new Error(`Você já está ${active.type} na Mesa ${active.tableNumber}.`);
    error.code = 'ACTIVE_ELSEWHERE';
    error.active = active;
    throw error;
  }
  if (active && active.type !== 'decidindo' && transfer) {
    if (active.type !== 'aguardando') throw new Error('Quem já foi chamado ou está jogando não pode transferir de mesa.');
    const oldTable = tableById(state, active.tableId);
    oldTable.queue = oldTable.queue.filter((id) => id !== playerId);
  }

  removeReturnMembership(state, playerId, table.id);
  const hasSlot = !table.leftPlayerId || !table.rightPlayerId;
  if (hasSlot && table.queue.length === 0) {
    if (!table.leftPlayerId) table.leftPlayerId = playerId;
    else table.rightPlayerId = playerId;
    refreshTableStatus(table);
    table.lastMessage = table.status === 'jogando' ? 'Partida iniciada automaticamente' : 'Aguardando adversário';
  } else {
    insertIntoQueue(state, table, playerId);
  }

  const now = activeLocation(state, playerId);
  return {
    ok: true,
    active: now,
    message: now.type === 'aguardando'
      ? `Você entrou na fila da ${table.name}, posição ${now.position}.`
      : `Você foi chamado para a ${table.name}.`,
  };
}

export function leaveQueue(state, playerId) {
  const active = activeLocation(state, playerId);
  if (!active) return { ok: true, message: 'Você não está em nenhuma fila.' };
  if (active.type === 'jogando') throw new Error('Quem está jogando não pode sair pela tela da fila.');
  if (active.type === 'decidindo') return declinePendingDecision(state, playerId);
  const table = tableById(state, active.tableId);
  if (active.type === 'aguardando') {
    table.queue = table.queue.filter((id) => id !== playerId);
  } else {
    if (table.leftPlayerId === playerId) table.leftPlayerId = null;
    if (table.rightPlayerId === playerId) table.rightPlayerId = null;
    table.leftSets = 0;
    table.rightSets = 0;
    table.bothLeaveAfterDecider = false;
    fillTableFromQueue(table);
  }
  removeReturnMembership(state, playerId);
  return { ok: true, message: `Você saiu da Mesa ${active.tableNumber}.` };
}

export function startMatch(state, tableId) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!table.leftPlayerId || !table.rightPlayerId) throw new Error('A mesa ainda não tem dois jogadores.');
  table.status = 'jogando';
  table.lastMessage = 'Partida em andamento';
  return { ok: true, message: `Partida iniciada na ${table.name}.` };
}

function snapshot(state) {
  return JSON.parse(JSON.stringify({
    tables: state.tables,
    returnGroups: state.returnGroups,
    pendingDecisions: state.pendingDecisions || [],
    lastSetEvent: state.lastSetEvent || null,
    history: state.history,
  }));
}

function finishMatch(state, table, winnerSide) {
  const leftId = table.leftPlayerId;
  const rightId = table.rightPlayerId;
  const winnerId = winnerSide === 'left' ? leftId : rightId;
  const loserId = winnerSide === 'left' ? rightId : leftId;
  const score = `${table.leftSets} a ${table.rightSets}`;
  const winnerSets = winnerSide === 'left' ? table.leftSets : table.rightSets;
  const loserSets = winnerSide === 'left' ? table.rightSets : table.leftSets;
  const decidingSet = loserSets === winnerSets - 1;
  const bothLeave = decidingSet
    && (table.bothLeaveAfterDecider || table.queue.length >= Number(state.settings.queueThreshold || 2));

  state.history.unshift({
    id: `h-${Date.now()}-${state.history.length + 1}`,
    tableNumber: table.number,
    leftId,
    rightId,
    winnerId,
    loserId,
    score,
    leftSets: table.leftSets,
    rightSets: table.rightSets,
    module: table.module || 'normal',
    setScores: [...(table.setScores || [])],
    bothLeave,
    createdAt: new Date().toISOString(),
  });
  state.history = state.history.slice(0, 100);

  table.leftSets = 0;
  table.rightSets = 0;
  table.leftPoints = 0;
  table.rightPoints = 0;
  table.setScores = [];
  table.bothLeaveAfterDecider = false;

  state.pendingDecisions ||= [];
  state.pendingDecisions = state.pendingDecisions.filter(
    (item) => ![winnerId, loserId].includes(item.playerId),
  );
  const decisionBase = {
    tableId: table.id,
    tableNumber: table.number,
    winnerId,
    loserId,
    score,
    bothLeave,
    createdAt: new Date().toISOString(),
  };
  state.pendingDecisions.push({ ...decisionBase, playerId: loserId, role: 'perdedor' });
  if (bothLeave) {
    state.pendingDecisions.push({ ...decisionBase, playerId: winnerId, role: 'vencedor' });
  }

  if (bothLeave) {
    table.leftPlayerId = null;
    table.rightPlayerId = null;
    state.returnGroups = state.returnGroups.filter((group) => group.active);
    state.returnGroups.push({
      id: `return-${Date.now()}`,
      tableId: table.id,
      winnerId,
      loserId,
      active: true,
      createdAt: new Date().toISOString(),
    });
    fillTableFromQueue(table);
    table.lastMessage = table.leftPlayerId
      ? 'Set decisivo encerrado: os dois saíram e os próximos foram chamados'
      : 'Set decisivo encerrado: os dois saíram';
    return { bothLeave: true, winnerId, loserId, score };
  }

  // Vencedor permanece no mesmo lado; somente o perdedor sai.
  if (winnerSide === 'left') table.rightPlayerId = null;
  else table.leftPlayerId = null;
  fillTableFromQueue(table);
  table.lastMessage = table.leftPlayerId && table.rightPlayerId
    ? 'Vencedor permaneceu e o próximo foi chamado'
    : 'Vencedor aguardando o próximo adversário';
  return { bothLeave: false, winnerId, loserId, score };
}

export function recordSetWinner(state, tableId, side) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!['left', 'right'].includes(side)) throw new Error('Lado inválido.');
  if (table.status !== 'jogando') throw new Error('Inicie a partida antes de registrar o set.');

  state.undoStack.push(snapshot(state));
  state.undoStack = state.undoStack.slice(-20);
  state.lastSetEvent = { playerId: side === 'left' ? table.leftPlayerId : table.rightPlayerId, tableId: table.id, createdAt: new Date().toISOString() };

  if (side === 'left') table.leftSets += 1;
  else table.rightSets += 1;

  const winnerSets = side === 'left' ? table.leftSets : table.rightSets;
  const setsToWin = Math.max(1, Number(table.setsToWin || 2));
  if (setsToWin > 1 && table.leftSets === setsToWin - 1 && table.rightSets === setsToWin - 1) {
    table.bothLeaveAfterDecider = table.queue.length >= Number(state.settings.queueThreshold || 2);
    table.lastMessage = table.bothLeaveAfterDecider
      ? `${table.leftSets} a ${table.rightSets}: haverá set decisivo e depois os dois sairão`
      : `${table.leftSets} a ${table.rightSets}: set decisivo`;
    return { ok: true, finished: false, score: `${table.leftSets} a ${table.rightSets}`, bothLeaveAfterDecider: table.bothLeaveAfterDecider };
  }

  if (winnerSets >= setsToWin) {
    const result = finishMatch(state, table, side);
    return { ok: true, finished: true, ...result };
  }

  table.lastMessage = `Set registrado: ${table.leftSets} a ${table.rightSets}`;
  return { ok: true, finished: false, score: `${table.leftSets} a ${table.rightSets}` };
}

export function adminAssignPlayers(state, tableId, leftPlayerId, rightPlayerId) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!leftPlayerId || !rightPlayerId) throw new Error('Escolha os dois atletas.');
  if (String(leftPlayerId) === String(rightPlayerId)) throw new Error('Escolha dois atletas diferentes.');
  const left = playerById(state, leftPlayerId);
  const right = playerById(state, rightPlayerId);
  if (!left || !right) throw new Error('Atleta não encontrado.');

  state.undoStack.push(snapshot(state));
  state.undoStack = state.undoStack.slice(-20);

  // O administrador pode mover atletas: remove os escolhidos de filas e de
  // outras mesas para manter um único estado ativo por atleta.
  for (const item of state.tables) {
    item.queue = item.queue.filter((id) => ![left.id, right.id].includes(id));
    if (String(item.id) !== String(table.id)) {
      if (item.leftPlayerId === left.id || item.leftPlayerId === right.id) item.leftPlayerId = null;
      if (item.rightPlayerId === left.id || item.rightPlayerId === right.id) item.rightPlayerId = null;
      item.leftSets = 0;
      item.rightSets = 0;
      item.bothLeaveAfterDecider = false;
      fillTableFromQueue(item);
    }
  }
  state.pendingDecisions = (state.pendingDecisions || []).filter(
    (item) => ![left.id, right.id].includes(item.playerId),
  );
  state.returnGroups.forEach((group) => {
    if ([left.id, right.id].includes(group.winnerId) || [left.id, right.id].includes(group.loserId)) {
      group.active = false;
    }
  });

  table.leftPlayerId = left.id;
  table.rightPlayerId = right.id;
  table.leftSets = 0;
  table.rightSets = 0;
  table.bothLeaveAfterDecider = false;
  table.status = 'jogando';
  table.lastMessage = 'Partida iniciada automaticamente';
  return { ok: true, message: `${left.name} e ${right.name} colocados na ${table.name}.` };
}

export function adminDefineWinner(state, tableId, winnerSide, loserSets = 0, winnerSets = 2) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!['left', 'right'].includes(winnerSide)) throw new Error('Lado inválido.');
  if (!table.leftPlayerId || !table.rightPlayerId) throw new Error('Coloque dois atletas na mesa primeiro.');
  const cleanLoserSets = Number(loserSets);
  const cleanWinnerSets = Number(winnerSets);
  if (!Number.isInteger(cleanWinnerSets) || cleanWinnerSets < 1 || cleanWinnerSets > 7
      || !Number.isInteger(cleanLoserSets) || cleanLoserSets < 0 || cleanLoserSets >= cleanWinnerSets) {
    throw new Error('Placar inválido. Informe os sets de cada atleta; o vencedor precisa ter mais sets, até 7.');
  }

  state.undoStack.push(snapshot(state));
  state.undoStack = state.undoStack.slice(-20);

  table.leftSets = winnerSide === 'left' ? cleanWinnerSets : cleanLoserSets;
  table.rightSets = winnerSide === 'right' ? cleanWinnerSets : cleanLoserSets;
  table.bothLeaveAfterDecider = cleanLoserSets === cleanWinnerSets - 1
    && table.queue.length >= Number(state.settings.queueThreshold || 2);
  const result = finishMatch(state, table, winnerSide);
  const winner = playerById(state, result.winnerId);
  const loser = playerById(state, result.loserId);
  return {
    ok: true,
    finished: true,
    ...result,
    message: `${winner?.name || 'Vencedor'} ganhou de ${loser?.name || 'perdedor'} por ${cleanWinnerSets} a ${cleanLoserSets}.`,
  };
}

export function adminAddToQueue(state, tableId, playerId) {
  const table = tableById(state, tableId);
  const player = playerById(state, playerId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!player) throw new Error('Escolha um atleta.');

  const active = activeLocation(state, player.id);
  if (active && String(active.tableId) === String(table.id)) {
    return {
      ok: true,
      message: active.type === 'aguardando'
        ? `${player.name} já está na fila da ${table.name}, posição ${active.position}.`
        : `${player.name} já está na ${table.name}.`,
    };
  }

  state.undoStack.push(snapshot(state));
  state.undoStack = state.undoStack.slice(-20);

  state.pendingDecisions = (state.pendingDecisions || []).filter((item) => item.playerId !== player.id);
  // O administrador pode transferir o atleta sem duplicar o estado ativo.
  for (const item of state.tables) {
    item.queue = item.queue.filter((id) => id !== player.id);
    if (String(item.id) !== String(table.id)
      && (item.leftPlayerId === player.id || item.rightPlayerId === player.id)) {
      if (item.leftPlayerId === player.id) item.leftPlayerId = null;
      if (item.rightPlayerId === player.id) item.rightPlayerId = null;
      item.leftSets = 0;
      item.rightSets = 0;
      item.bothLeaveAfterDecider = false;
      fillTableFromQueue(item);
    }
  }
  removeReturnMembership(state, player.id, table.id);

  if ((!table.leftPlayerId || !table.rightPlayerId) && table.queue.length === 0) {
    if (!table.leftPlayerId) table.leftPlayerId = player.id;
    else table.rightPlayerId = player.id;
    refreshTableStatus(table);
    table.lastMessage = table.status === 'jogando'
      ? 'Partida iniciada automaticamente'
      : 'Aguardando adversário';
    return { ok: true, message: `${player.name} foi chamado para a ${table.name}.` };
  }

  table.queue.push(player.id);
  return {
    ok: true,
    message: `${player.name} colocado na fila da ${table.name}, posição ${table.queue.length}.`,
  };
}

export function adminRemoveFromQueue(state, playerId) {
  const player = playerById(state, playerId);
  if (!player) throw new Error('Atleta não encontrado.');
  const active = activeLocation(state, player.id);
  if (!active) return { ok: true, message: `${player.name} não está em nenhuma fila.` };
  if (active.type === 'decidindo') return declinePendingDecision(state, player.id);
  if (active.type === 'jogando') throw new Error('Quem está jogando deve sair pelo resultado da partida.');

  state.undoStack.push(snapshot(state));
  state.undoStack = state.undoStack.slice(-20);
  const table = tableById(state, active.tableId);
  if (active.type === 'aguardando') {
    table.queue = table.queue.filter((id) => id !== player.id);
  } else {
    if (table.leftPlayerId === player.id) table.leftPlayerId = null;
    if (table.rightPlayerId === player.id) table.rightPlayerId = null;
    table.leftSets = 0;
    table.rightSets = 0;
    table.bothLeaveAfterDecider = false;
    fillTableFromQueue(table);
  }
  removeReturnMembership(state, player.id);
  return { ok: true, message: `${player.name} retirado da ${table.name}.` };
}

export function pendingDecisionFor(state, playerId) {
  return (state.pendingDecisions || []).find((item) => item.playerId === playerId) || null;
}

export function decideContinueQueue(state, playerId) {
  const pending = pendingDecisionFor(state, playerId);
  if (!pending) throw new Error('Não há decisão pendente para este atleta.');
  const table = tableById(state, pending.tableId);
  const player = playerById(state, playerId);
  if (!table || !player) throw new Error('Mesa ou atleta não encontrado.');

  state.pendingDecisions = state.pendingDecisions.filter((item) => item.playerId !== playerId);

  if ((!table.leftPlayerId || !table.rightPlayerId) && table.queue.length === 0) {
    if (!table.leftPlayerId) table.leftPlayerId = playerId;
    else table.rightPlayerId = playerId;
    refreshTableStatus(table);
    table.lastMessage = table.status === 'jogando'
      ? 'Partida iniciada automaticamente'
      : 'Aguardando adversário';
    return {
      ok: true,
      message: `Você continua na ${table.name} e foi chamado para a mesa.`,
      active: activeLocation(state, playerId),
    };
  }

  insertIntoQueue(state, table, playerId);
  const active = activeLocation(state, playerId);
  return {
    ok: true,
    message: `Você continua na ${table.name}, no final da fila, posição ${active.position}.`,
    active,
  };
}

export function declinePendingDecision(state, playerId) {
  const pending = pendingDecisionFor(state, playerId);
  if (!pending) return { ok: true, message: 'Você não está em nenhuma fila.' };
  state.pendingDecisions = state.pendingDecisions.filter((item) => item.playerId !== playerId);
  removeReturnMembership(state, playerId);
  return { ok: true, message: `Você saiu da Mesa ${pending.tableNumber}.` };
}

export function recordOwnSetWinner(state, playerId) {
  const table = state.tables.find(
    (item) => item.leftPlayerId === playerId || item.rightPlayerId === playerId,
  );
  if (!table) throw new Error('Você não está em uma partida agora.');
  if (table.status !== 'jogando') throw new Error('A partida ainda não começou.');
  const side = table.leftPlayerId === playerId ? 'left' : 'right';
  return recordSetWinner(state, table.id, side);
}

export function undoOwnLast(state, playerId) {
  const event = state.lastSetEvent;
  if (!event || event.playerId !== playerId) {
    throw new Error('Não há clique seu para desfazer.');
  }
  if (Date.now() - new Date(event.createdAt).getTime() > 2 * 60 * 1000) {
    throw new Error('O prazo para desfazer terminou. Peça ajuda ao administrador.');
  }
  return undoLast(state);
}

export function undoLast(state) {
  const previous = state.undoStack.pop();
  if (!previous) throw new Error('Não há clique para desfazer.');
  state.tables = previous.tables;
  state.returnGroups = previous.returnGroups;
  state.pendingDecisions = previous.pendingDecisions || [];
  state.lastSetEvent = previous.lastSetEvent || null;
  state.history = previous.history;
  return { ok: true, message: 'Último registro desfeito.' };
}

export function addPlayer(state, name, pin) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
  if (cleanName.length < 2) throw new Error('Informe o nome do jogador.');
  if (!/^\d{4}$/.test(String(pin))) throw new Error('O código pessoal deve ter 4 números.');
  if (state.players.some((player) => player.name.toLocaleLowerCase('pt-BR') === cleanName.toLocaleLowerCase('pt-BR'))) {
    throw new Error('Já existe um jogador com esse nome.');
  }
  const id = `p-${Date.now().toString(36)}`;
  const player = { id, name: cleanName, pinHash: hashPin(String(pin), id), active: true };
  state.players.push(player);
  state.players.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return player;
}

export function resetTable(state, tableId) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  const fresh = makeTable(table.number);
  fresh.id = table.id;
  Object.assign(table, fresh);
  state.returnGroups.forEach((group) => {
    if (String(group.tableId) === String(tableId)) group.active = false;
  });
  state.pendingDecisions = (state.pendingDecisions || []).filter(
    (item) => String(item.tableId) !== String(tableId),
  );
  return { ok: true, message: `${table.name} reiniciada.` };
}

export function resetDemo(state) {
  const fresh = createInitialState();
  Object.assign(state, fresh);
  return state;
}


export function adminSetSetsToWin(state, tableId, setsToWin) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  const clean = Number(setsToWin);
  if (!Number.isInteger(clean) || clean < 1 || clean > 7) {
    throw new Error('Informe de 1 a 7 sets para vencer.');
  }
  table.setsToWin = clean;
  table.lastMessage = `Formato da ${table.name}: vence quem chegar primeiro a ${clean} ${clean === 1 ? 'set' : 'sets'}.`;
  return { ok: true, message: table.lastMessage };
}


export function adminSetTableModule(state, tableId, module) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!['normal', 'competicao'].includes(module)) throw new Error('Módulo inválido.');
  table.module = module;
  table.leftPoints = 0;
  table.rightPoints = 0;
  table.setScores = [];
  table.lastMessage = module === 'competicao'
    ? `${table.name} no módulo competição: pontos marcados um a um.`
    : `${table.name} no módulo jogos nas mesas (rodízio).`;
  return { ok: true, message: table.lastMessage };
}

// Módulo competição: árbitro marca ponto a ponto.
// Set termina com 11 pontos e vantagem mínima de 2 (10 a 10 segue até abrir 2).
export function recordPoint(state, tableId, side) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (!['left', 'right'].includes(side)) throw new Error('Lado inválido.');
  if (table.module !== 'competicao') throw new Error('Esta mesa não está no módulo competição.');
  if (table.status !== 'jogando') throw new Error('Inicie a partida antes de marcar pontos.');

  if (side === 'left') table.leftPoints += 1;
  else table.rightPoints += 1;

  const mine = side === 'left' ? table.leftPoints : table.rightPoints;
  const theirs = side === 'left' ? table.rightPoints : table.leftPoints;
  if (mine >= 11 && mine - theirs >= 2) {
    table.setScores = [...(table.setScores || []),
      { left: table.leftPoints, right: table.rightPoints }];
    const setScore = `${table.leftPoints} a ${table.rightPoints}`;
    table.leftPoints = 0;
    table.rightPoints = 0;
    const result = recordSetWinner(state, tableId, side);
    return { ...result, setFinished: true, setScore };
  }
  table.lastMessage = `Pontos do set: ${table.leftPoints} a ${table.rightPoints}`;
  return { ok: true, finished: false, setFinished: false,
    points: `${table.leftPoints} a ${table.rightPoints}` };
}

export function undoPoint(state, tableId, side) {
  const table = tableById(state, tableId);
  if (!table) throw new Error('Mesa não encontrada.');
  if (side === 'left' && table.leftPoints > 0) table.leftPoints -= 1;
  else if (side === 'right' && table.rightPoints > 0) table.rightPoints -= 1;
  else throw new Error('Não há ponto para desfazer neste lado do set atual.');
  table.lastMessage = `Pontos do set: ${table.leftPoints} a ${table.rightPoints}`;
  return { ok: true, message: 'Ponto desfeito.' };
}

// Dashboard: vitórias, derrotas, sets e pontos por atleta + confrontos diretos.
export function computeStats(history = [], players = [], moduleFilter = 'todos') {
  const rows = new Map(players.map((player) => [player.id, {
    id: player.id, name: player.name, matches: 0, wins: 0, losses: 0,
    setsWon: 0, setsLost: 0, pointsWon: 0, pointsLost: 0,
  }]));
  const pairs = new Map();
  const items = history.filter((item) => moduleFilter === 'todos'
    || (item.module || 'normal') === moduleFilter);
  for (const item of items) {
    const leftSets = Number(item.leftSets ?? String(item.score || '0 a 0').split(' a ')[0] ?? 0);
    const rightSets = Number(item.rightSets ?? String(item.score || '0 a 0').split(' a ')[1] ?? 0);
    for (const [id, setsWon, setsLost] of [
      [item.leftId, leftSets, rightSets],
      [item.rightId, rightSets, leftSets],
    ]) {
      if (!rows.has(id)) rows.set(id, { id, name: id, matches: 0, wins: 0, losses: 0,
        setsWon: 0, setsLost: 0, pointsWon: 0, pointsLost: 0 });
      const row = rows.get(id);
      row.matches += 1;
      row.setsWon += setsWon;
      row.setsLost += setsLost;
      if (item.winnerId === id) row.wins += 1; else row.losses += 1;
    }
    for (const setScore of item.setScores || []) {
      const left = rows.get(item.leftId);
      const right = rows.get(item.rightId);
      if (left) { left.pointsWon += Number(setScore.left || 0); left.pointsLost += Number(setScore.right || 0); }
      if (right) { right.pointsWon += Number(setScore.right || 0); right.pointsLost += Number(setScore.left || 0); }
    }
    const key = [item.leftId, item.rightId].sort().join('|');
    if (!pairs.has(key)) pairs.set(key, { aId: item.leftId, bId: item.rightId,
      matches: 0, aWins: 0, bWins: 0, aSets: 0, bSets: 0 });
    const pair = pairs.get(key);
    if (pair.aId === item.leftId) {
      pair.aSets += leftSets; pair.bSets += rightSets;
      if (item.winnerId === pair.aId) pair.aWins += 1; else pair.bWins += 1;
    } else {
      pair.aSets += rightSets; pair.bSets += leftSets;
      if (item.winnerId === pair.aId) pair.aWins += 1; else pair.bWins += 1;
    }
    pair.matches += 1;
  }
  return {
    totalMatches: items.length,
    ranking: [...rows.values()].filter((row) => row.matches > 0)
      .sort((a, b) => b.wins - a.wins || a.losses - b.losses
        || (b.setsWon - b.setsLost) - (a.setsWon - a.setsLost)
        || a.name.localeCompare(b.name, 'pt-BR')),
    pairs: [...pairs.values()].sort((a, b) => b.matches - a.matches),
    items,
  };
}
