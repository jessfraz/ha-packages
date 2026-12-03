export const providerNames = { easypost: "EasyPost", aftership: "AfterShip", doordash: "DoorDash", amazon_account: "Amazon Account" };

// Tracking products can share a carrier brand while using different account
// labels or public tracking routes. Only documented routes are enabled here.
const carrierProducts = {
  Accurate: { brand: "accurate", label: "Accurate Courier Express" },
  AmazonAccount: { brand: "amazon", route: "amazon", label: "Amazon Account" },
  AmazonMcf: { brand: "amazon-shipping", label: "Amazon MCF", note: "AfterShip", route: "swiship" },
  AmazonMws: { brand: "amazon", label: "Amazon MWS" },
  AmazonShipping: { brand: "amazon-shipping", route: "amazon", label: "Amazon Shipping" },
  APC: { brand: "apc", label: "APC Postal Logistics" },
  AsendiaUsa: { brand: "asendiausa", label: "Asendia USA" },
  AustraliaPost: { brand: "australiapost", label: "Australia Post" },
  AxlehireV3: { brand: "jitsu", label: "AxleHire", note: "legacy Jitsu product" },
  BetterTrucks: { brand: "bettertrucks", route: "bettertrucks", label: "Better Trucks", note: "AfterShip" },
  Bluestreak: { brand: "bluestreak", label: "Blue Streak" },
  CanadaPost: { brand: "canadapost", label: "Canada Post" },
  Canpar: { brand: "canpar" },
  ColumbusLastMile: { brand: "columbuslastmile", label: "CDL Last Mile Solutions" },
  CourierExpress: { brand: "courierexpress", label: "Courier Express" },
  CouriersPlease: { brand: "couriersplease" },
  CSLogistics: { brand: "cslogistics", label: "CS Logistics" },
  DaiPost: { brand: "daipost", label: "DAI Post" },
  DeutschePost: { brand: "deutschepost", label: "Deutsche Post" },
  DeutschePostUK: { brand: "deutschepost", label: "Deutsche Post UK" },
  DHL: { brand: "dhl", route: "dhl" },
  DHLEcommerceAsia: { brand: "dhl", label: "DHL eCommerce Asia" },
  DhlEcs: { brand: "dhl", label: "DHL eCommerce" },
  DHLExpress: { brand: "dhl", route: "dhl", label: "DHL Express", note: "your carrier account" },
  DHLExpressDefault: { brand: "dhl", route: "dhl", label: "DHL Express Default", note: "EasyPost account" },
  DHLPaket: { brand: "dhl", label: "DHL Paket" },
  DoorDash: { brand: "doordash", note: "original tracking link" },
  Douglas: { brand: "douglas", label: "Douglas Express Delivery" },
  DPD: { brand: "dpd" },
  DPDNL: { brand: "dpd", label: "DPD Netherlands" },
  DPDUK: { brand: "dpd", label: "DPD UK" },
  eHub: { brand: "ehub" },
  EPostGlobal: { brand: "epostglobal", label: "ePost Global" },
  EPostGlobalV2: { brand: "epostglobal", label: "ePost Global V2" },
  Estafeta: { brand: "estafeta" },
  Evri: { brand: "evri" },
  FedEx: { brand: "fedex", route: "fedex", note: "EasyPost account" },
  FedExAccount: { brand: "fedex", label: "FedEx", note: "your carrier account" },
  FedExCrossBorder: { brand: "fedex", label: "FedEx Cross Border" },
  FedExDefault: { brand: "fedex", route: "fedex", label: "FedEx Default", note: "EasyPost account" },
  FedexSmartPost: { brand: "fedex", route: "fedex", label: "FedEx SmartPost" },
  FirstChoice: { brand: "firstchoice", label: "1st Choice Delivery" },
  FirstMileConcise: { brand: "firstmile", label: "FirstMile" },
  Flexport: { brand: "flexport", label: "Flexport Parcel" },
  Gio: { brand: "gio", label: "GIO Express" },
  Gori: { brand: "gori", label: "Gori / ShipBae" },
  GSO: { brand: "gls", label: "GLS US / GSO" },
  Hailify: { brand: "hailify" },
  Henry: { brand: "henry", label: "Henry Industries" },
  InterlinkExpress: { brand: "interlinkexpress", label: "Interlink Express" },
  Jet: { brand: "jet", label: "Jet Transportation" },
  Jitsu: { brand: "jitsu" },
  KuronekoYamato: { brand: "yamato", label: "Yamato Transport" },
  LaserShipV2: { brand: "ontrac", route: "ontrac", label: "LaserShip" },
  LoomisExpress: { brand: "loomisexpress", label: "Loomis Express" },
  LSO: { brand: "lso" },
  Maersk: { brand: "maersk", label: "Maersk Parcel" },
  OmniParcel: { brand: "omniparcel", label: "SEKO OmniParcel" },
  OnTrac: { brand: "ontrac", route: "ontrac" },
  OntracV3: { brand: "ontrac", route: "ontrac", label: "OnTrac" },
  Optima: { brand: "optima" },
  OsmWorldwide: { brand: "osmworldwide", label: "OSM Worldwide" },
  OsmWorldwideV2: { brand: "osmworldwide", label: "OSM Worldwide V2" },
  P2P: { brand: "p2p", label: "Point2Point Global (P2P)" },
  Parcelforce: { brand: "parcelforce", label: "Parcelforce Worldwide" },
  Parcll: { brand: "cirro", label: "PARCLL", note: "GOFO / CIRRO legacy product" },
  PassportGlobal: { brand: "passportglobal", label: "Passport Global" },
  PostNL: { brand: "postnl" },
  Purolator: { brand: "purolator" },
  Quick: { brand: "quick", label: "Quick Courier" },
  Roadie: { brand: "roadie" },
  Rover: { brand: "rover" },
  RoyalMail: { brand: "royalmail", label: "Royal Mail" },
  RoyalMailV3: { brand: "royalmail", label: "Royal Mail V3" },
  SFExpress: { brand: "sfexpress", label: "SF Express" },
  SmartKargo: { brand: "smartkargo" },
  Sonic: { brand: "sonic" },
  SpeeDee: { brand: "speedee", label: "Spee-Dee" },
  SpeedX: { brand: "speedx", route: "speedx", note: "AfterShip" },
  Sway: { brand: "sway", route: "sway", label: "Sway / Returnmates", note: "AfterShip" },
  SwiftX: { brand: "swiftx", note: "AfterShip" },
  Swyft: { brand: "swyft" },
  Tcc: { brand: "tcc", label: "TCC" },
  TforceConcise: { brand: "tforce", label: "TForce Logistics" },
  UDS: { brand: "uds" },
  UniUni: { brand: "uniuni" },
  UPS: { brand: "ups", route: "ups" },
  UPSDAP: { brand: "ups", route: "ups", label: "UPS DAP" },
  UPSIparcel: { brand: "ups", label: "UPS i-parcel" },
  UPSMailInnovations: { brand: "ups", route: "ups", label: "UPS Mail Innovations" },
  UsaExportPba: { brand: "usaexportpba", label: "USA Export", note: "powered by Asendia" },
  USPS: { brand: "usps", route: "usps" },
  UspsShip: { brand: "usps", route: "usps", label: "USPS Ship" },
  Veho: { brand: "veho", route: "veho", note: "AfterShip" },
};
const productsByCode = new Map(Object.entries(carrierProducts).map(([code, product]) => [code.toLowerCase(), {label: code, ...product}]));

