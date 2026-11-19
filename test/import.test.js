'use strict';
/* ============================================================
   test/import.test.js — 备份导出 / 导入链路回归测试
   背景：曾经出现「导入一份旧备份 → 当前全部数据被抹掉且无法找回」。
   这里锁死三条规则：
     1. 导出 → 导入 round-trip 必须一条不丢
     2. 导入前必须留快照，且可以一键撤销
     3. 覆盖 / 合并两种语义都要有，合并绝不能吃掉当前数据
   ============================================================ */

const test = require('node:test');
const assert = require('node:assert');
const { createEnv, createSeededEnv, sleep, rawLS } = require('./harness');

const KEYS = ['projects', 'tasks', 'incidents', 'timeLogs', 'releases', 'queries'];

/** 各集合条数 */
function counts(state) {
  const out = {};
  KEYS.forEach((k) => { out[k] = (state[k] || []).length; });
  return out;
}

/** 造一份「用户自己的数据」（不带 demo 标记） */
function makeUserState(env) {
  env.Store.mutate((s) => {
    s.projects.push({
      id: 'prj_user_1', name: '数据平台', color: '#38bdf8', flagship: false, desc: '我的项目',
    });
    s.tasks.push({
      id: 'tsk_user_1', title: '用户任务A', project: 'prj_user_1', date: '2026-11-18',
      startTime: '09:00', endTime: '10:00', status: 'todo', priority: 'P1', note: '备注',
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    s.incidents.push({
      id: 'inc_user_1', title: '用户故障A', project: 'prj_user_1', severity: 'P1', status: 'tracking',
      date: '2026-11-18', occurredAt: '10:00', symptom: 's', impact: 'i', diagnosis: 'd', solution: 'sol',
      owner: '我', createdAt: Date.now(), updatedAt: Date.now(),
    });
    s.timeLogs.push({
      id: 'tl_user_1', date: '2026-11-18', startTime: '09:00', endTime: '10:00',
      category: 'dev', desc: '用户流水A', project: 'prj_user_1', createdAt: Date.now(),
    });
    s.releases.push({
      id: 'rel_user_1', version: 'v9.9.9', title: '用户版本', date: '2026-11-18', status: 'planned',
      owner: '我', note: '', items: [{ id: 'rit_user_1', type: 'feature', title: '投产内容A', dev: '我', note: '' }],
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    s.queries.push({
      id: 'qry_user_1', code: 'QS_USER_1', title: '用户取数单', requester: 'r', pm: 'p', owner: 'o',
      executor: 'e', requestDate: '2026-11-18', periodStart: '', periodEnd: '', dueDate: '',
      priority: 'P1', status: 'pending_eval', metrics: [], sqlText: '', sqlPath: '', sqlTables: '',
      sqlEnv: '生产', executedAt: '', rowCount: 0, resultPath: '', resultSummary: '',
      channels: [], checks: [], caliberChanges: [], note: '', createdAt: Date.now(), updatedAt: Date.now(),
    });
  }, 'test:user');
}

/* ---------------- 1. round-trip ---------------- */

test('导入导出 round-trip：各集合条数与关键字段一条不丢', async () => {
  const env = await createSeededEnv();
  makeUserState(env);

  const json = env.Storage.exportJSON(env.Store.state);
  const back = env.Storage.importJSON(json);
  const norm = env.Seed.normalize(back);

  KEYS.forEach((k) => {
    assert.equal(norm[k].length, env.Store.state[k].length, k + ' 条数应一致');
  });

  /* 字段级抽查：任务、故障、流水、版本（含投产内容）、取数单 */
  const t0 = env.Store.state.tasks.find((t) => t.id === 'tsk_user_1');
  const t1 = norm.tasks.find((t) => t.id === 'tsk_user_1');
  assert.ok(t1, '任务应仍在');
  assert.equal(t1.title, t0.title);
  assert.equal(t1.date, t0.date);
  assert.equal(t1.startTime, t0.startTime);
  assert.equal(t1.endTime, t0.endTime);
  assert.equal(t1.priority, t0.priority);
  assert.equal(t1.note, t0.note);

  const l0 = env.Store.state.timeLogs.find((l) => l.id === 'tl_user_1');
  const l1 = norm.timeLogs.find((l) => l.id === 'tl_user_1');
  assert.ok(l1, '流水应仍在');
  assert.equal(l1.date, l0.date);
  assert.equal(l1.startTime, l0.startTime);
  assert.equal(l1.endTime, l0.endTime);
  assert.equal(l1.category, l0.category);
  assert.equal(l1.desc, l0.desc);

  const r0 = env.Store.state.releases.find((r) => r.id === 'rel_user_1');
  const r1 = norm.releases.find((r) => r.id === 'rel_user_1');
  assert.ok(r1, '版本应仍在');
  assert.equal(r1.version, r0.version);
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].title, '投产内容A');

  const q1 = norm.queries.find((q) => q.id === 'qry_user_1');
  assert.ok(q1, '取数单应仍在');
  assert.equal(q1.code, 'QS_USER_1');
  assert.equal(q1.title, '用户取数单');

  env.cleanup();
});

test('导入导出 round-trip：归一化是幂等的（不会二次改动数据）', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const once = env.Seed.normalize(env.Store.state);
  const twice = env.Seed.normalize(once);
  KEYS.forEach((k) => {
    assert.equal(twice[k].length, once[k].length, k + ' 条数应稳定');
  });
  assert.deepEqual(
    twice.tasks.map((t) => [t.id, t.title, t.date]).sort(),
    once.tasks.map((t) => [t.id, t.title, t.date]).sort()
  );
  env.cleanup();
});

/* ---------------- 2. 旧备份覆盖：这就是丢数据的现场 ---------------- */

test('旧备份缺少 releases/queries 时：覆盖导入会清空这两类，合并导入必须保住当前数据', async () => {
  const env = await createSeededEnv();
  makeUserState(env);

  /* 模拟早期版本的备份文件：state 里根本没有 releases / queries 字段 */
  const oldBackup = {
    app: 'opsdesk',
    version: 1,
    exportedAt: '2026-11-12T06:23:36.746Z',
    state: {
      schemaVersion: 1,
      projects: [{ id: 'prj_old', name: '旧项目', color: '#38bdf8', flagship: false, desc: '' }],
      tasks: [{ id: 'tsk_old', title: '旧任务', project: 'prj_old', date: '2026-11-12', startTime: '09:00', endTime: '10:00', status: 'done', priority: 'P2', note: '' }],
      incidents: [{ id: 'inc_old', title: '旧故障', project: 'prj_old', severity: 'P2', status: 'resolved', date: '2026-11-12', occurredAt: '09:00', symptom: '', impact: '', diagnosis: '', solution: '', owner: '我' }],
      timeLogs: [{ id: 'tl_old', date: '2026-11-12', startTime: '09:00', endTime: '10:00', category: 'dev', desc: '旧流水', project: 'prj_old' }],
    },
  };
  const incoming = env.Seed.normalize(env.Storage.importJSON(JSON.stringify(oldBackup)));

  const before = counts(env.Store.state);
  assert.ok(before.releases > 0 && before.queries > 0, '前置条件：当前有版本与取数单');
  /* 保留一份原始数据副本：覆盖之后还能复原回来做对比 */
  const snapshot = env.Utils.clone(env.Store.state);

  /* 覆盖导入：语义就是全替换 */
  env.Store.replaceWith(incoming);
  const afterReplace = counts(env.Store.state);
  assert.equal(afterReplace.releases, 0, '覆盖导入确实会清空版本（这正是用户遇到的坑）');
  assert.equal(afterReplace.queries, 0, '覆盖导入确实会清空取数单');
  assert.equal(afterReplace.tasks, 1, '覆盖导入后只剩文件里的任务');

  /* 合并导入：当前数据一条都不能少 */
  env.Store.replaceWith(env.Seed.normalize(snapshot));
  makeUserState(env);
  env.Store.mergeWith(incoming);
  const afterMerge = counts(env.Store.state);
  assert.ok(afterMerge.tasks >= before.tasks, '合并后任务不得减少');
  assert.ok(afterMerge.releases >= before.releases, '合并后版本不得减少');
  assert.ok(afterMerge.queries >= before.queries, '合并后取数单不得减少');
  assert.ok(afterMerge.timeLogs >= before.timeLogs, '合并后流水不得减少');
  /* 文件里的旧记录也补进来了 */
  assert.ok(env.Store.state.tasks.some((t) => t.id === 'tsk_old'), '文件里的任务应被补入');
  assert.ok(env.Store.state.timeLogs.some((l) => l.id === 'tl_old'), '文件里的流水应被补入');

  env.cleanup();
});

/* ---------------- 3. 合并语义细节 ---------------- */

test('合并：同一条记录以更新时间更晚的那份为准', async () => {
  const env = await createSeededEnv();
  const old = {
    id: 'tsk_same', title: '旧标题', project: '', date: '2026-11-12',
    startTime: '09:00', endTime: '10:00', status: 'todo', priority: 'P2', note: '',
    createdAt: 1000, updatedAt: 1000,
  };
  const fresh = Object.assign({}, old, { title: '新标题', updatedAt: 2000 });

  env.Store.replaceWith(env.Seed.normalize({
    projects: [{ id: 'prj_x', name: 'X', color: '#38bdf8', flagship: false, desc: '' }],
    tasks: [old], incidents: [], timeLogs: [], releases: [], queries: [],
  }));
  env.Store.mergeWith(env.Seed.normalize({
    projects: [{ id: 'prj_x', name: 'X', color: '#38bdf8', flagship: false, desc: '' }],
    tasks: [fresh], incidents: [], timeLogs: [], releases: [], queries: [],
  }));

  const t = env.Store.state.tasks.find((x) => x.id === 'tsk_same');
  assert.ok(t, '记录应存在');
  assert.equal(t.title, '新标题', '应保留更新时间更晚的那份');
  assert.equal(env.Store.state.tasks.filter((x) => x.id === 'tsk_same').length, 1, '不应重复');

  env.cleanup();
});

test('合并：主题等个人偏好保持当前设置不变', async () => {
  const env = await createSeededEnv();
  env.Store.mutate((s) => { s.settings.theme = 'light'; }, 'test:theme');
  env.Store.mergeWith(env.Seed.normalize({
    projects: [], tasks: [], incidents: [], timeLogs: [], releases: [], queries: [],
    settings: { theme: 'dark', activeView: 'tasks', focusProjectId: null },
  }));
  assert.equal(env.Store.state.settings.theme, 'light', '合并不应改掉用户的主题');
  env.cleanup();
});

/* ---------------- 4. 差异预览 ---------------- */

test('差异预览：能算出每个集合「当前 → 文件」的增减', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const cur = counts(env.Store.state);

  const incoming = env.Seed.normalize({
    projects: [{ id: 'prj_new', name: '新项目', color: '#38bdf8', flagship: false, desc: '' }],
    tasks: [], incidents: [], timeLogs: [], releases: [], queries: [],
  });
  const diff = env.Seed.diffStates(env.Store.state, incoming);

  const byKey = {};
  diff.forEach((d) => { byKey[d.key] = d; });
  assert.equal(byKey.tasks.current, cur.tasks);
  assert.equal(byKey.tasks.incoming, 0);
  assert.equal(byKey.tasks.delta, -cur.tasks, '任务应显示为减少');
  assert.equal(byKey.projects.delta, 1 - cur.projects, '项目应显示为增减差值');
  assert.ok(diff.some((d) => d.label === '流水'), '流水必须出现在差异表里');
  assert.ok(diff.some((d) => d.label === '投产版本'), '版本必须出现在差异表里');
  assert.ok(diff.some((d) => d.label === '取数单'), '取数单必须出现在差异表里');

  env.cleanup();
});

