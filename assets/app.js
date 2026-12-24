import {
  activeLocation,
  addPlayer,
  adminAddToQueue,
  adminAssignPlayers,
  adminDefineWinner,
  adminRemoveFromQueue,
  adminSetSetsToWin,
  adminSetTableModule,
  computeStats,
  championshipSeedCount,
  championshipStandings,
  clearChampionshipGames,
  createChampionship,
  generateChampionship,
  orderPlayersForChampionship,
  recordChampionshipBracketResult,
  recordChampionshipGroupResult,
  recordChampionshipPoint,
  undoChampionshipPoint,
  restartChampionship,
  createInitialState,
  decideContinueQueue,
  declinePendingDecision,
  identifyPlayer,
  joinQueue,
  leaveQueue,
  pendingDecisionFor,
  playerById,
  playerFromToken,
  recordOwnSetWinner,
  recordPoint,
  recordSetWinner,
  resetDemo,
  resetTable,
  startMatch,
  syncDemoPlayers,
  tableById,
  tableByNumber,
  undoLast,
  undoOwnLast,
  undoPoint,
} from './core.js';

const config = window.APP_CONFIG || {};
const supabaseConfigured = Boolean(config.supabaseUrl && config.supabaseAnonKey);
const DEMO_STATE_KEY = 'tenis-de-mesa-demo-state-v1';
const DEVICE_TOKEN_KEY = 'tenis-de-mesa-device-token-v1';

let state = null;
let dashboardFilter = 'todos';
let championshipPreview = null;
let selectedChampionshipId = null;
let pendingDanger = null;
let championshipPlayers = null;
let seedPicker = null;
let refereeMatch = null;
let tabletSwapped = false;
let supabase = null;
let supabaseSession = null;
let selectedQueueTable = null;
let playerSearch = '';
let selectedPlayerId = '';
let refreshTimer = null;
const initialAuthParams = new URLSearchParams(
  `${location.search.replace(/^\?/, '')}&${location.hash.replace(/^#\/?/, '')}`,
);
let passwordSetupRequired = ['invite', 'recovery'].includes(initialAuthParams.get('type'))
  || initialAuthParams.has('access_token');
const initialAuthError = initialAuthParams.get('error_description');
let pendingAdminRoute = 'admin';
let showOtherTables = false;
let confirmOwnWin = false;

const app = document.querySelector('#app');
const toast = document.querySelector('#toast');
const modeBadge = document.querySelector('#mode-badge');
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('tenis-de-mesa-demo') : null;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { toast.className = 'toast'; }, 4200);
}

function route() {
  const raw = location.hash.replace(/^#\/?/, '') || 'tv';
  const [path, queryString = ''] = raw.split('?');
  return { path: path || 'tv', params: new URLSearchParams(queryString) };
}

function playerName(playerId) {
  return playerById(state, playerId)?.name || '—';
}

function statusLabel(status) {
  return {
    livre: 'Livre',
    aguardando: 'Aguardando adversário',
    chamados: 'Jogadores chamados',
    jogando: 'Jogando',
  }[status] || status;
}

function loadDemoState() {
  try {
    const saved = JSON.parse(localStorage.getItem(DEMO_STATE_KEY));
    if (saved?.version === 1 && Array.isArray(saved.tables)) return syncDemoPlayers(saved);
  } catch { /* usa estado inicial */ }
  return createInitialState();
}

function saveDemoState(broadcast = true) {
  localStorage.setItem(DEMO_STATE_KEY, JSON.stringify(state));
  if (broadcast) channel?.postMessage({ type: 'state-updated' });
}

async function initSupabase() {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);
  const { data } = await supabase.auth.getSession();
  supabaseSession = data.session;
  supabase.auth.onAuthStateChange((event, session) => {
    supabaseSession = session;
    if (event === 'PASSWORD_RECOVERY') passwordSetupRequired = true;
    render();
  });
  await refreshSupabaseState();
  supabase
    .channel('tenis-de-mesa-publico')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'game_tables' }, scheduleRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'queue_entries' }, scheduleRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'player_active_states' }, scheduleRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'pending_return_decisions' }, scheduleRefresh)
    .subscribe();
  setInterval(scheduleRefresh, 20000);
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    try {
      await refreshSupabaseState();
      render();
    } catch (error) {
      console.error(error);
    }
  }, 250);
}

async function refreshSupabaseState() {
  const { data, error } = await supabase.rpc('get_public_state', { p_club_slug: config.clubSlug || 'demo' });
  if (error) throw error;
  state = data;
}

async function rpc(name, args = {}) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(error.message);
  await refreshSupabaseState();
  return data;
}

function requireSupabaseLogin() {
  if (supabaseConfigured && !supabaseSession) {
    throw new Error('Entre como administrador/árbitro na tela Administração para usar o controle no modo Supabase.');
  }
}

const service = {
  async identify(playerId, pin) {
    if (!supabaseConfigured) {
      const result = identifyPlayer(state, playerId, pin);
      saveDemoState();
      return result;
    }
    return rpc('identify_player', {
      p_club_slug: config.clubSlug || 'demo',
      p_player_id: playerId,
      p_pin: pin,
    });
  },
  async join(table, transfer = false) {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado. Identifique-se novamente.');
      const result = joinQueue(state, player.id, table.id, { transfer });
      saveDemoState();
      return result;
    }
    return rpc('join_queue', { p_token: token, p_table_id: table.id, p_transfer: transfer });
  },
  async leave() {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado.');
      const result = leaveQueue(state, player.id);
      saveDemoState();
      return result;
    }
    return rpc('leave_queue', { p_token: token });
  },
  async decideContinue() {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado.');
      const result = decideContinueQueue(state, player.id);
      saveDemoState();
      return result;
    }
    return rpc('decide_continue_queue', { p_token: token });
  },
  async declineDecision() {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado.');
      const result = declinePendingDecision(state, player.id);
      saveDemoState();
      return result;
    }
    return rpc('decline_pending_decision', { p_token: token });
  },
  async ownWin() {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado.');
      const result = recordOwnSetWinner(state, player.id);
      saveDemoState();
      return result;
    }
    return rpc('record_own_set_winner', {
      p_token: token,
      p_event_key: crypto.randomUUID(),
    });
  },
  async undoOwn() {
    const token = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (!token) throw new Error('Identifique-se primeiro.');
    if (!supabaseConfigured) {
      const player = playerFromToken(state, token);
      if (!player) throw new Error('Este celular não está mais vinculado.');
      const result = undoOwnLast(state, player.id);
      saveDemoState();
      return result;
    }
    return rpc('undo_own_last_record', { p_token: token });
  },
  async start(table) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = startMatch(state, table.id);
      saveDemoState();
      return result;
    }
    return rpc('start_match', { p_table_id: table.id });
  },
  async record(table, side) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = recordSetWinner(state, table.id, side);
      saveDemoState();
      return result;
    }
    return rpc('record_set_winner', {
      p_table_id: table.id,
      p_side: side,
      p_event_key: crypto.randomUUID(),
    });
  },
  async undo() {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = undoLast(state);
      saveDemoState();
      return result;
    }
    return rpc('undo_last_record', { p_club_slug: config.clubSlug || 'demo' });
  },
  async addPlayer(name, pin) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const player = addPlayer(state, name, pin);
      saveDemoState();
      return { message: `${player.name} cadastrado.` };
    }
    return rpc('admin_add_player', {
      p_club_slug: config.clubSlug || 'demo',
      p_name: name,
      p_pin: pin,
    });
  },
  async updateThreshold(value) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      state.settings.queueThreshold = Number(value);
      saveDemoState();
      return { message: 'Configuração salva.' };
    }
    return rpc('admin_update_settings', {
      p_club_slug: config.clubSlug || 'demo',
      p_queue_threshold: Number(value),
    });
  },
  async resetTable(table) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = resetTable(state, table.id);
      saveDemoState();
      return result;
    }
    return rpc('admin_reset_table', { p_table_id: table.id });
  },
  async assignPlayers(table, leftPlayerId, rightPlayerId) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminAssignPlayers(state, table.id, leftPlayerId, rightPlayerId);
      saveDemoState();
      return result;
    }
    return rpc('admin_assign_players', {
      p_table_id: table.id,
      p_left_player_id: leftPlayerId,
      p_right_player_id: rightPlayerId,
    });
  },
  async defineWinner(table, winnerSide, loserSets, winnerSets) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminDefineWinner(state, table.id, winnerSide, loserSets, winnerSets);
      saveDemoState();
      return result;
    }
    return rpc('admin_define_winner', {
      p_table_id: table.id,
      p_winner_side: winnerSide,
      p_loser_sets: Number(loserSets),
      p_winner_sets: Number(winnerSets),
    });
  },
  async setSetsToWin(table, setsToWin) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminSetSetsToWin(state, table.id, setsToWin);
      saveDemoState();
      return result;
    }
    return rpc('admin_set_sets_to_win', {
      p_table_id: table.id,
      p_sets_to_win: Number(setsToWin),
    });
  },
  async saveChampionship(championship) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      state.championships ||= [];
      const index = state.championships.findIndex((item) => item.id === championship.id);
      if (index >= 0) state.championships[index] = championship;
      else state.championships.unshift(championship);
      saveDemoState();
      return { ok: true, message: 'Campeonato salvo.' };
    }
    return rpc('admin_save_championship', {
      p_club_slug: config.clubSlug || 'demo',
      p_championship: championship,
    });
  },
  async deleteChampionship(championship) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      state.championships = (state.championships || [])
        .filter((item) => item.id !== championship.id);
      saveDemoState();
      return { ok: true, message: 'Campeonato excluído.' };
    }
    return rpc('admin_delete_championship', {
      p_club_slug: config.clubSlug || 'demo',
      p_championship_id: championship.id,
    });
  },
  async setTableModule(table, module) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminSetTableModule(state, table.id, module);
      saveDemoState();
      return result;
    }
    return rpc('admin_set_table_module', { p_table_id: table.id, p_module: module });
  },
  async recordPoint(table, side) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = recordPoint(state, table.id, side);
      saveDemoState();
      return result;
    }
    return rpc('record_point', { p_table_id: table.id, p_side: side });
  },
  async undoPoint(table, side) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = undoPoint(state, table.id, side);
      saveDemoState();
      return result;
    }
    return rpc('undo_point', { p_table_id: table.id, p_side: side });
  },
  async addToQueue(table, playerId) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminAddToQueue(state, table.id, playerId);
      saveDemoState();
      return result;
    }
    return rpc('admin_add_to_queue', { p_table_id: table.id, p_player_id: playerId });
  },
  async removeFromQueue(playerId) {
    requireSupabaseLogin();
    if (!supabaseConfigured) {
      const result = adminRemoveFromQueue(state, playerId);
      saveDemoState();
      return result;
    }
    return rpc('admin_remove_from_queue', { p_player_id: playerId });
  },
};

