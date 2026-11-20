#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
OpsDesk 便携包打包脚本（麒麟 / ARM 办公电脑用）

用法：
    python3 tools/pack.py            # 打包到 dist/
    npm run pack                     # 等价于上面这条

做了什么：
1. 从 src/js/utils.js 读版本号（U.APP_VERSION，唯一来源）
2. 按白名单规则收集程序文件（排除 .git / node_modules / 数据文件等）
3. 打出「OpsDesk-v17-便携包-麒麟ARM-YYYYMMDD.zip」
   - 非 ASCII 文件名写 UTF-8 标记（flag bit 11），部分精简发行版的
     解压工具不会把中文名改乱
   - 脚本类文件保留 755 权限（解压后可直接双击运行）
   - 不带顶层目录，解压出来就是程序文件
4. 打印校验信息与 SHA256
"""

import hashlib
import os
import re
import stat
import sys
import zipfile
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, 'dist')

# 不进包的东西
EXCLUDE_DIRS = {
    '.git', 'node_modules', 'dist', 'data', '__pycache__',
    '.idea', '.vscode', '.pytest_cache', '.mypy_cache',
}
EXCLUDE_FILES = {'.DS_Store', 'Thumbs.db', 'desktop.ini'}
# 数据 / 备份 / 快照：含用户真实数据，绝不进包
DATA_PREFIXES = ('opsdesk-data', 'opsdesk-backup', 'opsdesk-snapshot', 'opsdesk-diagnostic')


def read_version():
    """从 utils.js 读版本号：U.APP_VERSION = 'v17'"""
    path = os.path.join(ROOT, 'src', 'js', 'utils.js')
    with open(path, encoding='utf-8') as f:
        src = f.read()
    m = re.search(r"U\.APP_VERSION\s*=\s*'([^']+)'", src)
    if not m:
        raise SystemExit('在 src/js/utils.js 里找不到 U.APP_VERSION，打包中止')
    return m.group(1)


def excluded(rel_path):
    parts = rel_path.replace('\\', '/').split('/')
    for p in parts[:-1]:
        if p in EXCLUDE_DIRS:
            return True
    name = parts[-1]
    if name in EXCLUDE_FILES:
        return True
    if name.startswith(DATA_PREFIXES) and name.endswith('.json'):
        return True
    if name.endswith('.tmp') or name.endswith('.log'):
        return True
    return False


def collect():
    """收集要进包的文件（返回相对路径列表，已排序，保证打包结果可复现）"""
    files = []
    for root, dirs, names in os.walk(ROOT):
        dirs[:] = sorted(d for d in dirs if d not in EXCLUDE_DIRS)
        for n in sorted(names):
            full = os.path.join(root, n)
            rel = os.path.relpath(full, ROOT)
            if excluded(rel):
                continue
            files.append(rel)
    return files


def build(out_path, files):
    with zipfile.ZipFile(out_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in files:
            full = os.path.join(ROOT, rel)
            zi = zipfile.ZipInfo.from_file(full, rel)
            zi.flag_bits |= 0x800  # UTF-8 文件名标记
            zi.compress_type = zipfile.ZIP_DEFLATED
            mode = os.stat(full).st_mode
            if rel.endswith(('.sh', '.command', '.bat', '.py')):
                mode = (mode & 0o777) | 0o755  # 脚本解压后可直接运行
            zi.external_attr = (stat.S_IFREG | mode) << 16
            with open(full, 'rb') as fh:
                zf.writestr(zi, fh.read())


def verify(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        bad_utf8 = [
            n for n in names
            if any(ord(c) > 127 for c in n) and not (z.getinfo(n).flag_bits & 0x800)
        ]
        scripts = [n for n in names if n.endswith(('.sh', '.command', '.bat', '.py'))]
        bad_mode = [
            n for n in scripts
            if (z.getinfo(n).external_attr >> 16) & 0o777 != 0o755
        ]
        data_leak = [
            n for n in names
            if n.startswith(DATA_PREFIXES) and n.endswith('.json')
        ]
        return {
            'count': len(names),
            'bad_utf8': bad_utf8,
            'bad_mode': bad_mode,
            'data_leak': data_leak,
            'scripts': len(scripts),
        }


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 16), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    version = read_version()
    stamp = date.today().strftime('%Y%m%d')
    name = 'OpsDesk-%s-便携包-麒麟ARM-%s.zip' % (version, stamp)
    out = os.path.join(DIST, name)

    os.makedirs(DIST, exist_ok=True)
    files = collect()
    if not files:
        raise SystemExit('没有收集到任何文件，打包中止')

    build(out, files)
    v = verify(out)

    print('版本号    : %s' % version)
    print('输出文件  : dist/%s' % name)
    print('文件数    : %d' % v['count'])
    print('脚本权限  : %d 个脚本全部 755 %s' % (v['scripts'], '✓' if not v['bad_mode'] else '✗'))
    print('UTF-8 标记: %s' % ('全部非 ASCII 文件名已标记 ✓' if not v['bad_utf8'] else '缺失 %s ✗' % v['bad_utf8']))
    print('数据泄漏  : %s' % ('无 ✓' if not v['data_leak'] else '发现 %s ✗' % v['data_leak']))
    print('大小      : %d 字节' % os.path.getsize(out))
    print('SHA256    : %s' % sha256(out))

    if v['bad_mode'] or v['bad_utf8'] or v['data_leak']:
        raise SystemExit('校验未通过')
    print('\n✅ 打包完成')


if __name__ == '__main__':
    main()
