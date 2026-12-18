const $ = (id) => document.getElementById(id);

class ApiFailure extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let csrfToken = '';
let currentUsername = '';
let capabilities = { dbWrites: false };
let pollTimer = null;
let sessionDetailSeq = 0;
let userDetailSeq = 0;

const state = {
  activeTab: 'overview',
  overviewLoading: false,
  lastMetricsAt: '',
  overviewData: null,
  sessions: {
    loading: false,
    detailLoading: false,
    rooms: [],
    active: [],
    history: [],
    filters: { roomNo: '', userId: '', search: '', limit: 20 },
    nextBeforeCompletionSeq: null,
    hasMore: false,
    selectedId: null,
    detail: null,
    updatedAt: '',
    error: '',
  },
  users: {
    loading: false,
    detailLoading: false,
    items: [],
    total: 0,
    limit: 25,
    offset: 0,
    hasMore: false,
    search: '',
    includeDeleted: true,
    selectedId: null,
    detail: null,
    updatedAt: '',
    error: '',
  },
  flow: {
    loading: false,
    data: null,
    updatedAt: '',
    error: '',
  },
  tables: [],
  tableFilter: '',
  selectedTable: null,
  filters: [],
  sort: null,
  pageSize: 25,
  offset: 0,
  querySeq: 0,
  loadingRows: false,
  editContext: null,
  history: { cpu: [], rx: [], tx: [] },
  logs: {
    available: false,
    loading: false,
    capturedAt: '',
    capacity: 0,
    totalRecorded: 0,
    entries: [],
    category: 'all',
    outcome: 'all',
    keyword: '',
    error: '',
  },
};

const historyLimit = 60;

function setText(id, value) {
  const node = $(id);
  if (node) node.textContent = value;
}

function setBadge(id, text, kind) {
  const node = $(id);
  if (!node) return;
  node.textContent = text;
  node.classList.remove('ok', 'warn', 'error');
  if (kind) node.classList.add(kind);
}

function showError(id, message) {
  const node = $(id);
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = '';
    return;
  }
  node.hidden = false;
  node.textContent = message;
}

function formatBytes(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let amount = value;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount >= 100 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
}

function formatRate(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '等待采样';
  return `${formatBytes(value)}/s`;
}