function rememberedPlayer() {
  const token = localStorage.getItem(DEVICE_TOKEN_KEY);
  if (!token || !state) return null;
  if (!supabaseConfigured) return playerFromToken(state, token);
  try {
    const saved = JSON.parse(localStorage.getItem(`${DEVICE_TOKEN_KEY}-player`) || 'null');
    return saved?.id ? playerById(state, saved.id) || saved : null;
  } catch {
    return null;
  }
}

function formatLabel(table) {
  const setsToWin = Number(table.setsToWin || 2);
  return `Melhor de ${setsToWin * 2 - 1} sets · vence quem ganhar ${setsToWin} primeiro`;
}

function queueHtml(table) {
  if (!table.queue.length) return '<p class="empty">Ninguém aguardando.</p>';
  return `<ol class="queue-list">${table.queue.map((id, index) => `
    <li><b>${index + 1}º</b> ${escapeHtml(playerName(id))}</li>`).join('')}</ol>`;
}

function tableCard(table, { control = false } = {}) {
  const left = playerName(table.leftPlayerId);
  const right = playerName(table.rightPlayerId);
  return `
    <article class="table-card ${control ? 'control-card' : ''}">
      <div class="table-head">
        <h2>${escapeHtml(table.name)}</h2>
        <span class="status ${escapeHtml(table.status)}">${statusLabel(table.status)}</span>
      </div>
      <div class="scoreboard">
        <section class="player-side left">
          <small>Esquerda</small>
          <div class="player-name">${escapeHtml(left)}</div>
          <div class="sets">${table.leftSets}</div>
        </section>
        <div class="net" aria-hidden="true"></div>
        <section class="player-side right">
          <small>Direita</small>
          <div class="player-name">${escapeHtml(right)}</div>
          <div class="sets">${table.rightSets}</div>
        </section>
      </div>
      <div class="table-message">${escapeHtml(table.lastMessage || '')}<br>
        <small>${table.module === 'competicao' ? 'Módulo competição' : 'Jogos nas mesas'} · ${formatLabel(table)}</small>
        ${table.module === 'competicao' ? `<br><strong>Pontos do set: ${table.leftPoints || 0} a ${table.rightPoints || 0}</strong>${(table.setScores || []).length ? `<br><small>Sets: ${table.setScores.map((set) => `${set.left}×${set.right}`).join(' · ')}</small>` : ''}` : ''}
      </div>
      <div class="queue-box">
        <h3>Fila (${table.queue.length})</h3>
        ${queueHtml(table)}
      </div>
      ${control ? `
        <div class="actions" style="margin-top:1rem">
          <button class="btn orange" data-action="start" data-table="${table.id}" ${table.status === 'chamados' ? '' : 'disabled'}>
            ${table.status === 'jogando' ? 'Partida em andamento' : 'Confirmar entrada e iniciar'}
          </button>
        </div>
        ${table.module === 'competicao' ? `
        <div class="set-buttons">
          <button class="set-button left" data-action="record-point" data-table="${table.id}" data-side="left" ${table.status === 'jogando' ? '' : 'disabled'}>
            <small>Ponto para</small><strong>${escapeHtml(left)}</strong><span>${table.leftPoints || 0}</span>
          </button>
          <button class="set-button right" data-action="record-point" data-table="${table.id}" data-side="right" ${table.status === 'jogando' ? '' : 'disabled'}>
            <small>Ponto para</small><strong>${escapeHtml(right)}</strong><span>${table.rightPoints || 0}</span>
          </button>
        </div>
        <div class="actions" style="margin-top:.6rem">
          <button class="btn ghost" data-action="undo-point" data-table="${table.id}" data-side="left">Desfazer ponto ${escapeHtml(left)}</button>
          <button class="btn ghost" data-action="undo-point" data-table="${table.id}" data-side="right">Desfazer ponto ${escapeHtml(right)}</button>
        </div>` : `
        <div class="set-buttons">
          <button class="set-button left" data-action="record" data-table="${table.id}" data-side="left" ${table.status === 'jogando' ? '' : 'disabled'}>
            <small>Venceu o set</small><strong>${escapeHtml(left)}</strong><span>${table.leftSets}</span>
          </button>
          <button class="set-button right" data-action="record" data-table="${table.id}" data-side="right" ${table.status === 'jogando' ? '' : 'disabled'}>
            <small>Venceu o set</small><strong>${escapeHtml(right)}</strong><span>${table.rightSets}</span>
          </button>
        </div>`}` : ''}
    </article>`;
}

function hero(eyebrow, title, text) {
  return `<section class="hero"><div>
    <div class="eyebrow">${escapeHtml(eyebrow)}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(text)}</p>
  </div></section>`;
}

function renderLogin() {
  const destination = pendingAdminRoute === 'controle' ? 'o controle das partidas' : 'a administração das partidas';
  app.innerHTML = `
    ${hero('Área do administrador', 'Login admin', 'Entre para montar mesas, colocar atletas nas filas, iniciar partidas e definir vencedor e perdedor.')}
    <section class="panel form-grid" style="max-width:560px;margin:0 auto">
      ${!supabaseConfigured
        ? `<p class="notice">Modo demonstração local: o login não é necessário neste navegador.</p>
           <a class="btn orange" href="#/admin" style="text-decoration:none;text-align:center">Gerenciar partidas</a>`
        : supabaseSession && state.viewerIsAdmin
          ? `<p class="notice success">Conectado como administrador: ${escapeHtml(supabaseSession.user.email)}.</p>
             <div class="actions">
               <a class="btn orange" href="#/admin" style="text-decoration:none">Gerenciar partidas</a>
               <a class="btn secondary" href="#/controle" style="text-decoration:none">Controle dos sets</a>
               <button class="btn ghost" data-action="logout">Sair</button>
             </div>`
          : supabaseSession
            ? `<p class="notice">Esta conta não é administradora do clube.</p>
               <button class="btn ghost" data-action="logout">Sair e entrar com outra conta</button>`
          : `<p class="muted">Faça login para acessar ${destination}.</p>
             <form id="admin-login-form" class="form-grid">
               <label>E-mail do administrador
                 <input name="email" type="email" autocomplete="username" required placeholder="admin@exemplo.com">
               </label>
               <label>Senha
                 <input name="password" type="password" autocomplete="current-password" required placeholder="Sua senha">
               </label>
               <button class="btn orange" type="submit">Entrar e gerenciar partidas</button>
               <button class="btn ghost" type="button" data-action="forgot-password">Esqueci minha senha</button>
             </form>
             <p class="muted">Atletas não usam esta tela: eles entram na fila pelo QR Code com nome e código pessoal.</p>`}
    </section>`;

  document.querySelector('#admin-login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await runAction(async () => {
      const { error } = await supabase.auth.signInWithPassword({
        email: String(data.get('email') || '').trim(),
        password: String(data.get('password') || ''),
      });
      if (error) throw error;
      location.hash = `#/${pendingAdminRoute}`;
      return { message: 'Login administrativo realizado.' };
    });
  });
}

function renderPasswordSetup() {
  app.innerHTML = `
    ${hero('Acesso administrativo', 'Defina sua senha', 'Você recebeu um convite de administrador. Crie uma senha para entrar na Administração do sistema.')}
    <section class="panel form-grid" style="max-width:560px;margin:0 auto">
      ${initialAuthError ? `<p class="notice">${escapeHtml(initialAuthError)}</p>` : ''}
      ${supabaseSession
        ? `<p class="notice success">Convite reconhecido para ${escapeHtml(supabaseSession.user.email)}.</p>
           <form id="password-setup-form" class="form-grid">
             <label>Nova senha
               <input name="password" type="password" autocomplete="new-password" minlength="6" required>
             </label>
             <label>Repita a nova senha
               <input name="password-confirm" type="password" autocomplete="new-password" minlength="6" required>
             </label>
             <button class="btn orange" type="submit">Salvar senha e entrar</button>
           </form>`
        : '<p class="notice">Validando o convite… Se esta mensagem não sair, o link pode ter expirado. Peça um novo convite ao administrador do Supabase.</p>'}
    </section>`;

  document.querySelector('#password-setup-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') || '');
    const confirmation = String(data.get('password-confirm') || '');
    await runAction(async () => {
      if (password.length < 6) throw new Error('A senha deve ter pelo menos 6 caracteres.');
      if (password !== confirmation) throw new Error('As senhas não conferem.');
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      passwordSetupRequired = false;
      location.hash = '#/admin';
      return { message: 'Senha definida. Você já está conectado como administrador.' };
    });
  });
}

function otherTableOption(table) {
  const onTable = [table.leftPlayerId, table.rightPlayerId].filter(Boolean).map(playerName);
  return `
    <article class="panel form-grid">
      <div class="table-head">
        <h3>${escapeHtml(table.name)}</h3>
        <span class="status ${escapeHtml(table.status)}">${statusLabel(table.status)}</span>
      </div>
      <p><strong>Na mesa:</strong> ${onTable.length ? onTable.map(escapeHtml).join(' × ') : 'ninguém'}</p>
      <p><strong>Inscritos na fila: ${table.queue.length}</strong></p>
      ${table.queue.length
        ? `<ol class="queue-list">${table.queue.map((id, index) => `<li><b>${index + 1}º</b> ${escapeHtml(playerName(id))}</li>`).join('')}</ol>`
        : '<p class="empty">Ninguém aguardando nesta mesa.</p>'}
      <button class="btn orange" data-action="decision-table" data-table="${table.id}">
        Entrar na fila da ${escapeHtml(table.name)}
      </button>
    </article>`;
}

function ownUndoButton(player) {
  const event = state.lastSetEvent;
  if (!event || event.playerId !== player.id) return '';
  if (Date.now() - new Date(event.createdAt).getTime() > 2 * 60 * 1000) return '';
  return `<button class="btn ghost" data-action="own-undo">Desfazer clique sem querer</button>
          <p class="muted">Disponível por 2 minutos após marcar a vitória.</p>`;
}

