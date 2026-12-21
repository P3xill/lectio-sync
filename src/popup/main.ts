import { hasVerifiedLectioBinding, personalTimetableLabel } from "../core/account";
import type browser from "webextension-polyfill";
import { formatDisplayDateTime, skippedClockWeeksNotice } from "../core/date";
import { CALENDAR_COLOR_OPTIONS, MAX_CHECK_INTERVAL_MINUTES, MIN_CHECK_INTERVAL_MINUTES } from "../core/settings";
import { DEFAULT_STATE, type ExtensionState, type RuntimeMessage, type RuntimeResponse, type LectioCandidate, type RepairPreview, type SyncSummary } from "../core/types";
import "./styles.css";

type View = "main" | "settings" | "details" | "identity" | "repair";
type PopupState = ExtensionState & { lectioCandidate?: LectioCandidate; lectioSetupPending?: boolean };
type Theme = "system" | "light" | "dark";
const popupPreferencesKey = "lectioSyncPopupPreferencesV1";
let repairPreview: RepairPreview | undefined;
let theme: Theme = "system";

const appRoot = document.querySelector<HTMLDivElement>("#app");
if (!appRoot) throw new Error("Popup root is missing.");
const root: HTMLDivElement = appRoot;

let state: PopupState = DEFAULT_STATE;
let view: View = "main";
let busy = false;
let actionRevision = 0;
let transientMessage = "";
let transientIsError = false;
let existingCalendarIdDraft = "";
let browserApi: typeof browser | undefined;
let calendarConnectionPending = false;
let progressPollTimer: ReturnType<typeof setTimeout> | undefined;

const isSafari = __TARGET_BROWSER__ === "safari";
const calendarStatusLabel = isSafari ? "Google via Apple Kalender" : "Google Kalender";
const connectCalendarLabel = isSafari ? "Forbind Apple Kalender" : "Forbind Google Kalender";
const lectioSetupInstructions = "Log ind på Lectio, hvis du bliver bedt om det, og vælg Skema i Lectios menu.";
if (new URLSearchParams(location.search).get("setup") === "1") {
  document.documentElement.classList.add("setup-tab");
}
const settingsMenuFocusSelector = '[data-focus-key="settings-menu"]';
const detailsActionFocusSelector = '[data-focus-key="view-details"]';

let pendingFocusSelector: string | undefined;
let backFocusSelector = settingsMenuFocusSelector;

function isPreview(): boolean {
  return location.protocol === "http:" || location.protocol === "https:";
}

