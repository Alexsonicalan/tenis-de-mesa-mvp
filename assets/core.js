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

// ---------------------------------------------------------------------------
// Modo campeonato — regras configuradas a partir do Manual Tênis de Mesa
// Brasil (CBTM), item 1.9.1 (sistema de competição individual):
// - menos de 3 atletas: categoria cancelada ou atletas alocados em outra;
// - até 5 atletas: grupo único, todos contra todos, classificação final direta;
// - grupos de 3 ou 4 atletas, alocação pelo sistema COBRA (serpente por
//   ranking: 1,2,3...G, depois G...3,2,1), evitando atletas do mesmo clube
//   no mesmo grupo sempre que possível;
// - desempate nos grupos: empate entre 2 = confronto direto; empate entre
//   3 ou mais = razão de partidas, depois sets, depois pontos (somente nos
//   jogos entre os empatados) e, por último, sorteio;
// - 49 a 64 inscritos: 16 cabeças de chave + grupos de 3/4 com o restante;
// - 65 a 128: 32 cabeças de chave + grupos de 3/4 com o restante;
// - 129 ou mais: eliminatória simples, sem fase de grupos, 32 cabeças;
// - byes podem ajustar a chave eliminatória;
// - W.O.: atleta eliminado da categoria; na fase de grupos os resultados
//   anteriores são anulados; na eliminatória, não;
// - partidas em melhor de sets ímpares de 11 pontos (melhor de 3, 5, 7...);
// - classificação final: campeão = vencedor da final, 2º = perdedor da
//   final, 3º = perdedores das semifinais, 5º = quartas, 9º = oitavas.
// Adaptações configuráveis do clube (o manual não fixa para até 48):
// grupos de 3/4 com os 2 primeiros avançando à eliminatória.
// ---------------------------------------------------------------------------

export const CHAMPIONSHIP_RULES = {
  minAthletes: 3,
  singleGroupMax: 5,
  groupMinSize: 3,
  groupMaxSize: 4,
  advancePerGroup: 2,
  pointsWin: 2,
  pointsLoss: 1,
  pointsWalkover: 0,
  seedBands: [
    { maxAthletes: 48, seeds: 0, groupStage: true },
    { maxAthletes: 64, seeds: 16, groupStage: true },
    { maxAthletes: 128, seeds: 32, groupStage: true },
    { maxAthletes: Infinity, seeds: 32, groupStage: false },
  ],
};

function nextPowerOfTwo(value) {
  let size = 1;
  while (size < value) size *= 2;
  return size;
}

export function phaseName(bracketSize, roundIndex) {
  const remaining = bracketSize / (2 ** roundIndex);
  if (remaining <= 2) return 'Final';
  if (remaining === 4) return 'Semifinais';
  if (remaining === 8) return 'Quartas de final';
  if (remaining === 16) return 'Oitavas de final';
  return `Fase de ${remaining}`;
}

// Ordem padrão de cabeças de chave numa chave eliminatória.
export function bracketSeedOrder(size) {
  let order = [1, 2];
  while (order.length < size) {
    const next = [];
    const sum = order.length * 2 + 1;
    for (const seed of order) next.push(seed, sum - seed);
    order = next;
  }
  return order.slice(0, size);
}

