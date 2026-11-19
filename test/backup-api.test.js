'use strict';
/* ============================================================
   test/backup-api.test.js — 目录备份接口集成测试
   真实起一个 serve.py 子进程，验证：
     · 主备份写入 / 读取
     · 写入主备份时，上一份自动轮转为 opsdesk-data.prev.json（误覆盖也能回滚）
     · 带名快照可写入、可列出、可读取
     · 非法文件名被拒绝（防目录穿越）
   测试跑在独立临时目录里，不会碰工作目录的真实数据文件。
   ============================================================ */

const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const SERVE = path.join(ROOT, 'serve.py');

/** python3 是否可用 */
function hasPython() {
  try {
    const r = spawnSync('python3', ['--version'], { encoding: 'utf8' });
    return r.status === 0;
  } catch (e) {
    return false;
  }
}

/** 找一个空闲端口 */
function freePort() {
  const net = require('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

/** 发一个 HTTP 请求 */
function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const headers = {};
    if (payload != null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      /* Python 的 SimpleHTTPRequestHandler 不支持 chunked 请求体，必须给 Content-Length */
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (e) { /* 非 JSON 响应 */ }
          resolve({ status: res.statusCode, json, raw: data });
        });
      }
    );
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 起一个隔离目录里的 serve.py */
async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsdesk-serve-'));
  fs.copyFileSync(SERVE, path.join(dir, 'serve.py'));
  const port = await freePort();
  const proc = spawn('python3', ['serve.py', String(port)], { cwd: dir, stdio: 'ignore' });

  /* 等端口起来 */
  for (let i = 0; i < 60; i++) {
    try {
      await request(port, 'GET', '/__opsdesk/backups');
      break;
    } catch (e) {
      await sleep(100);
    }
  }
  return {
    dir,
    port,
    stop() {
      try { proc.kill(); } catch (e) { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    },
  };
}

const PAYLOAD_A = {
  app: 'opsdesk', version: 1, exportedAt: '2026-11-18T02:00:00.000Z',
  state: { projects: [{ id: 'p1', name: 'A' }], tasks: [{ id: 't1', title: '任务A' }] },
};
const PAYLOAD_B = {
  app: 'opsdesk', version: 1, exportedAt: '2026-11-18T03:00:00.000Z',
  state: { projects: [{ id: 'p1', name: 'A' }], tasks: [{ id: 't2', title: '任务B' }] },
};

test('备份接口：主备份写入、读取、上一份轮转、带名快照与列表', { skip: hasPython() ? false : '未安装 python3' }, async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());

  /* 初始状态：没有任何备份 */
  const empty = await request(srv.port, 'GET', '/__opsdesk/backups');
  assert.equal(empty.status, 200);
  assert.equal(empty.json.ok, true);
  assert.equal(empty.json.files.length, 0, '初始应没有备份文件');

  const missing = await request(srv.port, 'GET', '/__opsdesk/backup');
  assert.equal(missing.status, 404, '还没有备份时 GET 应 404');

  /* 写入主备份 */
  const put1 = await request(srv.port, 'PUT', '/__opsdesk/backup', PAYLOAD_A);
  assert.equal(put1.status, 200);
  assert.equal(put1.json.file, 'opsdesk-data.json');

  const get1 = await request(srv.port, 'GET', '/__opsdesk/backup');
  assert.equal(get1.status, 200);
  const got1 = JSON.parse(get1.json.content);
  assert.equal(got1.state.tasks[0].title, '任务A', '读回的主备份内容应一致');

  /* 再写一次：上一份应被轮转到 opsdesk-data.prev.json */
  const put2 = await request(srv.port, 'PUT', '/__opsdesk/backup', PAYLOAD_B);
  assert.equal(put2.status, 200);

  const prevPath = path.join(srv.dir, 'opsdesk-data.prev.json');
  assert.ok(fs.existsSync(prevPath), '写入后应生成上一份副本');
  const prev = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
  assert.equal(prev.state.tasks[0].title, '任务A', '上一份副本应保存的是写入前的内容');

  const get2 = await request(srv.port, 'GET', '/__opsdesk/backup');
  assert.equal(JSON.parse(get2.json.content).state.tasks[0].title, '任务B', '主备份应是最新的');

  /* 带名快照 */
  const snapName = 'opsdesk-snapshot-preimport-2026-11-18.json';
  const putSnap = await request(srv.port, 'PUT', '/__opsdesk/backup/' + snapName, PAYLOAD_A);
  assert.equal(putSnap.status, 200);
  assert.equal(putSnap.json.file, snapName);
  assert.ok(fs.existsSync(path.join(srv.dir, snapName)), '快照文件应落盘');

  const getSnap = await request(srv.port, 'GET', '/__opsdesk/backup/' + snapName);
  assert.equal(getSnap.status, 200);
  assert.equal(JSON.parse(getSnap.json.content).state.tasks[0].title, '任务A');

  /* 列表 */
  const list = await request(srv.port, 'GET', '/__opsdesk/backups');
  assert.equal(list.status, 200);
  const names = list.json.files.map((f) => f.name);
  assert.ok(names.indexOf('opsdesk-data.json') >= 0, '列表应含主备份');
  assert.ok(names.indexOf('opsdesk-data.prev.json') >= 0, '列表应含上一份副本');
  assert.ok(names.indexOf(snapName) >= 0, '列表应含快照');
  list.json.files.forEach((f) => {
    assert.ok(f.bytes > 0, '每个文件都应有字节数');
    assert.ok(f.mtime > 0, '每个文件都应有修改时间');
  });

  /* 非法文件名必须被拒绝（防目录穿越） */
  const bad1 = await request(srv.port, 'PUT', '/__opsdesk/backup/..%2Fescape.json', PAYLOAD_A);
  assert.equal(bad1.status, 400, '路径穿越应被拒绝');
  const bad2 = await request(srv.port, 'GET', '/__opsdesk/backup/..%2Fescape.json');
  assert.equal(bad2.status, 400, '路径穿越读取应被拒绝');
  assert.ok(!fs.existsSync(path.join(path.dirname(srv.dir), 'escape.json')), '不得写出目录外的文件');

  /* 非 JSON 内容必须被拒绝 */
  const bad3 = await request(srv.port, 'PUT', '/__opsdesk/backup', 'not json at all');
  assert.equal(bad3.status, 400, '非法 JSON 应被拒绝');

  /* 删除 */
  const del = await request(srv.port, 'DELETE', '/__opsdesk/backup/' + snapName);
  assert.equal(del.status, 200);
  assert.ok(!fs.existsSync(path.join(srv.dir, snapName)), '快照应被删除');
});

test('备份接口：GET 目录备份在内容损坏时不应返回 500', { skip: hasPython() ? false : '未安装 python3' }, async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());

  fs.writeFileSync(path.join(srv.dir, 'opsdesk-data.json'), '{ 这不是合法 JSON', 'utf8');
  const res = await request(srv.port, 'GET', '/__opsdesk/backup');
  assert.equal(res.status, 200, '读文件本身应成功（内容合法性由前端判断）');
  assert.equal(res.json.ok, true);
});