function applyTheme(next: Theme): void {
  theme = next;
  if (next === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;
}

async function loadTheme(): Promise<void> {
  const saved = isPreview()
    ? JSON.parse(localStorage.getItem(popupPreferencesKey) ?? "{}")
    : (await browserApi?.storage.local.get(popupPreferencesKey))?.[popupPreferencesKey];
  if (saved && typeof saved === "object" && "theme" in saved) {
    if (saved.theme === "light" || saved.theme === "dark") applyTheme(saved.theme);
  }
}

async function saveTheme(next: Theme): Promise<void> {
  if (isPreview()) {
    localStorage.setItem(popupPreferencesKey, JSON.stringify({ theme: next }));
    return;
  }
  const storage = browserApi?.storage.local;
  if (!storage) return;
  const saved = (await storage.get(popupPreferencesKey))[popupPreferencesKey];
  const preferences = saved && typeof saved === "object" ? saved : {};
  await storage.set({ [popupPreferencesKey]: { ...preferences, theme: next } });
}

function previewState(): ExtensionState {
  const preview = new URLSearchParams(location.search).get("preview") ?? "setup";
  const now = new Date();
  const connected = {
    lectioAccount: { schoolId: "23", studentId: "42", schoolName: "Rysensteen Gymnasium", connectedAt: now.toISOString(), bindingVersion: 1 as const, personalTimetable: true as const },
    googleCalendarId: "preview-calendar",
    googleCalendarName: "Lectio"
  };
  if (preview === "ready") {
    return { ...DEFAULT_STATE, ...connected, status: "ready" };
  }
  if (preview === "healthy") {
    return { ...DEFAULT_STATE, ...connected, status: "healthy", lastSuccessAt: now.toISOString(), nextSyncAt: new Date(now.getTime() + 8 * 60_000).toISOString() };
  }
  if (preview === "expired") {
    return { ...DEFAULT_STATE, ...connected, status: "lectio_expired", lastError: { code: "LECTIO_AUTH_REQUIRED", message: "Your Lectio login has expired.", occurredAt: now.toISOString() } };
  }
  if (preview === "error") {
    return { ...DEFAULT_STATE, ...connected, status: "safe_error", lastError: { code: "LECTIO_UNEXPECTED_PAGE", message: "Lectio returned an unexpected page.", occurredAt: now.toISOString(), technicalDetail: "Schedule markers were not found. Calendar writes were skipped." } };
  }
  if (preview === "google-disconnected") {
    return {
      ...DEFAULT_STATE,
      lectioAccount: connected.lectioAccount,
      status: "google_disconnected",
      lastError: { code: "GOOGLE_AUTH_REQUIRED", message: "Google Calendar access needs to be reconnected.", occurredAt: now.toISOString() }
    };
  }
  if (preview === "google-connecting") {
    calendarConnectionPending = true;
    return { ...DEFAULT_STATE, lectioAccount: connected.lectioAccount };
  }
  if (preview === "settings") {
    view = "settings";
    return { ...DEFAULT_STATE, ...connected, status: "healthy", lastSuccessAt: now.toISOString() };
  }
  return DEFAULT_STATE;
}

async function send<T = unknown>(message: RuntimeMessage): Promise<T> {
  if (isPreview()) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (message.type === "GET_POPUP_STATE") return previewState() as T;
    if (message.type === "START_LECTIO_SETUP") return state as T;
    if (message.type === "UPDATE_SETTINGS") {
      state = { ...state, settings: { ...state.settings, ...message.settings } };
      return state as T;
    }
    if (message.type === "CONNECT_GOOGLE") {
      state = { ...state, googleCalendarId: "preview-calendar", googleCalendarName: "Lectio", status: "ready", lastError: undefined };
      return state as T;
    }
    return undefined as T;
  }
  browserApi ??= (await import("webextension-polyfill")).default;
  if (message.type === "CONNECT_GOOGLE") {
    calendarConnectionPending = true;
    render();
  }
  let response: RuntimeResponse<T>;
  try {
    response = await browserApi.runtime.sendMessage(message) as RuntimeResponse<T>;
  } finally {
    if (message.type === "CONNECT_GOOGLE") calendarConnectionPending = false;
  }
  if (!response.ok) throw response.error ?? new Error("Action failed.");
  if (message.type === "GET_POPUP_STATE") {
    calendarConnectionPending = Boolean((response.data as ExtensionState & { calendarConnectionPending?: boolean })?.calendarConnectionPending);
  }
  return response.data as T;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { className?: string; text?: string; attrs?: Record<string, string> } = {},
  ...children: Array<Node | undefined>
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (options.className) element.className = options.className;
  if (options.text !== undefined) element.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) element.setAttribute(name, value);
  element.append(...children.filter((child): child is Node => Boolean(child)));
  return element;
}

function setView(nextView: View, focusSelector = "h1"): void {
  view = nextView;
  pendingFocusSelector = focusSelector;
  transientMessage = "";
  transientIsError = false;
}

function openSubView(nextView: Exclude<View, "main">, returnFocusSelector: string): void {
  backFocusSelector = returnFocusSelector;
  setView(nextView);
}