export function planChampionship(athleteCount, options = {}) {
  const rules = { ...CHAMPIONSHIP_RULES, ...options };
  const count = Number(athleteCount);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error('Informe o número de atletas.');
  }
  if (count < rules.minAthletes) {
    return {
      athleteCount: count, format: 'cancelada', seeds: 0, groupStage: false,
      groupCount: 0, groupSizes: [], qualifiers: 0, bracketSize: 0, byes: 0,
      message: 'Menos de 3 atletas: categoria cancelada ou atletas alocados em outra categoria (CBTM 1.9.1.1).',
    };
  }
  if (count <= rules.singleGroupMax) {
    return {
      athleteCount: count, format: 'grupo-unico', seeds: 0, groupStage: true,
      groupCount: 1, groupSizes: [count], qualifiers: 0, bracketSize: 0, byes: 0,
      message: 'Até 5 atletas: grupo único, todos contra todos, classificação final pela posição no grupo (CBTM 1.9.1.2).',
    };
  }
  const band = rules.seedBands.find((item) => count <= item.maxAthletes);
  if (!band.groupStage) {
    const bracketSize = nextPowerOfTwo(count);
    return {
      athleteCount: count, format: 'eliminatoria', seeds: band.seeds,
      groupStage: false, groupCount: 0, groupSizes: [],
      qualifiers: count, bracketSize, byes: bracketSize - count,
      message: '129 ou mais: eliminatória simples, sem fase de grupos, 32 cabeças de chave (CBTM 1.9.1.7).',
    };
  }
  const groupAthletes = count - band.seeds;
  const groupCount = Math.ceil(groupAthletes / rules.groupMaxSize);
  const base = Math.floor(groupAthletes / groupCount);
  const extra = groupAthletes % groupCount;
  const groupSizes = Array.from({ length: groupCount },
    (_, index) => base + (index < extra ? 1 : 0));
  const qualifiersFromGroups = band.seeds
    ? Math.min(groupCount * rules.advancePerGroup, 32 - band.seeds > 0 ? 32 - band.seeds : groupCount * rules.advancePerGroup)
    : groupCount * rules.advancePerGroup;
  const qualifiers = band.seeds + qualifiersFromGroups;
  const bracketSize = nextPowerOfTwo(Math.max(qualifiers, 2));
  return {
    athleteCount: count,
    format: band.seeds ? 'cabecas-mais-grupos' : 'grupos-mais-eliminatoria',
    seeds: band.seeds, groupStage: true, groupCount, groupSizes,
    groupAthletes, qualifiersFromGroups, qualifiers,
    bracketSize, byes: bracketSize - qualifiers,
    message: band.seeds
      ? `${band.seeds} cabeças de chave aguardam a eliminatória; os outros ${groupAthletes} atletas jogam em ${groupCount} grupos de 3/4 (CBTM 1.9.1.7).`
      : `${groupCount} grupos de 3/4 atletas; os ${rules.advancePerGroup} primeiros de cada grupo avançam à eliminatória.`,
  };
}

// Alocação COBRA (serpente): atletas já ordenados por ranking/força.
export function buildGroups(seededPlayers, groupCount) {
  const groups = Array.from({ length: groupCount }, (_, index) => ({
    name: `Grupo ${String.fromCharCode(65 + index)}`,
    players: [],
  }));
  seededPlayers.forEach((player, index) => {
    const round = Math.floor(index / groupCount);
    const position = index % groupCount;
    const groupIndex = round % 2 === 0 ? position : groupCount - 1 - position;
    groups[groupIndex].players.push({ ...player, seed: index + 1 });
  });
  return groups;
}

export function groupMatches(group) {
  const matches = [];
  const players = group.players;
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      matches.push({
        group: group.name,
        leftId: players[i].id, rightId: players[j].id,
        leftName: players[i].name, rightName: players[j].name,
      });
    }
  }
  return matches;
}

