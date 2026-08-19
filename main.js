'use strict';

const { Plugin, Modal, Notice, PluginSettingTab, Setting, TFile } = require('obsidian');

/* ────────────────────────────── 定数 ────────────────────────────── */

const DEFAULT_SETTINGS = {
  charsPerMinute: 100,      // 何文字書いたら視聴1分になるか
  pasteThreshold: 25,       // 1イベントでこれ以上増えたらペースト扱い（無効）
  maxCharsPerMinute: 250,   // 1分あたりに稼げる文字数の上限（連打対策）
  dailyEarnCapSec: 7200,    // 1日に稼げる上限（秒）
  newNoteBonusSec: 120,     // 新規ノート作成ボーナス
  linkBonusSec: 30,         // [[リンク]] を1本張るごとのボーナス
  reviveBonusSec: 300,      // 放置ノート復活ボーナス
  reviveDays: 7,            // 何日放置されていたら「放置」とみなすか
  shortPackSec: 300,        // ショート1パックの長さ
  maxOverrunSec: 1800,      // 超過課金の上限（戻り忘れで破産しないように）
  passFileName: '視聴パス.md',
  // 支払い後に開く先。
  //   x-safari-https://m.youtube.com … Safariで開く（YouTubeアプリのオートメーションが再発火しない）
  //   youtube://                      … YouTubeアプリで開く（ショートカット側でパスを消す方式のとき）
  launchUrl: 'x-safari-https://m.youtube.com',
};

const KINDS = {
  short:    { label: 'ショート',         free: false },
  video:    { label: '動画',             free: false },
  practice: { label: '練習（バイエル）', free: true  },
};

/* ────────────────────────────── ユーティリティ ────────────────────────────── */

function todayKey() {
  const d = new Date(Date.now());
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function fmtDuration(sec) {
  const v = Math.max(0, Math.round(sec));
  const m = Math.floor(v / 60);
  const s = v % 60;
  if (m === 0) return s + '秒';
  if (s === 0) return m + '分';
  return m + '分' + s + '秒';
}

function countLinks(text) {
  const m = text.match(/\[\[[^\]\n]+\]\]/g);
  return m ? m.length : 0;
}

/* ────────────────────────────── 本体 ────────────────────────────── */

