import { marked } from "/vendor/marked.js";
import DOMPurify from "/vendor/purify.js";
import { cleanText, eventCategory, messageText, messageSpeaker, toolColor, lifecycleEvent, findLiteralMatches, toolFieldFilename, messageReadState } from "./model.js";
import { BoundedCache } from "./timeline-state.js";
import { keepDialogFocus } from "./workspace.js";

export function createRenderer(getSecret, notify, { onToolOpen, onToolClose, onMessageRetry } = {}) {
  const safe = (value) => cleanText(value, getSecret());
  const renderedContents = new WeakMap();
  const toolItems = new WeakMap();
  const failedAvatars = new BoundedCache(64);
  const senderTime = new Intl.DateTimeFormat(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const toolDialog = node("dialog", "tool-detail-dialog");
  toolDialog.id = "tool-dialog";
  toolDialog.setAttribute("aria-labelledby", "tool-dialog-title");
  const dialogHeading = node("div", "tool-dialog-heading");
  const dialogTitle = node("h2", "", "Task details");
  dialogTitle.id = "tool-dialog-title";
  const dialogRestore = node("button", "button text-button", "All fields");
  dialogRestore.id = "tool-dialog-restore";
  dialogRestore.type = "button";
  dialogRestore.hidden = true;
  dialogRestore.setAttribute("aria-label", "Show all tool fields");
  const dialogClose = node("button", "button text-button", "Close");
  dialogClose.id = "tool-dialog-close";
  dialogClose.type = "button";
  dialogClose.setAttribute("aria-label", "Close task details");
  const dialogBody = node("div", "tool-dialog-content");
  dialogBody.id = "tool-dialog-body";
  const dialogFind = node("div", "tool-dialog-find");
  dialogFind.id = "tool-dialog-find";
  dialogFind.hidden = true;
  const findInput = node("input", "tool-find-input");
  findInput.id = "tool-find-input";
  findInput.type = "search";
  findInput.maxLength = 256;
  findInput.autocomplete = "off";
  findInput.spellcheck = false;
  const findCount = node("span", "tool-find-count");
  findCount.id = "tool-find-count";
  findCount.setAttribute("role", "status");
  findCount.hidden = true;
  const findPrevious = node("button", "button icon-button tool-find-nav");
  findPrevious.id = "tool-find-previous";
  const findNext = node("button", "button icon-button tool-find-nav");
  findNext.id = "tool-find-next";
  for (const [button, symbol] of [[findPrevious, "↑"], [findNext, "↓"]]) {
    button.type = "button";
    button.disabled = true;
    const icon = node("span", "", symbol);
    icon.setAttribute("aria-hidden", "true");
    button.append(icon);
  }
  dialogFind.append(findInput, findCount, findPrevious, findNext);
  dialogHeading.append(dialogTitle, dialogRestore, dialogClose);
  toolDialog.append(dialogHeading, dialogFind, dialogBody);
  document.body.append(toolDialog);
  let detailSelection = null;
  let detailOpener = null;
  let detailOriginKey = null;
  let detailRevision = null;
  let expandedField = null;
  let normalDetailScrollTop = 0;
  let fieldFind = { pre: null, text: null, query: null, matches: [], index: -1, renderedIndex: -1, mark: null };
  findInput.addEventListener("input", () => {
    fieldFind.index = 0;
    updateFieldFind(true);
  });
  findInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) moveFieldFind(event.shiftKey ? -1 : 1);
  });
  findPrevious.addEventListener("click", () => moveFieldFind(-1));
  findNext.addEventListener("click", () => moveFieldFind(1));
  dialogRestore.addEventListener("click", showAllFields);
  dialogClose.addEventListener("click", () => closeToolDialog());
  toolDialog.addEventListener("cancel", (event) => { event.preventDefault(); closeToolDialog(); });
  toolDialog.addEventListener("keydown", keepDialogFocus);
  toolDialog.addEventListener("close", () => { if (!toolDialog.open && detailSelection) clearToolDialog(); });
  toolDialog.addEventListener("click", (event) => {
    const rect = toolDialog.getBoundingClientRect();
    if (event.target === toolDialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) closeToolDialog();
  });
  const toolWidths = new BoundedCache(256);
  let measureContext;
  let measureFont;
  const toolPreview = node("aside", "tool-preview-popover");
  toolPreview.id = "tool-preview";
  toolPreview.setAttribute("role", "tooltip");
  toolPreview.hidden = true;
  document.body.append(toolPreview);
  let previewCard = null;
  let previewTimer;
  let previewFrame;
  let previewClock;
  const previewHeading = node("div", "tool-preview-heading");
  const previewStatus = node("span", "tool-status");
  const previewDuration = node("span", "tool-duration");
  previewHeading.append(previewStatus, previewDuration);
  document.addEventListener("pointerdown", (event) => {
    if (!previewCard?.contains(event.target) && !toolPreview.contains(event.target)) hideToolPreview();
  });
  document.addEventListener("scroll", (event) => {
    if (!toolPreview.contains(event.target)) refreshToolPreview();
  }, { capture: true, passive: true });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") hideToolPreview(); });
  document.addEventListener("abr:layout", hideToolPreview);
  window.addEventListener("resize", hideToolPreview);
  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = safe(value);
    return element;
  }

  async function copy(value, label = "Copied to clipboard", announce = notify) {
    try { await navigator.clipboard.writeText(safe(value)); }
    catch {
      announce("Clipboard access was denied. Select and copy the text manually.");
      return;
    }
    announce(label);
  }

  function markdown(value) {
    const fragment = DOMPurify.sanitize(marked.parse(safe(value), { async: false, gfm: true }), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "a", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "hr", "table", "thead", "tbody", "tr", "th", "td"],
      ALLOWED_ATTR: ["href", "title", "start"],
    });
    for (const anchor of fragment.querySelectorAll("a")) {
      const href = anchor.getAttribute("href");
      if (!href) { anchor.replaceWith(document.createTextNode(anchor.textContent)); continue; }
      try {
        const url = new URL(href, location.origin);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) { anchor.replaceWith(document.createTextNode(anchor.textContent)); continue; }
        anchor.href = url.href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.referrerPolicy = "no-referrer";
      } catch { anchor.replaceWith(document.createTextNode(anchor.textContent)); }
    }
    for (const pre of fragment.querySelectorAll("pre")) {
      const wrapper = node("div", "code-block");
      const toolbar = node("div", "code-toolbar");
      const button = node("button", "copy-button", "Copy code");
      button.type = "button";
      button.addEventListener("click", () => void copy(pre.textContent, "Code copied"));
      toolbar.append(node("span", "", "Code"), button);
      pre.replaceWith(wrapper);
      wrapper.append(toolbar, pre);
    }
    return fragment;
  }

  function formatDuration(milliseconds) {
    if (!Number.isFinite(milliseconds)) return "";
    if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
    if (milliseconds < 60000) return `${(milliseconds / 1000).toFixed(1)} s`;
    const seconds = Math.round(milliseconds / 1000);
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  function toolWidth(name, touch) {
    const key = `${touch ? 1 : 0}:${name}`;
    const cached = toolWidths.get(key);
    if (cached !== undefined) return cached;
    if (!measureContext) measureContext = document.createElement("canvas").getContext("2d");
    if (!measureContext) throw new Error("Tool text measurement is unavailable");
    if (!measureFont) {
      measureFont = `500 12px ${getComputedStyle(document.documentElement).fontFamily}`;
      measureContext.font = measureFont;
    }
    const width = Math.max(touch ? 44 : 0, Math.ceil(measureContext.measureText(safe(name)).width) + (touch ? 28 : 22) + 2);
    toolWidths.set(key, width);
    return width;
  }

  function clearToolMeasurements() {
    toolWidths.clear();
    measureFont = null;
  }

  function updatePreviewTime() {
    clearTimeout(previewClock);
    previewClock = null;
    const item = toolItems.get(previewCard);
    const task = item?.agentTask ?? item?.tool;
    if (!task || !previewCard.isConnected || toolPreview.hidden) return;
    const running = item.agentTask ? task.state === "Working" : task.status === "Running";
    const elapsed = running ? Math.max(0, Date.now() - Date.parse(task.startedAt))
      : task.durationMs ?? (Date.parse(task.endedAt) - Date.parse(task.startedAt));
    const value = formatDuration(elapsed >= 0 ? elapsed : undefined) || "Time unavailable";
    if (previewDuration.textContent !== value) previewDuration.textContent = value;
    if (running && Number.isFinite(elapsed)) previewClock = setTimeout(updatePreviewTime, 1000);
  }

  function showToolPreview(card) {
    const item = toolItems.get(card);
    if (!item || toolDialog.open || !card.isConnected) { hideToolPreview(); return; }
    clearTimeout(previewTimer);
    previewCard?.querySelector(".tool-badge")?.removeAttribute("aria-describedby");
    previewCard = card;
    const status = item.agentTask?.state ?? item.tool.status;
    if (previewStatus.textContent !== status) previewStatus.textContent = safe(status);
    if (!toolPreview.firstChild) toolPreview.append(previewHeading);
    toolPreview.hidden = false;
    updatePreviewTime();
    const summary = card.querySelector(".tool-badge");
    summary.setAttribute("aria-describedby", toolPreview.id);
    const bounds = summary.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const bottom = top + (viewport?.height ?? innerHeight);
    const width = Math.min(160, innerWidth - 24);
    toolPreview.style.width = `${width}px`;
    toolPreview.style.left = `${Math.max(12, Math.min(bounds.left, innerWidth - width - 12))}px`;
    const below = bounds.bottom + 6;
    const above = bounds.top - toolPreview.offsetHeight - 6;
    const desiredTop = above >= top + 8 ? above : Math.min(below, bottom - toolPreview.offsetHeight - 8);
    toolPreview.style.top = `${Math.max(top + 8, desiredTop)}px`;
  }

  function schedulePreviewHide() {
    clearTimeout(previewTimer);
    clearTimeout(previewClock);
    previewClock = null;
    previewTimer = setTimeout(hideToolPreview, 140);
  }

  function hideToolPreview() {
    clearTimeout(previewTimer);
    clearTimeout(previewClock);
    previewClock = null;
    cancelAnimationFrame(previewFrame);
    previewFrame = null;
    previewCard?.querySelector(".tool-badge")?.removeAttribute("aria-describedby");
    previewCard = null;
    toolPreview.hidden = true;
    toolPreview.replaceChildren();
    previewStatus.textContent = previewDuration.textContent = "";
  }

  function refreshToolPreview() {
    if (!previewCard || previewFrame) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = null;
      const card = previewCard;
      const summary = card?.querySelector(".tool-badge");
      const viewport = card?.closest(".events")?.getBoundingClientRect();
      const bounds = summary?.getBoundingClientRect();
      if (!card?.isConnected || !bounds || !viewport || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom ||
          (!summary.matches(":hover, :focus-visible") && !toolPreview.matches(":hover"))) {
        hideToolPreview();
        return;
      }
      showToolPreview(card);
    });
  }

  function avatar(speaker) {
    const element = node("span", `message-avatar ${speaker.kind === "copilot" ? "copilot-avatar" : "user-avatar"}`);
    element.setAttribute("aria-hidden", "true");
    element.dataset.avatarKey = JSON.stringify([speaker.kind, speaker.name, speaker.avatar]);
    if (speaker.kind === "copilot") element.append(node("span", "copilot-avatar-icon"));
    else {
      element.append(node("span", "avatar-initial", [...safe(speaker.name).trim()][0]?.toUpperCase() || "?"));
      if (speaker.avatar && !failedAvatars.get(speaker.avatar)) {
        const image = node("img");
        image.alt = "";
        image.width = image.height = 24;
        image.loading = "lazy";
        image.decoding = "async";
        image.referrerPolicy = "no-referrer";
        image.src = speaker.avatar;
        image.addEventListener("error", () => {
          failedAvatars.set(speaker.avatar, true);
          image.remove();
          element.title = "GitHub avatar unavailable";
        }, { once: true });
        element.append(image);
      }
    }
    return element;
  }

  function speakerHeader(article, entry, show) {
    if (!show) {
      article.querySelector(":scope > .event-header")?.remove();
      article.querySelector(":scope > .message-avatar")?.remove();
      return;
    }
    const speaker = entry.speaker ?? messageSpeaker(entry);
    const key = JSON.stringify([speaker.kind, speaker.name, speaker.avatar]);
    const previousAvatar = article.querySelector(":scope > .message-avatar");
    if (previousAvatar?.dataset.avatarKey !== key) {
      if (previousAvatar) previousAvatar.replaceWith(avatar(speaker));
      else article.prepend(avatar(speaker));
    }
    const header = node("div", "event-header");
    const name = node("h3", "event-label", speaker.name);
    name.title = safe(speaker.name);
    const date = new Date(entry.event.timestamp);
    const time = node("time", "", Number.isFinite(date.valueOf()) ? senderTime.format(date) : "Time unavailable");
    time.dateTime = entry.event.timestamp;
    time.title = `${entry.event.timestamp} · Event ${entry.sequence}`;
    const line = node("div", "sender-line");
    line.append(name, time);
    header.append(line);
    if (entry.event.type === "user.message" && !entry.isUserMessage) header.append(node("span", "agent-label", "Agent input"));
    const previous = article.querySelector(":scope > .event-header");
    if (previous) previous.replaceWith(header);
    else article.querySelector(":scope > .message-avatar").after(header);
  }

  function senderEvent(entry, existing) {
    const article = existing ?? node("article", "speaker-row");
    article.dataset.entryKey = entry.key;
    article.dataset.sequence = String(entry.sequence);
    if (entry.speaker.agentId) article.dataset.agentId = entry.speaker.agentId;
    else delete article.dataset.agentId;
    speakerHeader(article, entry, true);
    return article;
  }

  function taskEvent(entry, existing) {
    const agent = entry.agentTask;
    const name = agent?.label ?? entry.tool.toolName;
    const status = agent?.state ?? entry.tool.status;
    const card = existing ?? node("div", "activity-entry tool-call");
    if (!existing) {
      const summary = node("button", "tool-badge");
      summary.type = "button";
      summary.setAttribute("aria-haspopup", "dialog");
      summary.setAttribute("aria-controls", toolDialog.id);
      summary.dataset.detailTrigger = "true";
      summary.append(node("strong", "tool-name"));
      card.append(summary);
      summary.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") showToolPreview(card); });
      summary.addEventListener("pointerleave", schedulePreviewHide);
      summary.addEventListener("focus", () => { if (summary.matches(":focus-visible")) showToolPreview(card); });
      summary.addEventListener("blur", schedulePreviewHide);
      summary.addEventListener("click", () => {
        if (!card.isConnected) return;
        const current = toolItems.get(card);
        const item = current.agentTask && current.launchTool
          ? { ...current.launchTool, agentTask: current.agentTask, revision: `${current.launchTool.revision}:task-${current.agentTask.version}` }
          : current;
        openTaskDialog(item, summary, current.key);
      });
    }
    toolItems.set(card, entry);
    card.dataset.sequence = String(entry.sequence);
    card.dataset.entryKey = entry.key;
    card.classList.toggle("subagent-task", Boolean(agent));
    if (agent) {
      card.dataset.agentId = agent.id ?? "";
      card.dataset.agentStatus = agent.state;
      delete card.dataset.toolCallId;
      delete card.dataset.toolStatus;
    } else {
      card.dataset.toolCallId = entry.tool.toolCallId;
      card.dataset.toolStatus = entry.tool.status;
      delete card.dataset.agentId;
      delete card.dataset.agentStatus;
    }
    card.dataset.toolColor = toolColor(agent ? "task" : safe(name));
    const badge = card.querySelector(".tool-badge");
    card.querySelector(".tool-name").textContent = safe(name);
    badge.setAttribute("aria-label", `${safe(name)}, ${safe(status)}${agent ? ". Task details" : entry.ownerAgent ? `, ${safe(entry.ownerAgent.label)}` : ""}`);
    badge.setAttribute("aria-expanded", String(toolDialog.open && detailOriginKey === entry.key));
    if (previewCard === card) refreshToolPreview();
    return card;
  }

  function openTaskDialog(entry, opener, originKey) {
    hideToolPreview();
    detailOpener?.setAttribute("aria-expanded", "false");
    detailOpener = opener;
    detailOriginKey = originKey;
    detailSelection = entry;
    detailRevision = null;
    resetFieldExpansion();
    dialogBody.replaceChildren();
    updateToolDialog(entry);
    if (!toolDialog.open) toolDialog.showModal();
    opener.setAttribute("aria-expanded", "true");
    dialogClose.focus();
    onToolOpen?.(entry);
  }

  function resetFieldExpansion() {
    expandedField = null;
    normalDetailScrollTop = 0;
    dialogRestore.hidden = true;
    dialogFind.hidden = true;
    resetFieldFind();
    toolDialog.classList.remove("is-field-expanded", "is-field-waiting");
  }

  function updateFieldExpansion() {
    const sections = [...dialogBody.querySelectorAll(".tool-field")];
    const wasExpanded = expandedField !== null;
    const hadControlFocus = document.activeElement === dialogRestore || dialogFind.contains(document.activeElement);
    if (expandedField && !detailSelection?.tool) expandedField = null;
    const missing = Boolean(expandedField && !sections.some((section) => section.dataset.toolField === expandedField));
    toolDialog.classList.toggle("is-field-expanded", expandedField !== null);
    toolDialog.classList.toggle("is-field-waiting", missing);
    dialogRestore.hidden = expandedField === null;
    dialogFind.hidden = expandedField === null;
    for (const section of sections) section.classList.toggle("is-expanded", section.dataset.toolField === expandedField);
    const note = dialogBody.querySelector(".tool-reading-note");
    if (note) {
      note.hidden = !missing;
      note.textContent = !missing ? "" : detailSelection.tool.detailLoading
        ? `Loading recorded ${expandedField}…` : `No recorded ${expandedField} is available.`;
    }
    if (expandedField) {
      findInput.placeholder = `Find in ${expandedField}`;
      findInput.setAttribute("aria-label", `Find in ${expandedField}`);
      findPrevious.setAttribute("aria-label", `Previous match in ${expandedField}`);
      findNext.setAttribute("aria-label", `Next match in ${expandedField}`);
      updateFieldFind();
    } else resetFieldFind();
    if (wasExpanded && expandedField === null && hadControlFocus) dialogClose.focus({ preventScroll: true });
  }

  function resetFieldFind() {
    const pre = fieldFind.pre;
    if (pre?.isConnected && fieldFind.mark?.parentElement === pre) {
      const top = pre.scrollTop;
      pre.textContent = pre.textContent;
      if (pre.scrollTop !== top) pre.scrollTop = top;
    }
    findInput.value = "";
    findCount.textContent = "";
    findCount.hidden = true;
    findPrevious.disabled = findNext.disabled = true;
    fieldFind = { pre: null, text: null, query: null, matches: [], index: -1, renderedIndex: -1, mark: null };
  }

  function updateFieldFind(scroll = false) {
    if (!expandedField) return;
    const pre = dialogBody.querySelector(".tool-field.is-expanded pre");
    if (!pre) {
      findCount.hidden = true;
      findCount.textContent = "";
      findPrevious.disabled = findNext.disabled = true;
      fieldFind = { ...fieldFind, pre: null, text: null, query: null, matches: [], renderedIndex: -1, mark: null };
      return;
    }
    const text = pre.textContent;
    const query = findInput.value;
    const reveal = scroll || (pre !== fieldFind.pre && Boolean(query));
    const changed = pre !== fieldFind.pre || text !== fieldFind.text || query !== fieldFind.query;
    if (changed) {
      fieldFind.matches = findLiteralMatches(text, query);
      fieldFind.pre = pre;
      fieldFind.text = text;
      fieldFind.query = query;
    }
    fieldFind.index = fieldFind.matches.length ? Math.max(0, Math.min(fieldFind.index, fieldFind.matches.length - 1)) : -1;
    const match = fieldFind.matches[fieldFind.index];
    findCount.hidden = !query;
    findCount.textContent = !query ? "" : match ? `${fieldFind.index + 1} / ${fieldFind.matches.length}` : "No matches";
    findPrevious.disabled = findNext.disabled = !match;
    if (changed || fieldFind.renderedIndex !== fieldFind.index) {
      const top = pre.scrollTop;
      if (match) {
        const mark = document.createElement("mark");
        mark.className = "tool-find-match";
        mark.textContent = text.slice(match.start, match.end);
        pre.replaceChildren(document.createTextNode(text.slice(0, match.start)), mark, document.createTextNode(text.slice(match.end)));
        fieldFind.mark = mark;
      } else {
        if (pre.querySelector(".tool-find-match")) pre.textContent = text;
        fieldFind.mark = null;
      }
      if (pre.scrollTop !== top) pre.scrollTop = top;
      fieldFind.renderedIndex = fieldFind.index;
    }
    if (reveal && fieldFind.mark) {
      const bounds = fieldFind.mark.getBoundingClientRect();
      const viewport = pre.getBoundingClientRect();
      const top = Math.max(0, pre.scrollTop + bounds.top - viewport.top - (pre.clientHeight - bounds.height) / 2);
      if (Math.abs(pre.scrollTop - top) > 1) pre.scrollTop = top;
    }
  }

  function moveFieldFind(direction) {
    if (!expandedField || !fieldFind.matches.length) return;
    fieldFind.index = (fieldFind.index + direction + fieldFind.matches.length) % fieldFind.matches.length;
    updateFieldFind(true);
  }

  function expandField(section) {
    if (expandedField || !toolDialog.open || !dialogBody.contains(section)) return;
    const pre = section.querySelector("pre");
    const top = pre.scrollTop;
    normalDetailScrollTop = dialogBody.scrollTop;
    expandedField = section.dataset.toolField;
    updateFieldExpansion();
    pre.scrollTop = top;
    dialogRestore.focus({ preventScroll: true });
  }

  function showAllFields() {
    if (!expandedField) return;
    const section = dialogBody.querySelector(".tool-field.is-expanded");
    const pre = section?.querySelector("pre");
    const top = pre?.scrollTop ?? 0;
    expandedField = null;
    updateFieldExpansion();
    dialogBody.scrollTop = normalDetailScrollTop;
    if (pre) pre.scrollTop = top;
    (section?.querySelector(".tool-field-expand") ?? dialogClose).focus({ preventScroll: true });
  }

  function agentDetails(entry) {
    const profiles = entry.agentTask ? [entry.agentTask] : entry.spawnedAgents?.length ? entry.spawnedAgents : entry.ownerAgent ? [entry.ownerAgent] : [];
    let section = dialogBody.querySelector(".agent-details");
    if (!profiles.length) { section?.remove(); return; }
    if (!section) { section = node("section", "agent-details"); dialogBody.prepend(section); }
    section.replaceChildren(...profiles.map((agent) => {
      const block = node("div", "agent-detail");
      const heading = node("div", "agent-detail-heading");
      heading.append(node("strong", "", entry.agentTask ? "Subagent task" : agent.label), node("span", `badge${agent.state === "Working" ? " active" : ""}`, agent.state));
      block.append(heading);
      if (agent.description) block.append(node("p", "field-help", agent.description));
      const fields = [
        ["Agent", agent.id || "Unknown"], ["Type", agent.agentType], ["Parent agent", agent.parentId], ["Launch call", agent.toolCallId],
        ["Model", agent.model], ["Mode", agent.executionMode], ["Context", agent.contextTier], ["Reasoning effort", agent.reasoningEffort],
        ["Conversation", typeof agent.multiTurn === "boolean" ? agent.multiTurn ? "Multi-turn" : "Single-turn" : undefined],
        ["Resumable", typeof agent.resumable === "boolean" ? agent.resumable ? "Yes" : "No" : undefined],
        ["Started", agent.startedAt], ["Finished", agent.endedAt],
      ];
      const metadata = node("dl", "agent-metadata");
      for (const [label, value] of fields) if (value) metadata.append(node("dt", "", label), node("dd", "", value));
      block.append(metadata);
      if (agent.error) block.append(node("pre", "tool-identifiers", agent.error));
      return block;
    }));
  }

  function updateToolDialog(entry) {
    if (!detailSelection || detailSelection.key !== entry.key || detailRevision === entry.revision) return;
    detailSelection = entry;
    detailRevision = entry.revision;
    dialogTitle.textContent = safe(entry.agentTask?.label ?? entry.tool?.toolName ?? "Task details");
    if (entry.tool) toolDialog.dataset.toolCallId = entry.tool.toolCallId;
    else delete toolDialog.dataset.toolCallId;
    if (entry.agentTask?.id) toolDialog.dataset.agentId = entry.agentTask.id;
    else delete toolDialog.dataset.agentId;
    toolItems.set(dialogBody, entry);
    agentDetails(entry);
    if (entry.tool) {
      dialogBody.querySelector(".agent-invocation-note")?.remove();
      toolBody(dialogBody, entry.tool);
    }
    else {
      dialogBody.querySelector(".tool-body")?.remove();
      if (entry.agentTask?.toolCallId && !dialogBody.querySelector(".agent-invocation-note")) {
        dialogBody.append(node("p", "field-help agent-invocation-note", "The launch call could not be matched unambiguously in this view. Recorded subagent metadata is shown above."));
      }
    }
    updateFieldExpansion();
  }

  function clearToolDialog() {
    const key = detailOriginKey ?? detailSelection?.key;
    detailOpener?.setAttribute("aria-expanded", "false");
    const current = key ? document.querySelector(`[data-entry-key="${CSS.escape(key)}"] [data-detail-trigger]`) : null;
    current?.setAttribute("aria-expanded", "false");
    detailSelection = null;
    detailRevision = null;
    detailOriginKey = null;
    resetFieldExpansion();
    dialogTitle.textContent = "Task details";
    dialogBody.replaceChildren();
    toolItems.delete(dialogBody);
    delete toolDialog.dataset.toolCallId;
    delete toolDialog.dataset.agentId;
    onToolClose?.();
    return current;
  }

  function closeToolDialog(restoreFocus = true) {
    const current = clearToolDialog();
    if (toolDialog.open) toolDialog.close();
    const target = current ?? detailOpener;
    detailOpener = null;
    if (restoreFocus) {
      if (target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true });
      else {
        const events = document.getElementById("events");
        if (events?.getClientRects().length) events.focus({ preventScroll: true });
      }
    }
  }

  function toolBody(card, tool) {
    let body = card.querySelector(".tool-body");
    if (!body) {
      body = node("div", "tool-body");
      const heading = node("div", "tool-detail-heading");
      heading.append(node("span", "tool-detail-label", "Tool call"), node("span", "tool-status"), node("span", "tool-duration"));
      const readingNote = node("p", "field-help tool-reading-note");
      readingNote.hidden = true;
      readingNote.setAttribute("role", "status");
      body.append(heading, readingNote, node("div", "tool-fields"), node("p", "tool-capture-note"));
      const metadata = node("details", "tool-metadata");
      metadata.append(node("summary", "", "Call details"), node("pre", "tool-identifiers"));
      body.append(metadata);
      card.append(body);
    }
    body.querySelector(".tool-status").textContent = tool.status;
    const duration = body.querySelector(".tool-duration");
    duration.textContent = formatDuration(tool.durationMs);
    duration.hidden = !duration.textContent;
    const fields = body.querySelector(".tool-fields");
    let fieldPosition = 0;
    for (const [field, title] of [["arguments", "Arguments"], ["output", "Output"], ["error", "Error"]]) {
      let section = fields.querySelector(`[data-tool-field="${field}"]`);
      if (tool[field] === undefined) { section?.remove(); continue; }
      if (!section) {
        section = node("section", "tool-field");
        section.dataset.toolField = field;
        const heading = node("div", "tool-field-heading");
        const expand = node("button", "button text-button compact tool-field-expand", "Expand");
        expand.type = "button";
        expand.setAttribute("aria-label", `Expand ${field}`);
        expand.addEventListener("click", () => expandField(section));
        const button = node("button", "button text-button compact tool-field-copy", "Copy");
        button.type = "button";
        button.setAttribute("aria-label", `Copy ${field}`);
        const save = node("button", "button text-button compact tool-field-save", "Save");
        save.type = "button";
        save.setAttribute("aria-label", `Save ${field} as text`);
        save.title = "Download the displayed field as a text file";
        const pre = node("pre");
        pre.tabIndex = 0;
        pre.setAttribute("aria-label", `${title} content`);
        const feedback = node("p", "field-help tool-copy-feedback");
        feedback.setAttribute("role", "status");
        feedback.hidden = true;
        button.addEventListener("click", () => {
          const displayed = pre.textContent;
          feedback.hidden = true;
          feedback.textContent = "";
          void copy(displayed, `${title} copied`, (message) => {
            if (!section.isConnected || pre.textContent !== displayed) return;
            feedback.textContent = message;
            feedback.hidden = false;
          });
        });
        save.addEventListener("click", () => {
          if (!toolDialog.open || expandedField !== field || !dialogBody.contains(section)) return;
          const text = pre.textContent;
          const link = node("a");
          link.hidden = true;
          let url;
          feedback.hidden = true;
          feedback.textContent = "";
          try {
            link.download = toolFieldFilename(toolDialog.dataset.toolCallId, field);
            url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
            link.href = url;
            section.append(link);
            link.click();
            feedback.textContent = `${title} download requested`;
            feedback.hidden = false;
          } catch (error) {
            if (!(error instanceof DOMException)) throw error;
            feedback.textContent = "The browser could not start the download. Use Copy to keep the text.";
            feedback.hidden = false;
          } finally {
            link.remove();
            // Let the browser take ownership before releasing the temporary blob URL.
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        });
        const actions = node("div", "tool-field-actions");
        actions.append(expand, save, button);
        heading.append(node("h4", "", title), node("span", "tool-field-meta", "0 lines"), actions);
        section.append(heading, feedback, pre);
      }
      const position = fields.children[fieldPosition++];
      if (position !== section) fields.insertBefore(section, position ?? null);
      const content = safe(tool[field]);
      const pre = section.querySelector("pre");
      if (pre.textContent !== content) {
        pre.textContent = content;
        const lines = content ? content.split("\n").length : 0;
        section.querySelector(".tool-field-meta").textContent = `${lines} ${lines === 1 ? "line" : "lines"}`;
        const feedback = section.querySelector(".tool-copy-feedback");
        feedback.hidden = true;
        feedback.textContent = "";
      }
    }
    const warnings = [];
    if (tool.detailLoading) warnings.push("Loading recorded tool details…");
    else if (tool.detailError) warnings.push(tool.detailError);
    else if (tool.arguments === undefined && tool.output === undefined && tool.error === undefined) {
      warnings.push(tool.detailsCaptured === false ? "Detailed capture was disabled for this call." : "No input or output details were recorded for this call.");
    }
    if (tool.detailsTruncated) warnings.push("Details were truncated at the capture limit.");
    if (tool.detailsRedacted) warnings.push("Sensitive values were redacted.");
    const note = body.querySelector(".tool-capture-note");
    note.textContent = warnings.join(" ");
    note.hidden = warnings.length === 0;
    let retry = body.querySelector(".tool-detail-retry");
    if (tool.detailError && onToolOpen) {
      if (!retry) {
        retry = node("button", "button text-button compact tool-detail-retry", "Retry details");
        retry.type = "button";
        retry.addEventListener("click", () => onToolOpen(toolItems.get(card), true));
        body.insertBefore(retry, body.querySelector(".tool-metadata"));
      }
    } else retry?.remove();
    const identifiers = [
      ["Call ID", tool.toolCallId], ["Parent call", tool.parentToolCallId],
      ["Agent", tool.agentId], ["MCP server", tool.mcpServerName], ["MCP tool", tool.mcpToolName],
      ["Started", tool.startedAt], ["Finished", tool.endedAt],
    ].filter(([, value]) => value !== undefined).map(([label, value]) => `${label}: ${safe(value)}`).join("\n");
    body.querySelector(".tool-identifiers").textContent = identifiers;
  }

  function event(entry, existing) {
    if (entry.speakerHeader) return senderEvent(entry, existing);
    if (entry.agentTask || entry.tool) return taskEvent(entry, existing);
    const { event: data, sequence } = entry;
    const category = eventCategory(data);
    if (category === "activity") {
      const time = node("time", "", new Date(data.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
      time.dateTime = data.timestamp;
      time.title = `${data.timestamp} · Event ${sequence}`;
      const permission = /permission|user_input/.test(data.type);
      const lifecycle = lifecycleEvent(data);
      const failed = lifecycle?.quiet === false || /error|failure/.test(data.type) || data.data.success === false;
      const details = node("details", `activity-entry${permission ? " permission" : failed ? " error" : ""}`);
      details.dataset.sequence = String(sequence);
      const summary = node("summary");
      const tool = data.data.toolName ?? data.data.tool_name;
      const label = permission ? "Needs local handling" : lifecycle?.label ?? (tool ? `${tool} ${data.type.endsWith("_complete") ? "finished" : "started"}` : data.type);
      summary.append(node("span", "", label), time);
      const fields = ["toolName", "toolCallId", "success", "status", "message", "errorType", "kind", "requestId", "permissionRequest", "aborted", "shutdownType", "errorReason", "title"];
      const description = permission ? "Respond in the local Copilot terminal. Remote permission approval is not enabled." :
        fields.filter((key) => data.data[key] !== undefined).map((key) => `${key}: ${safe(data.data[key])}`).join("\n") || "No additional event metadata.";
      details.append(summary, node("pre", "", description));
      details.dataset.entryKey = entry.key;
      return details;
    }
    const assistant = data.type === "assistant.message";
    const article = existing ?? node("article", `event ${assistant ? "assistant" : entry.isUserMessage ? "user" : "agent-message"}`);
    article.dataset.sequence = String(sequence);
    article.dataset.entryKey = entry.key;
    article.dataset.speaker = assistant ? data.data.agentId ? "subagent" : "copilot" : entry.isUserMessage ? "user" : "agent";
    if (entry.isUserMessage) article.dataset.userMessage = "true";
    article.classList.toggle("user-anchor-active", entry.activeAnchor === true);
    const agent = entry.ownerAgent;
    const agentDescription = agent?.description ?? (typeof data.data.agentDescription === "string" ? data.data.agentDescription : null);
    const content = safe(entry.messageText ?? messageText(data.data));
    const showHeader = !assistant || entry.showAssistantHeader !== false;
    speakerHeader(article, entry, showHeader);
    article.classList.toggle("continuation", !showHeader);
    article.title = data.timestamp;
    article.querySelector(":scope > .subagent-context")?.remove();
    if (agentDescription && !agent?.toolCallId && (!assistant || entry.showAssistantHeader !== false)) {
      article.querySelector(":scope > .event-header")?.after(node("p", "subagent-context", agentDescription));
    }
    article.querySelector(":scope > .message-load-note")?.remove();
    article.querySelector(":scope > .message-detail-retry")?.remove();
    const readState = messageReadState(entry, content.length);
    if (readState) {
      const note = node("p", "field-help message-load-note", readState.message);
      note.dataset.state = readState.state;
      article.append(note);
      if (readState.retry && onMessageRetry) {
        const retry = node("button", "button text-button compact message-detail-retry", "Retry message");
        retry.type = "button";
        retry.onclick = () => onMessageRetry(entry);
        article.append(retry);
      }
    }
    const previousContent = renderedContents.get(article);
    if (existing && previousContent === content) return article;
    article.querySelector(":scope > .markdown, :scope > .event-content")?.remove();
    if (assistant) {
      const body = node("div", "markdown");
      body.append(markdown(content));
      article.insertBefore(body, article.querySelector(".message-load-note"));
    } else {
      article.insertBefore(node("pre", "event-content", content), article.querySelector(".message-load-note"));
    }
    renderedContents.set(article, content);
    return article;
  }
  function anchorElement(_item, element) {
    return element.querySelector(":scope > .event-content, :scope > .markdown");
  }
  function lifecycleEntry({ event }) {
    const info = lifecycleEvent(event);
    if (!info) throw new Error("Unsupported lifecycle event");
    const row = node("li", "session-activity-item");
    const heading = node("div", "session-activity-heading");
    const date = new Date(event.timestamp);
    const time = node("time", "", Number.isFinite(date.valueOf()) ? senderTime.format(date) : "Time unavailable");
    time.dateTime = time.title = event.timestamp;
    heading.append(node("strong", "", info.label), time);
    row.append(heading);
    if (info.detail) row.append(node("p", "field-help", info.detail));
    return row;
  }
  return { node, safe, copy, event, anchorElement, lifecycleEntry, hideToolPreview, toolWidth, clearToolMeasurements, updateToolDialog, closeToolDialog, selectedTool: () => detailSelection };
}