/* ---------------- 5. 快照与撤销 ---------------- */

test('导入前留快照 → 导入 → 撤销，数据原样还回来', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const before = JSON.stringify(counts(env.Store.state));
  const beforeTasks = env.Store.state.tasks.map((t) => t.id).sort().join(',');

  /* 导入前：撤销槽 + 快照 */
  assert.equal(env.Store.snapshotForUndo('import'), true, '应能写入撤销槽');
  assert.equal(env.Store.canUndoImport(), true, '撤销槽应可用');

  /* 用一份空备份覆盖 */
  env.Store.replaceWith(env.Seed.normalize({
    projects: [], tasks: [], incidents: [], timeLogs: [], releases: [], queries: [],
  }));
  assert.equal(env.Store.state.tasks.length, 0, '覆盖后应为空');

  /* 撤销 */
  const restored = env.Store.undoImport();
  assert.ok(restored, '撤销应返回恢复后的状态');
  assert.equal(JSON.stringify(counts(env.Store.state)), before, '撤销后条数应完全还原');
  assert.equal(env.Store.state.tasks.map((t) => t.id).sort().join(','), beforeTasks, '任务应一条不少');
  assert.equal(env.Store.canUndoImport(), false, '撤销后撤销槽应清空');

  env.cleanup();
});

