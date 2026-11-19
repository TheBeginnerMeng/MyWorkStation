/* ============================================================
   时间流水账测试：自动分类、时长计算、占比统计
   ============================================================ */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createSeededEnv } = require('./harness');

test('流水：自动分类应正确识别四类工作', async () => {
  const env = await createSeededEnv();
  try {
    const infer = env.TimeLog.inferCategory;
    assert.equal(infer('编写 Spark 脚本'), 'dev');
    assert.equal(infer('开发新接口'), 'dev');
    assert.equal(infer('代码重构'), 'dev');
    assert.equal(infer('灰度切流值守'), 'ops');
    assert.equal(infer('部署上线'), 'ops');
    assert.equal(infer('巡检监控告警'), 'ops');
    assert.equal(infer('晨会同步进度'), 'meeting');
    assert.equal(infer('方案评审会'), 'meeting');
    assert.equal(infer('定位故障根因'), 'debug');
    assert.equal(infer('排查异常报错'), 'debug');
    assert.equal(infer('修复 OOM 问题'), 'debug');
  } finally {
    env.cleanup();
  }
});

test('流水：分类应遵循优先级（排错 > 会议 > 运维 > 开发）', async () => {
  const env = await createSeededEnv();
  try {
    const infer = env.TimeLog.inferCategory;
    // 同时含"会议"与"排查" → 排错优先
    assert.equal(infer('会议中排查问题'), 'debug');
    // 同时含"运维"与"开发" → 运维优先
    assert.equal(infer('开发运维脚本'), 'ops');
    // 空描述回落到开发
    assert.equal(infer(''), 'dev');
    assert.equal(infer(null), 'dev');
  } finally {
    env.cleanup();
  }
});

test('流水：时长计算应正确，且支持跨天', async () => {
  const env = await createSeededEnv();
  try {
    const d = env.TimeLog.durationOf;
    assert.equal(d('14:00', '16:00'), 120);
    assert.equal(d('09:00', '09:30'), 30);
    assert.equal(d('23:00', '01:00'), 120, '跨天时长计算错误');
    assert.equal(d('10:00', '10:00'), 0);
  } finally {
    env.cleanup();
  }
});

test('流水：跨天时长与 categoryStats 口径应一致', async () => {
  const env = await createSeededEnv();
  try {
    // 存入一条跨天记录：23:00 -> 01:00 应计为 2 小时
    const today = env.Utils.today();
    env.Store.mutate((s) => {
      s.timeLogs.push({
        id: 'cross_midnight',
        date: today,
        startTime: '23:00',
        endTime: '01:00',
        category: 'dev',
        desc: '跨天任务',
        project: null,
        createdAt: Date.now(),
      });
    });
    const cat = env.Store.categoryStats(today);
    const devBucket = cat.buckets.find((b) => b.key === 'dev');
    // 用同样的口径重算一遍，逐条核对
    const expected = env.Store.state.timeLogs
      .filter((l) => l.date === today)
      .reduce((sum, l) => sum + env.TimeLog.durationOf(l.startTime, l.endTime), 0);
    assert.equal(cat.total, expected, 'categoryStats 总时长与 durationOf 口径不一致');
    assert.ok(devBucket.minutes >= 120, '跨天记录未按 2 小时计入');
  } finally {
    env.cleanup();
  }
});

test('流水：录入弹窗应自动计算时长并联动分类', async () => {
  const env = await createSeededEnv();
  try {
    env.TimeLog.openEditor(null);
    const modal = env.document.querySelector('#modal-host .panel');
    const desc = modal.querySelector('input[type=text]');
    const times = modal.querySelectorAll('input[type=time]');
    const start = times[0];
    const end = times[1];

    desc.value = '编写 Spark 调优脚本';
    desc.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    start.value = '14:00';
    start.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    end.value = '16:00';
    end.dispatchEvent(new env.window.Event('input', { bubbles: true }));

    const hint = modal.querySelector('.hint');
    assert.ok(/2h/.test(hint.textContent), `未计算时长，实际: ${hint.textContent}`);

    // 分类应被自动推断为开发
    const categorySelect = modal.querySelectorAll('select')[0];
    assert.equal(categorySelect.value, 'dev', '分类未自动推断为开发');
  } finally {
    env.cleanup();
  }
});