function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分 ${total % 60} 秒`;
}

function formatNumber(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET';
  const headers = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && path !== '/admin/api/login') headers['x-admin-csrf'] = csrfToken;
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiFailure(0, 'NETWORK', '无法连接到管理服务');
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const code = payload?.error?.code ?? 'REQUEST_FAILED';
    const message = payload?.error?.message ?? `请求失败（HTTP ${response.status}）`;
    if (response.status === 401 && path !== '/admin/api/login' && !options.skipAuthRedirect) {
      showLogin('登录已失效，请重新登录');
    }
    throw new ApiFailure(response.status, code, message);
  }
  return payload;
}

function showLogin(message = '') {
  clearSensitiveView();
  $('app-view').hidden = true;
  $('login-view').hidden = false;
  csrfToken = '';
  currentUsername = '';
  capabilities = { dbWrites: false };
  if ($('edit-dialog').open) $('edit-dialog').close();
  showError('login-error', message);
  $('login-password').value = '';
  setTimeout(() => $('login-username').focus(), 0);
}

function clearSensitiveView() {
  state.querySeq += 1;
  state.tables = [];
  state.tableFilter = '';
  state.selectedTable = null;
  state.filters = [];
  state.sort = null;
  state.lastResult = undefined;
  state.loadingRows = false;
  state.editContext = null;
  state.logs = {
    available: false,
    loading: false,
    capturedAt: '',
    capacity: 0,
    totalRecorded: 0,
    entries: [],
    category: 'all',
    outcome: 'all',
    keyword: '',
    error: '',
  };
  state.overviewData = null;
  state.sessions = {
    loading: false,
    detailLoading: false,
    rooms: [],
    active: [],
    history: [],
    filters: { roomNo: '', userId: '', search: '', limit: 20 },
    nextBeforeCompletionSeq: null,
    hasMore: false,
    selectedId: null,
    detail: null,
    updatedAt: '',
    error: '',
  };
  state.users = {
    loading: false,
    detailLoading: false,
    items: [],
    total: 0,
    limit: 25,
    offset: 0,
    hasMore: false,
    search: '',
    includeDeleted: true,
    selectedId: null,
    detail: null,
    updatedAt: '',
    error: '',
  };
  state.flow = {
    loading: false,
    data: null,
    updatedAt: '',
    error: '',
  };
  for (const id of [
    'rows-head',
    'rows-body',
    'cache-table',
    'audit-body',
    'table-list',
    'edit-fields',
    'online-users-table',
    'logs-body',
    'rooms-table',
    'sessions-active-body',
    'sessions-history-body',
    'detail-members-body',
    'detail-events-body',
    'detail-feed-body',
    'detail-visibility-body',
    'detail-outbox-body',
    'users-body',
    'user-voice-body',
    'user-sessions-body',
    'user-feed-body',
    'flow-outbox-body',
    'flow-feed-body',
    'flow-visibility-body',
    'flow-events-body',
  ]) {
    $(id)?.replaceChildren();
  }
  for (const id of [
    'db-table-name',
    'db-table-meta',
    'db-table-mode',
    'page-info',
    'edit-pk',
    'cache-version',
    'cache-detail',
    'cache-healthy',
    'cache-attention',
    'cache-files',
    'cache-size',
    'cache-orphans',
    'cache-free',
    'logs-updated',
    'logs-summary',
    'overview-updated',
    'data-detail',
    'sessions-updated',
    'sessions-active-summary',
    'sessions-history-summary',
    'session-detail-title',
    'session-detail-meta',
    'sessions-error',
    'users-updated',
    'users-page-info',
    'users-error',
    'user-detail-title',
    'user-detail-meta',
    'user-detail-error',
    'flow-updated',
    'flow-error',
    'stat-active-sessions',
    'stat-active-rooms',
    'stat-ended-sessions',
    'stat-users-active',
    'stat-users-total',
    'stat-admin-users',
    'stat-rooms-enabled',
    'stat-rooms-total',
    'stat-score-events',
    'stat-feed-events',
    'stat-outbox-pending',
    'stat-outbox-detail',
    'stat-outbox-failed',
    'stat-outbox-total',
    'stat-hidden-visibility',
    'stat-visibility-total',
    'stat-voice-ready',
    'stat-voice-failed',
    'stat-schema-version',
    'stat-schema-applied',
    'detail-revision',
    'detail-completion-seq',
    'detail-event-count',
    'detail-give-refund',
    'detail-unrefunded-give',
    'detail-participants',
    'detail-taiban',
    'detail-member-count',
    'user-total-num',
    'user-total-score',
    'user-active-sessions',
    'user-last-played',
    'user-voice-summary',
    'user-voice-bytes',
    'user-created',
    'user-updated',
    'user-version',
    'user-deleted-at',
    'flow-last-completion-seq',
    'flow-last-event-seq',
    'flow-latest-completion-seq',
    'flow-latest-event-seq',
    'flow-feed-total',
    'flow-visibility-total',
    'flow-outbox-total',
    'flow-outbox-delivered',
    'flow-outbox-pending',
    'flow-outbox-failed',
    'flow-score-events-total',
  ]) {
    setText(id, '');
  }
  for (const id of [
    'data-state',
    'flow-state',
    'session-detail-state',
    'user-detail-role',
  ]) {
    setBadge(id, '', '');
  }
  $('session-detail').hidden = true;
  $('user-detail').hidden = true;
  $('sessions-active-empty').hidden = true;
  $('sessions-history-empty').hidden = true;
  $('rooms-empty').hidden = true;
  $('users-empty').hidden = true;
  $('detail-members-empty').hidden = true;
  $('detail-events-empty').hidden = true;
  $('detail-feed-empty').hidden = true;
  $('detail-visibility-empty').hidden = true;
  $('detail-outbox-empty').hidden = true;
  $('user-voice-empty').hidden = true;
  $('user-sessions-empty').hidden = true;
  $('user-feed-empty').hidden = true;
  $('flow-outbox-empty').hidden = true;
  $('flow-feed-empty').hidden = true;
  $('flow-visibility-empty').hidden = true;
  $('flow-events-empty').hidden = true;
  $('sessions-more').hidden = true;
  $('session-detail-error').hidden = true;
  $('user-detail-error').hidden = true;
  $('sessions-error').hidden = true;
  $('users-error').hidden = true;
  $('flow-error').hidden = true;
  if ($('sessions-room')) $('sessions-room').value = '';
  if ($('sessions-user')) $('sessions-user').value = '';
  if ($('sessions-search')) $('sessions-search').value = '';
  if ($('sessions-limit')) $('sessions-limit').value = '20';
  if ($('users-search')) $('users-search').value = '';
  if ($('users-include-deleted')) $('users-include-deleted').checked = true;
  if ($('users-page-size')) $('users-page-size').value = '25';
  $('db-content').hidden = true;
  $('db-empty').hidden = false;
  $('table-search').value = '';
  showError('global-error', '');
  showError('db-error', '');
  showError('edit-error', '');
  showError('logs-error', '');
  clearOverviewData();
  for (const id of ['host-state', 'network-state', 'api-state', 'pg-state', 'cache-state']) {
    setBadge(id, '读取中', '');
  }
  $('online-users-empty').hidden = true;
  $('audit-empty').hidden = true;
  $('logs-empty').hidden = true;
  if ($('logs-category')) $('logs-category').value = 'all';
  if ($('logs-outcome')) $('logs-outcome').value = 'all';
  if ($('logs-keyword')) $('logs-keyword').value = '';
}

function enterApp(session) {
  currentUsername = session.username;
  csrfToken = session.csrfToken;
  capabilities = session.capabilities ?? { dbWrites: false };
  $('session-user').textContent = currentUsername;
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  clearSensitiveView();
  loadCurrentTab();
}

function clearOverviewData() {
  state.history = { cpu: [], rx: [], tx: [] };
  state.lastMetricsAt = '';
  state.overviewData = null;
  for (const id of [
    'load-one',
    'load-five',
    'load-fifteen',
    'cpu-percent',
    'memory-used',
    'memory-detail',
    'swap-used',
    'host-uptime',
    'rx-rate',
    'tx-rate',
    'rx-total',
    'tx-total',
    'network-iface',
    'api-tcp',
    'api-ws',
    'api-users',
    'api-pool',
    'api-process',
    'pg-total',
    'pg-max',
    'pg-active',
    'pg-waiting',
    'pg-server-total',
    'online-users',
    'online-users-detail',
    'online-sockets',
    'online-sockets-detail',
    'online-traffic-current',
    'online-traffic-current-detail',
    'online-traffic-total',
    'online-traffic-total-detail',
    'overview-updated',
    'data-detail',
    'stat-active-sessions',
    'stat-active-rooms',
    'stat-ended-sessions',
    'stat-users-active',
    'stat-users-total',
    'stat-admin-users',
    'stat-rooms-enabled',
    'stat-rooms-total',
    'stat-score-events',
    'stat-feed-events',
    'stat-outbox-pending',
    'stat-outbox-detail',
    'stat-outbox-failed',
    'stat-outbox-total',
    'stat-hidden-visibility',
    'stat-visibility-total',
    'stat-voice-ready',
    'stat-voice-failed',
    'stat-schema-version',
    'stat-schema-applied',
  ]) {
    setText(id, '—');
  }
  $('rooms-table')?.replaceChildren();
  $('rooms-empty').hidden = true;
  $('online-users-table')?.replaceChildren();
  $('online-users-empty').hidden = true;
  for (const id of ['host-state', 'network-state', 'api-state', 'pg-state', 'online-state', 'cache-state', 'data-state']) {
    setBadge(id, '读取中', '');
  }
  $('cpu-bar').style.width = '0%';
  $('cpu-bar-label').textContent = '—';
  $('overview-updated').textContent = '';
  drawChart($('cpu-chart'), []);
  drawChart($('network-chart'), []);
}

function switchTab(tab) {
  state.activeTab = tab;
  for (const button of document.querySelectorAll('.tab')) {
    button.classList.toggle('is-active', button.dataset.tab === tab);
  }
  for (const name of ['overview', 'sessions', 'users', 'flow', 'logs', 'database', 'audit']) {
    $(`tab-${name}`).hidden = name !== tab;
  }
  showError('global-error', '');
  if (tab === 'overview') {
    void loadOverview();
    if (document.visibilityState === 'visible') {
      drawChart($('cpu-chart'), [
        { values: state.history.cpu, color: '#176b5b' },
      ]);
      drawChart($('network-chart'), [
        { values: state.history.rx, color: '#367c9c' },
        { values: state.history.tx, color: '#b7791f' },
      ]);
    }
  } else if (tab === 'database') {
    if (state.tables.length === 0) void loadTables();
  } else if (tab === 'audit') {
    void loadAudit();
  } else if (tab === 'logs') {
    void loadLogs();
  } else if (tab === 'sessions') {
    void loadSessions();
  } else if (tab === 'users') {
    void loadUsers();
  } else if (tab === 'flow') {
    void loadFlow();
  }
}

function loadCurrentTab() {
  if (state.activeTab === 'overview') void loadOverview();
  else if (state.activeTab === 'sessions') void loadSessions();
  else if (state.activeTab === 'users') void loadUsers();
  else if (state.activeTab === 'flow') void loadFlow();
  else if (state.activeTab === 'logs') void loadLogs();
  else if (state.activeTab === 'database') void loadTables(true);
  else void loadAudit();
}

async function loadOverview() {
  if (state.overviewLoading) return;
  state.overviewLoading = true;
  const requestToken = csrfToken;
  try {
    const [metricsResult, cacheResult, dataResult] = await Promise.allSettled([
      api('/admin/api/metrics'),
      api('/admin/api/voice-cache'),
      api('/admin/api/overview'),
    ]);
    if (csrfToken !== requestToken || !requestToken) return;
    if (metricsResult.status === 'fulfilled') {
      renderMetrics(metricsResult.value);
      showError('global-error', '');
    } else if (metricsResult.reason instanceof ApiFailure && metricsResult.reason.status !== 401) {
      showError('global-error', metricsResult.reason.message);
      setBadge('host-state', '不可用', 'error');
      setBadge('network-state', '不可用', 'error');
      setBadge('api-state', '不可用', 'error');
      setBadge('pg-state', '不可用', 'error');
      setBadge('online-state', '不可用', 'error');
      $('online-users-table')?.replaceChildren();
      $('online-users-empty').hidden = true;
    }
    if (cacheResult.status === 'fulfilled') {
      renderVoiceCache(cacheResult.value);
    } else if (cacheResult.reason instanceof ApiFailure && cacheResult.reason.status !== 401) {
      setBadge('cache-state', '不可用', 'error');
      setText('cache-detail', cacheResult.reason.message);
    }
    if (dataResult.status === 'fulfilled') {
      renderDataOverview(dataResult.value);
    } else if (dataResult.reason instanceof ApiFailure && dataResult.reason.status !== 401) {
      setBadge('data-state', '不可用', 'error');
      setText('data-detail', dataResult.reason.message);
      showError('global-error', dataResult.reason.message);
    }
  } finally {
    state.overviewLoading = false;
  }
}

function pushHistory(values, value) {
  values.push(value === null || value === undefined || !Number.isFinite(value) ? null : value);
  if (values.length > historyLimit) values.shift();
}

function renderMetrics(metrics) {
  const host = metrics.host;
  if (host.available) {
    setBadge('host-state', '正常', 'ok');
    setText('load-one', formatNumber(host.load?.one, 2));
    setText('load-five', formatNumber(host.load?.five, 2));
    setText('load-fifteen', formatNumber(host.load?.fifteen, 2));
    setText('cpu-percent', host.cpuPercent === null ? '采样中' : `${formatNumber(host.cpuPercent, 1)}%`);
    if (host.memory) {
      setText('memory-used', `${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)}`);
      setText('memory-detail', `已用 ${formatNumber(host.memory.usedPercent, 1)}%`);
      setText(
        'swap-used',
        host.memory.swapTotalBytes === 0
          ? '未配置'
          : `${formatBytes(host.memory.swapUsedBytes)} / ${formatBytes(host.memory.swapTotalBytes)}`,
      );
    } else {
      setText('memory-used', '—');
      setText('memory-detail', '');
      setText('swap-used', '—');
    }
    setText('host-uptime', formatDuration(host.uptimeSeconds));
    const cpu = host.cpuPercent ?? 0;
    $('cpu-bar').style.width = `${Math.max(0, Math.min(100, cpu))}%`;
    $('cpu-bar-label').textContent = host.cpuPercent === null ? '采样中' : `${formatNumber(cpu, 1)}%`;
  } else {
    setBadge('host-state', '采集器离线', 'error');
    for (const id of ['load-one', 'load-five', 'load-fifteen', 'cpu-percent', 'memory-used', 'swap-used', 'host-uptime']) {
      setText(id, '—');
    }
    setText('memory-detail', '');
    $('cpu-bar').style.width = '0%';
    $('cpu-bar-label').textContent = '—';
  }

  const network = host.available ? host.network : null;
  if (network) {
    setBadge('network-state', '正常', 'ok');
    setText('network-iface', `默认路由网卡：${network.interfaceName} · 下行接收 / 上行发送（服务器视角）`);
    setText('rx-rate', formatRate(network.rxBytesPerSec));
    setText('tx-rate', formatRate(network.txBytesPerSec));
    setText('rx-total', `累计接收 ${formatBytes(network.rxBytesTotal)}`);
    setText('tx-total', `累计发送 ${formatBytes(network.txBytesTotal)}`);
  } else {
    setBadge('network-state', host.available ? '待采样' : '不可用', host.available ? 'warn' : 'error');
    setText('network-iface', host.available ? '尚未取得默认路由网卡数据' : '主机采集器未连接');
    setText('rx-rate', '—');
    setText('tx-rate', '—');
    setText('rx-total', '累计 —');
    setText('tx-total', '累计 —');
  }

  const apiMetrics = metrics.api;
  if (apiMetrics.available) {
    setBadge('api-state', '正常', 'ok');
    setText('api-tcp', apiMetrics.tcpConnections === null ? '—' : `${apiMetrics.tcpConnections} 个`);
    setText(
      'api-ws',
      apiMetrics.tcpSockets === null ? '—' : `${apiMetrics.tcpSockets} 个连接`,
    );
    setText('api-users', apiMetrics.tcpUsers === null ? '—' : `${apiMetrics.tcpUsers} 人`);
    setText(
      'api-pool',
      apiMetrics.pool
        ? `${apiMetrics.pool.total} / ${apiMetrics.pool.idle} / ${apiMetrics.pool.waiting}`
        : '—',
    );
    setText(
      'api-process',
      `${formatDuration(apiMetrics.uptimeSeconds)} / ${formatBytes(apiMetrics.rssBytes)}`,
    );
  } else {
    setBadge('api-state', '不可用', 'error');
    setText('api-tcp', '—');
    setText('api-ws', '—');
    setText('api-users', '—');
    setText('api-pool', '—');
    setText('api-process', '—');
  }

  const pg = metrics.postgres;
  if (pg.available && pg.database) {
    setBadge('pg-state', '正常', 'ok');
    setText('pg-total', `${pg.database.total} 个`);
    setText('pg-max', pg.maxConnections === null ? '—' : `${pg.maxConnections} 个`);
    setText('pg-active', `${pg.database.active} 活跃 / ${pg.database.idle} 空闲`);
    setText('pg-waiting', `${pg.database.idleInTransaction} / ${pg.database.waiting}`);
    setText('pg-server-total', pg.serverTotal === null ? '—' : `${pg.serverTotal} 个`);
  } else {
    setBadge('pg-state', '不可用', 'error');
    setText('pg-total', '—');
    setText('pg-max', '—');
    setText('pg-active', '—');
    setText('pg-waiting', '—');
    setText('pg-server-total', '—');
  }

  renderOnlineTraffic(apiMetrics);

  if (metrics.capturedAt !== state.lastMetricsAt) {
    state.lastMetricsAt = metrics.capturedAt;
    pushHistory(state.history.cpu, host.available ? host.cpuPercent : null);
    pushHistory(state.history.rx, network ? network.rxBytesPerSec : null);
    pushHistory(state.history.tx, network ? network.txBytesPerSec : null);
  }
  setText('overview-updated', `指标更新于 ${formatTime(metrics.capturedAt)}`);
  if (state.activeTab === 'overview' && document.visibilityState === 'visible') {
    drawChart($('cpu-chart'), [
      { values: state.history.cpu, color: '#176b5b' },
    ]);
    drawChart($('network-chart'), [
      { values: state.history.rx, color: '#367c9c' },
      { values: state.history.tx, color: '#b7791f' },
    ]);
  }
}

function renderOnlineTraffic(apiMetrics) {
  const body = $('online-users-table');
  body.replaceChildren();
  if (!apiMetrics.available) {
    setBadge('online-state', '不可用', 'error');
    for (const id of [
      'online-users',
      'online-users-detail',
      'online-sockets',
      'online-sockets-detail',
      'online-traffic-current',
      'online-traffic-current-detail',
      'online-traffic-total',
      'online-traffic-total-detail',
    ]) {
      setText(id, '—');
    }
    $('online-users-empty').hidden = true;
    return;
  }

  setBadge('online-state', '正常', 'ok');
  const users = Array.isArray(apiMetrics.onlineUsers) ? apiMetrics.onlineUsers : [];
  setText('online-users', apiMetrics.tcpUsers === null ? '—' : `${apiMetrics.tcpUsers} 人`);
  setText('online-users-detail', '当前已认证用户');
  setText(
    'online-sockets',
    apiMetrics.tcpSockets === null ? '—' : `${apiMetrics.tcpSockets} 个`,
  );
  setText(
    'online-sockets-detail',
    apiMetrics.tcpAuthenticatedSockets === null || apiMetrics.tcpAnonymousSockets === null
      ? '—'
      : `已认证 ${apiMetrics.tcpAuthenticatedSockets} / 未认证 ${apiMetrics.tcpAnonymousSockets}`,
  );

  const traffic = apiMetrics.tcpTraffic;
  if (traffic) {
    setText('online-traffic-current', formatBytes(traffic.current.totalBytes));
    setText(
      'online-traffic-current-detail',
      `接收 ${formatBytes(traffic.current.rxBytes)} · 发送 ${formatBytes(traffic.current.txBytes)}`,
    );
    setText('online-traffic-total', formatBytes(traffic.total.totalBytes));
    setText(
      'online-traffic-total-detail',
      `接收 ${formatBytes(traffic.total.rxBytes)} · 发送 ${formatBytes(traffic.total.txBytes)}`,
    );
  } else {
    setText('online-traffic-current', '—');
    setText('online-traffic-current-detail', '—');
    setText('online-traffic-total', '—');
    setText('online-traffic-total-detail', '—');
  }

  for (const user of users) {
    const tr = document.createElement('tr');
    const values = [
      user.nickname || '未知用户',
      user.userId,
      `${user.connections} 个`,
      formatDateTime(user.connectedAt),
      formatBytes(user.rxBytes),
      formatBytes(user.txBytes),
      formatBytes(user.totalBytes),
    ];
    for (const value of values) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.append(td);
    }
    body.append(tr);
  }
  $('online-users-empty').hidden = users.length > 0;
}

function renderVoiceCache(cache) {
  const unavailable = !cache.available;
  if (unavailable) {
    setBadge('cache-state', '不可用', 'error');
    setText('cache-version', `TTS 版本 ${cache.voiceVersion ?? '—'}`);
    setText('cache-detail', cache.reason ? `读取失败：${cache.reason}` : '读取失败');
    $('cache-table').replaceChildren();
    for (const id of ['cache-healthy', 'cache-attention', 'cache-files', 'cache-size', 'cache-orphans', 'cache-free']) {
      setText(id, '—');
    }
    return;
  }
  const attention = Math.max(0, cache.totals.records - cache.counts.healthy);
  const filesystem = cache.filesystem;
  if (!cache.rootExists) {
    setBadge('cache-state', '目录不存在', 'warn');
  } else if (attention > 0 || cache.orphans.files > 0 || cache.truncated) {
    setBadge('cache-state', cache.truncated ? '扫描不完整' : '需关注', 'warn');
  } else {
    setBadge('cache-state', '正常', 'ok');
  }
  setText(
    'cache-version',
    `TTS 版本 ${cache.voiceVersion} · 数据库记录 ${cache.totals.records} 条 · 扫描时间 ${formatTime(cache.scannedAt)}`,
  );
  setText('cache-healthy', `${cache.counts.healthy} 条 / ${formatBytes(cache.totals.healthyBytes)}`);
  setText('cache-attention', `${attention} 条`);
  setText('cache-files', `${cache.totals.files} 个 / ${formatBytes(cache.totals.fileBytes)}`);
  setText('cache-size', formatBytes(cache.totals.fileBytes));
  setText('cache-orphans', `${cache.orphans.files} 个 / ${formatBytes(cache.orphans.bytes)}`);
  setText(
    'cache-free',
    filesystem ? `${formatBytes(filesystem.freeBytes)} 可用` : '—',
  );
  const parts = [
    `失败 ${cache.counts.failed}`,
    `版本过期 ${cache.counts.versionStale}`,
    `昵称变化 ${cache.counts.nameStale}`,
    `文件缺失 ${cache.counts.missing}`,
    `大小不符 ${cache.counts.sizeMismatch}`,
    `路径或文件类型无效 ${cache.counts.pathInvalid}`,
    `用户不可用 ${cache.counts.userUnavailable}`,
    `方言无效 ${cache.counts.invalidDialect}`,
  ];
  let detail = parts.join(' · ');
  if (filesystem) detail += ` · 磁盘可用 ${formatBytes(filesystem.freeBytes)} / ${formatBytes(filesystem.totalBytes)}`;
  if (!cache.rootExists) detail = '语音缓存目录尚不存在，当前没有缓存文件。';
  if (cache.truncated) detail += ' · 文件数量超过扫描上限，统计可能不完整';
  setText('cache-detail', detail);

  const body = $('cache-table');
  body.replaceChildren();
  for (const row of cache.byDialect) {
    const tr = document.createElement('tr');
    const cells = [
      row.dialect,
      row.records,
      row.healthy,
      row.failed,
      row.stale,
      row.missing,
      row.other,
      formatBytes(row.healthyBytes),
    ];
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = String(value);
      tr.append(td);
    }
    body.append(tr);
  }
}

const memberKindLabels = {
  player: '玩家',
  onlooker: '旁观',
  taiban: '台板',
  virtual: '虚拟',
};

const memberStateLabels = {
  active: '在座',
  left: '已离桌',
  kicked: '被踢',
};

const sessionStatusLabels = { 1: '进行中', 2: '已结束' };
const eventKindLabels = { give: '给分', refund: '退分' };
const feedTypeLabels = {
  game_completed: '对局完成',
  history_hidden: '隐藏历史',
  history_restored: '恢复历史',
};
const outboxStatusLabels = {
  pending: { text: '待投递', kind: 'warn' },
  locked: { text: '投递中', kind: 'warn' },
  delivered: { text: '已投递', kind: 'ok' },
  failed: { text: '失败', kind: 'error' },
};
const roleLabels = { user: '普通用户', admin: '管理员' };

function td(text, className) {
  const cell = document.createElement('td');
  if (className) cell.className = className;
  cell.textContent = text === null || text === undefined || text === '' ? '—' : String(text);
  return cell;
}

function tdSub(main, sub) {
  const cell = document.createElement('td');
  const primary = document.createElement('div');
  primary.textContent = main === null || main === undefined || main === '' ? '—' : String(main);
  cell.append(primary);
  if (sub !== null && sub !== undefined && sub !== '') {
    const secondary = document.createElement('small');
    secondary.className = 'cell-sub';
    secondary.textContent = String(sub);
    cell.append(secondary);
  }
  return cell;
}

function badgeElement(text, kind) {
  const badge = document.createElement('span');
  badge.className = `badge${kind ? ` ${kind}` : ''}`;
  badge.textContent = text;
  return badge;
}

function tdBadge(text, kind) {
  const cell = document.createElement('td');
  cell.append(badgeElement(text, kind));
  return cell;
}

function tdJson(value) {
  const cell = document.createElement('td');
  cell.className = 'cell-payload';
  if (value === null || value === undefined) {
    cell.textContent = '—';
    return cell;
  }
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = '展开 JSON';
  const pre = document.createElement('pre');
  pre.textContent = text;
  details.append(summary, pre);
  cell.append(details);
  return cell;
}

function actionCell(label, handler, title) {
  const cell = document.createElement('td');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button row-action';
  button.textContent = label;
  if (title) button.title = title;
  button.addEventListener('click', handler);
  cell.append(button);
  return cell;
}

function buttonTab(label, handler, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-button';
  button.textContent = label;
  if (title) button.title = title;
  button.addEventListener('click', handler);
  return button;
}

function sessionButtonCell(sessionId, sessionName) {
  const cell = document.createElement('td');
  cell.append(
    buttonTab(sessionName || sessionId, () => openSession(sessionId), `打开对局 ${sessionId}`),
  );
  if (sessionName) {
    const small = document.createElement('small');
    small.className = 'cell-sub';
    small.textContent = sessionId;
    cell.append(small);
  }
  return cell;
}

function userLabelCell(nickname, userId) {
  if (!userId) return td('—');
  return tdSub(nickname || userId, nickname ? userId : '');
}

function formatSigned(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value > 0 ? `+${value}` : String(value);
}

function formatDurationRange(startIso, endIso) {
  if (!startIso || !endIso) return '—';
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  const seconds = Math.floor((end - start) / 1000);
  return formatDuration(seconds);
}

function setEmptyState(id, isEmpty, text) {
  const node = $(id);
  if (!node) return;
  node.hidden = !isEmpty;
  if (isEmpty && text) node.textContent = text;
}

function openSession(sessionId) {
  if (!sessionId) return;
  if (state.activeTab !== 'sessions') switchTab('sessions');
  selectSession(sessionId);
}

function openUser(userId) {
  if (!userId) return;
  if (state.activeTab !== 'users') switchTab('users');
  selectUser(userId);
}

function renderDataOverview(data) {
  state.overviewData = data;
  const counts = data.counts;
  setBadge('data-state', '正常', 'ok');
  setText('stat-active-sessions', `${counts.sessionsActive} 场`);
  const activeRoomCount = data.rooms.filter((room) => room.active).length;
  setText('stat-active-rooms', `${activeRoomCount} 个房间进行中`);
  setText('stat-ended-sessions', `${counts.sessionsEnded} 场`);
  setText('stat-users-active', `${counts.usersActive} 人`);
  setText(
    'stat-users-total',
    `已注销 ${Math.max(0, counts.usersTotal - counts.usersActive)} · 总计 ${counts.usersTotal}`,
  );
  setText('stat-admin-users', `${counts.adminUsers} 人`);
  setText('stat-rooms-enabled', `${counts.roomsEnabled} 个`);
  setText('stat-rooms-total', `全部 ${counts.roomsTotal} 个`);
  setText('stat-score-events', `${counts.scoreEventsTotal} 条`);
  setText('stat-feed-events', `${counts.feedEventsTotal} 条`);
  setText('stat-outbox-pending', `${counts.outboxPending} 条`);
  setText('stat-outbox-detail', `已投递 ${counts.outboxDelivered} · 失败 ${counts.outboxFailed}`);
  setText('stat-outbox-failed', `${counts.outboxFailed} 条`);
  setText('stat-outbox-total', `总计 ${counts.outboxTotal} 条`);
  setText('stat-hidden-visibility', `${counts.visibilityHidden} 条`);
  setText('stat-visibility-total', `可见性总计 ${counts.visibilityTotal} 条`);
  setText('stat-voice-ready', `${counts.voiceReady} 条`);
  setText('stat-voice-failed', `失败 ${counts.voiceFailed} 条`);
  setText('stat-schema-version', data.schema ? `v${data.schema.version}` : '—');
  setText(
    'stat-schema-applied',
    data.schema ? `应用 ${formatDateTime(data.schema.appliedAt)}` : 'schema_meta 缺失',
  );
  const detailParts = [
    `stream lastCompletionSeq=${data.stream.lastCompletionSeq}`,
    `lastEventSeq=${data.stream.lastEventSeq}`,
  ];
  if (data.stream.latestCompletionSeq !== null) {
    detailParts.push(`最新 completionSeq=${data.stream.latestCompletionSeq}`);
  }
  if (data.stream.latestEventSeq !== null) {
    detailParts.push(`最新 eventSeq=${data.stream.latestEventSeq}`);
  }
  if (data.schema) detailParts.push(`校验和 ${data.schema.checksum.slice(0, 16)}…`);
  setText('data-detail', detailParts.join(' · '));
  setText('overview-updated', `业务数据更新于 ${formatTime(data.capturedAt)}`);

  const body = $('rooms-table');
  body.replaceChildren();
  for (const room of data.rooms) {
    const tr = document.createElement('tr');
    tr.append(tdSub(`${room.roomNo} 号桌`, room.label));
    const enabledCell = document.createElement('td');
    enabledCell.append(
      badgeElement(room.enabled ? '启用' : '停用', room.enabled ? 'ok' : 'warn'),
    );
    tr.append(enabledCell);
    if (room.active) {
      tr.append(tdSub(room.active.gameName, room.active.gameId));
      tr.append(tdSub(room.active.masterNickname, room.active.masterId));
      tr.append(td(room.active.revision, 'mono'));
      tr.append(
        tdSub(
          `${room.active.activeMemberCount} 在座`,
          `成员 ${room.active.memberCount} · 参与 ${room.active.participantCount}`,
        ),
      );
      tr.append(td(String(room.active.eventCount)));
      tr.append(td(formatDateTime(room.active.startedAt)));
      tr.append(
        actionCell('查看对局', () => openSession(room.active.gameId), room.active.gameId),
      );
    } else {
      tr.append(td('空闲'));
      tr.append(td('—'));
      tr.append(td('—'));
      tr.append(td('—'));
      tr.append(td('—'));
      tr.append(td('—'));
      tr.append(td('—'));
      tr.append(td('—'));
    }
    body.append(tr);
  }
  setEmptyState('rooms-empty', data.rooms.length === 0, '暂无房间数据');
}

function renderRoomOptions() {
  const select = $('sessions-room');
  if (!select) return;
  const current = state.sessions.filters.roomNo;
  select.replaceChildren();
  const all = document.createElement('option');
  all.value = '';
  all.textContent = '全部房间';
  select.append(all);
  for (const room of state.sessions.rooms) {
    const option = document.createElement('option');
    option.value = String(room.roomNo);
    option.textContent = `${room.roomNo} 号桌 · ${room.label}${room.enabled ? '' : '（停用）'}`;
    select.append(option);
  }
  select.value = current;
  if (select.value !== current) select.value = '';
}

function statusBadgeCell(status) {
  const label = sessionStatusLabels[status] || String(status);
  return tdBadge(label, status === 1 ? 'ok' : '');
}

function sessionMembersSummary(members) {
  if (!Array.isArray(members) || members.length === 0) return '—';
  return members
    .map(
      (member) =>
        `${member.name}（${memberKindLabels[member.kind] || member.kind}·${
          memberStateLabels[member.state] || member.state
        }·${formatSigned(member.score)}）`,
    )
    .join('、');
}

function renderSessions() {
  const sessions = state.sessions;
  setText(
    'sessions-updated',
    sessions.updatedAt ? `更新于 ${formatTime(sessions.updatedAt)}` : '',
  );
  const activeBody = $('sessions-active-body');
  activeBody.replaceChildren();
  for (const session of sessions.active) {
    const tr = document.createElement('tr');
    tr.append(tdSub(`${session.roomNo} 号桌`, session.roomLabel));
    tr.append(td(session.gameId, 'mono'));
    tr.append(td(session.gameName));
    tr.append(statusBadgeCell(session.status));
    tr.append(tdSub(session.masterNickname, session.masterId));
    tr.append(td(session.revision, 'mono'));
    tr.append(
      tdSub(
        `${session.activeMemberCount} 在座`,
        `成员 ${session.memberCount} · 参与 ${session.participantCount}`,
      ),
    );
    tr.append(td(String(session.eventCount)));
    tr.append(td(formatDateTime(session.startedAt)));
    tr.append(actionCell('查看', () => selectSession(session.gameId), session.gameId));
    activeBody.append(tr);
  }
  setEmptyState('sessions-active-empty', sessions.active.length === 0, '当前没有进行中的对局');
  setText('sessions-active-summary', `${sessions.active.length} 场`);

  const historyBody = $('sessions-history-body');
  historyBody.replaceChildren();
  for (const session of sessions.history) {
    const tr = document.createElement('tr');
    tr.append(td(session.completionSeq, 'mono'));
    tr.append(tdSub(`${session.roomNo} 号桌`, session.roomLabel));
    tr.append(td(session.gameId, 'mono'));
    tr.append(td(session.gameName));
    tr.append(tdSub(session.masterNickname, session.masterId));
    tr.append(td(String(session.participantCount)));
    tr.append(td(String(session.eventCount)));
    tr.append(td(session.revision, 'mono'));
    tr.append(td(formatDateTime(session.startedAt)));
    tr.append(
      tdSub(
        formatDateTime(session.endedAt),
        formatDurationRange(session.startedAt, session.endedAt),
      ),
    );
    const memberCell = td(sessionMembersSummary(session.members), 'cell-wrap');
    tr.append(memberCell);
    tr.append(actionCell('查看', () => selectSession(session.gameId), session.gameId));
    historyBody.append(tr);
  }
  setEmptyState(
    'sessions-history-empty',
    sessions.history.length === 0,
    '没有匹配的历史对局',
  );
  setText(
    'sessions-history-summary',
    `显示 ${sessions.history.length} 条${sessions.hasMore ? '（还有更多）' : ''}`,
  );
  $('sessions-more').hidden = !sessions.hasMore;
}

async function loadSessions(append = false) {
  if (state.sessions.loading) return;
  if (append && !state.sessions.nextBeforeCompletionSeq) return;
  state.sessions.loading = true;
  const requestToken = csrfToken;
  const filters = state.sessions.filters;
  const params = new URLSearchParams();
  if (filters.roomNo) params.set('roomNo', filters.roomNo);
  if (filters.userId.trim()) params.set('userId', filters.userId.trim());
  if (filters.search.trim()) params.set('search', filters.search.trim());
  params.set('limit', String(filters.limit));
  if (append && state.sessions.nextBeforeCompletionSeq) {
    params.set('beforeCompletionSeq', state.sessions.nextBeforeCompletionSeq);
  }
  try {
    const result = await api(`/admin/api/sessions?${params.toString()}`);
    if (csrfToken !== requestToken || !requestToken) return;
    state.sessions.rooms = Array.isArray(result.rooms) ? result.rooms : [];
    state.sessions.active = Array.isArray(result.active) ? result.active : [];
    const history = result.history ?? { items: [], hasMore: false, nextBeforeCompletionSeq: null };
    state.sessions.history = append
      ? [...state.sessions.history, ...(history.items ?? [])]
      : (history.items ?? []);
    state.sessions.hasMore = Boolean(history.hasMore);
    state.sessions.nextBeforeCompletionSeq = history.nextBeforeCompletionSeq ?? null;
    state.sessions.updatedAt = result.capturedAt ?? '';
    state.sessions.error = '';
    showError('sessions-error', '');
    renderRoomOptions();
    renderSessions();
    if (state.sessions.selectedId) {
      void loadSessionDetail(state.sessions.selectedId, true);
    }
  } catch (error) {
    if (csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      state.sessions.error = error.message;
      showError('sessions-error', error.message);
    }
  } finally {
    state.sessions.loading = false;
  }
}

function selectSession(sessionId) {
  state.sessions.selectedId = sessionId;
  $('session-detail').hidden = false;
  showError('session-detail-error', '');
  void loadSessionDetail(sessionId);
}

async function loadSessionDetail(sessionId, quiet = false) {
  const seq = ++sessionDetailSeq;
  const requestToken = csrfToken;
  state.sessions.detailLoading = true;
  if (!quiet) {
    $('session-detail-loading').hidden = false;
    $('session-detail-content').hidden = true;
  }
  try {
    const detail = await api(`/admin/api/sessions/${encodeURIComponent(sessionId)}`);
    if (seq !== sessionDetailSeq || csrfToken !== requestToken || !requestToken) return;
    state.sessions.detail = detail;
    showError('session-detail-error', '');
    renderSessionDetail(detail);
  } catch (error) {
    if (seq !== sessionDetailSeq || csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      showError('session-detail-error', error.message);
      $('session-detail-content').hidden = false;
    }
  } finally {
    if (seq === sessionDetailSeq) {
      state.sessions.detailLoading = false;
      $('session-detail-loading').hidden = true;
      $('session-detail-content').hidden = false;
    }
  }
}

function eventRefundStatus(event) {
  if (event.kind === 'refund') {
    return event.refundOf ? `退分事件（原事件 ${event.refundOf}）` : '退分事件';
  }
  return event.refundedBy ? `已退分（退分事件 ${event.refundedBy}）` : '未退分';
}

function appendEventCells(tr, event, withSession) {
  tr.append(td(event.eventId, 'mono'));
  if (withSession) {
    tr.append(sessionButtonCell(event.sessionId, event.sessionName));
  }
  tr.append(tdBadge(eventKindLabels[event.kind] || event.kind, event.kind === 'refund' ? 'warn' : 'ok'));
  tr.append(td(formatDateTime(event.createdAt)));
  tr.append(tdSub(event.fromName || event.fromMemberId, event.fromName ? event.fromMemberId : ''));
  tr.append(tdSub(event.toName || event.toMemberId, event.toName ? event.toMemberId : ''));
  tr.append(td(String(event.amount)));
  tr.append(td(event.refundOf ?? '—', 'mono'));
  tr.append(td(eventRefundStatus(event)));
  tr.append(tdSub(event.actorNickname || event.actorUserId, event.actorNickname ? event.actorUserId : ''));
  tr.append(td(event.opId, 'mono'));
}

function fillFeedTable(tbodyId, emptyId, items, mode) {
  const body = $(tbodyId);
  body.replaceChildren();
  for (const event of items) {
    const tr = document.createElement('tr');
    tr.append(td(event.eventSeq, 'mono'));
    tr.append(td(feedTypeLabels[event.eventType] || event.eventType));
    if (mode !== 'user') {
      tr.append(userLabelCell(event.nickname, event.userId));
    }
    if (mode !== 'session') {
      tr.append(sessionButtonCell(event.sessionId, event.sessionName));
    }
    tr.append(td(String(event.schemaVersion)));
    tr.append(td(formatDateTime(event.createdAt)));
    tr.append(td(event.dedupeKey, 'mono'));
    tr.append(tdJson(event.payload));
    body.append(tr);
  }
  setEmptyState(emptyId, items.length === 0, '暂无个人事件');
}

function fillVisibilityTable(tbodyId, emptyId, items, withSession) {
  const body = $(tbodyId);
  body.replaceChildren();
  for (const item of items) {
    const tr = document.createElement('tr');
    tr.append(userLabelCell(item.nickname, item.ownerUserId));
    tr.append(td(item.ownerUserId, 'mono'));
    if (withSession) {
      tr.append(sessionButtonCell(item.sessionId, item.sessionName));
      tr.append(td(item.roomLabel ? `${item.roomNo ?? ''} ${item.roomLabel}` : '—'));
    }
    tr.append(tdBadge(item.visible ? '可见' : '已隐藏', item.visible ? 'ok' : 'warn'));
    tr.append(td(formatDateTime(item.hiddenAt)));
    tr.append(td(formatDateTime(item.updatedAt)));
    body.append(tr);
  }
  setEmptyState(emptyId, items.length === 0, '暂无可见性记录');
}

function fillOutboxTable(tbodyId, emptyId, items, withSession) {
  const body = $(tbodyId);
  body.replaceChildren();
  for (const item of items) {
    const tr = document.createElement('tr');
    tr.append(td(item.id, 'mono'));
    const status = outboxStatusLabels[item.status] || { text: item.status, kind: '' };
    tr.append(tdBadge(status.text, status.kind));
    tr.append(td(item.topic));
    tr.append(userLabelCell(item.nickname, item.recipientUserId));
    if (withSession) {
      tr.append(sessionButtonCell(item.sessionId, item.sessionName));
    }
    tr.append(td(item.completionSeq, 'mono'));
    tr.append(td(String(item.attempts)));
    tr.append(td(formatDateTime(item.availableAt)));
    tr.append(td(formatDateTime(item.lockedUntil)));
    tr.append(td(formatDateTime(item.deliveredAt)));
    tr.append(td(formatDateTime(item.failedAt)));
    tr.append(td(item.lastError ?? '—', 'cell-log-message'));
    tr.append(td(item.dedupeKey, 'mono'));
    tr.append(tdJson(item.payload));
    body.append(tr);
  }
  setEmptyState(emptyId, items.length === 0, '暂无 Outbox 消息');
}

function memberFlags(member) {
  const flags = [];
  if (member.isMaster) flags.push('房主');
  if (member.isAdmin) flags.push('管理员');
  if (member.isOnlooker) flags.push('旁观');
  if (member.isTaiBan) flags.push('台板');
  if (member.isVirtual) flags.push('虚拟');
  if (member.isActive) flags.push('在座');
  if (member.isParticipant) flags.push('参与者');
  return flags.join(' · ') || '—';
}

function renderSessionDetail(detail) {
  const session = detail.session;
  $('session-detail').hidden = false;
  setText('session-detail-title', `${session.gameName}`);
  setText(
    'session-detail-meta',
    `${session.roomNo} 号桌 · ${session.roomLabel} · 对局 ID ${session.gameId} · 房主 ${session.masterNickname}（${session.masterId}） · 开始 ${formatDateTime(session.startedAt)}${session.endedAt ? ` · 结束 ${formatDateTime(session.endedAt)}` : ''}`,
  );
  setBadge(
    'session-detail-state',
    sessionStatusLabels[session.status] || String(session.status),
    session.status === 1 ? 'ok' : '',
  );
  setText('detail-revision', session.revision);
  setText('detail-completion-seq', session.completionSeq ?? '—');
  setText('detail-event-count', `${detail.stats.giveCount + detail.stats.refundCount} 条`);
  setText('detail-give-refund', `${detail.stats.giveCount} / ${detail.stats.refundCount}`);
  setText('detail-unrefunded-give', `${detail.stats.unrefundedGiveCount} 条`);
  setText(
    'detail-participants',
    `${session.participantCount} / ${session.activeMemberCount}`,
  );
  setText('detail-taiban', detail.stats.taiBanHadEvent ? '有' : '无');
  setText('detail-member-count', `${session.memberCount} 行`);

  const membersBody = $('detail-members-body');
  membersBody.replaceChildren();
  for (const member of session.members) {
    const tr = document.createElement('tr');
    tr.append(tdSub(member.name, member.memberId));
    tr.append(td(member.memberId, 'mono'));
    tr.append(td(member.userId ?? '—', 'mono'));
    tr.append(td(memberKindLabels[member.kind] || member.kind));
    tr.append(
      tdBadge(
        memberStateLabels[member.state] || member.state,
        member.state === 'active' ? 'ok' : member.state === 'kicked' ? 'error' : 'warn',
      ),
    );
    tr.append(td(formatSigned(member.score)));
    tr.append(td(memberFlags(member), 'cell-wrap'));
    tr.append(td(formatDateTime(member.joinedAt)));
    tr.append(td(formatDateTime(member.leftAt)));
    membersBody.append(tr);
  }
  setEmptyState('detail-members-empty', session.members.length === 0, '暂无成员');

  const eventsBody = $('detail-events-body');
  eventsBody.replaceChildren();
  for (const event of detail.events) {
    const tr = document.createElement('tr');
    appendEventCells(tr, event, false);
    eventsBody.append(tr);
  }
  setEmptyState('detail-events-empty', detail.events.length === 0, '暂无计分事件');

  fillFeedTable('detail-feed-body', 'detail-feed-empty', detail.feedEvents, 'session');
  fillVisibilityTable(
    'detail-visibility-body',
    'detail-visibility-empty',
    detail.visibility,
    false,
  );
  fillOutboxTable('detail-outbox-body', 'detail-outbox-empty', detail.outbox, false);
}

function updateUsersPagination() {
  const users = state.users;
  $('users-prev').disabled = users.loading || users.offset === 0;
  $('users-next').disabled = users.loading || !users.hasMore;
  const page = Math.floor(users.offset / users.limit) + 1;
  setText(
    'users-page-info',
    `第 ${page} 页 · 本页 ${users.items.length} 人 · 共 ${users.total} 人`,
  );
}

function renderUsers() {
  const users = state.users;
  setText('users-updated', users.updatedAt ? `更新于 ${formatTime(users.updatedAt)}` : '');
  const body = $('users-body');
  body.replaceChildren();
  for (const user of users.items) {
    const tr = document.createElement('tr');
    tr.append(td(user.nickname));
    tr.append(td(user.id, 'mono'));
    tr.append(
      tdBadge(roleLabels[user.role] || user.role, user.role === 'admin' ? 'warn' : ''),
    );
    tr.append(tdBadge(user.deletedAt ? '已注销' : '正常', user.deletedAt ? 'error' : 'ok'));
    tr.append(td(String(user.totalNum)));
    tr.append(td(formatSigned(user.totalScore)));
    tr.append(td(String(user.activeSessions)));
    tr.append(
      tdSub(
        `${user.voiceReady} / ${user.voiceFailed}`,
        formatBytes(user.voiceBytes),
      ),
    );
    tr.append(td(formatDateTime(user.lastPlayedAt)));
    tr.append(td(formatDateTime(user.createdAt)));
    const actionTd = document.createElement('td');
    actionTd.className = 'cell-actions';
    const viewButton = document.createElement('button');
    viewButton.type = 'button';
    viewButton.className = 'button row-action';
    viewButton.textContent = '查看';
    viewButton.addEventListener('click', () => selectUser(user.id));
    actionTd.append(viewButton);
    if (capabilities.dbWrites && !user.deletedAt) {
      const editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'button row-action';
      editButton.textContent = '改名';
      editButton.addEventListener('click', () =>
        openNicknameEdit(user, async () => {
          await loadUsers();
          if (state.users.selectedId === user.id) await loadUserDetail(user.id, true);
        }),
      );
      actionTd.append(editButton);
    }
    tr.append(actionTd);
    body.append(tr);
  }
  setEmptyState('users-empty', users.items.length === 0, '没有匹配的用户');
  updateUsersPagination();
}

async function loadUsers() {
  if (state.users.loading) return;
  state.users.loading = true;
  const requestToken = csrfToken;
  const params = new URLSearchParams({
    limit: String(state.users.limit),
    offset: String(state.users.offset),
    includeDeleted: state.users.includeDeleted ? '1' : '0',
  });
  if (state.users.search.trim()) params.set('search', state.users.search.trim());
  updateUsersPagination();
  try {
    const result = await api(`/admin/api/users?${params.toString()}`);
    if (csrfToken !== requestToken || !requestToken) return;
    state.users.items = Array.isArray(result.items) ? result.items : [];
    state.users.total = Number.isFinite(result.total) ? result.total : state.users.items.length;
    state.users.hasMore = Boolean(result.hasMore);
    state.users.updatedAt = result.capturedAt ?? '';
    state.users.error = '';
    showError('users-error', '');
    renderUsers();
  } catch (error) {
    if (csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      state.users.error = error.message;
      showError('users-error', error.message);
    }
  } finally {
    state.users.loading = false;
    updateUsersPagination();
  }
}

function selectUser(userId) {
  state.users.selectedId = userId;
  $('user-detail').hidden = false;
  showError('user-detail-error', '');
  void loadUserDetail(userId);
}

async function loadUserDetail(userId, quiet = false) {
  const seq = ++userDetailSeq;
  const requestToken = csrfToken;
  state.users.detailLoading = true;
  if (!quiet) {
    $('user-detail-loading').hidden = false;
    $('user-detail-content').hidden = true;
  }
  try {
    const detail = await api(`/admin/api/users/${encodeURIComponent(userId)}`);
    if (seq !== userDetailSeq || csrfToken !== requestToken || !requestToken) return;
    state.users.detail = detail;
    showError('user-detail-error', '');
    renderUserDetail(detail);
  } catch (error) {
    if (seq !== userDetailSeq || csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      showError('user-detail-error', error.message);
      $('user-detail-content').hidden = false;
    }
  } finally {
    if (seq === userDetailSeq) {
      state.users.detailLoading = false;
      $('user-detail-loading').hidden = true;
      $('user-detail-content').hidden = false;
    }
  }
}

function renderUserDetail(detail) {
  const user = detail.user;
  $('user-detail').hidden = false;
  setText('user-detail-title', user.nickname);
  setText(
    'user-detail-meta',
    `用户 ID ${user.id} · 创建 ${formatDateTime(user.createdAt)} · 更新 ${formatDateTime(user.updatedAt)}${user.deletedAt ? ` · 注销 ${formatDateTime(user.deletedAt)}` : ''}`,
  );
  setBadge(
    'user-detail-role',
    roleLabels[user.role] || user.role,
    user.role === 'admin' ? 'warn' : '',
  );
  $('user-detail-edit').disabled = !capabilities.dbWrites || Boolean(user.deletedAt);
  $('user-detail-edit').title = user.deletedAt
    ? '已注销用户不允许修改'
    : capabilities.dbWrites
      ? '修改用户昵称'
      : '管理台编辑未开启';
  setText('user-total-num', `${user.totalNum} 场`);
  setText('user-total-score', formatSigned(user.totalScore));
  setText('user-active-sessions', `${user.activeSessions} 场`);
  setText('user-last-played', formatDateTime(user.lastPlayedAt));
  setText('user-voice-summary', `${user.voiceReady} / ${user.voiceFailed}`);
  setText('user-voice-bytes', `共 ${formatBytes(user.voiceBytes)}`);
  setText('user-created', formatDateTime(user.createdAt));
  setText('user-updated', formatDateTime(user.updatedAt));
  setText('user-version', user.version);
  setText('user-deleted-at', user.deletedAt ? `注销于 ${formatDateTime(user.deletedAt)}` : '未注销');

  const voiceBody = $('user-voice-body');
  voiceBody.replaceChildren();
  for (const clip of detail.voiceClips) {
    const tr = document.createElement('tr');
    tr.append(td(clip.dialect));
    tr.append(
      tdBadge(clip.status === 'ready' ? 'ready' : clip.status, clip.status === 'ready' ? 'ok' : 'error'),
    );
    tr.append(td(clip.sanitized_name));
    tr.append(td(clip.voice_version));
    tr.append(td(formatBytes(clip.bytes)));
    tr.append(td(formatDateTime(clip.updated_at)));
    tr.append(td(clip.path, 'mono cell-wrap'));
    voiceBody.append(tr);
  }
  setEmptyState('user-voice-empty', detail.voiceClips.length === 0, '暂无语音缓存记录');

  const sessionsBody = $('user-sessions-body');
  sessionsBody.replaceChildren();
  for (const session of detail.sessions) {
    const tr = document.createElement('tr');
    tr.append(tdSub(`${session.roomNo} 号桌`, session.roomLabel));
    tr.append(tdSub(session.sessionName, session.sessionId));
    tr.append(statusBadgeCell(session.status));
    tr.append(
      tdSub(
        `${memberKindLabels[session.memberKind] || session.memberKind} / ${
          memberStateLabels[session.memberState] || session.memberState
        }`,
        session.memberName,
      ),
    );
    tr.append(td(formatSigned(session.memberScore)));
    tr.append(td(session.memberId, 'mono'));
    tr.append(td(session.completionSeq ?? '—', 'mono'));
    tr.append(td(formatDateTime(session.startedAt)));
    tr.append(td(formatDateTime(session.endedAt)));
    tr.append(
      actionCell('查看对局', () => openSession(session.sessionId), session.sessionId),
    );
    sessionsBody.append(tr);
  }
  setEmptyState('user-sessions-empty', detail.sessions.length === 0, '暂无参与场次');
  fillFeedTable('user-feed-body', 'user-feed-empty', detail.feedEvents, 'user');
}

async function loadFlow() {
  if (state.flow.loading) return;
  state.flow.loading = true;
  const requestToken = csrfToken;
  try {
    const result = await api('/admin/api/data-flow?limit=200');
    if (csrfToken !== requestToken || !requestToken) return;
    state.flow.data = result;
    state.flow.updatedAt = result.capturedAt ?? '';
    state.flow.error = '';
    showError('flow-error', '');
    renderFlow(result);
  } catch (error) {
    if (csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      state.flow.error = error.message;
      showError('flow-error', error.message);
    }
  } finally {
    state.flow.loading = false;
  }
}

function renderFlow(data) {
  const stream = data.stream;
  const summary = data.summary;
  setText(
    'flow-updated',
    `更新于 ${formatTime(data.capturedAt)}`,
  );
  const consistent =
    (stream.latestCompletionSeq === null ||
      stream.latestCompletionSeq === stream.lastCompletionSeq) &&
    (stream.latestEventSeq === null || stream.latestEventSeq === stream.lastEventSeq);
  setBadge('flow-state', consistent ? '流状态一致' : '流状态滞后', consistent ? 'ok' : 'warn');
  setText('flow-last-completion-seq', stream.lastCompletionSeq);
  setText('flow-last-event-seq', stream.lastEventSeq);
  setText('flow-latest-completion-seq', stream.latestCompletionSeq ?? '—');
  setText('flow-latest-event-seq', stream.latestEventSeq ?? '—');
  setText('flow-feed-total', `${summary.feedEventsTotal} 条`);
  setText(
    'flow-visibility-total',
    `${summary.visibilityRows} 条 / 隐藏 ${summary.visibilityHidden}`,
  );
  setText('flow-outbox-total', `${summary.outboxTotal} 条`);
  setText('flow-outbox-delivered', `${summary.outboxDelivered} 条`);
  setText('flow-outbox-pending', `${summary.outboxPending} 条`);
  setText('flow-outbox-failed', `${summary.outboxFailed} 条`);
  setText('flow-score-events-total', `${summary.scoreEventsTotal} 条`);

  fillOutboxTable('flow-outbox-body', 'flow-outbox-empty', data.outbox, true);
  fillFeedTable('flow-feed-body', 'flow-feed-empty', data.feedEvents, 'flow');
  fillVisibilityTable('flow-visibility-body', 'flow-visibility-empty', data.visibility, true);
  const eventsBody = $('flow-events-body');
  eventsBody.replaceChildren();
  for (const event of data.recentEvents) {
    const tr = document.createElement('tr');
    appendEventCells(tr, event, true);
    eventsBody.append(tr);
  }
  setEmptyState('flow-events-empty', data.recentEvents.length === 0, '暂无计分事件');
}

function openNicknameEdit(user, afterSave) {
  state.editContext = {
    table: 'users',
    primaryKey: ['id'],
    version: user.version,
    row: { values: { id: user.id, nickname: user.nickname } },
    fields: ['nickname'],
    afterSave,
  };
  setText(
    'edit-pk',
    `主键 id = ${user.id} · 行版本 ${user.version} · 当前昵称 ${user.nickname}`,
  );
  const container = $('edit-fields');
  container.replaceChildren();
  const wrapper = document.createElement('label');
  wrapper.className = 'edit-field';
  const title = document.createElement('span');
  title.textContent = 'nickname';
  wrapper.append(title);
  const input = document.createElement('input');
  input.type = 'text';
  input.value = user.nickname;
  input.dataset.field = 'nickname';
  input.maxLength = 32;
  wrapper.append(input);
  container.append(wrapper);
  showError('edit-error', '');
  $('edit-dialog').showModal();
  setTimeout(() => input.focus(), 0);
}

function drawChart(canvas, series) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const height = 90;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext('2d');
  if (!context) return;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, rect.width, height);
  const left = 4;
  const right = 4;
  const top = 8;
  const bottom = 4;
  const width = rect.width - left - right;
  const chartHeight = height - top - bottom;
  const values = series.flatMap((item) => item.values.filter((value) => Number.isFinite(value)));
  context.strokeStyle = '#e4eae6';
  context.lineWidth = 1;
  for (let i = 0; i <= 2; i += 1) {
    const y = top + (chartHeight * i) / 2;
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(left + width, y);
    context.stroke();
  }
  if (values.length === 0) {
    context.fillStyle = '#8a9891';
    context.font = '12px system-ui, sans-serif';
    context.fillText('等待采样', left + 4, top + chartHeight / 2);
    return;
  }
  const max = Math.max(...values, series[0]?.values.length > 0 ? 1 : 0) || 1;
  const pointCount = Math.max(...series.map((item) => item.values.length), 1);
  for (const item of series) {
    if (item.values.length === 0) continue;
    context.strokeStyle = item.color;
    context.lineWidth = 1.8;
    context.lineJoin = 'round';
    context.lineCap = 'round';
    let drawing = false;
    item.values.forEach((value, index) => {
      const x = pointCount === 1 ? left + width : left + (width * index) / (pointCount - 1);
      if (!Number.isFinite(value)) {
        drawing = false;
        return;
      }
      const y = top + chartHeight - (Math.max(0, Math.min(value, max)) / max) * chartHeight;
      if (!drawing) {
        context.beginPath();
        context.moveTo(x, y);
        drawing = true;
      } else {
        context.lineTo(x, y);
      }
    });
    context.stroke();
  }
}

function kindLabel(kind) {
  if (kind === 'view') return '视图';
  if (kind === 'materialized_view') return '物化视图';
  if (kind === 'partitioned_table') return '分区表';
  return '表';
}

async function loadTables(keepSelection = false) {
  const requestToken = csrfToken;
  try {
    const result = await api('/admin/api/tables');
    if (csrfToken !== requestToken || !requestToken) return;
    state.tables = result.tables;
    capabilities.dbWrites = Boolean(result.dbWrites);
    setText('db-write-state', capabilities.dbWrites ? '编辑已开启' : '只读模式');
    setBadge('db-write-state', capabilities.dbWrites ? '编辑已开启' : '只读模式', capabilities.dbWrites ? 'warn' : '');
    renderTableList();
    if (state.selectedTable) {
      const stillThere = state.tables.find((table) => table.name === state.selectedTable);
      if (stillThere) {
        if (keepSelection) {
          await loadRows();
        } else {
          await selectTable(stillThere.name);
        }
      } else {
        state.selectedTable = null;
        $('db-content').hidden = true;
        $('db-empty').hidden = false;
      }
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.status !== 401) {
      showError('db-error', error.message);
    }
  }
}

function renderTableList() {
  const list = $('table-list');
  list.replaceChildren();
  const needle = state.tableFilter.trim().toLowerCase();
  const tables = state.tables.filter((table) => table.name.toLowerCase().includes(needle));
  if (tables.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = '没有匹配的数据表';
    list.append(empty);
    return;
  }
  for (const table of tables) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'table-entry';
    if (table.name === state.selectedTable) button.classList.add('is-active');
    const name = document.createElement('span');
    name.textContent = table.name;
    const meta = document.createElement('small');
    meta.textContent = `${table.estimatedRows > 0 ? `≈${table.estimatedRows}` : kindLabel(table.kind)}`;
    button.append(name, meta);
    button.addEventListener('click', () => void selectTable(table.name));
    list.append(button);
  }
}

async function selectTable(name) {
  const table = state.tables.find((candidate) => candidate.name === name);
  if (!table) return;
  state.selectedTable = name;
  state.filters = [];
  state.offset = 0;
  state.pageSize = 25;
  $('page-size').value = '25';
  state.sort = table.primaryKey.length
    ? { column: table.primaryKey[0], direction: 'asc' }
    : table.columns.length
      ? { column: table.columns[0].name, direction: 'asc' }
      : null;
  renderTableList();
  showError('db-error', '');
  $('db-empty').hidden = true;
  $('db-content').hidden = false;
  setText('db-table-name', table.name);
  const pk = table.primaryKey.length ? table.primaryKey.join(', ') : '无';
  const total = table.totalBytes === null ? '' : ` · ${formatBytes(table.totalBytes)}`;
  setText(
    'db-table-meta',
    `${kindLabel(table.kind)} · 估算 ${table.estimatedRows} 行${total} · 主键 ${pk} · ${table.columns.length} 列`,
  );
  if (table.canUpdate) {
    setBadge('db-table-mode', `可修改：${table.writableFields.join('、')}`, 'warn');
  } else {
    setBadge('db-table-mode', '只读', '');
  }
  populateColumnSelect($('filter-column'), table.columns);
  populateColumnSelect($('sort-column'), table.columns);
  if (state.sort) $('sort-column').value = state.sort.column;
  $('sort-direction').value = state.sort?.direction ?? 'asc';
  renderFilterChips();
  await loadRows();
}

function populateColumnSelect(select, columns) {
  select.replaceChildren();
  for (const column of columns) {
    const option = document.createElement('option');
    option.value = column.name;
    option.textContent = `${column.name} · ${column.dataType}`;
    select.append(option);
  }
}

const operatorLabels = {
  eq: '=',
  neq: '≠',
  contains: '包含',
  startsWith: '开头是',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  isNull: '为空',
  notNull: '非空',
};

function renderFilterChips() {
  const container = $('filter-chips');
  container.replaceChildren();
  for (const [index, filter] of state.filters.entries()) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent =
      filter.op === 'isNull' || filter.op === 'notNull'
        ? `${filter.column} ${operatorLabels[filter.op]}`
        : `${filter.column} ${operatorLabels[filter.op]} ${filter.value}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除筛选');
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.filters.splice(index, 1);
      state.offset = 0;
      renderFilterChips();
      void loadRows();
    });
    chip.append(label, remove);
    container.append(chip);
  }
}