function renderDecisionPrompt(player, pending) {
  const originTable = tableById(state, pending.tableId);
  const winnerName = playerName(pending.winnerId);
  const loserName = playerName(pending.loserId);
  const resultText = pending.role === 'vencedor'
    ? `Você venceu ${loserName} por ${pending.score}, mas os dois saem por causa da fila.`
    : `${winnerName} venceu por ${pending.score}.`;

  if (showOtherTables) {
    const others = state.tables.filter((table) => String(table.id) !== String(pending.tableId));
    app.innerHTML = `
      ${hero('Partida encerrada', 'Escolha outra mesa', 'Veja quantas pessoas estão inscritas e quem está em cada fila antes de escolher.')}
      <section class="tables-grid">${others.map(otherTableOption).join('')}</section>
      <div class="actions" style="margin-top:1rem">
        <button class="btn secondary" data-action="decision-back">Voltar</button>
        ${ownUndoButton(player)}
        <button class="btn ghost" data-action="decision-decline">Não voltar agora</button>
      </div>`;
    return;
  }

  app.innerHTML = `
    ${hero('Partida encerrada', `E agora, ${player.name}?`, resultText)}
    <section class="panel form-grid" style="max-width:640px;margin:0 auto">
      <h2>Você continua na ${escapeHtml(originTable?.name || `Mesa ${pending.tableNumber}`)} ou quer mudar de mesa?</h2>
      <p class="muted">Se continuar, você entra automaticamente no final da fila desta mesa, atrás de quem já está aguardando.</p>
      <button class="btn orange" data-action="decision-continue">
        Continuar na ${escapeHtml(originTable?.name || `Mesa ${pending.tableNumber}`)}
      </button>
      <button class="btn secondary" data-action="decision-change">Mudar de mesa</button>
      ${ownUndoButton(player)}
        <button class="btn ghost" data-action="decision-decline">Não voltar agora</button>
    </section>`;
}

function renderOwnMatch(player) {
  const table = state.tables.find(
    (item) => item.leftPlayerId === player.id || item.rightPlayerId === player.id,
  );
  if (!table || table.status !== 'jogando') return false;
  const opponentId = table.leftPlayerId === player.id ? table.rightPlayerId : table.leftPlayerId;
  const mySets = table.leftPlayerId === player.id ? table.leftSets : table.rightSets;
  const opponentSets = table.leftPlayerId === player.id ? table.rightSets : table.leftSets;
  app.innerHTML = `
    ${hero(table.name, `Sua partida, ${player.name}`, 'Esta tela aparece somente no seu celular, porque ele está vinculado ao seu nome.')}
    <section class="panel form-grid" style="max-width:640px;margin:0 auto;text-align:center">
      <p class="muted">Você está jogando contra</p>
      <h2>${escapeHtml(playerName(opponentId))}</h2>
      <p style="font-size:2.2rem;font-weight:800;margin:.2rem 0">${mySets} × ${opponentSets}</p>
      <p class="muted">Sets: você × adversário</p>
      ${table.module === 'competicao'
        ? `<p style="font-size:1.6rem;font-weight:800">Pontos do set: ${table.leftPlayerId === player.id ? (table.leftPoints || 0) : (table.rightPoints || 0)} × ${table.leftPlayerId === player.id ? (table.rightPoints || 0) : (table.leftPoints || 0)}</p>
           <p class="muted">Módulo competição: o árbitro marca os pontos um a um.</p>`
        : confirmOwnWin
        ? `<p class="notice">Confirmar que você venceu este set?</p>
           <button class="btn orange" data-action="own-win-confirm">Sim, venci este set</button>
           <button class="btn ghost" data-action="own-win-cancel">Cancelar</button>`
        : `<button class="btn orange" data-action="own-win" style="font-size:1.25rem;padding:1.1rem">
             Venci este set
           </button>
           <p class="muted">Ao terminar o set, toque no botão para validar sua vitória. É a mesma ação que depois será feita no botão físico do ESP32.</p>`}
      <p class="muted">Fila da mesa: ${table.queue.length ? table.queue.map((id) => escapeHtml(playerName(id))).join(', ') : 'ninguém aguardando'}</p>
      ${ownUndoButton(player)}
    </section>`;
  return true;
}

function renderTv() {
  app.innerHTML = `
    ${hero(state.club?.name || 'Clube', 'Mesas e filas', 'Placar de sets do rodízio, jogadores chamados e ordem de espera das quatro mesas.')}
    <section class="tables-grid">${state.tables.map((table) => tableCard(table)).join('')}</section>`;
}

function renderControl() {
  app.innerHTML = `
    ${hero('Controle do rodízio', 'Botões grandes', 'Confirme a entrada dos jogadores e toque no lado que venceu cada set.')}
    ${supabaseConfigured && !supabaseSession ? '<div class="notice" style="margin-bottom:1rem">No modo Supabase, o controle exige login de administrador/árbitro na tela Administração.</div>' : ''}
    <div class="actions" style="margin-bottom:1rem">
      <button class="btn secondary" data-action="undo">Desfazer último set</button>
      <a class="btn ghost" href="#/tv" style="text-decoration:none">Abrir tela da TV</a>
    </div>
    <section class="control-grid">${state.tables.map((table) => tableCard(table, { control: true })).join('')}</section>`;
}

function filteredPlayers() {
  const term = playerSearch.trim().toLocaleLowerCase('pt-BR');
  return state.players
    .filter((player) => player.active !== false)
    .filter((player) => !term || player.name.toLocaleLowerCase('pt-BR').includes(term))
    .slice(0, 30);
}

function renderQueue(params) {
  const mesaParam = Number(params.get('mesa'));
  if (mesaParam && tableByNumber(state, mesaParam)) selectedQueueTable = mesaParam;
  if (!selectedQueueTable) selectedQueueTable = 1;
  const table = tableByNumber(state, selectedQueueTable);
  const player = rememberedPlayer();
  const active = player ? activeLocation(state, player.id) : null;

  const identification = player ? `
    <div class="notice success">
      <strong>Olá, ${escapeHtml(player.name)}.</strong><br>
      ${active
        ? `Você está ${active.type} na Mesa ${active.tableNumber}${active.position ? `, posição ${active.position}` : ''}.`
        : 'Este celular já está vinculado a você. Não precisa fazer login novamente.'}
    </div>
    <div class="actions">
      ${active && String(active.tableId) !== String(table.id) && active.type === 'aguardando'
        ? `<button class="btn orange" data-action="join" data-transfer="true">Transferir para a ${escapeHtml(table.name)}</button>` : ''}
      ${!active ? `<button class="btn orange" data-action="join">Entrar na fila da ${escapeHtml(table.name)}</button>` : ''}
      ${active && String(active.tableId) === String(table.id)
        ? `<button class="btn secondary" disabled>Você já está nesta mesa</button>` : ''}
      ${active && active.type !== 'jogando' ? '<button class="btn danger" data-action="leave">Sair da fila/mesa</button>' : ''}
      <button class="btn ghost" data-action="forget-device">Não sou ${escapeHtml(player.name)}</button>
    </div>` : `
    <form id="identify-form" class="form-grid">
      <div class="notice">Primeira vez neste celular: selecione seu nome cadastrado e informe seu código pessoal de 4 números. Depois, o celular fica lembrado.</div>
      <label>Buscar seu nome
        <input id="player-search" type="search" autocomplete="off" placeholder="Digite as primeiras letras" value="${escapeHtml(playerSearch)}">
      </label>
      <label>Seu nome
        <select id="player-select" required>
          <option value="">Selecione…</option>
          ${filteredPlayers().map((item) => `<option value="${item.id}" ${String(item.id) === String(selectedPlayerId) ? 'selected' : ''}>${escapeHtml(item.name)}</option>`).join('')}
        </select>
      </label>
      <label>Código pessoal de 4 números
        <input class="pin-input" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required placeholder="••••">
      </label>
      <button class="btn orange" type="submit">Identificar e continuar</button>
      ${!supabaseConfigured ? '<p class="muted">Demonstração: Ana Clara usa 1111, Bruno 2222, Carla 3333 e assim por diante.</p>' : ''}
    </form>`;

  app.innerHTML = `
    ${hero('Entrada por QR Code', table.name, 'Escolha a mesa, identifique-se uma única vez e entre na fila. O sistema impede inscrição simultânea em várias mesas.')}
    <section class="two-columns">
      <div class="panel form-grid">
        <div>
          <h2>Qual mesa você escolheu?</h2>
          <div class="big-choice">
            ${state.tables.map((item) => `
              <button data-action="choose-table" data-number="${item.number}" class="${item.number === table.number ? 'selected' : ''}">
                Mesa ${item.number}<br><small>${item.queue.length} na fila</small>
              </button>`).join('')}
          </div>
        </div>
        ${identification}
      </div>
      <div>${tableCard(table)}</div>
    </section>`;

  document.querySelector('#player-search')?.addEventListener('input', (event) => {
    playerSearch = event.target.value;
    const select = document.querySelector('#player-select');
    select.innerHTML = '<option value="">Selecione…</option>' + filteredPlayers()
      .map((item) => `<option value="${item.id}">${escapeHtml(item.name)}</option>`).join('');
  });
  document.querySelector('#identify-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const playerId = document.querySelector('#player-select').value;
    const pin = new FormData(event.currentTarget).get('pin');
    await runAction(async () => {
      const result = await service.identify(playerId, pin);
      localStorage.setItem(DEVICE_TOKEN_KEY, result.token);
      localStorage.setItem(`${DEVICE_TOKEN_KEY}-player`, JSON.stringify(result.player));
      return { message: `Celular vinculado a ${result.player.name}. Agora toque para entrar na fila.` };
    });
  });
}

function queueUrl(table) {
  return `${location.origin}${location.pathname}#/fila?mesa=${table.number}`;
}

function playerOptions(selectedId = '') {
  return `<option value="">Selecione o atleta…</option>${state.players
    .filter((player) => player.active !== false)
    .map((player) => `<option value="${player.id}" ${String(player.id) === String(selectedId) ? 'selected' : ''}>${escapeHtml(player.name)}</option>`)
    .join('')}`;
}

