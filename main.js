const { Plugin, ItemView, PluginSettingTab, Setting, setIcon, requestUrl, loadMathJax, renderMath, finishRenderMath, normalizePath } = require("obsidian");

const VIEW = "anki-study-review";
const RATINGS = ["Снова", "Трудно", "Хорошо", "Легко"];
const TOKEN_KEY = "anki-study-local-token";
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const PREFETCH = 10;
const DEFAULT_FOLDER = "Anki Study";
const TAGS = new Set("a abbr b bdi bdo blockquote br caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li main article section header footer aside mark ol p pre q rp rt ruby s samp small span strike strong sub summary sup table tbody td tfoot th thead tr u ul var wbr".split(" "));
const ATTRIBUTES = new Set("alt align bgcolor border cellpadding cellspacing class color colspan dir face height id lang rowspan size start style title type valign width".split(" "));

class BridgeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function withTimeout(promise, ms) {
  if (!ms) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Сервер не отвечает. Проверьте подключение.")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// Keeps the fetched queue on disk so a phone without connection can keep
// reviewing the cards it already downloaded. Cards live in readable Markdown
// files; ratings are queued in a sidecar file and sent when the bridge is
// reachable again.
class OfflineStore {
  constructor(plugin) {
    this.plugin = plugin;
    this.state = { decks: {}, answers: [] };
  }

  get adapter() { return this.plugin.app.vault.adapter; }

  folder() {
    const value = (this.plugin.folder || "").trim().replace(/^\/+|\/+$/g, "");
    return normalizePath(value || DEFAULT_FOLDER);
  }

  stateFile() { return normalizePath(this.folder() + "/.anki-study/answers.json"); }

  safeName(name) {
    return name.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "deck";
  }

  deckFile(id) {
    const meta = this.state.decks[id];
    return normalizePath(this.folder() + "/" + (meta?.file || this.safeName(id) + " (" + id + ").md"));
  }

  async ensureFolder(path) {
    const parts = normalizePath(path).split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? current + "/" + part : part;
      if (!(await this.adapter.exists(current))) await this.adapter.mkdir(current);
    }
  }

  async load() {
    try {
      const raw = await this.adapter.read(this.stateFile());
      const parsed = JSON.parse(raw);
      this.state = {
        decks: parsed && typeof parsed.decks === "object" && parsed.decks ? parsed.decks : {},
        answers: Array.isArray(parsed?.answers) ? parsed.answers : [],
      };
    } catch {
      this.state = { decks: {}, answers: [] };
    }
    return this.state;
  }

  async save() {
    try {
      await this.ensureFolder(this.stateFile());
      await this.adapter.write(this.stateFile(), JSON.stringify(this.state, null, 2));
    } catch (error) {
      console.error("Anki Study: cannot save offline queue", error);
    }
  }

  deckList() {
    return Object.entries(this.state.decks).map(([id, meta]) => ({
      id, name: meta.name, new: meta.new ?? 0, learn: meta.learn ?? 0,
      review: meta.review ?? 0, cached: meta.cached ?? 0, offline: true,
    }));
  }

  answered(deckId) {
    return new Set(this.state.answers.filter((entry) => entry.deck === deckId).map((entry) => entry.ticket));
  }

  async recordAnswer(deckId, ticket, rating, elapsed) {
    this.state.answers = this.state.answers.filter((entry) => entry.ticket !== ticket);
    this.state.answers.push({ deck: deckId, ticket, rating, elapsed, at: Date.now() });
    await this.save();
  }

  async clearAnswer(ticket) {
    this.state.answers = this.state.answers.filter((entry) => entry.ticket !== ticket);
    await this.save();
  }

