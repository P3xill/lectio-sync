import type browser from "webextension-polyfill";
import { formatDisplayDateTime } from "../core/date";
import { CALENDAR_COLOR_OPTIONS, MAX_CHECK_INTERVAL_MINUTES, MIN_CHECK_INTERVAL_MINUTES } from "../core/settings";
import { DEFAULT_STATE, type ExtensionState, type RuntimeMessage, type RuntimeResponse, type SyncSettings, type LectioCandidate, type RepairPreview, type SyncSummary } from "../core/types";
import "./styles.css";

type View = "main" | "settings" | "details" | "identity" | "repair";
type PopupState = ExtensionState & { lectioCandidate?: LectioCandidate };
let repairPreview: RepairPreview | undefined;
type Theme = "system" | "light" | "dark";
interface UiPreferences { theme: Theme; confirmedLectioAt?: string }
const UI_KEY = "lectioSyncPopupPreferencesV1";
const root = document.querySelector<HTMLDivElement>("#app")!;
let state: PopupState = structuredClone(DEFAULT_STATE);
let view: View = "main";
let preferences: UiPreferences = { theme: "system" };
let browserApi: typeof browser | undefined;
let busy = false;
let calendarConnectionPending = false;
let progressTimer: ReturnType<typeof setTimeout> | undefined;
let transientMessage = "";
let transientIsError = false;
let settingsDraft: SyncSettings | undefined;
let showUnsavedPrompt = false;
let existingCalendarIdDraft = "";
let focusAfterRender: string | undefined;
let returnFocus = '[data-focus-key="settings"]';
const isSafari = __TARGET_BROWSER__ === "safari";
const calendarLabel = isSafari ? "Google via Apple Kalender" : "Google Kalender";
const connectLabel = isSafari ? "Forbind Apple Kalender" : "Forbind Google Kalender";
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const isPreview = () => ["http:", "https:"].includes(location.protocol);

function applyTheme(): void {
  document.documentElement.dataset.theme = preferences.theme === "system"
    ? systemTheme.matches ? "dark" : "light" : preferences.theme;
}
systemTheme.addEventListener("change", () => { if (preferences.theme === "system") applyTheme(); });

async function savePreferences(): Promise<void> {
  if (isPreview()) localStorage.setItem(UI_KEY, JSON.stringify(preferences));
  else {
    browserApi ??= (await import("webextension-polyfill")).default;
    await browserApi.storage.local.set({ [UI_KEY]: preferences });
  }
}

function previewState(): PopupState {
  const mode = new URLSearchParams(location.search).get("preview") ?? "setup";
  const now = new Date().toISOString();
  const next: PopupState = structuredClone(DEFAULT_STATE);
  if (mode === "setup") return next;
  next.lectioAccount = { schoolId: "23", studentId: "42", schoolName: "Rysensteen Gymnasium", bindingVersion: 1, connectedAt: now };
  if (mode === "connected" || mode === "calendar" || mode === "google-connecting") {
    if (mode === "calendar") preferences.confirmedLectioAt = now;
    calendarConnectionPending = mode === "google-connecting";
    return next;
  }
  next.googleCalendarId = "preview-calendar";
  next.googleCalendarName = "Lectio";
  next.status = mode === "ready" ? "ready" : "healthy";
  if (mode !== "ready") next.lastSuccessAt = now;
  next.nextSyncAt = new Date(Date.now() + 8 * 60_000).toISOString();
  if (mode === "settings") view = "settings";
  if (mode === "repair") {
    view = "repair";
    repairPreview = { token: "preview-repair", from: now, through: new Date(Date.now() + 604800000).toISOString(), accountLabel: "Rysensteen Gymnasium",
      changes: [{ kind: "update", title: "Matematik", start: now, previousTitle: "Tidligere modul", previousStart: now }], unchanged: 24 };
  }
  if (mode === "identity") { next.lectioCandidate = { schoolId: "23", studentId: "42", schoolName: "Rysensteen Gymnasium", token: "preview-identity" }; next.lectioAccount = undefined; }
  if (mode === "legacy") next.lectioAccount!.bindingVersion = undefined;
  if (mode === "syncing") next.status = "syncing";
  if (mode === "expired") next.status = "lectio_expired";
  if (mode === "error" || mode === "partial-error") {
    next.status = "safe_error";
    next.lastError = { code: "LECTIO_UNEXPECTED_PAGE", message: "Lectio returned an unexpected page.", occurredAt: now,
      technicalDetail: "Schedule markers were not found.", calendarMayHaveChanged: mode === "partial-error" };
  }
  if (mode === "google-disconnected") {
    next.status = "google_disconnected";
    next.lastError = { code: "GOOGLE_AUTH_REQUIRED", message: "Google Calendar access needs to be reconnected.", occurredAt: now };
  }
  return next;
}