function manualTableAdmin(table) {
  const leftName = playerName(table.leftPlayerId);
  const rightName = playerName(table.rightPlayerId);
  const hasPlayers = Boolean(table.leftPlayerId && table.rightPlayerId);
  return `
    <article class="panel form-grid">
      <div class="table-head">
        <h3>${escapeHtml(table.name)}</h3>
        <span class="status ${escapeHtml(table.status)}">${statusLabel(table.status)}</span>
      </div>
      <p class="muted">Atual: <strong>${escapeHtml(leftName)}</strong> × <strong>${escapeHtml(rightName)}</strong> — sets ${table.leftSets} a ${table.rightSets} · ${formatLabel(table)}</p>
      <div class="form-grid">
        <strong>Módulo desta mesa</strong>
        <p class="muted">Jogos nas mesas: rodízio normal, clique por set. Competição: árbitro marca ponto a ponto e os pontos de cada set ficam registrados para o campeonato.</p>
        <div class="actions">
          <label>Módulo
            <select id="module-${table.number}">
              <option value="normal" ${table.module !== 'competicao' ? 'selected' : ''}>Jogos nas mesas (normal)</option>
              <option value="competicao" ${table.module === 'competicao' ? 'selected' : ''}>Competição (pontos por set)</option>
            </select>
          </label>
          <button class="btn secondary" data-action="admin-module" data-table="${table.id}">Salvar módulo</button>
        </div>
      </div>
      <div class="form-grid">
        <strong>Regra de sets desta mesa</strong>
        <p class="muted">Cada mesa pode ter uma regra diferente. Melhor de 3: ganha quem fizer 2 sets primeiro. Melhor de 5: quem fizer 3. Melhor de 7: quem fizer 4. Melhor de 9: quem fizer 5.</p>
        <div class="actions">
          <label>Formato
            <select id="sets-to-win-${table.number}">
              ${[1, 3, 5, 7, 9, 11, 13].map((bestOf) => {
                const setsToWin = (bestOf + 1) / 2;
                return `<option value="${setsToWin}" ${Number(table.setsToWin || 2) === setsToWin ? 'selected' : ''}>Melhor de ${bestOf} sets — ganha quem fizer ${setsToWin} primeiro</option>`;
              }).join('')}
            </select>
          </label>
          <button class="btn secondary" data-action="admin-sets-to-win" data-table="${table.id}">Salvar formato</button>
        </div>
      </div>
      <label>Atleta da esquerda
        <select id="manual-left-${table.number}">${playerOptions(table.leftPlayerId)}</select>
      </label>
      <label>Atleta da direita
        <select id="manual-right-${table.number}">${playerOptions(table.rightPlayerId)}</select>
      </label>
      <button class="btn orange" data-action="admin-assign" data-table="${table.id}">Colocar atletas na mesa</button>
      <label>Colocar outra pessoa na fila
        <select id="manual-queue-${table.number}">${playerOptions()}</select>
      </label>
      <button class="btn secondary" data-action="admin-add-queue" data-table="${table.id}">Adicionar à fila da ${escapeHtml(table.name)}</button>
      <div>
        <strong>Fila (${table.queue.length})</strong>
        ${table.queue.length ? `<ol class="queue-list">${table.queue.map((id, index) => `
          <li><b>${index + 1}º</b> ${escapeHtml(playerName(id))}
            <button class="btn ghost" data-action="admin-remove-queue" data-player="${id}">Retirar</button>
          </li>`).join('')}</ol>` : '<p class="empty">Ninguém aguardando.</p>'}
      </div>
      <div class="form-grid">
        <strong>Placar ao definir o vencedor</strong>
        <p class="muted">Digite os sets de cada atleta. Serve para rodízio e partidas oficiais, inclusive melhor de 7 sets (4 a 0, 4 a 1, 4 a 2 ou 4 a 3).</p>
        <div class="actions">
          <label>${escapeHtml(leftName)} (esquerda)
            <input id="manual-left-sets-${table.number}" type="number" min="0" max="7" step="1" value="${table.leftSets}">
          </label>
          <label>${escapeHtml(rightName)} (direita)
            <input id="manual-right-sets-${table.number}" type="number" min="0" max="7" step="1" value="${table.rightSets}">
          </label>
        </div>
      </div>
      <div class="actions">
        <button class="btn" data-action="admin-winner" data-table="${table.id}" data-side="left" ${hasPlayers ? '' : 'disabled'}>
          ${escapeHtml(leftName)} ganhou
        </button>
        <button class="btn" data-action="admin-winner" data-table="${table.id}" data-side="right" ${hasPlayers ? '' : 'disabled'}>
          ${escapeHtml(rightName)} ganhou
        </button>
      </div>
      <p class="muted">Quem não for escolhido como vencedor será registrado como perdedor e sairá conforme a regra do rodízio.</p>
    </article>`;
}

function dashboardHtml(history) {
  const stats = computeStats(history, state.players, dashboardFilter);
  const filterButton = (value, label) => `<button class="btn ${dashboardFilter === value ? 'orange' : 'ghost'}" data-action="dashboard-filter" data-filter="${value}">${label}</button>`;
  return `
    <section class="panel" style="margin-bottom:1rem">
      <h2>Dashboard de confrontos</h2>
      <p class="muted">Vitórias, derrotas, sets vencidos e pontos feitos nos sets de competição. Base para o futuro modo campeonato: grupos, classificação e mata-mata vão buscar estas informações.</p>
      <div class="actions" style="margin-bottom:.8rem">
        ${filterButton('todos', 'Todos')}
        ${filterButton('normal', 'Jogos nas mesas')}
        ${filterButton('competicao', 'Competição')}
      </div>
      <div class="stat-cards">
        <article><strong>${stats.totalMatches}</strong><span>partidas registradas</span></article>
        <article><strong>${stats.ranking.length}</strong><span>atletas com jogos</span></article>
        <article><strong>${stats.pairs.length}</strong><span>confrontos diferentes</span></article>
      </div>
      ${stats.ranking.length ? `
      <div class="table-scroll"><table class="stats-table">
        <thead><tr><th>Atleta</th><th>Jogos</th><th>Vitórias</th><th>Derrotas</th><th>Sets vencidos</th><th>Sets perdidos</th><th>Pontos feitos</th><th>Pontos sofridos</th></tr></thead>
        <tbody>${stats.ranking.map((row) => `<tr>
          <td><strong>${escapeHtml(row.name)}</strong></td><td>${row.matches}</td>
          <td>${row.wins}</td><td>${row.losses}</td>
          <td>${row.setsWon}</td><td>${row.setsLost}</td>
          <td>${row.pointsWon}</td><td>${row.pointsLost}</td></tr>`).join('')}
        </tbody>
      </table></div>` : '<p class="empty">Nenhuma partida encerrada neste filtro ainda.</p>'}
      ${stats.pairs.length ? `
      <h3>Confrontos diretos</h3>
      <ul class="history">${stats.pairs.slice(0, 20).map((pair) => `
        <li><strong>${escapeHtml(playerName(pair.aId))}</strong> × <strong>${escapeHtml(playerName(pair.bId))}</strong> —
        ${pair.matches} jogo(s) · vitórias ${pair.aWins} a ${pair.bWins} · sets ${pair.aSets} a ${pair.bSets}</li>`).join('')}
      </ul>` : ''}
      ${stats.items.length ? `
      <h3>Últimos confrontos</h3>
      <ul class="history">${stats.items.slice(0, 15).map((item) => `
        <li><strong>Mesa ${item.tableNumber}</strong> (${item.module === 'competicao' ? 'competição' : 'jogos nas mesas'}):
        ${escapeHtml(playerName(item.winnerId))} venceu ${escapeHtml(playerName(item.loserId))} por ${escapeHtml(item.score)} sets${(item.setScores || []).length ? ` — pontos dos sets: ${item.setScores.map((set) => `${set.left}×${set.right}`).join(', ')}` : ''}</li>`).join('')}
      </ul>` : ''}
    </section>`;
}

function parseSetScores(text) {
  if (!text?.trim()) return [];
  return text.split(',').map((part) => {
    const found = /(\d+)\s*[x×a]\s*(\d+)/.exec(part.trim());
    if (!found) throw new Error('Pontos dos sets no formato 11x9, 9x11, 12x10.');
    return { left: Number(found[1]), right: Number(found[2]) };
  });
}

function matchResultInputs(prefix, match) {
  const done = Boolean(match.winnerId);
  return `<span class="actions" style="display:inline-flex;gap:.35rem;align-items:center">
    <input id="${prefix}-left" type="number" min="0" max="9" value="${match.leftSets ?? ''}" style="width:3.6rem" aria-label="Sets da esquerda">
    <span>×</span>
    <input id="${prefix}-right" type="number" min="0" max="9" value="${match.rightSets ?? ''}" style="width:3.6rem" aria-label="Sets da direita">
    <input id="${prefix}-points" type="text" placeholder="11x9, 12x10" value="${(match.setScores || []).map((set) => `${set.left}x${set.right}`).join(', ')}" style="width:9rem" aria-label="Pontos dos sets">
    <button class="btn ${done ? 'ghost' : 'secondary'}" data-action="${prefix.startsWith('group') ? 'championship-group-result' : 'championship-bracket-result'}" data-match="${match.id || match.match}" data-round="${match.roundIndex ?? ''}">${done ? 'Corrigir' : 'Salvar resultado'}</button>
  </span>`;
}

function refereePanelHtml(championship) {
  if (!refereeMatch || refereeMatch.championshipId !== championship.id) return '';
  const match = refereeMatch.kind === 'group'
    ? championship.groupMatches.find((item) => item.id === refereeMatch.matchId)
    : championship.bracket?.rounds[refereeMatch.roundIndex]?.matches
      .find((item) => item.match === Number(refereeMatch.matchId));
  if (!match) return '';
  const leftName = refereeMatch.kind === 'group' ? match.leftName : match.left.label;
  const rightName = refereeMatch.kind === 'group' ? match.rightName : match.right.label;
  return `
    <section class="panel" style="margin:.8rem 0;border:2px solid var(--orange)">
      <h3>Arbitragem — ${escapeHtml(leftName)} × ${escapeHtml(rightName)}</h3>
      <p class="muted">Juiz marca ponto a ponto. Set até 11 com vantagem de 2; os pontos de cada set ficam registrados para o chaveamento e o desempate. Melhor de ${championship.setsToWin * 2 - 1} sets.</p>
      <p style="font-size:1.4rem;font-weight:800;text-align:center">
        Sets ${match.leftSets || 0} × ${match.rightSets || 0}
        · Pontos do set ${match.currentLeftPoints || 0} × ${match.currentRightPoints || 0}
      </p>
      ${(match.setScores || []).length ? `<p class="muted" style="text-align:center">Sets anteriores: ${match.setScores.map((set) => `${set.left}×${set.right}`).join(' · ')}</p>` : ''}
      ${match.winnerId
        ? '<p class="notice success">Jogo encerrado e resultado registrado.</p>'
        : `<div class="set-buttons">
            <button class="set-button left" data-action="championship-point" data-side="left"><small>Ponto para</small><strong>${escapeHtml(leftName)}</strong><span>${match.currentLeftPoints || 0}</span></button>
            <button class="set-button right" data-action="championship-point" data-side="right"><small>Ponto para</small><strong>${escapeHtml(rightName)}</strong><span>${match.currentRightPoints || 0}</span></button>
          </div>
          <div class="actions" style="margin-top:.6rem">
            <button class="btn ghost" data-action="championship-undo-point" data-side="left">Desfazer ponto ${escapeHtml(leftName)}</button>
            <button class="btn ghost" data-action="championship-undo-point" data-side="right">Desfazer ponto ${escapeHtml(rightName)}</button>
          </div>`}
      <div class="actions" style="margin-top:.6rem">
        <button class="btn ghost" data-action="championship-referee-close">Fechar arbitragem</button>
      </div>
    </section>`;
}

