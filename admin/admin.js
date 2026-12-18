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

const state = {
  activeTab: 'overview',
  overviewLoading: false,
  lastMetricsAt: '',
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
  for (const id of [
    'rows-head',
    'rows-body',
    'cache-table',
    'audit-body',
    'table-list',
    'edit-fields',
    'online-users-table',
    'logs-body',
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
  ]) {
    setText(id, '');
  }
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
  ]) {
    setText(id, '—');
  }
  $('online-users-table')?.replaceChildren();
  $('online-users-empty').hidden = true;
  for (const id of ['host-state', 'network-state', 'api-state', 'pg-state', 'online-state', 'cache-state']) {
    setBadge(id, '读取中', '');
  }
  $('cpu-bar').style.width = '0%';
  $('cpu-bar-label').textContent = '—';
  $('metrics-updated').textContent = '';
  drawChart($('cpu-chart'), []);
  drawChart($('network-chart'), []);
}

function switchTab(tab) {
  state.activeTab = tab;
  for (const button of document.querySelectorAll('.tab')) {
    button.classList.toggle('is-active', button.dataset.tab === tab);
  }
  for (const name of ['overview', 'logs', 'database', 'audit']) {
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
  }
}

function loadCurrentTab() {
  if (state.activeTab === 'overview') void loadOverview();
  else if (state.activeTab === 'logs') void loadLogs();
  else if (state.activeTab === 'database') void loadTables(true);
  else void loadAudit();
}

async function loadOverview() {
  if (state.overviewLoading) return;
  state.overviewLoading = true;
  const requestToken = csrfToken;
  try {
    const [metricsResult, cacheResult] = await Promise.allSettled([
      api('/admin/api/metrics'),
      api('/admin/api/voice-cache'),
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
  setText('metrics-updated', `更新于 ${formatTime(metrics.capturedAt)}`);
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
    if (field !== 'nickname') {
      const nullLabel = document.createElement('span');
      nullLabel.className = 'null-toggle';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.nullField = field;
      checkbox.checked = original === null;
      checkbox.addEventListener('change', () => {
        input.disabled = checkbox.checked;
        if (checkbox.checked) input.value = '';
      });
      input.disabled = checkbox.checked;
      const text = document.createElement('span');
      text.textContent = '设为 NULL';
      nullLabel.append(checkbox, text);
      wrapper.append(nullLabel);
    }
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
    const nullToggle = $('edit-fields').querySelector(`input[data-null-field="${field}"]`);
    if (!input) continue;
    const original = context.row.values[field];
    let desired;
    if (nullToggle) {
      if (nullToggle.checked) desired = null;
      else desired = input.value === '' ? null : input.value;
    } else {
      desired = input.value;
    }
    if (desired !== original) changes[field] = desired;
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
    closeEdit();
    await loadRows();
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
    else if (state.activeTab === 'logs') void loadLogs();
    else if (state.activeTab === 'database') void loadTables(true);
    else void loadAudit();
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
      if (state.activeTab === 'overview') void loadOverview();
      else if (state.activeTab === 'logs') void loadLogs();
    }
  });
}

async function initialize() {
  bindEvents();
  pollTimer = window.setInterval(() => {
    if (
      document.visibilityState === 'visible' &&
      !$('app-view').hidden &&
      (state.activeTab === 'overview' || state.activeTab === 'logs')
    ) {
      if (state.activeTab === 'overview') void loadOverview();
      else void loadLogs();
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