  async writeDeck(deck, cards, answered) {
    const file = normalizePath(this.folder() + "/" + this.safeName(deck.name) + " (" + deck.id + ").md");
    const meta = this.state.decks[deck.id] || {};
    const keep = cards.filter((card) => !answered?.has(card.ticket));
    const lines = [
      "---",
      "anki-deck: " + JSON.stringify(deck.id),
      "anki-name: " + JSON.stringify(deck.name),
      "anki-updated: " + new Date().toISOString(),
      "---",
      "",
      "# " + deck.name,
      "",
      "Офлайн-копия очереди Anki Study. Оценки сохраняются отдельно в `.anki-study/answers.json`.",
      "",
    ];
    for (const card of keep) {
      lines.push("<!-- anki:card " + JSON.stringify({
        ticket: card.ticket, intervals: card.intervals || [],
        frontAudio: card.frontAudio || [], backAudio: card.backAudio || [],
      }) + " -->");
      lines.push('<div class="anki-study-front">');
      lines.push(card.front.replace(/-->/g, "--&gt;"));
      lines.push("</div>");
      lines.push("<!-- anki:back -->");
      lines.push('<div class="anki-study-back">');
      lines.push(card.back.replace(/-->/g, "--&gt;"));
      lines.push("</div>");
      lines.push("<!-- /anki:card -->");
      lines.push("");
    }
    try {
      await this.ensureFolder(file);
      await this.adapter.write(file, lines.join("\n"));
    } catch (error) {
      console.error("Anki Study: cannot write offline deck", error);
    }
    this.state.decks[deck.id] = {
      name: deck.name, file: file.slice(this.folder().length + 1),
      updated: Date.now(), cached: keep.length,
      new: deck.new ?? meta.new ?? 0, learn: deck.learn ?? meta.learn ?? 0,
      review: deck.review ?? meta.review ?? 0,
    };
    await this.save();
  }

  mediaPath(name) {
    return normalizePath(this.folder() + "/.anki-study/media/" + this.safeName(name));
  }

  async saveMedia(name, buffer) {
    try {
      await this.ensureFolder(this.mediaPath(name));
      await this.adapter.writeBinary(this.mediaPath(name), buffer);
    } catch (error) {
      console.error("Anki Study: cannot cache media", error);
    }
  }

  async readMedia(name) {
    try {
      return await this.adapter.readBinary(this.mediaPath(name));
    } catch {
      return null;
    }
  }

  async cards(deckId) {
    let raw;
    try {
      raw = await this.adapter.read(this.deckFile(deckId));
    } catch {
      return [];
    }
    const answered = this.answered(deckId);
    const cards = [];
    const pattern = /<!-- anki:card (\{[^\n]*\}) -->\n<div class="anki-study-front">\n([^]*?)\n<\/div>\n<!-- anki:back -->\n<div class="anki-study-back">\n([^]*?)\n<\/div>\n<!-- \/anki:card -->/g;
    for (const match of raw.matchAll(pattern)) {
      let meta;
      try { meta = JSON.parse(match[1]); } catch { continue; }
      if (!meta?.ticket || answered.has(meta.ticket)) continue;
      cards.push({
        ticket: meta.ticket, front: match[2], back: match[3],
        intervals: meta.intervals || [], frontAudio: meta.frontAudio || [],
        backAudio: meta.backAudio || [],
      });
    }
    return cards;
  }
}