function savedChampionshipsHtml() {
  const championships = state.championships || [];
  if (!championships.length) return '<p class="muted">Nenhum campeonato salvo ainda.</p>';
  const selected = championships.find((item) => item.id === selectedChampionshipId) || championships[0];
  const standings = championshipStandings(selected);
  return `
    <h3>Campeonatos salvos</h3>
    <div class="actions">${championships.map((item) => `
      <button class="btn ${item.id === selected.id ? 'orange' : 'ghost'}" data-action="championship-select" data-id="${item.id}">${escapeHtml(item.name)}</button>`).join('')}
    </div>
    <div class="actions" style="margin:.6rem 0">
      <button class="btn ghost" data-action="championship-danger" data-danger="clear">Limpar jogos</button>
      <button class="btn ghost" data-action="championship-danger" data-danger="restart">Reiniciar campeonato</button>
      <button class="btn ghost" data-action="championship-danger" data-danger="delete" style="color:#ffb3ba;border-color:#ffb3ba">Excluir campeonato</button>
    </div>
    ${pendingDanger && pendingDanger.id === selected.id ? `
    <div class="notice" style="border-color:#ffb020">
      <p><strong>${pendingDanger.step === 1 ? 'Tem certeza?' : 'Confirme de novo para ter certeza:'}</strong>
      ${pendingDanger.action === 'delete' ? `Excluir o campeonato “${escapeHtml(selected.name)}” para sempre, com todos os jogos e resultados.`
        : pendingDanger.action === 'clear' ? `Limpar todos os jogos e resultados de “${escapeHtml(selected.name)}”, mantendo grupos, chave e atletas.`
        : `Reiniciar “${escapeHtml(selected.name)}” do zero, com os mesmos atletas e formato, apagando os resultados.`}</p>
      <div class="actions">
        <button class="btn orange" data-action="championship-danger-confirm">${pendingDanger.step === 1 ? 'Sim, tenho certeza' : 'Confirmar definitivamente'}</button>
        <button class="btn ghost" data-action="championship-danger-cancel">Cancelar</button>
      </div>
    </div>` : ''}
    <p class="notice">${escapeHtml(selected.name)} — ${selected.plan.athleteCount} atletas · melhor de ${selected.setsToWin * 2 - 1} sets · ${selected.status === 'encerrado' ? `campeão: ${escapeHtml(selected.championName || '')}` : selected.status === 'eliminatoria' ? 'fase eliminatória' : 'fase de grupos'}</p>
    ${standings.map((item) => `
      <h4>Classificação — ${escapeHtml(item.group)}</h4>
      <div class="table-scroll"><table class="stats-table">
        <thead><tr><th>#</th><th>Atleta</th><th>Pontos</th><th>V</th><th>D</th><th>Sets</th><th>Pontos nos sets</th></tr></thead>
        <tbody>${item.rows.map((row) => `<tr><td>${row.position}</td><td><strong>${escapeHtml(row.name)}</strong></td><td>${row.points}</td><td>${row.wins}</td><td>${row.losses}</td><td>${row.setsWon}×${row.setsLost}</td><td>${row.pointsWon}×${row.pointsLost}</td></tr>`).join('')}</tbody>
      </table></div>`).join('')}
    ${selected.groupMatches.length ? `<h4>Jogos dos grupos</h4>
    <ul class="history">${selected.groupMatches.map((match) => `
      <li><strong>${escapeHtml(match.group)}:</strong> ${escapeHtml(match.leftName)} × ${escapeHtml(match.rightName)}
      ${matchResultInputs(`group-${match.id}`, match)}
      </li>`).join('')}</ul>` : ''}
    ${selected.bracket ? selected.bracket.rounds.map((round, roundIndex) => `
      <h4>${escapeHtml(round.phase)}</h4>
      <ul class="history">${round.matches.map((match) => `
        <li>Jogo ${match.match}: ${escapeHtml(match.left.label)} × ${escapeHtml(match.right.label)}
        ${match.left.playerId && match.right.playerId
          ? `${matchResultInputs(`bracket-${roundIndex}-${match.match}`, { ...match, roundIndex })}
            `
          : match.winnerLabel ? `— ${escapeHtml(match.winnerLabel)} avançou` : '— aguardando classificados'}</li>`).join('')}</ul>`).join('') : ''}
  `;
}

function championshipPlayerList(count) {
  const players = state.players.slice(0, count);
  while (players.length < count) {
    players.push({ id: `atleta-${players.length + 1}`, name: `Atleta ${players.length + 1}` });
  }
  return players;
}

function championshipHtml() {
  const preview = championshipPreview;
  return `
    <section class="panel" style="margin-bottom:1rem">
      <h2>Campeonato — grupos e chaves</h2>
      <p class="muted">Regras do Manual CBTM (item 1.9.1): menos de 3 atletas cancela a categoria; até 5, grupo único; grupos de 3/4 com alocação COBRA e os 2 primeiros avançando; 49–64 com 16 cabeças de chave; 65–128 com 32 cabeças; 129 ou mais, eliminatória simples. Desempate: confronto direto entre 2; entre 3 ou mais, razão de partidas, sets e pontos.</p>
      <div class="actions">
        <label>Número de atletas
          <input id="championship-count" type="number" min="0" max="512" value="${preview?.plan.athleteCount ?? state.players.length}" style="width:7rem">
        </label>
        <button class="btn orange" data-action="championship-generate">Gerar grupos e chaves</button>
      </div>
      <div class="actions" style="margin-top:.6rem">
        <strong>Cabeças de chave:</strong>
        <label><input type="radio" name="seed-mode" value="aleatorio" ${seedPicker?.mode !== 'escolher' ? 'checked' : ''}> Aleatório (sorteio)</label>
        <label><input type="radio" name="seed-mode" value="escolher" ${seedPicker?.mode === 'escolher' ? 'checked' : ''}> Quero escolher os cabeças de chave</label>
      </div>
      ${seedPicker?.mode === 'escolher' ? `
      <div class="notice" style="margin-top:.6rem">
        <p>Com <strong>${seedPicker.count} atletas</strong> serão <strong>${seedPicker.seedCount} grupo(s)</strong> — você pode escolher <strong>${seedPicker.seedCount} cabeça(s) de chave</strong>, um para cada grupo, para equilibrar os jogos. Os demais atletas serão sorteados nos grupos.</p>
        <div class="form-grid">
          ${Array.from({ length: seedPicker.seedCount }, (_, index) => `
          <label>Cabeça de chave do Grupo ${String.fromCharCode(65 + index)}
            <select id="seed-${index}">
              <option value="">Escolha o atleta</option>
              ${seedPicker.players.map((player) => `<option value="${player.id}" ${seedPicker.selected[index] === player.id ? 'selected' : ''}>${escapeHtml(player.name)}</option>`).join('')}
            </select>
          </label>`).join('')}
        </div>
        <p class="muted">Depois de escolher todos, clique em <strong>Gerar grupos e chaves</strong> de novo.</p>
      </div>` : ''}
      <div class="actions" style="margin-top:.6rem">
        <label>Nome do campeonato
          <input id="championship-name" type="text" placeholder="Ex.: Campeonato interno Sub-13" style="min-width:16rem">
        </label>
        <label>Formato
          <select id="championship-sets">
            <option value="2">Melhor de 3 sets</option>
            <option value="3" selected>Melhor de 5 sets</option>
            <option value="4">Melhor de 7 sets</option>
          </select>
        </label>
        <button class="btn orange" data-action="championship-save">Salvar campeonato</button>
      </div>
      ${savedChampionshipsHtml()}
      <p class="muted">Como ainda não temos ranking, você escolhe: sorteio aleatório ou indicar os cabeças de chave (um por grupo) para equilibrar. Se o número for maior que os cadastrados, os lugares restantes aparecem como “Atleta N”.</p>
      ${preview ? `
        <p class="notice">${escapeHtml(preview.plan.message)}</p>
        <div class="stat-cards">
          <article><strong>${preview.plan.athleteCount}</strong><span>atletas</span></article>
          <article><strong>${preview.plan.groupCount}</strong><span>grupos</span></article>
          <article><strong>${preview.plan.bracketSize || '—'}</strong><span>chave eliminatória${preview.plan.byes ? ` (${preview.plan.byes} bye${preview.plan.byes > 1 ? 's' : ''})` : ''}</span></article>
        </div>
        ${preview.groups.length ? `<h3>Grupos</h3>
        <div class="tables-grid">${preview.groups.map((group) => `
          <article class="table-card"><div class="table-head"><h2>${escapeHtml(group.name)}</h2></div>
            <ol class="player-list" style="columns:1">${group.players.map((player) => `<li>${escapeHtml(player.name)}</li>`).join('')}</ol>
          </article>`).join('')}
        </div>` : ''}
        ${preview.matches.length ? `<h3>Jogos dos grupos (${preview.matches.length})</h3>
        <ul class="history">${preview.matches.map((match) => `<li><strong>${escapeHtml(match.group)}:</strong> ${escapeHtml(match.leftName)} × ${escapeHtml(match.rightName)}</li>`).join('')}</ul>` : ''}
        ${preview.bracket ? `<h3>Eliminatória</h3>
        ${preview.bracket.rounds.map((round) => `
          <h4>${escapeHtml(round.phase)}</h4>
          <ul class="history">${round.matches.map((match) => `<li>Jogo ${match.match}: ${escapeHtml(match.left.label)} × ${escapeHtml(match.right.label)}${match.winnerLabel ? ` — ${escapeHtml(match.winnerLabel)} avança de bye` : ''}</li>`).join('')}</ul>`).join('')}` : ''}
      ` : ''}
    </section>`;
}