function addFilter() {
  const column = $('filter-column').value;
  const op = $('filter-op').value;
  const value = $('filter-value').value;
  if (!column || !op) return;
  if (state.filters.length >= 8) {
    showError('db-error', '最多添加 8 个筛选条件');
    return;
  }
  const filter = op === 'isNull' || op === 'notNull' ? { column, op } : { column, op, value };
  state.filters.push(filter);
  state.offset = 0;
  $('filter-value').value = '';
  showError('db-error', '');
  renderFilterChips();
  void loadRows();
}

function updateSortFromControls() {
  const column = $('sort-column').value;
  if (!column) return;
  state.sort = { column, direction: $('sort-direction').value === 'desc' ? 'desc' : 'asc' };
}

async function loadRows() {
  const table = state.tables.find((candidate) => candidate.name === state.selectedTable);
  if (!table) return;
  const requestToken = csrfToken;
  const seq = ++state.querySeq;
  state.loadingRows = true;
  $('db-loading').hidden = false;
  $('prev-page').disabled = true;
  $('next-page').disabled = true;
  showError('db-error', '');
  try {
    const result = await api(`/admin/api/tables/${encodeURIComponent(table.name)}/query`, {
      method: 'POST',
      body: {
        pageSize: state.pageSize,
        offset: state.offset,
        ...(state.sort ? { sort: state.sort } : {}),
        filters: state.filters,
      },
    });
    if (seq !== state.querySeq || csrfToken !== requestToken || !requestToken) return;
    renderRows(result, table);
  } catch (error) {
    if (seq !== state.querySeq || csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      showError('db-error', error.message);
    }
  } finally {
    if (seq === state.querySeq) {
      state.loadingRows = false;
      $('db-loading').hidden = true;
      updatePagination();
    }
  }
}