function focusPendingTarget(): void {
  const selector = pendingFocusSelector;
  pendingFocusSelector = undefined;
  if (!selector) return;
  const target = root.querySelector<HTMLElement>(selector);
  if (!target) return;
  if (target instanceof HTMLHeadingElement) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function header(back = false, onBack?: () => Promise<void>): HTMLElement {
  const brand = node("span", { className: "brand", text: "Lectio Sync" });
  if (!back) return node("header", { className: "app-header" }, brand);
  const action = node("button", { className: "back-button", text: "← Tilbage", attrs: { type: "button" } });
  action.disabled = busy;
  action.addEventListener("click", () => {
    if (onBack) { void perform(onBack); return; }
    setView("main", backFocusSelector);
    render();
  });
  return node("header", { className: "app-header" }, brand, action);
}

function actionButton(label: string, className: string, handler: () => void | Promise<void>): HTMLButtonElement {
  const button = node("button", { className, text: label, attrs: { type: "button" } });
  button.disabled = busy;
  button.addEventListener("click", () => void perform(handler));
  return button;
}

async function perform(handler: () => void | Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  actionRevision += 1;
  transientMessage = "";
  transientIsError = false;
  render();
  try {
    await handler();
  } catch (error) {
    transientMessage = typeof error === "object" && error && "message" in error ? String(error.message) : "Handlingen kunne ikke gennemføres.";
    transientIsError = true;
  } finally {
    busy = false;
    render();
  }
}

function connections(): HTMLElement {
  const row = (label: string, connected: boolean, detail?: string) =>
    node("tr", {},
      node("td", {}, node("span", { text: label }), detail ? node("span", { className: "connection-detail", text: detail }) : undefined),
      node("td", { className: connected ? "connected" : "", text: connected ? "Forbundet ✓" : "Ikke forbundet" })
    );
  return node("div", { className: "connections" }, node("table", { attrs: { "aria-label": "Dine forbindelser" } },
    node("tbody", {},
      row("Lectio", Boolean(state.lectioAccount), state.lectioAccount?.schoolName),
      row(calendarStatusLabel, Boolean(state.googleCalendarId))
    )
  ));
}

function appleCalendarNote(): HTMLElement {
  return node("details", { className: "apple-note" },
    node("summary", { text: "Bruger du Apple Kalender?" }),
    node("p", { text: "Tilføj den samme Google-konto i Apple Kalender på dine enheder." })
  );
}

function existingCalendarRecovery(): HTMLElement | undefined {
  if (isSafari || !state.lectioAccount) return undefined;
  const form = node("form");
  const input = node("input", { attrs: {
    type: "text", id: "existing-calendar-id", name: "calendar-id",
    required: "", maxlength: "512", autocomplete: "off", spellcheck: "false",
    pattern: "[a-zA-Z0-9._\\-]+@group\\.calendar\\.google\\.com",
    placeholder: "…@group.calendar.google.com"
  } });
  input.value = existingCalendarIdDraft;
  input.addEventListener("input", () => { existingCalendarIdDraft = input.value; });
  const useCalendar = node("button", { className: "secondary", text: "Brug denne kalender", attrs: { type: "button" } });
  useCalendar.disabled = busy;
  useCalendar.addEventListener("click", () => {
    input.value = input.value.trim();
    if (!form.reportValidity()) return;
    existingCalendarIdDraft = input.value;
    const calendarId = input.value;
    void perform(async () => {
      state = await send<ExtensionState>({ type: "CONNECT_GOOGLE", calendarId });
      existingCalendarIdDraft = "";
    });
  });
  form.append(
    node("p", { text: "Brug en kalender, Lectio Sync tidligere har oprettet. Kopiér dens kalender-id fra Integrer kalender i Google Kalenders indstillinger." }),
    node("label", { className: "stacked-field", attrs: { for: "existing-calendar-id" } },
      node("span", { text: "Kalender-id for Lectio" }), input),
    useCalendar
  );
  form.addEventListener("submit", event => { event.preventDefault(); useCalendar.click(); });
  return node("details", { className: "existing-calendar-recovery", attrs: existingCalendarIdDraft ? { open: "" } : {} },
    node("summary", { text: "Har du allerede en tom Lectio-kalender?" }), form);
}

function setupView(): HTMLElement {
  if (state.lectioAccount) return connectionView(false);
  return node("div", { className: "popup-shell" }, header(), node("main", { className: "content setup-content" },
    node("h1", {}, document.createTextNode("Dit skema."), node("br"), document.createTextNode("I din kalender.")),
    node("ol", { className: "setup-steps", attrs: { "aria-label": "Sådan kommer du i gang" } },
      ...["Log ind på Lectio", "Åbn dit eget Skema", "Forbind din kalender"].map((label, index) =>
        node("li", {},
          node("span", { className: "step-number", text: String(index + 1), attrs: { "aria-hidden": "true" } }),
          node("span", { text: label })
        )
      )
    ),
    node("div", { className: "bottom-action" }, connectLectioButton("Åbn Lectio →")),
    appleCalendarNote(),
    transient()
  ));
}

function connectLectioButton(label: string, style = "primary"): HTMLButtonElement {
  return actionButton(label, style, async () => {
    state = await send<PopupState>({ type: "START_LECTIO_SETUP" });
  });
}

function settingsButton(): HTMLElement {
  const button = actionButton("Indstillinger", "quiet", () => {
    openSubView("settings", settingsMenuFocusSelector);
  });
  button.setAttribute("data-focus-key", "settings-menu");
  return node("div", { className: "under" }, button);
}

async function syncCalendar(): Promise<void> {
  try {
    await send({ type: "SYNC_NOW" });
  } finally {
    state = await send<ExtensionState>({ type: "GET_POPUP_STATE" });
  }
}

function connectionView(ready: boolean): HTMLElement {
  const syncing = ready && (busy || state.status === "syncing");
  const action = actionButton(syncing ? "Synkroniserer…" : ready ? "Synkroniser mit skema →" : `${connectCalendarLabel} →`, "primary", async () => {
    if (ready) await syncCalendar();
    else state = await send<PopupState>({ type: "CONNECT_GOOGLE" });
  });
  action.disabled = busy || syncing;
  return node("div", { className: "popup-shell" }, header(),
    node("main", { className: `content connection-content${ready ? " ready-content" : ""}` },
      node("h1", { text: ready ? "Alt er forbundet." : "Forbind din kalender" }),
      connections(),
      !ready && state.calendarReconnectRequired ? node("p", { className: "lead", text: __TARGET_BROWSER__ === "safari"
        ? "Forbind din egen Google-konto i Apple Kalender. Hvert skema får sin egen kalender."
        : "Den tidligere kalender er frakoblet. Forbind en ny kalender, eller vælg selv den eksisterende." }) : undefined,
      node("div", { className: "bottom-action" }, action),
      ready ? settingsButton() : appleCalendarNote(),
      !ready ? existingCalendarRecovery() : undefined,
      transient()
    )
  );
}

function healthyView(): HTMLElement {
  if (state.status === "ready" || !state.lastSuccessAt) return connectionView(true);
  const syncing = state.status === "syncing" || busy;
  const skippedNotice = skippedClockWeeksNotice(state.skippedClockWeeks, state.settings.horizonWeeks);
  const syncAction = actionButton(syncing ? "Synkroniserer…" : "Synkroniser nu", "primary", syncCalendar);
  syncAction.disabled = syncing;
  return node("div", { className: "popup-shell" }, header(), node("main", { className: "content success-content" },
    node("div", { className: "success-mark", text: "✓", attrs: { "aria-hidden": "true" } }),
    node("h1", { text: syncing ? "Synkroniserer…" : "Du er klar." }),
    node("p", { text: personalTimetableLabel(state.lectioAccount) }),
    !syncing && skippedNotice ? node("p", { text: skippedNotice }) : undefined,
    node("div", { className: "bottom-action" }, syncAction),
    settingsButton(),
    transient()
  ));
}

function recoveryView(expired: boolean): HTMLElement {
  const googleDisconnected = state.status === "google_disconnected";
  const primary = actionButton(
    expired ? "Åbn Lectio" : googleDisconnected ? connectCalendarLabel : "Prøv igen",
    "primary",
    async () => {
      if (expired) state = await send<PopupState>({ type: "START_LECTIO_SETUP" });
      else if (googleDisconnected) state = await send<PopupState>({ type: "CONNECT_GOOGLE" });
      else await syncCalendar();
    }
  );
  const secondary = actionButton(expired ? "Tjek forbindelsen" : "Vis detaljer", "secondary", async () => {
    if (expired) {
      await send({ type: "CHECK_LECTIO" });
      state = await send<PopupState>({ type: "GET_POPUP_STATE" });
    } else {
      openSubView("details", detailsActionFocusSelector);
    }
  });
  if (expired) {
    for (const [index, button] of [primary, secondary].entries()) {
      button.prepend(node("span", { className: "step-index", text: String(index + 1), attrs: { "aria-hidden": "true" } }));
      button.append(node("span", { className: "step-arrow", text: "→", attrs: { "aria-hidden": "true" } }));
    }
  }
  secondary.setAttribute("data-focus-key", "view-details");
  return node("div", { className: "popup-shell" }, header(), node("main", {
    className: `content ${expired ? "recovery-content" : "error-content"}`
  },
    node("h1", { text: expired ? "Log ind på Lectio igen" : googleDisconnected ? "Forbind kalenderen igen" : "Synkronisering er sat på pause" }),
    !expired ? node("p", { className: "safety-note", text: state.lastError?.message ?? "Dine kalenderaftaler er bevaret." }) : undefined,
    node("div", { className: expired ? "recovery-actions" : "bottom-action" }, primary, secondary),
    state.lectioAccount ? actionButton("Bekræft eller skift skema", "quiet", () => { setView("identity"); }) : undefined,
    !expired ? existingCalendarRecovery() : undefined,
    transient()
  ));
}

function settingsView(): HTMLElement {
  const form = node("form", { className: "settings-form" });
  const appearance = selectField("Udseende", [["system", "Følg systemet"], ["light", "Lys"], ["dark", "Mørk"]], theme);
  appearance.select.addEventListener("change", () => {
    const next = appearance.select.value;
    if (next !== "system" && next !== "light" && next !== "dark") return;
    applyTheme(next);
    void saveTheme(next).catch(() => {
      transientMessage = "Udseendet kunne ikke gemmes.";
      transientIsError = true;
      render();
    });
  });
  const interval = node("input", { attrs: {
    type: "number", min: String(MIN_CHECK_INTERVAL_MINUTES), max: String(MAX_CHECK_INTERVAL_MINUTES),
    step: "1", required: "", value: String(state.settings.intervalMinutes)
  } });
  const cancellations = selectField("Aflyste timer", [["mark", "Markér som aflyst"], ["remove", "Fjern efter bekræftelse"]], state.settings.cancellationMode);
  const colors: Record<string, string> = { Red: "Rød", Orange: "Orange", Yellow: "Gul", Green: "Grøn", Blue: "Blå", Purple: "Lilla", Brown: "Brun" };
  const calendarColor = selectField("Kalenderfarve", CALENDAR_COLOR_OPTIONS.map(option => [option.value, colors[option.name] ?? option.name]), state.settings.calendarColor);
  const title = toggleField("Medtag titel", state.settings.includeTitle);
  const description = toggleField("Medtag beskrivelse", state.settings.includeDescription);
  const className = toggleField("Medtag hold", state.settings.includeClass);
  const teacher = toggleField("Medtag lærer", state.settings.includeTeacher);
  const homework = toggleField("Medtag lektier", state.settings.includeHomework);
  const metadata = node("dl", { className: "metadata" },
    node("dt", { text: "Skema" }), node("dd", { text: personalTimetableLabel(state.lectioAccount) }),
    node("dt", { text: "Kalender" }), node("dd", { text: state.googleCalendarId ? state.googleCalendarName ?? "Lectio" : "Ikke forbundet" }),
    node("dt", { text: "Sidste tjek" }), node("dd", { text: state.lastSuccessAt ? formatDisplayDateTime(new Date(state.lastSuccessAt)) : "Ikke synkroniseret endnu" }),
    node("dt", { text: "Næste tjek" }), node("dd", { text: state.nextSyncAt ? formatDisplayDateTime(new Date(state.nextSyncAt)) : "Sat på pause" })
  );
  const save = node("button", { className: "primary", text: "Gem indstillinger", attrs: { type: "submit" } });
  save.disabled = busy;
  form.append(
    appearance.wrapper,
    node("label", { className: "field" }, node("span", { text: "Tjekinterval (min.)" }), interval),
    cancellations.wrapper,
    homework.wrapper,
    node("details", { className: "settings-details" },
      node("summary", { text: "Forbindelser og seneste tjek" }),
      metadata,
      actionButton("Bekræft eller skift skema →", "quiet", () => { setView("identity"); }),
      actionButton("Gennemgå kalenderrettelser", "quiet", async () => {
        repairPreview = await send<RepairPreview>({ type: "PREVIEW_REPAIR" });
        setView("repair");
      }),
      appleCalendarNote()
    ),
    node("details", { className: "settings-details" },
      node("summary", { text: "Flere indstillinger" }),
      calendarColor.wrapper, title.wrapper, description.wrapper, className.wrapper, teacher.wrapper
    ),
    node("div", { className: "bottom-action" }, save)
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const settings = {
      intervalMinutes: Number(interval.value),
      calendarColor: calendarColor.select.value,
      cancellationMode: cancellations.select.value === "remove" ? "remove" as const : "mark" as const,
      includeTitle: title.input.checked,
      includeDescription: description.input.checked,
      includeClass: className.input.checked,
      includeTeacher: teacher.input.checked,
      includeHomework: homework.input.checked
    };
    void perform(async () => {
      state = await send<ExtensionState>({ type: "UPDATE_SETTINGS", settings });
      setView("main", settingsMenuFocusSelector);
    });
  });
  return node("div", { className: "popup-shell" }, header(true), node("main", { className: "content settings-content" },
    node("h1", { text: "Indstillinger" }), form, transient()
  ));
}