function renderTvChampionship() {
  const championships = state.championships || [];
  const selected = championships.find((item) => item.id === selectedChampionshipId)
    || championships[0];
  if (!selected) {
    app.innerHTML = `
      ${hero('TV Campeonato', 'Nenhum campeonato montado', 'Quando o administrador montar e salvar um campeonato, os grupos, a classificação e a chave aparecem aqui para todos acompanharem.')}
      <section class="panel"><p class="empty">Nenhum campeonato salvo ainda.</p></section>`;
    return;
  }
  const standings = championshipStandings(selected);
  const matchCard = (left, right, match, tag = '') => {
    const live = !match.winnerId && (match.currentLeftPoints || match.currentRightPoints
      || match.leftSets || match.rightSets);
    const leftWon = match.winnerId && (match.leftSets || 0) > (match.rightSets || 0);
    const rightWon = match.winnerId && (match.rightSets || 0) > (match.leftSets || 0);
    return `
    <article class="score-card ${live ? 'live' : ''}">
      <div class="score-head">
        <span>${escapeHtml(tag)}</span>
        ${live ? '<span class="live-badge">AO VIVO</span>'
          : match.winnerId ? '<span class="done-badge">ENCERRADO</span>'
          : '<span class="wait-badge">AGUARDANDO</span>'}
      </div>
      <div class="score-row ${leftWon ? 'winner' : ''}">
        <strong class="score-name">${escapeHtml(left)}</strong>
        <span class="score-sets" title="Sets vencidos">${match.leftSets || 0}</span>
        <span class="score-points" title="Pontos do set atual">${live ? (match.currentLeftPoints || 0) : '–'}</span>
      </div>
      <div class="score-row ${rightWon ? 'winner' : ''}">
        <strong class="score-name">${escapeHtml(right)}</strong>
        <span class="score-sets" title="Sets vencidos">${match.rightSets || 0}</span>
        <span class="score-points" title="Pontos do set atual">${live ? (match.currentRightPoints || 0) : '–'}</span>
      </div>
      <div class="score-legend"><span>Sets</span><span>Pontos</span></div>
      ${(match.setScores || []).length ? `<div class="set-chips">${match.setScores.map((set, index) => `
        <span class="set-chip"><small>Set ${index + 1}</small><strong>${set.left} × ${set.right}</strong></span>`).join('')}
        ${live ? `<span class="set-chip current"><small>Set ${(match.setScores || []).length + 1}</small><strong>${match.currentLeftPoints || 0} × ${match.currentRightPoints || 0}</strong></span>` : ''}
      </div>` : live ? `<div class="set-chips"><span class="set-chip current"><small>Set 1</small><strong>${match.currentLeftPoints || 0} × ${match.currentRightPoints || 0}</strong></span></div>` : ''}
    </article>`;
  };
  app.innerHTML = `
    ${hero('TV Campeonato', selected.name, selected.status === 'encerrado'
      ? `Campeão: ${selected.championName || ''}`
      : selected.status === 'eliminatoria' ? 'Fase eliminatória' : 'Fase de grupos')}
    ${state.viewerIsAdmin ? `<div class="actions" style="margin-bottom:1rem">
      <a class="btn orange" href="#/arbitragem" style="text-decoration:none">Arbitrar pontos</a>
    </div>` : ''}
    ${championships.length > 1 ? `<div class="actions" style="margin-bottom:1rem">${championships.map((item) => `
      <button class="btn ${item.id === selected.id ? 'orange' : 'ghost'}" data-action="championship-select" data-id="${item.id}">${escapeHtml(item.name)}</button>`).join('')}</div>` : ''}
    ${standings.length ? `<section class="tables-grid">${standings.map((item) => `
      <article class="table-card"><div class="table-head"><h2>${escapeHtml(item.group)}</h2></div>
        <ol class="player-list" style="columns:1">${item.rows.map((row) => `
          <li><strong>${escapeHtml(row.name)}</strong> — ${row.points} pts · ${row.wins}V ${row.losses}D · sets ${row.setsWon}×${row.setsLost}</li>`).join('')}
        </ol>
      </article>`).join('')}</section>` : ''}
    ${selected.groupMatches.length ? `<section class="panel" style="margin-top:1rem"><h2>Jogos dos grupos</h2>
      <div class="score-grid">${selected.groupMatches.map((match) => matchCard(match.leftName, match.rightName, match, match.group)).join('')}</div></section>` : ''}
    ${selected.bracket ? selected.bracket.rounds.map((round) => `
      <section class="panel" style="margin-top:1rem"><h2>${escapeHtml(round.phase)}</h2>
      <div class="score-grid">${round.matches.map((match) => matchCard(match.left.label, match.right.label, match, `Jogo ${match.match}`)).join('')}</div></section>`).join('') : ''}`;
}

function renderArbitration() {
  const championships = state.championships || [];
  const selected = championships.find((item) => item.id === selectedChampionshipId)
    || championships[0];
  if (!selected) {
    app.innerHTML = `
      ${hero('Arbitragem', 'Nenhum campeonato montado', 'Monte e salve um campeonato na aba Campeonato. Depois os jogos aparecem aqui para os juízes marcarem os pontos.')}
      <section class="panel"><p class="empty">Nenhum campeonato salvo ainda.</p></section>`;
    return;
  }
  const pendingGroup = selected.groupMatches.filter((match) => !match.winnerId);
  const doneGroup = selected.groupMatches.filter((match) => match.winnerId);
  app.innerHTML = `
    ${hero('Arbitragem', selected.name, 'Juízes marcam os pontos dentro dos sets. Cada ponto é salvo na hora, aparece na TV Campeonato e fica registrado para o chaveamento e o critério de desempate.')}
    ${championships.length > 1 ? `<div class="actions" style="margin-bottom:1rem">${championships.map((item) => `
      <button class="btn ${item.id === selected.id ? 'orange' : 'ghost'}" data-action="championship-select" data-id="${item.id}">${escapeHtml(item.name)}</button>`).join('')}</div>` : ''}
    ${refereePanelHtml(selected)}
    <section class="panel" style="margin-bottom:1rem">
      <h2>Jogos dos grupos</h2>
      ${pendingGroup.length ? `<ul class="history">${pendingGroup.map((match) => `
        <li><strong>${escapeHtml(match.group)}:</strong> ${escapeHtml(match.leftName)} × ${escapeHtml(match.rightName)}
        ${match.leftSets || match.rightSets || match.currentLeftPoints || match.currentRightPoints
          ? `— sets ${match.leftSets || 0} × ${match.rightSets || 0}, pontos ${match.currentLeftPoints || 0} × ${match.currentRightPoints || 0}` : ''}
        <button class="btn orange" data-action="championship-referee" data-kind="group" data-match="${match.id}">Arbitrar (pontos)</button></li>`).join('')}</ul>`
        : '<p class="empty">Todos os jogos dos grupos encerrados.</p>'}
      ${doneGroup.length ? `<h3>Encerrados</h3><ul class="history">${doneGroup.map((match) => `
        <li><strong>${escapeHtml(match.group)}:</strong> ${escapeHtml(match.leftName)} × ${escapeHtml(match.rightName)} — ${match.leftSets} × ${match.rightSets} sets${(match.setScores || []).length ? ` (${match.setScores.map((set) => `${set.left}×${set.right}`).join(', ')})` : ''}</li>`).join('')}</ul>` : ''}
    </section>
    ${selected.bracket ? selected.bracket.rounds.map((round, roundIndex) => `
    <section class="panel" style="margin-bottom:1rem">
      <h2>${escapeHtml(round.phase)}</h2>
      <ul class="history">${round.matches.map((match) => `
        <li>Jogo ${match.match}: ${escapeHtml(match.left.label)} × ${escapeHtml(match.right.label)}
        ${match.winnerId
          ? `— ${match.leftSets} × ${match.rightSets} sets${(match.setScores || []).length ? ` (${match.setScores.map((set) => `${set.left}×${set.right}`).join(', ')})` : ''}`
          : match.left.playerId && match.right.playerId
            ? `<button class="btn orange" data-action="championship-referee" data-kind="bracket" data-match="${match.match}" data-round="${roundIndex}">Arbitrar (pontos)</button>`
            : '— aguardando classificados'}</li>`).join('')}</ul>
    </section>`).join('') : ''}`;
}

function renderTablet() {
  const championships = state.championships || [];
  const selected = championships.find((item) => item.id === selectedChampionshipId)
    || championships[0];
  if (!selected) {
    app.innerHTML = `
      ${hero('Tablet do árbitro', 'Nenhum campeonato montado', 'Monte e salve um campeonato na aba Campeonato. Depois escolha o jogo aqui e marque os pontos no tablet.')}
      <section class="panel"><p class="empty">Nenhum campeonato salvo ainda.</p></section>`;
    return;
  }
  const pending = [
    ...selected.groupMatches.filter((match) => !match.winnerId)
      .map((match) => ({ kind: 'group', matchId: match.id, roundIndex: 0,
        label: `${match.group}: ${match.leftName} × ${match.rightName}` })),
    ...(selected.bracket?.rounds || []).flatMap((round, roundIndex) =>
      round.matches.filter((match) => !match.winnerId && match.left.playerId && match.right.playerId)
        .map((match) => ({ kind: 'bracket', matchId: String(match.match), roundIndex,
          label: `${round.phase} — Jogo ${match.match}: ${match.left.label} × ${match.right.label}` }))),
  ];
  const current = refereeMatch?.championshipId === selected.id
    ? (refereeMatch.kind === 'group'
      ? selected.groupMatches.find((match) => match.id === refereeMatch.matchId)
      : selected.bracket?.rounds[refereeMatch.roundIndex]?.matches
        .find((match) => match.match === Number(refereeMatch.matchId)))
    : null;
  const picker = `
    <section class="panel" style="margin-bottom:1rem">
      <h2>Escolha o jogo</h2>
      ${championships.length > 1 ? `<div class="actions" style="margin-bottom:.6rem">${championships.map((item) => `
        <button class="btn ${item.id === selected.id ? 'orange' : 'ghost'}" data-action="championship-select" data-id="${item.id}">${escapeHtml(item.name)}</button>`).join('')}</div>` : ''}
      ${pending.length ? `<div class="actions">${pending.map((item) => `
        <button class="btn ${current && refereeMatch.kind === item.kind && String(refereeMatch.matchId) === String(item.matchId) ? 'orange' : 'secondary'}"
          data-action="championship-referee" data-kind="${item.kind}" data-match="${item.matchId}" data-round="${item.roundIndex}">${escapeHtml(item.label)}</button>`).join('')}
      </div>` : '<p class="empty">Nenhum jogo pendente neste campeonato.</p>'}
    </section>`;
  if (!current) {
    app.innerHTML = `
      ${hero('Tablet do árbitro', selected.name, 'Escolha o jogo abaixo. O placar abre grande, para atletas e público verem de longe, como o marcador que o árbitro levanta.')}
      ${picker}`;
    return;
  }
  const sides = [
    { side: 'left', name: refereeMatch.kind === 'group' ? current.leftName : current.left.label,
      sets: current.leftSets || 0, points: current.currentLeftPoints || 0 },
    { side: 'right', name: refereeMatch.kind === 'group' ? current.rightName : current.right.label,
      sets: current.rightSets || 0, points: current.currentRightPoints || 0 },
  ];
  const ordered = tabletSwapped ? [sides[1], sides[0]] : sides;
  const totalPoints = (current.currentLeftPoints || 0) + (current.currentRightPoints || 0);
  const serverSide = Math.floor(totalPoints / 2) % 2 === 0 ? 'left' : 'right';
  app.innerHTML = `
    ${hero('Tablet do árbitro', selected.name, 'Toque no lado do atleta que fez o ponto. O placar atualiza na TV Campeonato na hora.')}
    ${picker}
    <section class="tablet-board" id="tablet-board">
      <div class="tablet-head">
        <span>${refereeMatch.kind === 'group' ? escapeHtml(current.group) : 'Eliminatória'} · Melhor de ${selected.setsToWin * 2 - 1} sets</span>
        <span class="live-badge">${current.winnerId ? 'ENCERRADO' : 'AO VIVO'}</span>
      </div>
      <div class="tablet-sides">
        ${ordered.map((item) => `
        <button class="tablet-side ${item.side}" data-action="championship-point" data-side="${item.side}" ${current.winnerId ? 'disabled' : ''}>
          <span class="tablet-name">${escapeHtml(item.name)} ${!current.winnerId && serverSide === item.side ? '<span class="serve-ball" title="Saque"></span>' : ''}</span>
          <span class="tablet-points">${item.points}</span>
          <span class="tablet-sets">Sets <strong>${item.sets}</strong></span>
          <span class="tablet-tap">Toque para ponto</span>
        </button>`).join('')}
      </div>
      ${(current.setScores || []).length ? `<div class="set-chips" style="justify-content:center">${current.setScores.map((set, index) => `
        <span class="set-chip"><small>Set ${index + 1}</small><strong>${set.left} × ${set.right}</strong></span>`).join('')}
      </div>` : ''}
      <div class="actions" style="justify-content:center;margin-top:1rem">
        <button class="btn ghost" data-action="championship-undo-point" data-side="left">Desfazer ponto ${escapeHtml(sides[0].name)}</button>
        <button class="btn ghost" data-action="championship-undo-point" data-side="right">Desfazer ponto ${escapeHtml(sides[1].name)}</button>
        <button class="btn secondary" data-action="tablet-swap">Trocar lados</button>
        <button class="btn orange" data-action="tablet-fullscreen">Tela cheia</button>
      </div>
    </section>`;
}