class AnkiStudy extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.address = typeof saved?.address === "string" ? saved.address : "";
    this.folder = typeof saved?.folder === "string" ? saved.folder : DEFAULT_FOLDER;
    const local = this.app.loadLocalStorage(TOKEN_KEY);
    this.rememberToken = local?.address === this.address && typeof local?.token === "string";
    this.token = this.rememberToken ? local.token : "";
    this.registerView(VIEW, (leaf) => new StudyView(leaf, this));
    this.addRibbonIcon("layers", "Anki Study", () => void this.open());
    this.addCommand({ id: "open-review", name: "Открыть тренировку", callback: () => void this.open() });
    this.addSettingTab(new Settings(this.app, this));
  }

  async open() {
    const leaf = this.app.workspace.getLeavesOfType(VIEW)[0] || this.app.workspace.getLeaf("tab");
    if (leaf.getViewState().type !== VIEW) await leaf.setViewState({ type: VIEW, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  storeToken() {
    const record = this.rememberToken && TOKEN.test(this.token)
      ? { address: this.address, token: this.token } : null;
    this.app.saveLocalStorage(TOKEN_KEY, record);
  }

  base() {
    let url;
    try {
      url = new URL(this.address.trim());
    } catch {
      throw new Error("Укажите HTTPS-адрес моста в настройках Anki Study.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("Нужен HTTPS-адрес без логина, пароля и параметров.");
    }
    return url.href.replace(/\/+$/, "");
  }

  async request(path, data, binary = false, timeout = 15000) {
    const address = this.base();
    if (!TOKEN.test(this.token)) throw new Error("Введите токен моста в настройках Anki Study.");
    const response = await withTimeout(requestUrl({
      url: address + "/v1/" + path,
      method: data === undefined ? "GET" : "POST",
      body: data === undefined ? undefined : JSON.stringify(data),
      contentType: data === undefined ? undefined : "application/json",
      headers: { Authorization: "Bearer " + this.token },
      throw: false,
    }), timeout);
    if (response.status < 200 || response.status >= 300) {
      let error;
      try { error = response.json; } catch { /* Proxy error pages can be HTML. */ }
      throw new BridgeError(error?.error || "Ошибка сервиса (" + response.status + ").", error?.code);
    }
    return binary ? response : response.json;
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW);
  }
}

class Settings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("Адрес моста")
      .setDesc("HTTPS-адрес сервиса, включая путь /obs при его использовании.")
      .addText((input) => input.setPlaceholder("https://anki.gelsemium.xyz/obs")
        .setValue(this.plugin.address).onChange(async (value) => {
          if (this.plugin.address !== value) this.plugin.token = "";
          this.plugin.address = value;
          this.plugin.storeToken();
          await this.plugin.saveData({ address: value, folder: this.plugin.folder });
        }));
    new Setting(this.containerEl)
      .setName("Папка офлайн-карточек")
      .setDesc("В этой папке хранилища сохраняются карточки и оценки для тренировки без интернета.")
      .addText((input) => input.setPlaceholder(DEFAULT_FOLDER)
        .setValue(this.plugin.folder).onChange(async (value) => {
          this.plugin.folder = value.trim() || DEFAULT_FOLDER;
          await this.plugin.saveData({ address: this.plugin.address, folder: this.plugin.folder });
        }));
    new Setting(this.containerEl)
      .setName("Токен моста")
      .setDesc("Используйте BRIDGE_TOKEN из настроек сервиса.")
      .addText((input) => {
        input.inputEl.type = "password";
        input.inputEl.autocomplete = "off";
        input.setValue(this.plugin.token).onChange((value) => {
          this.plugin.token = value.trim();
          this.plugin.storeToken();
        });
      });
    new Setting(this.containerEl)
      .setName("Запомнить токен на этом устройстве")
      .setDesc("Токен хранится локально в Obsidian и не попадает в файлы хранилища.")
      .addToggle((toggle) => toggle.setValue(this.plugin.rememberToken).onChange((value) => {
        this.plugin.rememberToken = value;
        this.plugin.storeToken();
      }));
  }
}

