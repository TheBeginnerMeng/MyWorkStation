/* ============================================================
   xlsx.js — 零依赖的最小 .xlsx 生成器
   浏览器端不能装第三方库，所以这里手写：
     1) UTF-8 编码 + CRC32 + store（不压缩）方式的 ZIP 打包
     2) OOXML 里最小的一套部件（工作簿 / 样式 / 若干工作表）
   产出的是标准 xlsx，Excel / WPS / LibreOffice 都能直接打开。

   用法：
     Xlsx.download('取数台账-2026.xlsx', [
       { name: '取数台账', header: ['编号', '内容'], widths: [16, 40], rows: [['QS2026010101', '…']] }
     ]);
   单元格值：数字写成数值单元格，其余一律写成文本（日期保持 'YYYY-MM-DD' 文本，
   按字典序排序与日期序一致，也不会踩 1900 序列号与时区的坑）。
   文本以 inlineStr 写入 —— 文件里根本没有 <f> 公式节点，
   所以以 = + - @ 开头的用户输入不会被当成公式执行。
   ============================================================ */
(function (global) {
  'use strict';

  var MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  /* ---------------- UTF-8 编码（不依赖 TextEncoder） ---------------- */

  function utf8Bytes(str) {
    var s = String(str == null ? '' : str);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        var next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          c = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          i++;
        } else {
          c = 0xfffd; // 孤立的高位代理项
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        c = 0xfffd; // 孤立的低位代理项
      }
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c < 0x10000) {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      } else {
        out.push(
          0xf0 | (c >> 18),
          0x80 | ((c >> 12) & 0x3f),
          0x80 | ((c >> 6) & 0x3f),
          0x80 | (c & 0x3f)
        );
      }
    }
    return out;
  }

  /* ---------------- CRC32 ---------------- */

  var CRC_TABLE = (function () {
    var t = new Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  /* ---------------- 字节缓冲 ---------------- */

  function ByteBuf() {
    this.b = [];
  }
  ByteBuf.prototype.u16 = function (v) {
    this.b.push(v & 0xff, (v >>> 8) & 0xff);
  };
  ByteBuf.prototype.u32 = function (v) {
    this.b.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  };
  ByteBuf.prototype.bytes = function (arr) {
    for (var i = 0; i < arr.length; i++) this.b.push(arr[i] & 0xff);
  };
  ByteBuf.prototype.toUint8Array = function () {
    return new Uint8Array(this.b);
  };

  /* ---------------- ZIP（store，不压缩） ---------------- */

  /**
   * @param {Array} files [{name: string, data: number[]}]
   * @returns {Uint8Array}
   */
  function zip(files) {
    var buf = new ByteBuf();
    var central = [];
    var now = new Date();
    var dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
    var dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

    files.forEach(function (f) {
      var nameBytes = utf8Bytes(f.name);
      var data = f.data;
      var crc = crc32(data);
      var offset = buf.b.length;

      buf.u32(0x04034b50); // local file header
      buf.u16(20); // version needed
      buf.u16(0x0800); // 文件名按 UTF-8 解释
      buf.u16(0); // method = store
      buf.u16(dosTime);
      buf.u16(dosDate);
      buf.u32(crc);
      buf.u32(data.length);
      buf.u32(data.length);
      buf.u16(nameBytes.length);
      buf.u16(0); // extra
      buf.bytes(nameBytes);
      buf.bytes(data);

      central.push({ name: nameBytes, crc: crc, size: data.length, offset: offset });
    });

    var cdStart = buf.b.length;
    central.forEach(function (e) {
      buf.u32(0x02014b50); // central directory header
      buf.u16(20); // version made by
      buf.u16(20); // version needed
      buf.u16(0x0800);
      buf.u16(0);
      buf.u16(dosTime);
      buf.u16(dosDate);
      buf.u32(e.crc);
      buf.u32(e.size);
      buf.u32(e.size);
      buf.u16(e.name.length);
      buf.u16(0); // extra
      buf.u16(0); // comment
      buf.u16(0); // disk number start
      buf.u16(0); // internal attrs
      buf.u32(0); // external attrs
      buf.u32(e.offset);
      buf.bytes(e.name);
    });
    var cdSize = buf.b.length - cdStart;

    buf.u32(0x06054b50); // end of central directory
    buf.u16(0);
    buf.u16(0);
    buf.u16(central.length);
    buf.u16(central.length);
    buf.u32(cdSize);
    buf.u32(cdStart);
    buf.u16(0);

    return buf.toUint8Array();
  }

  /* ---------------- XML 片段 ---------------- */

  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

  /** 文本节点转义：先剔除 XML 1.0 非法控制字符，再转 & < >，最后把孤立回车写成实体 */
  function xmlText(s) {
    var t = String(s == null ? '' : s)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\r/g, '&#13;');
    return t;
  }

  /** 属性值转义：在文本转义的基础上再转引号 */
  function xmlAttr(s) {
    return xmlText(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  /** 0 基列序号 -> 列字母（0 -> A，26 -> AA） */
  function colLetter(n) {
    var s = '';
    n = n + 1;
    while (n > 0) {
      var m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  /** 工作表名清洗：Excel 禁 [ ] : * ? / \，最长 31 字符，不能为空 */
  function sheetName(name, index) {
    var s = String(name == null ? '' : name)
      .replace(/[\[\]:*?\/\\]/g, ' ')
      .replace(/^'+|'+$/g, '')
      .trim()
      .slice(0, 31);
    return s || 'Sheet' + (index + 1);
  }

  /** 工作表名去重（同名的加 (2)、(3)） */
  function uniqueNames(sheets) {
    var used = {};
    return sheets.map(function (sh, i) {
      var base = sheetName(sh.name, i);
      var name = base;
      var n = 2;
      while (used[name]) {
        name = base.slice(0, 28) + '(' + n + ')';
        n++;
      }
      used[name] = true;
      return name;
    });
  }

  /* 样式表：0 = 普通，1 = 表头（加粗 + 浅底），2 = 自动换行（长文本用） */
  var STYLE_XML =
    XML_HEAD +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="等线"/></font>' +
    '<font><b/><sz val="11"/><name val="等线"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  function cellXml(ref, value, style) {
    var sAttr = style ? ' s="' + style + '"' : '';
    if (typeof value === 'number' && isFinite(value)) {
      return '<c r="' + ref + '"' + sAttr + '><v>' + value + '</v></c>';
    }
    if (value == null || value === '') return '';
    return (
      '<c r="' + ref + '"' + sAttr + ' t="inlineStr"><is><t xml:space="preserve">' +
      xmlText(value) +
      '</t></is></c>'
    );
  }

  /**
   * 单张工作表 XML
   * @param {Object} sheet {name, header[], widths[], rows[][], wrap[]（需要自动换行的列序号）}
   */
  function sheetXml(sheet) {
    var header = sheet.header || [];
    var rows = sheet.rows || [];
    var widths = sheet.widths || [];
    var wrap = sheet.wrap || [];
    var colCount = Math.max(header.length, 1);
    var lastCol = colLetter(colCount - 1);
    var lastRow = rows.length + 1;
    var out = [];

    out.push(XML_HEAD);
    out.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">');
    out.push('<dimension ref="A1:' + lastCol + lastRow + '"/>');
    out.push(
      '<sheetViews><sheetView workbookViewId="0">' +
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
        '</sheetView></sheetViews>'
    );
    out.push('<sheetFormatPr defaultRowHeight="15"/>');

    if (widths.length) {
      out.push('<cols>');
      for (var w = 0; w < widths.length; w++) {
        if (!widths[w]) continue;
        out.push(
          '<col min="' + (w + 1) + '" max="' + (w + 1) + '" width="' + widths[w] + '" customWidth="1"/>'
        );
      }
      out.push('</cols>');
    }

    out.push('<sheetData>');
    out.push('<row r="1" ht="20" customHeight="1">');
    header.forEach(function (h, c) {
      out.push(cellXml(colLetter(c) + '1', h, 1));
    });
    out.push('</row>');

    rows.forEach(function (row, ri) {
      var r = ri + 2;
      out.push('<row r="' + r + '">');
      for (var c = 0; c < row.length; c++) {
        var style = wrap.indexOf(c) >= 0 ? 2 : 0;
        out.push(cellXml(colLetter(c) + r, row[c], style));
      }
      out.push('</row>');
    });
    out.push('</sheetData>');

    // 表头筛选器：导出后能直接按列倒查
    if (header.length && rows.length) {
      out.push('<autoFilter ref="A1:' + lastCol + lastRow + '"/>');
    }
    out.push('</worksheet>');
    return out.join('');
  }

  function contentTypesXml(count) {
    var out = [XML_HEAD];
    out.push('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">');
    out.push('<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>');
    out.push('<Default Extension="xml" ContentType="application/xml"/>');
    out.push(
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    );
    out.push(
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    );
    for (var i = 1; i <= count; i++) {
      out.push(
        '<Override PartName="/xl/worksheets/sheet' +
          i +
          '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      );
    }
    out.push('</Types>');
    return out.join('');
  }

  function rootRelsXml() {
    return (
      XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'
    );
  }

  function workbookXml(names) {
    var out = [XML_HEAD];
    out.push(
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    );
    out.push('<sheets>');
    names.forEach(function (name, i) {
      out.push('<sheet name="' + xmlAttr(name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>');
    });
    out.push('</sheets>');
    out.push('</workbook>');
    return out.join('');
  }

  function workbookRelsXml(count) {
    var out = [XML_HEAD];
    out.push('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">');
    for (var i = 1; i <= count; i++) {
      out.push(
        '<Relationship Id="rId' +
          i +
          '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' +
          i +
          '.xml"/>'
      );
    }
    out.push(
      '<Relationship Id="rId' +
        (count + 1) +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    );
    out.push('</Relationships>');
    return out.join('');
  }

  /* ---------------- 对外 API ---------------- */

  /**
   * 生成 xlsx 字节
   * @param {Array} sheets [{name, header, widths, rows, wrap}]
   * @returns {Uint8Array}
   */
  function build(sheets) {
    var list = sheets && sheets.length ? sheets : [{ name: 'Sheet1', header: [], rows: [] }];
    var names = uniqueNames(list);
    var files = [];

    files.push({ name: '[Content_Types].xml', data: utf8Bytes(contentTypesXml(list.length)) });
    files.push({ name: '_rels/.rels', data: utf8Bytes(rootRelsXml()) });
    files.push({ name: 'xl/workbook.xml', data: utf8Bytes(workbookXml(names)) });
    files.push({ name: 'xl/_rels/workbook.xml.rels', data: utf8Bytes(workbookRelsXml(list.length)) });
    files.push({ name: 'xl/styles.xml', data: utf8Bytes(STYLE_XML) });
    list.forEach(function (sheet, i) {
      files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: utf8Bytes(sheetXml(sheet)) });
    });

    return zip(files);
  }

  /** 触发浏览器下载；失败返回 false（不抛，避免打断界面） */
  function download(filename, sheets) {
    try {
      var bytes = build(sheets);
      var blob = new Blob([bytes], { type: MIME });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 2000);
      return true;
    } catch (e) {
      if (global.console && console.error) console.error('[xlsx] 导出失败', e);
      return false;
    }
  }

  /** 字节 -> base64（自测与排查用） */
  function toBase64(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return global.btoa(bin);
  }

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.Xlsx = {
    build: build,
    download: download,
    toBase64: toBase64,
    sheetName: sheetName,
    colLetter: colLetter,
    xmlText: xmlText,
    xmlAttr: xmlAttr,
  };
})(window);