export function carrierPresentation(carrier, fallback = "Carrier not identified") {
  const code = typeof carrier === "string" ? carrier.trim() : "";
  const product = productsByCode.get(code.toLowerCase());
  return { label: product?.label ?? (code || fallback), brand: product?.brand ?? "neutral", note: product?.note };
}

export function createCarrierBadge(carrier) {
  const {brand, label} = carrierPresentation(carrier);
  const badge = document.createElement("span");
  badge.className = "kit-status-badge carrier-badge";
  badge.dataset.brand = brand;
  badge.textContent = label;
  return badge;
}

export function carrierLabel(carrier, fallback) {
  return carrierPresentation(carrier, fallback).label;
}

export function carrierOptionLabel(carrier) {
  const {label, note} = carrierPresentation(carrier);
  return note ? `${label} (${note})` : label;
}

const carrierRoutes = new Map([
  ["usps", ["https://tools.usps.com/go/TrackConfirmAction", "tLabels"]],
  ["ups", ["https://www.ups.com/track", "tracknum"]],
  ["fedex", ["https://www.fedex.com/fedextrack/", "trknbr"]],
  ["dhl", ["https://www.dhl.com/us-en/home/tracking.html?submit=1", "tracking-id"]],
  ["swiship", ["https://www.swiship.com/track", "id"]],
  ["amazon", ["https://track.amazon.com/tracking/", null]],
  ["ontrac", ["https://www.ontrac.com/tracking", "number"]],
  ["sway", ["https://www.returnmates.com/tracking/", null]],
  ["bettertrucks", ["https://tracking.bettertrucks.com/tracking", "trackingNumber"]],
  ["speedx", ["https://tracking.speedx.io/", null]],
  ["veho", ["https://track.shipveho.com/", "#"]],
]);