function selectField(label: string, options: ReadonlyArray<readonly [string, string]>, selected: string) {
  const select = node("select");
  for (const [value, text] of options) select.append(node("option", { text, attrs: { value } }));
  select.value = selected;
  return { select, wrapper: node("label", { className: "field" }, node("span", { text: label }), select) };
}

function toggleField(label: string, checked: boolean) {
  const input = node("input", { attrs: { type: "checkbox", ...(checked ? { checked: "" } : {}) } });
  return { input, wrapper: node("label", { className: "field" }, node("span", { text: label }), input) };
}

function identityView(): HTMLElement {
  const candidate = state.lectioCandidate;
  const confirm = candidate ? actionButton("Brug dette skema", "primary", async () => {
    state = await send<PopupState>({ type: "CONFIRM_LECTIO_ACCOUNT", token: candidate.token });
    repairPreview = undefined;
    setView("main");
  }) : connectLectioButton("Åbn Lectio og find mit skema", "secondary");
  return node("div", { className: "popup-shell" }, header(Boolean(candidate) || hasVerifiedLectioBinding(state.lectioAccount), async () => {
      state = await send<PopupState>({ type: "CANCEL_LECTIO_CONFIRMATION" });
      setView("main");
    }),
    node("main", { className: "content" },
      node("h1", { text: "Bekræft dit skema" }),
      node("p", { text: candidate ? "Kontrollér oplysningerne, før du bekræfter." : lectioSetupInstructions }),
      state.lectioAccount ? node("p", { text: `Nuværende: ${personalTimetableLabel(state.lectioAccount)}` }) : undefined,
      candidate ? node("p", { className: "identity-candidate", attrs: { role: "status" }, text: personalTimetableLabel(candidate) }) : undefined,
      node("div", { className: "bottom-action" }, confirm),
      transient()
    ));
}