test('流水：描述或时间为空时不得保存', async () => {
  const env = await createSeededEnv();
  try {
    const before = env.Store.state.timeLogs.length;
    env.TimeLog.openEditor(null);
    const modal = env.document.querySelector('#modal-host .panel');
    const saveBtn = Array.from(modal.querySelectorAll('button')).find((b) => /记录|保存修改/.test(b.textContent));

    // 描述为空
    modal.querySelector('input[type=text]').value = '';
    saveBtn.click();
    assert.equal(env.Store.state.timeLogs.length, before, '描述为空仍保存了');

    // 描述有但时间为空
    const desc = modal.querySelector('input[type=text]');
    desc.value = '有描述但没时间';
    desc.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    const times = modal.querySelectorAll('input[type=time]');
    times[0].value = '';
    times[1].value = '';
    saveBtn.click();
    assert.equal(env.Store.state.timeLogs.length, before, '时间为空仍保存了');
  } finally {
    env.cleanup();
  }
});

test('流水：渲染应包含环形图与分类占比', async () => {
  const env = await createSeededEnv();
  try {
    env.TimeLog.render(env.document.getElementById('view-root'));
    const root = env.document.getElementById('view-root');
    assert.ok(root.querySelector('svg'), '未渲染 SVG 环形图');
    const circles = root.querySelectorAll('svg circle');
    assert.ok(circles.length >= 2, '环形图未绘制');
    // 占比条
    assert.ok(root.textContent.includes('分类占比'), '缺少分类占比区');
    // 明细列表
    assert.ok(root.textContent.includes('流水明细'), '缺少流水明细区');
  } finally {
    env.cleanup();
  }
});

test('流水：删除应移除记录', async () => {
  const env = await createSeededEnv();
  try {
    const before = env.Store.state.timeLogs.length;
    const target = env.Store.state.timeLogs[0];
    env.TimeLog.render(env.document.getElementById('view-root'));
    const root = env.document.getElementById('view-root');
    const row = Array.from(root.querySelectorAll('.group')).find((g) => g.textContent.includes(target.desc));
    assert.ok(row, '未找到流水行');
    const delBtn = Array.from(row.querySelectorAll('button')).find((b) => b.title === '删除');
    delBtn.click();
    assert.equal(env.Store.state.timeLogs.length, before - 1, '流水未被删除');
  } finally {
    env.cleanup();
  }
});

test('流水：按日期切换应切换统计口径', async () => {
  const env = await createSeededEnv();
  try {
    const root = env.document.getElementById('view-root');
    env.TimeLog.render(root);
    const todayTotal = env.Store.categoryStats(env.Utils.today()).total;

    // 切到昨天
    env.TimeLog.setViewDate(env.Utils.yesterday());
    env.TimeLog.render(root);
    const yestTotal = env.Store.categoryStats(env.Utils.yesterday()).total;
    assert.notEqual(todayTotal, yestTotal, '今天与昨天的总时长不应相同');
  } finally {
    env.cleanup();
  }
});

/* ============================================================
   日期口径：视图日期必须跟随今天，跨天后自动跟到新的一天
   ============================================================ */