test('撤销槽存在浏览器存储里：即使重启应用也能撤销', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  env.Store.snapshotForUndo('import');
  const raw = rawLS(env, 'opsdesk:undo:v1');
  assert.ok(raw, '撤销槽必须落在 localStorage');
  const rec = JSON.parse(raw);
  assert.equal(rec.label, 'import');
  assert.ok(rec.state.tasks.some((t) => t.id === 'tsk_user_1'), '快照里应含任务');
  env.cleanup();
});

/* ---------------- 6. 落盘后重载 ---------------- */

test('导入结果会落盘，重启应用后仍然读得到', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const json = env.Storage.exportJSON(env.Store.state);
  const incoming = env.Seed.normalize(env.Storage.importJSON(json));

  env.Store.replaceWith(incoming);
  await sleep(300); // 等落盘防抖

  const raw = rawLS(env, 'opsdesk:state:v1');
  assert.ok(raw, '状态应已写入 localStorage');
  const saved = JSON.parse(raw);
  assert.equal(saved.tasks.length, env.Store.state.tasks.length);
  assert.equal(saved.releases.length, env.Store.state.releases.length);

  env.cleanup();
});

/* ---------------- 7. 应用层导入入口 ---------------- */

test('应用层导入：覆盖与合并两种模式都能走通，且导入后可撤销', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const before = counts(env.Store.state);

  const incoming = env.Seed.normalize({
    projects: [{ id: 'prj_new', name: '新项目', color: '#38bdf8', flagship: false, desc: '' }],
    tasks: [{ id: 'tsk_new', title: '新任务', project: 'prj_new', date: '2026-11-18', startTime: '09:00', endTime: '10:00', status: 'todo', priority: 'P1', note: '' }],
    incidents: [], timeLogs: [], releases: [], queries: [],
  });

  /* 合并模式 */
  env.OpsDesk.App.applyImport(incoming, 'merge');
  const merged = counts(env.Store.state);
  assert.ok(merged.tasks >= before.tasks, '合并后任务不得减少');
  assert.ok(env.Store.state.tasks.some((t) => t.id === 'tsk_new'), '文件里的新任务应被补入');

  /* 覆盖模式 */
  env.OpsDesk.App.applyImport(incoming, 'replace');
  const replaced = counts(env.Store.state);
  assert.equal(replaced.tasks, 1, '覆盖后只剩文件里的任务');
  assert.equal(replaced.releases, 0, '覆盖后版本被清空');

  /* 撤销 → 回到合并后的状态 */
  env.OpsDesk.App.undoImport();
  const undone = counts(env.Store.state);
  assert.ok(undone.tasks >= before.tasks, '撤销后应回到导入前的数据');

  env.cleanup();
});

