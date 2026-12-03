export const providerNames = { easypost: "EasyPost", aftership: "AfterShip", doordash: "DoorDash", amazon_account: "Amazon Account" };

// Tracking products can share a carrier brand while using different account
// labels or public tracking routes. Only documented routes are enabled here.
const carrierProducts = {
  USPS: { brand: "usps" },
  UspsShip: { brand: "usps", label: "USPS Ship" },
  UPS: { brand: "ups" },
  UPSDAP: { brand: "ups", label: "UPS DAP" },
  UPSIparcel: { brand: "ups", label: "UPS i-parcel", route: null },
  UPSMailInnovations: { brand: "ups", label: "UPS Mail Innovations" },
  FedEx: { brand: "fedex", note: "EasyPost account" },
  FedExAccount: { brand: "fedex", label: "FedEx", note: "your carrier account", route: null },
  FedExDefault: { brand: "fedex", label: "FedEx Default", note: "EasyPost account" },
  FedexSmartPost: { brand: "fedex", label: "FedEx SmartPost" },
  FedExCrossBorder: { brand: "fedex", label: "FedEx Cross Border", route: null },
  DHL: { brand: "dhl" },
  DHLExpress: { brand: "dhl", label: "DHL Express", note: "your carrier account" },
  DHLExpressDefault: { brand: "dhl", label: "DHL Express Default", note: "EasyPost account" },
  DHLEcommerceAsia: { brand: "dhl", label: "DHL eCommerce Asia", route: null },
  DhlEcs: { brand: "dhl", label: "DHL eCommerce", route: null },
  DHLPaket: { brand: "dhl", label: "DHL Paket", route: null },
  AmazonAccount: { brand: "amazon", label: "Amazon Account" },
  AmazonMcf: { brand: "amazon", label: "Amazon MCF", note: "AfterShip", route: "swiship" },
  AmazonMws: { brand: "amazon", label: "Amazon MWS", route: null },
  AmazonShipping: { brand: "amazon", label: "Amazon Shipping" },
  OnTrac: { brand: "ontrac" },
  OntracV3: { brand: "ontrac", label: "OnTrac" },
  LaserShipV2: { brand: "ontrac", label: "LaserShip" },
  DoorDash: { brand: "doordash", note: "original tracking link" },
  SFExpress: { brand: "sfexpress", label: "SF Express" },
  SpeedX: { brand: "speedx", note: "AfterShip" },
  SwiftX: { brand: "swiftx", note: "AfterShip" },
  BetterTrucks: { brand: "bettertrucks", label: "Better Trucks", note: "AfterShip" },
  Veho: { brand: "veho", note: "AfterShip" },
  Sway: { brand: "sway", label: "Sway / Returnmates", note: "AfterShip" },
};
const productsByCode = new Map(Object.entries(carrierProducts).map(([code, product]) => [code.toLowerCase(), product]));

export function carrierPresentation(carrier, fallback = "Carrier not identified") {
  const code = typeof carrier === "string" ? carrier.trim() : "";
  const product = productsByCode.get(code.toLowerCase());
  return { label: product?.label ?? (code || fallback), brand: product?.brand ?? "neutral", note: product?.note };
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
  const {brand, route = brand} = product;
  const template = carrierRoutes.get(carrier === "amazonmcf" && /^TBA/i.test(number) ? "amazon" : route);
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