// Classificação do grupo com desempates CBTM 1.9.1.6.
// matches: [{leftId,rightId,winnerId,leftSets,rightSets,setScores,walkoverId}]
export function computeGroupStandings(players, matches) {
  const rows = new Map(players.map((player) => [player.id, {
    id: player.id, name: player.name, played: 0, wins: 0, losses: 0,
    points: 0, setsWon: 0, setsLost: 0, pointsWon: 0, pointsLost: 0,
    walkover: false,
  }]));
  const finished = matches.filter((match) => match.winnerId);
  for (const match of finished) {
    const left = rows.get(match.leftId);
    const right = rows.get(match.rightId);
    if (!left || !right) continue;
    left.played += 1; right.played += 1;
    left.setsWon += match.leftSets || 0; left.setsLost += match.rightSets || 0;
    right.setsWon += match.rightSets || 0; right.setsLost += match.leftSets || 0;
    for (const set of match.setScores || []) {
      left.pointsWon += set.left || 0; left.pointsLost += set.right || 0;
      right.pointsWon += set.right || 0; right.pointsLost += set.left || 0;
    }
    const winner = match.winnerId === match.leftId ? left : right;
    const loser = match.winnerId === match.leftId ? right : left;
    winner.wins += 1; winner.points += CHAMPIONSHIP_RULES.pointsWin;
    loser.losses += 1;
    loser.points += match.walkoverId === loser.id
      ? CHAMPIONSHIP_RULES.pointsWalkover : CHAMPIONSHIP_RULES.pointsLoss;
    if (match.walkoverId) rows.get(match.walkoverId).walkover = true;
  }
  const ratio = (won, lost) => (won + lost === 0 ? 0 : won / (won + lost));
  const tiedStats = (ids) => {
    const stats = new Map(ids.map((id) => [id,
      { wins: 0, losses: 0, setsWon: 0, setsLost: 0, pointsWon: 0, pointsLost: 0 }]));
    for (const match of finished) {
      if (!stats.has(match.leftId) || !stats.has(match.rightId)) continue;
      const left = stats.get(match.leftId);
      const right = stats.get(match.rightId);
      left.setsWon += match.leftSets || 0; left.setsLost += match.rightSets || 0;
      right.setsWon += match.rightSets || 0; right.setsLost += match.leftSets || 0;
      for (const set of match.setScores || []) {
        left.pointsWon += set.left || 0; left.pointsLost += set.right || 0;
        right.pointsWon += set.right || 0; right.pointsLost += set.left || 0;
      }
      if (match.winnerId === match.leftId) { left.wins += 1; right.losses += 1; }
      else { right.wins += 1; left.losses += 1; }
    }
    return stats;
  };
  const sorted = [...rows.values()].sort((a, b) => b.points - a.points);
  const result = [];
  let index = 0;
  while (index < sorted.length) {
    let end = index + 1;
    while (end < sorted.length && sorted[end].points === sorted[index].points) end++;
    const tied = sorted.slice(index, end);
    if (tied.length === 2) {
      const direct = finished.find((match) =>
        [match.leftId, match.rightId].includes(tied[0].id)
        && [match.leftId, match.rightId].includes(tied[1].id));
      if (direct) tied.sort((a) => (a.id === direct.winnerId ? -1 : 1));
    } else if (tied.length > 2) {
      const stats = tiedStats(tied.map((row) => row.id));
      tied.sort((a, b) => {
        const sa = stats.get(a.id); const sb = stats.get(b.id);
        return ratio(sb.wins, sb.losses) - ratio(sa.wins, sa.losses)
          || ratio(sb.setsWon, sb.setsLost) - ratio(sa.setsWon, sa.setsLost)
          || ratio(sb.pointsWon, sb.pointsLost) - ratio(sa.pointsWon, sa.pointsLost);
      });
    }
    result.push(...tied);
    index = end;
  }
  return result.map((row, position) => ({ ...row, position: position + 1 }));
}

// Chave eliminatória: slots ordenados por força (1 = mais forte).
// slots: [{label, playerId?}] — byes vão para os slots mais fortes.
export function buildBracket(slots) {
  const size = nextPowerOfTwo(Math.max(slots.length, 2));
  const order = bracketSeedOrder(size);
  const rounds = [];
  const firstRound = [];
  for (let i = 0; i < size; i += 2) {
    const left = slots[order[i] - 1] || { label: 'Bye', bye: true };
    const right = slots[order[i + 1] - 1] || { label: 'Bye', bye: true };
    firstRound.push({
      phase: phaseName(size, 0), match: i / 2 + 1, left, right,
      winnerLabel: left.bye ? right.label : right.bye ? left.label : null,
    });
  }
  rounds.push({ phase: phaseName(size, 0), matches: firstRound });
  let matchesInRound = size / 4;
  let roundIndex = 1;
  while (matchesInRound >= 1) {
    rounds.push({
      phase: phaseName(size, roundIndex),
      matches: Array.from({ length: matchesInRound }, (_, i) => ({
        phase: phaseName(size, roundIndex), match: i + 1,
        left: { label: `Vencedor do jogo ${i * 2 + 1}` },
        right: { label: `Vencedor do jogo ${i * 2 + 2}` },
      })),
    });
    matchesInRound /= 2;
    roundIndex += 1;
  }
  return { size, byes: size - slots.length, rounds };
}