function repairView(): HTMLElement {
  const preview = repairPreview;
  const changes = node("div", { className: "repair-changes", attrs: { "aria-label": "Foreslåede kalenderændringer" } });
  for (const change of preview?.changes ?? []) {
    changes.append(node("article", { className: "repair-change" },
      node("strong", { text: `${change.kind === "insert" ? "Tilføj" : change.kind === "update" ? "Ret" : "Fjern"}: ${change.title}` }),
      node("p", { text: change.start.replace("T", " ") }),
      change.kind === "update" ? node("small", { text: `Previously: ${change.previousTitle} · ${change.previousStart?.replace("T", " ")}` }) : undefined
    ));
  }
  return node("div", { className: "popup-shell" }, header(true), node("main", { className: "content settings-content" },
    node("h1", { text: "Gennemgå kalenderrettelser" }),
    node("p", { text: "Gennemgå forslagene, før du anvender dem. Kun aftaler, som Lectio Sync har oprettet, er med." }),
    preview ? node("p", { text: `${preview.accountLabel} · ${formatDisplayDateTime(new Date(preview.from)).slice(0,10)} to ${formatDisplayDateTime(new Date(Date.parse(preview.through) - 1)).slice(0,10)}` }) : undefined,
    node("p", { text: preview ? `${preview.changes.length} foreslåede ændringer · ${preview.unchanged} korrekte moduler` : "Den tidligere gennemgang er udløbet. Tjek igen for at se de aktuelle forslag." }),
    changes,
    preview?.changes.length ? actionButton("Anvend rettelser", "primary", async () => {
      try {
        const result = await send<SyncSummary>({ type: "APPLY_REPAIR", token: preview.token });
        state = await send<PopupState>({ type: "GET_POPUP_STATE" });
        repairPreview = undefined;
        setView("main");
        transientMessage = `Rettelser gennemført. ${result.inserted} tilføjet, ${result.updated} rettet og ${result.deleted} fjernet.`;
      } catch (error) {
        repairPreview = undefined;
        throw error;
      }
    }) : undefined,
    actionButton("Tjek igen", "secondary", async () => {
      repairPreview = await send<RepairPreview>({ type: "PREVIEW_REPAIR" });
    }),
    transient()
  ));
}