function renderChampionship() {
  app.innerHTML = `
    ${hero('Campeonatos', 'Grupos, chaves e resultados', 'Crie e salve campeonatos pelas regras da CBTM, lance os resultados e acompanhe classificação e chave até o campeão. Os jogos normais do rodízio ficam nas abas TV, Controle, Fila e Administração.')}
    ${championshipHtml()}`;
}

function renderAdmin() {
  const history = state.history || [];
  app.innerHTML = `
    ${hero('Jogos normais', 'Administração das mesas', 'Escolha os atletas de cada mesa, defina quem ganhou e quem perdeu, cadastre jogadores e ajuste as regras do rodízio. Campeonatos ficam na aba Campeonato.')}
    ${dashboardHtml(history)}
    <section class="panel" style="margin-bottom:1rem">
      <h2>Montar mesas e definir resultado</h2>
      <p class="muted">O administrador pode escolher os nomes, colocar os atletas nas mesas e encerrar a partida definindo o vencedor. O outro atleta é registrado como perdedor.</p>
      <div class="tables-grid">${state.tables.map(manualTableAdmin).join('')}</div>
    </section>
    <section class="two-columns">
      <div class="form-grid">
        <div class="panel form-grid">
          <h2>Acesso administrativo</h2>
          ${supabaseConfigured
            ? (supabaseSession
              ? `<p class="notice success">Conectado como ${escapeHtml(supabaseSession.user.email)}.</p>
                 <button class="btn secondary" data-action="logout">Sair</button>`
              : `<form id="login-form" class="form-grid">
                   <label>E-mail <input name="email" type="email" autocomplete="username" required></label>
                   <label>Senha <input name="password" type="password" autocomplete="current-password" required></label>
                   <button class="btn" type="submit">Entrar</button>
                 </form>`)
            : '<p class="notice">Modo demonstração local: administração liberada somente neste navegador.</p>'}
        </div>

        <form id="add-player-form" class="panel form-grid">
          <h2>Cadastrar jogador</h2>
          <label>Nome <input name="name" required maxlength="80" placeholder="Nome ou apelido"></label>
          <label>Código pessoal de 4 números
            <input name="pin" class="pin-input" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required placeholder="••••">
          </label>
          <button class="btn orange" type="submit">Cadastrar</button>
        </form>

        <form id="settings-form" class="panel form-grid">
          <h2>Regra do 1 a 1</h2>
          <label>Quantidade mínima na fila para os dois saírem após o set decisivo
            <input name="threshold" type="number" min="0" max="30" value="${Number(state.settings.queueThreshold ?? 2)}" required>
          </label>
          <p class="muted">Padrão do MVP: 2 pessoas aguardando.</p>
          <button class="btn" type="submit">Salvar configuração</button>
        </form>

        <div class="panel">
          <h2>Jogadores cadastrados (${state.players.length})</h2>
          <ul class="player-list">${state.players.map((player) => `<li>${escapeHtml(player.name)}</li>`).join('')}</ul>
          ${!supabaseConfigured ? '<button class="btn danger" data-action="reset-demo">Reiniciar demonstração</button>' : ''}
        </div>
      </div>

      <div class="form-grid">
        <div class="panel">
          <h2>QR Codes das mesas</h2>
          <p class="muted">Imprima e fixe um QR Code em cada mesa. O link já abre a fila da mesa correta.</p>
          <div class="qr-grid">
            ${state.tables.map((table) => `
              <article class="panel qr-card">
                <h3>${escapeHtml(table.name)}</h3>
                <div class="qr-placeholder" data-qr="${escapeHtml(queueUrl(table))}">Gerando QR Code…</div>
                <code>${escapeHtml(queueUrl(table))}</code>
                <div class="actions" style="justify-content:center">
                  <button class="btn secondary" data-action="copy-link" data-link="${escapeHtml(queueUrl(table))}">Copiar link</button>
                  <button class="btn ghost" data-action="reset-table" data-table="${table.id}">Reiniciar mesa</button>
                </div>
              </article>`).join('')}
          </div>
        </div>
        <div class="panel">
          <h2>Histórico recente</h2>
          ${history.length ? `<ul class="history">${history.slice(0, 12).map((item) => `
            <li><strong>Mesa ${item.tableNumber}:</strong> ${escapeHtml(playerName(item.winnerId))} venceu ${escapeHtml(playerName(item.loserId))} por ${escapeHtml(item.score)}${item.bothLeave ? ' — os dois saíram' : ''}</li>`).join('')}</ul>`
            : '<p class="empty">Nenhuma partida encerrada ainda.</p>'}
        </div>
      </div>
    </section>`;

  document.querySelector('#login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await runAction(async () => {
      const { error } = await supabase.auth.signInWithPassword({
        email: data.get('email'),
        password: data.get('password'),
      });
      if (error) throw error;
      return { message: 'Login administrativo realizado.' };
    });
  });
  document.querySelector('#add-player-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await runAction(() => service.addPlayer(data.get('name'), data.get('pin')));
  });
  document.querySelector('#settings-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await runAction(() => service.updateThreshold(data.get('threshold')));
  });
  drawQrCodes();
}

async function drawQrCodes() {
  const placeholders = [...document.querySelectorAll('[data-qr]')];
  if (!placeholders.length) return;
  try {
    if (!window.QRCode) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js';
        script.onload = resolve;
        script.onerror = reject;
        document.head.append(script);
      });
    }
    placeholders.forEach((element) => {
      const text = element.dataset.qr;
      element.textContent = '';
      new window.QRCode(element, { text, width: 240, height: 240, correctLevel: window.QRCode.CorrectLevel.M });
    });
  } catch {
    placeholders.forEach((element) => { element.textContent = element.dataset.qr; });
  }
}

async function runAction(action) {
  try {
    const result = await action();
    render();
    showToast(result?.message || 'Pronto.');
    return result;
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Não foi possível concluir.', true);
    render();
    return null;
  }
}

// A tela atualiza sozinha (tempo real). Sem isto, o que o admin está
// digitando/escolhendo — por exemplo os cabeças de chave — apaga no meio.
function snapshotForm() {
  const values = new Map();
  document.querySelectorAll('input[id], select[id], textarea[id]').forEach((field) => {
    if (field.type === 'password') return;
    values.set(field.id, field.type === 'checkbox' || field.type === 'radio'
      ? field.checked : field.value);
  });
  document.querySelectorAll('input[type="radio"][name]:checked').forEach((field) => {
    values.set(`radio:${field.name}`, field.value);
  });
  return values;
}

function restoreForm(values) {
  values.forEach((value, key) => {
    if (key.startsWith('radio:')) {
      const field = document.querySelector(
        `input[type="radio"][name="${key.slice(6)}"][value="${value}"]`);
      if (field) field.checked = true;
      return;
    }
    const field = document.getElementById(key);
    if (!field || field.type === 'password') return;
    if (field.type === 'checkbox' || field.type === 'radio') field.checked = value;
    else if (field.value !== value) field.value = value;
  });
}

