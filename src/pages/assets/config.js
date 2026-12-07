(function () {
  'use strict';

  var api = window.aicode;
  var STATE_TEXT = { running: '运行中', starting: '启动中', stopped: '已停止', error: '异常' };
  var status = null;
  var timer = 0;
  var busy = false;

  function $(id) { return document.getElementById(id); }

  function message(error) {
    return error && error.message ? error.message : String(error);
  }

  function setBusy(value) {
    busy = value;
    ['start', 'stop', 'restart', 'refresh', 'save', 'sync'].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = value;
    });
  }

  function setBadge(state) {
    var el = $('state');
    el.textContent = STATE_TEXT[state] || state || '未知';
    el.className = 'badge' + (state === 'running' ? ' running' : state === 'error' ? ' error' : state === 'starting' ? ' busy' : '');
  }

  function renderModels(models) {
    var box = $('models');
    box.textContent = '';
    if (!models || !models.length) {
      var empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = '尚未获取到模型';
      box.appendChild(empty);
      return;
    }
    models.forEach(function (id) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = id;
      box.appendChild(chip);
    });
  }

  function renderLog(text) {
    var el = $('log');
    var nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
    el.textContent = text || '（暂无日志）';
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }

  function apply(s) {
    status = s;
    setBadge(s.state);
    $('summary').textContent = [
      s.baseUrl,
      s.observedUrl ? '宿主请求 ' + s.observedUrl : '',
      '模型 ' + (s.modelCount || 0),
      s.transport ? '传输 ' + s.transport : '传输未知',
      'Node ' + s.node,
      s.pid ? 'pid ' + s.pid : ''
    ].filter(Boolean).join(' · ');

    var warnings = [];
    if (!s.nodeOk) warnings.push('容器内 Node ' + s.node + ' 版本过低，网关需要 Node 20 及以上。');
    if (!s.entryExists) warnings.push('缺少 dist/gateway.cjs，插件包不完整，请重新构建或重装。');
    if (s.providerMissing) {
      warnings.push('提供商条目已被删除，运行时无法重建：请到「设置 → 插件」把本插件停用再启用（或重新安装），宿主会按清单重新注册。');
    }
    if (s.running && s.pendingRestart) {
      warnings.push('端口、上游地址、代理或上游 Key 已保存，重启网关后生效。');
    }
    if (s.hasUpstreamKey && s.activeUpstream === s.freeUpstream) {
      warnings.push('已配置上游 Key，但上游地址仍是免费通道。请把「上游 API 地址」改为 https://opencode.ai/zen/v1 并重启网关，否则 Key 不会生效。');
    }
    if (s.running && !s.addressMatches) {
      warnings.push('当前监听端口 ' + s.port + '，与清单登记的 ' + s.manifestPort + ' 不同。请到「设置 → 提供商 → OpenCode 免费网关」把 Base URL 改成 ' + s.baseUrl + '；宿主第一次请求到达后，这里会自动收起。');
    }
    if (s.running && s.transport === 'fetch') {
      warnings.push('当前是普通 fetch 传输，免费模型大概率返回 429。请先在下方「依赖」里安装 wreq-js，再重启网关。');
    }
    if (s.lastError) warnings.push(s.lastError);
    var warning = $('warning');
    if (warnings.length) {
      warning.hidden = false;
      warning.textContent = warnings.join('\n');
    } else {
      warning.hidden = true;
      warning.textContent = '';
    }

    $('modelCount').textContent = s.running ? '（' + s.modelCount + '）' : '（未运行）';
    $('transport').textContent = s.transport ? '传输 ' + s.transport : '';
    renderModels(s.models);
    renderLog(s.logTail);

    if (document.activeElement !== $('proxy')) $('proxy').value = s.proxy || '';
    if (document.activeElement !== $('upstream')) $('upstream').value = s.upstream || '';
    if (document.activeElement !== $('port')) $('port').value = String(s.configuredPort);
    if (document.activeElement !== $('autoStart')) $('autoStart').checked = s.autoStart !== false;
    $('keyBadge').textContent = s.hasUpstreamKey ? '· 已配置' : '';

    $('start').disabled = busy || s.running;
    $('stop').disabled = busy || !s.running;
    $('restart').disabled = busy;
  }

  async function refresh() {
    try {
      var s = await api.invoke('ui.status', {});
      apply(s);
    } catch (error) {
      $('summary').textContent = '读取状态失败：' + message(error);
    }
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    var fast = status && (status.state === 'starting');
    timer = window.setTimeout(tick, fast ? 1000 : 2500);
  }

  async function tick() {
    if (!document.hidden) await refresh();
    schedule();
  }

  async function act(handler) {
    setBusy(true);
    try {
      var result = await api.invoke(handler, {});
      if (result && result.ok === false) $('summary').textContent = '操作失败：' + result.error;
      else if (result && result.status) apply(result.status);
    } catch (error) {
      $('summary').textContent = '操作失败：' + message(error);
    } finally {
      setBusy(false);
      await refresh();
      schedule();
    }
  }

  async function save() {
    setBusy(true);
    var hint = $('saveHint');
    try {
      var result = await api.invoke('ui.save', {
        autoStart: $('autoStart').checked,
        port: $('port').value,
        upstream: $('upstream').value,
        upstreamKey: $('upstreamKey').value,
        clearUpstreamKey: $('clearUpstreamKey').checked,
        proxy: $('proxy').value
      });
      if (result && result.ok === false) {
        hint.textContent = '保存失败：' + result.error;
      } else {
        hint.textContent = result && result.restartRequired ? '已保存，重启网关后生效' : '已保存';
        $('upstreamKey').value = '';
        $('clearUpstreamKey').checked = false;
        if (result && result.status) apply(result.status);
      }
    } catch (error) {
      hint.textContent = '保存失败：' + message(error);
    } finally {
      setBusy(false);
      window.setTimeout(function () { hint.textContent = ''; }, 4000);
    }
  }

  async function copyAddress() {
    var url = status && status.baseUrl;
    if (!url) return;
    var button = $('copy');
    var label = button.textContent;
    try {
      if (api.clipboard && typeof api.clipboard.write === 'function') await api.clipboard.write(url);
      else if (navigator.clipboard) await navigator.clipboard.writeText(url);
      else throw new Error('剪贴板不可用');
      button.textContent = '已复制';
    } catch (error) {
      button.textContent = '复制失败';
    }
    window.setTimeout(function () { button.textContent = label; }, 1800);
  }

  async function syncModels() {
    setBusy(true);
    var hint = $('modelHint');
    hint.textContent = '正在同步…';
    try {
      var result = await api.invoke('ui.models', {});
      hint.textContent = '共 ' + (result.total || 0) + ' 个模型，新增 ' + (result.added || 0) + ' 个';
    } catch (error) {
      hint.textContent = '同步失败：' + message(error);
    } finally {
      setBusy(false);
      await refresh();
      window.setTimeout(function () { hint.textContent = ''; }, 5000);
    }
  }

  function renderDeps(d) {
    var state = $('depState');
    var detail = $('depDetail');
    var output = $('depOutput');
    var npmText = d.npm ? ('npm ' + d.npm) : 'npm 不可用';
    var base = 'Node ' + d.node + ' · ' + d.platform + '/' + d.arch + ' · ' + npmText;

    if (!d.wreqResolved) {
      state.textContent = '未安装';
      state.className = 'badge busy';
      detail.textContent = base;
      output.hidden = false;
      output.textContent = d.wreqError || '找不到 wreq-js';
    } else if (d.wreqError) {
      state.textContent = '加载失败';
      state.className = 'badge error';
      detail.textContent = base + ' · ' + d.wreqResolved;
      output.hidden = false;
      output.textContent = d.wreqError;
    } else {
      state.textContent = '已就绪';
      state.className = 'badge running';
      detail.textContent = (d.wreqVersion ? 'wreq-js v' + d.wreqVersion + ' · ' : '') + base;
      output.hidden = true;
      output.textContent = '';
    }
    if (!d.npm) $('depHint').textContent = d.npmError || '容器内没有 npm';
  }

  var depTimer = 0;

  function renderInstall(st) {
    var button = $('depInstall');
    var hint = $('depHint');
    if (st.running) {
      button.disabled = true;
      $('depOutput').hidden = false;
      $('depOutput').textContent = st.output || '正在启动 npm…';
      hint.textContent = '安装中' + (st.registry ? '（' + st.registry.replace('https://', '') + '）' : '') + '…';
      return;
    }
    button.disabled = false;
    if (st.done) {
      if (st.output) {
        $('depOutput').hidden = false;
        $('depOutput').textContent = st.output;
      }
      hint.textContent = st.ok ? '安装完成，重启网关后生效' : '安装失败，上方是 npm 输出';
    }
  }

  function pollInstall() {
    if (depTimer) return;
    depTimer = window.setInterval(async function () {
      try {
        var st = await api.invoke('ui.installStatus', {});
        renderInstall(st);
        if (!st.running) {
          window.clearInterval(depTimer);
          depTimer = 0;
          await loadDeps();
        }
      } catch (error) {
        window.clearInterval(depTimer);
        depTimer = 0;
        $('depHint').textContent = '读取安装状态失败：' + message(error);
      }
    }, 2000);
  }

  async function loadDeps() {
    try {
      renderDeps(await api.invoke('ui.deps', {}));
    } catch (error) {
      $('depState').textContent = '检测失败';
      $('depState').className = 'badge error';
      $('depDetail').textContent = message(error);
    }
    try {
      var st = await api.invoke('ui.installStatus', {});
      renderInstall(st);
      if (st.running) pollInstall();
    } catch (error) {
      /* older runtime without the install handlers */
    }
  }

  async function installDeps() {
    try {
      var st = await api.invoke('ui.installStart', {});
      renderInstall(st);
      if (st.running) pollInstall();
    } catch (error) {
      $('depHint').textContent = '启动安装失败：' + message(error);
    }
  }

  function bind(id, handler) {
    var el = $(id);
    if (el) el.addEventListener('click', handler);
  }

  if (!api) {
    $('summary').textContent = '页面桥不可用：请从 AiCode 的插件入口打开此页。';
    return;
  }

  bind('start', function () { void act('ui.start'); });
  bind('stop', function () { void act('ui.stop'); });
  bind('restart', function () { void act('ui.restart'); });
  bind('refresh', function () { void refresh(); });
  bind('copy', function () { void copyAddress(); });
  bind('depRefresh', function () { void loadDeps(); });
  bind('depInstall', function () { void installDeps(); });
  bind('save', function () { void save(); });
  bind('sync', function () { void syncModels(); });

  void loadDeps();
  void tick();
})();