function detailsView(): HTMLElement {
  const error = state.lastError;
  const mayHaveChanged = Boolean(error?.calendarMayHaveChanged);
  return node("div", { className: "popup-shell" }, header(true), node("main", { className: "content settings-content" },
    node("h1", { text: mayHaveChanged ? "Opdateringen blev afbrudt" : "Dine kalenderaftaler er bevaret" }),
    node("p", { text: mayHaveChanged
      ? "Nogle ændringer kan være gemt. Prøv igen for at færdiggøre opdateringen."
      : "Lectio Sync stoppede, før kalenderen blev ændret." }),
    node("dl", { className: "metadata error-metadata" },
      node("dt", { text: "Udvidelsesversion" }), node("dd", { text: isPreview() ? "Forhåndsvisning" : browserApi?.runtime.getManifest().version ?? "Ukendt" }),
      node("dt", { text: "Fejl" }), node("dd", { text: error?.code ?? "UNKNOWN" }),
      node("dt", { text: "Tidspunkt" }), node("dd", { text: error ? formatDisplayDateTime(new Date(error.occurredAt)) : "Ukendt" }),
      node("dt", { text: "Tekniske detaljer" }), node("dd", { text: error?.technicalDetail ?? error?.message ?? "Der er ingen tekniske detaljer." })
    ),
    actionButton(error?.code === "GOOGLE_AUTH_REQUIRED" ? `Forbind ${calendarStatusLabel} igen` : "Prøv igen", "primary", async () => {
      try {
        if (error?.code === "GOOGLE_AUTH_REQUIRED") await send({ type: "CONNECT_GOOGLE" });
        else await send({ type: "SYNC_NOW" });
      } finally {
        state = await send<ExtensionState>({ type: "GET_POPUP_STATE" });
        setView("main");
      }
    }),
    transient()
  ));
}