function render() {
  if (!state) return;
  const formValues = snapshotForm();
  if (passwordSetupRequired) {
    renderPasswordSetup();
    return;
  }
  const { path, params } = route();
  document.querySelectorAll('[data-route]').forEach((link) => {
    link.classList.toggle('active', link.dataset.route === path);
    if (['admin', 'campeonato', 'arbitragem', 'tablet'].includes(link.dataset.route)) {
      link.hidden = supabaseConfigured && !state.viewerIsAdmin;
    }
  });
  const remembered = rememberedPlayer();
  const pending = remembered ? pendingDecisionFor(state, remembered.id) : null;
  if (pending && !['admin', 'campeonato', 'arbitragem', 'tablet', 'tv-campeonato', 'controle', 'login'].includes(path)) {
    renderDecisionPrompt(remembered, pending);
    return;
  }
  if (!pending) showOtherTables = false;
  if (remembered && !pending && !['admin', 'campeonato', 'arbitragem', 'tablet', 'tv-campeonato', 'controle', 'login'].includes(path)) {
    if (renderOwnMatch(remembered)) return;
  }
  confirmOwnWin = false;
  if (path === 'login') renderLogin();
  else if ((path === 'controle' || path === 'admin' || path === 'campeonato' || path === 'arbitragem' || path === 'tablet') && supabaseConfigured && !state.viewerIsAdmin) {
    pendingAdminRoute = path;
    renderLogin();
  } else if (path === 'controle') renderControl();
  else if (path === 'fila') renderQueue(params);
  else if (path === 'tv-campeonato') renderTvChampionship();
  else if (path === 'tablet') renderTablet();
  else if (path === 'arbitragem') renderArbitration();
  else if (path === 'campeonato') renderChampionship();
  else if (path === 'admin') renderAdmin();
  else renderTv();
  restoreForm(formValues);
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  const table = button.dataset.table ? tableById(state, button.dataset.table) : null;

  if (action === 'choose-table') {
    selectedQueueTable = Number(button.dataset.number);
    location.hash = `#/fila?mesa=${selectedQueueTable}`;
    render();
  } else if (action === 'join') {
    const currentTable = tableByNumber(state, selectedQueueTable);
    await runAction(() => service.join(currentTable, button.dataset.transfer === 'true'));
  } else if (action === 'leave') {
    await runAction(() => service.leave());
  } else if (action === 'own-win') {
    confirmOwnWin = true;
    render();
  } else if (action === 'own-win-cancel') {
    confirmOwnWin = false;
    render();
  } else if (action === 'own-win-confirm') {
    confirmOwnWin = false;
    await runAction(() => service.ownWin());
  } else if (action === 'own-undo') {
    confirmOwnWin = false;
    await runAction(() => service.undoOwn());
  } else if (action === 'decision-continue') {
    showOtherTables = false;
    await runAction(() => service.decideContinue());
  } else if (action === 'decision-change') {
    showOtherTables = true;
    render();
  } else if (action === 'decision-back') {
    showOtherTables = false;
    render();
  } else if (action === 'decision-table') {
    showOtherTables = false;
    await runAction(() => service.join(table, true));
  } else if (action === 'decision-decline') {
    showOtherTables = false;
    await runAction(() => service.declineDecision());
  } else if (action === 'forget-device') {
    localStorage.removeItem(DEVICE_TOKEN_KEY);
    localStorage.removeItem(`${DEVICE_TOKEN_KEY}-player`);
    render();
    showToast('Vínculo removido deste celular.');
  } else if (action === 'start') {
    await runAction(() => service.start(table));
  } else if (action === 'record') {
    await runAction(() => service.record(table, button.dataset.side));
  } else if (action === 'undo') {
    await runAction(() => service.undo());
  } else if (action === 'admin-assign') {
    const leftPlayerId = document.querySelector(`#manual-left-${table.number}`)?.value;
    const rightPlayerId = document.querySelector(`#manual-right-${table.number}`)?.value;
    await runAction(() => service.assignPlayers(table, leftPlayerId, rightPlayerId));
  } else if (action === 'admin-add-queue') {
    const playerId = document.querySelector(`#manual-queue-${table.number}`)?.value;
    await runAction(() => service.addToQueue(table, playerId));
  } else if (action === 'admin-remove-queue') {
    await runAction(() => service.removeFromQueue(button.dataset.player));
  } else if (action === 'championship-generate') {
    const count = Number(document.querySelector('#championship-count')?.value || 0);
    const players = championshipPlayerList(count);
    const mode = document.querySelector('input[name="seed-mode"]:checked')?.value || 'aleatorio';
    const seedCount = championshipSeedCount(count);
    if (mode === 'escolher' && seedCount > 0) {
      const selected = Array.from({ length: seedCount },
        (_, index) => document.querySelector(`#seed-${index}`)?.value || '');
      if (!seedPicker || seedPicker.count !== count || selected.some((id) => !id)) {
        seedPicker = { mode, count, seedCount, players, selected };
        championshipPreview = null;
        render();
        return;
      }
      try {
        championshipPlayers = orderPlayersForChampionship(players, selected);
      } catch (error) {
        showToast(error.message, true);
        return;
      }
      seedPicker = { mode, count, seedCount, players, selected };
    } else {
      seedPicker = { mode, count, seedCount, players, selected: [] };
      championshipPlayers = orderPlayersForChampionship(players, []);
    }
    championshipPreview = generateChampionship(championshipPlayers);
    render();
  } else if (action === 'championship-save') {
    const count = Number(document.querySelector('#championship-count')?.value || 0);
    const players = championshipPlayers?.length === count
      ? championshipPlayers
      : orderPlayersForChampionship(championshipPlayerList(count), []);
    const championship = createChampionship(players, {
      name: document.querySelector('#championship-name')?.value.trim() || 'Campeonato',
      setsToWin: Number(document.querySelector('#championship-sets')?.value || 3),
      id: globalThis.crypto?.randomUUID?.() || `camp-${Date.now()}`,
    });
    selectedChampionshipId = championship.id;
    await runAction(() => service.saveChampionship(championship));
  } else if (action === 'championship-select') {
    selectedChampionshipId = button.dataset.id;
    render();
  } else if (action === 'championship-group-result' || action === 'championship-bracket-result') {
    const championships = state.championships || [];
    const championship = structuredClone(
      championships.find((item) => item.id === selectedChampionshipId) || championships[0]);
    const prefix = action === 'championship-group-result'
      ? `group-${button.dataset.match}`
      : `bracket-${button.dataset.round}-${button.dataset.match}`;
    const leftSets = Number(document.querySelector(`#${prefix}-left`)?.value);
    const rightSets = Number(document.querySelector(`#${prefix}-right`)?.value);
    const setScores = parseSetScores(document.querySelector(`#${prefix}-points`)?.value);
    if (action === 'championship-group-result') {
      recordChampionshipGroupResult(championship, button.dataset.match, leftSets, rightSets, setScores);
    } else {
      recordChampionshipBracketResult(
        championship, Number(button.dataset.round), Number(button.dataset.match),
        leftSets, rightSets, setScores);
    }
    selectedChampionshipId = championship.id;
    await runAction(() => service.saveChampionship(championship));
  } else if (action === 'championship-danger') {
    const championships = state.championships || [];
    const championship = championships.find((item) => item.id === selectedChampionshipId) || championships[0];
    pendingDanger = { action: button.dataset.danger, id: championship.id, step: 1 };
    render();
  } else if (action === 'championship-danger-cancel') {
    pendingDanger = null;
    render();
  } else if (action === 'championship-danger-confirm') {
    if (pendingDanger.step === 1) {
      pendingDanger = { ...pendingDanger, step: 2 };
      render();
    } else {
      const championships = state.championships || [];
      const original = championships.find((item) => item.id === pendingDanger.id);
      const dangerAction = pendingDanger.action;
      pendingDanger = null;
      if (dangerAction === 'delete') {
        selectedChampionshipId = null;
        await runAction(() => service.deleteChampionship(original));
      } else {
        const championship = dangerAction === 'clear'
          ? clearChampionshipGames(structuredClone(original))
          : restartChampionship(structuredClone(original));
        selectedChampionshipId = championship.id;
        await runAction(() => service.saveChampionship(championship));
      }
    }
  } else if (action === 'championship-referee') {
    const championships = state.championships || [];
    const championship = championships.find((item) => item.id === selectedChampionshipId) || championships[0];
    refereeMatch = {
      championshipId: championship.id,
      kind: button.dataset.kind,
      matchId: button.dataset.match,
      roundIndex: Number(button.dataset.round || 0),
    };
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } else if (action === 'championship-referee-close') {
    refereeMatch = null;
    render();
  } else if (action === 'championship-point' || action === 'championship-undo-point') {
    const championships = state.championships || [];
    const championship = structuredClone(
      championships.find((item) => item.id === refereeMatch.championshipId));
    if (action === 'championship-point') {
      recordChampionshipPoint(championship, refereeMatch.kind, refereeMatch.matchId,
        refereeMatch.roundIndex, button.dataset.side);
    } else {
      undoChampionshipPoint(championship, refereeMatch.kind, refereeMatch.matchId,
        refereeMatch.roundIndex, button.dataset.side);
    }
    selectedChampionshipId = championship.id;
    await runAction(() => service.saveChampionship(championship));
  } else if (action === 'tablet-swap') {
    tabletSwapped = !tabletSwapped;
    render();
  } else if (action === 'tablet-fullscreen') {
    document.querySelector('#tablet-board')?.requestFullscreen?.().catch(() => {});
  } else if (action === 'dashboard-filter') {
    dashboardFilter = button.dataset.filter;
    render();
  } else if (action === 'admin-module') {
    const module = document.querySelector(`#module-${table.number}`)?.value || 'normal';
    await runAction(() => service.setTableModule(table, module));
  } else if (action === 'record-point') {
    await runAction(() => service.recordPoint(table, button.dataset.side));
  } else if (action === 'undo-point') {
    await runAction(() => service.undoPoint(table, button.dataset.side));
  } else if (action === 'admin-sets-to-win') {
    const setsToWin = Number(document.querySelector(`#sets-to-win-${table.number}`)?.value);
    if (!Number.isInteger(setsToWin) || setsToWin < 1 || setsToWin > 7) {
      toast('Informe de 1 a 7 sets para vencer.');
      return;
    }
    await runAction(() => service.setSetsToWin(table, setsToWin));
  } else if (action === 'admin-winner') {
    const leftSets = Number(document.querySelector(`#manual-left-sets-${table.number}`)?.value);
    const rightSets = Number(document.querySelector(`#manual-right-sets-${table.number}`)?.value);
    const winnerSets = button.dataset.side === 'left' ? leftSets : rightSets;
    const loserSets = button.dataset.side === 'left' ? rightSets : leftSets;
    const winnerName = playerName(button.dataset.side === 'left' ? table.leftPlayerId : table.rightPlayerId);
    const loserName = playerName(button.dataset.side === 'left' ? table.rightPlayerId : table.leftPlayerId);
    if (!Number.isInteger(winnerSets) || !Number.isInteger(loserSets)
        || winnerSets < 1 || winnerSets > 7 || loserSets < 0 || loserSets >= winnerSets) {
      toast('Placar inválido: o vencedor precisa ter mais sets que o perdedor, até 7.');
      return;
    }
    if (confirm(`Confirmar: ${winnerName} ganhou de ${loserName} por ${winnerSets} a ${loserSets}?`)) {
      await runAction(() => service.defineWinner(table, button.dataset.side, loserSets, winnerSets));
    }
  } else if (action === 'reset-table') {
    if (confirm(`Reiniciar ${table.name} e liberar jogadores/fila?`)) {
      await runAction(() => service.resetTable(table));
    }
  } else if (action === 'reset-demo') {
    if (confirm('Apagar os dados da demonstração neste navegador e voltar ao início?')) {
      resetDemo(state);
      localStorage.removeItem(DEVICE_TOKEN_KEY);
      localStorage.removeItem(`${DEVICE_TOKEN_KEY}-player`);
      saveDemoState();
      render();
      showToast('Demonstração reiniciada.');
    }
  } else if (action === 'copy-link') {
    await navigator.clipboard.writeText(button.dataset.link);
    showToast('Link da mesa copiado.');
  } else if (action === 'forgot-password') {
    const email = document.querySelector('#admin-login-form input[name="email"]')?.value?.trim();
    await runAction(async () => {
      if (!email) throw new Error('Informe seu e-mail primeiro.');
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${location.origin}${location.pathname}`,
      });
      if (error) throw error;
      return { message: 'Enviamos um link para redefinir a senha.' };
    });
  } else if (action === 'logout') {
    await supabase.auth.signOut();
    location.hash = '#/login';
    render();
  }
});

window.addEventListener('hashchange', render);
window.addEventListener('storage', (event) => {
  if (!supabaseConfigured && event.key === DEMO_STATE_KEY) {
    state = loadDemoState();
    render();
  }
});
channel?.addEventListener('message', () => {
  if (!supabaseConfigured) {
    state = loadDemoState();
    render();
  }
});

async function boot() {
  try {
    if (supabaseConfigured) {
      modeBadge.textContent = 'Supabase conectado';
      modeBadge.classList.add('online');
      await initSupabase();
    } else {
      modeBadge.textContent = 'Demonstração local';
      state = loadDemoState();
      saveDemoState(false);
    }
    render();
  } catch (error) {
    console.error(error);
    modeBadge.textContent = 'Erro de conexão';
    app.innerHTML = `<section class="panel"><h1>Não foi possível carregar</h1>
      <p class="notice">${escapeHtml(error.message)}</p>
      <p class="muted">Confira assets/config.js, a migração SQL e o seed no Supabase.</p></section>`;
  }
}

boot();
