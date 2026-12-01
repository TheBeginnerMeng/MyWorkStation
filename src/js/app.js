/* ============================================================
   app.js — 应用外壳：导航 / 视图路由 / 全局快捷键 / 主题 / 数据管理
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;
  var UI = global.OpsDesk.UI;

  var VIEWS = [
    { key: 'dashboard', label: '工作台总览', icon: '◈', shortcut: '1' },
    { key: 'tasks', label: '日程与任务', icon: '▤', shortcut: '2' },
    { key: 'incidents', label: '生产问题排查', icon: '⚠', shortcut: '3' },
    { key: 'timelog', label: '时间流水账', icon: '◷', shortcut: '4' },
    { key: 'releases', label: '版本投产', icon: '⧉', shortcut: '5' },
    { key: 'queries', label: '取数登记', icon: '⊞', shortcut: '6' },
    { key: 'briefing', label: '晨会汇报', icon: '✦', shortcut: '7' },
    { key: 'vault', label: '账号密码箱', icon: '🔑', shortcut: '8' },
  ];

  var activeView = 'dashboard';
  var els = {};

  /* ---------------- 主题 ---------------- */

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    var btn = els.themeBtn;
    if (btn) {
      btn.textContent = theme === 'dark' ? '☾' : '☀';
      btn.title = theme === 'dark' ? '切换到浅色模式 (⌘/Ctrl + Shift + L)' : '切换到深色模式 (⌘/Ctrl + Shift + L)';
    }
  }

  function toggleTheme() {
    var next = Store.state.settings.theme === 'dark' ? 'light' : 'dark';
    Store.mutate(function (s) {
      s.settings.theme = next;
    }, 'theme');
    applyTheme(next);
    U.toast('已切换到' + (next === 'dark' ? '深色' : '浅色') + '模式', 'success', 1400);
  }

  /* ---------------- 视图渲染 ---------------- */

  var RENDERERS = {
    dashboard: function (root) { global.OpsDesk.Dashboard.render(root); },
    tasks: function (root) { global.OpsDesk.Tasks.render(root); },
    incidents: function (root) { global.OpsDesk.Incidents.render(root); },
    timelog: function (root) { global.OpsDesk.TimeLog.render(root); },
    releases: function (root) { global.OpsDesk.Releases.render(root); },
    queries: function (root) { global.OpsDesk.Queries.render(root); },
    briefing: function (root) { global.OpsDesk.Briefing.render(root); },
    vault: function (root) { global.OpsDesk.Vault.render(root); },
  };

  function go(view) {
    if (!RENDERERS[view]) view = 'dashboard';
    activeView = view;
    Store.mutate(function (s) {
      s.settings.activeView = view;
    }, 'view');
    render();
    els.main.scrollTop = 0;
  }

  var rendering = false;

  function render() {
    // 重入守卫：渲染过程中若又触发数据变更，不递归重绘
    if (rendering) return;
    rendering = true;
    try {
      var fn = RENDERERS[activeView] || RENDERERS.dashboard;
      fn(els.view);

      // 导航激活态
      U.$$('.nav-item', els.nav).forEach(function (b) {
        b.classList.toggle('nav-item-active', b.dataset.view === activeView);
      });

      // 侧栏统计
      renderSidebarStats();
      renderSaveIndicator();
      renderStorageInfo();

      // 右栏生成结果
      global.OpsDesk.RightPanel.render();
    } finally {
      rendering = false;
    }
  }

  /* ---------------- 侧栏 ---------------- */

  function buildNav() {
    els.nav.innerHTML = '';
    var main = U.el('div', { class: 'space-y-1' });
    VIEWS.forEach(function (v) {
      main.appendChild(
        U.el('button', {
          class: 'nav-item w-full',
          dataset: { view: v.key },
          onclick: function () { go(v.key); },
        }, [
          U.el('span', { class: 'nav-ico text-[13px]', text: v.icon }),
          U.el('span', { class: 'flex-1 text-left', text: v.label }),
          U.el('kbd', {
            class: 'num rounded border border-line/60 px-1 text-[9.5px] text-mute',
            text: v.shortcut,
          }),
        ])
      );
    });
    els.nav.appendChild(main);
  }

  function renderSidebarStats() {
    var st = Store.stats();
    var host = els.sideStats;
    if (!host) return;
    host.innerHTML = '';

    var items = [
      { label: '今日任务', value: st.todayTaskDone + ' / ' + st.todayTaskTotal, color: 'var(--c-brand)' },
      { label: '完成率', value: st.todayTaskRate + '%', color: 'var(--c-ok)' },
      { label: '跟进中故障', value: String(st.openIncidents), color: st.openIncidents ? 'var(--c-warn)' : 'var(--c-mute)' },
      { label: '今日工时', value: U.fmtDur(st.todayMinutes), color: 'var(--c-violet)' },
    ];

    items.forEach(function (i) {
      host.appendChild(
        U.el('div', { class: 'flex items-center justify-between rounded-lg border border-line/50 bg-raised/35 px-2.5 py-1.5' }, [
          U.el('span', { class: 'text-[11px] text-mute', text: i.label }),
          U.el('span', { class: 'num text-[12px] font-semibold', style: { color: i.color }, text: i.value }),
        ])
      );
    });
  }

  function renderSaveIndicator() {
    if (!els.saveDot) return;
    var ss = Store.saveStatus;
    var text = '已保存';
    var color = 'var(--c-ok)';
    if (ss.pending) {
      text = '保存中…';
      color = 'var(--c-warn)';
    } else if (ss.error) {
      text = '保存异常';
      color = 'var(--c-danger)';
    } else if (ss.degraded) {
      // 只写进了一侧：数据还在，但必须让用户知道有降级风险
      text = ss.idb ? '仅 IndexedDB' : '仅 localStorage';
      color = 'var(--c-warn)';
    }
    els.saveDot.style.background = color;
    els.saveText.textContent = text + ' · ' + (ss.lastSavedAt ? U.relTime(ss.lastSavedAt) : '本地');
  }

  /* ---------------- 数据管理 ---------------- */

  function exportData() {
    var json = global.OpsDesk.Storage.exportJSON(Store.state);
    var blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = U.el('a', { href: url, download: 'opsdesk-backup-' + U.today() + '.json' });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    U.toast('数据已导出为 JSON 备份', 'success');
  }

  /**
   * 导入数据。
   *
   * 导入有两种语义，二选一，并且必须先把差异摆到用户面前：
   *   覆盖导入 —— 用文件完全替换当前数据（文件旧 → 当前新数据会被抹掉）
   *   合并导入 —— 当前数据一条不删，文件里独有的记录补进来
   *
   * 无论选哪种，导入前都会自动留两层后路：
   *   1) 内存快照写进 localStorage 撤销槽 → 导入后一键「撤销」
   *   2) 目录快照文件 opsdesk-snapshot-preimport-*.json → 跟着程序文件夹走
   */
  function importData() {
    /* 用「视觉隐藏」而不是 display:none：
       游离元素或 display:none 的 input 在部分浏览器 / Electron 环境下
       click() 不会打开文件选择器，用户会表现为「点了导入备份没反应」。 */
    var input = U.el('input', {
      type: 'file',
      accept: 'application/json,.json',
      'aria-label': '选择要导入的备份文件',
      class: 'absolute left-0 top-0 h-px w-px opacity-0',
    });
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) {
        if (input.parentNode) input.parentNode.removeChild(input);
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = global.OpsDesk.Storage.importJSON(String(reader.result));
          var incoming = global.OpsDesk.Seed.normalize(parsed);
          showImportDialog(incoming);
        } catch (err) {
          U.toast('导入失败：' + err.message, 'error', 5000);
        }
        if (input.parentNode) input.parentNode.removeChild(input);
      };
      reader.onerror = function () {
        U.toast('读取文件失败', 'error');
        if (input.parentNode) input.parentNode.removeChild(input);
      };
      reader.readAsText(file);
    });
    input.click();
  }

  /** 导入前的差异表：当前 → 文件 */
  function buildDiffTable(diff) {
    return U.el('div', { class: 'mt-1' },
      diff.map(function (d) {
        var tone = d.delta > 0 ? 'var(--c-ok)' : d.delta < 0 ? 'var(--c-danger)' : 'var(--c-mute)';
        var deltaTxt = d.delta === 0 ? '' : '（' + (d.delta > 0 ? '+' : '') + d.delta + '）';
        return U.el('div', {
          class: 'flex items-center justify-between border-b border-line/40 py-1 last:border-b-0',
        }, [
          U.el('span', { class: 'text-[12px]', text: d.label }),
          U.el('span', {
            class: 'num text-[12px] font-semibold',
            style: { color: tone },
            text: d.current + ' → ' + d.incoming + deltaTxt,
          }),
        ]);
      })
    );
  }

  /** 弹出导入确认框 */
  function showImportDialog(incoming) {
    var diff = global.OpsDesk.Seed.diffStates(Store.state, incoming);
    var shrink = diff.filter(function (d) { return d.delta < 0; });

    var body = U.el('div', {}, [
      U.el('div', { class: 'text-[12px] text-mute', text: '导入后各集合记录数（当前 → 文件）：' }),
      buildDiffTable(diff),
    ]);

    if (shrink.length) {
      body.appendChild(
        U.el('div', {
          class: 'mt-3 rounded-lg border border-danger/50 bg-danger/10 px-3 py-2 text-[12px] leading-relaxed text-danger',
          text: '覆盖导入会减少 ' + shrink.map(function (d) {
            return d.label + ' ' + Math.abs(d.delta) + ' 条';
          }).join('、') + '。若文件是旧备份，请改用「合并导入」。',
        })
      );
    } else {
      body.appendChild(
        U.el('div', {
          class: 'mt-3 rounded-lg border border-line/60 bg-raised/40 px-3 py-2 text-[12px] leading-relaxed text-dim',
          text: '导入前会自动保存一份快照，导入后可一键撤销。',
        })
      );
    }

    UI.confirm(
      '导入数据',
      body,
      function () { applyImport(incoming, 'replace'); },
      true,
      '覆盖导入',
      {
        label: '合并导入',
        className: 'btn-primary',
        onClick: function () { applyImport(incoming, 'merge'); },
      }
    );
  }

  /** 执行导入（覆盖或合并） */
  function applyImport(incoming, mode) {
    var isMerge = mode === 'merge';
    /* 导入前留后路：撤销槽（localStorage）+ 目录快照文件 */
    var before = U.clone(Store.state);
    var undoOk = Store.snapshotForUndo(isMerge ? 'merge' : 'import');

    var FB = global.OpsDesk.FileBackup;
    if (FB && FB.supported) {
      FB.saveSnapshot(before, isMerge ? 'premerge' : 'preimport');
    }

    if (isMerge) {
      Store.mergeWith(incoming);
    } else {
      Store.replaceWith(incoming);
    }

    applyTheme(Store.state.settings.theme);
    render();

    var diff = global.OpsDesk.Seed.diffStates(before, Store.state);
    var summary = diff.map(function (d) { return d.label + ' ' + d.incoming; }).join(' · ');
    U.toast(
      (isMerge ? '合并导入成功' : '覆盖导入成功') + '：' + summary,
      'success',
      9000,
      undoOk
        ? {
            label: '撤销',
            onClick: function () { undoImport(); },
          }
        : null
    );
  }

  /** 撤销上一次导入 */
  function undoImport() {
    var restored = Store.undoImport();
    if (!restored) {
      U.toast('没有可撤销的导入', 'warn');
      return;
    }
    applyTheme(Store.state.settings.theme);
    render();
    U.toast('已撤销本次导入，数据已还原', 'success');
  }

  /* ---------------- 目录备份：列表 / 预览 / 恢复 ----------------
     数据丢了以后，这里就是自救入口：程序目录里可能还留着
     opsdesk-data.prev.json（上一份）和 opsdesk-snapshot-*.json（导入前快照）。 */

  function fmtBackupTime(mtime) {
    if (!mtime) return '时间未知';
    try {
      var d = new Date(mtime * 1000);
      return d.getFullYear() + '-' + U.pad(d.getMonth() + 1) + '-' + U.pad(d.getDate()) +
        ' ' + U.pad(d.getHours()) + ':' + U.pad(d.getMinutes()) + ':' + U.pad(d.getSeconds());
    } catch (e) {
      return '时间未知';
    }
  }

  /** 打开目录备份列表 */
  function openBackupList() {
    var FB = global.OpsDesk.FileBackup;
    if (!FB || !FB.supported) {
      U.toast('当前未通过本地服务打开，无法使用目录备份（请用启动脚本启动）', 'warn', 5000);
      return;
    }
    var body = U.el('div', { class: 'text-[12px]' });
    body.appendChild(U.el('p', { class: 'text-mute', text: '正在读取程序目录里的备份…' }));
    var m = UI.modal({
      title: '目录备份与恢复',
      subtitle: '程序目录里的每一份备份都可以取回',
      width: 'max-w-lg',
      body: body,
      footer: [
        U.el('button', { class: 'btn btn-lg', text: '关闭', onclick: function () { m.close(); } }),
      ],
    });

    FB.list().then(function (files) {
      body.innerHTML = '';
      if (!files.length) {
        body.appendChild(U.el('p', {
          class: 'text-mute',
          text: '程序目录里还没有备份文件。首次保存数据后会自动生成 opsdesk-data.json。',
        }));
        return;
      }
      files.forEach(function (f) {
        body.appendChild(
          U.el('div', {
            class: 'flex items-center justify-between gap-3 rounded-lg border border-line/60 bg-raised/40 px-3 py-2',
          }, [
            U.el('div', { class: 'min-w-0 flex-1' }, [
              U.el('div', { class: 'truncate text-ink', text: f.name }),
              U.el('div', {
                class: 'num text-[10.5px] text-mute',
                text: fmtBackupTime(f.mtime) + ' · ' + Math.max(1, Math.round(f.bytes / 1024)) + ' KB',
              }),
            ]),
            U.el('button', {
              class: 'btn btn-sm',
              text: '预览',
              onclick: function () { previewBackup(f.name); },
            }),
            U.el('button', {
              class: 'btn btn-sm btn-primary',
              text: '恢复',
              onclick: function () { restoreBackup(f.name); },
            }),
          ])
        );
      });
    });
  }

  /** 预览某份备份里各集合的记录数 */
  function previewBackup(name) {
    var FB = global.OpsDesk.FileBackup;
    FB.loadNamed(name).then(function (res) {
      if (!res) {
        U.toast('读取备份失败：' + name, 'error');
        return;
      }
      var normalized = global.OpsDesk.Seed.normalize(res.state);
      var diff = global.OpsDesk.Seed.diffStates(Store.state, normalized);
      var body = U.el('div', {}, [
        U.el('div', { class: 'text-[12px] text-mute', text: '这份备份里的记录数（当前 → 备份）：' }),
        buildDiffTable(diff),
      ]);
      UI.confirm(
        '备份预览 · ' + name,
        body,
        function () { restoreBackup(name); },
        true,
        '用这份恢复',
        {
          label: '只看看',
          className: 'btn-ghost',
          onClick: function () { /* 关闭 */ },
        }
      );
    });
  }

  /** 用指定备份恢复当前数据（恢复前也留一份快照） */
  function restoreBackup(name) {
    var FB = global.OpsDesk.FileBackup;
    FB.loadNamed(name).then(function (res) {
      if (!res) {
        U.toast('读取备份失败：' + name, 'error');
        return;
      }
      var normalized = global.OpsDesk.Seed.normalize(res.state);
      var before = U.clone(Store.state);
      Store.snapshotForUndo('restore');
      if (FB.supported) FB.saveSnapshot(before, 'prerestore');
      Store.replaceWith(normalized);
      applyTheme(Store.state.settings.theme);
      render();
      U.toast('已从 ' + name + ' 恢复', 'success', 8000, {
        label: '撤销',
        onClick: function () { undoImport(); },
      });
    });
  }

  /**
   * 追加演示数据：只新增演示记录，不动用户已有的真实数据
   * 演示数据全部带 demo 标记，可用「清除演示数据」一键移除
   */
  function loadDemo() {
    var added = Store.appendDemo();
    render();
    U.toast(
      '已载入演示数据：任务 ' + added.tasks + ' · 故障 ' + added.incidents +
      ' · 流水 ' + added.timeLogs + ' · 版本 ' + added.releases +
      ' · 取数单 ' + added.queries + '（可随时「清除演示数据」）',
      'success',
      4000
    );
  }

  /** 清除全部演示数据，保留用户自己的数据 */
  function purgeDemo() {
    var c = Store.demoStats();
    if (!c.total) {
      U.toast('当前没有演示数据', 'warn');
      return;
    }
    var detail = [];
    if (c.tasks) detail.push('任务 ' + c.tasks + ' 条');
    if (c.incidents) detail.push('故障 ' + c.incidents + ' 条');
    if (c.timeLogs) detail.push('流水 ' + c.timeLogs + ' 条');
    if (c.releases) detail.push('版本 ' + c.releases + ' 个');
    if (c.queries) detail.push('取数单 ' + c.queries + ' 单');
    if (c.projects) detail.push('演示项目 ' + c.projects + ' 个');
    UI.confirm(
      '清除演示数据',
      '将删除以下演示数据：' + detail.join(' / ') + '。你自己的数据不受影响，此操作不可撤销。',
      function () {
        var r = Store.purgeDemo();
        render();
        U.toast(
          '已清除演示数据：任务 ' + r.tasks + ' · 故障 ' + r.incidents +
          ' · 流水 ' + r.timeLogs + ' · 版本 ' + r.releases + ' · 取数单 ' + r.queries,
          'success'
        );
      },
      true
    );
  }

  /**
   * 侧栏存储空间指示
   * 数据存在「当前地址」对应的浏览器存储里，换浏览器 / 换端口 / 换目录就是另一个空间，
   * 把这里显示出来，用户才能判断「我的数据去哪了」
   */
  function renderStorageInfo() {
    var el = U.$('#storage-info');
    if (!el) return;
    var p = global.OpsDesk.Storage.probe();
    var origin = p.origin || '';
    if (!origin || origin === 'null') {
      origin = 'file:// 本地文件（按目录分区）';
    }
    var fb = Store.fileBackupState || {};
    var fbText = fb.supported
      ? (fb.lastOk === true ? '目录备份 ✓' : fb.lastOk === false ? '目录备份 ✗' : '目录备份 ·')
      : '目录备份不可用（未用本地服务启动）';

    if (!p.localStorage && !p.indexedDB) {
      el.className = 'mt-0.5 truncate text-[9.5px] text-danger';
      el.textContent = '⚠ 本地存储不可用，数据无法保存';
      el.title = 'localStorage 与 IndexedDB 都不可用，请检查浏览器隐私设置或站点数据权限';
      return;
    }
    el.className = 'mt-0.5 truncate text-[9.5px] text-mute/70';
    el.textContent = origin + ' · ' + fbText;
    el.title =
      '当前存储空间：' + origin +
      '\nlocalStorage ' + (p.localStorage ? '可用' : '不可用') +
      ' · IndexedDB ' + (p.indexedDB ? '可用' : '不可用') +
      ' · ' + fbText +
      '\n换浏览器 / 换端口 / 换目录都会变成另一个空间，数据不会互通';
  }

  /* ---------------- 存储与数据诊断 ---------------- */

  /**
   * 统计一个状态里的「真实记录」条数（排除演示数据与默认占位项目）
   */
  function countRealRecords(state) {
    if (!state || typeof state !== 'object') return 0;
    var keys = ['tasks', 'incidents', 'timeLogs', 'releases', 'queries'];
    var n = 0;
    for (var i = 0; i < keys.length; i++) {
      var arr = state[keys[i]];
      if (!Array.isArray(arr)) continue;
      for (var j = 0; j < arr.length; j++) {
        if (!arr[j] || arr[j].demo !== true) n++;
      }
    }
    return n;
  }

  /**
   * 打开「存储与数据诊断」面板
   * 目的：让用户自己一眼看清「数据在哪、有几份、会不会丢」，而不是靠猜。
   */
  function openDiagnostics() {
    var Storage = global.OpsDesk.Storage;
    var probe = Storage.probe();
    var origin = probe.origin || '（未知）';
    if (origin === 'null') origin = 'file:// 本地文件';

    var rows = [];

    function row(label, value, tone) {
      rows.push(U.el('div', { class: 'flex items-start justify-between gap-3 border-b border-line/40 py-2 last:border-b-0' }, [
        U.el('span', { class: 'text-[12px] text-dim', text: label }),
        U.el('span', {
          class: 'text-[12px] text-right',
          style: { color: tone || 'var(--c-text)', whiteSpace: 'pre-wrap' },
          text: value,
        }),
      ]));
    }

    row('当前存储空间', origin, probe.localStorage || probe.indexedDB ? 'var(--c-ok)' : 'var(--c-danger)');
    row('localStorage', probe.localStorage ? '可写' : '不可写', probe.localStorage ? 'var(--c-ok)' : 'var(--c-danger)');
    row('IndexedDB', probe.indexedDB ? '可用' : '不可用', probe.indexedDB ? 'var(--c-ok)' : 'var(--c-danger)');

    var s = Store.state;
    row('浏览器内记录数',
      (s.projects || []).length + ' 项目 / ' + (s.tasks || []).length + ' 任务 / ' +
      (s.incidents || []).length + ' 故障 / ' + (s.timeLogs || []).length + ' 流水 / ' +
      ((s.releases || []).length) + ' 投产 / ' + ((s.queries || []).length) + ' 取数单');

    var fbState = Store.fileBackupState || {};
    row('目录备份文件', fbState.supported
      ? (fbState.lastOk === true ? '已同步 ✓' : fbState.lastOk === false ? '同步失败 ✗' : '尚未同步')
      : '不可用（需用启动脚本 / 本地服务打开）',
      fbState.supported && fbState.lastOk !== false ? 'var(--c-ok)' : 'var(--c-warn)');

    var body = U.el('div', { class: 'text-[12px] leading-relaxed' }, rows);
    body.appendChild(U.el('p', {
      class: 'mt-3 text-[11px] leading-relaxed text-mute',
      text: '说明：浏览器存储按「地址」隔离 —— 换浏览器、换端口、换目录都会切到另一个空间。' +
        '程序目录里的 opsdesk-data.json 会跟着文件夹走，换电脑时连同文件夹一起拷贝即可带走数据。',
    }));

    var m = UI.modal({
      title: '存储与数据诊断',
      subtitle: '数据存在哪 · 有几份 · 会不会丢',
      width: 'max-w-lg',
      body: body,
      footer: [
        U.el('button', {
          class: 'btn btn-lg',
          text: '导出诊断报告',
          onclick: function () {
            var report = {
              app: 'opsdesk',
              checkedAt: new Date().toISOString(),
              origin: origin,
              probe: probe,
              browserRecords: {
                projects: (s.projects || []).length,
                tasks: (s.tasks || []).length,
                incidents: (s.incidents || []).length,
                timeLogs: (s.timeLogs || []).length,
                releases: (s.releases || []).length,
                queries: (s.queries || []).length,
              },
              fileBackup: fbState,
            };
            var blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = U.el('a', { href: url, download: 'opsdesk-diagnostic-' + U.today() + '.json' });
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
            U.toast('诊断报告已导出', 'success');
          },
        }),
        U.el('button', {
          class: 'btn btn-lg',
          text: '目录备份与恢复',
          onclick: function () { openBackupList(); },
        }),
        Store.canUndoImport()
          ? U.el('button', {
              class: 'btn btn-lg',
              text: '撤销上次导入',
              onclick: function () {
                m.close();
                undoImport();
              },
            })
          : null,
        U.el('button', {
          class: 'btn btn-primary btn-lg',
          text: '知道了',
          onclick: function () { m.close(); },
        }),
      ].filter(Boolean),
    });
  }

  function showShortcuts() {
    var rows = [
      ['1 / 2 / 3 / 4 / 5 / 6 / 7 / 8', '快速切换视图'],
      ['N', '新建任务'],
      ['I', '录入生产问题'],
      ['T', '记录时间段'],
      ['V', '新建版本'],
      ['Q', '新建取数单'],
      ['B', '生成站会稿'],
      ['⌘/Ctrl + Enter', '弹窗内快速提交'],
      ['⌘/Ctrl + Shift + L', '切换深色 / 浅色主题'],
      ['⌘/Ctrl + S', '立即落盘保存'],
      ['Esc', '关闭当前弹窗'],
      ['?', '打开快捷键说明'],
    ];
    var body = U.el('div', { class: 'space-y-1.5' });
    rows.forEach(function (r) {
      body.appendChild(
        U.el('div', { class: 'flex items-center justify-between gap-4 rounded-lg border border-line/50 bg-raised/40 px-3 py-2' }, [
          U.el('kbd', { class: 'num rounded border border-line/70 bg-bg/60 px-1.5 py-0.5 text-[11px] text-brand', text: r[0] }),
          U.el('span', { class: 'text-[12px] text-dim', text: r[1] }),
        ])
      );
    });
    var m = UI.modal({
      title: '键盘快捷键',
      subtitle: '全局生效 · 提升日常操作效率',
      width: 'max-w-md',
      body: body,
      footer: [
        U.el('button', { class: 'btn btn-lg', onclick: function () { m.close(); } }, ['知道了']),
      ],
    });
  }

  /* ---------------- 全局快捷键 ---------------- */

  function bindShortcuts() {
    document.addEventListener('keydown', function (e) {
      // 判定是否处于输入态：既看事件源，也看当前焦点元素，
      // 避免事件 target 丢失时误触发全局快捷键
      var target = e.target;
      var tag = (target && target.tagName ? target.tagName : '').toLowerCase();
      var active = document.activeElement;
      var activeTag = (active && active.tagName ? active.tagName : '').toLowerCase();
      var typing =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        (target && target.isContentEditable) ||
        activeTag === 'input' ||
        activeTag === 'textarea' ||
        activeTag === 'select' ||
        (active && active.isContentEditable);

      // ⌘/Ctrl + 组合键
      if (e.metaKey || e.ctrlKey) {
        if (e.key === 'Enter') return; // 交给弹窗处理
        if (e.shiftKey && (e.key === 'L' || e.key === 'l')) {
          e.preventDefault();
          toggleTheme();
          return;
        }
        if (e.key === 's' || e.key === 'S') {
          e.preventDefault();
          Store.persist();
          U.toast('已保存到本地存储', 'success', 1200);
          return;
        }
        if (e.key === 'k' || e.key === 'K') {
          e.preventDefault();
          go('tasks');
          setTimeout(function () {
            var input = els.view.querySelector('input[type=search]');
            if (input) input.focus();
          }, 120);
          return;
        }
        return;
      }

      if (UI.hasModal()) {
        if (e.key === 'Escape') {
          e.preventDefault();
          UI.closeTopModal();
        }
        return;
      }

      if (typing) return;

      var map = { 1: 'dashboard', 2: 'tasks', 3: 'incidents', 4: 'timelog', 5: 'releases', 6: 'queries', 7: 'briefing', 8: 'vault' };
      if (map[e.key]) {
        e.preventDefault();
        go(map[e.key]);
        return;
      }

      switch (e.key.toLowerCase()) {
        case 'n':
          e.preventDefault();
          global.OpsDesk.Tasks.openEditor(null, { date: U.today() });
          break;
        case 'i':
          e.preventDefault();
          global.OpsDesk.Incidents.openEditor(null);
          break;
        case 't':
          e.preventDefault();
          global.OpsDesk.TimeLog.openEditor(null, { date: U.today() });
          break;
        case 'v':
          e.preventDefault();
          global.OpsDesk.Releases.openEditor(null);
          break;
        case 'q':
          e.preventDefault();
          go('queries');
          global.OpsDesk.Queries.openEditor(null);
          break;
        case 'b':
          e.preventDefault();
          global.OpsDesk.Briefing.build();
          go('briefing');
          U.toast('站会稿已生成', 'success');
          break;
        case '?':
          e.preventDefault();
          showShortcuts();
          break;
        case 'escape':
          UI.closeTopModal();
          break;
      }
    });
  }

  /* ---------------- 启动 ---------------- */

  var booted = false;
  var readyResolve;
  var readyPromise = new Promise(function (r) {
    readyResolve = r;
  });

  function boot() {
    if (booted) return readyPromise;
    booted = true;

    els.nav = U.$('#nav');
    els.view = U.$('#view-root');
    els.main = U.$('#main-scroll');
    els.sideStats = U.$('#side-stats');
    els.saveDot = U.$('#save-dot');
    els.saveText = U.$('#save-text');
    els.themeBtn = U.$('#theme-toggle');

    /* 版本号：左上角显示，方便确认「装的是哪一版」 */
    var versionTag = U.$('#app-version');
    if (versionTag) {
      versionTag.textContent = U.APP_VERSION;
      versionTag.title = 'OpsDesk ' + U.APP_VERSION;
    }

    buildNav();
    bindShortcuts();

    U.$('#theme-toggle').addEventListener('click', toggleTheme);
    U.$('#btn-briefing').addEventListener('click', function () {
      global.OpsDesk.Briefing.build();
      go('briefing');
      U.toast('站会稿已生成', 'success');
    });
    U.$('#btn-projects').addEventListener('click', function () {
      global.OpsDesk.Projects.openManager();
    });
    U.$('#btn-export').addEventListener('click', exportData);
    U.$('#btn-import').addEventListener('click', importData);
    U.$('#btn-demo').addEventListener('click', loadDemo);
    U.$('#btn-purge-demo').addEventListener('click', purgeDemo);
    U.$('#btn-shortcuts').addEventListener('click', showShortcuts);
    var btnDiag = U.$('#btn-diag');
    if (btnDiag) btnDiag.addEventListener('click', openDiagnostics);

    // 右栏：复制 / 重新生成
    U.$('#right-copy').addEventListener('click', function () {
      // 右栏复制同样给纯文本：这是「粘到微信」的主路径，不该带 Markdown 标记
      var plain = global.OpsDesk.Briefing.plain;
      if (!plain) {
        global.OpsDesk.Briefing.build();
        global.OpsDesk.App.render();
        plain = global.OpsDesk.Briefing.plain;
      }
      U.copy(plain).then(function (ok) {
        U.toast(ok ? '已复制站会稿（纯文本）' : '复制失败，请手动选择文本', ok ? 'success' : 'error');
      });
    });
    U.$('#right-regen').addEventListener('click', function () {
      global.OpsDesk.Briefing.build();
      global.OpsDesk.App.render();
      U.toast('已重新生成站会稿', 'success');
    });

    // 顶部快捷新建
    // 新建任务一律记在今天：否则会沿用「日程与任务」里翻到过的历史日期
    U.$('#top-new-task').addEventListener('click', function () { global.OpsDesk.Tasks.openEditor(null, { date: U.today() }); });
    U.$('#top-new-incident').addEventListener('click', function () { global.OpsDesk.Incidents.openEditor(null); });
    U.$('#top-new-log').addEventListener('click', function () { global.OpsDesk.TimeLog.openEditor(null, { date: U.today() }); });
    var topNewRelease = U.$('#top-new-release');
    if (topNewRelease) {
      topNewRelease.addEventListener('click', function () { global.OpsDesk.Releases.openEditor(null); });
    }
    var topNewQuery = U.$('#top-new-query');
    if (topNewQuery) {
      topNewQuery.addEventListener('click', function () { global.OpsDesk.Queries.openEditor(null); });
    }

    Store.init().then(function (res) {
      applyTheme(Store.state.settings.theme || 'dark');
      activeView = Store.state.settings.activeView || 'dashboard';
      if (!RENDERERS[activeView]) activeView = 'dashboard';
      render();

      // 空白启动提示（不再自动灌入演示数据）
      if (res.blank) {
        setTimeout(function () {
          U.toast(
            '已创建空白工作台（不含演示数据）。想先看示例？左下角点「⊞ 载入演示数据」',
            'warn',
            4200
          );
        }, 600);
      }

      // 本地数据损坏告警：绝不能让用户以为"数据被删了"，必须明确告知
      var diag = res.diagnostics || {};
      if (diag.localCorrupted) {
        setTimeout(function () {
          U.toast(
            '检测到本地数据读取异常，已把原始内容另存为副本（localStorage 的 opsdesk:corrupt:v1）' +
            (diag.corruptSaved ? '，可点「存储与数据诊断」导出抢救' : ''),
            'error',
            8000
          );
        }, 1000);
      }

      // 存储不可用告警：否则用户会以为数据已保存，下次打开全没了
      var probe = global.OpsDesk.Storage.probe();
      if (!probe.localStorage && !probe.indexedDB) {
        setTimeout(function () {
          U.toast('本地存储不可用，本次录入的数据不会被保存，请检查浏览器隐私设置', 'error', 6000);
        }, 1200);
      }

      // 目录级备份自检：浏览器存储被清 / 换了空间时，从同目录的备份文件恢复
      Store.checkFileBackup().then(function (fb) {
        renderStorageInfo();
        if (!fb || !fb.available || !fb.state) return;

        var browserReal = countRealRecords(Store.state);
        var fileReal = countRealRecords(fb.state);

        // 浏览器里没有真实数据（空 / 只剩演示数据），而目录备份里有真实数据
        // → 主动提示恢复。这正是「重启后数据被测试数据顶掉」的补救路径
        if (browserReal === 0 && fileReal > 0) {
          UI.confirm(
            '发现目录里的真实数据备份',
            '当前浏览器空间里没有你的真实记录' +
            (Store.demoStats().tasks ? '（只剩演示数据）' : '') +
            '，但程序目录里有一份含 ' + fileReal + ' 条真实记录的备份。' +
            '这通常是因为换了浏览器、换了端口或换了目录。是否用这份备份恢复？',
            function () {
              Store.restoreFromFileBackup(fb.state);
              applyTheme(Store.state.settings.theme || 'dark');
              render();
              U.toast('已从目录备份恢复 ' + fileReal + ' 条真实记录', 'success');
            },
            true,
            '恢复并覆盖'
          );
          return;
        }

        // 目录备份比浏览器里的新 → 提示可以取回更新的那份
        if (!res.blank && fb.newerThanBrowser) {
          setTimeout(function () {
            U.toast(
              '程序目录里有一份更新的数据备份，可点「存储与数据诊断」查看并取回',
              'warn',
              6000
            );
          }, 1500);
        }
      });

      // 跨天自动刷新
      var day = U.today();
      setInterval(function () {
        if (U.today() !== day) {
          day = U.today();
          render();
        }
      }, 60000);

      readyResolve();
    });

    // 订阅 store：
    //   persist:*  —— 只刷新保存状态指示器
    //   其它 reason —— 业务数据发生变化，重绘当前视图
    //     （否则新建/编辑/删除任务、故障、流水后界面不会刷新，
    //       用户会误以为没保存成功）
    Store.subscribe(function (s, reason) {
      if (reason === 'persist:done' || reason === 'persist:error' || reason === 'persist:start' ||
          reason === 'persist:degraded' || reason === 'filebackup:sync') {
        renderSaveIndicator();
        renderStorageInfo();
        return;
      }
      if (reason === 'view') return; // 切换视图由 go() 自行重绘
      render();
    });

    // 关闭前强制落盘
    window.addEventListener('beforeunload', function () {
      Store.persist();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') Store.persist();
    });
  }

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.App = {
    boot: boot,
    go: go,
    render: render,
    toggleTheme: toggleTheme,
    exportData: exportData,
    importData: importData,
    applyImport: applyImport,
    showImportDialog: showImportDialog,
    undoImport: undoImport,
    openBackupList: openBackupList,
    previewBackup: previewBackup,
    restoreBackup: restoreBackup,
    loadDemo: loadDemo,
    purgeDemo: purgeDemo,
    openDiagnostics: openDiagnostics,
    showShortcuts: showShortcuts,
    /** 初始化完成的 Promise（便于测试与外部集成等待） */
    ready: readyPromise,
    get activeView() { return activeView; },
  };

  // 支持通过 <body data-opsdesk-manual="1"> 关闭自动启动（供测试环境受控启动）
  var manualBoot =
    document.body && document.body.getAttribute('data-opsdesk-manual') === '1';

  if (!manualBoot) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }
})(window);