function formatCellText(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function renderRows(result, table) {
  const head = $('rows-head');
  head.replaceChildren();
  const headRow = document.createElement('tr');
  const numberTh = document.createElement('th');
  numberTh.textContent = '#';
  headRow.append(numberTh);
  for (const column of result.columns) {
    const th = document.createElement('th');
    th.textContent = column.name;
    th.title = column.dataType;
    headRow.append(th);
  }
  if (table.canUpdate) {
    const actionTh = document.createElement('th');
    actionTh.textContent = '操作';
    headRow.append(actionTh);
  }
  head.append(headRow);

  const body = $('rows-body');
  body.replaceChildren();
  if (result.rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = result.columns.length + 1 + (table.canUpdate ? 1 : 0);
    td.className = 'empty-state';
    td.textContent = '没有匹配的数据';
    tr.append(td);
    body.append(tr);
  }
  result.rows.forEach((row, index) => {
    const tr = document.createElement('tr');
    const numberTd = document.createElement('td');
    numberTd.className = 'row-number';
    numberTd.textContent = String(result.offset + index + 1);
    tr.append(numberTd);
    for (const column of result.columns) {
      const value = row.values[column.name];
      const td = document.createElement('td');
      if (value === null) td.classList.add('cell-null');
      else if (typeof value === 'object') td.classList.add('cell-object');
      const text = formatCellText(value);
      td.textContent = text;
      if (text.length <= 2000) td.title = text;
      tr.append(td);
    }
    if (table.canUpdate) {
      const actionTd = document.createElement('td');
      actionTd.className = 'cell-action';
      if (row.version) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'button row-edit';
        edit.textContent = '编辑';
        edit.addEventListener('click', () => openEdit(table, row, result));
        actionTd.append(edit);
      } else {
        actionTd.textContent = '—';
      }
      tr.append(actionTd);
    }
    body.append(tr);
  });
  state.lastResult = result;
  state.offset = result.offset;
  updatePagination();
}