function transient(): HTMLElement | undefined {
  return transientMessage
    ? node("p", {
      className: `transient ${transientIsError ? "error" : ""}`,
      text: transientMessage,
      attrs: { role: transientIsError ? "alert" : "status" }
    })
    : undefined;
}

function render(): void {
  root.replaceChildren();
  if (calendarConnectionPending) root.append(connectionPendingView());
  else if (!state.lectioCandidate && state.lectioSetupPending) root.append(lectioPendingView());
  else if (view === "identity" || state.lectioCandidate || state.lectioAccount && !hasVerifiedLectioBinding(state.lectioAccount)) root.append(identityView());
  else if (view === "repair") root.append(repairView());
  else if (view === "settings") root.append(settingsView());
  else if (view === "details") root.append(detailsView());
  else if (state.status === "lectio_expired") root.append(recoveryView(true));
  else if (state.status === "safe_error" || state.status === "google_disconnected") root.append(recoveryView(false));
  else if (state.lectioAccount && state.googleCalendarId && ["healthy", "ready", "syncing"].includes(state.status)) root.append(healthyView());
  else root.append(setupView());
  focusPendingTarget();
  scheduleProgressPoll();
}

function lectioPendingView(): HTMLElement {
  return node("div", { className: "popup-shell" }, header(true, async () => {
    state = await send<PopupState>({ type: "CANCEL_LECTIO_CONFIRMATION" });
    setView("main");
  }), node("main", { className: "content pending-content" },
    node("h1", { text: "Fortsæt på Lectio" }),
    node("p", { text: lectioSetupInstructions }),
    node("p", { text: "Lectio Sync viser bekræftelsen, når dit eget skema er fundet. Hvis den ikke åbner automatisk, så klik på Lectio Sync-ikonet heroppe igen." }),
    node("p", { className: "status", text: "Venter på dit skema…", attrs: { role: "status" } }),
    node("div", { className: "bottom-action" }, connectLectioButton("Gå til Lectio")),
    transient()
  ));
}

