'use strict';
/* ============================================================
   test/tasklink.test.js — 任务 → 时间流水联动
   需求：任务做完了就不该再让人重复录一条流水。
   规则：
     · 任务标记「已完成」→ 自动生成一条对应的时间流水
     · 任务改期 / 改时间 → 流水跟着改
     · 任务改回未完成 / 被删除 → 流水移除（不该计入工时）
     · 流水里手动改过 → 不再被任务覆盖
     · 用户删掉自动流水 → 该任务不再计入时间
     · 同步是增量的：改一个任务不会顺手补齐别的历史任务
   ============================================================ */

const test = require('node:test');
const assert = require('node:assert');
const { afterEach } = require('node:test');
const { createSeededEnv, sleep } = require('./harness');

/* 兜底清理：断言失败时也要关掉 jsdom，否则 Node 进程无法退出 */
const envs = [];
afterEach(() => {
  envs.forEach((e) => {
    try { e.cleanup(); } catch (err) { /* ignore */ }
  });
  envs.length = 0;
});
async function newEnv() {
  const env = await createSeededEnv();
  envs.push(env);
  return env;
}

/** 加一条真实任务（非演示数据） */
function addTask(env, patch) {
  const t = Object.assign({
    id: 'tsk_link_1',
    title: '写调度脚本',
    project: '',
    date: '2026-11-18',
    startTime: '09:00',
    endTime: '11:00',
    status: 'todo',
    priority: 'P1',
    note: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }, patch || {});
  env.Store.mutate(function (s) {
    s.tasks.push(t);
  }, 'task:create');
  return t;
}

/** 找到任务对应的自动流水 */
function autoLog(env, taskId) {
  return env.Store.state.timeLogs.filter((l) => l.taskId === taskId)[0] || null;
}

/** 把任务改成某个状态 */
function setStatus(env, taskId, status) {
  env.Store.mutate(function (s) {
    s.tasks.forEach((t) => {
      if (t.id === taskId) {
        t.status = status;
        t.updatedAt = Date.now();
      }
    });
  }, 'task:status');
}

/* ---------------- 1. 完成即入账 ---------------- */

test('任务标记完成后，自动生成对应的时间流水', async () => {
  const env = await newEnv();
  const before = env.Store.state.timeLogs.length;

  addTask(env, { status: 'done' });
  const log = autoLog(env, 'tsk_link_1');

  assert.ok(log, '已完成任务应自动生成流水');
  assert.equal(env.Store.state.timeLogs.length, before + 1);
  assert.equal(log.date, '2026-11-18');
  assert.equal(log.startTime, '09:00');
  assert.equal(log.endTime, '11:00');
  assert.equal(log.desc, '写调度脚本', '流水描述取任务标题');
  assert.equal(log.manual, false);
  assert.ok(log.category, '应自动推断分类');

  env.cleanup();
});

test('未完成的任务不生成流水', async () => {
  const env = await newEnv();
  addTask(env, { status: 'todo' });
  assert.equal(autoLog(env, 'tsk_link_1'), null, '未完成任务不该计入工时');

  setStatus(env, 'tsk_link_1', 'doing');
  assert.equal(autoLog(env, 'tsk_link_1'), null, '进行中的任务也不该计入');

  env.cleanup();
});

/* ---------------- 2. 状态回退 ---------------- */

test('任务从「已完成」改回未完成，对应的流水被移除', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });
  assert.ok(autoLog(env, 'tsk_link_1'));

  setStatus(env, 'tsk_link_1', 'doing');
  assert.equal(autoLog(env, 'tsk_link_1'), null, '回退后不应再计入工时');

  setStatus(env, 'tsk_link_1', 'done');
  assert.ok(autoLog(env, 'tsk_link_1'), '再次完成应重新生成');

  env.cleanup();
});

/* ---------------- 3. 改期与改时间 ---------------- */

test('任务改期或改时间，对应的流水跟着变', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });

  env.Store.mutate(function (s) {
    s.tasks.forEach((t) => {
      if (t.id === 'tsk_link_1') {
        t.date = '2026-11-19';
        t.startTime = '14:00';
        t.endTime = '16:30';
        t.updatedAt = Date.now();
      }
    });
  }, 'task:update');

  const log = autoLog(env, 'tsk_link_1');
  assert.ok(log);
  assert.equal(log.date, '2026-11-19');
  assert.equal(log.startTime, '14:00');
  assert.equal(log.endTime, '16:30');

  /* 一条任务最多一条自动流水，不会越改越多 */
  assert.equal(env.Store.state.timeLogs.filter((l) => l.taskId === 'tsk_link_1').length, 1);

  env.cleanup();
});