function updatePagination() {
  const table = state.tables.find((candidate) => candidate.name === state.selectedTable);
  const result = state.lastResult;
  if (!table || !result) {
    $('prev-page').disabled = true;
    $('next-page').disabled = true;
    return;
  }
  $('prev-page').disabled = state.loadingRows || result.offset === 0;
  $('next-page').disabled =
    state.loadingRows || !result.hasMore || result.offset + result.pageSize > 10_000;
  const page = Math.floor(result.offset / result.pageSize) + 1;
  setText(
    'page-info',
    `第 ${page} 页 · 本页 ${result.rows.length} 行 · 估算共 ${result.estimatedRows} 行`,
  );
}

function openEdit(table, row, result) {
  if (!table.canUpdate || !row.version) return;
  if (table.name !== 'users') return;
  const fields = table.writableFields;
  const pk = table.primaryKey;
  if (pk.length !== 1 || pk[0] !== 'id') return;
  state.editContext = {
    table: table.name,
    primaryKey: pk,
    version: row.version,
    row,
    fields,
  };
  setText('edit-pk', `主键 ${pk[0]} = ${row.values[pk[0]]} · 行版本 ${row.version}`);
  const container = $('edit-fields');
  container.replaceChildren();
  for (const field of fields) {
    const original = row.values[field];
    const wrapper = document.createElement('label');
    wrapper.className = 'edit-field';
    const title = document.createElement('span');
    title.textContent = field;
    wrapper.append(title);
    const input = document.createElement('input');
    input.type = 'text';
    input.value = original === null || original === undefined ? '' : String(original);
    input.dataset.field = field;
    input.maxLength = field === 'nickname' ? 32 : 64;
    wrapper.append(input);
    container.append(wrapper);
  }
  showError('edit-error', '');
  $('edit-dialog').showModal();
  const firstInput = container.querySelector('input');
  if (firstInput) setTimeout(() => firstInput.focus(), 0);
}