export function carrierTrackingUrl(tracking) {
  const carrier = typeof tracking?.carrier === "string" ? tracking.carrier.toLowerCase() : "";
  if (carrier === "doordash") return recipientTrackingUrl(tracking.recipient_url);
  const number = tracking?.number;
  if (typeof number !== "string" || !number.trim() || [".", ".."].includes(number) || number.length > 256 || /[\u0000-\u001f\u007f]/.test(number)) return null;
  if (carrier === "amazonaccount" && !/^TBA/i.test(number)) return null;
  // TBA deliveries also serve third-party MCF merchants. Select their public
  // recipient route without changing the MCF carrier or tracking provider.
  const product = productsByCode.get(carrier);
  if (!product) return null;
  const template = carrierRoutes.get(carrier === "amazonmcf" && /^TBA/i.test(number) ? "amazon" : product.route);
  if (!template) return null;
  const [base, parameter] = template;
  const url = new URL(base);
  try {
    if (parameter === "#") url.hash = `/trackingid/${encodeURIComponent(number)}`;
    else if (parameter === null) url.pathname += encodeURIComponent(number);
    else url.searchParams.set(parameter, number);
  } catch {
    // A malformed Unicode identifier must not prevent opening the detail UI.
    return null;
  }
  return url;
}

export function recipientTrackingUrl(value) {
  if (typeof value !== "string" || !value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    const codes = url.searchParams.getAll("urlCode");
    if (url.protocol === "https:" && url.host === "www.doordash.com" &&
        url.pathname === "/orders/drive" && !url.username && !url.password && !url.hash &&
        [...url.searchParams].length === 1 && codes.length === 1 && /^[A-Za-z0-9_-]{1,128}$/.test(codes[0]))
      return url;
  } catch {
    // Server validation owns admission; unsafe links are never rendered.
  }
  return null;
}

export function providerTrackingUrl(provider, value) {
  if (typeof value !== "string" || !value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (provider === "doordash") return recipientTrackingUrl(value);
  if (provider === "amazon_account") {
    try {
      const url = new URL(value);
      const parameters = new Set(["orderId", "shipmentId", "packageId", "packageIndex", "lineItemId", "itemId", "trackingId"]);
      const path = url.pathname.replace(/^\/-\/en(?=\/)/, "");
      if (url.protocol === "https:" && url.host === "www.amazon.com" &&
          ["/gp/your-account/ship-track", "/progress-tracker/package"].includes(path) &&
          !url.username && !url.password && !url.hash && !/[\\\s]/.test(value) &&
          [...url.searchParams].every(([key, value]) => parameters.has(key) && /^[A-Za-z0-9_-]{1,128}$/.test(value) && url.searchParams.getAll(key).length === 1) &&
          url.searchParams.has("orderId")) return url;
    } catch {
      // Only the account's actual, validated tracking page may be rendered.
    }
    return null;
  }
  const hosts = provider === "easypost" ? ["track.easypost.com"]
    : provider === "aftership" ? ["www.aftership.com", "track.aftership.com"] : [];
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && hosts.includes(url.host) &&
        !url.username && !url.password) return url;
  } catch {
    // An absent or invalid public tracking URL does not block shipment details.
  }
  return null;
}

// Resolve once for every UI surface; never invent a provider tracker URL.
export function trackingLinks(shipment) {
  const provider = shipment.sync?.provider;
  const carrier = typeof shipment.tracking?.carrier === "string" ? shipment.tracking.carrier.toLowerCase() : "";
  const carrierLink = [carrier === "doordash" ? "DoorDash recipient tracking" : "Carrier tracking", carrierTrackingUrl(shipment.tracking)];
  const providerUrl = providerTrackingUrl(provider, shipment.sync?.tracking_url);
  const providerLink = [`${providerNames[provider] || "Provider"} tracking`, providerUrl];
  // Use the account's actual private page when present, never a fabricated one.
  const candidates = provider === "amazon_account" && providerUrl
    ? [providerLink, ...(carrier === "amazonaccount" ? [] : [carrierLink])]
    : [carrierLink, providerLink];
  const seen = new Set();
  return candidates.filter(([, url]) => {
    if (!url || seen.has(url.href)) return false;
    seen.add(url.href);
    return true;
  });
}
