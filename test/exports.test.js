/* ============================================================
   test/exports.test.js — 查询与导出
   覆盖：
   - xlsx 生成器：ZIP 结构、CRC、部件齐全、工作表名清洗、单元格类型与转义
   - 取数单：全文检索命中位置、按年度导出 6 张工作表、精简表单不丢老数据
   - 投产：按版本日期范围查询、导出 2 张工作表
   - 工作记录：按天 / 按月 / 按年导出，流水与任务可选
   ============================================================ */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const { createSeededEnv } = require('./harness');

/* ---------------- 读回 store-only ZIP ---------------- */

/** 把 Xlsx.build 产出的字节解成 { 文件名: Buffer } */
function unzip(bytes) {
  const buf = Buffer.from(bytes);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'ZIP 缺少结尾中央目录记录');

  const count = buf.readUInt16LE(eocd + 10);
  const cdStart = buf.readUInt32LE(eocd + 16);
  const out = {};
  let p = cdStart;

  for (let i = 0; i < count; i++) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50, '中央目录条目签名不对');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');

    assert.strictEqual(method, 0, '本实现只应使用 store（不压缩）');
    assert.strictEqual(buf.readUInt32LE(localOffset), 0x04034b50, '本地文件头签名不对');
    const ln = buf.readUInt16LE(localOffset + 26);
    const le = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + ln + le;
    const data = buf.slice(dataStart, dataStart + compSize);

    // CRC 对得上，说明数据确实是原样写进去的（Excel 解压时才不会报错）
    assert.strictEqual(zlib.crc32(data) >>> 0, crc >>> 0, `${name} 的 CRC 不符`);

    out[name] = data;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 列引用（如 "B2"）里的列序号：0 基 */
function colIndexOf(ref) {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) throw new Error('无法解析单元格引用：' + ref);
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * 读出某张工作表里的所有单元格（按行、按列）。
 * 空单元格不写进文件，这里按列引用还原位置并补 null，
 * 这样断言里的下标才对应真实的列。
 */
function readSheet(files, index) {
  const xml = files[`xl/worksheets/sheet${index + 1}.xml`].toString('utf8');
  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let m;
  while ((m = rowRe.exec(xml))) {
    const cells = [];
    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let c;
    while ((c = cellRe.exec(m[1]))) {
      const attrs = c[1];
      const body = c[2];
      const ref = /r="([A-Z]+\d+)"/.exec(attrs);
      const col = ref ? colIndexOf(ref[1]) : cells.length;
      let value;
      if (/t="inlineStr"/.test(attrs)) {
        const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body);
        value = t ? decodeXml(t[1]) : '';
      } else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        value = v ? Number(v[1]) : null;
      }
      cells[col] = value;
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = null;
    rows.push(cells);
  }
  return rows;
}

function decodeXml(s) {
  return s
    .replace(/&#13;/g, '\r')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function sheetNames(files) {
  const xml = files['xl/workbook.xml'].toString('utf8');
  const names = [];
  const re = /<sheet name="([^"]*)"/g;
  let m;
  while ((m = re.exec(xml))) names.push(decodeXml(m[1]));
  return names;
}

/* ---------------- xlsx 生成器 ---------------- */

test('xlsx：产出合法的 ZIP，部件齐全且 CRC 正确', async () => {
  const env = await createSeededEnv();
  try {
    const bytes = env.Xlsx.build([
      { name: '甲表', header: ['编号', '内容'], rows: [['QS2026010101', '第一条']] },
      { name: '乙表', header: ['指标'], rows: [['口径']] },
    ]);
    const files = unzip(bytes);

    [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ].forEach((n) => assert.ok(files[n], `缺少部件 ${n}`));

    const types = files['[Content_Types].xml'].toString('utf8');
    assert.ok(types.includes('/xl/worksheets/sheet2.xml'), '内容类型未登记第二张工作表');

    assert.deepStrictEqual(sheetNames(files), ['甲表', '乙表']);
    const rows = readSheet(files, 0);
    assert.deepStrictEqual(rows[0], ['编号', '内容']);
    assert.deepStrictEqual(rows[1], ['QS2026010101', '第一条']);
  } finally {
    env.cleanup();
  }
});