function closeEdit() {
  if ($('edit-dialog').open) $('edit-dialog').close();
  state.editContext = null;
  showError('edit-error', '');
}

async function saveEdit() {
  const context = state.editContext;
  if (!context) return;
  const changes = {};
  for (const field of context.fields) {
    const input = $('edit-fields').querySelector(`input[data-field="${field}"]`);
    if (!input) continue;
    const original = context.row.values[field];
    if (input.value !== original) changes[field] = input.value;
  }
  if (Object.keys(changes).length === 0) {
    showError('edit-error', '没有字段发生变化');
    return;
  }
  if (context.primaryKey.length !== 1 || context.primaryKey[0] !== 'id') {
    showError('edit-error', '该表尚未提供受控编辑适配器');
    return;
  }
  $('edit-save').disabled = true;
  showError('edit-error', '');
  try {
    await api(`/admin/api/tables/${encodeURIComponent(context.table)}/update`, {
      method: 'POST',
      body: {
        pk: { id: String(context.row.values.id) },
        version: context.version,
        changes,
      },
    });
    const afterSave = context.afterSave;
    closeEdit();
    if (typeof afterSave === 'function') await afterSave();
    else await loadRows();
  } catch (error) {
    if (error instanceof ApiFailure && error.status !== 401) {
      showError(
        'edit-error',
        error.status === 409 ? `${error.message}。当前编辑内容未提交。` : error.message,
      );
    }
  } finally {
    $('edit-save').disabled = false;
  }
}

