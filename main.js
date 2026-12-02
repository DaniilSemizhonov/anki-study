const { Plugin, ItemView, PluginSettingTab, Setting, setIcon, requestUrl, loadMathJax, renderMath, finishRenderMath } = require("obsidian");

const VIEW = "anki-study-review";
const RATINGS = ["Снова", "Трудно", "Хорошо", "Легко"];
const TOKEN_KEY = "anki-study-local-token";
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const TAGS = new Set("a abbr b bdi bdo blockquote br caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li main article section header footer aside mark ol p pre q rp rt ruby s samp small span strike strong sub summary sup table tbody td tfoot th thead tr u ul var wbr".split(" "));
const ATTRIBUTES = new Set("alt align bgcolor border cellpadding cellspacing class color colspan dir face height id lang rowspan size start style title type valign width".split(" "));

class BridgeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

class AnkiStudy extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.address = typeof saved?.address === "string" ? saved.address : "";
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

  async request(path, data, binary = false) {
    const address = this.base();
    if (!TOKEN.test(this.token)) throw new Error("Введите токен моста в настройках Anki Study.");
    const response = await requestUrl({
      url: address + "/v1/" + path,
      method: data === undefined ? "GET" : "POST",
      body: data === undefined ? undefined : JSON.stringify(data),
      contentType: data === undefined ? undefined : "application/json",
      headers: { Authorization: "Bearer " + this.token },
      throw: false,
    });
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
          await this.plugin.saveData({ address: value });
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
    this.releaseCard = () => {};
    this.statusTimer = null;
  }

  getViewType() { return VIEW; }
  getDisplayText() { return "Anki Study"; }
  getIcon() { return "layers"; }

  async onOpen() {
    this.active = true;
    this.contentEl.addClass("anki-study");
    this.render();
    this.statusTimer = setInterval(() => void this.updateStatus(), 30000);
    if (this.plugin.token) await this.refresh(true);
  }

  async onClose() {
    this.active = false;
    clearInterval(this.statusTimer);
    this.releaseCard();
  }

  statusText() {
    if (this.status?.sync === "conflict") return "Сервер Anki требует разрешить конфликт.";
    if (this.status?.sync === "failed") return "Последняя синхронизация с сервером Anki не удалась.";
    if (this.status?.dirty && this.status.initialized) return "Есть изменения для отправки на сервер Anki.";
    if (!this.status?.lastSync) return "";
    const time = new Date(this.status.lastSync * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return "Синхронизация Anki · " + time;
  }

  async updateStatus() {
    if (!this.active || this.busy || !this.plugin.token) return;
    try {
      const status = await this.plugin.request("status");
      if (!this.active || this.busy) return;
      const changed = status.conflict?.ticket !== this.status?.conflict?.ticket;
      this.status = status;
      if (changed) { this.render(); return; }
      if (this.syncLabel) this.syncLabel.textContent = this.statusText();
    } catch { /* Leave the last successful status visible. */ }
  }

  async operation(work) {
    if (this.busy) return;
    this.busy = true;
    this.message = "";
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
        try {
          this.status = await this.plugin.request("sync", {});
        } catch (error) {
          this.status = await this.plugin.request("status").catch(() => this.status);
          if (!this.status?.initialized || this.status.sync === "conflict") {
            this.decks = [];
            this.card = null;
            this.deck = null;
            throw error;
          }
          this.message = error.message;
        }
      }
      this.setDecks(await this.plugin.request("decks"));
      if (this.deck && !this.decks.some((deck) => deck.id === this.deck.id)) this.deck = null;
      if (this.deck) await this.loadCard();
    });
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
      this.setDecks(await this.plugin.request("decks"));
    }), true);
  }

  async loadCard() {
    this.card = null;
    this.revealed = false;
    this.submitted = null;
    const result = await this.plugin.request("next?deck=" + encodeURIComponent(this.deck.id));
    this.card = result.card;
    if (!this.card) this.message = "На данный момент в этой колоде больше нет карточек к повторению.";
  }

  review(deck) {
    return this.operation(async () => {
      this.deck = deck;
      await this.loadCard();
    });
  }

  answer(rating) {
    return this.operation(async () => {
      this.submitted = rating;
      try {
        this.status = await this.plugin.request("answer", { ticket: this.card.ticket, rating });
      } catch (error) {
        if (error.code !== "stale_card") throw error;
        await this.loadCard();
        this.message = error.message;
        return;
      }
      this.card = null;
      await this.loadCard();
    });
  }

  back() {
    return this.operation(async () => {
      this.deck = null;
      this.card = null;
      this.setDecks(await this.plugin.request("decks"));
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
    if (this.busy || this.message) {
      root.createDiv({ attr: { role: "status" }, cls: "anki-study-status", text: this.busy ? "Загрузка…" : this.message });
    }
    if (this.busy) return;
    if (this.status?.sync === "conflict") { this.showConflict(root); return; }
    if (!this.plugin.token) {
      root.createDiv({ cls: "anki-study-meta", text: "Укажите адрес и токен в настройках Anki Study, затем нажмите «Синхронизировать»." });
    }
    if (!this.deck) {
      const list = root.createDiv({ cls: "anki-study-decks" });
      for (const deck of this.decks) {
        const button = this.button(list, deck.name, () => this.review(deck));
        button.createSpan({ cls: "anki-study-count", text: `${deck.new} новых · ${deck.learn} в изучении · ${deck.review} к повторению` });
      }
      if (!this.decks.length && this.status?.initialized && this.status.sync !== "conflict" && !this.message) {
        root.createDiv({ cls: "anki-study-meta", text: "В коллекции пока нет колод с карточками." });
      }
      return;
    }
    if (!this.card) {
      this.button(root, "Проверить очередь", () => this.review(this.deck));
      return;
    }

    const { card, revealed } = this;
    const surface = root.createDiv({ cls: "anki-study-surface" });
    surface.createDiv({ cls: "anki-study-side", text: revealed ? "Ответ" : "Вопрос" });
    this.releaseCard = mountCard(surface, this.plugin, revealed ? card.back : card.front,
      revealed ? card.backAudio : card.frontAudio, revealed);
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

function mountCard(root, plugin, html, sounds, revealed) {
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
      const response = await plugin.request("media?name=" + encodeURIComponent(name), undefined, true);
      const mime = Object.entries(response.headers).find(([key]) => key.toLowerCase() === "content-type")?.[1];
      if (!mime || !/^(?:image|audio|video)\/[a-z\d.+-]+$/i.test(mime)) throw new Error("Invalid media type");
      if (!active) return;
      const url = URL.createObjectURL(new Blob([response.arrayBuffer], { type: mime }));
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