test('导入非法文件时给出明确报错，不会破坏当前数据', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const before = counts(env.Store.state);

  assert.throws(() => env.Storage.importJSON('这不是 JSON'), /./);
  assert.throws(() => env.Storage.importJSON(JSON.stringify({ hello: 'world' })), /未找到可用的状态数据/);

  assert.deepEqual(counts(env.Store.state), before, '解析失败不得影响当前数据');
  env.cleanup();
});

/* ---------------- 8. 导入确认框的界面 ---------------- */

test('导入确认框：必须同时提供「覆盖导入」和「合并导入」，并显示各集合差异', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const before = counts(env.Store.state);

  const incoming = env.Seed.normalize({
    projects: [{ id: 'prj_new', name: '新项目', color: '#38bdf8', flagship: false, desc: '' }],
    tasks: [{ id: 'tsk_new', title: '新任务', project: 'prj_new', date: '2026-11-18', startTime: '09:00', endTime: '10:00', status: 'todo', priority: 'P1', note: '' }],
    incidents: [], timeLogs: [], releases: [], queries: [],
  });

  env.OpsDesk.App.showImportDialog(incoming);
  const host = env.document.getElementById('modal-host');
  const text = host.textContent;

  /* 差异表：每个集合都要出现，并且能看出是「当前 → 文件」 */
  ['项目', '任务', '故障', '流水', '投产版本', '取数单'].forEach((label) => {
    assert.ok(text.indexOf(label) >= 0, '差异表应包含「' + label + '」');
  });
  assert.ok(text.indexOf('当前') >= 0 && text.indexOf('文件') >= 0, '应说明这是「当前 → 文件」的对比');

  /* 两个语义按钮必须都在 */
  const btns = Array.prototype.slice.call(host.querySelectorAll('button'));
  const labels = btns.map((b) => b.textContent);
  assert.ok(labels.indexOf('覆盖导入') >= 0, '应有「覆盖导入」按钮，实际：' + labels.join('/'));
  assert.ok(labels.indexOf('合并导入') >= 0, '应有「合并导入」按钮，实际：' + labels.join('/'));
  assert.ok(labels.indexOf('取消') >= 0, '应有「取消」按钮');

  /* 点「合并导入」→ 当前数据一条不少 */
  const mergeBtn = btns.filter((b) => b.textContent === '合并导入')[0];
  mergeBtn.click();
  const merged = counts(env.Store.state);
  assert.ok(merged.tasks >= before.tasks, '合并后任务不得减少');
  assert.ok(env.Store.state.tasks.some((t) => t.id === 'tsk_new'), '文件里的新任务应被补入');

  env.cleanup();
});

test('导入确认框：点「覆盖导入」后，数据被替换且可撤销', async () => {
  const env = await createSeededEnv();
  makeUserState(env);
  const before = counts(env.Store.state);

  const incoming = env.Seed.normalize({
    projects: [], tasks: [], incidents: [], timeLogs: [], releases: [], queries: [],
  });

  env.OpsDesk.App.showImportDialog(incoming);
  const host = env.document.getElementById('modal-host');
  const btns = Array.prototype.slice.call(host.querySelectorAll('button'));
  const replaceBtn = btns.filter((b) => b.textContent === '覆盖导入')[0];
  replaceBtn.click();

  assert.equal(counts(env.Store.state).tasks, 0, '覆盖导入应清空任务');
  assert.equal(env.Store.canUndoImport(), true, '导入后应可撤销');

  env.OpsDesk.App.undoImport();
  assert.deepEqual(counts(env.Store.state), before, '撤销后应完全还原');
  env.cleanup();
});
