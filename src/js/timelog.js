/* ============================================================
   timelog.js — 时间分配流水账
   极简录入 + 自动时长计算 + 分类占比统计
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;
  var UI = global.OpsDesk.UI;

  var viewDate = null;
  /* 是否跟随「今天」。
     true  —— 每次渲染都取当天，跨天后自动跟到新的一天；
     false —— 用户手动翻到了别的日期，固定住不再漂移。 */
  var followToday = true;
  var timerHandle = null;
  var timerStart = null;

  /* ---------------- 查询口径 ----------------
     scope 决定「围绕锚点日期看多大范围」，默认仍是当天 —— 日常打卡不受影响；
     需要倒查时再切到本月 / 本年 / 全部。 */
  var scope = 'day';
  var keyword = '';
  var category = 'all';

  var SCOPES = [
    { key: 'day', label: '当天' },
    { key: 'month', label: '本月' },
    { key: 'year', label: '本年' },
    { key: 'all', label: '全部' },
  ];

  /** 某个月的最后一天：'2026-02' -> '2026-02-28' */
  function monthEnd(ym) {
    var p = String(ym).split('-');
    return U.ymd(new Date(+p[0], +p[1], 0));
  }

  /** 锚点日期 + 范围 -> 起止日期与可读标签 */
  function rangeOf(scopeKey, anchor) {
    if (scopeKey === 'all') return { from: '', to: '', label: '全部时间' };
    if (scopeKey === 'year') {
      var y = anchor.slice(0, 4);
      return { from: y + '-01-01', to: y + '-12-31', label: y + ' 年' };
    }
    if (scopeKey === 'month') {
      var ym = anchor.slice(0, 7);
      return { from: ym + '-01', to: monthEnd(ym), label: ym.slice(0, 4) + ' 年 ' + ym.slice(5) + ' 月' };
    }
    return { from: anchor, to: anchor, label: U.friendlyFull(anchor) };
  }

  function logsInRange(from, to) {
    return (Store.state.timeLogs || []).filter(function (l) {
      if (from && l.date < from) return false;
      if (to && l.date > to) return false;
      return true;
    });
  }

  function tasksInRange(from, to) {
    return (Store.state.tasks || []).filter(function (t) {
      if (from && t.date < from) return false;
      if (to && t.date > to) return false;
      return true;
    });
  }

  /** 关键词与分类筛选（对流水） */
  function matchLog(l) {
    if (category !== 'all' && l.category !== category) return false;
    if (keyword) {
      var kw = keyword.toLowerCase();
      var hay = [
        l.desc || '',
        l.project ? Store.projectName(l.project) : '',
        Store.dictItem('timeCategory', l.category).label,
      ]
        .join(' ')
        .toLowerCase();
      if (hay.indexOf(kw) < 0) return false;
    }
    return true;
  }

  /** 按分类聚合一批流水（与 Store.categoryStats 同口径，只是换成任意集合） */
  function rangeStats(logs) {
    var buckets = Store.dict('timeCategory').map(function (c) {
      return { key: c.key, label: c.label, color: c.color, minutes: 0, count: 0 };
    });
    var map = {};
    buckets.forEach(function (b) {
      map[b.key] = b;
    });
    logs.forEach(function (l) {
      var b = map[l.category];
      if (!b) return;
      b.minutes += U.duration(l.startTime, l.endTime);
      b.count += 1;
    });
    var total = U.sum(buckets, function (b) {
      return b.minutes;
    });
    buckets.forEach(function (b) {
      b.pct = total ? Math.round((b.minutes / total) * 100) : 0;
    });
    return { total: total, buckets: buckets };
  }

  /** 流水里出现过的月份 / 年份，供导出时选择 */
  function distinctMonths() {
    var set = {};
    (Store.state.timeLogs || []).forEach(function (l) {
      if (/^\d{4}-\d{2}/.test(l.date || '')) set[l.date.slice(0, 7)] = true;
    });
    return Object.keys(set).sort().reverse();
  }

  function distinctYears() {
    var set = {};
    (Store.state.timeLogs || []).forEach(function (l) {
      if (/^\d{4}/.test(l.date || '')) set[l.date.slice(0, 4)] = true;
    });
    (Store.state.tasks || []).forEach(function (t) {
      if (/^\d{4}/.test(t.date || '')) set[t.date.slice(0, 4)] = true;
    });
    return Object.keys(set).sort().reverse();
  }

  /* ---------------- 分类自动推断 ---------------- */

  var CATEGORY_RULES = [
    {
      key: 'debug',
      words: ['排查', '定位', '调试', 'debug', '复现', '根因', '故障', '异常', '报错', 'oom', '排查中', 'fix', '修复'],
    },
    {
      key: 'meeting',
      words: ['会议', '评审', '讨论', '同步', '对齐', '汇报', '晨会', '周会', '例会', 'meeting', '对齐会', '沟通'],
    },
    {
      key: 'ops',
      words: ['运维', '部署', '发布', '巡检', '上线', '切流', '扩容', '配置', '监控', '告警', '值守', '值班', '部署流水线', 'ops', 'devops'],
    },
    {
      key: 'dev',
      words: ['开发', '编写', '实现', '编码', '重构', '脚本', '代码', '设计', '开发联调', 'coding', '开发', '写代码', '接口'],
    },
  ];

  /** 根据描述自动推断分类 */
  function inferCategory(text) {
    var t = String(text || '').toLowerCase();
    if (!t.trim()) return 'dev';
    for (var i = 0; i < CATEGORY_RULES.length; i++) {
      var words = CATEGORY_RULES[i].words;
      for (var j = 0; j < words.length; j++) {
        if (t.indexOf(words[j]) >= 0) return CATEGORY_RULES[i].key;
      }
    }
    return 'dev';
  }

  /** 计算时长（分钟），处理跨天 —— 委托给统一口径 U.duration */
  function durationOf(start, end) {
    return U.duration(start, end);
  }

  /* ---------------- 录入弹窗 ---------------- */

  /**
   * @param {Object} log    传入则为编辑
   * @param {Object} opts   { date: 'YYYY-MM-DD' } 指定默认日期
   *   默认日期口径：模块内新建用当前查看的日期；外部从总览等入口新建时
   *   显式传 date（通常是今天），避免把记录落到几天前的历史日期上。
   */
  function openEditor(log, opts) {
    opts = opts || {};
    var isEdit = !!log;
    var l = log
      ? U.clone(log)
      : { date: opts.date || viewDate || U.today(), startTime: U.nowTime(), endTime: '', desc: '', category: 'dev', project: null };

    var fDesc = U.el('input', {
      class: 'input',
      type: 'text',
      value: l.desc,
      placeholder: '例如：14:00-16:00 编写 Spark 脚本',
    });
    var fDate = global.OpsDesk.Picker.dateField({ value: l.date });
    var fStart = global.OpsDesk.Picker.timeField({ value: l.startTime });
    var fEnd = global.OpsDesk.Picker.timeField({
      value: l.endTime,
      relatedStart: function () {
        return fStart.value;
      },
    });
    var fCategory = U.el('select', { class: 'input' });
    var fProject = global.OpsDesk.Projects.picker({
      value: l.project || '',
      allowEmpty: true,
      emptyLabel: '不关联项目',
    });

    Store.dict('timeCategory').forEach(function (d) {
      fCategory.appendChild(U.el('option', { value: d.key, text: d.label, selected: d.key === l.category }));
    });

    var durHint = U.el('div', { class: 'hint', text: '填写起止时间后自动计算时长' });

    // 描述输入时自动推荐分类
    var autoTag = U.el('span', { class: 'chip chip-active hidden', text: '自动分类' });
    fDesc.addEventListener('input', function () {
      var guess = inferCategory(fDesc.value);
      var label = Store.dictItem('timeCategory', guess).label;
      fCategory.value = guess;
      autoTag.classList.remove('hidden');
      autoTag.textContent = '自动分类：' + label;
      updateDur();
    });

    function updateDur() {
      if (!fStart.value || !fEnd.value) {
        durHint.className = 'hint';
        durHint.textContent = '填写起止时间后自动计算时长';
        return;
      }
      var d = durationOf(fStart.value, fEnd.value);
      durHint.className = 'hint';
      durHint.textContent = '本次时长 ' + U.fmtDur(d) + '（' + d + ' 分钟）';
    }
    fStart.addEventListener('input', updateDur);
    fEnd.addEventListener('input', updateDur);
    updateDur();

    var body = U.el('div', { class: 'space-y-4' }, [
      U.el('div', {}, [
        U.el('label', { class: 'label', text: '做了什么 *' }),
        U.el('div', { class: 'flex gap-2' }, [fDesc, autoTag]),
      ]),
      U.el('div', { class: 'grid grid-cols-2 gap-4 sm:grid-cols-4' }, [
        U.el('div', {}, [U.el('label', { class: 'label', text: '日期' }), fDate.el]),
        U.el('div', {}, [U.el('label', { class: 'label', text: '开始' }), fStart.el]),
        U.el('div', {}, [U.el('label', { class: 'label', text: '结束' }), fEnd.el]),
        U.el('div', {}, [U.el('label', { class: 'label', text: '分类' }), fCategory]),
      ]),
      durHint,
      U.el('div', {}, [U.el('label', { class: 'label', text: '关联项目' }), fProject.el]),
    ]);

    var saveBtn = U.el('button', {
      class: 'btn btn-primary btn-lg',
      onclick: function () {
        var desc = fDesc.value.trim();
        if (!desc) {
          fDesc.classList.add('input-invalid');
          U.toast('请填写工作内容', 'error');
          fDesc.focus();
          return;
        }
        if (!fStart.value || !fEnd.value) {
          U.toast('请填写开始与结束时间', 'error');
          (fStart.value ? fEnd : fStart).focus();
          return;
        }
        var payload = {
          date: fDate.value || U.today(),
          startTime: fStart.value,
          endTime: fEnd.value,
          category: fCategory.value,
          desc: desc,
          project: fProject.getValue() || null,
        };
        if (isEdit) {
          Store.mutate(function (s) {
            var t = s.timeLogs.filter(function (x) { return x.id === l.id; })[0];
            if (!t) return;
            Object.assign(t, payload);
            /* 这条流水来自某个任务 → 记为「用户手动改过」，
               之后任务再变也不会覆盖描述 / 分类 / 项目 */
            if (t.taskId) t.manual = true;
            /* 时间与任务双向一致：这里改了时间，任务那边也一起改 */
            if (t.taskId) {
              s.tasks.forEach(function (x) {
                if (x.id !== t.taskId) return;
                x.date = payload.date;
                x.startTime = payload.startTime;
                x.endTime = payload.endTime;
                x.updatedAt = Date.now();
              });
            }
          }, 'timelog:update');
          U.toast(
            l.taskId ? '流水记录已更新（时间已同步到对应任务）' : '流水记录已更新',
            'success'
          );
        } else {
          Store.mutate(function (s) {
            s.timeLogs.push(
              Object.assign({ id: U.uid('tl'), createdAt: Date.now() }, payload)
            );
          }, 'timelog:create');
          U.toast('已记录 ' + U.fmtDur(durationOf(payload.startTime, payload.endTime)) + ' 工作时长', 'success');
        }
        m.close();
      },
    }, [isEdit ? '保存修改' : '记录']);

    var m = UI.modal({
      title: isEdit ? '编辑流水' : '记录时间段',
      subtitle: '填写描述后系统会自动归类',
      width: 'max-w-xl',
      body: body,
      footer: [
        U.el('button', { class: 'btn btn-lg', onclick: function () { m.close(); } }, ['取消']),
        saveBtn,
      ],
    });

    m.overlay.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
    return m;
  }

  /** 搜索框在整页重绘后需要把光标放回去 */
  var focusKeyword = false;

  /** 单条流水行（列表与跨天分组共用） */
  function logRow(l) {
    var c = Store.dictItem('timeCategory', l.category);
    var mins = durationOf(l.startTime, l.endTime);
    return U.el('div', { class: 'group relative flex items-center gap-3 px-4 py-2.5 row-hover' }, [
      U.el('div', { class: 'num w-[92px] shrink-0 text-[11px] text-mute' }, [
        U.el('span', { class: 'text-dim', text: l.startTime }),
        U.el('span', { class: 'mx-1', text: '–' }),
        U.el('span', { class: 'text-dim', text: l.endTime }),
      ]),
      U.el('span', {
        class: 'h-7 w-1 shrink-0 rounded-full',
        style: { background: c.color },
      }),
      U.el('div', { class: 'min-w-0 flex-[1_1_auto]' }, [
        U.el('div', { class: 'truncate text-[12.5px] text-ink', text: l.desc }),
        U.el('div', { class: 'mt-0.5 flex items-center gap-2 truncate text-[10.5px] text-mute' }, [
          U.el('span', { class: 'shrink-0', text: c.label }),
          l.project ? U.el('span', { class: 'truncate', text: '· ' + Store.projectName(l.project) }) : null,
          l.taskId
            ? U.el('span', {
                class: 'shrink-0 rounded border border-brand/40 px-1 text-[9.5px] leading-[14px] text-brand',
                title: '这条流水由已完成的任务自动生成，时间与任务保持一致',
                text: '来自任务',
              })
            : null,
        ]),
      ]),
      U.el('div', { class: 'num w-[46px] shrink-0 text-right text-[11.5px] font-semibold text-dim', text: U.fmtDur(mins) }),
      U.el('div', { class: 'absolute right-3 top-1/2 flex -translate-y-1/2 gap-1 opacity-0 transition-opacity group-hover:opacity-100' }, [
        U.el('button', {
          class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px]',
          title: '编辑',
          onclick: function () { openEditor(l); },
        }, ['✎']),
        U.el('button', {
          class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px]',
          title: '删除',
          onclick: function () {
            var fromTask = !!l.taskId;
            Store.mutate(function (s) {
              s.timeLogs = s.timeLogs.filter(function (x) { return x.id !== l.id; });
            }, 'timelog:delete');
            if (fromTask) {
              /* 这条是任务自动生成的：删掉它就等于「这个任务不计入时间」，
                 之后任务再被编辑也不会自动生成回来 */
              Store.ignoreTaskTimeLog(l.taskId);
              U.toast('已删除，该任务不再计入时间分配', 'success');
            } else {
              U.toast('记录已删除', 'success');
            }
          },
        }, ['🗑']),
      ]),
    ]);
  }

  /* ---------------- 导出（.xlsx） ---------------- */

  /**
   * 工作记录导出：时间流水 / 分类汇总 / 日程任务
   * @param {Object} opts {from, to, withLogs, withTasks}
   */
  function buildWorkSheets(opts) {
    var sheets = [];

    function byDateThenTime(a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return U.toMin(a.startTime) - U.toMin(b.startTime);
    }

    if (opts.withLogs) {
      var logs = logsInRange(opts.from, opts.to).slice().sort(byDateThenTime);
      sheets.push({
        name: '时间流水',
        header: ['日期', '开始', '结束', '时长(分钟)', '时长', '分类', '工作内容', '关联项目', '来源'],
        widths: [12, 8, 8, 12, 10, 10, 46, 16, 12],
        wrap: [6],
        rows: logs.map(function (l) {
          var mins = durationOf(l.startTime, l.endTime);
          return [
            l.date || '',
            l.startTime || '',
            l.endTime || '',
            mins,
            U.fmtDur(mins),
            Store.dictItem('timeCategory', l.category).label,
            l.desc || '',
            l.project ? Store.projectName(l.project) : '',
            l.taskId ? '来自任务' : '手动记录',
          ];
        }),
      });

      var st = rangeStats(logs);
      sheets.push({
        name: '分类汇总',
        header: ['分类', '条数', '时长(分钟)', '时长', '占比(%)'],
        widths: [14, 10, 14, 12, 12],
        rows: st.buckets
          .filter(function (b) {
            return b.count > 0;
          })
          .map(function (b) {
            return [b.label, b.count, b.minutes, U.fmtDur(b.minutes), b.pct];
          }),
      });
    }

    if (opts.withTasks) {
      var tasks = tasksInRange(opts.from, opts.to).slice().sort(byDateThenTime);
      sheets.push({
        name: '日程任务',
        header: ['日期', '开始', '结束', '任务标题', '项目', '状态', '优先级', '重点', '备注'],
        widths: [12, 8, 8, 46, 16, 10, 10, 8, 40],
        wrap: [3, 8],
        rows: tasks.map(function (t) {
          return [
            t.date || '',
            t.startTime || '',
            t.endTime || '',
            t.title || '',
            Store.projectName(t.project),
            Store.dictItem('taskStatus', t.status).label,
            Store.dictItem('priority', t.priority).label,
            t.flagship ? '是' : '',
            t.note || '',
          ];
        }),
      });
    }

    return sheets;
  }

  function openExportDialog() {
    var granSel = U.el('select', { class: 'input' });
    [
      { key: 'day', label: '按天' },
      { key: 'month', label: '按月' },
      { key: 'year', label: '按年' },
      { key: 'all', label: '全部时间' },
    ].forEach(function (g) {
      granSel.appendChild(
        U.el('option', { value: g.key, text: g.label, selected: g.key === scope })
      );
    });

    var valueHost = U.el('div', {});
    /** 当前选择对应的起止日期 */
    var currentRange = function () {
      return { from: '', to: '' };
    };

    function renderValue() {
      valueHost.innerHTML = '';
      var g = granSel.value;

      if (g === 'all') {
        valueHost.appendChild(U.el('div', { class: 'hint', text: '导出全部历史记录' }));
        currentRange = function () {
          return { from: '', to: '' };
        };
        return;
      }

      if (g === 'day') {
        var p = global.OpsDesk.Picker.dateField({ value: viewDate });
        valueHost.appendChild(p.el);
        currentRange = function () {
          var d = p.value || viewDate;
          return { from: d, to: d };
        };
        return;
      }

      var sel = U.el('select', { class: 'input' });
      var options = (g === 'month' ? distinctMonths() : distinctYears()).slice();
      var cur = g === 'month' ? viewDate.slice(0, 7) : viewDate.slice(0, 4);
      if (options.indexOf(cur) < 0) options.unshift(cur);
      options.forEach(function (o) {
        sel.appendChild(
          U.el('option', {
            value: o,
            text: g === 'month' ? o.slice(0, 4) + ' 年 ' + o.slice(5) + ' 月' : o + ' 年',
            selected: o === cur,
          })
        );
      });
      valueHost.appendChild(sel);
      currentRange = function () {
        var v = sel.value;
        return g === 'month'
          ? { from: v + '-01', to: monthEnd(v) }
          : { from: v + '-01-01', to: v + '-12-31' };
      };
    }
    granSel.addEventListener('change', renderValue);
    renderValue();

    var cbLogs = U.el('input', { type: 'checkbox', class: 'h-3.5 w-3.5' });
    cbLogs.checked = true;
    var cbTasks = U.el('input', { type: 'checkbox', class: 'h-3.5 w-3.5' });
    cbTasks.checked = true;

    function checkRow(label, hint, cb) {
      return U.el('label', { class: 'flex cursor-pointer items-start gap-2 rounded-lg border border-line/50 px-3 py-2' }, [
        cb,
        U.el('span', {}, [
          U.el('span', { class: 'text-[12.5px] text-ink', text: label }),
          U.el('span', { class: 'mt-0.5 block text-[11px] text-mute', text: hint }),
        ]),
      ]);
    }

    var m = UI.modal({
      title: '导出工作记录',
      subtitle: '生成 .xlsx，Excel / WPS 可直接打开',
      width: 'max-w-md',
      body: U.el('div', { class: 'space-y-3' }, [
        U.el('div', {}, [
          U.el('label', { class: 'label', text: '导出粒度' }),
          granSel,
        ]),
        U.el('div', {}, [U.el('label', { class: 'label', text: '时间范围' }), valueHost]),
        U.el('div', { class: 'space-y-2' }, [
          U.el('label', { class: 'label', text: '导出内容' }),
          checkRow('时间流水', '每条时间段、分类、时长，并附分类汇总', cbLogs),
          checkRow('日程任务', '任务标题、项目、状态、优先级、备注', cbTasks),
        ]),
      ]),
      footer: [
        U.el('button', {
          class: 'btn btn-lg',
          onclick: function () {
            m.close();
          },
        }, ['取消']),
        U.el('button', {
          class: 'btn btn-primary btn-lg',
          onclick: function () {
            if (!cbLogs.checked && !cbTasks.checked) {
              U.toast('至少勾选一项导出内容', 'warn');
              return;
            }
            var r = currentRange();
            var label = !r.from ? '全部时间' : r.from === r.to ? r.from : r.from + '至' + r.to;
            var sheets = buildWorkSheets({
              from: r.from,
              to: r.to,
              withLogs: cbLogs.checked,
              withTasks: cbTasks.checked,
            });
            var ok = global.OpsDesk.Xlsx.download('OpsDesk-工作记录-' + label + '.xlsx', sheets);
            U.toast(ok ? '已导出工作记录（' + label + '）' : '导出失败，请重试', ok ? 'success' : 'error');
            m.close();
          },
        }, ['导出 Excel']),
      ],
    });
    return m;
  }

  /* ---------------- 渲染 ---------------- */

  function render(root) {
    // 跟随今天时每次渲染都重取当天：跨天后回到本模块，日期自动跟到新的一天
    if (followToday || !viewDate) viewDate = U.today();

    var range = rangeOf(scope, viewDate);
    var logs = logsInRange(range.from, range.to)
      .filter(matchLog)
      .sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return U.toMin(a.startTime) - U.toMin(b.startTime);
      });
    var cat = rangeStats(logs);
    var filtered = !!keyword || category !== 'all';

    /** 按当前范围移动锚点日期（当天 ±1 天 / 本月 ±1 月 / 本年 ±1 年） */
    function shift(n) {
      if (scope === 'month') {
        var p = viewDate.split('-');
        viewDate = U.ymd(new Date(+p[0], +p[1] - 1 + n, 1));
      } else if (scope === 'year') {
        var q = viewDate.split('-');
        viewDate = U.ymd(new Date(+q[0] + n, +q[1] - 1, 1));
      } else {
        viewDate = U.ymd(U.addDays(U.parseYmd(viewDate), n));
      }
      followToday = false;
      global.OpsDesk.App.render();
    }

    /* 顶部 */
    var head = U.el('div', { class: 'flex flex-wrap items-center gap-2' });
    if (scope !== 'all') {
      head.appendChild(
        U.el('button', {
          class: 'btn btn-icon',
          title: scope === 'day' ? '前一天' : scope === 'month' ? '上个月' : '上一年',
          onclick: function () {
            shift(-1);
          },
        }, ['‹'])
      );
      var viewPicker = global.OpsDesk.Picker.dateField({
        value: viewDate,
        className: 'w-[150px]',
      });
      viewPicker.addEventListener('change', function () {
        viewDate = viewPicker.value;
        followToday = false;
        global.OpsDesk.Picker.closeAll();
        global.OpsDesk.App.render();
      });
      head.appendChild(viewPicker.el);
      head.appendChild(
        U.el('button', {
          class: 'btn btn-icon',
          title: scope === 'day' ? '后一天' : scope === 'month' ? '下个月' : '下一年',
          onclick: function () {
            shift(1);
          },
        }, ['›'])
      );
    }
    head.appendChild(
      U.el('button', {
        class: 'chip ' + (viewDate === U.today() ? 'chip-active' : ''),
        onclick: function () {
          viewDate = U.today();
          followToday = true;
          global.OpsDesk.App.render();
        },
      }, ['今天'])
    );

    /* 范围切换：默认当天，日常打卡不受影响；倒查时切到本月 / 本年 / 全部 */
    var scopeBox = U.el('div', { class: 'flex items-center gap-1 rounded-lg border border-line/60 p-0.5' });
    SCOPES.forEach(function (s) {
      scopeBox.appendChild(
        U.el('button', {
          class: 'chip ' + (scope === s.key ? 'chip-active' : ''),
          title: '查看范围：' + s.label,
          onclick: function () {
            scope = s.key;
            global.OpsDesk.App.render();
          },
        }, [s.label])
      );
    });
    head.appendChild(scopeBox);

    var catSel = U.el('select', {
      class: 'input h-[30px] w-auto py-0 text-[12px]',
      onchange: function (e) {
        category = e.target.value;
        global.OpsDesk.App.render();
      },
    });
    catSel.appendChild(U.el('option', { value: 'all', text: '全部分类', selected: category === 'all' }));
    Store.dict('timeCategory').forEach(function (d) {
      catSel.appendChild(U.el('option', { value: d.key, text: d.label, selected: category === d.key }));
    });
    head.appendChild(catSel);

    var kwInput = U.el('input', {
      class: 'input h-[30px] w-[190px] py-0 text-[12px]',
      type: 'search',
      placeholder: '搜索工作内容 / 项目…',
      value: keyword,
      oninput: U.debounce(function (e) {
        keyword = e.target.value.trim();
        // 整页重绘会把输入框换掉，这里记一笔，渲染完把光标放回去
        focusKeyword = true;
        global.OpsDesk.App.render();
      }, 220),
    });
    head.appendChild(kwInput);

    head.appendChild(
      U.el('button', {
        class: 'chip',
        title: '把「已完成」但还没有对应流水的任务补成时间流水',
        onclick: function () {
          var n = Store.backfillTaskTimeLogs();
          if (n > 0) {
            global.OpsDesk.App.render();
            U.toast('已按 ' + n + ' 个已完成任务补齐时间流水', 'success', 4000);
          } else {
            U.toast('没有需要补齐的任务', 'info');
          }
        },
      }, ['⟳ 按已完成任务补齐'])
    );
    head.appendChild(U.el('div', { class: 'flex-1' }));
    head.appendChild(
      U.el('button', {
        class: 'btn',
        title: '按天 / 按月 / 按年导出工作记录（Excel）',
        onclick: function () {
          openExportDialog();
        },
      }, ['⇩ 导出'])
    );

    // 快速打卡输入行
    var quickDesc = U.el('input', {
      class: 'input w-full',
      type: 'text',
      placeholder: '快速记录：14:00-16:00 编写 Spark 脚本（回车保存）',
    });
    head.appendChild(
      U.el('div', { class: 'flex w-full items-center gap-2 lg:w-auto lg:flex-1' }, [
        quickDesc,
        U.el('button', {
          class: 'btn btn-primary shrink-0',
          onclick: function () {
            var v = quickDesc.value.trim();
            if (!v) { U.toast('请先输入工作内容', 'warn'); quickDesc.focus(); return; }
            var m = /^(\d{1,2})\s*[:：]\s*(\d{2})\s*[-~—至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(v);
            if (m) {
              var start = U.pad(+m[1]) + ':' + m[2];
              var end = U.pad(+m[3]) + ':' + m[4];
              var desc = v.slice(m[0].length).trim() || v;
              Store.mutate(function (s) {
                s.timeLogs.push({
                  id: U.uid('tl'),
                  date: viewDate,
                  startTime: start,
                  endTime: end,
                  category: inferCategory(desc),
                  desc: desc,
                  project: null,
                  createdAt: Date.now(),
                });
              }, 'timelog:create');
              quickDesc.value = '';
              U.toast('已记录 ' + U.fmtDur(durationOf(start, end)) + '（' + Store.dictItem('timeCategory', inferCategory(desc)).label + '）', 'success');
            } else {
              openEditor();
            }
          },
        }, ['⏱ 记录']),
      ])
    );

    /* 统计区 */
    var donutBox = U.el('div', { class: 'panel' });
    donutBox.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: scope === 'day' ? '当日时间分配' : '区间时间分配' }),
        U.el('div', { class: 'num text-[11px] text-mute', text: range.label + ' · ' + logs.length + ' 条流水' }),
      ])
    );
    var donutBody = U.el('div', { class: 'px-5 py-4' });
    var chartWrap = U.el('div', { class: 'mx-auto w-[210px]' });
    chartWrap.appendChild(
      UI.donut(
        cat.buckets.map(function (b) {
          return { label: b.label, value: b.minutes, color: b.color };
        }),
        { size: 210, stroke: 24, centerLabel: '总时长' }
      )
    );
    donutBody.appendChild(chartWrap);

    var legend = U.el('div', { class: 'mt-4 space-y-2' });
    cat.buckets.forEach(function (b) {
      legend.appendChild(
        U.el('div', { class: 'flex items-center justify-between text-[11.5px]' }, [
          U.el('span', { class: 'flex items-center gap-1.5 text-dim' }, [
            U.el('span', { class: 'h-2 w-2 rounded-sm', style: { background: b.color } }),
            U.el('span', { text: b.label }),
            U.el('span', { class: 'text-mute', text: '(' + b.count + ')' }),
          ]),
          U.el('span', { class: 'num text-mute' }, [
            U.fmtDur(b.minutes) + ' · ' + b.pct + '%',
          ]),
        ])
      );
    });
    donutBody.appendChild(legend);
    donutBox.appendChild(donutBody);

    var barsBox = U.el('div', { class: 'panel' });
    barsBox.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: '分类占比' }),
        U.el('div', { class: 'text-[11px] text-mute', text: '总计 ' + U.fmtDur(cat.total) }),
      ])
    );
    var barsBody = U.el('div', { class: 'px-5 py-4' });
    barsBody.appendChild(
      UI.bars(
        cat.buckets.map(function (b) {
          return { label: b.label, value: b.minutes, color: b.color };
        })
      )
    );
    barsBox.appendChild(barsBody);

    /* 流水列表 */
    var listBox = U.el('div', { class: 'panel' });
    listBox.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: '流水明细' }),
        U.el('div', { class: 'flex items-center gap-2 text-[11px] text-mute' }, [
          U.el('span', { text: range.label + ' · 共 ' + logs.length + ' 条' }),
          filtered
            ? U.el('button', {
                class: 'chip chip-active',
                onclick: function () {
                  keyword = '';
                  category = 'all';
                  global.OpsDesk.App.render();
                },
              }, ['清除筛选'])
            : null,
        ]),
      ])
    );
    var listBody = U.el('div', { class: 'divide-y divide-line/40' });
    if (!logs.length) {
      listBody.appendChild(
        U.el('div', { class: 'flex h-32 flex-col items-center justify-center gap-2 text-center' }, [
          U.el('div', { class: 'text-2xl opacity-40', text: '⏱' }),
          U.el('div', {
            class: 'text-[13px] text-mute',
            text: filtered
              ? '当前筛选条件下没有匹配的流水'
              : scope === 'day'
              ? '这一天还没有时间记录'
              : '这个区间内还没有时间记录',
          }),
        ])
      );
    }

    // 跨天范围按日期分组倒序展示；当天视图只有一组，不加日期头
    var dates = [];
    var byDate = {};
    logs.forEach(function (l) {
      if (!byDate[l.date]) {
        byDate[l.date] = [];
        dates.push(l.date);
      }
      byDate[l.date].push(l);
    });
    dates.sort().reverse();
    dates.forEach(function (d) {
      if (scope !== 'day') {
        listBody.appendChild(
          U.el('div', {
            class: 'bg-raised/30 px-4 py-1.5 text-[11px] text-mute',
            text: U.friendlyFull(d) + ' · ' + byDate[d].length + ' 条',
          })
        );
      }
      byDate[d].forEach(function (l) {
        listBody.appendChild(logRow(l));
      });
    });
    listBox.appendChild(listBody);

    root.innerHTML = '';
    root.appendChild(
      U.el('div', { class: 'space-y-4 animate-fade-up' }, [
        U.el('div', {}, [
          U.el('h2', { class: 'text-[15px] font-bold text-ink', text: '时间分配流水账' }),
          U.el('div', {
            class: 'mt-0.5 text-[11.5px] text-mute',
            text: '极简打卡 · 自动识别时长与分类 · 默认看当天，可切本月 / 本年 / 全部并一键导出',
          }),
        ]),
        head,
        U.el('div', { class: 'auto-cols auto-cols-narrow' }, [
          U.el('div', { class: 'space-y-4' }, [donutBox, barsBox]),
          listBox,
        ]),
      ])
    );

    // 搜索框被整页重绘换掉了：把光标放回末尾，输入才不会被腰斩
    if (focusKeyword) {
      focusKeyword = false;
      kwInput.focus();
      try {
        var v = kwInput.value;
        kwInput.setSelectionRange(v.length, v.length);
      } catch (e) {
        /* 部分环境不支持 setSelectionRange，忽略即可 */
      }
    }
  }

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.TimeLog = {
    render: render,
    openEditor: openEditor,
    inferCategory: inferCategory,
    durationOf: durationOf,
    get viewDate() { return viewDate; },
    /** 是否处于「跟随今天」状态 */
    get followToday() { return followToday; },
    /** 当前查看范围：day | month | year | all */
    get scope() { return scope; },
    setScope: function (s) {
      scope = s === 'month' || s === 'year' || s === 'all' ? s : 'day';
    },
    /** 当前范围对应的起止日期与标签 */
    rangeOf: function () {
      return rangeOf(scope, viewDate || U.today());
    },
    buildWorkSheets: buildWorkSheets,
    openExportDialog: openExportDialog,
    /** 设置当前查看日期（供外部跳转/深链接使用）：显式指定即锁定该日期 */
    setViewDate: function (d) {
      if (!d) return;
      viewDate = d;
      followToday = false;
    },
    /** 回到「跟随今天」 */
    resetToToday: function () {
      viewDate = U.today();
      followToday = true;
    },
  };
})(window);