test('xlsx：数字写成数值单元格，其余写成文本，公式前缀不会被当成公式', async () => {
  const env = await createSeededEnv();
  try {
    const bytes = env.Xlsx.build([
      {
        name: '测试',
        header: ['文本', '数字', '公式样文本'],
        rows: [['含 "引号" <标签> & 符号\n第二行', 128, '=SUM(A1:A2)']],
      },
    ]);
    const files = unzip(bytes);
    const xml = files['xl/worksheets/sheet1.xml'].toString('utf8');

    // 数值单元格是 <v>，没有 t="inlineStr"
    assert.ok(/<c r="B2"><v>128<\/v><\/c>/.test(xml), '数字未写成数值单元格');
    // 文本走 inlineStr，文件里根本不存在 <f> 公式节点
    assert.ok(!/<f[\s>]/.test(xml), '不应出现公式节点');
    assert.ok(xml.includes('&lt;标签&gt;'), '尖括号未转义');
    assert.ok(xml.includes('&amp; 符号'), '& 未转义');

    const rows = readSheet(files, 0);
    assert.strictEqual(rows[1][0], '含 "引号" <标签> & 符号\n第二行', '换行与转义还原后应与原文一致');
    assert.strictEqual(rows[1][1], 128);
    assert.strictEqual(rows[1][2], '=SUM(A1:A2)', '以 = 开头的文本应保持原样');
  } finally {
    env.cleanup();
  }
});

test('xlsx：XML 非法控制字符会被剔除，回车写成实体', async () => {
  const env = await createSeededEnv();
  try {
    const bytes = env.Xlsx.build([
      { name: '脏数据', header: ['值'], rows: [['A\u0000B\u0007C\rD']] },
    ]);
    const xml = unzip(bytes)['xl/worksheets/sheet1.xml'].toString('utf8');
    assert.ok(!/[\u0000\u0007]/.test(xml), '控制字符未剔除');
    assert.ok(xml.includes('ABC&#13;D'), '孤立回车未写成实体');
  } finally {
    env.cleanup();
  }
});

test('xlsx：工作表名清洗、截断与去重', async () => {
  const env = await createSeededEnv();
  try {
    assert.strictEqual(env.Xlsx.sheetName('a/b:c*d?e[f]', 0), 'a b c d e f');
    assert.strictEqual(env.Xlsx.sheetName('', 3), 'Sheet4');
    assert.strictEqual(env.Xlsx.sheetName('x'.repeat(40), 0).length, 31);

    const bytes = env.Xlsx.build([
      { name: '台账', header: ['a'], rows: [] },
      { name: '台账', header: ['b'], rows: [] },
    ]);
    assert.deepStrictEqual(sheetNames(unzip(bytes)), ['台账', '台账(2)']);
  } finally {
    env.cleanup();
  }
});

test('xlsx：列序号超过 26 列时列字母正确', async () => {
  const env = await createSeededEnv();
  try {
    assert.strictEqual(env.Xlsx.colLetter(0), 'A');
    assert.strictEqual(env.Xlsx.colLetter(25), 'Z');
    assert.strictEqual(env.Xlsx.colLetter(26), 'AA');
    assert.strictEqual(env.Xlsx.colLetter(27), 'AB');
    assert.strictEqual(env.Xlsx.colLetter(51), 'AZ');
    assert.strictEqual(env.Xlsx.colLetter(52), 'BA');
  } finally {
    env.cleanup();
  }
});