class StudyView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.active = false;
    this.busy = false;
    this.deck = null;
    this.decks = [];
    this.card = null;
    this.revealed = false;
    this.status = null;
    this.message = "";
    this.submitted = null;
    this.notice = "";
    this.releaseCard = () => {};
    this.statusTimer = null;
    this.online = true;
    this.queue = [];
    this.flushPromise = null;
    this.offline = new OfflineStore(plugin);
  }

  getViewType() { return VIEW; }
  getDisplayText() { return "Anki Study"; }
  getIcon() { return "layers"; }

  async onOpen() {
    this.active = true;
    this.contentEl.addClass("anki-study");
    await this.offline.load();
    this.render();
    this.statusTimer = setInterval(() => void this.updateStatus(), 30000);
    if (this.plugin.token) await this.refresh(true);
    else this.loadOfflineDecks();
  }

  async onClose() {
    this.active = false;
    clearInterval(this.statusTimer);
    this.releaseCard();
  }

  statusText() {
    if (!this.online) return "Офлайн · " + (this.offline.state.answers.length
      ? `${this.offline.state.answers.length} оценок ждут отправки` : "сохранённые карточки");
    if (this.status?.sync === "conflict") return "Сервер Anki требует разрешить конфликт.";
    if (this.status?.sync === "failed") return "Последняя синхронизация с сервером Anki не удалась.";
    if (this.status?.dirty && this.status.initialized) return "Есть изменения для отправки на сервер Anki.";
    if (!this.status?.lastSync) return "";
    const time = new Date(this.status.lastSync * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return "Синхронизация Anki · " + time;
  }

  loadOfflineDecks() {
    this.online = false;
    this.decks = this.offline.deckList();
  }

  // Sends ratings that were collected without connection. Tickets are kept on
  // the bridge, so answers made offline are accepted later even after a restart.
  flushOffline() {
    if (this.flushPromise) return this.flushPromise;
    if (!this.offline.state.answers.length || !this.plugin.token || this.status?.sync === "conflict") {
      return Promise.resolve();
    }
    this.flushPromise = this.sendOffline().finally(() => { this.flushPromise = null; });
    return this.flushPromise;
  }

  async sendOffline() {
    let sent = 0;
    let skipped = 0;
    let failed = 0;
    // Answering a card that is not at the head of the Anki queue returns
    // stale_card. Keep retrying the pending ratings instead of dropping them:
    // each pass either applies the head of the offline queue or explains why
    // the rated card is out of reach.
    const progress = new Map();
    for (let pass = 0; pass < 4; pass += 1) {
      const answers = [...this.offline.state.answers];
      if (!answers.length) break;
      let moved = false;
      for (const entry of answers) {
        try {
          this.status = await this.plugin.request("answer", {
            ticket: entry.ticket, rating: entry.rating, elapsed: entry.elapsed,
          });
          await this.offline.clearAnswer(entry.ticket);
          sent += 1;
          moved = true;
        } catch (error) {
          if (error.code === "stale_card") {
            const last = progress.get(entry.ticket);
            if (last !== undefined && last === answers.length) {
              // The queue is not moving any more; the card is gone.
              await this.offline.clearAnswer(entry.ticket);
              skipped += 1;
            } else {
              progress.set(entry.ticket, answers.length);
            }
            continue;
          }
          failed += 1;
          if (error.code === "full_sync" || error.code === "initial_sync") {
            this.reportOffline(sent, skipped, failed);
            return;
          }
        }
      }
      if (!moved) break;
    }
    // Accepted ratings are only stored on the bridge here. Push them to the
    // Anki sync server right away so the next fetch does not hand them out again.
    if (sent) {
      try { this.status = await this.plugin.request("sync", {}, false, 90000); } catch { /* Retry later. */ }
    }
    this.reportOffline(sent, skipped, failed);
  }

  reportOffline(sent, skipped, failed) {
    if (sent) this.notice = `Отправлено оценок из офлайна: ${sent}.`;
    if (skipped) this.notice = `Оценок не удалось применить (карточки покажутся снова): ${skipped}.`;
    if (failed) this.notice = "Часть офлайн-оценок не удалось отправить. Повторите синхронизацию.";
  }

  async updateStatus() {
    if (!this.active || this.busy || !this.plugin.token) return;
    try {
      const status = await this.plugin.request("status");
      if (!this.active || this.busy) return;
      const changed = status.conflict?.ticket !== this.status?.conflict?.ticket;
      const wasOffline = !this.online;
      this.status = status;
      this.online = true;
      if (changed) { this.render(); return; }
      // Connection is back: push ratings collected while offline right away.
      if (wasOffline && this.offline.state.answers.length) {
        void this.flushOffline().then(() => { if (this.active) this.render(); });
        return;
      }
      if (this.syncLabel) this.syncLabel.textContent = this.statusText();
    } catch { /* Leave the last successful status visible. */ }
  }

  async operation(work) {
    if (this.busy) return;
    this.busy = true;
    this.message = "";
    this.notice = "";
    this.render();
    try {
      await work();
    } catch (error) {
      this.message = error instanceof Error ? error.message : "Не удалось связаться с мостом.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  setDecks(result) {
    this.decks = result.decks;
    this.status = result.status;
  }

  async refresh(sync) {
    return this.operation(async () => {
      if (sync) {
        // Probe with a short request first: without network a long sync
        // attempt would keep the phone on "Загрузка…" instead of using the
        // saved cards.
        let failure = null;
        try {
          this.status = await this.plugin.request("status");
        } catch (error) {
          failure = error;
        }
        if (failure) {
          this.online = false;
          this.card = null;
          this.deck = null;
          this.queue = [];
          this.loadOfflineDecks();
          if (this.decks.length) {
            this.message = "Нет связи с мостом. Показаны сохранённые карточки.";
            return;
          }
          throw failure;
        }
        this.online = true;
        try {
          this.status = await this.plugin.request("sync", {}, false, 90000);
        } catch (error) {
          // The bridge answered, so only the Anki sync step failed. Re-read the
          // status to pick up conflict details.
          this.notice = error.message;
          this.status = await this.plugin.request("status").catch(() => this.status);
        }
        await this.flushOffline();
      }
      let result;
      try {
        result = await this.plugin.request("decks");
      } catch (error) {
        // A full-sync conflict has its own screen; do not hide it behind
        // the offline fallback.
        if (this.status?.sync === "conflict") throw error;
        this.online = false;
        this.card = null;
        this.queue = [];
        this.loadOfflineDecks();
        if (this.deck && !this.decks.some((deck) => deck.id === this.deck.id)) this.deck = null;
        if (!this.decks.length) throw error;
        this.message = "Нет связи с мостом. Показаны сохранённые карточки.";
        if (this.deck) await this.loadCard();
        return;
      }
      this.online = true;
      this.setDecks(result);
      if (this.deck && !this.decks.some((deck) => deck.id === this.deck.id)) this.deck = null;
      if (this.deck) await this.loadCard();
      else await this.refreshSavedDecks();
    });
  }

  async refreshSavedDecks() {
    for (const deck of this.decks) {
      if (!this.offline.state.decks[deck.id]) continue;
      const cards = await this.offline.cards(deck.id);
      await this.offline.writeDeck(deck, cards, this.offline.answered(deck.id));
    }
  }

  showConflict(root) {
    const conflict = this.status.conflict;
    if (!conflict) {
      root.createEl("p", { text: "Обновите контейнер моста в Portainer из ветки main и снова нажмите «Синхронизировать»." });
      return;
    }
    const panel = root.createDiv({ cls: "anki-study-surface" });
    panel.createEl("h3", { text: "Какую коллекцию сохранить?" });
    panel.createEl("p", { text: `На мосту карточек: ${conflict.cards}. Перед заменой мост сохранит резервную копию своей коллекции.` });
    if (!conflict.directions.length) {
      panel.createEl("p", {text: "Мост пуст. Сначала синхронизируйте актуальную коллекцию с сервера или с Mac."});
      return;
    }
    const selected = this.choice?.ticket === conflict.ticket && this.choice.direction;
    if (!selected) {
      for (const direction of conflict.directions) {
        this.button(panel, direction === "download" ? "Взять коллекцию с сервера Anki" : "Взять коллекцию моста", () => {
          this.choice = { ticket: conflict.ticket, direction };
          this.render();
        });
      }
      return;
    }
    panel.createEl("p", { text: selected === "download"
      ? "Коллекция сервера заменит копию на мосту. Неотправленные повторы останутся в резервной копии."
      : "Коллекция моста заменит коллекцию сервера Anki. Изменения, которые есть только на сервере, будут потеряны." });
    this.button(panel, "Назад", () => { this.choice = null; this.render(); });
    this.button(panel, selected === "download" ? "Заменить копию на мосту" : "Заменить коллекцию сервера", () => this.operation(async () => {
      const choice = this.choice;
      this.choice = null;
      try {
        this.status = await this.plugin.request("resolve", choice);
      } catch (error) {
        this.status = await this.plugin.request("status").catch(() => this.status);
        throw error;
      }
      this.card = null;
      this.deck = null;
      this.queue = [];
      this.online = true;
      this.setDecks(await this.plugin.request("decks"));
    }), true);
  }

  async loadCard() {
    this.card = null;
    this.revealed = false;
    this.submitted = null;
    if (!this.online) {
      const cached = await this.offline.cards(this.deck.id);
      this.queue = cached;
      this.card = cached[0] || null;
      this.cardShownAt = Date.now();
      if (!this.card) this.message = "Офлайн-очередь этой колоды пуста. Подключитесь к сети и нажмите «Синхронизировать».";
      return;
    }
    this.message = "";
    try {
      const result = await this.plugin.request("next?deck=" + encodeURIComponent(this.deck.id) + "&count=" + PREFETCH);
      this.queue = result.cards || [];
    } catch (error) {
      this.online = false;
      const cached = await this.offline.cards(this.deck.id);
      this.queue = cached;
      this.card = cached[0] || null;
      this.cardShownAt = Date.now();
      this.message = cached.length
        ? "Нет связи с мостом. Показываю сохранённые карточки."
        : error.message;
      return;
    }
    this.card = this.queue[0] || null;
    this.cardShownAt = Date.now();
    if (!this.card) {
      this.message = "На данный момент в этой колоде больше нет карточек к повторению.";
      return;
    }
    await this.offline.writeDeck(this.deck, this.queue, this.offline.answered(this.deck.id));
  }

  review(deck) {
    return this.operation(async () => {
      this.deck = deck;
      this.queue = [];
      await this.loadCard();
    });
  }

  async answer(rating) {
    const card = this.card;
    const elapsed = Math.max(0, Date.now() - (this.cardShownAt || Date.now()));
    this.submitted = rating;
    if (!this.online) {
      await this.offline.recordAnswer(this.deck.id, card.ticket, rating, elapsed);
      await this.offline.writeDeck(this.deck, this.queue, this.offline.answered(this.deck.id));
      this.queue = this.queue.filter((entry) => entry.ticket !== card.ticket);
      this.card = this.queue[0] || null;
      this.cardShownAt = Date.now();
      this.revealed = false;
      this.submitted = null;
      if (!this.card) this.message = "Офлайн-карточки этой колоды закончились.";
      this.render();
      return;
    }
    return this.operation(async () => {
      try {
        this.status = await this.plugin.request("answer", { ticket: card.ticket, rating, elapsed });
      } catch (error) {
        if (error.code !== "stale_card") throw error;
        // Do not fall back to loadCard(): it would fetch the very same card
        // again and the view would spin on it forever.
        this.card = null;
        this.queue = [];
        this.message = "Карточка устарела. Нажмите «Проверить очередь», чтобы получить свежую.";
        return;
      }
      const next = this.queue.find((entry) => entry.ticket !== card.ticket);
      this.card = null;
      this.revealed = false;
      this.submitted = null;
      if (next) {
        this.queue = this.queue.filter((entry) => entry.ticket !== card.ticket);
        this.card = this.queue[0];
        this.cardShownAt = Date.now();
        await this.offline.writeDeck(this.deck, this.queue, this.offline.answered(this.deck.id));
        return;
      }
      await this.loadCard();
    });
  }

  back() {
    return this.operation(async () => {
      this.deck = null;
      this.card = null;
      this.queue = [];
      if (!this.online) { this.loadOfflineDecks(); return; }
      try {
        this.setDecks(await this.plugin.request("decks"));
      } catch {
        this.loadOfflineDecks();
      }
    });
  }

  render() {
    if (!this.active) return;
    this.releaseCard();
    this.releaseCard = () => {};
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: "anki-study-page" });
    const toolbar = root.createDiv({ cls: "anki-study-toolbar" });
    if (this.deck) {
      const back = this.button(toolbar, "Колоды", () => this.back());
      const arrow = back.createSpan();
      setIcon(arrow, "chevron-left");
      back.prepend(arrow);
    }
    const tools = toolbar.createDiv({ cls: "anki-study-tools" });
    this.syncLabel = tools.createSpan({ cls: "anki-study-meta", text: this.statusText() });
    const sync = this.button(tools, "", () => this.refresh(true));
    sync.setAttribute("aria-label", "Синхронизировать");
    sync.title = "Синхронизировать";
    setIcon(sync, "refresh-cw");
    if (!this.deck) {
      const refresh = this.button(tools, "", () => this.refresh(false));
      refresh.setAttribute("aria-label", "Обновить список колод");
      refresh.title = "Обновить список колод";
      setIcon(refresh, "list-restart");
    }
    root.createEl("h2", { text: this.deck ? this.deck.name : "Колоды Anki" });
    if (this.busy || this.message || this.notice) {
      root.createDiv({ attr: { role: "status" }, cls: "anki-study-status", text: this.busy ? "Загрузка…" : (this.message || this.notice) });
    }
    if (this.busy) return;
    if (this.online && this.status?.sync === "conflict") { this.showConflict(root); return; }
    if (!this.plugin.token) {
      root.createDiv({ cls: "anki-study-meta", text: "Укажите адрес и токен в настройках Anki Study, затем нажмите «Синхронизировать»." });
    }
    if (!this.deck) {
      const list = root.createDiv({ cls: "anki-study-decks" });
      for (const deck of this.decks) {
        const button = this.button(list, deck.name, () => this.review(deck));
        const counts = `${deck.new} новых · ${deck.learn} в изучении · ${deck.review} к повторению`;
        button.createSpan({ cls: "anki-study-count", text: deck.offline ? `офлайн · ${deck.cached} сохранено` : counts });
      }
      if (!this.decks.length && !this.message) {
        root.createDiv({ cls: "anki-study-meta", text: this.online
          ? "В коллекции пока нет колод с карточками."
          : "Сохранённых колод нет. Подключитесь к сети и нажмите «Синхронизировать»." });
      }
      return;
    }
    if (!this.card) {
      this.button(root, "Проверить очередь", () => this.review(this.deck));
      return;
    }

    if (!this.online) {
      const pending = this.offline.state.answers.length;
      if (pending) root.createDiv({ cls: "anki-study-meta", text: `Оценок ждут отправки: ${pending}.` });
    }

    const { card, revealed } = this;
    const surface = root.createDiv({ cls: "anki-study-surface" });
    surface.createDiv({ cls: "anki-study-side", text: revealed ? "Ответ" : "Вопрос" });
    this.releaseCard = mountCard(surface, this.plugin, revealed ? card.back : card.front,
      revealed ? card.backAudio : card.frontAudio, revealed, this.offline);
    const actions = surface.createDiv({ cls: "anki-study-actions" });
    if (!revealed) {
      this.button(actions, "Показать ответ", () => {
        this.revealed = true;
        this.render();
      }, true);
      return;
    }
    RATINGS.forEach((name, index) => {
      const rating = index + 1;
      const button = this.button(actions, name, () => this.answer(rating), rating === 3);
      if (card.intervals?.[index]) button.createSpan({ cls: "anki-study-count", text: card.intervals[index] });
      if (this.submitted !== null && this.submitted !== rating) button.disabled = true;
    });
  }

  button(parent, text, action, accent = false) {
    const button = parent.createEl("button", { text, cls: accent ? "mod-cta" : "" });
    button.disabled = this.busy;
    button.addEventListener("click", () => void action());
    return button;
  }
}

