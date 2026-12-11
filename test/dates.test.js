/* ============================================================
   test/dates.test.js — 日期语义测试
   覆盖：跨天跟随「今天」、新建任务默认日期、站会锚点、快照文件名本地时区
   ============================================================ */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createSeededEnv } = require('./harness');

/**
 * 冻结窗口内的「当前时间」，用于模拟跨天。
 * 只接管 new Date()（无参）与 Date.now()，带参构造与静态方法保持原样。
 */
function freezeClock(env, iso) {
  const win = env.window;
  const RealDate = win.Date;
  const fixed = new RealDate(iso).getTime();
  class FrozenDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }
    static now() {
      return fixed;
    }
  }
  win.Date = FrozenDate;
  return fixed;
}

/** 取窗口里 Date 当前的本地日期部分 */
function localYmd(env) {
  const d = new env.window.Date();
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 取窗口里 Date 当前的 UTC 日期部分（用于证明文件名没有用 UTC） */
function utcYmd(env) {
  const d = new env.window.Date();
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

/** 在任务视图里按标题找按钮 */
function taskBtn(env, title) {
  const el = env.document.querySelector('#view-root button[title="' + title + '"]');
  assert.ok(el, '任务视图里找不到按钮：' + title);
  return el;
}

/** 任务视图里的「今天」快捷 chip */
function todayChip(env) {
  const chips = Array.from(env.document.querySelectorAll('#view-root button.chip'));
  const el = chips.find((b) => b.textContent === '今天');
  assert.ok(el, '任务视图里找不到「今天」按钮');
  return el;
}

/** 打开新建任务弹窗，返回日期输入框 */
function openNewTaskDate(env) {
  env.Tasks.openEditor(null);
  const input = env.document.querySelector('#modal-host input[type=date]');
  assert.ok(input, '新建任务弹窗里没有日期输入框');
  return input;
}

/* ---------------- 报障场景 ---------------- */

test('任务【报障场景】：12-01 新建任务，默认日期应是 12-01 而不是 11-30', async () => {
  const env = await createSeededEnv();
  try {
    // 昨晚 23:40，应用开着，任务视图停在 11-30
    freezeClock(env, '2026-11-30T23:40:00');
    env.OpsDesk.App.go('tasks');
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30', '此时应停在 11-30');

    // 跨过零点（app.js 每分钟检测跨天并重绘）
    freezeClock(env, '2026-12-01T00:05:00');
    env.OpsDesk.App.render();

    assert.strictEqual(env.Tasks.filter.date, '2026-12-01', '跨天后任务视图应自动跟到 12-01');

    const dateInput = openNewTaskDate(env);
    assert.strictEqual(dateInput.value, '2026-12-01', '新建任务默认日期应是今天 12-01');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 任务视图的跟随语义 ---------------- */

test('任务：跨天后视图日期自动跟到新的一天', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-11-30T22:00:00');
    env.OpsDesk.App.go('tasks');
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30');

    freezeClock(env, '2026-12-01T01:00:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Tasks.filter.date, '2026-12-01', '应自动跟到 12-01');
    assert.strictEqual(env.Tasks.followToday, true, '仍应处于跟随状态');
  } finally {
    env.cleanup();
  }
});

test('任务：手动翻到历史日期后跨天不再跟随', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('tasks');
    assert.strictEqual(env.Tasks.filter.date, '2026-12-01');

    taskBtn(env, '前一天').click();
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30', '应翻到前一天');
    assert.strictEqual(env.Tasks.followToday, false, '手动翻过就不该再跟随');

    freezeClock(env, '2026-12-01T23:00:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30', '手动翻过的日期应固定住');
  } finally {
    env.cleanup();
  }
});

test('任务：点「今天」恢复跟随，跨天后继续自动跟进', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('tasks');

    taskBtn(env, '前一天').click();
    assert.strictEqual(env.Tasks.followToday, false);

    todayChip(env).click();
    assert.strictEqual(env.Tasks.filter.date, '2026-12-01');
    assert.strictEqual(env.Tasks.followToday, true, '点「今天」应恢复跟随');

    freezeClock(env, '2026-12-02T00:10:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Tasks.filter.date, '2026-12-02', '恢复跟随后应自动跟到 12-02');
  } finally {
    env.cleanup();
  }
});

test('任务：用日期选择器选到今天，应恢复跟随状态', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('tasks');

    taskBtn(env, '前一天').click();
    assert.strictEqual(env.Tasks.followToday, false);

    // 模拟用户在日期选择器里选中今天
    const pickerInput = env.document.querySelector('#view-root input[type=date]');
    pickerInput.value = '2026-12-01';
    pickerInput.dispatchEvent(
      new env.window.Event('change', { bubbles: true })
    );
    assert.strictEqual(env.Tasks.followToday, true, '选回今天应恢复跟随');
    assert.strictEqual(env.Tasks.filter.date, '2026-12-01');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 新建任务的默认日期 ---------------- */

test('任务：顶栏「新建任务」在浏览历史日期时仍记在今天', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('tasks');

    // 先翻到历史日期
    taskBtn(env, '前一天').click();
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30');

    // 顶栏新建：应记在今天，而不是当前浏览的 11-30
    env.document.querySelector('#top-new-task').click();
    const input = env.document.querySelector('#modal-host input[type=date]');
    assert.ok(input, '新建任务弹窗没打开');
    assert.strictEqual(input.value, '2026-12-01', '顶栏新建应记在今天');
  } finally {
    env.cleanup();
  }
});