async function send<T = unknown>(message: RuntimeMessage): Promise<T> {
  if (isPreview()) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (message.type === "START_LECTIO_SETUP") {
      state.lectioAccount ??= { schoolId: "23", studentId: "42", schoolName: "Rysensteen Gymnasium", bindingVersion: 1, connectedAt: new Date().toISOString() };
    }
    if (message.type === "CONNECT_GOOGLE") {
      state = { ...state, googleCalendarId: "preview-calendar", googleCalendarName: "Lectio", status: "ready", lastError: undefined };
    }
    if (message.type === "CONFIRM_LECTIO_ACCOUNT" && state.lectioCandidate?.token === message.token) {
      state.lectioAccount = { schoolId: state.lectioCandidate.schoolId, studentId: state.lectioCandidate.studentId ?? "42", schoolName: state.lectioCandidate.schoolName, bindingVersion: 1, connectedAt: new Date().toISOString() };
      state.lectioCandidate = undefined;
    }
    if (message.type === "CANCEL_LECTIO_CONFIRMATION") state.lectioCandidate = undefined;
    if (message.type === "PREVIEW_REPAIR") return { token: "preview-repair", from: new Date().toISOString(), through: new Date(Date.now() + 604800000).toISOString(), accountLabel: "Rysensteen Gymnasium", changes: [], unchanged: 24 } as T;
    if (message.type === "APPLY_REPAIR") return { inserted: 0, updated: 1, deleted: 0, unchanged: 24, fetched: 25, completedAt: new Date().toISOString() } as T;
    if (message.type === "UPDATE_SETTINGS") state = { ...state, settings: { ...state.settings, ...message.settings } };
    if (message.type === "SYNC_NOW" || message.type === "CHECK_LECTIO") {
      state = { ...state, status: "healthy", lastSuccessAt: new Date().toISOString(), lastError: undefined };
    }
    return structuredClone(state) as T;
  }
  browserApi ??= (await import("webextension-polyfill")).default;
  if (message.type === "CONNECT_GOOGLE") { calendarConnectionPending = true; render(); }
  let response: RuntimeResponse<T>;
  try { response = await browserApi.runtime.sendMessage(message) as RuntimeResponse<T>; }
  finally { if (message.type === "CONNECT_GOOGLE") calendarConnectionPending = false; }
  if (!response.ok) throw response.error ?? new Error("Handlingen kunne ikke gennemføres.");
  if (message.type === "GET_POPUP_STATE") {
    calendarConnectionPending = Boolean((response.data as ExtensionState & { calendarConnectionPending?: boolean })?.calendarConnectionPending);
  }
  return response.data as T;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, options: { className?: string; text?: string; attrs?: Record<string, string> } = {}, ...children: Array<Node | undefined>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (options.className) el.className = options.className;
  if (options.text !== undefined) el.textContent = options.text;
  for (const [key, value] of Object.entries(options.attrs ?? {})) el.setAttribute(key, value);
  el.append(...children.filter((child): child is Node => Boolean(child)));
  return el;
}
function title(text: string): HTMLHeadingElement { return node("h1", { text }); }
function dirtySettings(): boolean { return Boolean(settingsDraft && JSON.stringify(settingsDraft) !== JSON.stringify(state.settings)); }
function setView(next: View, focus = "h1"): void {
  view = next;
  if (next !== "settings") { settingsDraft = undefined; showUnsavedPrompt = false; }
  focusAfterRender = focus;
  transientMessage = "";
}
function openSettings(): void {
  returnFocus = '[data-focus-key="settings"]';
  settingsDraft = { ...state.settings };
  setView("settings");
}
function header(back = false): HTMLElement {
  const brand = node("span", { className: "brand", text: "Lectio Sync" });
  if (!back) return node("header", { className: "app-header" }, brand);
  const button = node("button", { className: "back-button", text: "← Tilbage", attrs: { type: "button" } });
  button.disabled = busy;
  button.addEventListener("click", () => {
    if (view === "identity") {
      void perform(async () => { state = await send<PopupState>({ type: "CANCEL_LECTIO_CONFIRMATION" }); setView("main"); });
      return;
    }
    if (view === "settings" && dirtySettings()) { showUnsavedPrompt = true; render(); root.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView({ block: "nearest" }); }
    else { setView("main", returnFocus); render(); }
  });
  return node("header", { className: "app-header" }, brand, button);
}
function button(label: string, style: string, handler: () => void | Promise<void>): HTMLButtonElement {
  const el = node("button", { className: style, text: label, attrs: { type: "button" } });
  el.disabled = busy;
  el.addEventListener("click", () => void perform(handler));
  return el;
}
async function perform(handler: () => void | Promise<void>): Promise<void> {
  if (busy) return;
  busy = true; transientMessage = ""; transientIsError = false; render();
  try { await handler(); }
  catch (error) {
    transientMessage = typeof error === "object" && error && "message" in error ? String(error.message) : "Handlingen kunne ikke gennemføres.";
    transientIsError = true;
  } finally { busy = false; render(); }
}
function transient(): HTMLElement | undefined {
  return transientMessage ? node("p", { className: `transient${transientIsError ? " error" : ""}`, text: transientMessage, attrs: { role: transientIsError ? "alert" : "status" } }) : undefined;
}
function shell(className: string, ...children: Array<Node | undefined>): HTMLElement {
  const recoveryForm = node("form", { attrs: { id: "calendar-recovery", hidden: "" } });
  recoveryForm.addEventListener("submit", event => event.preventDefault());
  return node("div", { className: "popup-shell" }, header(view !== "main"), node("main", { className: `content ${className}` }, ...children, transient()), recoveryForm);
}
function successMark(): HTMLElement { return node("div", { className: "success-mark", text: "✓", attrs: { "aria-hidden": "true" } }); }
function appleNote(): HTMLElement {
  return node("details", { className: "apple-note" }, node("summary", { text: "Bruger du Apple Kalender?" }), node("p", { text: "Tilføj den samme Google-konto i Apple Kalender på dine enheder. Kalenderen gemmes i Google, ikke i iCloud." }));
}
async function sync(type: "SYNC_NOW" | "CHECK_LECTIO" = "SYNC_NOW"): Promise<void> {
  try { await send({ type }); }
  finally { state = await send<PopupState>({ type: "GET_POPUP_STATE" }); }
}
function connections(): HTMLElement {
  const row = (label: string, connected: boolean, detail?: string) => node("tr", {},
    node("td", {}, node("span", { text: label }), detail ? node("span", { className: "connection-detail", text: detail }) : undefined),
    node("td", { className: connected ? "connected" : "", text: connected ? "Forbundet ✓" : "Ikke forbundet" }));
  return node("div", { className: "connections" }, node("table", { attrs: { "aria-label": "Dine forbindelser" } }, node("tbody", {},
    row("Lectio", Boolean(state.lectioAccount), state.lectioAccount?.schoolName), row(calendarLabel, Boolean(state.googleCalendarId)))));
}
function setupView(): HTMLElement {
  const steps = node("ol", { className: "setup-steps", attrs: { "aria-label": "Sådan kommer du i gang" } });
  ["Log ind på Lectio", "Åbn dit eget Skema", "Forbind din kalender"].forEach((text, index) => steps.append(node("li", {}, node("span", { className: "step-number", text: String(index + 1), attrs: { "aria-hidden": "true" } }), node("span", { text }))));
  const heading = title("Dit skema."); heading.append(node("br"), document.createTextNode("I din kalender."));
  return shell("setup-content", heading, steps, node("div", { className: "bottom-action" }, button("Åbn Lectio →", "primary", async () => {
    state = await send<PopupState>({ type: "START_LECTIO_SETUP" });
    if (!state.lectioAccount) transientMessage = "Log ind på Lectio, åbn dit eget Skema, og vend tilbage hertil.";
  })), appleNote());
}
function lectioConnectedView(): HTMLElement {
  return shell("success-content lectio-connected", successMark(), title("Lectio er forbundet"), node("div", { className: "bottom-action" }, button("Fortsæt →", "primary", async () => {
    preferences.confirmedLectioAt = state.lectioAccount?.connectedAt;
    await savePreferences(); focusAfterRender = "h1";
  })));
}
function calendarView(firstSync: boolean): HTMLElement {
  return shell(`connection-content${firstSync ? " ready-content" : ""}`, title(firstSync ? "Alt er forbundet." : "Forbind din kalender"), connections(),
    node("div", { className: "bottom-action" }, button(firstSync ? (busy ? "Synkroniserer…" : "Synkroniser mit skema →") : `${connectLabel} →`, "primary", async () => {
      if (firstSync) await sync();
      else state = await send<PopupState>({ type: "CONNECT_GOOGLE" });
      focusAfterRender = "h1";
    })), !firstSync ? appleNote() : undefined);
}
function healthyView(): HTMLElement {
  const syncing = busy || state.status === "syncing";
  const action = button(syncing ? "Synkroniserer…" : "Synkroniser nu", "primary", () => sync());
  action.disabled = syncing;
  const settings = button("Indstillinger", "quiet", openSettings); settings.dataset.focusKey = "settings";
  return shell("success-content", successMark(), title(syncing ? "Synkroniserer…" : "Du er klar."), node("div", { className: "bottom-action" }, action), node("div", { className: "under" }, settings));
}
function recoveryView(expired: boolean): HTMLElement {
  if (expired) {
    const heading = title("Log ind på"); heading.append(node("br"), document.createTextNode("Lectio igen"));
    const step = (number: string, label: string, style: string, handler: () => Promise<void>) => {
      const el = button("", style, handler);
      el.append(node("span", { className: "step-index", text: number, attrs: { "aria-hidden": "true" } }), node("span", { text: label }), node("span", { className: "step-arrow", text: "→", attrs: { "aria-hidden": "true" } }));
      return el;
    };
    return shell("recovery-content", heading, node("div", { className: "recovery-actions" },
      step("1", "Åbn Lectio", "primary", async () => { state = await send<PopupState>({ type: "START_LECTIO_SETUP" }); }),
      step("2", "Tjek forbindelsen", "secondary", () => sync("CHECK_LECTIO"))));
  }
  const reconnect = state.status === "google_disconnected";
  const details = button("Vis detaljer", "secondary", () => { returnFocus = '[data-focus-key="details"]'; setView("details"); }); details.dataset.focusKey = "details";
  return shell("error-content", title(reconnect ? "Forbind kalenderen igen" : "Synkronisering er sat på pause"),
    node("p", { className: "safety-note", text: state.lastError?.calendarMayHaveChanged ? "En opdatering blev afbrudt. Prøv igen for at færdiggøre ændringerne." : "Dine kalenderaftaler er bevaret." }),
    node("div", { className: "bottom-action" }, button(reconnect ? connectLabel : "Prøv igen", "primary", async () => {
      if (reconnect) state = await send<PopupState>({ type: "CONNECT_GOOGLE" }); else await sync();
    }), details), existingCalendarRecovery());
}
function selectField(label: string, id: string, options: Array<[string, string]>, value: string) {
  const select = node("select", { attrs: { id, "aria-label": label } });
  for (const [key, text] of options) select.append(node("option", { text, attrs: { value: key } }));
  select.value = value;
  return { select, wrapper: node("label", { className: "field", attrs: { for: id } }, node("span", { text: label }), select) };
}
function checkbox(label: string, checked: boolean) {
  const input = node("input", { attrs: { type: "checkbox" } }); input.checked = checked;
  return { input, wrapper: node("label", { className: "field" }, node("span", { text: label }), input) };
}
function connectionDetails(): HTMLElement {
  const list = node("dl", { className: "metadata" });
  const add = (name: string, value: string) => list.append(node("dt", { text: name }), node("dd", { text: value }));
  add("Skole", state.lectioAccount?.schoolName ?? (state.lectioAccount ? "Forbundet" : "Ikke forbundet"));
  add("Kalender", state.googleCalendarId ? `${state.googleCalendarName ?? "Lectio"} · ${calendarLabel}` : "Ikke forbundet");
  add("Sidste tjek", state.lastSuccessAt ? formatDisplayDateTime(new Date(state.lastSuccessAt)) : "Ikke synkroniseret endnu");
  add("Næste tjek", state.nextSyncAt ? formatDisplayDateTime(new Date(state.nextSyncAt)) : "Sat på pause");
  return node("details", { className: "settings-details" }, node("summary", { text: "Forbindelser og seneste tjek" }), list,
    node("p", { text: "Automatiske tjek kræver, at browseren kører." }),
    button("Bekræft eller skift skema →", "quiet", () => { setView("identity"); }),
    button("Gennemgå kalenderrettelser", "quiet", async () => {
      repairPreview = await send<RepairPreview>({ type: "PREVIEW_REPAIR" }); setView("repair");
    }),
    button("Skift kalender →", "quiet", async () => {
      if (!state.lectioAccount) state = await send<PopupState>({ type: "START_LECTIO_SETUP" });
      else state = await send<PopupState>({ type: "CONNECT_GOOGLE" });
      setView("main");
    }), existingCalendarRecovery(), appleNote());
}
function settingsView(): HTMLElement {
  settingsDraft ??= { ...state.settings };
  const draft = settingsDraft;
  const form = node("form", { className: "settings-form" });
  const theme = selectField("Udseende", "theme", [["system", "Følg systemet"], ["light", "Lys"], ["dark", "Mørk"]], preferences.theme);
  theme.select.addEventListener("change", () => {
    preferences.theme = theme.select.value as Theme; applyTheme();
    void savePreferences().catch(() => { transientMessage = "Udseendet kunne ikke gemmes. Prøv igen."; transientIsError = true; render(); });
  });
  const interval = node("input", { attrs: { id: "interval", type: "number", min: String(MIN_CHECK_INTERVAL_MINUTES), max: String(MAX_CHECK_INTERVAL_MINUTES), step: "1", required: "", "aria-describedby": "interval-help" } }); interval.value = String(draft.intervalMinutes);
  const intervalWrapper = node("label", { className: "field", attrs: { for: "interval" } }, node("span", { text: "Tjek interval (min.)" }), interval);
  const cancellations = selectField("Aflyste timer", "cancellations", [["mark", "Markér som aflyst"], ["remove", "Fjern efter bekræftelse"]], draft.cancellationMode);
  const homework = checkbox("Medtag lektier", draft.includeHomework);
  const includeTitle = checkbox("Medtag titel", draft.includeTitle);
  const description = checkbox("Medtag beskrivelse", draft.includeDescription);
  const className = checkbox("Medtag hold", draft.includeClass);
  const teacher = checkbox("Medtag lærer", draft.includeTeacher);
  const colors = selectField("Kalenderfarve", "calendar-color", CALENDAR_COLOR_OPTIONS.map(option => [option.value, ({ Red: "Rød", Orange: "Orange", Yellow: "Gul", Green: "Grøn", Blue: "Blå", Purple: "Lilla", Brown: "Brun" })[option.name]]), draft.calendarColor);
  const updateDraft = () => {
    draft.intervalMinutes = Number(interval.value); draft.cancellationMode = cancellations.select.value as SyncSettings["cancellationMode"];
    draft.includeHomework = homework.input.checked; draft.includeTitle = includeTitle.input.checked;
    draft.includeDescription = description.input.checked; draft.includeClass = className.input.checked; draft.includeTeacher = teacher.input.checked;
    draft.calendarColor = colors.select.value;
  };
  // Keep even an invalid in-progress numeric draft across a failed save or back action.
  form.addEventListener("input", updateDraft); form.addEventListener("change", updateDraft);
  const advanced = node("details", { className: "settings-details" }, node("summary", { text: "Flere indstillinger" }),
    node("p", { text: "Vælg, hvilke oplysninger der kopieres til Google Kalender." }), colors.wrapper, includeTitle.wrapper, description.wrapper, className.wrapper, teacher.wrapper,
    node("p", { attrs: { id: "interval-help" }, text: "Tjekinterval: et helt tal fra 5 til 1440 minutter. Aflyste timer fjernes først efter to bekræftede tjek." }));
  const save = () => {
    if (!form.reportValidity()) return;
    updateDraft();
    const settings = { ...draft };
    void perform(async () => { state = await send<PopupState>({ type: "UPDATE_SETTINGS", settings }); setView("main", returnFocus); });
  };
  const saveButton = node("button", { className: "primary", text: "Gem indstillinger", attrs: { type: "submit" } }); saveButton.disabled = busy;
  form.addEventListener("submit", event => { event.preventDefault(); save(); });
  form.append(theme.wrapper, intervalWrapper, cancellations.wrapper, homework.wrapper, connectionDetails(), advanced);
  if (showUnsavedPrompt) {
    const warning = node("div", { className: "unsaved-prompt", attrs: { role: "alert" } }, node("p", { text: "Du har ugemte ændringer." }));
    const keep = node("button", { className: "secondary", text: "Gem og gå tilbage", attrs: { type: "button" } }); keep.addEventListener("click", save);
    const discard = node("button", { className: "quiet", text: "Kassér ændringer", attrs: { type: "button" } }); discard.addEventListener("click", () => { setView("main", returnFocus); render(); });
    warning.append(keep, discard); form.append(warning);
  }
  form.append(node("div", { className: "bottom-action" }, saveButton));
  return shell("settings-content", title("Indstillinger"), form);
}
function existingCalendarRecovery(): HTMLElement | undefined {
  if (isSafari || !state.lectioAccount) return undefined;
  const form = node("div", { className: "calendar-recovery-form" });
  const input = node("input", { attrs: { id: "existing-calendar-id", form: "calendar-recovery", type: "text", maxlength: "512", autocomplete: "off", spellcheck: "false", required: "", pattern: "[a-zA-Z0-9._\\-]+@group\\.calendar\\.google\\.com", placeholder: "…@group.calendar.google.com" } });
  input.value = existingCalendarIdDraft;
  input.addEventListener("input", () => { existingCalendarIdDraft = input.value; });
  const use = node("button", { className: "secondary", text: "Brug denne kalender", attrs: { type: "button" } }); use.disabled = busy;
  use.addEventListener("click", () => {
    input.value = input.value.trim(); if (!input.reportValidity()) return;
    const calendarId = input.value; existingCalendarIdDraft = calendarId;
    void perform(async () => { state = await send<PopupState>({ type: "CONNECT_GOOGLE", calendarId }); existingCalendarIdDraft = ""; setView("main"); });
  });
  // Recovery is associated with its own form, never the settings form.
  input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); use.click(); } });
  const details = node("details", { className: "settings-details existing-calendar-recovery", attrs: existingCalendarIdDraft ? { open: "" } : {} }, node("summary", { text: "Brug en eksisterende Lectio-kalender" }), form);
  form.append(node("p", { text: "Kopiér kalender-id fra Google Kalender → Indstillinger → Lectio → Integrer kalender. Brug kun en kalender oprettet af Lectio Sync." }),
    node("label", { className: "stacked-field", attrs: { for: "existing-calendar-id" } }, node("span", { text: "Kalender-id" }), input), use);
  return details;
}
function accountLabel(account?: { schoolId: string; studentId?: string; teacherId?: string; schoolName?: string }): string {
  if (!account) return "Intet skema bekræftet";
  return `${account.schoolName ?? `Skole ${account.schoolId}`} · ${account.teacherId ? "Lærer" : "Elev"} ${account.teacherId ?? account.studentId}`;
}
function identityView(): HTMLElement {
  const candidate = state.lectioCandidate;
  return shell("identity-content", title("Bekræft dit skema"),
    node("p", { text: "Åbn dit eget Skema via Lectios menu, og kontrollér oplysningerne før du bekræfter." }),
    state.lectioAccount ? node("p", { text: `Nuværende: ${accountLabel(state.lectioAccount)}` }) : undefined,
    candidate ? node("p", { className: "identity-candidate", text: accountLabel(candidate), attrs: { role: "status" } }) : undefined,
    node("div", { className: "bottom-action" },
      candidate ? button("Brug dette skema", "primary", async () => {
        state = await send<PopupState>({ type: "CONFIRM_LECTIO_ACCOUNT", token: candidate.token });
        repairPreview = undefined; setView("main");
      }) : undefined,
      button(candidate ? "Tjek Lectio igen" : "Åbn Lectio og find mit skema", "secondary", async () => {
        state = await send<PopupState>({ type: "START_LECTIO_SETUP" });
        if (!state.lectioCandidate) transientMessage = "Åbn dit eget Skema, genindlæs siden, og åbn Lectio Sync igen.";
      })));
}
function repairView(): HTMLElement {
  const preview = repairPreview;
  const changes = node("div", { className: "repair-changes", attrs: { "aria-label": "Foreslåede kalenderrettelser" } });
  for (const change of preview?.changes ?? []) {
    changes.append(node("article", { className: "repair-change" },
      node("strong", { text: `${change.kind === "insert" ? "Tilføj" : change.kind === "update" ? "Ret" : "Fjern"}: ${change.title}` }),
      node("p", { text: change.start.replace("T", " ") }),
      change.kind === "update" ? node("p", { text: `Tidligere: ${change.previousTitle} · ${change.previousStart?.replace("T", " ")}` }) : undefined));
  }
  return shell("repair-content", title("Gennemgå rettelser"),
    node("p", { text: "Kun kalenderaftaler oprettet af Lectio Sync indgår. Kalenderen ændres først, når du anvender rettelserne." }),
    preview ? node("p", { text: `${preview.accountLabel} · ${formatDisplayDateTime(new Date(preview.from))} – ${formatDisplayDateTime(new Date(Date.parse(preview.through) - 1))}` }) : undefined,
    node("p", { text: preview ? `${preview.changes.length} foreslåede rettelser · ${preview.unchanged} korrekte moduler` : "Gennemgangen er udløbet. Tjek igen." }), changes,
    node("div", { className: "bottom-action" }, preview?.changes.length ? button("Anvend gennemgåede rettelser", "primary", async () => {
      try {
        const result = await send<SyncSummary>({ type: "APPLY_REPAIR", token: preview.token });
        state = await send<PopupState>({ type: "GET_POPUP_STATE" }); repairPreview = undefined; setView("main");
        transientMessage = `Rettelser gennemført: ${result.inserted} tilføjet, ${result.updated} rettet, ${result.deleted} fjernet.`;
      } catch (error) { repairPreview = undefined; throw error; }
    }) : undefined,
    button("Tjek igen", "secondary", async () => { repairPreview = await send<RepairPreview>({ type: "PREVIEW_REPAIR" }); })));
}
function detailsView(): HTMLElement {
  const error = state.lastError;
  const list = node("dl", { className: "metadata error-metadata" });
  for (const [key, value] of [["Version", isPreview() ? "Forhåndsvisning" : browserApi?.runtime.getManifest().version ?? "Ukendt"], ["Fejl", error?.code ?? "UNKNOWN"], ["Tidspunkt", error ? formatDisplayDateTime(new Date(error.occurredAt)) : "Ukendt"], ["Tekniske detaljer", error?.technicalDetail ?? error?.message ?? "Ingen detaljer."]]) list.append(node("dt", { text: key }), node("dd", { text: value }));
  return shell("details-content", title(error?.calendarMayHaveChanged ? "Opdatering afbrudt" : "Synkronisering stoppet"), list,
    button(error?.code === "GOOGLE_AUTH_REQUIRED" ? connectLabel : "Prøv igen", "primary", async () => {
      try { if (error?.code === "GOOGLE_AUTH_REQUIRED") state = await send<PopupState>({ type: "CONNECT_GOOGLE" }); else await sync(); }
      finally { state = await send<PopupState>({ type: "GET_POPUP_STATE" }); setView("main"); }
    }));
}
function pendingView(): HTMLElement {
  return shell("pending-content", title("Forbinder kalenderen…"), node("p", { text: isSafari ? "Afslut forbindelsen i Apple Kalender." : "Afslut Google-login i det åbnede vindue." }),
    node("p", { className: "status", text: "Venter på forbindelsen…", attrs: { role: "status" } }),
    node("details", { className: "settings-details" }, node("summary", { text: "Kan du ikke finde vinduet?" }), node("p", { text: isSafari ? "Afslut kalenderdialogen, og åbn Lectio Sync igen." : "Tjek dine andre browservinduer. Luk Google-login for at annullere og prøve igen." })));
}
function render(): void {
  let content: HTMLElement;
  if (calendarConnectionPending) content = pendingView();
  else if (view === "identity" || state.lectioCandidate || state.lectioAccount && state.lectioAccount.bindingVersion !== 1) content = identityView();
  else if (view === "repair") content = repairView();
  else if (view === "settings") content = settingsView();
  else if (view === "details") content = detailsView();
  else if (state.status === "lectio_expired") content = recoveryView(true);
  else if (state.status === "safe_error" || state.status === "google_disconnected") content = recoveryView(false);
  else if (!state.lectioAccount) content = setupView();
  else if (!state.googleCalendarId) content = preferences.confirmedLectioAt !== state.lectioAccount.connectedAt ? lectioConnectedView() : calendarView(false);
  else if (!state.lastSuccessAt && state.status !== "syncing") content = calendarView(true);
  else content = healthyView();
  root.replaceChildren(content);
  if (focusAfterRender) {
    const target = root.querySelector<HTMLElement>(focusAfterRender); focusAfterRender = undefined;
    if (target) { if (target.tagName === "H1") target.tabIndex = -1; target.focus({ preventScroll: true }); }
  }
  schedulePoll();
}
function schedulePoll(): void {
  if (progressTimer) clearTimeout(progressTimer);
  if (isPreview() || (!calendarConnectionPending && state.status !== "syncing")) return;
  progressTimer = setTimeout(() => {
    const wasConnecting = calendarConnectionPending;
    void send<PopupState>({ type: "GET_POPUP_STATE" }).then(next => {
      state = next; if (wasConnecting && !calendarConnectionPending) view = "main"; render();
    }).catch(() => { transientMessage = "Kunne ikke tjekke status. Luk og åbn Lectio Sync igen."; transientIsError = true; render(); });
  }, 1_000);
}
async function initialize(): Promise<void> {
  try {
    let stored: unknown;
    if (isPreview()) stored = JSON.parse(localStorage.getItem(UI_KEY) ?? "null");
    else { browserApi = (await import("webextension-polyfill")).default; stored = (await browserApi.storage.local.get(UI_KEY))[UI_KEY]; }
    if (stored && typeof stored === "object") {
      const prefs = stored as Record<string, unknown>;
      preferences = { theme: prefs.theme === "light" || prefs.theme === "dark" ? prefs.theme : "system",
        confirmedLectioAt: typeof prefs.confirmedLectioAt === "string" && prefs.confirmedLectioAt.length < 50 ? prefs.confirmedLectioAt : undefined };
    }
  } catch { /* An unreadable UI preference must never prevent loading the popup. */ }
  applyTheme();
  state = isPreview() ? previewState() : await send<PopupState>({ type: "GET_POPUP_STATE" });
  render();
}
void initialize().catch(error => { transientMessage = error instanceof Error ? error.message : "Lectio Sync kunne ikke indlæses. Prøv igen."; transientIsError = true; render(); });
