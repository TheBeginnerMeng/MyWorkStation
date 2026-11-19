/* ============================================================
   store.js — 全局状态中心
   所有视图通过 store.state 读数据，通过 store.mutate 写入
   写入后自动持久化（localStorage + IndexedDB 双写）
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Storage = global.OpsDesk.Storage;
  var Seed = global.OpsDesk.Seed;
  var DICT = global.OpsDesk.DICT;

  var listeners = [];
  var state = null;
  var saveTimer = null;
  var saveStatus = { pending: false, lastSavedAt: 0, error: null, degraded: false, ls: false, idb: false };

  /* ---------------- 订阅 ---------------- */

  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function emit(reason) {
    listeners.forEach(function (fn) {
      try {
        fn(state, reason);
      } catch (e) {
        console.error('[store] listener error', e);
      }
    });
  }

  /* ---------------- 持久化 ---------------- */

  function persist() {
    saveStatus.pending = true;
    emit('persist:start');
    Storage.save(state).then(function (res) {
      saveStatus.pending = false;
      saveStatus.lastSavedAt = Date.now();
      saveStatus.error = res.error || null;
      saveStatus.degraded = !!res.degraded;
      saveStatus.ls = !!res.ls;
      saveStatus.idb = !!res.idb;
      emit(res.ok ? (res.degraded ? 'persist:degraded' : 'persist:done') : 'persist:error');
      /* 浏览器存储只是缓存，目录里的文件备份才是跟着程序走的最后保险 */
      if (res.ok) syncFileBackupSoon();
    });
  }

  /** 合并短时间内的多次写入，减少 IO */
  function persistSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, 120);
  }

  /* ---------------- 初始化 ---------------- */

  /**
   * 启动初始化
   * 重要：**不再自动灌入演示数据**。
   * 以前首次启动（以及每次「读不到本地数据」时）都会灌一套演示记录，
   * 结果和用户自己的真实数据混在一起，还反复出现。
   * 现在没有数据就空白启动，演示数据只能由用户显式点「载入演示数据」。
   */
  function init() {
    return Storage.load().then(function (res) {
      var raw = res.state;
      var diagnostics = res.diagnostics || {};
      if (!raw) {
        // 当前存储空间没有数据 → 空白工作台（只留一个默认项目）
        // 注意：**绝不播种演示数据**，也**不在此处写盘** ——
        // 写盘会把「空的」状态占住，让下一次启动误判成「有数据」。
        state = Seed.normalize(Seed.blank());
        return {
          state: state,
          source: res.source,
          blank: true,
          diagnostics: diagnostics,
        };
      }
      state = Seed.normalize(raw);
      state.updatedAt = Date.now();
      if (res.source === 'indexedDB') persist();
      return {
        state: state,
        source: res.source,
        blank: false,
        diagnostics: diagnostics,
      };
    });
  }

  /* ---------------- 目录级文件备份 ---------------- */

  var fileSyncTimer = null;
  var fileSyncState = { supported: false, lastAt: 0, lastOk: null, error: null };

  /** 立即把当前状态写回程序目录下的 opsdesk-data.json */
  function syncFileBackup() {
    var FB = global.OpsDesk.FileBackup;
    if (!FB || !FB.supported) {
      fileSyncState.supported = false;
      return Promise.resolve({ ok: false, unsupported: true });
    }
    fileSyncState.supported = true;
    return FB.save(state).then(function (ok) {
      fileSyncState.lastAt = Date.now();
      fileSyncState.lastOk = ok;
      fileSyncState.error = ok ? null : '写入失败';
      emit('filebackup:sync');
      return { ok: ok };
    });
  }

  /** 合并短时间内的多次写入，避免频繁落盘 */
  function syncFileBackupSoon() {
    if (fileSyncTimer) clearTimeout(fileSyncTimer);
    fileSyncTimer = setTimeout(function () {
      fileSyncTimer = null;
      syncFileBackup();
    }, 2000);
  }

  /**
   * 读取程序目录下的备份文件
   * 返回 { available, state, mtime, newerThanBrowser }
   */
  function checkFileBackup() {
    var FB = global.OpsDesk.FileBackup;
    if (!FB || !FB.supported) {
      fileSyncState.supported = false;
      return Promise.resolve({ available: false, supported: false });
    }
    fileSyncState.supported = true;
    return FB.load().then(function (res) {
      if (!res) return { available: false, supported: true };
      var browserAt = (state && state.updatedAt) || 0;
      var real = 0;
      ['tasks', 'incidents', 'timeLogs', 'releases', 'queries'].forEach(function (k) {
        (res.state[k] || []).forEach(function (r) {
          if (!r || r.demo !== true) real++;
        });
      });
      return {
        available: true,
        supported: true,
        state: res.state,
        mtime: res.mtime,
        bytes: res.bytes,
        records: (res.state && res.state.tasks ? res.state.tasks.length : 0),
        realRecords: real,
        newerThanBrowser: !!res.mtime && res.mtime * 1000 > browserAt,
      };
    });
  }

  /** 用目录备份文件里的数据整体替换当前状态 */
  function restoreFromFileBackup(fileState) {
    var normalized = Seed.normalize(fileState);
    mutate(function (s) {
      Object.keys(s).forEach(function (k) {
        delete s[k];
      });
      Object.assign(s, normalized);
      if (!s.projects.length) {
        var def = Seed.normalize(Seed.blank());
        s.projects = def.projects;
        s.settings.focusProjectId = def.settings.focusProjectId;
      }
    }, 'file:restore');
    return state;
  }

  /* ---------------- 演示数据管理 ---------------- */

  /** 当前数据里还有多少演示记录 */
  function demoStats() {
    return Seed.demoCounts(state);
  }

  /**
   * 追加演示数据（体验用）：只新增，不动已有真实数据。
   * 演示项目与用户自己的项目重名时自动加「（示例）」后缀，避免混在一起。
   */
  function appendDemo() {
    var demo = Seed.normalize(Seed.build());
    var added = { projects: 0, tasks: 0, incidents: 0, timeLogs: 0, releases: 0, queries: 0 };
    mutate(function (s) {
      var idTaken = {};
      var nameTaken = {};
      s.projects.forEach(function (p) { idTaken[p.id] = true; nameTaken[p.name] = true; });

      /* 演示项目：冲突就改名，避免和用户自己的同名项目混在一起 */
      var nameMap = {};
      demo.projects.forEach(function (p) {
        var np = {
          id: p.id,
          name: p.name,
          color: p.color,
          flagship: p.flagship,
          desc: p.desc,
          demo: true,
        };
        if (idTaken[np.id] || nameTaken[np.name]) {
          np.id = U.uid('prj');
          np.name = p.name + '（示例）';
        }
        idTaken[np.id] = true;
        nameTaken[np.name] = true;
        nameMap[p.name] = np.id;
        s.projects.push(np);
        added.projects++;
      });

      /* 演示记录：归属改指向上面的演示项目；id 冲突则换新 id */
      var prefix = { tasks: 'tsk', incidents: 'inc', timeLogs: 'tl', releases: 'rel', queries: 'qry' };
      Object.keys(prefix).forEach(function (k) {
        var used = {};
        (s[k] || []).forEach(function (r) { used[r.id] = true; });
        (demo[k] || []).forEach(function (r) {
          if (r.project && nameMap[r.project]) r.project = nameMap[r.project];
          if (used[r.id]) r.id = U.uid(prefix[k]);
          used[r.id] = true;
          r.demo = true;
          s[k].push(r);
          added[k]++;
        });
      });
    }, 'demo:append');
    return added;
  }

  /** 清除全部演示数据，保留真实数据 */
  function purgeDemo() {
    var res = Seed.stripDemo(state);
    mutate(function (s) {
      Object.keys(s).forEach(function (k) { delete s[k]; });
      Object.assign(s, res.state);
      /* 至少保留一个项目，否则各模块无处归属 */
      if (!s.projects.length) {
        var def = Seed.normalize(Seed.blank());
        s.projects = def.projects;
        s.settings.focusProjectId = def.settings.focusProjectId;
      }
    }, 'demo:purge');
    return res.removed;
  }

  /* ---------------- 导入：快照 / 覆盖 / 合并 / 撤销 ----------------
     导入是唯一能一次性抹掉全部数据的操作，所以必须给它留后路：
       1. 导入前把「当前状态」存进撤销槽（localStorage，不依赖本地服务）
       2. 导入同时写一份目录快照文件（跟着程序文件夹走）
       3. 导入后可以一键撤销，把数据原样还回去
     没有这三层，导入一份旧备份就等于把新数据永久删掉了。 */

  var UNDO_KEY = 'opsdesk:undo:v1';

  /** 把当前状态存进撤销槽（导入前调用） */
  function snapshotForUndo(label) {
    if (!state) return false;
    try {
      global.localStorage.setItem(
        UNDO_KEY,
        JSON.stringify({ at: Date.now(), label: label || 'import', state: state })
      );
      return true;
    } catch (e) {
      // 配额不足等异常：撤销功能降级，但不影响导入本身
      return false;
    }
  }

  /** 是否存在可撤销的导入 */
  function canUndoImport() {
    try {
      var raw = global.localStorage.getItem(UNDO_KEY);
      if (!raw) return false;
      var rec = JSON.parse(raw);
      return !!(rec && rec.state && typeof rec.state === 'object');
    } catch (e) {
      return false;
    }
  }

  /** 撤销上一次导入：把状态恢复成导入前的快照 */
  function undoImport() {
    var rec = null;
    try {
      var raw = global.localStorage.getItem(UNDO_KEY);
      if (!raw) return null;
      rec = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!rec || !rec.state) return null;
    var restored = Seed.normalize(rec.state);
    mutate(function (s) {
      Object.keys(s).forEach(function (k) {
        delete s[k];
      });
      Object.assign(s, restored);
    }, 'import:undo');
    try {
      global.localStorage.removeItem(UNDO_KEY);
    } catch (e) {
      /* ignore */
    }
    return restored;
  }

  /** 整体替换：导入文件完全覆盖当前数据 */
  function replaceWith(normalized) {
    mutate(function (s) {
      Object.keys(s).forEach(function (k) {
        delete s[k];
      });
      Object.assign(s, normalized);
    }, 'import:replace');
    return state;
  }

  /** 合并导入：当前数据一条不删，文件里独有的记录补进来 */
  function mergeWith(incoming) {
    var merged = Seed.mergeState(state, incoming);
    mutate(function (s) {
      Object.keys(s).forEach(function (k) {
        delete s[k];
      });
      Object.assign(s, merged);
    }, 'import:merge');
    return merged;
  }

  /* ---------------- 任务 → 时间流水联动 ----------------
     任务本身就带日期与起止时间：做完了，就等于这段时间花在了这件事上，
     不应该让人再重复录一条流水。这里把「已完成的任务」自动落成一条流水，
     并保证两边永远一致：

       · 任务状态变为「已完成」 → 生成 / 更新它的自动流水
       · 任务改期或改时间     → 流水跟着改
       · 任务改为未完成       → 移除它的自动流水（未做完不该计入工时）
       · 任务被删除           → 移除它的自动流水
       · 流水里手动改过描述/分类 → 标记 manual，之后不再被任务覆盖
       · 用户删掉自动流水     → 给任务打 noTimeLog，之后不再自动生成

     同步是**增量**的：只在任务发生变化时跑，且只处理受影响的那几条任务。
     绝不在启动时全量回溯 —— 那会让「今日工时」突然暴涨。
     历史任务需要补齐时，由用户在流水账页面主动点「按已完成任务补齐」。 */

  /** 任务的关键字段签名，用来判断哪些任务真的变了 */
  function taskSig(t) {
    return [
      t.date, t.startTime, t.endTime, t.status,
      t.title, t.project, t.note, t.noTimeLog ? 1 : 0,
    ].join('|');
  }

  /** 推断自动流水的分类（复用时间流水模块的关键词规则） */
  function inferLogCategory(task) {
    var TL = global.OpsDesk.TimeLog;
    var text = String(task.title || '') + ' ' + String(task.note || '');
    if (TL && TL.inferCategory) return TL.inferCategory(text);
    return 'dev';
  }

  /** 写入 / 更新 / 移除某个任务对应的自动流水 */
  function upsertTaskTimeLog(task) {
    var existing = null;
    state.timeLogs.forEach(function (l) {
      if (l.taskId === task.id) existing = l;
    });

    /* 未完成，或用户明确排除 → 不计入工时，移除 */
    if (task.status !== 'done' || task.noTimeLog) {
      if (existing) {
        state.timeLogs = state.timeLogs.filter(function (l) {
          return l.id !== existing.id;
        });
      }
      return null;
    }

    if (!existing) {
      if (!task.startTime || !task.endTime) return null;
      var log = {
        id: U.uid('tl'),
        taskId: task.id,
        date: task.date,
        startTime: task.startTime,
        endTime: task.endTime,
        category: inferLogCategory(task),
        desc: task.title,
        project: task.project || null,
        manual: false,
        createdAt: Date.now(),
      };
      state.timeLogs.push(log);
      return log;
    }

    /* 已有：时间永远跟任务一致（用户在流水里改时间会同步回任务那边） */
    existing.date = task.date;
    existing.startTime = task.startTime;
    existing.endTime = task.endTime;
    if (!existing.manual) {
      existing.desc = task.title;
      existing.category = inferLogCategory(task);
      existing.project = task.project || null;
    }
    return existing;
  }

  /** 增量同步：只处理本次发生变化的任务，以及已被删除的任务 */
  function syncTaskTimeLogs(before) {
    if (!state) return 0;
    var alive = {};
    state.tasks.forEach(function (t) {
      alive[t.id] = t;
    });

    /* 任务被删 → 它的自动流水一起删 */
    state.timeLogs = state.timeLogs.filter(function (l) {
      if (!l.taskId) return true;
      return !!alive[l.taskId];
    });

    var n = 0;
    state.tasks.forEach(function (t) {
      /* 演示数据不参与自动流水：它自带一套流水，再自动生成会重复计时 */
      if (t.demo === true) return;
      if (before[t.id] === taskSig(t)) return; /* 没变化，不动 */
      if (upsertTaskTimeLog(t)) n++;
    });
    return n;
  }

  /** 全量补齐：把「已完成但还没有自动流水」的历史任务补上（由用户主动触发） */
  function backfillTaskTimeLogs() {
    if (!state) return 0;
    var n = 0;
    /* 走 mutate 以便落盘；reason 不以 task: 开头，不会再触发一次增量同步 */
    mutate(function (s) {
      s.tasks.forEach(function (t) {
        /* 演示数据自带一套流水，不参与自动流水 */
        if (t.demo === true) return;
        var has = false;
        s.timeLogs.forEach(function (l) {
          if (l.taskId === t.id) has = true;
        });
        if (has) return;
        if (t.status !== 'done' || t.noTimeLog) return;
        if (!t.startTime || !t.endTime) return;
        if (upsertTaskTimeLog(t)) n++;
      });
    }, 'timelog:backfill');
    return n;
  }

  /** 用户删掉自动流水 → 记下「这个任务不计入时间」，之后不再自动生成 */
  function ignoreTaskTimeLog(taskId) {
    if (!state || !taskId) return false;
    var hit = false;
    state.tasks.forEach(function (t) {
      if (t.id === taskId) hit = true;
    });
    if (!hit) return false;
    mutate(function (s) {
      s.tasks.forEach(function (t) {
        if (t.id === taskId) t.noTimeLog = true;
      });
    }, 'task:ignoretime');
    return true;
  }

  /* ---------------- 变更 ---------------- */

  /**
   * 变更状态：mutate(fn, reason) —— fn 直接修改 draft（就地修改）
   */
  function mutate(fn, reason) {
    if (!state) return;
    /* 任务类变更前后各取一次签名，用来增量同步时间流水 */
    var before = null;
    if (reason && reason.indexOf('task:') === 0) {
      before = {};
      state.tasks.forEach(function (t) {
        before[t.id] = taskSig(t);
      });
    }
    fn(state);
    state.updatedAt = Date.now();
    if (before) syncTaskTimeLogs(before);
    persistSoon();
    emit(reason || 'mutate');
  }

  /* ---------------- 查询辅助 ---------------- */

  function projectById(id) {
    return state.projects.filter(function (p) {
      return p.id === id;
    })[0];
  }

  function projectName(id) {
    var p = projectById(id);
    return p ? p.name : '未分配';
  }

  function projectColor(id) {
    var p = projectById(id);
    return p ? p.color : '#64748b';
  }

  function taskById(id) {
    return state.tasks.filter(function (t) {
      return t.id === id;
    })[0];
  }

  function incidentById(id) {
    return state.incidents.filter(function (i) {
      return i.id === id;
    })[0];
  }

  function timeLogById(id) {
    return state.timeLogs.filter(function (l) {
      return l.id === id;
    })[0];
  }

  function releaseById(id) {
    return (state.releases || []).filter(function (r) {
      return r.id === id;
    })[0];
  }

  function queryById(id) {
    return (state.queries || []).filter(function (q) {
      return q.id === id;
    })[0];
  }

  function dict(key) {
    return DICT[key] || [];
  }

  function dictItem(key, val) {
    var list = dict(key);
    for (var i = 0; i < list.length; i++) if (list[i].key === val) return list[i];
    return list[0] || { key: val, label: String(val), color: '#64748b' };
  }

  /* ---------------- 统计 ---------------- */

  function stats() {
    var today = U.today();
    var todayTasks = state.tasks.filter(function (t) {
      return t.date === today;
    });
    var doneTasks = todayTasks.filter(function (t) {
      return t.status === 'done';
    });
    var openIncidents = state.incidents.filter(function (i) {
      return i.status === 'tracking';
    });
    var todayLogs = state.timeLogs.filter(function (l) {
      return l.date === today;
    });
    var minutes = U.sum(todayLogs, function (l) {
      return U.duration(l.startTime, l.endTime);
    });

    return {
      todayTaskTotal: todayTasks.length,
      todayTaskDone: doneTasks.length,
      todayTaskRate: todayTasks.length ? Math.round((doneTasks.length / todayTasks.length) * 100) : 0,
      openIncidents: openIncidents.length,
      totalIncidents: state.incidents.length,
      todayMinutes: minutes,
      focusTasks: state.tasks.filter(function (t) {
        return t.flagship || (t.status === 'doing' && t.priority === 'P0');
      }).length,
      projects: state.projects.length,
    };
  }

  /** 按分类统计某天的时间分配 */
  function categoryStats(date) {
    var day = date || U.today();
    var logs = state.timeLogs.filter(function (l) {
      return l.date === day;
    });
    var buckets = DICT.timeCategory.map(function (c) {
      return { key: c.key, label: c.label, color: c.color, minutes: 0, count: 0 };
    });
    var map = {};
    buckets.forEach(function (b) {
      map[b.key] = b;
    });
    logs.forEach(function (l) {
      var b = map[l.category];
      if (!b) return;
      // 与明细展示共用同一时长口径（含跨天处理）
      b.minutes += U.duration(l.startTime, l.endTime);
      b.count += 1;
    });
    var total = U.sum(buckets, function (b) {
      return b.minutes;
    });
    buckets.forEach(function (b) {
      b.pct = total ? Math.round((b.minutes / total) * 100) : 0;
    });
    return { date: day, total: total, buckets: buckets, logs: logs };
  }

  /* ---------------- 版本投产统计 ---------------- */

  /**
   * 版本投产统计口径：
   *   版本数 / 已上线 / 待上线 / 已回滚 / 投产条目总数
   *   byType —— 按投产内容类型（业务需求 / 技术优化 / 缺陷修复 …）分组计数
   *   byDev  —— 按开发人统计产出条数（降序）
   */
  function releaseStats() {
    var list = state.releases || [];
    var byType = DICT.releaseType.map(function (t) {
      return { key: t.key, label: t.label, icon: t.icon, color: t.color, count: 0 };
    });
    var typeMap = {};
    byType.forEach(function (b) {
      typeMap[b.key] = b;
    });

    var devMap = {};
    var itemCount = 0;

    list.forEach(function (r) {
      (r.items || []).forEach(function (it) {
        itemCount += 1;
        var b = typeMap[it.type];
        if (b) b.count += 1;
        var dev = (it.dev || '').trim();
        if (!dev) return;
        devMap[dev] = (devMap[dev] || 0) + 1;
      });
    });

    var byDev = Object.keys(devMap)
      .map(function (name) {
        return { name: name, count: devMap[name] };
      })
      .sort(function (a, b) {
        return b.count - a.count || a.name.localeCompare(b.name);
      });

    return {
      total: list.length,
      released: list.filter(function (r) {
        return r.status === 'released';
      }).length,
      planned: list.filter(function (r) {
        return r.status === 'planned';
      }).length,
      rolledback: list.filter(function (r) {
        return r.status === 'rolledback';
      }).length,
      items: itemCount,
      byType: byType,
      byDev: byDev,
    };
  }

  /* ---------------- 取数登记统计 ---------------- */

  /**
   * 取数登记统计口径：
   *   total      —— 取数单总数
   *   inProgress —— 进行中（待评估 / 口径已确认 / 开发中）
   *   delivered  —— 已交付（已交付 + 已核对归档）
   *   toCheck    —— 待核对（已交付但尚未与产品核对）
   *   checked    —— 已核对归档
   *   overdue    —— 已过交付期且未归档（需要催办）
   *   byStatus   —— 按状态分组计数
   *   byPriority —— 按优先级分组计数
   */
  function queryStats() {
    var list = state.queries || [];
    var today = U.today();

    var byStatus = DICT.queryStatus.map(function (s) {
      return { key: s.key, label: s.label, badge: s.badge, color: s.color, count: 0 };
    });
    var statusMap = {};
    byStatus.forEach(function (b) {
      statusMap[b.key] = b;
    });

    var byPriority = DICT.queryPriority.map(function (p) {
      return { key: p.key, label: p.label, color: p.color, count: 0 };
    });
    var prioMap = {};
    byPriority.forEach(function (b) {
      prioMap[b.key] = b;
    });

    list.forEach(function (q) {
      var s = statusMap[q.status];
      if (s) s.count += 1;
      var p = prioMap[q.priority];
      if (p) p.count += 1;
    });

    function countIn(keys) {
      return list.filter(function (q) {
        return keys.indexOf(q.status) >= 0;
      }).length;
    }

    var closed = ['checked', 'cancelled'];

    return {
      total: list.length,
      inProgress: countIn(['pending_eval', 'caliber_confirmed', 'developing']),
      delivered: countIn(['delivered', 'checked']),
      toCheck: countIn(['delivered']),
      checked: countIn(['checked']),
      overdue: list.filter(function (q) {
        return q.dueDate && q.dueDate < today && closed.indexOf(q.status) < 0;
      }).length,
      metrics: U.sum(list, function (q) {
        return (q.metrics || []).length;
      }),
      channels: U.sum(list, function (q) {
        return (q.channels || []).length;
      }),
      checks: U.sum(list, function (q) {
        return (q.checks || []).length;
      }),
      caliberChanges: U.sum(list, function (q) {
        return (q.caliberChanges || []).length;
      }),
      byStatus: byStatus,
      byPriority: byPriority,
    };
  }

  /* ---------------- 导出 API ---------------- */

  global.OpsDesk.Store = {
    init: init,
    subscribe: subscribe,
    emit: emit,
    mutate: mutate,
    persist: persist,
    persistSoon: persistSoon,
    appendDemo: appendDemo,
    purgeDemo: purgeDemo,
    demoStats: demoStats,
    snapshotForUndo: snapshotForUndo,
    canUndoImport: canUndoImport,
    undoImport: undoImport,
    replaceWith: replaceWith,
    mergeWith: mergeWith,
    syncTaskTimeLogs: syncTaskTimeLogs,
    backfillTaskTimeLogs: backfillTaskTimeLogs,
    ignoreTaskTimeLog: ignoreTaskTimeLog,
    syncFileBackup: syncFileBackup,
    syncFileBackupSoon: syncFileBackupSoon,
    checkFileBackup: checkFileBackup,
    restoreFromFileBackup: restoreFromFileBackup,
    get fileBackupState() {
      return fileSyncState;
    },
    get state() {
      return state;
    },
    get saveStatus() {
      return saveStatus;
    },
    projectById: projectById,
    projectName: projectName,
    projectColor: projectColor,
    taskById: taskById,
    incidentById: incidentById,
    timeLogById: timeLogById,
    releaseById: releaseById,
    queryById: queryById,
    dict: dict,
    dictItem: dictItem,
    stats: stats,
    categoryStats: categoryStats,
    releaseStats: releaseStats,
    queryStats: queryStats,
  };
})(window);