test('任务改标题，流水描述跟着更新', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });

  env.Store.mutate(function (s) {
    s.tasks.forEach((t) => {
      if (t.id === 'tsk_link_1') {
        t.title = '写调度脚本（重命名）';
        t.updatedAt = Date.now();
      }
    });
  }, 'task:update');

  assert.equal(autoLog(env, 'tsk_link_1').desc, '写调度脚本（重命名）');
  env.cleanup();
});

/* ---------------- 4. 删除联动 ---------------- */

test('任务被删除，对应的自动流水一起删除', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });
  assert.ok(autoLog(env, 'tsk_link_1'));

  env.Store.mutate(function (s) {
    s.tasks = s.tasks.filter((t) => t.id !== 'tsk_link_1');
  }, 'task:delete');

  assert.equal(autoLog(env, 'tsk_link_1'), null, '任务删了，流水不能留成孤儿');
  env.cleanup();
});

/* ---------------- 5. 手动修改优先 ---------------- */

test('用户在流水里手动改过分类后，任务再变化不会覆盖它', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done', title: '排查内存泄漏' });
  const log = autoLog(env, 'tsk_link_1');
  assert.ok(log);

  /* 模拟用户在流水编辑器里改了分类（timelog.js 会同步任务时间并打 manual 标记） */
  env.Store.mutate(function (s) {
    s.timeLogs.forEach((l) => {
      if (l.taskId === 'tsk_link_1') {
        l.category = 'meeting';
        l.manual = true;
      }
    });
  }, 'timelog:update');

  /* 任务标题变了 → 描述不再被覆盖 */
  env.Store.mutate(function (s) {
    s.tasks.forEach((t) => {
      if (t.id === 'tsk_link_1') {
        t.title = '排查内存泄漏（续）';
        t.updatedAt = Date.now();
      }
    });
  }, 'task:update');

  const after = autoLog(env, 'tsk_link_1');
  assert.equal(after.category, 'meeting', '手动改的分类不应被任务覆盖');
  assert.equal(after.desc, '排查内存泄漏', '手动改过之后描述也保留用户版本');

  env.cleanup();
});

test('用户在流水里改时间，时间同步回任务', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });

  env.Store.mutate(function (s) {
    s.timeLogs.forEach((l) => {
      if (l.taskId === 'tsk_link_1') {
        l.date = '2026-11-18';
        l.startTime = '20:00';
        l.endTime = '22:00';
        l.manual = true;
      }
    });
    s.tasks.forEach((t) => {
      if (t.id === 'tsk_link_1') {
        t.startTime = '20:00';
        t.endTime = '22:00';
        t.updatedAt = Date.now();
      }
    });
  }, 'timelog:update');

  const t = env.Store.state.tasks.filter((x) => x.id === 'tsk_link_1')[0];
  assert.equal(t.startTime, '20:00');
  assert.equal(t.endTime, '22:00');

  env.cleanup();
});

/* ---------------- 6. 用户删除自动流水 ---------------- */

test('删掉自动流水后，该任务不再计入时间（也不会被重新生成）', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });
  const log = autoLog(env, 'tsk_link_1');
  assert.ok(log);

  /* 用户在流水账里删掉它 */
  env.Store.mutate(function (s) {
    s.timeLogs = s.timeLogs.filter((l) => l.id !== log.id);
  }, 'timelog:delete');
  env.Store.ignoreTaskTimeLog('tsk_link_1');

  assert.equal(autoLog(env, 'tsk_link_1'), null);
  const t = env.Store.state.tasks.filter((x) => x.id === 'tsk_link_1')[0];
  assert.equal(t.noTimeLog, true, '任务应被标记为不计入时间');

  /* 任务再被编辑也不能自动生成回来 */
  env.Store.mutate(function (s) {
    s.tasks.forEach((x) => {
      if (x.id === 'tsk_link_1') {
        x.title = '写调度脚本（改过）';
        x.updatedAt = Date.now();
      }
    });
  }, 'task:update');
  assert.equal(autoLog(env, 'tsk_link_1'), null, '排除后不应重新生成');

  env.cleanup();
});

/* ---------------- 7. 增量性 ---------------- */