// Gera grupos + jogos + chave a partir da lista de atletas (ordem = ranking).
export function generateChampionship(players, options = {}) {
  const plan = planChampionship(players.length, options);
  if (plan.format === 'cancelada') return { plan, groups: [], matches: [], bracket: null };
  if (plan.format === 'grupo-unico') {
    const groups = [{ name: 'Grupo único', players: players.map((p, i) => ({ ...p, seed: i + 1 })) }];
    return { plan, groups, matches: groupMatches(groups[0]), bracket: null };
  }
  if (plan.format === 'eliminatoria') {
    const slots = players.map((player, i) => ({
      label: `${i + 1}º ${player.name}`, playerId: player.id,
    }));
    return { plan, groups: [], matches: [], bracket: buildBracket(slots) };
  }
  const seeds = players.slice(0, plan.seeds);
  const groupPlayers = players.slice(plan.seeds);
  const groups = buildGroups(groupPlayers, plan.groupCount);
  const matches = groups.flatMap((group) => groupMatches(group));
  // Slots da eliminatória: cabeças primeiro; depois 1ºs de grupo, 2ºs de grupo...
  const slots = seeds.map((player, i) => ({
    label: `Cabeça ${i + 1} — ${player.name}`, playerId: player.id,
  }));
  for (let place = 1; place <= CHAMPIONSHIP_RULES.advancePerGroup; place++) {
    for (const group of groups) {
      if (slots.length >= plan.qualifiers) break;
      slots.push({ label: `${place}º do ${group.name}` });
    }
  }
  return { plan, groups, matches, bracket: buildBracket(slots) };
}

// Campeonato salvo: grupos, resultados, classificação e chave que avança.
export function createChampionship(players, { name = 'Campeonato', setsToWin = 3, id } = {}) {
  const generated = generateChampionship(players);
  if (generated.plan.format === 'cancelada') {
    throw new Error(generated.plan.message);
  }
  const championship = {
    id: id || `camp-${Date.now()}`,
    name,
    createdAt: new Date().toISOString(),
    setsToWin,
    status: 'grupos',
    plan: generated.plan,
    groups: generated.groups,
    groupMatches: generated.matches.map((match, index) => ({
      ...match, id: `g${index + 1}`, winnerId: null,
      leftSets: null, rightSets: null, setScores: [],
    })),
    bracket: generated.bracket,
    championId: null,
    championName: null,
  };
  if (!championship.bracket) championship.status = 'grupo-unico';
  if (generated.plan.format === 'eliminatoria') championship.status = 'eliminatoria';
  advanceBracketByes(championship);
  return championship;
}

function bracketMatch(championship, roundIndex, matchNumber) {
  return championship.bracket?.rounds?.[roundIndex]?.matches
    ?.find((match) => match.match === matchNumber);
}

function propagateWinner(championship, roundIndex, match) {
  const winnerSide = match.left.playerId === match.winnerId ? match.left : match.right;
  match.winnerLabel = winnerSide.label;
  const next = bracketMatch(championship, roundIndex + 1, Math.ceil(match.match / 2));
  if (!next) {
    championship.championId = match.winnerId;
    championship.championName = winnerSide.label;
    championship.status = 'encerrado';
    return;
  }
  const slot = match.match % 2 === 1 ? 'left' : 'right';
  next[slot] = { label: winnerSide.label, playerId: match.winnerId };
}

export function advanceBracketByes(championship) {
  if (!championship.bracket) return championship;
  championship.bracket.rounds.forEach((round, roundIndex) => {
    for (const match of round.matches) {
      if (match.winnerId) continue;
      const byeWinner = match.left.bye && match.right.playerId ? match.right
        : match.right.bye && match.left.playerId ? match.left : null;
      if (byeWinner) {
        match.winnerId = byeWinner.playerId;
        propagateWinner(championship, roundIndex, match);
      }
    }
  });
  return championship;
}

export function championshipStandings(championship) {
  return championship.groups.map((group) => ({
    group: group.name,
    rows: computeGroupStandings(
      group.players,
      championship.groupMatches.filter((match) => match.group === group.name),
    ),
  }));
}

function fillBracketFromGroups(championship) {
  if (!championship.bracket) return;
  const standings = championshipStandings(championship);
  for (const round of championship.bracket.rounds) {
    for (const match of round.matches) {
      for (const side of ['left', 'right']) {
        const slot = match[side];
        const found = /^(\d+)º do (Grupo .+)$/.exec(slot.label || '');
        if (!found || slot.playerId) continue;
        const row = standings.find((item) => item.group === found[2])
          ?.rows[Number(found[1]) - 1];
        if (row) match[side] = { label: `${found[1]}º ${found[2]} — ${row.name}`, playerId: row.id };
      }
    }
  }
  advanceBracketByes(championship);
}

function validateScore(leftSets, rightSets, setsToWin) {
  if (!Number.isInteger(leftSets) || !Number.isInteger(rightSets)
      || leftSets < 0 || rightSets < 0 || leftSets === rightSets) {
    throw new Error('Placar de sets inválido: alguém precisa vencer.');
  }
  if (Math.max(leftSets, rightSets) < setsToWin) {
    throw new Error(`Quem vence precisa chegar a ${setsToWin} sets (melhor de ${setsToWin * 2 - 1}).`);
  }
}