function collectMathGlyphs(math, destination) {
  const selector = "use";
  const invocations = math.querySelectorAll(selector);
  if (!invocations.length) return;
  const svg = math.querySelector("svg");
  const defs = destination.createElementNS("http://www.w3.org/2000/svg", "defs");
  const resolved = new Set();
  for (const element of invocations) {
    const reference = element.getAttribute("href") || element.getAttribute("xlink:href");
    if (!reference?.startsWith("#") || resolved.has(reference)) continue;
    const id = reference.slice(1);
    const glyph = math.querySelector("#" + CSS.escape(id)) || destination.getElementById(id)
      || destination.defaultView.parent.document.getElementById(id);
    if (glyph?.localName === "path") {
      resolved.add(reference);
      if (!svg.contains(glyph)) defs.append(destination.importNode(glyph, true));
    }
  }
  if (defs.childNodes.length) svg.prepend(defs);
}

function appendMathAndText(destination, parent, value) {
  const pattern = /\\\(([^]*?)\\\)|\\\[([^]*?)\\\]|\[latex\]([^]*?)\[\/latex\]|\[\$\]([^]*?)\[\/\$\]|\[\$\$\]([^]*?)\[\/\$\$\]/gi;
  value = value.replace(/\[anki:play:[qa]:\d+\]/g, "");
  let start = 0;
  for (const match of value.matchAll(pattern)) {
    parent.append(value.slice(start, match.index));
    const formula = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    try {
      const display = match[2] != null || match[5] != null;
      const engine = destination.defaultView.parent.MathJax;
      if (engine?.tex2mml) {
        const xml = new DOMParser().parseFromString(engine.tex2mml(formula.trim(), { display }), "application/xml");
        const math = xml.documentElement;
        if (math.localName !== "math") throw new Error("Invalid MathML");
        for (const element of [math, ...math.querySelectorAll("*")]) {
          if (element.namespaceURI !== "http://www.w3.org/1998/Math/MathML" ||
              ["annotation-xml", "mglyph", "maction"].includes(element.localName)) {
            element.remove();
            continue;
          }
          for (const attr of Array.from(element.attributes)) {
            if (/^on/i.test(attr.name) || ["href", "src", "style"].includes(attr.localName)) element.removeAttributeNode(attr);
          }
        }
        parent.append(destination.importNode(math, true));
        start = match.index + match[0].length;
        continue;
      }
      const math = renderMath(formula.trim(), display);
      finishRenderMath();
      collectMathGlyphs(math, destination);
      parent.append(destination.importNode(math, true));
    } catch {
      parent.append(match[0]);
    }
    start = match.index + match[0].length;
  }
  parent.append(value.slice(start));
}