module.exports = class VaultPassPlugin extends Plugin {

  async onload() {
    await this.loadState();

    // 揮発状態（保存しない）
    this.lengths = new Map();      // path -> 直近の文字数
    this.linkCounts = new Map();   // path -> 直近のリンク数
    this.staleOnOpen = new Map();  // path -> 開いた時点で放置ノートだったか
    this.rate = { min: -1, used: 0 };
    this.saveTimer = null;

    this.ribbonEl = this.addRibbonIcon('ticket', 'Vault Pass', () => this.openGate());
    this.updateRibbon();

    this.addCommand({
      id: 'open-gate',
      name: '視聴ゲートを開く',
      callback: () => this.openGate(),
    });
    this.addCommand({
      id: 'show-balance',
      name: '残高を表示',
      callback: () => new Notice(this.balanceText()),
    });

    // obsidian://vault-pass で開けるようにする（iOSショートカット用）
    this.registerObsidianProtocolHandler('vault-pass', () => this.openGate());

    // ── 稼ぐ ──
    this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
      this.onEdit(editor, info);
    }));
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      this.onFileOpen(file);
    }));
    // 起動時の一斉 create を拾わないよう layout ready 後に登録する
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', (file) => this.onCreate(file)));
    });

    // ── 戻ってきたら精算 ──
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (!document.hidden) this.settle();
    });
    this.registerDomEvent(window, 'focus', () => this.settle());

    this.addSettingTab(new VaultPassSettingTab(this.app, this));

    // 起動時にも未精算のセッションを片付ける
    this.settle();
  }

  onunload() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }

  /* ── 状態の読み書き ── */

  s() { return this.data.settings; }

  async loadState() {
    const loaded = (await this.loadData()) || {};
    this.data = Object.assign({
      balanceSec: 0,
      debtSec: 0,
      session: null,
      day: todayKey(),
      earnedTodaySec: 0,
      spentTodaySec: 0,
      revivedToday: [],
      history: [],
    }, loaded);
    this.data.settings = Object.assign({}, DEFAULT_SETTINGS, loaded.settings || {});
  }

  async save() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    await this.saveData(this.data);
  }

  saveSoon() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveData(this.data);
    }, 3000);
  }

  rolloverDay() {
    const k = todayKey();
    if (this.data.day !== k) {
      this.data.day = k;
      this.data.earnedTodaySec = 0;
      this.data.spentTodaySec = 0;
      this.data.revivedToday = [];
    }
  }

  pushHistory(sign, sec, reason) {
    this.data.history.unshift({ t: Date.now(), sign: sign, sec: Math.round(sec), reason: reason });
    if (this.data.history.length > 40) this.data.history.length = 40;
  }

  balanceText() {
    let t = '残高 ' + fmtDuration(this.data.balanceSec);
    if (this.data.debtSec > 0) t += '（借金 ' + fmtDuration(this.data.debtSec) + '）';
    return t;
  }

  updateRibbon() {
    if (!this.ribbonEl) return;
    this.ribbonEl.setAttribute('aria-label', 'Vault Pass — ' + this.balanceText());
  }

  /* ── 稼ぐ ── */

  earn(sec, reason) {
    if (!(sec > 0)) return;
    this.rolloverDay();

    const room = Math.max(0, this.s().dailyEarnCapSec - this.data.earnedTodaySec);
    const granted = Math.min(sec, room);
    if (granted <= 0) return;

    this.data.earnedTodaySec += granted;

    // 借金があれば先に返済にまわす
    let rest = granted;
    if (this.data.debtSec > 0) {
      const pay = Math.min(this.data.debtSec, rest);
      this.data.debtSec -= pay;
      rest -= pay;
      if (this.data.debtSec === 0) new Notice('借金を完済しました');
    }
    this.data.balanceSec += rest;

    this.pushHistory('+', granted, reason);
    this.updateRibbon();
    this.saveSoon();
  }

  onEdit(editor, info) {
    const file = info && info.file;
    if (!file || !editor) return;

    const text = editor.getValue();
    const len = text.length;
    const links = countLinks(text);

    const prevLen = this.lengths.get(file.path);
    const prevLinks = this.linkCounts.get(file.path);
    this.lengths.set(file.path, len);
    this.linkCounts.set(file.path, links);

    if (prevLen === undefined) return; // 初回は基準を取るだけ

    // リンクボーナス
    if (prevLinks !== undefined && links > prevLinks) {
      this.earn(this.s().linkBonusSec * (links - prevLinks), 'リンクを張った');
    }

    const delta = len - prevLen;
    if (delta <= 0) return;                       // 削除ではマイナスにしない
    if (delta > this.s().pasteThreshold) return;  // ペーストは無効

    // 1分あたりの上限（連打・キーボードマッシュ対策）
    const nowMin = Math.floor(Date.now() / 60000);
    if (this.rate.min !== nowMin) this.rate = { min: nowMin, used: 0 };
    const allowed = Math.max(0, this.s().maxCharsPerMinute - this.rate.used);
    const counted = Math.min(delta, allowed);
    if (counted <= 0) return;
    this.rate.used += counted;

    this.earn(counted / this.s().charsPerMinute * 60, '執筆');

    // 放置ノート復活ボーナス（1ファイル1日1回まで）
    if (this.staleOnOpen.get(file.path) && this.data.revivedToday.indexOf(file.path) === -1) {
      this.data.revivedToday.push(file.path);
      this.staleOnOpen.set(file.path, false);
      this.earn(this.s().reviveBonusSec, '放置ノートを復活させた');
      new Notice('放置ノート復活ボーナス +' + fmtDuration(this.s().reviveBonusSec));
    }
  }

  onFileOpen(file) {
    if (!file || !file.stat) return;
    this.lengths.delete(file.path);
    this.linkCounts.delete(file.path);
    this.rolloverDay();
    const ageDays = (Date.now() - file.stat.mtime) / 86400000;
    this.staleOnOpen.set(file.path, ageDays >= this.s().reviveDays);
  }

  onCreate(file) {
    if (!(file instanceof TFile)) return;
    if (file.extension !== 'md') return;
    if (file.path === this.s().passFileName) return;
    this.earn(this.s().newNoteBonusSec, '新規ノート');
    new Notice('新規ノート +' + fmtDuration(this.s().newNoteBonusSec));
  }

  /* ── 使う ── */

  async openGate() {
    await this.settle();
    new GateModal(this.app, this).open();
  }

  async startSession(kind, grantedSec) {
    this.rolloverDay();
    const def = KINDS[kind];
    if (!def) return false;

    if (!def.free) {
      if (grantedSec <= 0) { new Notice('時間を指定してください'); return false; }
      if (this.data.balanceSec < grantedSec) { new Notice('残高が足りません'); return false; }
    }

    this.data.session = {
      kind: kind,
      free: def.free,
      startedAt: Date.now(),
      grantedSec: grantedSec,
    };
    await this.writePass(kind, grantedSec);
    await this.save();
    this.updateRibbon();
    return true;
  }

  /**
   * YouTubeから戻ってきた（＝Obsidianが前面に出た）ときの精算。
   * 残高計算は最初の await より手前で済ませてあるので、
   * 呼び出し側が await しなくても表示が古くなることはない。
   */
  async settle() {
    const s = this.data.session;
    if (!s) return;
    this.data.session = null;

    const elapsed = Math.max(0, (Date.now() - s.startedAt) / 1000);
    const cap = s.grantedSec + this.s().maxOverrunSec;
    const charged = s.free ? 0 : Math.min(elapsed, cap);
    const label = KINDS[s.kind] ? KINDS[s.kind].label : s.kind;

    if (charged > 0) {
      this.data.balanceSec -= charged;
      this.data.spentTodaySec += charged;
      if (this.data.balanceSec < 0) {
        this.data.debtSec += -this.data.balanceSec;
        this.data.balanceSec = 0;
      }
      this.pushHistory('-', charged, label);

      const over = elapsed - s.grantedSec;
      let msg = label + ' ' + fmtDuration(elapsed) + ' → ' + this.balanceText();
      if (over > 30) {
        msg += '\n' + fmtDuration(Math.min(over, this.s().maxOverrunSec)) + ' 超過しました';
      }
      new Notice(msg, 8000);
    } else if (s.free) {
      this.pushHistory('0', elapsed, label + '（無料）');
      new Notice(label + ' ' + fmtDuration(elapsed) + '（無料枠）');
    }

    this.updateRibbon();
    await this.removePass();
    await this.save();
  }

  /* ── 使い捨てパス（iOSショートカットが消費する） ── */

  async writePass(kind, sec) {
    const path = this.s().passFileName;
    const def = KINDS[kind] || { label: kind };
    const body = [
      '# 視聴パス',
      '',
      '- 種別: ' + def.label,
      '- 発行: ' + new Date().toLocaleString(),
      '- 目安: ' + fmtDuration(sec),
      '',
      'このファイルはショートカットが見つけて削除します。手で消さないでください。',
      '',
    ].join('\n');
    try {
      await this.app.vault.adapter.write(path, body);
    } catch (e) {
      console.error('[vault-pass] パスの書き込みに失敗', e);
    }
  }

  async removePass() {
    const path = this.s().passFileName;
    try {
      if (await this.app.vault.adapter.exists(path)) {
        await this.app.vault.adapter.remove(path);
      }
    } catch (e) {
      console.error('[vault-pass] パスの削除に失敗', e);
    }
  }
};