test('xlsx：表头冻结 + 自动筛选，长文本列带换行样式', async () => {
  const env = await createSeededEnv();
  try {
    const bytes = env.Xlsx.build([
      { name: 'S', header: ['a', 'b'], rows: [['1', '2']], wrap: [1] },
    ]);
    const xml = unzip(bytes)['xl/worksheets/sheet1.xml'].toString('utf8');
    assert.ok(xml.includes('state="frozen"'), '表头未冻结');
    assert.ok(xml.includes('<autoFilter ref="A1:B2"/>'), '缺少自动筛选');
    assert.ok(/<c r="B2" s="2"/.test(xml), '换行列未套用换行样式');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 取数单 ---------------- */

test('取数单：全文搜索应命中口径 / SQL / 沟通 / 核对 / 变更，并提示命中位置', async () => {
  const env = await createSeededEnv();
  try {
    env.Store.mutate((s) => {
      s.queries = [
        {
          id: 'q1', code: 'QS2026010101', title: '甲单', requester: '人力资源部',
          status: 'pending_eval', priority: 'P2', requestDate: '2026-01-01',
          metrics: [{ id: 'm1', name: '参训人次', definition: '按自然年去重统计' }],
          sqlText: 'SELECT * FROM dwd_employee_training_detail',
          sqlPath: '', sqlTables: '', sqlEnv: '生产', executedAt: '', rowCount: 0,
          resultPath: '', resultSummary: '',
          channels: [{ id: 'c1', type: 'email', date: '2026-01-02', subject: '【取数需求】培训学时', content: '' }],
          checks: [{ id: 'k1', date: '2026-01-03', result: '双方核对一致' }],
          caliberChanges: [{ id: 'g1', date: '2026-01-04', from: 'A', to: 'B' }],
        },
        {
          id: 'q2', code: 'QS2026010102', title: '乙单', requester: '业务运营组',
          status: 'pending_eval', priority: 'P2', requestDate: '2026-01-02',
          metrics: [], channels: [], checks: [], caliberChanges: [],
        },
      ];
    });

    const tryKeyword = (kw, expectId) => {
      env.Queries.filter.keyword = kw;
      const hits = env.Queries.queriesOfYear('all').length; // 不参与筛选，仅确保 API 可用
      assert.ok(hits >= 0);
      env.OpsDesk.App.go('queries');
      const text = env.document.getElementById('view-root').textContent;
      const shown = env.Store.state.queries.filter(
        (q) => text.includes(q.title)
      );
      assert.strictEqual(shown.length, 1, `关键词「${kw}」应只命中 1 张取数单`);
      assert.strictEqual(shown[0].id, expectId, `关键词「${kw}」命中错了对象`);
      return text;
    };

    // 口径定义里的词
    let text = tryKeyword('去重统计', 'q1');
    assert.ok(text.includes('命中：指标口径'), '未提示命中位置');
    // SQL 里的表名
    tryKeyword('dwd_employee_training_detail', 'q1');
    // 沟通邮件主题
    tryKeyword('培训学时', 'q1');
    // 核对结论
    tryKeyword('核对一致', 'q1');

    // 多关键词是 AND：两个词都命中才算
    env.Queries.filter.keyword = '去重统计 核对一致';
    env.OpsDesk.App.go('queries');
    text = env.document.getElementById('view-root').textContent;
    assert.ok(text.includes('甲单'), '两个关键词都命中时应显示');
    env.Queries.filter.keyword = '去重统计 业务运营组';
    env.OpsDesk.App.go('queries');
    text = env.document.getElementById('view-root').textContent;
    assert.ok(!text.includes('甲单') && !text.includes('乙单'), '跨单的两个关键词不应命中');

    env.Queries.filter.keyword = '';
  } finally {
    env.cleanup();
  }
});

test('取数单：按年度导出应只含该年记录，且拆成 6 张工作表', async () => {
  const env = await createSeededEnv();
  try {
    env.Store.mutate((s) => {
      s.queries = [
        {
          id: 'q2025', code: 'QS2025123101', title: '去年的单', status: 'delivered', priority: 'P2',
          requestDate: '2025-12-31', metrics: [], channels: [], checks: [], caliberChanges: [],
        },
        {
          id: 'q2026a', code: 'QS2026010101', title: '今年第一单', status: 'checked', priority: 'P1',
          requestDate: '2026-01-01',
          metrics: [{ id: 'm1', name: '指标A', definition: '口径A' }],
          channels: [{ id: 'c1', type: 'email', date: '2026-01-02', subject: '邮件A' }],
          checks: [{ id: 'k1', date: '2026-01-03', result: '一致' }],
          caliberChanges: [{ id: 'g1', date: '2026-01-04', from: '旧', to: '新' }],
          sqlText: 'SELECT 1', sqlEnv: '生产', rowCount: 12,
        },
        {
          id: 'q2026b', code: 'QS2026123101', title: '今年最后一单', status: 'pending_eval', priority: 'P2',
          requestDate: '2026-12-31', metrics: [], channels: [], checks: [], caliberChanges: [],
        },
      ];
    });

    // 年度边界是闭区间：2026-01-01 与 2026-12-31 都算 2026 年
    const y2026 = env.Queries.queriesOfYear('2026');
    assert.deepStrictEqual(y2026.map((q) => q.id).sort(), ['q2026a', 'q2026b']);
    const y2025 = env.Queries.queriesOfYear('2025');
    assert.deepStrictEqual(y2025.map((q) => q.id), ['q2025']);
    assert.strictEqual(env.Queries.queriesOfYear('all').length, 3);
    // years() 在窗口 realm 里创建数组，这里展开成当前 realm 再比较
    assert.deepStrictEqual([...env.Queries.years()], ['2026', '2025']);

    const files = unzip(env.Xlsx.build(env.Queries.buildSheets(y2026)));
    assert.deepStrictEqual(sheetNames(files), [
      '取数台账', '指标口径', 'SQL 与结果', '沟通留痕', '核对记录', '口径变更',
    ]);

    const main = readSheet(files, 0);
    assert.strictEqual(main.length, 3, '台账应一行一单（表头 + 2 行）');
    assert.strictEqual(main[0][0], '编号');
    assert.ok(main.some((r) => r[0] === 'QS2026010101' && r[1] === '今年第一单'));
    assert.ok(!main.some((r) => r[1] === '去年的单'), '导出不应包含其他年份');

    // 子记录逐条展开，且带着所属取数单的编号
    // （未填的字段不写进文件，Excel 里就是空白格）
    const metric = readSheet(files, 1);
    assert.deepStrictEqual(metric[1].slice(0, 4), ['QS2026010101', '今年第一单', '指标A', '口径A']);
    assert.strictEqual(metric[1][4], undefined, '未填的字段应留空，而不是塞占位值');
    const sql = readSheet(files, 2);
    // 列表按需求日期倒序，导出沿用同一顺序；按编号定位，不依赖行号
    const sqlRow = sql.find((r) => r[0] === 'QS2026010101');
    assert.ok(sqlRow, 'SQL 表缺少今年第一单');
    assert.strictEqual(sqlRow[9], 'SELECT 1');
    assert.strictEqual(sqlRow[4], 12, '结果行数应写成数值');
    assert.strictEqual(readSheet(files, 3)[1][4], '邮件A');
    assert.strictEqual(readSheet(files, 4)[1][4], '一致');
    assert.strictEqual(readSheet(files, 5)[1][3], '旧');
  } finally {
    env.cleanup();
  }
});

test('取数单：精简表单默认只露 4 项，展开「更多」后老数据字段一个不丢', async () => {
  const env = await createSeededEnv();
  try {
    env.Queries.openEditor(null);
    let modal = env.document.querySelector('#modal-host .panel');
    assert.ok(modal, '未打开取数单弹窗');

    // 「更多」默认折叠：折叠区里的字段存在但不可见
    const moreBox = modal.querySelector('[data-role="query-more"]');
    assert.ok(moreBox, '未找到「更多」区域');
    assert.ok(moreBox.classList.contains('hidden'), '「更多」应默认折叠');

    const moreBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
      /展开更多/.test(b.textContent)
    );
    assert.ok(moreBtn, '缺少「展开更多」按钮');
    assert.ok(!moreBtn.classList.contains('chip'), '「更多」按钮不应占用分区 chip，避免影响分区切换');

    moreBtn.click();
    assert.ok(!moreBox.classList.contains('hidden'), '点击后「更多」未展开');

    // 折叠区里的值照常写入：老数据不会因为精简而丢字段
    const inputs = modal.querySelectorAll('input[type=text]');
    inputs[0].value = '精简表单验证单';
    inputs[1].value = '人力资源部';
    inputs[2].value = '产品一组 · 乙同学';
    inputs[3].value = '数据侧 · 甲同学';
    inputs[4].value = '数据开发 · 我';

    const dateInputs = modal.querySelectorAll('input[type=date]');
    // 顺序：编号日期 / 需求日期 / 交付期限 / 数据周期起 / 数据周期止
    dateInputs[2].value = '2026-08-08';

    const save = Array.from(modal.querySelectorAll('button')).find((b) => /创建取数单/.test(b.textContent));
    save.click();

    const created = env.Store.state.queries[env.Store.state.queries.length - 1];
    assert.strictEqual(created.title, '精简表单验证单');
    assert.strictEqual(created.requester, '人力资源部');
    assert.strictEqual(created.pm, '产品一组 · 乙同学', '折叠区里的产品经理应照常保存');
    assert.strictEqual(created.owner, '数据侧 · 甲同学');
    assert.strictEqual(created.executor, '数据开发 · 我');
    assert.strictEqual(created.dueDate, '2026-08-08', '折叠区里的交付期限应照常保存');

    // 周期倒置时自动展开「更多」，否则用户看不到红字对应的输入框
    env.Queries.openEditor(null);
    modal = env.document.querySelector('#modal-host .panel');
    modal.querySelectorAll('input[type=text]')[0].value = '周期校验单';
    const d2 = modal.querySelectorAll('input[type=date]');
    d2[3].value = '2026-05-01';
    d2[4].value = '2026-04-01';
    Array.from(modal.querySelectorAll('button'))
      .find((b) => /创建取数单/.test(b.textContent))
      .click();
    assert.ok(modal.textContent.includes('不能早于开始日期'), '缺少周期校验提示');
    const box2 = modal.querySelector('[data-role="query-more"]');
    assert.ok(box2, '未找到「更多」区域');
    assert.ok(!box2.classList.contains('hidden'), '周期报错时应自动展开「更多」');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 投产 ---------------- */

test('投产：按版本日期区间筛选，边界为闭区间', async () => {
  const env = await createSeededEnv();
  try {
    env.Store.mutate((s) => {
      s.releases = [
        { id: 'r1', version: 'v1.0.0', title: '一月版', date: '2026-01-15', status: 'released', owner: '', note: '', items: [{ id: 'i1', type: 'feature', title: 'A', dev: '张三' }] },
        { id: 'r2', version: 'v1.1.0', title: '六月版', date: '2026-06-15', status: 'released', owner: '', note: '', items: [] },
        { id: 'r3', version: 'v2.0.0', title: '十二月版', date: '2026-12-15', status: 'planned', owner: '', note: '', items: [] },
        { id: 'r4', version: 'v0.9.0', title: '去年版', date: '2025-12-31', status: 'released', owner: '', note: '', items: [] },
      ];
    });

    const ids = () => env.Releases.filteredReleases().map((r) => r.id).sort();

    env.Releases.filter.from = '2026-01-01';
    env.Releases.filter.to = '2026-12-31';
    assert.deepStrictEqual(ids(), ['r1', 'r2', 'r3'], '整年区间应含首尾');

    env.Releases.filter.from = '2026-01-15';
    env.Releases.filter.to = '2026-06-15';
    assert.deepStrictEqual(ids(), ['r1', 'r2'], '边界日期本身应被包含');

    env.Releases.filter.from = '2026-06-16';
    env.Releases.filter.to = '';
    assert.deepStrictEqual(ids(), ['r3'], '只给起始日期时应为开区间上界');

    // 视图应同步（筛选后只显示区间内的版本）
    env.Releases.filter.from = '2026-01-01';
    env.Releases.filter.to = '2026-06-30';
    env.OpsDesk.App.go('releases');
    const text = env.document.getElementById('view-root').textContent;
    assert.ok(text.includes('v1.1.0'), '区间内版本未显示');
    assert.ok(!text.includes('v2.0.0'), '区间外版本不应显示');

    env.Releases.filter.from = '';
    env.Releases.filter.to = '';
  } finally {
    env.cleanup();
  }
});

test('投产：导出应包含版本台账与投产内容明细两张表', async () => {
  const env = await createSeededEnv();
  try {
    env.Store.mutate((s) => {
      s.releases = [
        {
          id: 'r1', version: 'v1.2.0', title: '灰度版', date: '2026-03-01',
          status: 'released', owner: '我', note: '回滚预案已备',
          items: [
            { id: 'i1', type: 'feature', title: '批次管理台账', dev: '张三', note: '灰度 10%' },
            { id: 'i2', type: 'fix', title: '修复超时', dev: '李四', note: '' },
          ],
        },
      ];
    });

    const files = unzip(env.Xlsx.build(env.Releases.buildSheets(env.Releases.filteredReleases())));
    assert.deepStrictEqual(sheetNames(files), ['版本台账', '投产内容明细']);

    const main = readSheet(files, 0);
    assert.deepStrictEqual(main[1], ['v1.2.0', '灰度版', '2026-03-01', '已上线', '我', 2, '回滚预案已备']);

    const items = readSheet(files, 1);
    assert.strictEqual(items.length, 3, '明细应一行一条');
    assert.deepStrictEqual(items[1], ['v1.2.0', '灰度版', '2026-03-01', '业务需求', '批次管理台账', '张三', '灰度 10%']);
    assert.strictEqual(items[2][3], '缺陷修复');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 工作记录 ---------------- */

test('工作记录：按天 / 按月 / 按年导出，流水与任务可选', async () => {
  const env = await createSeededEnv();
  try {
    env.Store.mutate((s) => {
      s.projects = [{ id: 'prj_a', name: '数据平台', color: '#38bdf8', flagship: false, desc: '' }];
      s.timeLogs = [
        { id: 'l1', date: '2026-03-01', startTime: '09:00', endTime: '10:30', category: 'dev', desc: '写脚本', project: 'prj_a', createdAt: 1 },
        { id: 'l2', date: '2026-03-20', startTime: '14:00', endTime: '15:00', category: 'meeting', desc: '评审会', project: null, createdAt: 2 },
        { id: 'l3', date: '2026-12-31', startTime: '23:00', endTime: '01:00', category: 'ops', desc: '跨天值守', project: null, createdAt: 3 },
        { id: 'l4', date: '2025-12-31', startTime: '09:00', endTime: '10:00', category: 'dev', desc: '去年的', project: null, createdAt: 4 },
      ];
      s.tasks = [
        { id: 't1', title: '三月任务', project: 'prj_a', date: '2026-03-02', startTime: '09:00', endTime: '10:00', status: 'done', priority: 'P1', flagship: true, note: '备注' },
        { id: 't2', title: '十二月任务', project: 'prj_a', date: '2026-12-31', startTime: '09:00', endTime: '10:00', status: 'todo', priority: 'P2', flagship: false, note: '' },
      ];
    });

    const sheetOf = (opts) => {
      const files = unzip(env.Xlsx.build(env.TimeLog.buildWorkSheets(opts)));
      return { names: sheetNames(files), files };
    };

    // 按天：只有当天那一条流水
    let r = sheetOf({ from: '2026-03-01', to: '2026-03-01', withLogs: true, withTasks: false });
    assert.deepStrictEqual(r.names, ['时间流水', '分类汇总']);
    let logs = readSheet(r.files, 0);
    assert.strictEqual(logs.length, 2, '按天应只有 1 条流水');
    assert.strictEqual(logs[1][6], '写脚本');
    assert.strictEqual(logs[1][3], 90, '时长应写成分钟数值');
    assert.strictEqual(logs[1][7], '数据平台', '关联项目应写成名称');

    // 按月：3 月两条，跨天值守不在其中
    r = sheetOf({ from: '2026-03-01', to: '2026-03-31', withLogs: true, withTasks: false });
    logs = readSheet(r.files, 0);
    assert.strictEqual(logs.length, 3);
    assert.ok(logs.some((x) => x[6] === '评审会'));
    assert.ok(!logs.some((x) => x[6] === '跨天值守'));

    // 按年：2026 全年三条，2025 的不进来；跨天时长按 120 分钟计
    r = sheetOf({ from: '2026-01-01', to: '2026-12-31', withLogs: true, withTasks: false });
    logs = readSheet(r.files, 0);
    assert.strictEqual(logs.length, 4);
    const cross = logs.find((x) => x[6] === '跨天值守');
    assert.strictEqual(cross[3], 120, '跨天时长口径应与界面一致');
    const summary = readSheet(r.files, 1);
    assert.strictEqual(summary[0][0], '分类');
    assert.ok(summary.some((x) => x[0] === '开发'));

    // 只要任务
    r = sheetOf({ from: '2026-01-01', to: '2026-12-31', withLogs: false, withTasks: true });
    assert.deepStrictEqual(r.names, ['日程任务']);
    const tasks = readSheet(r.files, 0);
    assert.strictEqual(tasks.length, 3);
    assert.deepStrictEqual(tasks[1], ['2026-03-02', '09:00', '10:00', '三月任务', '数据平台', '已完成', 'P1 高', '是', '备注']);

    // 两者都要
    r = sheetOf({ from: '2026-01-01', to: '2026-12-31', withLogs: true, withTasks: true });
    assert.deepStrictEqual(r.names, ['时间流水', '分类汇总', '日程任务']);
  } finally {
    env.cleanup();
  }
});

test('工作记录：范围切换应改变列表口径，默认仍是当天', async () => {
  const env = await createSeededEnv();
  try {
    const root = env.document.getElementById('view-root');
    env.TimeLog.render(root);
    assert.strictEqual(env.TimeLog.scope, 'day', '默认应只看当天');
    assert.strictEqual(env.TimeLog.rangeOf().from, env.Utils.today());
    assert.strictEqual(env.TimeLog.rangeOf().to, env.Utils.today());

    env.TimeLog.setScope('month');
    env.TimeLog.render(root);
    const m = env.TimeLog.rangeOf();
    assert.strictEqual(m.from, env.Utils.today().slice(0, 7) + '-01');
    assert.ok(m.to >= m.from, '月末不应早于月初');

    env.TimeLog.setScope('year');
    env.TimeLog.render(root);
    const y = env.TimeLog.rangeOf();
    assert.strictEqual(y.from, env.Utils.today().slice(0, 4) + '-01-01');
    assert.strictEqual(y.to, env.Utils.today().slice(0, 4) + '-12-31');

    env.TimeLog.setScope('all');
    env.TimeLog.render(root);
    assert.strictEqual(env.TimeLog.rangeOf().from, '');
    assert.strictEqual(env.TimeLog.rangeOf().to, '');

    env.TimeLog.setScope('day');
    env.TimeLog.render(root);
  } finally {
    env.cleanup();
  }
});