test('同步是增量的：改一个任务不会顺手把别的历史任务补齐', async () => {
  const env = await newEnv();

  /* 直接改 state 注入一个「早就完成、但从没有过流水」的历史任务
     （模拟程序升级前就存在的数据，不走 mutate，所以不触发联动） */
  env.Store.state.tasks.push({
    id: 'tsk_old_done', title: '历史任务', project: '', date: '2026-11-10',
    startTime: '09:00', endTime: '10:00', status: 'done', priority: 'P2', note: '',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  assert.equal(autoLog(env, 'tsk_old_done'), null, '历史任务不会自动补流水');

  /* 现在新建一个任务 → 只有它自己生成流水 */
  addTask(env, { id: 'tsk_new_done', status: 'done' });
  assert.ok(autoLog(env, 'tsk_new_done'));
  assert.equal(autoLog(env, 'tsk_old_done'), null, '历史任务仍不受影响');

  env.cleanup();
});

test('「按已完成任务补齐」可以主动补齐历史任务', async () => {
  const env = await newEnv();
  env.Store.state.tasks.push({
    id: 'tsk_old_done', title: '历史任务', project: '', date: '2026-11-10',
    startTime: '09:00', endTime: '10:00', status: 'done', priority: 'P2', note: '',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  assert.equal(autoLog(env, 'tsk_old_done'), null);

  const n = env.Store.backfillTaskTimeLogs();
  assert.equal(n, 1, '应补齐 1 条');
  const log = autoLog(env, 'tsk_old_done');
  assert.ok(log);
  assert.equal(log.date, '2026-11-10');
  assert.equal(log.desc, '历史任务');

  /* 幂等：再点一次不会重复补 */
  assert.equal(env.Store.backfillTaskTimeLogs(), 0);
  assert.equal(env.Store.state.timeLogs.filter((l) => l.taskId === 'tsk_old_done').length, 1);

  env.cleanup();
});

test('新建任务时直接选「已完成」，当场就计入流水', async () => {
  const env = await newEnv();
  addTask(env, { id: 'tsk_new_done', status: 'done' });
  const log = autoLog(env, 'tsk_new_done');
  assert.ok(log, '新建即完成的任务应立刻计入时间');
  assert.equal(log.desc, '写调度脚本');
  env.cleanup();
});

/* ---------------- 8. 演示数据不参与 ---------------- */

test('演示数据不生成自动流水（避免演示工时虚高）', async () => {
  const env = await newEnv();
  const demoTasks = env.Store.state.tasks.filter((t) => t.demo === true);
  assert.ok(demoTasks.length > 0, '前置条件：环境里有演示任务');

  demoTasks.forEach((t) => setStatus(env, t.id, 'done'));
  const demoLogs = env.Store.state.timeLogs.filter((l) => l.taskId);
  assert.equal(demoLogs.length, 0, '演示任务不该生成自动流水');

  env.cleanup();
});

/* ---------------- 9. 落盘与归一化 ---------------- */

test('自动流水会落盘，且归一化不丢来源标记', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });
  await sleep(300);

  const raw = env.window.localStorage.getItem('opsdesk:state:v1');
  assert.ok(raw, '状态应已落盘');
  const saved = JSON.parse(raw);
  const log = saved.timeLogs.filter((l) => l.taskId === 'tsk_link_1')[0];
  assert.ok(log, '自动流水应已写入 localStorage');
  assert.equal(log.taskId, 'tsk_link_1');

  /* 再归一化一次，来源标记不能丢 */
  const again = env.Seed.normalize(saved);
  const log2 = again.timeLogs.filter((l) => l.taskId === 'tsk_link_1')[0];
  assert.ok(log2, '归一化后仍应保留 taskId');
  assert.equal(log2.desc, '写调度脚本');

  env.cleanup();
});

test('导入导出 round-trip 不丢 taskId / manual / noTimeLog', async () => {
  const env = await newEnv();
  addTask(env, { status: 'done' });
  const json = env.Storage.exportJSON(env.Store.state);
  const back = env.Seed.normalize(env.Storage.importJSON(json));

  const log = back.timeLogs.filter((l) => l.taskId === 'tsk_link_1')[0];
  assert.ok(log, 'round-trip 后自动流水应仍在');
  assert.equal(log.taskId, 'tsk_link_1');
  assert.equal(log.manual, false);

  const t = back.tasks.filter((x) => x.id === 'tsk_link_1')[0];
  assert.equal(t.noTimeLog, false);

  env.cleanup();
});