export function recordChampionshipGroupResult(championship, matchId, leftSets, rightSets, setScores = []) {
  const match = championship.groupMatches.find((item) => item.id === matchId);
  if (!match) throw new Error('Jogo do grupo não encontrado.');
  validateScore(leftSets, rightSets, championship.setsToWin);
  match.leftSets = leftSets;
  match.rightSets = rightSets;
  match.setScores = setScores;
  match.winnerId = leftSets > rightSets ? match.leftId : match.rightId;
  const groupsDone = championship.groupMatches.every((item) => item.winnerId);
  if (groupsDone && championship.bracket) {
    championship.status = 'eliminatoria';
    fillBracketFromGroups(championship);
  }
  if (groupsDone && !championship.bracket) {
    const champion = championshipStandings(championship)[0]?.rows[0];
    championship.championId = champion?.id || null;
    championship.championName = champion?.name || null;
    championship.status = 'encerrado';
  }
  return championship;
}

export function recordChampionshipBracketResult(championship, roundIndex, matchNumber, leftSets, rightSets, setScores = []) {
  const match = bracketMatch(championship, roundIndex, matchNumber);
  if (!match) throw new Error('Jogo da chave não encontrado.');
  if (!match.left.playerId || !match.right.playerId) {
    throw new Error('Aguardando os classificados deste jogo.');
  }
  validateScore(leftSets, rightSets, championship.setsToWin);
  match.leftSets = leftSets;
  match.rightSets = rightSets;
  match.setScores = setScores;
  match.winnerId = leftSets > rightSets ? match.left.playerId : match.right.playerId;
  propagateWinner(championship, roundIndex, match);
  return championship;
}

// Limpar jogos: apaga resultados, mantém grupos/chave e atletas.
export function clearChampionshipGames(championship) {
  for (const match of championship.groupMatches) {
    match.winnerId = null;
    match.leftSets = null;
    match.rightSets = null;
    match.setScores = [];
  }
  if (championship.bracket) {
    const slots = [];
    // Reconstrói a chave do zero a partir dos slots iniciais conhecidos.
    for (const match of championship.bracket.rounds[0].matches) {
      slots.push(match.left, match.right);
    }
    const ordered = bracketSeedOrder(championship.bracket.size);
    const initial = [];
    slots.forEach((slot, index) => {
      const groupSlot = /^(\d+)º (?:do )?(Grupo .+?)(?: — .+)?$/.exec(slot.label || '');
      initial[ordered[index] - 1] = groupSlot
        ? { label: `${groupSlot[1]}º do ${groupSlot[2]}` }
        : slot;
    });
    championship.bracket = buildBracket(initial.filter(Boolean));
  }
  championship.championId = null;
  championship.championName = null;
  championship.status = championship.bracket
    ? (championship.plan.format === 'eliminatoria' ? 'eliminatoria' : 'grupos')
    : 'grupo-unico';
  advanceBracketByes(championship);
  return championship;
}

// Reiniciar: gera o campeonato de novo com os mesmos atletas e formato.
export function restartChampionship(championship) {
  const players = championship.groups.length
    ? [
      ...championship.bracket?.rounds[0].matches.flatMap((match) => [match.left, match.right])
        .filter((slot) => /^Cabeça \d+/.test(slot.label || ''))
        .map((slot) => ({ id: slot.playerId, name: slot.label.replace(/^Cabeça \d+ — /, '') })),
      ...championship.groups.flatMap((group) => group.players)
        .sort((a, b) => a.seed - b.seed)
        .map((player) => ({ id: player.id, name: player.name })),
    ]
    : championship.bracket.rounds[0].matches.flatMap((match) => [match.left, match.right])
      .filter((slot) => slot.playerId)
      .map((slot) => ({ id: slot.playerId, name: slot.label.replace(/^\d+º /, '') }));
  return createChampionship(players, {
    name: championship.name,
    setsToWin: championship.setsToWin,
    id: championship.id,
  });
}

// Cabeças de chave escolhidos pelo administrador (enquanto não há ranking):
// um por grupo para equilibrar; acima de 48, os cabeças previstos no manual.
export function championshipSeedCount(athleteCount) {
  const plan = planChampionship(athleteCount);
  if (plan.format === 'cancelada' || plan.format === 'grupo-unico') return 0;
  return plan.seeds || plan.groupCount;
}

