"use strict";
// The review page: plain DOM, no framework. Text from clips is only ever set with textContent.
(function () {
  var base = location.pathname.replace(/[^/]*$/, "");
  var view = document.getElementById("view");
  var countsEl = document.getElementById("counts");
  var banner = document.getElementById("banner");
  var state = { clips: [], tab: "review", done: 0, busy: false, error: "", refresh: "", refocus: "" };
  var bannerTimer = 0;
  var lastAction = null;

  // ---------- helpers ----------

  function h(tag, props) {
    var el = document.createElement(tag);
    var kids = Array.prototype.slice.call(arguments, 2);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k];
      if (v === false || v == null) return;
      if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    });
    kids.forEach(function add(c) {
      if (Array.isArray(c)) return c.forEach(add);
      if (c == null || c === false) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  /** Text with its numbers set in the mono face. */
  function mono(text) {
    var frag = document.createDocumentFragment();
    String(text).split(/(\d+(?:[:.]\d+)*(?:\/\d+)?)/).forEach(function (part, i) {
      if (!part) return;
      frag.appendChild(i % 2 ? h("span", { class: "num" }, part) : document.createTextNode(part));
    });
    return frag;
  }

  function clock(sec) {
    var s = Math.round(sec);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  function shortDate(iso) {
    var d = new Date(iso);
    return isNaN(d) ? "" : d.getDate() + " " + d.toLocaleDateString("en-GB", { month: "short" });
  }
  function api(path, body) {
    var opts = body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    return fetch(base + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error || "Something went wrong. Try again.");
        return data;
      });
    });
  }
  var hookOf = function (c) { return c.hook || c.videoTitle || "Untitled clip"; };
  var queue = function () { return state.clips.filter(function (c) { return !c.decision; }); };
  var listOf = function (d) {
    return state.clips.filter(function (c) { return c.decision === d; }).sort(function (a, b) { return (b.decidedAt || "").localeCompare(a.decidedAt || ""); });
  };
  function safeUrl(u) { return /^https?:\/\//i.test(u || "") ? u : ""; }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = h("textarea", { "aria-hidden": "true", readonly: true });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      ta.remove();
      ok ? resolve() : reject(new Error("copy failed"));
    });
  }

  function copyButton(label, doneLabel, getText, cls) {
    var btn = h("button", { type: "button", class: cls || "text-btn" }, label);
    var timer = 0;
    btn.addEventListener("click", function () {
      copyText(getText()).then(function () {
        btn.textContent = doneLabel;
        clearTimeout(timer);
        timer = setTimeout(function () { btn.textContent = label; }, 2000);
      }, function () { btn.textContent = "Copy failed"; });
    });
    return btn;
  }

  // ---------- banner ----------

  function showBanner(text, undo) {
    clearTimeout(bannerTimer);
    banner.textContent = "";
    banner.appendChild(h("span", null, text));
    lastAction = undo || null;
    if (undo) banner.appendChild(h("button", { type: "button", class: "text-btn", onclick: runUndo }, "Undo"));
    banner.classList.add("show");
    bannerTimer = setTimeout(hideBanner, 6000);
  }
  function hideBanner() {
    banner.classList.remove("show");
    lastAction = null;
  }
  function runUndo() {
    var fn = lastAction;
    if (!fn) return;
    hideBanner();
    fn().then(load, function (e) { state.error = e.message; render(); });
  }

  // ---------- data ----------

  function load() {
    return api("api/clips").then(function (data) {
      state.clips = data.entries;
      render();
    }, function (e) {
      view.textContent = "";
      view.appendChild(h("div", { class: "empty" }, h("h2", null, "Can't Reach clipsfarm"), h("p", null, e.message), h("code", null, "clipsfarm review")));
    });
  }

  function decide(clip, decision) {
    if (state.busy) return;
    var noteEl = document.getElementById("note");
    var note = noteEl ? noteEl.value : "";
    state.busy = true;
    state.error = "";
    state.refocus = decision;
    api("api/decide", { id: clip.id, decision: decision, note: note }).then(function (saved) {
      Object.assign(clip, saved);
      state.done += 1;
      state.busy = false;
      window.scrollTo(0, 0);
      render();
      showBanner(decision === "keep" ? "Kept" : "Killed", function () {
        return api("api/undo", { id: clip.id }).then(function () { state.done = Math.max(0, state.done - 1); });
      });
    }, function (e) {
      state.busy = false;
      state.error = e.message;
      render();
    });
  }

  function move(clip, decision) {
    var before = clip.decision;
    api("api/decide", { id: clip.id, decision: decision }).then(function (saved) {
      Object.assign(clip, saved);
      render();
      showBanner(decision === "keep" ? "Moved to kept" : "Moved to killed", function () {
        return api("api/decide", { id: clip.id, decision: before });
      });
    }, function (e) { state.error = e.message; render(); });
  }

  // ---------- views ----------

  function renderCounts() {
    var q = queue().length, k = listOf("keep").length, x = listOf("kill").length;
    countsEl.textContent = "";
    countsEl.appendChild(mono(q + " to review · " + k + " kept · " + x + " killed"));
  }

  function emptyState(title, line, command) {
    return h("div", { class: "empty enter" }, h("h2", null, title), h("p", null, line), command ? h("code", null, command) : null);
  }

  function block(label, text, withCopy, copyValue) {
    return h("div", { class: "block" },
      h("div", { class: "block-head" }, h("span", { class: "block-label" }, label), withCopy ? copyButton("Copy", "Copied", function () { return copyValue || text; }) : null),
      h("p", null, text));
  }

  function renderReview() {
    var q = queue();
    if (!q.length) return emptyState("Nothing To Review", "New clips from your watches and live follows show up here.", "clipsfarm watch run");
    var c = q[0];
    var metaParts = [c.channel, c.durationSec ? clock(c.durationSec) : "", c.kind, c.score != null ? c.score + "/10" : ""].filter(Boolean);
    var video = c.missing
      ? h("div", { class: "gone" }, "This clip's file is no longer on disk. You can still kill it to clear it from the list.")
      : h("video", { src: base + "media/" + encodeURIComponent(c.id), controls: true, playsinline: true, preload: "metadata", "aria-label": "Clip: " + hookOf(c) });
    var src = safeUrl(c.url);
    var note = document.getElementById("note");
    var keep = h("button", { type: "button", class: "pill primary", "data-act": "keep", onclick: function () { decide(c, "keep"); } }, "Keep");
    var kill = h("button", { type: "button", class: "pill ghost", "data-act": "kill", onclick: function () { decide(c, "kill"); } }, "Kill");
    if (state.busy) { keep.disabled = true; kill.disabled = true; }
    var counter = h("p", { class: "counter" }, mono((state.done + 1) + " of " + (state.done + q.length)));
    return h("div", { class: "review enter", "data-id": c.id },
      h("div", { class: "media-col" }, counter, h("div", { class: "frame" }, video)),
      h("div", { class: "text-col" },
        h("div", { class: "details", tabindex: "0", "aria-label": "Clip details" },
        h("h2", { class: "hook" }, hookOf(c)),
        metaParts.length ? h("p", { class: "meta" }, mono(metaParts.join(" · "))) : null,
        c.why ? block("Why it was picked", c.why) : null,
        c.evidence ? block("What viewers pointed at", c.evidence) : null,
        c.postText ? block("Post text", c.postText.split(/\n\s*\n(?=Source: )/)[0], true, c.postText) : null,
        src ? h("a", { class: "source-link", href: src, target: "_blank", rel: "noopener noreferrer" }, "Open source video") : null),
        h("div", { class: "decide" },
          h("input", { id: "note", class: "input", type: "text", placeholder: "Why? (optional)", "aria-label": "Why? (optional)", maxlength: "300", autocomplete: "off", value: note && note.dataset.for === c.id ? note.value : "" }),
          state.error ? h("p", { class: "error", role: "alert" }, state.error) : null,
          h("div", { class: "actions" }, keep, kill),
          h("p", { class: "hint" }, "K to keep · X to kill · Space to play"))));
  }

  function thumb(c) {
    var inner = c.missing ? null
      : c.hasPreview ? h("img", { src: base + "preview/" + encodeURIComponent(c.id), alt: "", loading: "lazy", draggable: "false" })
      : h("video", { src: base + "media/" + encodeURIComponent(c.id) + "#t=0.1", preload: "metadata", muted: true, playsinline: true, tabindex: "-1", "aria-hidden": "true" });
    var el = h("div", { class: "thumb" }, inner);
    var vid = el.querySelector("video");
    if (vid) vid.muted = true;
    return el;
  }

  function postedField(c, host, actionBtn) {
    if (host.querySelector(".link-field")) { host.querySelector("input").focus(); return; }
    var input = h("input", { class: "input", type: "url", placeholder: "Paste the link to your post", "aria-label": "Posted link", value: c.postedUrl || "", autocomplete: "off" });
    var msg = h("p", { class: "error", role: "alert" });
    var save = h("button", { type: "button", class: "pill primary" }, "Save");
    function submit() {
      save.disabled = true;
      api("api/posted", { id: c.id, url: input.value }).then(function (saved) {
        Object.assign(c, saved);
        render();
      }, function (e) { save.disabled = false; msg.textContent = e.message; });
    }
    save.addEventListener("click", submit);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") submit(); if (e.key === "Escape") { field.remove(); msg.remove(); actionBtn.focus(); } });
    var field = h("div", { class: "link-field" }, input, save);
    host.appendChild(field);
    host.appendChild(msg);
    input.focus();
  }

  function row(c, kind) {
    var body = h("div", { class: "row-body" });
    var meta = [c.channel, (kind === "keep" ? "kept " : "killed ") + shortDate(c.decidedAt)];
    if (kind === "keep" && typeof c.views === "number") meta.push(c.views.toLocaleString("en-US") + " views");
    body.appendChild(h("p", { class: "row-hook" }, hookOf(c)));
    body.appendChild(h("p", { class: "row-meta" }, mono(meta.filter(Boolean).join(" · "))));
    if (kind === "kill" && c.note) body.appendChild(h("p", { class: "row-note" }, c.note));
    if (kind === "keep" && c.note) body.appendChild(h("p", { class: "row-note" }, c.note));
    var tail = h("div", { class: "row-tail" });
    var actions = h("div", { class: "row-actions" });
    if (kind === "keep" && c.postText) actions.appendChild(copyButton("Copy post text", "Copied", function () { return c.postText; }));
    if (kind === "keep") {
      var link = h("button", { type: "button", class: "text-btn" }, c.postedUrl ? "Edit posted link" : "Add posted link");
      link.addEventListener("click", function () { postedField(c, tail, link); });
      actions.appendChild(link);
    }
    actions.appendChild(h("button", { type: "button", class: "text-btn", onclick: function () { move(c, kind === "keep" ? "kill" : "keep"); } }, kind === "keep" ? "Move to killed" : "Move to kept"));
    tail.appendChild(actions);
    return h("li", { class: "row" }, thumb(c), h("div", { class: "row-main" }, body, tail));
  }

  function refreshViews() {
    state.refresh = "Starting";
    renderList();
    api("api/refresh-views", {}).then(poll, function (e) { state.refresh = e.message; renderList(); });
    function poll(s) {
      if (s.running) {
        state.refresh = s.total ? "Checking " + Math.min(s.done + 1, s.total) + " of " + s.total : "Checking";
        renderList();
        return setTimeout(function () { api("api/views-status").then(poll, function () { state.refresh = "Lost the connection"; renderList(); }); }, 600);
      }
      state.refresh = s.total === 0 ? "Nothing to check" : s.warnings ? "Updated, " + s.warnings + " could not be read" : "Updated";
      load();
      setTimeout(function () { state.refresh = ""; if (state.tab === "keep") renderList(); }, 6000);
    }
  }

  function renderList() {
    if (state.tab === "review") return;
    var kind = state.tab;
    var items = listOf(kind);
    view.textContent = "";
    if (!items.length) {
      view.appendChild(kind === "keep"
        ? emptyState("Nothing Kept Yet", "Clips you keep show up here. Start in the To review tab.")
        : emptyState("Nothing Killed Yet", "Clips you kill show up here, so you can change your mind."));
      return;
    }
    var wrap = h("div", { class: "enter" });
    if (kind === "keep" && items.some(function (c) { return c.postedUrl; })) {
      wrap.appendChild(h("div", { class: "list-head" },
        state.refresh ? h("span", { class: "progress", role: "status" }, mono(state.refresh)) : null,
        h("button", { type: "button", class: "text-btn", onclick: refreshViews, disabled: /^(Starting|Checking)/.test(state.refresh) }, "Refresh views")));
    }
    wrap.appendChild(h("ul", { class: "list" }, items.map(function (c) { return row(c, kind); })));
    view.appendChild(wrap);
  }

  function render() {
    renderCounts();
    if (state.tab === "review") {
      var active = document.activeElement;
      var typing = active && active.id === "note" && !state.busy;
      var current = queue()[0];
      var shown = view.firstChild && view.firstChild.getAttribute && view.firstChild.getAttribute("data-id");
      // Don't rebuild the clip under someone who is typing a note.
      if (typing && current && shown === current.id) return;
      var next = renderReview();
      view.textContent = "";
      view.appendChild(next);
      if (current) { var n = document.getElementById("note"); if (n) n.dataset.for = current.id; }
      if (state.refocus) {
        var b = view.querySelector('[data-act="' + state.refocus + '"]');
        if (b && !b.disabled) b.focus({ preventScroll: true });
        state.refocus = "";
      }
    } else renderList();
  }

  // ---------- tabs ----------

  var tabs = Array.prototype.slice.call(document.querySelectorAll("#tabs [role=tab]"));
  function setTab(name) {
    state.tab = name;
    tabs.forEach(function (t) {
      var on = t.dataset.tab === name;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
    });
    view.setAttribute("aria-labelledby", "tab-" + name);
    state.error = "";
    render();
  }
  tabs.forEach(function (t, i) {
    t.addEventListener("click", function () { setTab(t.dataset.tab); });
    t.addEventListener("keydown", function (e) {
      var d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      var n = tabs[(i + d + tabs.length) % tabs.length];
      n.focus();
      setTab(n.dataset.tab);
    });
  });

  // ---------- keyboard ----------

  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey || !document.getElementById("scrim").hidden) return;
    var t = e.target;
    var tag = t && t.tagName;
    var typing = tag === "INPUT" || tag === "TEXTAREA" || (t && t.isContentEditable);
    if (typing) return;
    var key = e.key.toLowerCase();
    if (key === "z" && lastAction) { e.preventDefault(); return runUndo(); }
    if (state.tab !== "review") return;
    var c = queue()[0];
    if (!c) return;
    if (key === "k") { e.preventDefault(); decide(c, "keep"); }
    else if (key === "x") { e.preventDefault(); decide(c, "kill"); }
    else if (key === " " && tag !== "BUTTON" && tag !== "A" && tag !== "VIDEO") {
      var v = view.querySelector("video");
      if (v) { e.preventDefault(); v.paused ? v.play().catch(function () {}) : v.pause(); }
    }
  });

  // ---------- settings sheet ----------

  var scrim = document.getElementById("scrim");
  var sheet = document.getElementById("sheet");
  var opener = document.getElementById("settings-open");
  var themeBtns = Array.prototype.slice.call(document.querySelectorAll("[data-theme-choice]"));
  function syncThemeButtons() {
    var cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    themeBtns.forEach(function (b) { b.setAttribute("aria-checked", b.dataset.themeChoice === cur ? "true" : "false"); });
  }
  themeBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      document.documentElement.dataset.theme = b.dataset.themeChoice;
      try { localStorage.setItem("clipsfarm-theme", b.dataset.themeChoice); } catch (e) { /* not saved */ }
      syncThemeButtons();
    });
  });
  function focusables() { return Array.prototype.slice.call(sheet.querySelectorAll("button:not([disabled])")); }
  function openSheet() {
    syncThemeButtons();
    scrim.hidden = false;
    document.getElementById("settings-close").focus();
  }
  function closeSheet() {
    scrim.hidden = true;
    opener.focus();
  }
  opener.addEventListener("click", openSheet);
  document.getElementById("settings-close").addEventListener("click", closeSheet);
  scrim.addEventListener("mousedown", function (e) { if (e.target === scrim) closeSheet(); });
  scrim.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { e.preventDefault(); return closeSheet(); }
    if (e.key !== "Tab") return;
    var f = focusables();
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (f.indexOf(document.activeElement) < 0) { e.preventDefault(); first.focus(); }
  });

  // ---------- top bar, refresh on return ----------

  var topbar = document.getElementById("topbar");
  function onScroll() { topbar.classList.toggle("scrolled", window.scrollY > 4); }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && !state.busy) load();
  });

  load();
})();