test('流水：视图日期默认跟随今天，手动翻页后应固定住', async () => {
  const env = await createSeededEnv();
  try {
    const root = env.document.getElementById('view-root');
    env.TimeLog.render(root);
    assert.equal(env.TimeLog.viewDate, env.Utils.today(), '首次渲染应定位到今天');
    assert.equal(env.TimeLog.followToday, true, '默认应处于跟随今天状态');

    // 点「‹」翻到昨天：应固定住，不再被今天拉回
    const prevBtn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === '‹');
    assert.ok(prevBtn, '缺少前一天按钮');
    prevBtn.click();
    assert.equal(env.TimeLog.viewDate, env.Utils.yesterday(), '未翻到昨天');
    assert.equal(env.TimeLog.followToday, false, '手动翻页后不应再跟随今天');

    // 再渲染一次，日期应保持不变（不会被拉回今天）
    env.TimeLog.render(root);
    assert.equal(env.TimeLog.viewDate, env.Utils.yesterday(), '手动指定的日期不应被重置');

    // 点「今天」：恢复跟随今天
    const todayChip = Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === '今天');
    assert.ok(todayChip, '缺少「今天」按钮');
    todayChip.click();
    assert.equal(env.TimeLog.viewDate, env.Utils.today(), '未回到今天');
    assert.equal(env.TimeLog.followToday, true, '点「今天」后应恢复跟随');
  } finally {
    env.cleanup();
  }
});

test('流水：从总览新建记录应默认落在今天，而不是沿用流水账翻过的历史日期', async () => {
  const env = await createSeededEnv();
  try {
    // 模拟「用户之前在流水账翻到过别的日期」
    env.TimeLog.setViewDate(env.Utils.yesterday());
    env.TimeLog.render(env.document.getElementById('view-root'));

    env.TimeLog.openEditor(null, { date: env.Utils.today() });
    const modal = env.document.querySelector('#modal-host .panel');
    assert.ok(modal, '未打开录入弹窗');
    const dateInput = modal.querySelector('input[type=date]');
    assert.ok(dateInput, '缺少日期控件');
    assert.equal(dateInput.value, env.Utils.today(), '新建记录应默认落在今天');
  } finally {
    env.cleanup();
  }
});

test('流水：总览新建记录后，今日时间分配应同步刷新', async () => {
  const env = await createSeededEnv();
  try {
    env.OpsDesk.App.go('dashboard');
    const root = env.document.getElementById('view-root');
    const before = env.Store.stats().todayMinutes;

    // 从总览的「⏱ 记录时间」进入
    const openBtn = Array.from(root.querySelectorAll('button')).find((b) => /记录时间/.test(b.textContent));
    assert.ok(openBtn, '总览缺少「记录时间」按钮');
    openBtn.click();

    const modal = env.document.querySelector('#modal-host .panel');
    assert.ok(modal, '未打开录入弹窗');
    assert.equal(modal.querySelector('input[type=date]').value, env.Utils.today(), '总览新建应默认落在今天');

    const desc = modal.querySelector('input[type=text]');
    desc.value = '编写回归脚本';
    desc.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    const times = modal.querySelectorAll('input[type=time]');
    times[0].value = '09:00';
    times[1].value = '10:30';
    const saveBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
      /^(记录|保存修改)$/.test(b.textContent.trim())
    );
    assert.ok(saveBtn, '缺少保存按钮');
    saveBtn.click();

    // 统计口径应立刻包含新记录
    assert.equal(env.Store.stats().todayMinutes, before + 90, '今日工时应随新记录增加');

    // 总览界面的「今日工时」卡片也要跟着刷新（显示值应与 store 口径一致）
    const kpi = Array.from(root.querySelectorAll('.panel')).find((p) => /今日工时/.test(p.textContent));
    assert.ok(kpi, '总览缺少今日工时卡片');
    const expected = env.Utils.fmtDur(env.Store.stats().todayMinutes);
    assert.ok(
      kpi.textContent.includes(expected),
      `总览未刷新今日工时：期望包含 ${expected}，实际 ${kpi.textContent}`
    );
    assert.ok(
      !kpi.textContent.includes(env.Utils.fmtDur(before)),
      `总览仍显示记录前的工时 ${env.Utils.fmtDur(before)}`
    );
  } finally {
    env.cleanup();
  }
});