async function loadAudit() {
  const requestToken = csrfToken;
  try {
    const result = await api('/admin/api/audit?limit=50');
    if (csrfToken !== requestToken || !requestToken) return;
    const body = $('audit-body');
    body.replaceChildren();
    const items = result.items ?? [];
    $('audit-empty').hidden = items.length > 0;
    for (const item of items) {
      const tr = document.createElement('tr');
      const values = [
        formatDateTime(item.occurredAt),
        item.actor,
        item.action === 'update' ? '修改' : item.action,
        item.tableName,
        JSON.stringify(item.rowKey),
        item.changedColumns.join(', '),
      ];
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      body.append(tr);
    }
  } catch (error) {
    if (error instanceof ApiFailure && error.status !== 401) {
      showError('global-error', error.message);
    }
  }
}

const logCategoryLabels = {
  connection: '连接',
  auth: '认证',
  session: '会话',
  request: '请求',
  protocol: '协议',
};

const logEventLabels = {
  connect: '建立连接',
  disconnect: '断开连接',
  auth: '身份认证',
  logOff: '退出登录',
  request: '业务请求',
  protocol: '协议校验',
  frame_limit: '帧超限',
};

const logOutcomeLabels = {
  success: { text: '成功', kind: 'ok' },
  rejected: { text: '被拒', kind: 'error' },
  info: { text: '信息', kind: '' },
};

function formatLogTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toLocaleString('zh-CN', { hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

async function loadLogs() {
  if (state.logs.loading) return;
  state.logs.loading = true;
  const requestToken = csrfToken;
  try {
    const result = await api('/admin/api/connection-logs?limit=500');
    if (csrfToken !== requestToken || !requestToken) return;
    state.logs.available = Boolean(result?.available);
    state.logs.capturedAt = typeof result?.capturedAt === 'string' ? result.capturedAt : '';
    state.logs.capacity = Number.isFinite(result?.capacity) ? result.capacity : 0;
    state.logs.totalRecorded = Number.isFinite(result?.totalRecorded)
      ? result.totalRecorded
      : 0;
    state.logs.entries = Array.isArray(result?.entries) ? result.entries : [];
    state.logs.error = state.logs.available
      ? ''
      : result?.reason === 'api_logs_invalid'
        ? '连接日志数据格式无效'
        : '暂时无法从 API 进程读取连接日志';
    renderLogs();
  } catch (error) {
    if (csrfToken !== requestToken || !requestToken) return;
    if (error instanceof ApiFailure && error.status !== 401) {
      state.logs.available = false;
      state.logs.entries = [];
      state.logs.error = error.message;
      renderLogs();
    }
  } finally {
    state.logs.loading = false;
  }
}

function renderLogs() {
  const logs = state.logs;
  showError('logs-error', logs.error);
  setText('logs-updated', logs.capturedAt ? `更新于 ${formatTime(logs.capturedAt)}` : '');
  const keyword = logs.keyword.trim().toLowerCase();
  const entries = logs.entries.filter((entry) => {
    if (logs.category !== 'all' && entry.category !== logs.category) return false;
    if (logs.outcome !== 'all' && entry.outcome !== logs.outcome) return false;
    if (!keyword) return true;
    const haystack = [
      entry.userId,
      entry.nickname,
      entry.ip,
      entry.path,
      entry.message,
      entry.event,
      entry.category,
      entry.code === null || entry.code === undefined ? '' : String(entry.code),
    ]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase();
    return haystack.includes(keyword);
  });
  const summaryParts = [];
  if (logs.available) {
    summaryParts.push(`已记录 ${logs.totalRecorded} 条`);
    summaryParts.push(`保留最近 ${logs.capacity} 条`);
  }
  summaryParts.push(`当前显示 ${entries.length} 条`);
  setText('logs-summary', summaryParts.join(' · '));

  const body = $('logs-body');
  body.replaceChildren();
  for (const entry of entries) {
    const tr = document.createElement('tr');

    const timeTd = document.createElement('td');
    timeTd.textContent = formatLogTime(entry.occurredAt);
    tr.append(timeTd);

    const categoryTd = document.createElement('td');
    categoryTd.textContent = logCategoryLabels[entry.category] || entry.category || '—';
    tr.append(categoryTd);

    const eventTd = document.createElement('td');
    eventTd.textContent = logEventLabels[entry.event] || entry.event || '—';
    tr.append(eventTd);

    const outcomeTd = document.createElement('td');
    const outcome = logOutcomeLabels[entry.outcome] || {
      text: entry.outcome || '—',
      kind: '',
    };
    const badge = document.createElement('span');
    badge.className = `badge${outcome.kind ? ` ${outcome.kind}` : ''}`;
    badge.textContent = outcome.text;
    outcomeTd.append(badge);
    tr.append(outcomeTd);

    const userTd = document.createElement('td');
    userTd.textContent = entry.userId
      ? entry.nickname
        ? `${entry.nickname}（${entry.userId}）`
        : entry.userId
      : '—';
    if (entry.userId) userTd.title = entry.userId;
    tr.append(userTd);

    const ipTd = document.createElement('td');
    ipTd.textContent = entry.ip || '—';
    if (entry.ip) ipTd.title = entry.ip;
    tr.append(ipTd);

    const pathTd = document.createElement('td');
    pathTd.textContent = entry.path || '—';
    if (entry.path) pathTd.title = entry.path;
    tr.append(pathTd);

    const codeTd = document.createElement('td');
    codeTd.textContent =
      entry.code === null || entry.code === undefined ? '—' : String(entry.code);
    tr.append(codeTd);

    const messageTd = document.createElement('td');
    messageTd.className = 'cell-log-message';
    messageTd.textContent = entry.message || '—';
    tr.append(messageTd);

    body.append(tr);
  }
  const empty = $('logs-empty');
  empty.hidden = entries.length > 0 || Boolean(logs.error);
  if (!empty.hidden) {
    empty.textContent = logs.entries.length > 0 ? '没有匹配的日志' : '暂无连接日志';
  }
}

function bindEvents() {
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('login-error', '');
    $('login-submit').disabled = true;
    try {
      const session = await api('/admin/api/login', {
        method: 'POST',
        body: {
          username: $('login-username').value,
          password: $('login-password').value,
        },
      });
      $('login-password').value = '';
      enterApp(session);
    } catch (error) {
      if (error instanceof ApiFailure) {
        if (error.status === 0) showError('login-error', error.message);
        else showError('login-error', error.message);
      }
    } finally {
      $('login-submit').disabled = false;
    }
  });

  for (const button of document.querySelectorAll('.tab')) {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
  }

  $('logout-button').addEventListener('click', async () => {
    try {
      await api('/admin/api/logout', { method: 'POST', body: {} });
      showLogin();
    } catch (error) {
      if (error instanceof ApiFailure && error.status !== 401) {
        showError('global-error', `退出失败：${error.message}`);
      }
    }
  });

  $('refresh-button').addEventListener('click', () => {
    if (state.activeTab === 'overview') void loadOverview();
    else if (state.activeTab === 'sessions') void loadSessions();
    else if (state.activeTab === 'users') {
      void loadUsers();
      if (state.users.selectedId) void loadUserDetail(state.users.selectedId, true);
    }
    else if (state.activeTab === 'flow') void loadFlow();
    else if (state.activeTab === 'logs') void loadLogs();
    else if (state.activeTab === 'database') void loadTables(true);
    else void loadAudit();
  });

  const applySessionFilters = () => {
    state.sessions.filters = {
      roomNo: $('sessions-room').value,
      userId: $('sessions-user').value,
      search: $('sessions-search').value,
      limit: Number($('sessions-limit').value) || 20,
    };
    state.sessions.history = [];
    state.sessions.nextBeforeCompletionSeq = null;
    state.sessions.hasMore = false;
    showError('sessions-error', '');
    void loadSessions();
  };
  $('sessions-apply').addEventListener('click', applySessionFilters);
  $('sessions-room').addEventListener('change', applySessionFilters);
  $('sessions-user').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') applySessionFilters();
  });
  $('sessions-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') applySessionFilters();
  });
  $('sessions-reset').addEventListener('click', () => {
    $('sessions-room').value = '';
    $('sessions-user').value = '';
    $('sessions-search').value = '';
    $('sessions-limit').value = '20';
    applySessionFilters();
  });
  $('sessions-more').addEventListener('click', () => void loadSessions(true));
  $('session-detail-refresh').addEventListener('click', () => {
    if (state.sessions.selectedId) void loadSessionDetail(state.sessions.selectedId);
  });
  $('session-detail-close').addEventListener('click', () => {
    state.sessions.selectedId = null;
    state.sessions.detail = null;
    sessionDetailSeq += 1;
    $('session-detail').hidden = true;
  });

  const applyUserFilters = () => {
    state.users.search = $('users-search').value;
    state.users.includeDeleted = $('users-include-deleted').checked;
    state.users.limit = Number($('users-page-size').value) || 25;
    state.users.offset = 0;
    showError('users-error', '');
    void loadUsers();
  };
  $('users-apply').addEventListener('click', applyUserFilters);
  $('users-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') applyUserFilters();
  });
  $('users-include-deleted').addEventListener('change', applyUserFilters);
  $('users-page-size').addEventListener('change', applyUserFilters);
  $('users-prev').addEventListener('click', () => {
    if (state.users.loading || state.users.offset === 0) return;
    state.users.offset = Math.max(0, state.users.offset - state.users.limit);
    void loadUsers();
  });
  $('users-next').addEventListener('click', () => {
    if (state.users.loading || !state.users.hasMore) return;
    state.users.offset += state.users.limit;
    void loadUsers();
  });
  $('user-detail-close').addEventListener('click', () => {
    state.users.selectedId = null;
    state.users.detail = null;
    userDetailSeq += 1;
    $('user-detail').hidden = true;
  });
  $('user-detail-edit').addEventListener('click', () => {
    const detail = state.users.detail;
    if (!detail?.user) return;
    if (!capabilities.dbWrites || detail.user.deletedAt) return;
    openNicknameEdit(detail.user, async () => {
      await loadUsers();
      if (state.users.selectedId === detail.user.id) await loadUserDetail(detail.user.id, true);
    });
  });

  $('logs-category').addEventListener('change', (event) => {
    state.logs.category = event.target.value;
    renderLogs();
  });
  $('logs-outcome').addEventListener('change', (event) => {
    state.logs.outcome = event.target.value;
    renderLogs();
  });
  $('logs-keyword').addEventListener('input', (event) => {
    state.logs.keyword = event.target.value;
    renderLogs();
  });

  $('table-search').addEventListener('input', (event) => {
    state.tableFilter = event.target.value;
    renderTableList();
  });
  $('add-filter').addEventListener('click', addFilter);
  $('apply-query').addEventListener('click', () => {
    updateSortFromControls();
    state.pageSize = Number($('page-size').value) || 25;
    state.offset = 0;
    void loadRows();
  });
  $('prev-page').addEventListener('click', () => {
    if (state.loadingRows) return;
    state.offset = Math.max(0, state.offset - state.pageSize);
    void loadRows();
  });
  $('next-page').addEventListener('click', () => {
    if (state.loadingRows || !state.lastResult?.hasMore) return;
    state.offset += state.pageSize;
    void loadRows();
  });

  $('edit-close').addEventListener('click', closeEdit);
  $('edit-cancel').addEventListener('click', closeEdit);
  $('edit-save').addEventListener('click', () => void saveEdit());
  $('edit-dialog').addEventListener('close', () => {
    state.editContext = null;
    showError('edit-error', '');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshActiveTabForPoll();
    }
  });
}

function refreshActiveTabForPoll() {
  if (state.activeTab === 'overview') void loadOverview();
  else if (state.activeTab === 'logs') void loadLogs();
  else if (state.activeTab === 'sessions') void loadSessions();
  else if (state.activeTab === 'flow') void loadFlow();
}

async function initialize() {
  bindEvents();
  pollTimer = window.setInterval(() => {
    if (
      document.visibilityState === 'visible' &&
      !$('app-view').hidden
    ) {
      refreshActiveTabForPoll();
    }
  }, 5000);
  try {
    const session = await api('/admin/api/session', { skipAuthRedirect: true });
    enterApp(session);
  } catch (error) {
    showLogin(error instanceof ApiFailure && error.status !== 401 ? error.message : '');
  }
}

void initialize();