function connectionPendingView(): HTMLElement {
  return node("div", { className: "popup-shell" }, header(),
    node("main", { className: "content pending-content", attrs: { "aria-live": "polite" } },
      node("h1", { text: "Forbinder din kalender" }),
      node("p", { text: isSafari
        ? "Færdiggør forbindelsen til Apple Kalender. Vinduet opdateres automatisk."
        : "Færdiggør Google-login i det nye vindue. Du kan lukke og åbne Lectio Sync igen undervejs." }),
      node("p", { text: isSafari
        ? "Vent, til forbindelsen er oprettet, før du prøver igen."
        : "Kig i dine andre browservinduer, hvis du mangler loginvinduet." }),
      node("p", { className: "status", text: "Venter på forbindelsen…", attrs: { role: "status" } }),
      transient()
    )
  );
}

function scheduleProgressPoll(): void {
  if (progressPollTimer) clearTimeout(progressPollTimer);
  const waitingForLectio = Boolean(state.lectioSetupPending && !state.lectioCandidate);
  if ((waitingForLectio && busy) || (!waitingForLectio && !calendarConnectionPending && state.status !== "syncing") || isPreview()) return;
  progressPollTimer = setTimeout(() => {
    progressPollTimer = undefined;
    const wasConnecting = calendarConnectionPending;
    const revision = actionRevision;
    void send<PopupState>({ type: "GET_POPUP_STATE" }).then(next => {
      if (waitingForLectio && revision !== actionRevision) return;
      state = next;
      if (wasConnecting && !calendarConnectionPending) view = "main";
      if (waitingForLectio && next.lectioSetupPending && !next.lectioCandidate) {
        scheduleProgressPoll();
        return;
      }
      render();
    }).catch(() => {
      if (waitingForLectio && revision !== actionRevision) return;
      transientMessage = "Status kunne ikke hentes. Luk og åbn Lectio Sync for at prøve igen.";
      transientIsError = true;
      render();
    });
  }, 1_000);
}

async function initialize(): Promise<void> {
  state = isPreview() ? previewState() : await send<ExtensionState>({ type: "GET_POPUP_STATE" });
  await loadTheme().catch(() => undefined);
  render();
}

void initialize().catch((error) => {
  transientMessage = typeof error === "object" && error && "message" in error
    ? String(error.message)
    : "Lectio Sync kunne ikke åbnes. Genindlæs udvidelsen, og prøv igen.";
  transientIsError = true;
  render();
});