/* ────────────────────────────── ゲート画面 ────────────────────────────── */

class GateModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    const p = this.plugin;
    const el = this.contentEl;
    el.empty();
    el.addClass('vault-pass-modal');

    el.createEl('h2', { text: '視聴ゲート', cls: 'vp-title' });

    const bal = el.createDiv({ cls: 'vp-balance' });
    bal.createDiv({ cls: 'vp-num', text: fmtDuration(p.data.balanceSec) });
    bal.createDiv({ cls: 'vp-cap', text: '見られる残り時間' });

    if (p.data.debtSec > 0) {
      el.createDiv({
        cls: 'vp-debt',
        text: '借金 ' + fmtDuration(p.data.debtSec) + '　これから稼ぐ分は先に返済にまわります',
      });
    }

    el.createDiv({
      cls: 'vp-today',
      text: '今日：稼いだ ' + fmtDuration(p.data.earnedTodaySec) + ' ／ 使った ' + fmtDuration(p.data.spentTodaySec),
    });

    // ── 選択肢 ──
    const opts = el.createDiv({ cls: 'vp-options' });

    this.addOption(opts, 'short', p.s().shortPackSec, 'ショート',
      fmtDuration(p.s().shortPackSec) + 'パック・切れたら買い直し');

    [10, 20, 30].forEach((m) => {
      this.addOption(opts, 'video', m * 60, '動画 ' + m + '分', null);
    });

    if (p.data.balanceSec >= 60) {
      this.addOption(opts, 'video', Math.floor(p.data.balanceSec),
        '動画 ' + fmtDuration(p.data.balanceSec), '残高を全部使う');
    }

    this.addOption(opts, 'practice', 0, '練習（バイエル）', '無料。課金されません');

    // ── 稼ぎ方のヒント ──
    if (p.data.balanceSec < p.s().shortPackSec) {
      const need = (p.s().shortPackSec - p.data.balanceSec) / 60 * p.s().charsPerMinute;
      el.createDiv({
        cls: 'vp-hint',
        text: 'あと約 ' + Math.ceil(need) + ' 文字書けば、ショート1パック買えます。',
      });
    }

    // ── 履歴 ──
    if (p.data.history.length) {
      const h = el.createDiv({ cls: 'vp-history' });
      h.createDiv({ cls: 'vp-history-title', text: '直近の出入り' });
      p.data.history.slice(0, 6).forEach((r) => {
        const row = h.createDiv({ cls: 'vp-history-row' });
        const t = new Date(r.t);
        row.createSpan({
          cls: 'vp-h-time',
          text: t.getHours() + ':' + String(t.getMinutes()).padStart(2, '0'),
        });
        row.createSpan({ cls: 'vp-h-reason', text: r.reason });
        row.createSpan({
          cls: 'vp-h-amt vp-' + (r.sign === '+' ? 'plus' : r.sign === '-' ? 'minus' : 'zero'),
          text: (r.sign === '0' ? '' : r.sign) + fmtDuration(r.sec),
        });
      });
    }
  }

  addOption(parent, kind, sec, label, sub) {
    const p = this.plugin;
    const def = KINDS[kind];
    const affordable = def.free || p.data.balanceSec >= sec;

    const btn = parent.createEl('button', { cls: 'vp-option' + (affordable ? '' : ' vp-locked') });
    btn.createSpan({ cls: 'vp-option-label', text: label });
    if (sub) btn.createSpan({ cls: 'vp-option-sub', text: sub });
    if (!affordable) {
      const short = (sec - p.data.balanceSec) / 60 * p.s().charsPerMinute;
      btn.createSpan({ cls: 'vp-option-sub', text: 'あと ' + Math.ceil(short) + ' 文字' });
    }

    btn.addEventListener('click', async () => {
      if (!affordable) return;
      const ok = await p.startSession(kind, sec);
      if (!ok) return;
      this.showLaunch(label);
    });
  }

  showLaunch(label) {
    const el = this.contentEl;
    el.empty();
    el.createEl('h2', { text: label, cls: 'vp-title' });
    el.createDiv({
      cls: 'vp-launch-note',
      text: 'Obsidianに戻ってきた時点で、実際に見た時間が精算されます。',
    });

    const url = this.plugin.s().launchUrl || 'x-safari-https://m.youtube.com';
    const a = el.createEl('a', { cls: 'vp-launch', href: url, text: 'YouTubeを開く' });
    a.addEventListener('click', () => {
      window.setTimeout(() => this.close(), 300);
    });

    // ユーザー操作の直後なので、そのまま遷移できることが多い。
    // 失敗しても上のリンクを手でタップすればいい。
    window.setTimeout(() => {
      try { a.click(); } catch (e) { /* 手動タップにフォールバック */ }
    }, 60);
  }

  onClose() { this.contentEl.empty(); }
}

