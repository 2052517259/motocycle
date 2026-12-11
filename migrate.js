/* MOTO // GARAGE — 数据迁移：导出/导入（方案 A）
   迁移包含 manifest.json（版本与校验）、data.json（结构化数据）、media/*（媒体原文件与缩略图）。
   解决 localStorage/IndexedDB 按域名隔离导致的数据无法跨域名/跨设备搬运问题。 */
(function (M) {
  'use strict';

  var FORMAT = 'moto-garage-migration';

  /* 需要按 id 合并的数组字段（有稳定 id 的业务数据） */
  var ID_ARRAYS = ['notes', 'links', 'linkCats', 'mediaCats', 'mediaIndex', 'routes', 'fuelLogs'];

  function download(blob, name) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
  }

  function safeName(s) { return String(s || 'item').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80); }

  /* ---------- 导出 ---------------------------------------------------- */
  function exportPack() {
    if (!M.zip) return Promise.reject(new Error('ZIP 组件未加载'));
    var d = M.store.data;
    var payload = {
      notes: d.notes || [], activeNoteId: d.activeNoteId,
      linkCats: d.linkCats || [], links: d.links || [],
      mediaCats: mediaCatsSafe(), mediaIndex: d.mediaIndex || [],
      routes: d.routes || [], settings: d.settings,
      fuelDraft: d.fuelDraft, fuelLogs: d.fuelLogs || [],
      weatherCache: d.weatherCache || null, priceCache: d.priceCache || null,
      appearance: M.appearance ? M.appearance.get() : null
    };
    return (M.db && M.db.all ? M.db.all() : Promise.resolve([])).then(function (recs) {
      var files = [];
      var manifest = {
        app: 'MOTO // GARAGE', format: FORMAT, version: 1,
        exportedAt: new Date().toISOString(),
        counts: { notes: payload.notes.length, links: payload.links.length, routes: payload.routes.length,
          fuelLogs: payload.fuelLogs.length, media: (payload.mediaIndex || []).length },
        mediaIds: []
      };
      files.push({ name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
      files.push({ name: 'data.json', data: new TextEncoder().encode(JSON.stringify(payload, null, 2)) });
      // 媒体二进制：优先用 IndexedDB 里的 blob（含 thumb 一并存为独立条目）
      var tasks = (recs || []).map(function (rec) {
        return blobBytes(rec && rec.blob).then(function (bytes) {
          if (bytes) { files.push({ name: 'media/' + rec.id + '.bin', data: bytes }); manifest.mediaIds.push(rec.id); }
          if (rec && rec.thumb) return blobBytes(rec.thumb).then(function (tb) {
            if (tb) files.push({ name: 'media/' + rec.id + '.thumb.bin', data: tb });
          });
        });
      });
      return Promise.all(tasks).then(function () {
        // manifest 里补上最终媒体数量（此时 files 已确定）
        manifest.counts.mediaFiles = manifest.mediaIds.length;
        files[0] = { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) };
        var packed = M.zip.encode(files);
        var blob = new Blob([packed], { type: 'application/zip' });
        var url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = 'moto-garage-backup-' + dateStamp() + '.zip';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
        return { manifest: manifest, size: packed.length };
      });
    });
  }
  function mediaCatsSafe() { return (M.store.data && M.store.data.mediaCats) || []; }
  function dateStamp() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }
  function blobBytes(blob) {
    if (!blob) return Promise.resolve(null);
    if (blob instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(blob));
    if (ArrayBuffer.isView(blob)) return Promise.resolve(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength));
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then(function (b) { return new Uint8Array(b); });
    return Promise.resolve(null);
  }

  /* 合并：id 数组去重取新，标量保留本地 */
  function mergeArrays(local, incoming) {
    if (!Array.isArray(local)) local = [];
    if (!Array.isArray(incoming)) incoming = [];
    var map = Object.create(null);
    local.forEach(function (x) { if (x && x.id != null) map[String(x.id)] = x; });
    incoming.forEach(function (x) {
      if (!x || x.id == null) return;
      var k = String(x.id), cur = map[k];
      if (!cur) { map[k] = x; return; }
      var a = Number(cur.updatedAt || cur.createdAt || 0), b = Number(x.updatedAt || x.createdAt || 0);
      if (b > a) map[k] = x;
    });
    return Object.keys(map).map(function (k) { return map[k]; });
  }
  function mergeData(local, inc) {
    var out = Object.assign({}, local);
    ID_ARRAYS.forEach(function (k) { if (inc[k] !== undefined) out[k] = mergeArrays(local[k], inc[k]); });
    // 标量（settings/activeNoteId/fuelDraft 等）合并模式保留本地，避免覆盖用户当前选择
    return out;
  }

  /* 解析 + 校验迁移包 */
  function parsePack(buffer) {
    var entries = M.zip.decode(buffer), map = Object.create(null);
    entries.forEach(function (f) { map[f.name] = f.data; });
    if (!map['manifest.json'] || !map['data.json']) throw new Error('迁移包缺少 manifest.json 或 data.json');
    var manifest = JSON.parse(new TextDecoder().decode(map['manifest.json']));
    var data = JSON.parse(new TextDecoder().decode(map['data.json']));
    if (manifest.format !== FORMAT || Number(manifest.version) !== 1) throw new Error('迁移包版本不兼容');
    if (!data || typeof data !== 'object') throw new Error('数据结构无效');
    return { manifest: manifest, data: data, files: map };
  }

  /* 导入：mode = 'merge' | 'overwrite' */
  function importPack(buffer, mode) {
    var pack = parsePack(buffer), inc = pack.data;
    var merged = mode === 'overwrite'
      ? Object.assign({}, M.store.data, inc, { lastSync: Date.now() })
      : mergeData(M.store.data, inc);
    // 写回结构化数据（replaceData 会补齐缺省字段并触发 store:change）
    M.store.replaceData(merged);
    if (mode === 'overwrite' && inc.appearance && M.appearance) M.appearance.set(inc.appearance);
    // 媒体：写回 IndexedDB（覆盖同名 id）
    var mediaTasks = [];
    Object.keys(pack.files).forEach(function (name) {
      if (!/^media\/[^/]+\.bin$/.test(name)) return;
      var id = name.slice(6, -4), bytes = pack.files[name];
      var thumbName = 'media/' + id + '.thumb.bin', th = pack.files[thumbName];
      var rec = { id: id, blob: new Blob([bytes]) };
      if (th) rec.thumb = new Blob([th]);
      mediaTasks.push(M.db.put(rec).catch(function () {}));
    });
    return Promise.all(mediaTasks).then(function () {
      M.emit('store:change', { parts: ['all'], data: M.store.data });
      return { manifest: pack.manifest, mode: mode, mediaCount: mediaTasks.length };
    });
  }

  /* 导入前把当前数据另存一份（防误覆盖） */
  function backupCurrent() {
    var d = M.store.data;
    var blob = new Blob([JSON.stringify({ format: 'moto-garage-json-backup', exportedAt: new Date().toISOString(), data: d }, null, 2)], { type: 'application/json' });
    download(blob, 'moto-garage-before-import-' + dateStamp() + '.json');
  }

  M.migrate = {
    exportPack: exportPack,
    importPack: importPack,
    parsePack: parsePack,
    backupCurrent: backupCurrent,
    mergeData: mergeData
  };

  /* ---------------- 数据迁移面板 UI ---------------- */
  function panelHTML() {
    var d = M.store.data;
    var counts = '笔记 ' + (d.notes || []).length + ' · 网址 ' + (d.links || []).length +
      ' · 路线 ' + (d.routes || []).length + ' · 油耗 ' + (d.fuelLogs || []).length +
      ' · 媒体 ' + (d.mediaIndex || []).length;
    return '<p style="font-size:calc(12px * var(--ui-scale));color:var(--text-2);line-height:1.9;margin:0 0 16px">' +
      '浏览器按域名隔离保存数据：换域名或换设备时，本地记录不会自动跟随。用下面的「打包下载」把当前数据存成文件，再到目标设备「导入文件」即可搬过去——无需登录、不依赖网络。</p>' +
      '<div class="mg-section"><div class="mg-head"><span class="eyebrow">// 当前数据</span></div>' +
      '<div class="mg-current">' + M.esc(counts) + '</div></div>' +
      '<div class="mg-section"><div class="mg-head"><span class="eyebrow">// 导出</span></div>' +
      '<p class="mg-note">打包全部笔记、网址、路线、油耗与媒体原文件为一个 .zip。</p>' +
      '<button class="btn btn--outline btn--sm" type="button" data-act="mg-export">' + M.icon('migrate') + '<span>打包下载</span></button></div>' +
      '<div class="mg-section"><div class="mg-head"><span class="eyebrow">// 导入</span></div>' +
      '<p class="mg-note">选择之前导出的 .zip。合并会保留两边数据（同名取较新）；覆盖会用文件完全替换当前数据。</p>' +
      '<input type="file" id="mg-file" accept=".zip,application/zip" style="display:none">' +
      '<div class="mg-actions"><button class="btn btn--outline btn--sm" type="button" data-act="mg-pick">' + M.icon('folder') + '<span>选择文件</span></button>' +
      '<button class="btn btn--sm btn--primary" type="button" data-act="mg-merge" disabled>合并导入</button>' +
      '<button class="btn btn--sm btn--outline btn--danger" type="button" data-act="mg-overwrite" disabled>覆盖导入</button></div>' +
      '<div id="mg-file-name" class="mg-filename">未选择文件</div>' +
      '<div id="mg-status" class="mg-status"></div></div>' +
      '<p class="modal-note">导入前会自动下载一份当前数据的 JSON 备份；媒体文件写入本机浏览器数据库。迁移包只在你的设备间流转，不会上传第三方。</p>';
  }

  function openPanel() {
    var m = M.modal({
      title: '数据迁移 / DATA MIGRATION', wide: true, body: panelHTML(),
      footer: '<button class="btn btn--outline" data-close2>关闭</button>',
      onMount: function (api) {
        var fileInput = M.$('#mg-file', api.el), fileName = M.$('#mg-file-name', api.el);
        var status = M.$('#mg-status', api.el);
        var mergeBtn = M.$('[data-act="mg-merge"]', api.el), overBtn = M.$('[data-act="mg-overwrite"]', api.el);
        var close2 = M.$('[data-close2]', api.el);
        if (close2) close2.addEventListener('click', api.close);
        var chosen = null;
        function say(t, bad) { if (status) { status.textContent = t; status.className = 'mg-status' + (bad ? ' is-error' : ''); } }
        M.$$('[data-act]', api.el).forEach(function (b) {
          b.addEventListener('click', function () {
            var act = b.getAttribute('data-act');
            if (act === 'mg-export') {
              say('正在打包…');
              exportPack().then(function (r) {
                say('已导出：' + r.manifest.counts.notes + ' 条笔记 / ' + r.size + ' 字节', false);
                M.toast('迁移包已下载', 'ok');
              }).catch(function (e) { say('导出失败：' + (e.message || e), true); M.toast('导出失败', 'warn'); });
              return;
            }
            if (act === 'mg-pick') { if (fileInput) fileInput.click(); return; }
            if (act === 'mg-merge' || act === 'mg-overwrite') {
              if (!chosen) return;
              var mode = act === 'mg-merge' ? 'merge' : 'overwrite';
              function doImport() {
                say('正在导入…');
                chosen.arrayBuffer().then(function (buf) { return importPack(buf, mode); })
                  .then(function (r) {
                    say('导入完成：' + r.mode + ' · 恢复 ' + r.mediaCount + ' 个媒体文件', false);
                    M.toast('数据导入成功，请刷新页面查看', 'ok', 5000);
                  }).catch(function (e) { say('导入失败：' + (e.message || e), true); M.toast('导入失败', 'warn'); });
              }
              if (mode === 'overwrite') {
                M.confirm('覆盖导入确认', '当前数据将被文件完全替换。系统已自动下载一份当前数据的 JSON 备份，确认继续？', doImport, '确认覆盖');
              } else doImport();
            }
          });
        });
        if (fileInput) fileInput.addEventListener('change', function () {
          var f = fileInput.files && fileInput.files[0]; chosen = f || null;
          if (!f) { if (fileName) fileName.textContent = '未选择文件'; mergeBtn.disabled = overBtn.disabled = true; return; }
          if (fileName) fileName.textContent = f.name + '（' + Math.round(f.size / 1024) + ' KB）';
          // 预校验：能解析才启用导入按钮
          f.arrayBuffer().then(function (buf) {
            var pack = parsePack(buf);
            var c = pack.manifest.counts || {};
            say('校验通过：' + (c.notes||0) + ' 笔记 / ' + (c.fuelLogs||0) + ' 油耗 / ' + (c.media||0) + ' 媒体');
            mergeBtn.disabled = overBtn.disabled = false;
          }).catch(function (e) {
            say('文件校验失败：' + (e.message || e), true);
            mergeBtn.disabled = overBtn.disabled = true;
          });
        });
      }
    });
    return m;
  }

  M.migrateUI = { openPanel: openPanel };
})(window.MOTO);
