/* ============================================================
   briefing.js — 晨会站会稿生成器
   场景：晨会是站会形式，1-2 分钟讲完，因此只讲结论、不展开细节。
   汇总：昨日产出 + 生产问题跟进 + 重点/长线推进 + 今日计划
   输出：精简 Markdown（可直接粘贴进群）+ 一键复制
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;

  var lastMarkdown = '';
  var lastPlain = '';
  var lastMeta = null;
  /* 站会日期锚点：
     null —— 跟随今天，跨天后自动跟到新的一天；
     字符串 —— 用户手动选过其它日期，固定住不再漂移（选回「今天」即恢复跟随）。 */
  var anchorDate = null;

  /* ---------------- 站会日期口径 ----------------
     站会稿是「站会当天」的东西：当天点生成，就出当天的稿，不默认出第二天。
     口径锚点 D（站会日期）默认今天，也允许手动改成别的日期（如提前准备次日站会）。
     全部相对表述按 D 推导：
       产出窗口 = [D-1, D]   前一自然日 + 站会当天已完成
       排期窗口 = [D, D+1]   站会当天 + 次日排期
                                                        */

  /** 日期前后平移 n 天 */
  function shiftDate(ymdStr, n) {
    return U.ymd(U.addDays(U.parseYmd(ymdStr), n));
  }

  /** 相对「今天」的中文日名（段落标题用：昨日 / 今日 / 明日） */
  function relDay(ymdStr) {
    var t = U.today();
    if (ymdStr === t) return '今日';
    if (ymdStr === U.yesterday()) return '昨日';
    if (ymdStr === U.tomorrow()) return '明日';
    return U.shortDate(ymdStr);
  }

  /** 当前站会日期：用户选过就沿用，否则今天 */
  function currentAnchor() {
    return anchorDate || U.today();
  }

  /** 规范化站会日期，非法值回退到今天 */
  function normalizeAnchor(v) {
    var s = String(v == null ? '' : v);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : U.today();
  }

  /* ---------------- 口径取数（正文与右栏概览共用，避免两处口径漂移） ---------------- */

  /** 产出窗口：[D-1, D] 内已完成的任务 */
  function pickCompleted(D) {
    var prev = shiftDate(D, -1);
    return Store.state.tasks.filter(function (t) {
      return t.status === 'done' && (t.date === prev || t.date === D);
    });
  }

  /** 排期窗口：[D, D+1] 内未完成的任务（站会当天在前） */
  function pickPlan(D) {
    var next = shiftDate(D, 1);
    return Store.state.tasks
      .filter(function (t) {
        return t.date === D || t.date === next;
      })
      .filter(function (t) {
        return t.status !== 'done';
      })
      .sort(function (a, b) {
        if (a.date !== b.date) return a.date === D ? -1 : 1;
        return U.toMin(a.startTime) - U.toMin(b.startTime);
      });
  }

  /** 生产问题：近 7 天，跟进中优先 */
  function pickIncidents() {
    var weekAgo = U.ymd(U.addDays(new Date(), -7));
    var all = Store.state.incidents.filter(function (i) {
      return i.date >= weekAgo;
    });
    var tracking = all.filter(function (i) { return i.status !== 'resolved'; });
    var resolved = all.filter(function (i) { return i.status === 'resolved'; });
    tracking.sort(newestFirst);
    resolved.sort(newestFirst);
    return { all: all, tracking: tracking, resolved: resolved };
  }

  /** 重点项目：旗舰项目 + 标记为长线的任务 */
  function pickFocus() {
    var s = Store.state;
    var flagshipProjects = s.projects.filter(function (p) {
      return p.flagship;
    });
    var focusItems = [];
    flagshipProjects.forEach(function (p) {
      var pt = s.tasks.filter(function (t) {
        return t.project === p.id && (t.flagship || t.status === 'doing' || t.status === 'blocked');
      });
      // 长线任务优先，其次进行中
      pt.sort(function (a, b) {
        var av = (a.flagship ? 0 : 1) + (a.status === 'doing' ? 0 : 1);
        var bv = (b.flagship ? 0 : 1) + (b.status === 'doing' ? 0 : 1);
        return av - bv;
      });
      var main = pt[0];
      var detail = '';
      var note = '';
      if (main) {
        detail = main.title;
        note = main.note || '';
        // 同项目下其它长线任务也带一句，保证关键事项不被折叠掉
        var others = pt.slice(1).filter(function (t) { return t.flagship; });
        if (others.length) {
          detail += '、' + others.map(function (t) { return t.title; }).join('、');
        }
      }
      focusItems.push({ label: p.name, detail: detail, note: note });
    });
    // 非旗舰项目、但单独标记为长线推进中的任务
    s.tasks.forEach(function (t) {
      if (!t.flagship) return;
      if (flagshipProjects.some(function (p) { return p.id === t.project; })) return;
      focusItems.push({ label: t.title, detail: '', note: t.note || '' });
    });
    return focusItems;
  }

  /* ---------------- 时间投入（时间流水账） ----------------
     站会要能回答「昨天时间花在哪了」，所以把时间流水账也并进稿子。
     但时间流水里有一部分本来就是任务自动生成的（带 taskId），
     那部分和「昨日产出」里的任务是同一件事，讲两遍就是重复，
     所以只取与任务不重复的流水。 */

  /** 标题归一化：判断流水描述是否与任务标题说的是同一件事 */
  function normText(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, '')
      .replace(/[，,。.、：:；;！!？?（）()「」【】]/g, '')
      .toLowerCase();
  }

  /** 字符二元组集合（中文没有词边界，按 2 字一组切，够用来判相似度） */
  function bigrams(s) {
    var out = {};
    for (var i = 0; i < s.length - 1; i++) {
      out[s.slice(i, i + 2)] = true;
    }
    return out;
  }

  /**
   * 两段文字是不是在说同一件事（宽松判重）。
   * 用「字符二元组包含率」：短的那条有多少比例被长的那条覆盖。
   * 例：「第 2 批次节点流量切换」与「完成第 2 批次 8 个节点流量切换」
   *     包含率 0.89 → 判为同一件事，前者不再重复进稿。
   * 只在两边都足够长时才启用，避免「开会」这类短词误伤。
   */
  function sameThing(a, b) {
    var x = normText(a);
    var y = normText(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.length < 4 || y.length < 4) return false;
    var bx = bigrams(x);
    var by = bigrams(y);
    var small = x.length <= y.length ? bx : by;
    var large = x.length <= y.length ? by : bx;
    var hit = 0;
    Object.keys(small).forEach(function (g) {
      if (large[g]) hit++;
    });
    var size = Object.keys(small).length;
    if (!size) return false;
    return hit / size >= 0.75;
  }

  /**
   * 时间投入：产出窗口 [D-1, D] 内的流水，剔除与任务重复的。
   *
   * 重复判定（命中任一即算重复）：
   *   1) 流水的 taskId 指向稿里已经讲过的任务 —— 这条流水本来就是
   *      任务自动生成的，任务已经在「昨日产出」里讲过
   *   2) 流水描述与稿里讲过的任务说的是同一件事 —— 手工补录的同一件事，
   *      字面完全相同或高度相似都算重复
   *
   * @param {string} D 站会日期
   * @param {Array} shownTasks 稿里「昨日产出」已经列出的任务
   * @returns {{logs: Array, dup: number}} logs 按开始时间升序
   */
  function pickTimeLogs(D, shownTasks) {
    var prev = shiftDate(D, -1);
    var inWindow = Store.state.timeLogs.filter(function (l) {
      return l.date === prev || l.date === D;
    });

    var covered = shownTasks || [];
    var coveredIds = {};
    covered.forEach(function (t) {
      coveredIds[t.id] = true;
    });

    var logs = [];
    var dup = 0;
    inWindow.forEach(function (l) {
      var dupByTask = !!(l.taskId && coveredIds[l.taskId]);
      var dupByTitle = covered.some(function (t) {
        return sameThing(t.title, l.desc);
      });
      if (dupByTask || dupByTitle) {
        dup++;
        return;
      }
      logs.push(l);
    });

    logs.sort(function (a, b) {
      return U.toMin(a.startTime) - U.toMin(b.startTime);
    });
    return { logs: logs, dup: dup };
  }

  /** 时间构成：按分类汇总时长（长的在前） */
  function timeBreakdown(logs) {
    var map = {};
    var order = [];
    logs.forEach(function (l) {
      var key = l.category || 'dev';
      if (!map[key]) {
        map[key] = 0;
        order.push(key);
      }
      map[key] += U.duration(l.startTime, l.endTime);
    });
    return order
      .map(function (k) {
        return {
          key: k,
          label: Store.dictItem('timeCategory', k).label,
          minutes: map[k],
        };
      })
      .sort(function (a, b) {
        return b.minutes - a.minutes;
      });
  }

  /** 产出窗口：前一自然日 + 站会当天已完成的任务（最近完成的排前面） */
  function pickCompletedSorted(D) {
    var list = pickCompleted(D).slice();
    list.sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return list;
  }

  /** 某站会日期口径下的数据来源统计（右栏概览用，与正文口径一致） */
  function sourceStats(D) {
    var planOnDay = Store.state.tasks.filter(function (t) {
      return t.date === D && t.status !== 'done';
    });
    var shownTasks = pickCompletedSorted(D).slice(0, LIMITS.completed);
    var timeInfo = pickTimeLogs(D, shownTasks);
    return {
      done: pickCompleted(D).length,
      open: pickIncidents().tracking.length,
      focus: pickFocus().length,
      plan: planOnDay.length,
      time: timeInfo.logs.length,
      timeDup: timeInfo.dup,
    };
  }

  /* ---------------- 站会容量预算 ----------------
     站会 1-2 分钟 ≈ 口播 200-400 字。
     规则：每条一行、只讲结论；超出上限的条目折叠，明细回源到对应模块查看。
     跟进中的故障优先保留（风险项），已解决的一句话带过。            */

  var LIMITS = {
    completed: 3,  // 昨日产出最多几条
    tracking: 2,   // 跟进中故障最多几条
    resolved: 2,   // 已解决故障最多几条
    focus: 2,      // 重点项目最多几项
    plan: 3,       // 站会当天的排期最多几条
    planNext: 2,   // 次日排期最多几条
    blocked: 2,    // 阻塞项最多几条
    timeLogs: 3,   // 时间投入最多列几条（还要受口播预算约束）
  };
  var NOTE_MAX = 22; // 单条附注最长字数
  var TIME_DESC_MAX = 18; // 单条流水描述最长字数
  var SPOKEN_LIMIT = 120; // 站会时长上限（秒）

  /** 按日期+发生时刻倒序 */
  function newestFirst(a, b) {
    var ka = (a.date || '') + (a.occurredAt || '');
    var kb = (b.date || '') + (b.occurredAt || '');
    return kb < ka ? -1 : kb > ka ? 1 : 0;
  }

  /**
   * 组装「时间投入」段落。
   *
   * 条目不是全放：站会稿必须 1-2 分钟念得完，所以按**剩余口播预算**
   * 逐条装，装不下的折叠成「另有 N 条」，不硬塞（硬塞只会变成噪音）。
   *
   * @param {Array} logs    去重后的流水（按开始时间升序）
   * @param {number} minutes 总时长（分钟）
   * @param {number} dup     因与任务重复而剔除的条数
   * @param {number} rest    剩余口播秒数
   * @param {string} title   段落标题
   * @returns {{md: string[], plain: string[]}|null}
   */
  function buildTimeBlock(logs, minutes, dup, rest, title) {
    if (!logs.length) return null;

    var md = [];
    var plain = [];

    /* 汇总行：总时长 + 条数 + 分类构成 */
    var cats = timeBreakdown(logs).slice(0, 2);
    var summary = '合计 ' + U.fmtDur(minutes) + ' · ' + logs.length + ' 条记录';
    var summaryPlain = '合计 ' + U.fmtDur(minutes) + '，' + logs.length + ' 条';
    if (cats.length) {
      summary += ' · ' + cats.map(function (c) {
        return c.label + ' ' + U.fmtDur(c.minutes);
      }).join(' · ');
      summaryPlain += '：' + cats.map(function (c) {
        return c.label + ' ' + U.fmtDur(c.minutes);
      }).join('、');
    }

    /* 条目：先按「花的时间多少」挑最值得说的几条，再按时间顺序展示 */
    var picked = logs.slice().sort(function (a, b) {
      return U.duration(b.startTime, b.endTime) - U.duration(a.startTime, a.endTime);
    }).slice(0, LIMITS.timeLogs);
    picked.sort(function (a, b) {
      return U.toMin(a.startTime) - U.toMin(b.startTime);
    });

    var lines = [{ md: summary, plain: summaryPlain }];
    picked.forEach(function (l) {
      var dur = U.duration(l.startTime, l.endTime);
      var desc = U.trunc(l.desc || '（无描述）', TIME_DESC_MAX);
      var brief = desc + ' · ' + U.fmtDur(dur);
      // 起止时间不全时只报时长，不拼出「08:00-」这种半截时间段
      var range = l.startTime && l.endTime ? l.startTime + '-' + l.endTime + ' ' : '';
      var full = range + brief;
      var proj = Store.projectName(l.project);
      if (proj && proj !== '未分配') full += ' · ' + proj;
      lines.push({ md: full, plain: brief });
    });

    /* 按剩余预算逐条装 */
    var used = 0;
    var kept = [];
    for (var i = 0; i < lines.length; i++) {
      var cost = U.speakSeconds(lines[i].md);
      if (used + cost > rest) break;
      used += cost;
      kept.push(lines[i]);
    }
    if (!kept.length) return null;

    /* 剩下的折成一句（放得下才放） */
    var shown = kept.length - 1; // 减去汇总行
    var more = logs.length - shown;
    if (more > 0) {
      var moreLine = { md: '…另有 ' + more + ' 条记录', plain: '…另有 ' + more + ' 条记录' };
      var moreCost = U.speakSeconds(moreLine.md);
      if (used + moreCost <= rest) {
        kept.push(moreLine);
        used += moreCost;
      }
    }

    md.push('## ⏱ ' + title);
    plain.push('⏱ ' + title);
    md.push('');
    plain.push('');
    kept.forEach(function (line) {
      md.push('- ' + line.md);
      plain.push('· ' + line.plain);
    });
    md.push('');
    plain.push('');

    return { md: md, plain: plain, shown: shown, total: logs.length, dup: dup };
  }

  /* ---------------- 聚合 + 组装 ---------------- */

  /**
   * 生成晨会站会稿 Markdown
   * @param {string} [anchor] 站会日期（YYYY-MM-DD），默认今天
   * 读取范围：前一自然日/当天已完成任务 + 近 7 天生产问题 + 重点/长线项目 + 当天/次日排期
   */
  function buildMarkdown(anchor) {
    var s = Store.state;
    /* 站会日期锚点：默认今天（当天点生成就出当天的稿），不默认明天 */
    var D = normalizeAnchor(anchor || currentAnchor());
    // 生成的就是今天 → 保持跟随态，跨天后锚点自动跟到新的一天
    anchorDate = D === U.today() ? null : D;
    var prev = shiftDate(D, -1);
    var next = shiftDate(D, 1);

    /* ---- 1. 核心产出：前一自然日 + 站会当天已完成（最近完成的排前面） ---- */
    var completed = pickCompletedSorted(D);

    /* ---- 2. 生产问题：近 7 天，跟进中优先 ---- */
    var inc = pickIncidents();
    var recent = inc.all;
    var tracking = inc.tracking;
    var resolved = inc.resolved;

    /* ---- 3. 重点项目：旗舰项目 + 标记为长线的任务 ---- */
    var focusItems = pickFocus();

    /* ---- 4. 站会当天/次日排期（未完成） ----
       排期按「天」分配配额，而不是从混合列表里硬截前 N 条：
       否则当天的排期一多，次日会被整体挤出稿子，站台就不知道明天要做什么。 */
    var planTasks = pickPlan(D);
    var planOnDay = planTasks.filter(function (t) { return t.date === D; }).slice(0, LIMITS.plan);
    var planOnNext = planTasks.filter(function (t) { return t.date !== D; }).slice(0, LIMITS.planNext);
    var planShown = planOnDay.concat(planOnNext);
    var planRest = planTasks.length - planShown.length;

    /* ---- 5. 阻塞项：不限日期，站会最需要被听见的问题 ---- */
    var blocked = s.tasks.filter(function (t) {
      return t.status === 'blocked';
    });
    blocked.sort(function (a, b) {
      return (a.priority || '').localeCompare(b.priority || '');
    });

    /* ---- 组装 ----
       同时产出两版：
         md    —— Markdown 版（页面预览 / 导出 .md），带全部细节
         plain —— 纯文本版（粘到微信/群里），去掉标记与只适合「细看」的修饰
                  （进展摘要、备注、汇报人、口播自检页脚），口播更干净。 */
    var md = [];
    var plain = [];

    /** 段落标题 */
    function head(text) {
      md.push('## ' + text);
      plain.push(text);
    }
    /** 列表条目；plainText 为纯文本版的精简措辞，省略则与 Markdown 版一致 */
    function item(text, plainText) {
      md.push('- ' + text);
      plain.push('· ' + (plainText == null ? text : plainText));
    }
    /** 空行 */
    function gap() {
      md.push('');
      plain.push('');
    }

    var title = '晨会 · ' + U.shortDate(D) + ' ' + U.weekCn(U.parseYmd(D));
    md.push('# ' + title);
    plain.push('【' + title + '】');
    gap();
    // 口径说明：纯文本版去掉「汇报人：我」——发到群里没人需要看这个
    md.push('> ' + U.friendlyDate(prev) + '至今 ｜ 汇报人：我');
    plain.push(U.friendlyDate(prev) + '至今');
    gap();

    /* 1. 核心产出 */
    head('📝 ' + relDay(prev) + '产出');
    gap();
    if (completed.length) {
      completed.slice(0, LIMITS.completed).forEach(function (t) {
        item('✅ ' + t.title + ' · ' + Store.projectName(t.project));
      });
      if (completed.length > LIMITS.completed) {
        item('…另有 ' + (completed.length - LIMITS.completed) + ' 项已完成');
      }
    } else {
      item(relDay(prev) + '无已完成任务');
    }
    gap();

    /* 时间投入段落插在「昨日产出」之后 —— 但内容最后才拼：
       要先知道前面各段占了多少口播预算，才能决定这一段还能列几条。 */
    var timeSlot = md.length;

    /* 2. 生产问题
       已解决排在前面：站会先讲「昨天解决了什么问题」，跟进中的风险随后补上。 */
    head('🚨 生产问题');
    gap();
    if (recent.length) {
      var shown = 0;
      resolved.slice(0, LIMITS.resolved).forEach(function (i) {
        item('✅ ' + i.title + ' · 已解决');
        shown++;
      });
      tracking.slice(0, LIMITS.tracking).forEach(function (i) {
        var st = Store.dictItem('incidentStatus', i.status);
        var brief = '⏳ ' + i.title + ' · ' + st.label;
        var line = brief;
        if (i.solution) line += '（' + U.trunc(i.solution, NOTE_MAX) + '）';
        // 纯文本版不展开处置进展：口播只报标题和状态，明细回源到故障模块查
        item(line, brief);
        shown++;
      });
      var rest = recent.length - shown;
      if (rest > 0) item('…另有 ' + rest + ' 起故障');
    } else {
      item('近 7 天无生产问题');
    }
    gap();

    /* 3. 重点项目 */
    head('🎯 重点项目');
    gap();
    if (focusItems.length) {
      focusItems.slice(0, LIMITS.focus).forEach(function (it) {
        var brief = it.label + (it.detail ? '（' + it.detail + '）' : '');
        var line = brief;
        if (it.note) line += ' · ' + U.trunc(it.note, NOTE_MAX);
        // 纯文本版省略备注：备注是给页面细看的，不进群消息
        item(line, brief);
      });
      if (focusItems.length > LIMITS.focus) {
        item('…另有 ' + (focusItems.length - LIMITS.focus) + ' 个重点项目');
      }
    } else {
      item('暂无重点/长线事项');
    }
    gap();

    /* 4. 站会当天计划（阻塞项优先报） */
    head('📅 ' + relDay(D) + '计划');
    gap();
    if (blocked.length) {
      blocked.slice(0, LIMITS.blocked).forEach(function (t) {
        item(
          '⚠️ 阻塞：' + t.title + (t.note ? ' — ' + U.trunc(t.note, NOTE_MAX) : ''),
          '⚠️ 阻塞：' + t.title
        );
      });
      gap();
    }
    if (planShown.length) {
      planShown.forEach(function (t) {
        // 非站会当天的排期加日名标签，避免「今日/次日」混在一段里看不出归属
        var line = (t.date === D ? '' : relDay(t.date) + ' ') +
          t.startTime + '-' + t.endTime + ' ' + t.title + ' · ' + Store.projectName(t.project);
        if (t.priority === 'P0') line += ' P0';
        item(line);
      });
      if (planRest > 0) {
        item('…另有 ' + planRest + ' 项排期未展开');
      }
    } else if (!blocked.length) {
      item(relDay(D) + '暂无排期');
    }
    gap();

    /* ---- 5. 时间投入：窗口内、与任务不重复的流水 ----
       放到最后拼装：前面的段落占掉多少预算，决定这一段还能列几条。
       重复的流水（任务自动生成的 / 与已完成任务同名的）不进稿，
       避免同一件事在稿子里讲两遍。 */
    var timeInfo = pickTimeLogs(D, completed.slice(0, LIMITS.completed));
    var timeLogs = timeInfo.logs;
    var timeMinutes = U.sum(timeLogs, function (l) {
      return U.duration(l.startTime, l.endTime);
    });
    var timeShown = 0;
    if (timeLogs.length) {
      /* 剩余口播预算：总上限减去已经用掉的，再留出标题与空行 */
      var usedText = md.join('\n')
        .replace(/^[#>\-*\|\s]+/gm, '')
        .replace(/[`*]/g, '')
        .replace(/\s+/g, ' ');
      var restSec = SPOKEN_LIMIT - U.speakSeconds(usedText) - 2;
      var timeBlock = buildTimeBlock(
        timeLogs, timeMinutes, timeInfo.dup, restSec,
        relDay(prev) + '时间投入'
      );
      if (timeBlock) {
        timeShown = timeBlock.shown;
        md.splice.apply(md, [timeSlot, 0].concat(timeBlock.md));
        plain.splice.apply(plain, [timeSlot, 0].concat(timeBlock.plain));
      }
    }

    /* ---- 正文到此结束 ----
       正文与页脚分开构建：页脚是「口播时长 / 条目统计」这类自检信息，
       只给页面预览看，对「念给同事听」和「粘到微信」都是噪音，
       因此不进纯文本版。 */
    var bodyText = md.join('\n');

    /* 口播时长自检（只算正文，不含页脚） */
    var visible = bodyText
      .replace(/^[#>\-*\|\s]+/gm, '')
      .replace(/[`*]/g, '')
      .replace(/\s+/g, ' ');
    var seconds = U.speakSeconds(visible);
    var chars = visible.replace(/\s/g, '').length;
    var over = seconds > SPOKEN_LIMIT;

    md.push('---');
    md.push('');
    md.push(
      '> ' + (over ? '⚠️ ' : '') + '口播约 ' + U.fmtSeconds(seconds) +
      (over ? '，已超站会时长，建议精简' : '，适合 1-2 分钟站会') +
      ' ｜ 已完成 ' + completed.length + ' · 故障 ' + recent.length +
      ' · 重点 ' + focusItems.length + ' · 排期 ' + planTasks.length +
      ' · 时间 ' + timeLogs.length + ' 条'
    );

    var meta = {
      anchorDate: D,
      completedCount: completed.length,
      incidentCount: recent.length,
      flagshipCount: focusItems.length,
      planCount: planTasks.length,
      blockedCount: blocked.length,
      timeLogCount: timeLogs.length,
      timeLogMinutes: timeMinutes,
      timeLogShown: timeShown,
      timeLogDup: timeInfo.dup,
      seconds: seconds,
      chars: chars,
      over: over,
      generatedAt: Date.now(),
    };

    var text = md.join('\n');
    lastMeta = meta;
    // build() 是生成结果的唯一入口：结果在此落地，
    // 保证任何调用方（含右栏复制按钮）拿到的都是最新内容
    lastMarkdown = text;
    // 纯文本版：去掉全部 Markdown 标记与页脚，可直接粘到微信/群里
    lastPlain = plain.join('\n').replace(/\n+$/, '');
    return text;
  }

  /* ---------------- 渲染 ---------------- */

  function render(root) {
    var anchor = currentAnchor();

    var preview = U.el('div', {
      class: 'md-body max-h-[520px] overflow-y-auto px-5 py-4',
    });
    preview.innerHTML = lastMarkdown
      ? U.mdToHtml(lastMarkdown)
      : '<p class="text-mute">尚未生成站会稿。点击右上角「生成站会稿」按钮，系统会自动读取昨日产出、生产问题跟进与重点项目进展，生成 1-2 分钟可念完的精简稿（默认按今天的站会口径出稿）。</p>';

    var metaRow = lastMeta
      ? U.el('div', { class: 'flex flex-wrap items-center gap-2 text-[11px] text-mute' }, [
          lastMeta.seconds
            ? U.el('span', {
                class: 'chip ' + (lastMeta.over ? 'chip-warn' : 'chip-active'),
                text: '口播 ' + U.fmtSeconds(lastMeta.seconds),
              })
            : null,
          U.el('span', { class: 'chip', text: '站会日 ' + U.shortDate(lastMeta.anchorDate || anchor) }),
          U.el('span', { class: 'chip', text: '已完成 ' + lastMeta.completedCount + ' 项' }),
          U.el('span', { class: 'chip', text: '故障 ' + lastMeta.incidentCount + ' 起' }),
          U.el('span', { class: 'chip', text: '重点 ' + lastMeta.flagshipCount + ' 项' }),
          U.el('span', { class: 'chip', text: '排期 ' + lastMeta.planCount + ' 项' }),
          lastMeta.timeLogCount
            ? U.el('span', {
                class: 'chip',
                title: '时间流水 ' + lastMeta.timeLogCount + ' 条，其中 ' + lastMeta.timeLogDup + ' 条与任务重复已去重',
                text: '工时 ' + U.fmtDur(lastMeta.timeLogMinutes),
              })
            : null,
          U.el('span', { class: 'num ml-auto', text: '生成于 ' + U.relTime(lastMeta.generatedAt) }),
        ])
      : null;

    /* 右侧：数据来源概览（口径与正文一致，跟随站会日期） */
    var sourcePanel = U.el('div', { class: 'panel' });
    sourcePanel.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: '数据来源' }),
        U.el('span', { class: 'text-[10.5px] text-mute', text: '实时读取' }),
      ])
    );
    var srcBody = U.el('div', { class: 'space-y-2 px-4 py-3' });

    /** 按站会日期重画数据来源（改日期后原地刷新，不整页重绘） */
    function renderSources(D) {
      srcBody.innerHTML = '';
      var st = sourceStats(D);
      var sources = [
        { label: '已完成任务', value: st.done, hint: relDay(shiftDate(D, -1)) + '至今' },
        { label: '跟进中故障', value: st.open, hint: '近 7 天未解决' },
        { label: '重点 / 长线任务', value: st.focus, hint: '领导关注' },
        { label: '站会日排期', value: st.plan, hint: relDay(D) + '待办' },
        {
          label: '时间流水',
          value: st.time,
          hint: st.timeDup
            ? relDay(shiftDate(D, -1)) + '至今 · 已去重 ' + st.timeDup + ' 条'
            : relDay(shiftDate(D, -1)) + '至今',
        },
      ];
      sources.forEach(function (src) {
        srcBody.appendChild(
          U.el('div', { class: 'flex items-center justify-between rounded-lg border border-line/50 bg-raised/40 px-3 py-2' }, [
            U.el('div', {}, [
              U.el('div', { class: 'text-[12px] text-dim', text: src.label }),
              U.el('div', { class: 'text-[10px] text-mute', text: src.hint }),
            ]),
            U.el('span', { class: 'num text-[16px] font-bold text-brand', text: String(src.value) }),
          ])
        );
      });
    }
    renderSources(anchor);
    sourcePanel.appendChild(srcBody);

    /* 快捷入口 */
    var quick = U.el('div', { class: 'panel' });
    quick.appendChild(
      U.el('div', { class: 'panel-head' }, [U.el('div', { class: 'panel-title', text: '快捷操作' })])
    );
    var qBody = U.el('div', { class: 'space-y-2 px-4 py-3' });
    [
      { label: '录入生产问题', fn: function () { global.OpsDesk.Incidents.openEditor(null); } },
      { label: '新建日程任务', fn: function () { global.OpsDesk.Tasks.openEditor(null, { date: U.today() }); } },
      { label: '记录时间段', fn: function () { global.OpsDesk.TimeLog.openEditor(null, { date: U.today() }); } },
      { label: '查看今日时间线', fn: function () { global.OpsDesk.App.go('tasks'); } },
    ].forEach(function (a) {
      qBody.appendChild(
        U.el('button', {
          class: 'btn w-full justify-start',
          onclick: a.fn,
        }, [a.label])
      );
    });
    quick.appendChild(qBody);

    /* 主操作区 */
    /* 站会日期：默认今天（当天点生成就出当天的稿）；可手动改成别的日期 */
    var fDate = global.OpsDesk.Picker.dateField({ value: currentAnchor() });
    fDate.trigger.classList.add('num');
    fDate.trigger.setAttribute('aria-label', '选择站会日期');
    fDate.trigger.title = '站会日期（默认今天）';
    var dateHint = U.el('span', { class: 'text-[10.5px] text-mute' });

    function syncDateHint() {
      var d = normalizeAnchor(fDate.value || U.today());
      dateHint.textContent = '站会日 ' + U.shortDate(d) +
        (d === U.today() ? '（今天）' : '（' + U.friendlyDate(d) + '）') +
        ' · 口径 ' + U.friendlyDate(shiftDate(d, -1)) + '至今';
    }
    fDate.addEventListener('change', function () {
      var d = normalizeAnchor(fDate.value);
      // 选中「今天」即恢复跟随：跨天后站会锚点自动跟到新的一天
      anchorDate = d === U.today() ? null : d;
      syncDateHint();
      renderSources(currentAnchor());
    });
    syncDateHint();

    var genBtn = U.el('button', {
      class: 'btn btn-primary btn-lg',
      onclick: function () {
        var d = normalizeAnchor(fDate.value || U.today());
        buildMarkdown(d);
        global.OpsDesk.App.render();
        U.toast('站会稿已生成 · ' + U.shortDate(d) + ' · 口播约 ' + U.fmtSeconds(lastMeta.seconds), 'success');
      },
    }, ['⚡ 生成站会稿']);

    var copyPlainBtn = U.el('button', {
      class: 'btn btn-lg',
      title: '复制纯文本（无 Markdown 标记），可直接粘贴到微信/群里',
      onclick: function () {
        if (!lastPlain) {
          U.toast('请先生成站会稿', 'warn');
          return;
        }
        U.copy(lastPlain).then(function (ok) {
          if (ok) U.toast('已复制纯文本，可直接粘到微信', 'success');
          else U.toast('复制失败，请手动选择文本', 'error');
        });
      },
    }, ['📋 复制纯文本']);

    var copyBtn = U.el('button', {
      class: 'btn btn-lg',
      title: '复制 Markdown 源码（适合 Obsidian / 文档）',
      onclick: function () {
        if (!lastMarkdown) {
          U.toast('请先生成站会稿', 'warn');
          return;
        }
        U.copy(lastMarkdown).then(function (ok) {
          if (ok) U.toast('已复制 Markdown 到剪贴板', 'success');
          else U.toast('复制失败，请手动选择文本', 'error');
        });
      },
    }, ['📋 复制 Markdown']);

    var dlBtn = U.el('button', {
      class: 'btn btn-lg',
      onclick: function () {
        if (!lastMarkdown) {
          U.toast('请先生成站会稿', 'warn');
          return;
        }
        var blob = new Blob([lastMarkdown], { type: 'text/markdown;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = U.el('a', { href: url, download: '晨会站会稿-' + currentAnchor() + '.md' });
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        U.toast('已导出 Markdown 文件', 'success');
      },
    }, ['⬇ 导出']);

    root.innerHTML = '';
    root.appendChild(
      U.el('div', { class: 'space-y-4 animate-fade-up' }, [
        U.el('div', { class: 'flex flex-wrap items-start justify-between gap-3' }, [
          U.el('div', {}, [
            U.el('h2', { class: 'text-[15px] font-bold text-ink', text: '晨会汇报生成器' }),
            U.el('div', { class: 'mt-0.5 text-[11.5px] text-mute', text: '站会 1-2 分钟：只讲结论，明细回源到各模块查看' }),
          ]),
          U.el('div', { class: 'flex flex-wrap items-center gap-2' }, [
            U.el('label', { class: 'flex items-center gap-2' }, [
              U.el('span', { class: 'text-[11.5px] text-mute', text: '站会日期' }),
              fDate.el,
            ]),
            dateHint,
            genBtn,
            copyPlainBtn,
            copyBtn,
            dlBtn,
          ]),
        ]),
        U.el('div', { class: 'auto-cols auto-cols-narrow' }, [
          U.el('div', { class: 'panel overflow-hidden' }, [
            U.el('div', { class: 'panel-head' }, [
              U.el('div', { class: 'panel-title', text: '站会稿预览' }),
              metaRow,
            ]),
            preview,
            U.el('div', { class: 'border-t border-line/60 bg-raised/30 px-5 py-3' }, [
              U.el('div', { class: 'kicker mb-1.5', text: 'Markdown 源码' }),
              U.el('pre', {
                class: 'num scroll-y max-h-56 whitespace-pre-wrap break-words rounded-lg border border-line/50 bg-bg/60 p-3 text-[11px] leading-relaxed text-dim',
                text: lastMarkdown || '（尚未生成）',
              }),
            ]),
          ]),
          U.el('div', { class: 'space-y-4' }, [sourcePanel, quick]),
        ]),
      ])
    );
  }

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.Briefing = {
    render: render,
    build: buildMarkdown,
    get markdown() { return lastMarkdown; },
    /** 纯文本版（无 Markdown 标记、不含页脚统计），用于粘到微信/群里 */
    get plain() { return lastPlain; },
    get meta() { return lastMeta; },
    get anchor() { return currentAnchor(); },
    limits: LIMITS,
  };
})(window);