export function shufflePlayers(players, random = Math.random) {
  const copy = [...players];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// seedIds: cabeças escolhidos (ordem = grupo 1, 2, 3...). Sem seedIds,
// sorteio aleatório de todos. Os demais atletas são sorteados e distribuídos
// pelo COBRA, mantendo um cabeça de chave por grupo.
export function orderPlayersForChampionship(players, seedIds = [], random = Math.random) {
  const seedCount = championshipSeedCount(players.length);
  if (!seedIds.length) return shufflePlayers(players, random);
  if (seedIds.length !== seedCount) {
    throw new Error(`Escolha ${seedCount} cabeça(s) de chave.`);
  }
  if (new Set(seedIds).size !== seedIds.length) {
    throw new Error('Não repita o mesmo atleta como cabeça de chave.');
  }
  const seeds = seedIds.map((id) => {
    const player = players.find((item) => item.id === id);
    if (!player) throw new Error('Cabeça de chave não encontrado na lista.');
    return player;
  });
  const rest = shufflePlayers(
    players.filter((player) => !seedIds.includes(player.id)), random);
  return [...seeds, ...rest];
}

// Arbitragem do campeonato: juiz marca ponto a ponto dentro do set.
// Set até 11 com vantagem de 2; pontos de cada set ficam registrados
// para chaveamento e critério de desempate.
export function championshipMatchRef(championship, kind, matchId, roundIndex) {
  if (kind === 'group') {
    return championship.groupMatches.find((match) => match.id === matchId) || null;
  }
  return bracketMatch(championship, roundIndex, Number(matchId)) || null;
}

export function recordChampionshipPoint(championship, kind, matchId, roundIndex, side) {
  const match = championshipMatchRef(championship, kind, matchId, roundIndex);
  if (!match) throw new Error('Jogo não encontrado.');
  if (match.winnerId) throw new Error('Este jogo já terminou.');
  if (kind === 'bracket' && (!match.left.playerId || !match.right.playerId)) {
    throw new Error('Aguardando os classificados deste jogo.');
  }
  match.currentLeftPoints ||= 0;
  match.currentRightPoints ||= 0;
  match.setScores ||= [];
  match.leftSets ||= 0;
  match.rightSets ||= 0;
  if (side === 'left') match.currentLeftPoints += 1;
  else if (side === 'right') match.currentRightPoints += 1;
  else throw new Error('Lado inválido.');

  const mine = side === 'left' ? match.currentLeftPoints : match.currentRightPoints;
  const theirs = side === 'left' ? match.currentRightPoints : match.currentLeftPoints;
  if (mine >= 11 && mine - theirs >= 2) {
    match.setScores = [...match.setScores,
      { left: match.currentLeftPoints, right: match.currentRightPoints }];
    if (side === 'left') match.leftSets += 1;
    else match.rightSets += 1;
    const setScore = `${match.currentLeftPoints} a ${match.currentRightPoints}`;
    match.currentLeftPoints = 0;
    match.currentRightPoints = 0;
    if (Math.max(match.leftSets, match.rightSets) >= championship.setsToWin) {
      if (kind === 'group') {
        recordChampionshipGroupResult(
          championship, match.id, match.leftSets, match.rightSets, match.setScores);
      } else {
        recordChampionshipBracketResult(
          championship, roundIndex, match.match,
          match.leftSets, match.rightSets, match.setScores);
      }
      return { championship, setFinished: true, matchFinished: true, setScore };
    }
    return { championship, setFinished: true, matchFinished: false, setScore };
  }
  return { championship, setFinished: false, matchFinished: false,
    points: `${match.currentLeftPoints} a ${match.currentRightPoints}` };
}

export function undoChampionshipPoint(championship, kind, matchId, roundIndex, side) {
  const match = championshipMatchRef(championship, kind, matchId, roundIndex);
  if (!match) throw new Error('Jogo não encontrado.');
  if (side === 'left' && (match.currentLeftPoints || 0) > 0) match.currentLeftPoints -= 1;
  else if (side === 'right' && (match.currentRightPoints || 0) > 0) match.currentRightPoints -= 1;
  else throw new Error('Não há ponto para desfazer neste lado do set atual.');
  return championship;
}
