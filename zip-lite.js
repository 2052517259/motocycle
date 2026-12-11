/* MOTO // GARAGE — 轻量 ZIP 编解码（store 模式，无压缩、零依赖）
   仅用于数据迁移包：结构化 JSON + 媒体二进制。媒体本身已是压缩格式，store 模式足够。
   实现 ZIP 必需的 CRC32、本地文件头、中央目录、EOCD；不依赖任何外部库，离线可用。 */
(function (M) {
  'use strict';

  var TE = new TextEncoder(), TD = new TextDecoder('utf-8');

  /* --- CRC32（IEEE 802.3，表驱动） --- */
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function dosTime(d) {
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
    var date = (((d.getFullYear() - 1980) & 0x7F) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time: time & 0xFFFF, date: date & 0xFFFF };
  }

  function u16(a, o, v) { a[o] = v & 0xFF; a[o + 1] = (v >>> 8) & 0xFF; }
  function u32(a, o, v) { a[o] = v & 0xFF; a[o + 1] = (v >>> 8) & 0xFF; a[o + 2] = (v >>> 16) & 0xFF; a[o + 3] = (v >>> 24) & 0xFF; }
  function r16(a, o) { return a[o] | (a[o + 1] << 8); }
  function r32(a, o) { return (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0; }

  /* 打包：files = [{ name:string, data:Uint8Array }] -> Uint8Array(zip) */
  function encode(files) {
    var now = dosTime(new Date());
    var locals = [], centrals = [], offset = 0;
    files.forEach(function (f) {
      var name = TE.encode(f.name), data = f.data, crc = crc32(data), size = data.length;
      var local = new Uint8Array(30 + name.length + size);
      u32(local, 0, 0x04034B50); u16(local, 4, 20); u16(local, 6, 0x0800); // UTF-8 标志
      u16(local, 8, 0); u16(local, 10, now.time); u16(local, 12, now.date);
      u32(local, 14, crc); u32(local, 18, size); u32(local, 22, size);
      u16(local, 26, name.length); u16(local, 28, 0);
      local.set(name, 30); local.set(data, 30 + name.length);
      locals.push(local);
      var cen = new Uint8Array(46 + name.length);
      u32(cen, 0, 0x02014B50); u16(cen, 4, 20); u16(cen, 6, 20); u16(cen, 8, 0x0800);
      u16(cen, 10, 0); u16(cen, 12, now.time); u16(cen, 14, now.date);
      u32(cen, 16, crc); u32(cen, 20, size); u32(cen, 24, size);
      u16(cen, 28, name.length); u16(cen, 30, 0); u16(cen, 32, 0);
      u16(cen, 34, 0); u16(cen, 36, 0); u32(cen, 38, 0); u32(cen, 42, offset);
      cen.set(name, 46);
      centrals.push(cen);
      offset += local.length;
    });
    var centralSize = centrals.reduce(function (s, c) { return s + c.length; }, 0);
    var eocd = new Uint8Array(22);
    u32(eocd, 0, 0x06054B50); u16(eocd, 4, 0); u16(eocd, 6, 0);
    u16(eocd, 8, files.length); u16(eocd, 10, files.length);
    u32(eocd, 12, centralSize); u32(eocd, 16, offset); u16(eocd, 20, 0);
    var total = offset + centralSize + eocd.length, out = new Uint8Array(total), p = 0;
    locals.forEach(function (b) { out.set(b, p); p += b.length; });
    centrals.forEach(function (b) { out.set(b, p); p += b.length; });
    out.set(eocd, p);
    return out;
  }

  /* 解包：ArrayBuffer -> [{ name, data:Uint8Array }]，CRC 校验失败抛错 */
  function decode(buffer) {
    var a = new Uint8Array(buffer), n = a.length;
    var eocd = -1;
    for (var i = n - 22; i >= 0 && i >= n - 65557; i--) { if (r32(a, i) === 0x06054B50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('不是有效的 ZIP 文件');
    var count = r16(a, eocd + 10), p = r32(a, eocd + 16), out = [];
    for (var k = 0; k < count; k++) {
      if (r32(a, p) !== 0x02014B50) throw new Error('ZIP 中央目录损坏');
      var method = r16(a, p + 10);
      if (method !== 0) throw new Error('不支持的压缩方式（仅支持无压缩迁移包）');
      var crc = r32(a, p + 16), size = r32(a, p + 24);
      var nameLen = r16(a, p + 28), extraLen = r16(a, p + 30), commentLen = r16(a, p + 32);
      var localOff = r32(a, p + 42);
      var name = TD.decode(a.subarray(p + 46, p + 46 + nameLen));
      if (r32(a, localOff) !== 0x04034B50) throw new Error('ZIP 文件头损坏：' + name);
      var lNameLen = r16(a, localOff + 26), lExtraLen = r16(a, localOff + 28);
      var dataStart = localOff + 30 + lNameLen + lExtraLen;
      var data = a.slice(dataStart, dataStart + size);
      if (data.length !== size || crc32(data) !== crc) throw new Error('文件校验失败：' + name);
      out.push({ name: name, data: data });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  }

  M.zip = { encode: encode, decode: decode, crc32: crc32 };
})(window.MOTO);
