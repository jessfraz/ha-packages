import { waitForConnection } from "./connection.js?v=__HA_APP_ASSET_ID__";
import { ApiError } from "./api-error.js?v=__HA_APP_ASSET_ID__";
import { calendarDate, deliveryDescription } from "./dates.js?v=__HA_APP_ASSET_ID__";
import { carrierLabel, carrierOptionLabel, createCarrierBadge, providerNames, trackingLinks } from "./parcel-links.js?v=__HA_APP_ASSET_ID__";
import { installPickups } from "./pickups.js?v=__HA_APP_ASSET_ID__";
import { installAmazonSettings } from "./amazon-settings.js?v=__HA_APP_ASSET_ID__";
import { shell } from "./shell.js?v=__HA_APP_ASSET_ID__";
import { createAppNavigation, createSearchToggle, createViewMenu, setButtonIcon, createStatusBadge, createStatusFilterGroup, dismissOnBackdrop, isPlainNavigationClick, readVisiblePages, revealCurrentView, setButtonBusy, setNotice } from "./app-kit.js?v=__HA_KIT_ASSET_ID__";

const byId = (id) => document.getElementById(id);
const labels = {
  expected: "Awaiting pickup",
  unknown: "Unknown",
  pre_transit: "Label created",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  available_for_pickup: "Ready for pickup",
  delivered: "Delivered",
  return_to_sender: "Returning",
  failure: "Delivery exception",
  cancelled: "Cancelled",
  error: "Tracking error",
};

let token = "";
let selected = null;
let editing = null;
let nextPage = null;
let listScope = null;
let loadedPages = 0;
let eventsPage = null;
let createKey = null;
let submittedCreatePayload = null;
let listGeneration = 0;
let detailGeneration = 0;
let editorGeneration = 0;
let loadingEvents = false;
let savingEditor = false;
let appliedSearch = "";
let shownDeliveryWindow = null;
let deliveryTimeZone;
let activeDirection = "inbound";
let activeView = "active";
let activePage = "packages";
let routeGeneration = 0;
let applyingRoute = false;
let connected = false;
let initialRoutePending = true;
const homeAssistant = document.body.dataset.homeAssistant === "true";
let connectionController = null;
let listController = null;
let refreshTimer = null;
let showInstallation = false;
let enabledProviders = new Set();
let installationInitialized = false;
let installationNeedsAttention = false;
let agentCredentials = [];
let agentBusy = false;
let agentSession = 0;
let agentTokenGeneration = 0;
let issuedAgentId = null;
const pickups = installPickups(byId("pickups-dashboard"), byId("schedule-pickup"), byId("dashboard"), api, () => setOwnerAccess(false), {
  getTimeZone: () => deliveryTimeZone,
  onError: (message) => notice(message, true),
  onCapabilitiesChanged: (available) => {
    byId("show-pickups").hidden = !available;
    for (const action of byId("actions").querySelectorAll("[data-pickup-carrier]"))
      updatePickupAction(action);
    if (!available && activePage === "pickups") {
      writeRoute({ page: null }, true);
      selectPage("packages");
    }
  },
  onScheduled: () => {
    userNavigation();
    writeRoute({ page: "pickups", shipment: null, edit: null, section: null });
    selectPage("pickups");
  },
});
const amazonSettings = installAmazonSettings(byId("amazon"), api, () => setOwnerAccess(false));