test('任务：任务视图内「新建任务」沿用当前浏览日期（便于补录历史）', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('tasks');

    taskBtn(env, '前一天').click();
    assert.strictEqual(env.Tasks.filter.date, '2026-11-30');

    // 视图内新建：落在这个视图的日期上
    const btn = Array.from(env.document.querySelectorAll('#view-root button')).find((b) =>
      /新建任务|添加日程/.test(b.textContent)
    );
    assert.ok(btn, '找不到视图内的新建任务按钮');
    btn.click();
    const input = env.document.querySelector('#modal-host input[type=date]');
    assert.ok(input, '新建任务弹窗没打开');
    assert.strictEqual(input.value, '2026-11-30', '视图内新建应落在当前浏览日期');
  } finally {
    env.cleanup();
  }
});

test('任务：站会快捷「新建日程任务」记在今天', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('briefing');

    const item = Array.from(env.document.querySelectorAll('#view-root button')).find((b) =>
      /新建日程任务/.test(b.textContent)
    );
    assert.ok(item, '找不到站会快捷里的「新建日程任务」');
    item.click();
    const input = env.document.querySelector('#modal-host input[type=date]');
    assert.ok(input, '新建任务弹窗没打开');
    assert.strictEqual(input.value, '2026-12-01', '站会入口新建应记在今天');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 时间流水账 ---------------- */

test('时间流水账：点「后一天」不会被跟随状态拉回今天', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('timelog');
    assert.strictEqual(env.TimeLog.viewDate, '2026-12-01');

    const next = Array.from(env.document.querySelectorAll('#view-root button')).find(
      (b) => b.textContent === '›'
    );
    assert.ok(next, '找不到「后一天」按钮');
    next.click();

    assert.strictEqual(env.TimeLog.viewDate, '2026-12-02', '点「后一天」应停在 12-02');
    assert.strictEqual(env.TimeLog.followToday, false, '手动翻过就不该再跟随');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 站会锚点 ---------------- */

test('站会：跨天后锚点自动跟到新的一天', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-11-30T23:40:00');
    env.OpsDesk.App.go('briefing');
    assert.strictEqual(env.Briefing.anchor, '2026-11-30', '此时锚点应是 11-30');

    freezeClock(env, '2026-12-01T00:05:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Briefing.anchor, '2026-12-01', '跨天后锚点应跟到 12-01');
  } finally {
    env.cleanup();
  }
});

test('站会：手动选到历史日期后固定住，选回今天则恢复跟随', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');
    env.OpsDesk.App.go('briefing');

    const input = env.document.querySelector('#view-root input[type=date]');
    assert.ok(input, '站会视图里没有日期输入框');

    input.value = '2026-11-30';
    input.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    assert.strictEqual(env.Briefing.anchor, '2026-11-30', '应固定在 11-30');

    // 跨天：手动选过的日期不跟随
    freezeClock(env, '2026-12-02T00:05:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Briefing.anchor, '2026-11-30', '手动选过的日期应固定住');

    // 选回今天 → 恢复跟随
    const input2 = env.document.querySelector('#view-root input[type=date]');
    input2.value = '2026-12-02';
    input2.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    assert.strictEqual(env.Briefing.anchor, '2026-12-02');

    freezeClock(env, '2026-12-03T00:05:00');
    env.OpsDesk.App.render();
    assert.strictEqual(env.Briefing.anchor, '2026-12-03', '恢复跟随后应自动跟到 12-03');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 当前时刻红线 ---------------- */

test('时间轴：看历史日期时不画「当前时刻」红线', async () => {
  const env = await createSeededEnv();
  try {
    freezeClock(env, '2026-12-01T10:00:00');

    // 演示数据是按「真实今天」生成的，冻结到别的日期后那几天没有任务，
    // 时间轴压根不会渲染 —— 断言就成了空转。
    // 这里给「冻结的今天」和「前一天」各补一条任务，保证被测的确实是红线画不画。
    const today = env.Utils.today();
    const prev = env.Utils.ymd(env.Utils.addDays(env.Utils.parseYmd(today), -1));
    env.Store.mutate((s) => {
      [
        { id: 'tsk_nowline_today', date: today },
        { id: 'tsk_nowline_prev', date: prev },
      ].forEach((x) => {
        s.tasks.push({
          id: x.id,
          title: '红线验证任务',
          project: s.projects[0] ? s.projects[0].id : '',
          date: x.date,
          startTime: '09:00',
          endTime: '11:00',
          status: 'todo',
          priority: 'P2',
          note: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      });
    });

    env.OpsDesk.App.go('tasks');

    const nowLineSel = '#view-root .pointer-events-none.absolute.z-20';
    assert.ok(
      env.document.querySelectorAll(nowLineSel).length > 0,
      '看今天时应有「当前时刻」红线'
    );

    taskBtn(env, '前一天').click();
    assert.strictEqual(
      env.document.querySelectorAll(nowLineSel).length,
      0,
      '看历史日期时不应出现今天的时刻红线（该日期有任务，时间轴确实渲染了）'
    );
  } finally {
    env.cleanup();
  }
});

/* ---------------- 快照文件名 ---------------- */

test('存储：快照文件名用本地日期而不是 UTC 日期', async () => {
  const env = await createSeededEnv();
  try {
    // 本地时间 12-01 00:30 —— 若误用 UTC，在 UTC+8 下会写成 11-30
    freezeClock(env, '2026-12-01T00:30:00');

    const calls = [];
    env.window.fetch = function (url, opts) {
      calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
    };
    env.FileBackup.supported = true;

    await env.FileBackup.saveSnapshot(env.Store.state, 'manual');

    assert.ok(calls.length > 0, '应发起一次快照写入');
    const name = calls[0].url.split('/').pop();
    assert.ok(
      /^opsdesk-snapshot-manual-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json$/.test(name),
      '快照文件名格式不对：' + name
    );

    const local = localYmd(env);
    const utc = utcYmd(env);
    assert.ok(name.indexOf(local) >= 0, '文件名应含本地日期 ' + local + '，实际：' + name);
    if (local !== utc) {
      assert.ok(
        name.indexOf(utc) < 0,
        '文件名不应含 UTC 日期 ' + utc + '，实际：' + name
      );
    }
  } finally {
    env.cleanup();
  }
});