/* ────────────────────────────── 設定 ────────────────────────────── */

class VaultPassSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  num(name, desc, key, min, max) {
    new Setting(this.containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((t) => t
        .setValue(String(this.plugin.s()[key]))
        .onChange(async (v) => {
          const n = Number(v);
          if (!Number.isFinite(n) || n < min || n > max) return;
          this.plugin.s()[key] = n;
          await this.plugin.save();
        }));
  }

  display() {
    const el = this.containerEl;
    el.empty();

    el.createEl('h3', { text: 'レート' });
    this.num('1分ぶんの文字数', '何文字書いたら視聴1分になるか。厳しくしたいなら増やす。', 'charsPerMinute', 1, 100000);
    this.num('1日に稼げる上限（秒）', '書けば書くほど無限に見られる、を防ぐ。', 'dailyEarnCapSec', 0, 86400);
    this.num('超過課金の上限（秒）', 'Obsidianに戻り忘れたときに引かれる最大値。', 'maxOverrunSec', 0, 86400);

    el.createEl('h3', { text: 'ボーナス（秒）' });
    this.num('新規ノート', 'ノートを1枚作るごと。', 'newNoteBonusSec', 0, 86400);
    this.num('リンクを張る', '[[リンク]] を1本張るごと。', 'linkBonusSec', 0, 86400);
    this.num('放置ノート復活', '長く触っていないノートを編集したとき。', 'reviveBonusSec', 0, 86400);
    this.num('「放置」とみなす日数', '', 'reviveDays', 1, 3650);

    el.createEl('h3', { text: '不正対策' });
    this.num('ペースト判定のしきい値', '1回の編集でこれ以上増えたら無効にする文字数。', 'pasteThreshold', 1, 10000);
    this.num('1分あたりの上限文字数', '連打で稼げないようにする。', 'maxCharsPerMinute', 1, 100000);

    el.createEl('h3', { text: 'そのほか' });
    this.num('ショート1パックの秒数', '', 'shortPackSec', 30, 86400);

    new Setting(el)
      .setName('支払い後に開くURL')
      .setDesc(
        'x-safari-https://m.youtube.com … Safariで開く（YouTubeアプリのオートメーションが再発火しないので推奨）。' +
        ' https://m.youtube.com … アプリに飛ぶことがある。' +
        ' youtube:// … アプリで開く。'
      )
      .addText((t) => t
        .setValue(this.plugin.s().launchUrl)
        .onChange(async (v) => {
          if (!v.trim()) return;
          this.plugin.s().launchUrl = v.trim();
          await this.plugin.save();
        }));

    new Setting(el)
      .setName('パスのファイル名')
      .setDesc('iOSショートカットが探して削除するファイル。vault直下に作られます。')
      .addText((t) => t
        .setValue(this.plugin.s().passFileName)
        .onChange(async (v) => {
          if (!v.trim()) return;
          this.plugin.s().passFileName = v.trim();
          await this.plugin.save();
        }));

    el.createEl('h3', { text: '残高' });
    new Setting(el)
      .setName('借金を帳消しにする')
      .setDesc('レート調整をしくじったときの緊急脱出。')
      .addButton((b) => b.setButtonText('帳消し').onClick(async () => {
        this.plugin.data.debtSec = 0;
        await this.plugin.save();
        this.plugin.updateRibbon();
        new Notice('借金を帳消しにしました');
      }));

    new Setting(el)
      .setName('残高をゼロに戻す')
      .addButton((b) => b.setButtonText('リセット').setWarning().onClick(async () => {
        this.plugin.data.balanceSec = 0;
        await this.plugin.save();
        this.plugin.updateRibbon();
        new Notice('残高をリセットしました');
      }));
  }
}