function editError(error) {
  if (error.status === 412) {
    return "This package changed. Your draft is still here. Close and reopen the package to review its latest version before retrying.";
  }
  return error.message;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setInstallationSummary(label, tone) {
  const summary = byId("installation-summary");
  summary.textContent = label;
  summary.dataset.tone = tone;
  const shortcut = byId("installation-attention");
  shortcut.hidden = tone !== "warning" || !showInstallation;
  shortcut.textContent = "Installation · " + label;
}

function updatePickupAction(action) {
  const carrier = pickups.carrierStatus(action.dataset.pickupCarrier);
  const setup = byId("pickup-setup");
  action.hidden = !carrier;
  if (!carrier || carrier.configured) {
    action.textContent = "Schedule pickup";
    action.removeAttribute("aria-controls");
    action.removeAttribute("aria-expanded");
    setup.hidden = true;
    setup.textContent = "";
    return;
  }
  action.textContent = `Set up ${carrier.name} pickup`;
  action.setAttribute("aria-controls", "pickup-setup");
  action.setAttribute("aria-expanded", String(!setup.hidden));
  setup.textContent = `${carrier.name} pickups are supported. Add ${carrier.name} developer credentials in the app configuration, then return here to schedule this label. Pickup access uses separate credentials from tracking.`;
}

const shipmentTones = {
  in_transit: "info", out_for_delivery: "warning", available_for_pickup: "partial",
  delivered: "success", failure: "danger", error: "danger", return_to_sender: "danger",
};
function statusBadge(status) {
  const known = Object.hasOwn(labels, status) ? status : "unknown";
  const tone = shipmentTones[known];
  return createStatusBadge(labels[known], tone === "warning" || tone === "danger" ? tone : "neutral");
}

function signatureLabel(shipment) {
  if (shipment.carrier_tracking?.signed_by) return "Signed for";
  if (shipment.signature_required === true) return "Signature required";
  if (shipment.signature_required === false) return "No signature required";
  return "Signature not reported";
}

function configurationIssue(sync) {
  if (sync.provider === "amazon_account" && sync.error_code === "provider_authentication_required")
    return {
      label: "Amazon sign-in required",
      instruction: "Your package is saved. Reconnect Amazon to resume tracking updates.",
      reconnect: true,
    };
  if (sync.registration_state !== "configuration_required") return null;
  if (["tracking_carrier_account_required", "tracking_carrier_credentials_required"].includes(sync.error_code))
    return {
      label: "Carrier setup required",
      instruction: "Your package is saved. Configure this carrier account in the tracking provider, then choose Refresh tracking. Automatic retries are paused.",
    };
  return {
    label: "Provider setup required",
    instruction: "Your package is saved. Update the tracking provider API key in the app configuration, then choose Refresh tracking. Automatic retries are paused.",
  };
}

function manuallyCompleted(shipment) {
  return ["delivered", "return_to_sender", "cancelled"].includes(shipment.status_override?.status);
}

function shipmentHeading(shipment) {
  // The Amazon account importer writes this prefix. A colon in an ordinary
  // title or an Amazon delivery carrier does not identify the merchant.
  const amazonImport = shipment.sources?.some(source => source.namespace === "amazon-account");
  const merchant = shipment.merchant?.trim() ||
    (amazonImport && /^\s*amazon\s*:/i.test(shipment.title) ? "Amazon" : "");
  if (!merchant) return {merchant, title: shipment.title};

  let title = shipment.title.trimStart();
  const prefix = merchant.toLowerCase();
  while (title.slice(0, merchant.length).toLowerCase() === prefix) {
    const separator = /^\s*:\s*/.exec(title.slice(merchant.length));
    if (!separator) break;
    title = title.slice(merchant.length + separator[0].length);
  }
  return {merchant, title: /[^\s:]/.test(title) ? title : "Package"};
}

function shipmentBadges(shipment, className, group = null) {
  const badges = element("div", undefined, className);
  const direction = createStatusBadge(shipment.direction === "outbound" ? "Outbound" : "Inbound");
  direction.title = "Shipment direction";
  if (!group || activeDirection === "all") badges.append(direction);
  if (!group || group === "attention") badges.append(statusBadge(shipment.status));
  if (shipment.sync.last_error) {
    const configuration = configurationIssue(shipment.sync);
    const retrying = !configuration && shipment.sync.next_attempt_at != null;
    const issue = createStatusBadge(configuration?.label || (retrying ? "Tracking retry scheduled" : "Tracking needs attention"), retrying ? "warning" : "danger");
    issue.title = shipment.sync.last_error;
    badges.append(issue);
  } else if (!manuallyCompleted(shipment) && shipment.sync.registration_state === "pending")
    badges.append(createStatusBadge("Registration pending"));
  else if (!manuallyCompleted(shipment) && shipment.sync.registration_state === "rejected")
    badges.append(createStatusBadge("Registration needs attention", "danger"));
  if (shipment.signature_required === true || shipment.carrier_tracking?.signed_by)
    badges.append(createStatusBadge(signatureLabel(shipment)));
  return badges;
}

const metricLabels = {
  active: "Active", out_for_delivery: "Out for delivery", delivered: "Delivered", exceptions: "Exceptions",
};
const routeViews = new Set([...Object.keys(metricLabels), ...[...byId("view").options].map(option => option.value).filter(Boolean)]);
function setView(view) {
  activeView = view;
  byId("view").value = Object.hasOwn(metricLabels, view) ? "" : view;
}
function viewForDirection(direction) {
  return activeView === "tracking_issues" && direction !== "all" ? "active" : activeView;
}
const shipmentRouteId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const choices = {
  direction: new Set(["all", "inbound", "outbound"]), view: routeViews,
  page: new Set(["pickups"]), edit: new Set(["new", "true"]),
  section: new Set(["history", "correction", "activity", "source-details", "connection"]),
  installation: new Set(["open", "closed"]), agents: new Set(["open", "closed"]),
  amazon: new Set(["open", "closed", "connect"]),
};
let routeParams = new URLSearchParams();
let writingRoute = false;

function cleanRoute(input) {
  const output = new URLSearchParams();
  for (const [key, value] of input) {
    if ((key === "shipment" && shipmentRouteId.test(value)) || (Object.hasOwn(choices, key) && choices[key].has(value))) output.set(key, value);
  }
  return output;
}

function formatRoute(params) {
  return params.size ? `/packages/${encodeURIComponent(params.toString())}` : "/";
}

function parseRoute(path) {
  if (path === "/") return new URLSearchParams();
  if (!path.startsWith("/packages/") || path.length > 12000) return null;
  try {
    const input = new URLSearchParams(decodeURIComponent(path.slice("/packages/".length)));
    const parsed = cleanRoute(input);
    return parsed.size || input.has("q") ? parsed : null;
  } catch { return null; }
}

function portableRoute(hash) {
  return formatRoute(cleanRoute(new URLSearchParams(hash.slice(0, 4096))));
}

const navigation = createAppNavigation({
  scope: "packages", legacyPanel: "/packages",
  parse: parseRoute, format: formatRoute, fallback: () => new URLSearchParams(),
  readLocal: (url) => portableRoute(url.hash.slice(1)),
  readParent: (path) => {
    const parsed = path.startsWith("/packages/") ? parseRoute(path) : null;
    return parsed === null ? path : formatRoute(parsed);
  },
  writeLocal: (path, base) => {
    const params = parseRoute(path);
    return new URL(params?.size ? `#${params}` : "./", base);
  },
  render(params) {
    routeParams = params;
    navigation.refreshLinks(byId("list"));
    if (!writingRoute && connected) return guarded(() => applyRoute())();
  },
  onHostChange: updateNavigation,
});

function route() { return new URLSearchParams(routeParams); }

function hasLegacySearch() {
  if (!navigation.prefix) return new URLSearchParams(location.hash.slice(1)).has("q");
  const prefix = navigation.prefix + "/packages/";
  const path = window.parent.location.pathname;
  if (!path.startsWith(prefix)) return false;
  try { return new URLSearchParams(decodeURIComponent(path.slice(prefix.length))).has("q"); }
  catch { return false; }
}

function writeRoute(changes, replace = false, dismiss = false) {
  if (applyingRoute) return;
  const params = route();
  for (const [key, value] of Object.entries(changes)) {
    if (value == null || value === "") params.delete(key);
    else params.set(key, value);
  }
  if (!params.has("direction")) params.set("direction", activeDirection);
  if (!params.has("view")) params.set("view", activeView);
  writingRoute = true;
  try {
    if (dismiss) return navigation.backTo(cleanRoute(params));
    return navigation.go(cleanRoute(params), { replace });
  } finally { writingRoute = false; }
}

function userNavigation() {
  routeGeneration += 1;
  applyingRoute = false;
  if (!selected) detailGeneration += 1;
}

function saveListRoute() {
  userNavigation();
  writeRoute({ page: null, direction: activeDirection, view: activeView });
}

function updateNavigation() {
  document.querySelector(".wordmark").href = navigation.url(new URLSearchParams({ direction: "inbound", view: "active" }));
  for (const button of byId("directions").querySelectorAll("a")) {
    const direction = button.dataset.direction ?? activeDirection;
    const params = new URLSearchParams({ direction, view: viewForDirection(direction) });
    if (button.id === "show-pickups") params.set("page", "pickups");
    button.href = navigation.url(params);
    const current = activePage === "pickups" ? button.id === "show-pickups"
      : button.dataset.direction === activeDirection;
    if (current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  revealCurrentView(byId("directions"));
  const filtered = activeView !== "active" || Boolean(appliedSearch);
  find?.setActive(filtered);
  const reset = byId("reset-scope");
  reset.hidden = !filtered;
  const viewLabel = activeView === "tracking_issues" ? "Tracking issues · All directions"
    : metricLabels[activeView] ?? byId("view").selectedOptions[0]?.text;
  const criteria = [activeView !== "active" && viewLabel, appliedSearch && `“${appliedSearch}”`].filter(Boolean);
  reset.textContent = criteria.join(" · ") + " ×";
  reset.setAttribute("aria-label", "Clear filters: " + criteria.join(", "));
  if (find) {
    find.button.hidden = activePage === "pickups" || byId("directions").hidden;
    settings.hidden = !showInstallation || activePage === "pickups";
    for (const action of shortcuts) action.hidden = activePage === "pickups";
  }
}

function selectPage(page) {
  activePage = page === "pickups" && pickups.available() ? "pickups" : "packages";
  byId("add").hidden = activePage === "pickups";
  updateNavigation();
  if (activePage === "pickups") {
    clearTimeout(refreshTimer);
    return pickups.show();
  }
  pickups.hide();
  scheduleRefresh();
}

async function applyRoute(initial = false) {
  const generation = ++routeGeneration;
  applyingRoute = false;
  const params = route();
  const view = routeViews.has(params.get("view")) ? params.get("view") : "active";
  const direction = view === "tracking_issues" ? "all" : params.size === 0 ? "inbound"
    : ["inbound", "outbound"].includes(params.get("direction")) ? params.get("direction") : "all";
  if (params.size === 0 || hasLegacySearch() || (view === "tracking_issues" && params.get("direction") !== "all"))
    writeRoute({ direction, view }, true);
  const changed = direction !== activeDirection || view !== activeView;
  activeDirection = direction;
  setView(view);
  if (view === "tracking_issues" && changed) appliedSearch = "";
  byId("query").value = appliedSearch;
  applyingRoute = true;
  try {
    const pickupPage = params.get("page") === "pickups" && pickups.available();
    if (params.get("page") === "pickups" && !pickupPage) writeRoute({ page: null }, true);
    const returning = activePage === "pickups";
    await selectPage(pickupPage ? "pickups" : "packages");
    if (generation !== routeGeneration) return;
    if (showInstallation) {
      if (params.has("installation")) byId("installation").open = params.get("installation") === "open";
      byId("agent-access").open = params.get("agents") === "open";
      byId("amazon").open = ["open", "connect"].includes(params.get("amazon"));
    }
    if (!pickupPage && (initial || changed || returning)) await load();
    if (generation !== routeGeneration) return;
    if (showInstallation) {
      byId("installation").open = params.has("installation") ? params.get("installation") === "open" : installationNeedsAttention;
      byId("agent-access").open = params.get("agents") === "open";
      byId("amazon").open = ["open", "connect"].includes(params.get("amazon"));
    }
    if (showInstallation && params.get("amazon") === "connect") amazonSettings.open();
    const id = params.get("shipment");
    const validId = id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const edit = params.get("edit");
    if (edit === "new") {
      if (!byId("editor").open || editing) openEditor();
    } else if (validId) {
      if (selected?.id !== id || !byId("detail").open) {
        if (!(byId("editor").open && editing?.id === id && edit === "true")) {
          closeEditor();
          try { await show(id); }
          catch (error) {
            if (generation !== routeGeneration || ![403, 404, 410].includes(error.status)) throw error;
            applyingRoute = false;
            writeRoute({ shipment: null, edit: null, section: null }, true);
            closeDetail(false);
            notice("That package is no longer available.", true);
            return;
          }
        }
      }
      if (generation !== routeGeneration) return;
      if (edit === "true" && selected) openEditor(selected);
    } else {
      closeEditor();
      closeDetail();
    }
    const section = params.get("section");
    for (const sectionId of ["correction", "activity", "source-details", "connection"]) {
      const disclosure = byId(sectionId);
      if (disclosure) disclosure.open = section === sectionId ||
        (!section && sectionId === "connection" && Boolean(selected?.sync.last_error));
    }
    if (section && byId("detail").open && ["history", "correction", "activity", "source-details", "connection"].includes(section))
      byId(section)?.scrollIntoView({ block: "start" });
  } finally {
    if (generation === routeGeneration) applyingRoute = false;
  }
}

function notice(text, error = false) {
  setNotice(byId("notice"), text, error ? "error" : "status");
}

async function api(path, options = {}) {
  const headers = { "X-Packages-Request": "1", ...options.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(new URL(path, document.baseURI), {
    ...options,
    headers,
    signal: options.method && options.method !== "GET" ? options.signal
      : options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
  });
  if (response.status === 204) return null;
  const body = await response.json();
  if (!response.ok) {
    throw new ApiError(
      typeof body?.message === "string" && body.message ? body.message : `Request failed (${response.status})`,
      response.status,
      body,
    );
  }
  return body;
}

function guarded(action) {
  return async (event) => {
    if (event) event.preventDefault();
    try {
      await action(event);
    } catch (error) {
      notice(error.message, true);
    }
  };
}

function renderServiceStatus(system, checked) {
  amazonSettings.updateStatus(system.amazon);
  byId("health").hidden = system.provider_enabled;
  byId("health").textContent = system.provider_enabled
    ? ""
    : "Configure a tracking provider before adding packages or changing tracking. Existing records remain available.";
  const status = [
    system.provider_enabled
      ? `${system.pending_syncs} tracking checks scheduled`
      : "Tracking provider not configured",
  ];
  if (checked)
    status.push(`Last checked ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  shell.setVersion(system.version);
  shell.setStatus(status.join(" · "), system.provider_enabled ? system.sync_errors ? "stale" : "ok" : "neutral");
  byId("app-footer").hidden = false;
}

async function connect(signal) {
  const [system, carriers] = await Promise.all([api("v1/system", { signal }), api("v1/carriers", { signal })]);
  signal?.throwIfAborted();
  const carrierField = byId("edit-form").elements.namedItem("carrier");
  carrierField.replaceChildren(element("option", "Auto-detect"));
  carrierField.firstElementChild.value = "";
  for (const carrier of [...carriers, "FedExAccount"]) {
    const option = element("option", carrierOptionLabel(carrier));
    option.value = carrier;
    carrierField.append(option);
  }
  enabledProviders = new Set(system.enabled_providers);
  byId("login").hidden = true;
  byId("startup-connection").hidden = true;
  byId("dashboard").hidden = false;
  byId("directions").hidden = false;
  byId("add").hidden = false;
  deliveryTimeZone = system.delivery_day?.time_zone;
  setOwnerAccess(system.credential_role === "owner", true);
  await pickups.refreshCapabilities();
  signal?.throwIfAborted();
  renderServiceStatus(system, false);
  connected = true;
}

async function openDashboard() {
  try {
    await applyRoute(true);
    initialRoutePending = false;
  } catch (error) {
    notice(`Could not load packages. ${error.message} The list will retry automatically.`, true);
  } finally {
    scheduleRefresh();
  }
}

async function startConnection() {
  connectionController?.abort();
  if (document.hidden) return;
  const controller = new AbortController();
  connectionController = controller;
  if (homeAssistant) {
    byId("login").hidden = true;
    byId("startup-connection").hidden = false;
    byId("connection-status").textContent = "Waiting for Home Assistant to connect. Your packages will open automatically.";
  }
  try {
    await waitForConnection(connect, {
      homeAssistant,
      signal: controller.signal,
      onWaiting(error) {
        byId("connection-status").textContent = error.status === 401
          ? "Waiting for Home Assistant to authenticate this view. Retrying automatically…"
          : error.status === 403
            ? "Home Assistant has not granted access to this view. Check your access to Packages; we’ll keep retrying."
            : "Packages is reconnecting after startup. Retrying automatically…";
      },
    });
    if (!controller.signal.aborted) await openDashboard();
  } catch (error) {
    if (controller.signal.aborted) return;
    byId("login").hidden = false;
    if (![401, 403].includes(error.status)) notice(error.message, true);
  }
}

function setOwnerAccess(owner, reset = false) {
  if (showInstallation === owner && !reset) return;
  showInstallation = owner;
  settings.hidden = !owner || activePage === "pickups";
  amazonSettings.setAccess(owner, reset);
  pickups.setAccess(owner, reset);
  byId("show-pickups").hidden = !pickups.available();
  if (!owner && activePage === "pickups") {
    writeRoute({ page: null }, true);
    selectPage("packages");
  }
  // Role and connection changes invalidate pending credential responses and
  // clear any one-time token before privileged controls can disappear.
  agentSession += 1;
  agentCredentials = [];
  clearAgentToken();
  byId("agent-access").hidden = !showInstallation;
  byId("installation").hidden = !showInstallation;
  byId("agent-list").replaceChildren();
  byId("agent-status").textContent = "";
  byId("agent-error").textContent = "";
  byId("create-agent").textContent = "Create credential";
  setAgentBusy(false);
  installationInitialized = false;
  installationNeedsAttention = false;
  byId("installation-checks").replaceChildren();
  setInstallationSummary(owner ? "Checking…" : "", "neutral");
  byId("backup-date").textContent = "";
  if (!owner) {
    byId("agent-access").open = false;
    byId("installation").open = false;
  } else if (byId("agent-access").open) {
    loadAgents();
  }
  byId("correction").hidden = !owner;
  for (const button of byId("actions").querySelectorAll("[data-owner-only]"))
    button.hidden = !owner;
  for (const action of byId("actions").querySelectorAll("[data-pickup-carrier]"))
    updatePickupAction(action);
}

async function refreshInstallation(generation, signal) {
  const session = agentSession;
  try {
    const report = await api("v1/installation", { signal });
    if (signal.aborted || generation !== listGeneration || session !== agentSession || !showInstallation) return;
    renderInstallation(report);
  } catch (error) {
    if (signal.aborted || generation !== listGeneration || session !== agentSession) return;
    if ([401, 403].includes(error.status)) {
      setOwnerAccess(false);
      return;
    }
    installationNeedsAttention = true;
    setInstallationSummary("Checks unavailable", "warning");
    const row = element("li");
    row.append(element("strong", "Installation checks unavailable"), element("p", error.message));
    byId("installation-checks").replaceChildren(row);
  }
}

function selectShipmentView(view) {
  setView(view);
  find?.setOpen(false);
  if (view === "tracking_issues") {
    activeDirection = "all";
    appliedSearch = "";
    byId("query").value = "";
  }
  saveListRoute();
  updateNavigation();
  void guarded(() => load())();
}

// Keep search and all the counts together. A collapsed search must still
// explain a scoped result and offer a one-tap way back to active packages.
function showSettings() {
  const target = byId("installation").querySelector("summary");
  target.focus({preventScroll: true});
  target.scrollIntoView({block: "start"});
}
byId("installation-attention").addEventListener("click", () => {
  byId("installation").open = true;
  showSettings();
});
const settings = element("button", "Settings");
const shortcuts = [];
let find;
if (shell.header.classList.contains("kit-view-bar")) {
  setButtonIcon(byId("add"), "add", "Add package");
  setButtonIcon(byId("schedule-pickup"), "add", "Schedule pickup");
  find = createSearchToggle(byId("package-tools"), byId("query"), "Search and filter packages");
  byId("schedule-pickup").before(find.button);
  for (const [id, title] of [
    ["active", "Active"], ["out_for_delivery", "Out for delivery"],
    ["in_transit", "In transit"], ["delivered_today", "Delivered today"],
    ["tracking_issues", "Tracking issues"], ["archived", "Archived"],
  ]) {
    const button = element("button", title);
    button.type = "button";
    button.addEventListener("click", () => selectShipmentView(id));
    shortcuts.push(button);
  }
  shortcuts.push(byId("refresh"));
  settings.type = "button";
  settings.addEventListener("click", showSettings);
  createViewMenu(byId("directions"), {actions: [...shortcuts, settings]});
}
byId("reset-scope").addEventListener("click", () => {
  appliedSearch = byId("query").value = "";
  selectShipmentView("active");
  (find?.button ?? byId("query")).focus({preventScroll: true});
});

const groups = {
  attention: "Needs attention",
  out_for_delivery: labels.out_for_delivery,
  available_for_pickup: labels.available_for_pickup,
  in_transit: labels.in_transit,
  expected: labels.expected,
  pre_transit: labels.pre_transit,
  unknown: "Status unknown",
  delivered: labels.delivered,
  cancelled: labels.cancelled,
};

function groupFor(shipment) {
  if (shipment.sync.last_error || shipmentTones[shipment.status] === "danger" ||
      (!manuallyCompleted(shipment) && shipment.sync.registration_state === "rejected"))
    return "attention";
  return Object.hasOwn(groups, shipment.status) ? shipment.status : "unknown";
}

// Reconcile linked rows in place on polls and when adding another cursor.
// Keep the server's ETA order inside each section and a single heading per
// status, even when a later page contains a higher-priority delivery.
function arrangeShipments(list, rows) {
  const headings = new Map([...list.querySelectorAll("[data-heading]")].map(h => [h.dataset.heading, h]));
  const sections = new Map(Object.keys(groups).map(key => [key, []]));
  for (const row of rows) sections.get(row.dataset.group).push(row);
  let position = 0;
  function place(node) {
    const current = list.children.item(position++);
    if (node !== current) list.insertBefore(node, current);
  }
  for (const [key, items] of sections) {
    if (!items.length) continue;
    const heading = headings.get(key) ?? element("h2", groups[key], "kit-group-heading");
    heading.dataset.heading = key;
    heading.id = `shipment-group-${key}`;
    place(heading);
    items.forEach(place);
  }
  while (list.children.length > position) list.lastElementChild.remove();
}

const shipmentFilters = createStatusFilterGroup(byId("summary"), {
  label: "Filter packages by status",
  presentation: "metrics",
  onSelect: selectShipmentView,
});

async function load(append = false) {
  if (append && (!nextPage || listController)) return;
  const more = byId("more");
  const focusMore = append && document.activeElement === more;
  let nextFocus;
  listController?.abort();
  const controller = new AbortController();
  listController = controller;
  byId("refresh").disabled = true;
  byId("refresh").textContent = "Refreshing…";
  byId("list").setAttribute("aria-busy", "true");
  const generation = append ? listGeneration : ++listGeneration;
  const view = activeView;
  const search = appliedSearch;
  const previousWindow = view === "delivered_today" ? shownDeliveryWindow : null;
  if (!append && JSON.stringify([activeDirection, view, search, previousWindow]) !== listScope) {
    nextPage = null;
    more.hidden = true;
  }
  const query = new URLSearchParams({ limit: "50" });
  if (append) {
    byId("more").disabled = true;
    query.set("page_token", nextPage);
  } else {
    if (activeDirection !== "all") query.set("direction", activeDirection);
    query.set("archived", String(view === "archived"));
    query.set("sort", ["delivered", "delivered_today"].includes(view) ? "delivered" : "expected");
    if (view === "active") query.set("active", "true");
    if (view === "delivered") query.set("status", "delivered");
    if (view === "in_transit" || view === "out_for_delivery") query.set("status", view);
    if (view === "exceptions") query.set("exceptions", "true");
    if (view === "tracking_issues") query.set("tracking_issues", "true");
    if (search) query.set("search", search);
  }

  try {
    const systemRequest = api("v1/system", { signal: controller.signal }).then(async system => {
      if (!controller.signal.aborted && generation === listGeneration)
        deliveryTimeZone = system.delivery_day?.time_zone;
      if (!controller.signal.aborted && generation === listGeneration)
        setOwnerAccess(system.credential_role === "owner");
      if (!controller.signal.aborted && generation === listGeneration) await pickups.refreshCapabilities();
      return system;
    });
    // Home Assistant supplies its own day window, including timezone and DST.
    // A remote browser must not substitute a different local calendar day.
    const deliveryDay = view === "delivered_today" ? (await systemRequest).delivery_day : null;
    if (controller.signal.aborted || generation !== listGeneration) return;
    const deliveryWindow = deliveryDay ? `${deliveryDay.date}:${deliveryDay.delivered_after}:${deliveryDay.delivered_before}` : null;
    if (append && view === "delivered_today" && deliveryWindow !== shownDeliveryWindow)
      return load();
    if (deliveryDay && !append) {
      query.set("delivered_after", deliveryDay.delivered_after);
      query.set("delivered_before", deliveryDay.delivered_before);
      query.set("delivered_on", deliveryDay.date);
    }
    const scope = JSON.stringify([activeDirection, view, search, deliveryWindow]);
    const [summary, page, system] = await Promise.all([
      api(activeDirection === "all" ? "v1/summary" : `v1/summary?direction=${activeDirection}`, { signal: controller.signal }),
      view === "delivered_today" && !deliveryDay ? { items: [], next_page: null }
        : api(`v1/packages?${query}`, { signal: controller.signal }),
      systemRequest,
    ]);
    const depth = !append && scope === listScope ? loadedPages : 1;
    const visible = await readVisiblePages(page, depth, controller.signal, next => {
      const cursor = new URLSearchParams({limit: "50", page_token: next});
      return api(`v1/packages?${cursor}`, {signal: controller.signal});
    });
    // A search or archive-filter change owns its whole result, including any
    // pagination requests already in flight for the previous list.
    if (generation !== listGeneration) return;
    shownDeliveryWindow = deliveryWindow;
    listScope = scope;
    loadedPages = append ? loadedPages + 1 : visible.pageCount;
    byId("view-note").hidden = !deliveryDay;
    byId("view-note").textContent = deliveryDay
      ? `Delivered today, ${new Date(`${deliveryDay.date}T12:00:00Z`).toLocaleDateString([], { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" })} · ${deliveryDay.time_zone}`
      : "";
    enabledProviders = new Set(system.enabled_providers);
    if (showInstallation) refreshInstallation(generation, controller.signal);
    renderServiceStatus(system, true);
    updateNavigation();
    shipmentFilters.update([
      { id: "active", label: metricLabels.active, count: summary.active, tone: "neutral" },
      { id: "out_for_delivery", label: metricLabels.out_for_delivery, count: summary.out_for_delivery, tone: "neutral" },
      { id: "delivered", label: metricLabels.delivered, count: summary.delivered, tone: "neutral" },
      { id: "exceptions", label: metricLabels.exceptions, count: summary.exceptions, tone: "danger" },
    ], view);
    const issues = byId("tracking-issues");
    issues.hidden = !system.sync_errors;
    issues.textContent = `${system.sync_errors} tracking ${system.sync_errors === 1 ? "issue" : "issues"} · All directions`;
    issues.setAttribute("aria-pressed", String(view === "tracking_issues"));

    const list = byId("list");
    const focused = document.activeElement;
    const ownedFocus = list.contains(focused);
    const existing = new Map([...list.querySelectorAll("[data-shipment-id]")].map(row => [row.dataset.shipmentId, row]));
    list.querySelector(".empty")?.remove();
    const rows = append ? new Map(existing) : new Map();
    for (const shipment of visible.items) {
      if (rows.has(shipment.id)) continue;
      let row = existing.get(shipment.id);
      if (!row) {
        row = element("a", undefined, "shipment kit-ledger-row");
        row.dataset.shipmentId = shipment.id;
        nextFocus ??= row;
      }
      navigation.bindLink(row, () => {
        const params = route();
        params.set("shipment", shipment.id);
        params.delete("edit");
        if (shipment.sync.last_error) params.set("section", "connection");
        else params.delete("section");
        return params;
      });
      const group = groupFor(shipment);
      row.dataset.group = group;
      row.setAttribute("aria-describedby", `shipment-group-${group}`);
      const copy = element("div", undefined, "shipment-copy");
      const {merchant, title} = shipmentHeading(shipment);
      if (merchant) copy.append(element("span", merchant, "shipment-merchant"));
      copy.append(element("h3", title));
      const delivery = deliveryDescription(shipment, new Date(), deliveryTimeZone, view === "delivered_today");
      const date = element("span", delivery.summary, "shipment-date");
      date.classList.toggle("reported", delivery.reported);
      const deliveryLine = element("p", undefined, "shipment-delivery");
      deliveryLine.append(createCarrierBadge(shipment.tracking?.carrier), date);
      copy.append(deliveryLine);
      const badges = shipmentBadges(shipment, "shipment-badges", group);
      row.replaceChildren(copy);
      if (badges.childElementCount) row.append(badges);
      rows.set(shipment.id, row);
    }
    arrangeShipments(list, rows.values());
    if (ownedFocus && document.activeElement !== focused)
      (focused.isConnected ? focused : list.querySelector(".shipment") ?? find?.button ?? byId("view")).focus({preventScroll: true});
    if (!list.children.length) {
      const empty = element("div", undefined, "empty");
      const messages = {
        active: [
          "No active packages.",
          "Choose Delivered to review completed packages.",
        ],
        delivered: [
          "No delivered packages yet.",
          "Open an active package to mark it delivered.",
        ],
        delivered_today: deliveryDay
          ? ["Nothing delivered today.", "Deliveries appear here when the carrier reports a delivery or you confirm one."]
          : ["Connect Home Assistant", "Packages uses its timezone to look up deliveries for today."],
        out_for_delivery: ["Nothing out for delivery.", "Packages appear here when the carrier starts the delivery run."],
        in_transit: ["Nothing in transit.", "Packages appear here once the carrier reports movement."],
        exceptions: ["No delivery exceptions.", "Carrier-reported exceptions and returns appear here."],
        tracking_issues: ["No tracking issues.", "Tracking errors appear here. New registrations in progress are not errors."],
        all: [
          "No packages yet.",
          "Use Add package when you have a tracking number. New labels do not need a carrier scan.",
        ],
        archived: [
          "No archived packages.",
          "Archived packages are kept here and can be restored from their details.",
        ],
      };
      const [heading, description] = search && !(view === "delivered_today" && !deliveryDay)
        ? [
            "No packages match your search.",
            "Try another title, merchant, order reference, or tracking number.",
          ]
        : messages[view];
      empty.append(element("h2", heading), element("p", description));
      if (search) {
        const clear = element("button", "Clear search", "quiet");
        clear.addEventListener(
          "click",
          guarded(() => {
            appliedSearch = "";
            byId("query").value = "";
            saveListRoute();
            return load();
          }),
        );
        empty.append(clear);
      }
      list.append(empty);
    }
    const count = list.querySelectorAll("[data-shipment-id]").length;
    const noun = count === 1 && !visible.nextPage ? "package" : "packages";
    const descriptions = {
      active: `active ${noun}`, delivered: `delivered ${noun}`, archived: `archived ${noun}`,
      in_transit: `${noun} in transit`, out_for_delivery: `${noun} out for delivery`, delivered_today: `${noun} delivered today`,
      exceptions: `${noun} with delivery exceptions`, tracking_issues: `${noun} with tracking issues`,
    };
    byId("result-count").textContent = view === "delivered_today" && !deliveryDay
      ? "Delivery count unavailable"
      : `${count}${visible.nextPage ? "+" : ""} ${descriptions[view] ?? noun}${search ? " matching your search" : ""}`;
    nextPage = visible.nextPage;
    byId("more").hidden = !nextPage;
  } catch (error) {
    if (generation === listGeneration && error.name !== "AbortError")
      throw error;
  } finally {
    if (generation === listGeneration) {
      more.disabled = false;
      if (focusMore && [document.body, more].includes(document.activeElement)) {
        (nextFocus ?? (more.hidden ? find?.button ?? byId("view") : more)).focus();
      }
      byId("refresh").disabled = false;
      byId("refresh").textContent = "Refresh";
      byId("list").setAttribute("aria-busy", "false");
      listController = null;
    }
  }
}

function renderInstallation(report) {
  const list = byId("installation-checks");
  list.replaceChildren();
  let attention = 0;
  for (const [key, label] of [
    ["backend", "App and database"],
    ["integration", "Home Assistant"],
    ["version", "App / integration versions"],
    ["authentication", "Authentication"],
    ["easypost", "EasyPost"],
    ["backup", "Backup"],
  ]) {
    const check = report[key];
    const needsAttention = ["attention", "unavailable"].includes(check.status);
    if (needsAttention) attention += 1;
    const row = element("li");
    const state = {
      pass: { label: "Passed", tone: "success" },
      attention: { label: "Needs attention", tone: "warning" },
      unavailable: { label: "Unavailable", tone: "warning" },
      not_applicable: { label: "Optional", tone: "neutral" },
    }[check.status] ?? { label: "Unknown", tone: "neutral" };
    row.append(
      element("strong", label),
      createStatusBadge(state.label, state.tone),
      element("p", check.message),
    );
    if (check.checked_at) {
      row.append(element("p", `Last checked: ${new Date(check.checked_at * 1000).toLocaleString()}.`, "muted"));
    }
    list.append(row);
  }
  byId("backup-date").textContent = report.last_backup
    ? `Last covering backup: ${new Date(report.last_backup * 1000).toLocaleString()}.`
    : "";
  setInstallationSummary(
    attention ? `${attention} check${attention === 1 ? " needs" : "s need"} attention` : "Checks passed",
    attention ? "warning" : "neutral",
  );
  const installation = byId("installation");
  installationNeedsAttention = attention > 0;
  installation.hidden = false;
  if (!installationInitialized) {
    const params = route();
    byId("installation").open = params.has("installation")
      ? params.get("installation") === "open" : attention > 0;
    installationInitialized = true;
  }
}

byId("check-installation").addEventListener("click", guarded(async () => {
  const session = agentSession;
  const button = byId("check-installation");
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const report = await api("v1/installation/check", { method: "POST" });
    if (session === agentSession && showInstallation) renderInstallation(report);
  } catch (error) {
    if (session !== agentSession) return;
    if ([401, 403].includes(error.status)) setOwnerAccess(false);
    else throw error;
  } finally {
    button.disabled = false;
    button.textContent = "Run checks";
  }
}));

function clearAgentToken() {
  agentTokenGeneration += 1;
  issuedAgentId = null;
  byId("agent-token").value = "";
  byId("agent-token").type = "password";
  byId("agent-secret").hidden = true;
  byId("agent-copy-status").textContent = "";
  byId("show-agent-token").textContent = "Show token";
  byId("show-agent-token").setAttribute("aria-pressed", "false");
}

function setAgentBusy(busy) {
  agentBusy = busy;
  byId("create-agent").disabled = busy;
  byId("agent-name").disabled = busy;
  setButtonBusy(byId("refresh-agents"), busy);
  byId("agent-list").setAttribute("aria-busy", String(busy));
  for (const button of byId("agent-list").querySelectorAll("button")) {
    button.disabled = busy;
  }
}

function renderAgents() {
  const list = byId("agent-list");
  list.replaceChildren();
  if (!agentCredentials.length) {
    list.append(
      element("li", "No agent credentials. Create one when you are ready to connect an agent.", "muted"),
    );
    return;
  }
  for (const credential of agentCredentials) {
    const row = element("li", undefined, "agent-credential");
    const description = element("div");
    const created = element(
      "time",
      `Created ${new Date(credential.created_at).toLocaleString()}`,
    );
    created.dateTime = credential.created_at;
    description.append(element("strong", credential.name), created);
    const revoke = element("button", "Revoke", "quiet");
    revoke.type = "button";
    revoke.disabled = agentBusy;
    revoke.setAttribute("aria-label", `Revoke access for ${credential.name}`);
    revoke.addEventListener("click", () => revokeAgent(credential, revoke));
    row.append(description, revoke);
    list.append(row);
  }
}

async function loadAgents() {
  if (!showInstallation || agentBusy) return;
  const session = agentSession;
  setAgentBusy(true);
  byId("agent-error").textContent = "";
  byId("agent-status").textContent = "Loading agent credentials…";
  try {
    const page = await api("v1/agents");
    if (session !== agentSession) return;
    agentCredentials = page.items;
    if (
      issuedAgentId &&
      !agentCredentials.some((item) => item.id === issuedAgentId)
    ) {
      clearAgentToken();
      byId("agent-status").textContent = "The displayed credential was revoked. Its token has been cleared.";
    } else {
      byId("agent-status").textContent = "";
    }
    renderAgents();
  } catch (error) {
    if (session === agentSession) {
      if ([401, 403].includes(error.status)) {
        setOwnerAccess(false);
        return;
      }
      byId("agent-status").textContent = "";
      byId("agent-error").textContent = `Could not load credentials. ${error.message} Use Refresh credentials to retry.`;
    }
  } finally {
    if (session === agentSession) setAgentBusy(false);
  }
}

async function revokeAgent(credential, button) {
  if (!showInstallation || agentBusy) return;
  const session = agentSession;
  setAgentBusy(true);
  button.textContent = "Revoking…";
  byId("agent-error").textContent = "";
  byId("agent-status").textContent = `Revoking access for ${credential.name}…`;
  try {
    await api(`v1/agents/${credential.id}`, { method: "DELETE" });
    if (session !== agentSession) return;
    agentCredentials = agentCredentials.filter((item) => item.id !== credential.id);
    if (issuedAgentId === credential.id) clearAgentToken();
    renderAgents();
    byId("agent-status").textContent = `Access revoked for ${credential.name}.`;
  } catch (error) {
    if (session === agentSession) {
      byId("agent-status").textContent = "";
      byId("agent-error").textContent = `Could not confirm revocation for ${credential.name}. ${error.message} Refresh credentials to check before retrying.`;
    }
  } finally {
    if (session === agentSession) {
      button.textContent = "Revoke";
      setAgentBusy(false);
    }
  }
}

byId("agent-access").addEventListener("toggle", () => {
  if (byId("agent-access").open) {
    loadAgents();
  } else {
    const hadToken = Boolean(issuedAgentId);
    clearAgentToken();
    if (hadToken) byId("agent-status").textContent = "Token cleared from this tab. If you did not save it, revoke that credential and create a new one.";
  }
});

byId("refresh-agents").addEventListener("click", loadAgents);
byId("agent-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!showInstallation || agentBusy) return;
  const name = byId("agent-name").value.trim();
  if (!name) {
    byId("agent-error").textContent = "Enter a name for this agent.";
    byId("agent-name").focus();
    return;
  }
  const session = agentSession;
  const hadToken = Boolean(issuedAgentId);
  clearAgentToken();
  const generation = agentTokenGeneration;
  setAgentBusy(true);
  byId("create-agent").textContent = "Creating…";
  byId("agent-error").textContent = "";
  byId("agent-status").textContent = "Creating agent credential…";
  try {
    const created = await api("v1/agents", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    if (session !== agentSession) return;
    agentCredentials.unshift(created.credential);
    renderAgents();
    byId("agent-form").reset();
    if (generation === agentTokenGeneration && byId("agent-access").open) {
      issuedAgentId = created.credential.id;
      byId("agent-secret-title").textContent = `Save the token for ${created.credential.name}`;
      byId("agent-token").value = created.token;
      byId("agent-secret").hidden = false;
      byId("agent-status").textContent = "Credential created. Copy the token now; it cannot be shown again.";
      byId("agent-token").focus();
    } else {
      byId("agent-status").textContent = `${created.credential.name} was created, but its one-time token was dismissed. Revoke it and create a new credential.`;
    }
  } catch (error) {
    if (session === agentSession) {
      byId("agent-status").textContent = "";
      byId("agent-error").textContent = `Could not confirm credential creation. ${error.message} Refresh credentials before retrying; revoke any new credential whose token you did not receive.${hadToken ? " The previous token was cleared. If you did not save it, revoke that credential and create another." : ""}`;
    }
  } finally {
    if (session === agentSession) {
      byId("create-agent").textContent = "Create credential";
      setAgentBusy(false);
    }
  }
});

byId("copy-agent-token").addEventListener("click", async () => {
  const input = byId("agent-token");
  if (!input.value) return;
  const generation = agentTokenGeneration;
  const button = byId("copy-agent-token");
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(input.value);
    if (generation === agentTokenGeneration) byId("agent-copy-status").textContent = "Token copied.";
  } catch {
    if (generation !== agentTokenGeneration) return;
    input.type = "text";
    byId("show-agent-token").textContent = "Hide token";
    byId("show-agent-token").setAttribute("aria-pressed", "true");
    input.focus();
    input.select();
    byId("agent-copy-status").textContent = "Automatic copying is unavailable here. The token is selected; use your device’s Copy command.";
  } finally {
    button.disabled = false;
  }
});

byId("show-agent-token").addEventListener("click", () => {
  const input = byId("agent-token");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  byId("show-agent-token").textContent = show ? "Hide token" : "Show token";
  byId("show-agent-token").setAttribute("aria-pressed", String(show));
});

byId("dismiss-agent-token").addEventListener("click", () => {
  clearAgentToken();
  byId("agent-status").textContent = "Token dismissed. If you did not save it, revoke that credential and create a new one.";
  byId("agent-name").focus();
});
window.addEventListener("pagehide", clearAgentToken);
window.addEventListener("pagehide", () => amazonSettings.clear());

async function refreshDashboard() {
  if (listController || document.hidden || byId("dashboard").hidden) return;
  if (initialRoutePending) {
    await applyRoute(true);
    initialRoutePending = false;
    notice("");
    return;
  }
  await load();
  if (selected && byId("detail").open && !byId("editor").open &&
      !byId("override-form").elements.namedItem("reason").value.trim())
    await show(selected.id, true);
  notice("");
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (document.hidden || byId("dashboard").hidden) return;
  refreshTimer = setTimeout(async () => {
    try {
      await refreshDashboard();
    } catch (error) {
      notice(
        `Could not refresh packages. ${error.message} Use Refresh to retry.`,
        true,
      );
    } finally {
      scheduleRefresh();
    }
  }, 30_000);
}

// Stacking the history can move a focused correction below the scrollport.
const detailBody = byId("detail-body");
new ResizeObserver(() => {
  const field = document.activeElement;
  if (field && detailBody.contains(field)) {
    field.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}).observe(detailBody);

function closeDetail(updateUrl = true) {
  if (updateUrl) writeRoute({ shipment: null, edit: null, section: null }, false, true);
  detailGeneration += 1;
  selected = null;
  eventsPage = null;
  loadingEvents = false;
  if (byId("detail").open) byId("detail").close();
}

function closeEditor(updateUrl = true) {
  const reopen = updateUrl && !applyingRoute ? editing?.id : null;
  if (updateUrl) writeRoute({ edit: null }, false, true);
  editorGeneration += 1;
  editing = null;
  createKey = null;
  submittedCreatePayload = null;
  setEditorSaving(false);
  if (byId("editor").open) byId("editor").close();
  if (reopen) guarded(() => show(reopen))();
}

function usesLegacyBetterTrucks(shipment) {
  return shipment?.tracking?.carrier === "BetterTrucks" && shipment.sync.provider === "easypost";
}

function openEditor(shipment = null) {
  closeDetail(false);
  writeRoute({ edit: shipment ? "true" : "new", shipment: shipment?.id || null });
  editorGeneration += 1;
  editing = shipment;
  createKey = shipment ? null : crypto.randomUUID();
  submittedCreatePayload = null;
  setEditorSaving(false);
  const form = byId("edit-form");
  form.reset();
  const switchField = byId("better-trucks-switch");
  switchField.hidden = !usesLegacyBetterTrucks(shipment);
  form.elements.namedItem("switch_to_aftership").disabled = switchField.hidden;
  byId("edit-error").textContent = "";
  byId("edit-title").textContent = shipment ? "Edit package" : "Add package";
  if (shipment) {
    for (const [key, value] of Object.entries({
      title: shipment.title,
      direction: shipment.direction,
      merchant: shipment.merchant,
      order_reference: shipment.order_reference,
      carrier: shipment.tracking?.carrier === "FedEx" ? "FedExAccount" : shipment.tracking?.carrier,
      number: shipment.tracking?.number,
      recipient_url: shipment.tracking?.recipient_url,
      signature_required: shipment.signature_required == null ? "" : String(shipment.signature_required),
    })) {
      form.elements.namedItem(key).value = value || "";
    }
  }
  updateRecipientField();
  byId("editor").showModal();
}

function updateRecipientField() {
  const form = byId("edit-form");
  const required = form.elements.namedItem("carrier").value === "DoorDash";
  const field = form.elements.namedItem("recipient_url");
  byId("recipient-url-field").hidden = !required;
  field.required = required;
  field.disabled = !required;
}

function setEditorSaving(saving) {
  savingEditor = saving;
  byId("shipment-fields").disabled = saving;
  byId("save").disabled = saving;
  byId("save").textContent = saving ? "Saving…" : "Save package";
  byId("edit-status").textContent = saving ? "Verifying tracking and saving your package." : "";
}

function currentDetail(id, generation) {
  return (
    generation === detailGeneration &&
    selected?.id === id &&
    byId("detail").open
  );
}

function dateLabel(value, fallback = "Not reported") {
  if (value == null || value === "") return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString([], {
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}


function renderCarrierHistory(tracking, provider) {
  const list = byId("carrier-events");
  list.replaceChildren();
  const events = [...(tracking?.events || [])].sort((left, right) =>
    (Date.parse(right.datetime) || 0) - (Date.parse(left.datetime) || 0));
  byId("carrier-history-note").textContent = tracking?.events_truncated
    ? "Showing the most recent 512 carrier events. Earlier events exceeded the history limit."
    : events.length ? "" : provider === "doordash"
      ? "DoorDash recipient tracking provides status and delivery dates here; scan history is unavailable."
      : "The carrier has not reported any scan events yet.";
  for (const event of events) {
    const item = element("li", undefined, "carrier-event");
    item.dataset.tone = shipmentTones[event.status] ?? "neutral";
    const heading = element("div", undefined, "event-heading");
    heading.append(statusBadge(event.status));
    const time = element(event.datetime ? "time" : "span", dateLabel(event.datetime, "Time not reported"));
    if (event.datetime) time.dateTime = event.datetime;
    heading.append(time);
    item.append(heading);
    if (event.message) item.append(element("p", event.message, "event-message"));
    if (event.description && event.description !== event.message)
      item.append(element("p", event.description, "event-description"));
    const location = event.tracking_location;
    const place = location ? [location.city, location.state, location.zip, location.country]
      .filter(Boolean).join(", ") : "";
    const details = [place, event.source, event.status_detail?.replaceAll("_", " "), event.carrier_code]
      .filter(Boolean).join(" · ");
    if (details) item.append(element("p", details, "event-meta"));
    if (location && (location.city || location.state)) {
      const query = [location.city, location.state, location.country].filter(Boolean).join(", ");
      const map = element("a", "View location on map ↗", "event-map");
      const url = new URL("https://www.openstreetmap.org/search");
      url.searchParams.set("query", query);
      map.href = url.href;
      map.target = "_blank";
      map.rel = "noopener noreferrer";
      item.append(map);
    }
    list.append(item);
  }
}

async function show(id, preserveView = false, section = route().get("section")) {
  writeRoute({ shipment: id, edit: null, section });
  const generation = ++detailGeneration;
  if (!preserveView) selected = null;
  let shipment;
  try {
    shipment = await api(`v1/packages/${id}`);
  } catch (error) {
    if (generation === detailGeneration) throw error;
    return null;
  }
  if (generation !== detailGeneration) return null;
  if (preserveView && byId("override-form").elements.namedItem("reason").value.trim()) return generation;
  const view = preserveView && selected?.id === id ? {
    scroll: byId("detail-body").scrollTop,
    status: byId("override-form").elements.namedItem("status").value,
    pickupSetup: !byId("pickup-setup").hidden,
    disclosures: [...byId("detail").querySelectorAll("details[id]")].map(node => [node.id, node.open]),
  } : null;
  selected = shipment;
  const {merchant, title} = shipmentHeading(shipment);
  byId("detail-merchant").textContent = merchant;
  byId("detail-merchant").hidden = !merchant;
  byId("detail-title").textContent = title;
  const content = byId("detail-content");
  content.replaceChildren();
  const hero = element("div", undefined, "detail-hero");
  const badges = shipmentBadges(shipment, "detail-badges");
  hero.append(badges);
  const links = element("div", undefined, "tracking-links");
  for (const [label, url] of trackingLinks(shipment)) {
    const link = element("a", `${label} ↗`);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    links.append(link);
  }
  if (links.children.length) hero.append(links);
  content.append(hero);

  const overview = element("dl", undefined, "kit-detail-list");
  const copyStatus = element("p", undefined, "muted");
  copyStatus.setAttribute("role", "status");
  const fact = (label, value, copyable = false) => {
    const field = element("dd");
    const text = element("span", value);
    field.append(text);
    if (copyable) {
      const copy = element("button", "Copy", "quiet copy-reference");
      copy.type = "button";
      copy.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(value);
          copyStatus.textContent = `${label} copied.`;
        } catch {
          const selection = getSelection();
          if (selection) selection.selectAllChildren(text);
          copyStatus.textContent = `Use your device’s Copy command for the ${label.toLowerCase()}.`;
        }
      });
      field.append(copy);
    }
    overview.append(element("dt", label), field);
  };
  const delivery = deliveryDescription(shipment, new Date(), deliveryTimeZone);
  fact(delivery.label, delivery.value);
  fact("Carrier", carrierLabel(shipment.tracking.carrier));
  fact("Tracking number", shipment.tracking.number, true);
  if (shipment.order_reference) fact("Order reference", shipment.order_reference, true);
  fact("Signature", signatureLabel(shipment));
  if (shipment.carrier_tracking?.signed_by) fact("Signed by", shipment.carrier_tracking.signed_by);
  content.append(overview, copyStatus);

  if (shipment.status_override) {
    const correction = element("div", undefined, "correction-notice");
    correction.append(element("strong", "Manually corrected"),
      element("p", shipment.status_override.reason),
      element("span", `Carrier reports: ${labels[shipment.carrier_status] || "Not reported"}`));
    content.append(correction);
  }

  const provider = element("details", undefined, "kit-disclosure");
  provider.id = "connection";
  const configuration = configurationIssue(shipment.sync);
  const configured = enabledProviders.has(shipment.sync.provider);
  const retrying = !configuration && shipment.sync.last_error && shipment.sync.next_attempt_at != null;
  const providerState = manuallyCompleted(shipment) ? "Stopped after manual completion" : configuration?.label || (shipment.sync.last_error ? retrying ? "Retry scheduled" : "Needs attention"
    : !configured ? "Not configured" : shipment.sync.last_success_at ? "Connected" : "Waiting for first check");
  provider.append(element("summary", `Tracking connection · ${providerState}`));
  if (shipment.sync.last_error) {
    const issue = element("div", undefined, `tracking-problem${retrying ? " retrying" : ""}`);
    issue.append(element("strong", configuration?.label || (retrying ? "Tracking will retry automatically" : "Tracking needs attention")),
      element("p", shipment.sync.last_error));
    const next = shipment.sync.next_attempt_at;
    issue.append(element("p", configuration
      ? configuration.instruction
      : !configured
      ? "Your package is saved. Configure the tracking provider to resume updates."
      : retrying
        ? next * 1000 > Date.now() ? `Your package is saved. Next retry ${dateLabel(next * 1000)}.`
          : "Your package is saved. Waiting for the next retry."
        : "Your package is saved. Review the carrier and provider support before retrying.", "retry-timing"));
    if (configuration?.reconnect && showInstallation) {
      const reconnect = element("button", "Reconnect Amazon", "quiet");
      reconnect.type = "button";
      reconnect.addEventListener("click", () => {
        userNavigation();
        closeDetail(false);
        writeRoute({ shipment: null, edit: null, section: null, amazon: "connect" });
        amazonSettings.open();
      });
      issue.append(reconnect);
    }
    provider.append(issue);
  }
  const fields = element("dl", undefined, "kit-detail-list");
  const detail = (label, value) => fields.append(element("dt", label), element("dd", value));
  detail("Provider", providerNames[shipment.sync.provider] || "Tracking provider");
  detail("Registration", shipment.sync.registration_state === "registered" ? "Registered" : manuallyCompleted(shipment) ? "Not registered; tracking stopped" : shipment.sync.registration_state === "configuration_required" ? "Configuration required; saved locally" : shipment.sync.registration_state === "rejected" ? "Needs attention; review provider error" : "Pending registration; saved locally");
  if (shipment.sync.error_code) detail("Error code", shipment.sync.error_code);
  if (shipment.sync.provider_error_code) detail("Provider error code", shipment.sync.provider_error_code);
  if (shipment.sync.provider_status) detail("Provider response", `HTTP ${shipment.sync.provider_status}`);
  detail("Last successful sync", dateLabel(shipment.sync.last_success_at, "Not checked"));
  detail("Next check", shipment.sync.next_attempt_at == null ? "Not scheduled"
    : dateLabel(shipment.sync.next_attempt_at * 1000));
  if (shipment.sync.tracker_id) detail("Tracker ID", shipment.sync.tracker_id);
  provider.append(fields);
  provider.open = Boolean(shipment.sync.last_error);
  content.append(provider);
  linkDisclosure(provider);

  byId("sources").replaceChildren();
  if (shipment.sources.length) {
    const sources = element("details", undefined, "kit-disclosure");
    sources.id = "source-details";
    sources.append(element("summary", `Sources (${shipment.sources.length})`));
    for (const source of shipment.sources)
      sources.append(element("p", `${source.namespace} / ${source.key}`, "detail-item"));
    byId("sources").append(sources);
    linkDisclosure(sources);
  }
  renderCarrierHistory(shipment.carrier_tracking, shipment.sync.provider);

  const actions = byId("actions");
  actions.replaceChildren();
  const pickupSetup = byId("pickup-setup");
  pickupSetup.hidden = true;
  pickupSetup.textContent = "";
  const button = (label, action, ownerOnly = false) => {
    const node = element("button", label, "quiet");
    if (ownerOnly) node.dataset.ownerOnly = "true";
    node.hidden = ownerOnly && !showInstallation;
    node.addEventListener("click", guarded(() => { userNavigation(); return action(); }));
    actions.append(node);
    return node;
  };
  if (shipment.tracking && !shipment.archived)
    button("Refresh tracking", () => mutate("refresh", "POST"));
  if (!shipment.archived && shipment.direction === "inbound" &&
      shipment.tracking?.carrier === "AmazonMcf" && shipment.sync.provider === "aftership")
    button("Use Amazon Account tracking", () => mutate("amazon", "POST"), true);
  if (!shipment.archived && shipment.direction === "outbound" && shipment.tracking &&
      shipment.status === "pre_transit") {
    const action = button("Schedule pickup", () => {
      const carrier = pickups.carrierStatus(shipment.tracking.carrier);
      if (!carrier) return;
      if (!carrier.configured) {
        pickupSetup.hidden = !pickupSetup.hidden;
        action.setAttribute("aria-expanded", String(!pickupSetup.hidden));
        if (!pickupSetup.hidden) pickupSetup.scrollIntoView({ block: "nearest" });
        return;
      }
      const tracking = shipment.tracking.number;
      closeDetail();
      return pickups.open([tracking]);
    }, true);
    action.dataset.pickupCarrier = shipment.tracking.carrier;
    pickupSetup.hidden = !view?.pickupSetup;
    updatePickupAction(action);
  }
  if (shipment.status_override)
    button("Clear correction", () => mutate("status-override", "DELETE"), true);
  button(shipment.archived ? "Restore" : "Archive", () =>
    mutate("archive", shipment.archived ? "DELETE" : "PUT"), true,
  );
  if (!preserveView) {
    for (const id of ["correction", "activity"]) byId(id).open = route().get("section") === id;
  }
  byId("correction").hidden = !showInstallation;
  byId("override-form").reset();
  byId("detail-error").textContent = "";
  byId("events").replaceChildren();
  eventsPage = null;
  loadingEvents = false;
  byId("more-events").hidden = true;
  byId("more-events").disabled = false;
  if (!byId("detail").open) byId("detail").showModal();
  if (!preserveView) byId("detail-body").scrollTop = 0;
  await loadEvents();
  if (view && currentDetail(id, generation)) {
    for (const [sectionId, open] of view.disclosures) {
      if (byId(sectionId)) byId(sectionId).open = open;
    }
    byId("override-form").elements.namedItem("status").value = view.status;
    byId("detail-body").scrollTop = view.scroll;
  }
  return generation;
}

async function loadEvents() {
  if (!selected || loadingEvents || !byId("detail").open) return;
  const id = selected.id;
  const generation = detailGeneration;
  const query = new URLSearchParams({ limit: "50" });
  if (eventsPage) query.set("page_token", eventsPage);
  loadingEvents = true;
  byId("more-events").disabled = true;
  try {
    const page = await api(`v1/packages/${id}/events?${query}`);
    if (!currentDetail(id, generation)) return;
    for (const event of page.items) {
      const actor = Object.hasOwn(providerNames, event.actor_id) ? providerNames[event.actor_id] : event.actor_id;
      const item = element("li");
      item.append(element("strong", event.detail), element("span", actor, "event-actor"));
      const time = element("time", dateLabel(event.at));
      time.dateTime = event.at;
      item.append(time);
      if (event.snapshot) {
        const snapshot = event.snapshot;
        const details = element("details", undefined, "kit-disclosure");
        const fields = element("dl", undefined, "kit-detail-list");
        const values = [
          ["Title", snapshot.title],
          ["Status", labels[snapshot.status]],
          [
            "Tracking",
            snapshot.tracking
              ? `${carrierLabel(snapshot.tracking.carrier, "Auto-detect carrier")} · ${snapshot.tracking.number}`
              : "Not set",
          ],
          ["Merchant", snapshot.merchant || "Not set"],
          ["Order reference", snapshot.order_reference || "Not set"],
          [
            "Carrier status",
            snapshot.carrier_status
              ? labels[snapshot.carrier_status]
              : "Not checked",
          ],
          [
            "Manual correction",
            snapshot.status_override
              ? `${labels[snapshot.status_override.status]} · ${snapshot.status_override.reason} (${snapshot.status_override.actor_id})`
              : "None",
          ],
          ["Archived", snapshot.archived ? "Yes" : "No"],
          ["Revision", String(snapshot.revision)],
        ];
        for (const [label, value] of values) {
          fields.append(element("dt", label), element("dd", value));
        }
        details.append(element("summary", "Record at this point"), fields);
        item.append(details);
      }
      byId("events").append(item);
    }
    eventsPage = page.next_page;
    byId("more-events").textContent = "More history";
    byId("more-events").hidden = !eventsPage;
  } catch (error) {
    if (currentDetail(id, generation)) {
      byId("detail-error").textContent = error.message;
      byId("more-events").textContent = "Retry history";
      byId("more-events").hidden = false;
    }
  } finally {
    if (currentDetail(id, generation)) {
      loadingEvents = false;
      byId("more-events").disabled = false;
    }
  }
}

async function mutate(path, method, body) {
  if (!selected || !byId("detail").open) return;
  const { id, revision } = selected;
  const generation = detailGeneration;
  try {
    await api(`v1/packages/${id}/${path}`, {
      method,
      headers: { "If-Match": `"${revision}"` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const refreshedGeneration = currentDetail(id, generation)
      ? await show(id)
      : null;
    await load();
    if (currentDetail(id, refreshedGeneration)) notice("Saved.");
  } catch (error) {
    if (currentDetail(id, generation))
      byId("detail-error").textContent = editError(error);
  }
}

byId("detail-edit").addEventListener("click", () => {
  if (!selected) return;
  userNavigation();
  openEditor(selected);
});
byId("add").addEventListener("click", () => { userNavigation(); openEditor(); });
byId("search").addEventListener(
  "submit",
  guarded(() => {
    appliedSearch = byId("query").value.trim();
    find?.setOpen(false);
    saveListRoute();
    updateNavigation();
    return load();
  }),
);
byId("query").addEventListener("input", guarded(() => {
  if (byId("query").value.trim() || !appliedSearch) return;
  appliedSearch = "";
  saveListRoute();
  updateNavigation();
  return load();
}));
byId("view").addEventListener(
  "change",
  () => selectShipmentView(byId("view").value),
);
byId("tracking-issues").addEventListener("click", () => selectShipmentView("tracking_issues"));
byId("refresh").addEventListener("click", guarded(refreshDashboard));
document.addEventListener("visibilitychange", () => {
  clearTimeout(refreshTimer);
  if (!connected) {
    if (document.hidden) connectionController?.abort();
    else startConnection();
    return;
  }
  if (!document.hidden) {
    guarded(async () => {
      try {
        await pickups.refreshCapabilities();
        await refreshDashboard();
      } finally {
        scheduleRefresh();
      }
    })();
  }
});
byId("more").addEventListener(
  "click",
  guarded(() => load(true)),
);
byId("more-events").addEventListener("click", guarded(loadEvents));
byId("edit-form").elements.namedItem("carrier").addEventListener("change", updateRecipientField);
byId("login").addEventListener(
  "submit",
  guarded(async () => {
    token = byId("login").elements.namedItem("token").value;
    await connect();
    byId("login").reset();
    notice("");
    await openDashboard();
  }),
);

document.querySelectorAll("[data-close]").forEach((button) => {
  button.addEventListener("click", () => {
    userNavigation();
    if (button.dataset.close === "detail") closeDetail();
    else closeEditor();
  });
});
for (const [id, close] of [["detail", closeDetail], ["editor", closeEditor]]) {
  dismissOnBackdrop(byId(id), () => {
    userNavigation();
    close();
  });
}
// Invalidate on Escape before its queued close event. Close events belonging
// to a dismissed dialog must not cancel a newer detail request still loading.
byId("detail").addEventListener("cancel", (event) => {
  event.preventDefault();
  userNavigation();
  closeDetail();
});
byId("editor").addEventListener("cancel", (event) => {
  event.preventDefault();
  userNavigation();
  closeEditor();
});
byId("detail").addEventListener("close", () => {
  if (!byId("detail").open && selected) closeDetail();
});
byId("editor").addEventListener("close", () => {
  if (!byId("editor").open && (editing || createKey)) closeEditor();
});

byId("edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (savingEditor || !byId("editor").open) return;
  const generation = editorGeneration;
  const shipment = editing;
  const form = event.target;
  const values = Object.fromEntries(new FormData(form));
  const input = {
    title: values.title,
    direction: values.direction,
    merchant: values.merchant || null,
    order_reference: values.order_reference || null,
    signature_required: values.signature_required === "" ? null : values.signature_required === "true",
    tracking: {
      carrier: values.carrier.trim() || null,
      number: values.number.trim(),
      recipient_url: values.carrier === "DoorDash" ? values.recipient_url.trim() || null : null,
    },
  };
  if (values.switch_to_aftership === "on") {
    if (input.tracking.carrier !== shipment.tracking.carrier ||
        input.tracking.number !== shipment.tracking.number) {
      byId("edit-error").textContent = "Keep the original carrier and tracking number to switch to the existing AfterShip tracker.";
      return;
    }
    delete input.tracking;
    input.adopt_existing_aftership = true;
  }
  const payload = JSON.stringify(input);
  if (!shipment) {
    if (submittedCreatePayload !== null && submittedCreatePayload !== payload)
      createKey = crypto.randomUUID();
    submittedCreatePayload = payload;
  }
  const key = createKey;
  byId("edit-error").textContent = "";
  setEditorSaving(true);
  try {
    const headers = shipment
      ? { "If-Match": `"${shipment.revision}"` }
      : { "Idempotency-Key": key };
    const saved = await api(shipment ? `v1/packages/${shipment.id}` : "v1/packages", {
      method: shipment ? "PATCH" : "POST",
      headers,
      body: payload,
    });
    const current = generation === editorGeneration && byId("editor").open;
    if (current) {
      closeEditor(false);
      await show(saved.id);
    }
    await load();
    if (current) notice("Package saved.");
  } catch (error) {
    if (generation === editorGeneration && byId("editor").open)
      byId("edit-error").textContent = editError(error);
  } finally {
    if (generation === editorGeneration) {
      setEditorSaving(false);
    }
  }
});

byId("override-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.target));
  await mutate("status-override", "PUT", values);
});

function linkDisclosure(disclosure) {
  disclosure.querySelector("summary").addEventListener("click", () => {
    userNavigation();
    requestAnimationFrame(() => {
      if (!byId("detail").open) return;
      if (disclosure.open) writeRoute({ section: disclosure.id });
      else if (route().get("section") === disclosure.id) writeRoute({ section: null });
    });
  });
}

for (const id of ["correction", "activity"]) linkDisclosure(byId(id));
for (const [id, key] of [["installation", "installation"], ["agent-access", "agents"], ["amazon", "amazon"]]) {
  byId(id).querySelector("summary").addEventListener("click", () => {
    userNavigation();
    requestAnimationFrame(() => writeRoute({ [key]: byId(id).open ? "open" : "closed" }));
  });
}

for (const link of byId("directions").querySelectorAll("a")) {
  link.addEventListener("focus", () => link.scrollIntoView({ block: "nearest", inline: "nearest" }));
  link.addEventListener("click", (event) => {
    if (!isPlainNavigationClick(event) || (link.id === "show-pickups" && !pickups.available())) return;
    event.preventDefault();
    userNavigation();
    if (link.id === "show-pickups") {
      closeEditor(false);
      closeDetail(false);
      writeRoute({ page: "pickups", shipment: null, edit: null, section: null });
      void guarded(() => selectPage("pickups"))();
    } else {
      activeDirection = link.dataset.direction;
      setView(viewForDirection(activeDirection));
      saveListRoute();
      selectPage("packages");
      void guarded(() => load())();
    }
  });
}
document.querySelector(".wordmark").addEventListener("click", (event) => {
  if (!isPlainNavigationClick(event)) return;
  event.preventDefault();
  navigation.go(new URLSearchParams({ direction: "inbound", view: "active" }));
});
updateNavigation();
navigation.start();
window.addEventListener("pagehide", () => {
  connectionController?.abort();
  clearTimeout(refreshTimer);
});
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  if (!connected) startConnection();
  else pickups.refreshCapabilities().then(scheduleRefresh);
});
byId("retry-connection").addEventListener("click", startConnection);

byId("add").hidden = true;
startConnection();