function mediaName(raw) {
  if (!raw) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function mediaType(name) {
  const ext = name.split(".").pop().toLowerCase();
  const types = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", bmp: "image/bmp",
    mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", wav: "audio/wav",
    m4a: "audio/mp4", opus: "audio/opus", flac: "audio/flac",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
  };
  return types[ext] || "";
}

function mountCard(root, plugin, html, sounds, revealed, store) {
  const iframe = root.ownerDocument.createElement("iframe");
  iframe.className = "anki-study-card";
  iframe.title = revealed ? "Ответ карточки" : "Вопрос карточки";
  iframe.setAttribute("sandbox", "allow-same-origin");
  const urls = new Set();
  let active = true;
  let observer;
  const color = root.ownerDocument.defaultView.getComputedStyle(root);
  const markup = root.ownerDocument.createElement("template");
  markup.innerHTML = html;

  async function addMedia(element, name) {
    try {
      if (!name || /[\\/]/.test(name)) throw new Error("Invalid media filename");
      let mime;
      let buffer;
      try {
        const response = await plugin.request("media?name=" + encodeURIComponent(name), undefined, true, 30000);
        mime = Object.entries(response.headers).find(([key]) => key.toLowerCase() === "content-type")?.[1];
        if (!mime || !/^(?:image|audio|video)\/[a-z\d.+-]+$/i.test(mime)) throw new Error("Invalid media type");
        buffer = response.arrayBuffer;
        void store?.saveMedia(name, buffer);
      } catch (onlineError) {
        // No connection: replay the file from the offline cache.
        const cached = await store?.readMedia(name);
        const guessed = mediaType(name);
        if (!cached || !guessed) throw onlineError;
        buffer = cached;
        mime = guessed;
      }
      if (!active) return;
      const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
      urls.add(url);
      element.src = url;
    } catch {
      if (!active) return;
      const fallback = element.ownerDocument.createElement("span");
      fallback.textContent = "Медиа недоступно · " + name;
      element.replaceWith(fallback);
    }
  }

  iframe.addEventListener("load", async () => {
    try { await loadMathJax(); } catch { /* Keep text available if MathJax fails to load. */ }
    if (!active || !iframe.contentDocument) return;
    const doc = iframe.contentDocument;
    const sheet = doc.createElement("style");
    const rgba = color.getPropertyValue("--text-normal").trim() || color.color;
    sheet.textContent = "body{margin:0} .card{padding:18px;overflow-wrap:anywhere;font-family:system-ui,sans-serif;font-size:18px;color:" + rgba +
      "} img,audio,video{max-width:100%} img{height:auto} pre{white-space:pre-wrap} svg{max-width:100%} mjx-container[display=true]{display:block;text-align:center;margin:0.75em 0}";
    doc.head.append(sheet);
    const custom = doc.createElement("style");
    custom.textContent = Array.from(markup.content.querySelectorAll("style"), (style) => style.textContent).join("\n");
    doc.head.append(custom);
    const theme = doc.createElement("style");
    theme.textContent = `html,body{background:transparent!important;margin:0}
      body .card{background-color:transparent!important;color:${rgba}!important;
      font-family:system-ui,sans-serif;font-size:clamp(18px,4vw,25px);
      line-height:1.55;text-align:start;padding:0;display:flow-root}
      hr{border:0;border-top:1px solid currentColor;opacity:.22;margin:1em 0}
      math{font-family:math;font-size:1.04em} math[display="block"]{display:block;overflow-x:auto;margin:0.65em 0}
      mjx-container{overflow-x:auto;max-width:100%}`;
    doc.head.append(theme);
    const card = doc.createElement("div");
    const themeRoot = root.ownerDocument.body.classList.contains("theme-dark");
    doc.body.classList.toggle("nightMode", themeRoot);
    card.className = themeRoot ? "card nightMode" : "card";
    doc.body.append(card);

    function copy(from, to) {
      for (const node of from.childNodes) {
        if (node.nodeType === 3) {
          if (to.closest?.("pre,code,kbd")) to.append(node.nodeValue);
          else appendMathAndText(doc, to, node.nodeValue);
        } else if (node.nodeType === 1 && TAGS.has(node.localName)) {
          const element = doc.createElement(node.localName === "a" ? "span" : node.localName);
          for (const attr of node.attributes) {
            if (ATTRIBUTES.has(attr.name)) element.setAttribute(attr.name, attr.value);
          }
          to.append(element);
          if (element.localName === "img") {
            void addMedia(element, mediaName(node.getAttribute("src")));
          } else {
            copy(node, element);
          }
        }
      }
    }

    copy(markup.content, card);
    if (!card.textContent.trim() && !card.querySelector("img,svg,mjx-container") && !sounds?.length) {
      card.append("На этой стороне нет отображаемого содержимого.");
    }
    for (const filename of new Set(sounds || [])) {
      const element = doc.createElement(/\.(mp4|webm|mov)$/i.test(filename) ? "video" : "audio");
      element.controls = true;
      element.preload = "metadata";
      card.append(element);
      void addMedia(element, filename);
    }
    const resize = () => {
      if (active) iframe.style.height = Math.min(780, Math.max(100, Math.ceil(doc.body.getBoundingClientRect().height + 5))) + "px";
    };
    resize();
    observer = new root.ownerDocument.defaultView.ResizeObserver(resize);
    observer.observe(doc.body);
  }, { once: true });
  iframe.srcdoc = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src blob: data:; media-src blob:; style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'"><body></body>';

  root.append(iframe);

  return () => {
    active = false;
    observer?.disconnect();
    for (const url of urls) URL.revokeObjectURL(url);
  };
}

module.exports = AnkiStudy;
