// The real Rust server owns all state and wire contracts. The carrier and
// tracking provider behind it are disposable in-process fixtures, never live.
import { pathToFileURL } from "node:url";
import { mkdir } from "node:fs/promises";
const { chromium, expect } = await import(
  pathToFileURL(process.env.PACKAGES_PLAYWRIGHT_MODULE).href
);
const variant = process.env.PACKAGES_TEST_VARIANT;
const mobile = variant === "mobile-dark";
const screenshots = process.env.PACKAGES_SCREENSHOT_DIR;
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PACKAGES_CHROMIUM_EXECUTABLE });
try {
  const context = await browser.newContext({
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1440, height: 1000 },
    colorScheme: mobile ? "dark" : "light",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.clock.install();
  let packageReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/packages" && request.method() === "GET") packageReads++;
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const snapshot = async (name) => {
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      "The page must not scroll sideways",
    ).toBe(true);
    if (screenshots)
      await page.screenshot({
        path: `${screenshots}/${variant}-${name}.png`,
        fullPage: true,
      });
  };
  await page.goto(process.env.PACKAGES_TEST_URL);
  await page.locator("#login").waitFor({ state: "visible" });
  await page.locator("#login input").fill(process.env.PACKAGES_TEST_OWNER);
  await page.locator("#login button").click();
  await expect(page.getByRole("link", { name: "Packages home" })).toBeVisible();
  await expect(page.locator("#app-version")).toHaveText(
    process.env.PACKAGES_TEST_VERSION,
  );
  const directions = page.getByRole("navigation", { name: "Packages" });
  const cards = page.locator("#list .shipment");
  await expect(cards.first()).toBeVisible();
  const firstShipment = cards.filter({has: page.getByRole("heading", {name: "page-one", exact: true})});
  const merchant = firstShipment.locator(".shipment-merchant");
  const usps = firstShipment.locator(".carrier-badge");
  const eta = firstShipment.locator(".shipment-date");
  await expect(merchant).toHaveText("Amazon");
  await expect(usps).toHaveText("USPS");
  await expect(usps).toHaveAttribute("data-brand", "usps");
  await expect(eta).toHaveText("No ETA yet");
  async function checkShipmentLayout() {
    const bounds = await firstShipment.evaluate(row => {
      const box = selector => row.querySelector(selector).getBoundingClientRect();
      const merchant = box(".shipment-merchant"), title = box("h3"), carrier = box(".carrier-badge"), eta = box(".shipment-date");
      return {titleRight: title.right, carrierLeft: carrier.left, merchantEnds: merchant.bottom, titleStarts: title.top, titleEnds: title.bottom,
        carrierStarts: carrier.top, carrierEnds: carrier.right, etaStarts: eta.left, etaTop: eta.top, carrierBottom: carrier.bottom};
    });
    expect(bounds.merchantEnds).toBeLessThanOrEqual(bounds.titleStarts);
    if (page.viewportSize().width >= 760)
      expect(bounds.carrierLeft, "Carrier is beside the title on wide screens").toBeGreaterThanOrEqual(bounds.titleRight);
    else
      expect(bounds.carrierStarts, "Carrier is below the product title on phones").toBeGreaterThanOrEqual(bounds.titleEnds);
    expect(bounds.carrierEnds).toBeLessThanOrEqual(bounds.etaStarts);
    expect(bounds.etaTop).toBeLessThan(bounds.carrierBottom);
  }
  await checkShipmentLayout();
  expect(await merchant.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(14);
  const swiftx = cards.filter({has: page.getByRole("heading", {name: "page-two", exact: true})}).locator(".carrier-badge");
  await expect(swiftx).toHaveText("SwiftX");
  await expect(swiftx).toHaveAttribute("data-brand", "swiftx");
  const imported = cards.filter({has: page.getByRole("heading", {name: "Amazon Basics dock", exact: true})});
  await expect(imported.locator(".shipment-merchant")).toHaveText("Amazon");
  const untitledMerchant = cards.filter({has: page.getByRole("heading", {name: "Parts: Blue", exact: true})});
  await expect(untitledMerchant).toBeVisible();
  await expect(untitledMerchant.locator(".shipment-merchant")).toHaveCount(0);
  const longCarrier = untitledMerchant.locator(".carrier-badge");
  await expect(longCarrier).toHaveText("CDL Last Mile Solutions");
  const markerOnly = cards.filter({has: page.getByRole("heading", {name: "Package", exact: true})});
  await expect(markerOnly.locator(".shipment-merchant")).toHaveText("Supply Co.");
  const gate = Promise.withResolvers();
  await page.route("**/v1/packages?**", async request => {
    await gate.promise;
    await request.continue();
  }, {times: 1});
  try {
    await page.locator("#view").selectOption("all");
    await expect(page.locator("#list")).toHaveAttribute("aria-busy", "true");
    const href = await cards.first().getAttribute("href");
    expect(new URLSearchParams(new URL(href).hash.slice(1)).get("view")).toBe("all");
    await expect(directions.getByRole("link", {name: "Outbound"})).toHaveAttribute("href", /view=all/);
    await cards.first().press("Enter");
    await expect(page).toHaveURL(href);
  } finally {
    gate.resolve();
  }
  await expect(page.locator("#detail")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#detail")).toBeHidden();
  const delivered = cards.filter({has: page.getByRole("heading", {name: "Delivered parcel", exact: true})});
  await expect(delivered).toHaveAccessibleDescription("Delivered");
  await expect(delivered.getByText("Delivered", {exact: true})).toHaveCount(0);
  await page.locator("#summary").getByRole("button", {name: /active/i}).click();
  const directionTag = card => card.locator(".shipment-badges").getByText(/^(Inbound|Outbound)$/);
  await expect(page.locator('#directions [aria-current]')).toHaveText("Inbound");
  await expect(directionTag(cards.first())).toHaveCount(0);
  async function style(locator, property) {
    let value;
    await expect.poll(async () => {
      value = await locator.evaluate((node, key) => getComputedStyle(node).getPropertyValue(key), property);
      return value;
    }).not.toBe("");
    return value;
  }
  const badgeColor = badge => style(badge, "background-color");
  await expect(firstShipment).toHaveAccessibleDescription("Awaiting pickup");
  const quietStatus = page.locator("#list h2").filter({hasText: /^Awaiting pickup$/});
  const directionFill = await badgeColor(page.locator("#summary [aria-pressed=true]"));
  const neutralInk = await style(quietStatus, "color");
  const paper = await badgeColor(firstShipment);
  expect(directionFill).not.toBe(paper);
  expect(directionFill).not.toBe("rgba(0, 0, 0, 0)");
  async function expectCarrier(badge) {
    await expect(badge).toHaveCSS("background-color", paper);
    await expect(badge).toHaveCSS("color", neutralInk);
    await expect(badge).toHaveCSS("border-inline-start-width", "2px");
    return style(badge, "border-inline-start-color");
  }
  const uspsEdge = await expectCarrier(usps);
  expect(await expectCarrier(swiftx)).not.toBe(uspsEdge);

  const headings = page.locator("#list h2");
  await expect(headings).toHaveText(["Needs attention", "Out for delivery", "In transit", "Awaiting pickup"]);
  await expect(imported).toHaveAccessibleDescription("In transit");
  await expect(untitledMerchant).toHaveAccessibleDescription("Out for delivery");
  await expect(markerOnly).toHaveAccessibleDescription("Needs attention");
  await expect(cards.first().getByRole("heading", {name: "Package", exact: true})).toBeVisible();
  const exception = markerOnly.getByText("Delivery exception", {exact: true});
  await expect(exception).toHaveAttribute("data-tone", "danger");
  const inks = await Promise.all([0, 1, 2].map(index => style(headings.nth(index), "color")));
  expect(new Set(inks).size, "Today, exceptions and routine movement have distinct emphasis").toBe(3);
  await expect(headings.nth(2)).toHaveCSS("color", neutralInk);
  for (const card of [imported, untitledMerchant]) {
    const date = card.locator(".shipment-date");
    await expect(date).toHaveText(/^Expected /);
    await expect(date).toHaveCSS("color", neutralInk);
  }
  const metric = name => page.locator("#summary").getByRole("button", {name}).locator(".kit-status-count");
  for (const name of [/active/i, /out for delivery/i, /delivered/i]) {
    await expect(metric(name)).toHaveText(/^[1-9]\d*$/);
    await expect(metric(name)).toHaveCSS("color", neutralInk);
  }
  const exceptionInk = await style(exception, "color");
  expect(exceptionInk).not.toBe(neutralInk);
  await expect(metric(/exceptions/i)).toHaveText("1");
  await expect(metric(/exceptions/i)).toHaveCSS("color", exceptionInk);
  const destinations = directions.getByRole("link");
  await expect(destinations).toHaveText(["All", "Inbound", "Outbound", "Pickups"]);
  const originalViewport = page.viewportSize();
  await page.setViewportSize({width: 768, height: 1024});
  const searchBounds = await page.getByRole("searchbox").boundingBox();
  const refreshBounds = await page.getByRole("button", {name: "Refresh package list"}).boundingBox();
  expect(Math.abs(searchBounds.y - refreshBounds.y), "Tablet toolbar stays on one row").toBeLessThan(2);
  async function expectUsableViewPicker(name) {
    const picker = page.getByRole("combobox", {name: "More views"});
    const {available, text} = await picker.evaluate(select => {
      const style = getComputedStyle(select);
      const measure = document.createElement("canvas").getContext("2d");
      measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return {
        available: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        text: measure.measureText(select.selectedOptions[0].label).width,
      };
    });
    expect(available, "Selected view is readable without opening the picker: " + name).toBeGreaterThanOrEqual(Math.ceil(text));
    for (const control of [picker, page.getByRole("button", {name: "Refresh package list"})]) {
      const box = await control.boundingBox();
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    if (screenshots) await page.locator(".toolbar").screenshot({path: `${screenshots}/${variant}-views-${name}.png`});
  }
  for (const width of [390, 320, 195]) {
    await page.setViewportSize({ width, height: 844 });
    const boxes = await destinations.evaluateAll(links => links.map(link => link.getBoundingClientRect().toJSON()));
    const rowCount = new Set(boxes.map(box => box.top)).size;
    expect(rowCount, `Destinations stay on one row at ${width}px`).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await destinations.first().focus();
    for (const [index, box] of boxes.entries()) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      if (index) await page.keyboard.press("Tab");
      await expect(destinations.nth(index)).toBeFocused();
      await expect(destinations.nth(index)).toBeInViewport({ratio: 0.99});
    }
    const fits = await longCarrier.evaluate(badge => {
      const date = badge.nextElementSibling;
      return date?.classList.contains("shipment-date") && badge.scrollWidth <= badge.clientWidth &&
        badge.getBoundingClientRect().right <= date.getBoundingClientRect().left;
    });
    expect(fits, `Long carrier and date fit at ${width}px`).toBe(true);
    if (width >= 320) await checkShipmentLayout();
    if (width >= 320) await expectUsableViewPicker(`default-${width}`);
    if (screenshots && width >= 320)
      await page.screenshot({path: `${screenshots}/${variant}-directions-${width}.png`});
  }
  await page.setViewportSize(originalViewport);
  const activeFilter = page.locator("#summary").getByRole("button", {name: /active/i});
  await activeFilter.press("Enter");
  await expect(activeFilter).toHaveAttribute("aria-pressed", "true");
  await expect(activeFilter).toBeFocused();
  await expect(page.locator("#summary button")).toHaveCount(4);
  await expect(activeFilter).toBeInViewport();
  await expect(page.getByRole("button", {name: "Add package", exact: true})).toBeVisible();
  await expect(page.locator("#schedule-pickup")).toBeHidden();
  await expect(page.locator("#tracking-issues")).toHaveText("1 tracking issue · All directions");
  await expect(page.locator("#view option:not(:disabled)")).toHaveText([
    "In transit", "Delivered today", "All unarchived", "Archived", "Tracking issues",
  ]);
  await page.getByRole("combobox", {name: "More views"}).selectOption("in_transit");
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAccessibleDescription("In transit");
  await expect(page.locator("#reset-scope")).toBeVisible();
  await page.locator("#reset-scope").click();
  await expect(activeFilter).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#reset-scope")).toBeHidden();
  await page.getByRole("combobox", {name: "More views"}).selectOption("delivered_today");
  await expect(page.locator("#result-count")).toHaveText("Delivery count unavailable");
  await activeFilter.click();
  await page.getByRole("searchbox").fill("Tpageone1");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.locator("#result-count")).toHaveText("1 active package matching your search");
  const searchResult = page.locator("#list .shipment");
  await expect(searchResult).toHaveAttribute("href", /shipment=/);
  await expect(directionTag(searchResult)).toHaveCount(0);
  await expect(headings).toHaveText(["Awaiting pickup"]);
  await expect(page.locator("#reset-scope")).toContainText("Tpageone1");
  await expect(searchResult).not.toContainText("TESTPAGEONE123");
  await expect(searchResult).not.toContainText("order-page-one");
  await searchResult.press("Enter");
  await expect(page.getByRole("button", {name: "Copy tracking number", exact: true})).toBeVisible();
  await expect(page.getByRole("button", {name: "Copy order reference", exact: true})).toBeVisible();
  await expect(page.locator("#detail-content")).toContainText("TESTPAGEONE123");
  await expect(page.locator("#detail-content")).toContainText("order-page-one");
  await expect(page.locator("#detail-merchant")).toHaveText("Amazon");
  await expect(page.locator("#detail-title")).toHaveText("page-one");
  const correction = page.locator("#correction");
  await correction.locator("summary").click();
  const correctionStatus = correction.getByRole("combobox", {name: "Status"});
  await expect(correctionStatus).toHaveValue("");
  await expect(correctionStatus).toHaveAttribute("required", "");
  const reason = correction.getByLabel("Reason");
  await page.setViewportSize({width: 669, height: 867});
  await reason.fill("Fixture correction");
  const history = page.locator("#history");
  const facts = page.locator("#detail-content");
  const sideBySide = async () => {
    const left = await facts.boundingBox();
    const right = await history.boundingBox();
    return left.x + left.width <= right.x;
  };
  await expect.poll(sideBySide).toBe(true);
  await page.setViewportSize({width: 382, height: 580});
  await expect.poll(sideBySide).toBe(false);
  await expect(reason).toBeFocused();
  await expect(reason).toBeInViewport({ratio: 0.99});
  await expect(reason).toHaveValue("Fixture correction");
  await page.setViewportSize({width: 1280, height: 800});
  await expect.poll(sideBySide).toBe(true);
  await page.setViewportSize(originalViewport);
  await correction.getByRole("button", {name: "Save correction"}).click();
  await expect(correctionStatus).toBeFocused();
  await correction.getByLabel("Reason").fill("");
  await page.goBack();
  await expect(correctionStatus).toBeHidden();
  await expect(page.locator("#detail-content")).toContainText("Not reported yet");
  expect(await badgeColor(page.locator(".detail-badges").getByText("Inbound", {exact:true}))).toBe(directionFill);
  await page.getByRole("button", {name:"Edit", exact:true}).click();
  await expect(page.locator("#edit-form input[name=title]")).toHaveValue("Amazon: aMaZoN: page-one");
  await page.goBack();
  await expect(page.locator("#editor")).toBeHidden();
  expect(page.url()).not.toContain("Tpageone1");
  await page.goBack();
  await expect(page.locator("#detail")).toBeHidden();
  await expect(searchResult).toBeFocused();
  await page.locator("#tracking-issues").click();
  await expect(page.locator("#view")).toHaveValue("tracking_issues");
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({width, height: 844});
    await expectUsableViewPicker(`tracking-issues-${width}`);
  }
  await page.setViewportSize(originalViewport);
  await expect(page.locator('#directions [data-direction="all"]')).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("searchbox")).toHaveValue("");
  const issue = page.locator("#list .shipment");
  await expect(issue).toContainText("Carrier review");
  await expect(issue.locator(".carrier-badge")).toHaveText("UPS");
  await expect(issue.locator(".carrier-badge")).toHaveAttribute("data-brand", "ups");
  const upsEdge = await expectCarrier(issue.locator(".carrier-badge"));
  expect(upsEdge).not.toBe(uspsEdge);
  await expect(directionTag(issue)).toHaveText(["Outbound"]);
  expect(await badgeColor(directionTag(issue))).toBe(directionFill);
  await issue.click();
  expect(await badgeColor(page.locator(".detail-badges").getByText("Outbound", {exact:true}))).toBe(directionFill);
  await expect(page.locator("#connection")).toHaveAttribute("open", "");
  await page.goBack();
  await expect(issue).toBeFocused();
  await directions.getByRole("link", {name: "Outbound"}).click();
  await expect(page.locator('#directions [aria-current]')).toHaveText("Outbound");
  await expect(cards.filter({hasText: "Carrier review"})).toBeVisible();
  await expect(directionTag(cards.filter({hasText: "Carrier review"}))).toHaveCount(0);
  await expect(metric(/exceptions/i)).toHaveText("0");
  await expect(metric(/exceptions/i)).toHaveCSS("color", neutralInk);
  await page.getByRole("link", {name: "Inbound", exact: true}).click();
  await expect(activeFilter).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("link", { name: "Pickups", exact: true }).click();
  await expect(page.locator("#directions")).toBeVisible();
  await expect(page.locator("#show-pickups")).toHaveAttribute("aria-current", "page");
  const enabledUps = page.getByRole("list", {name: "Enabled pickup carriers"}).getByRole("listitem").filter({hasText: "UPS"});
  await expect(enabledUps).toHaveText("UPS");
  expect(await expectCarrier(enabledUps.locator(".carrier-badge"))).toBe(upsEdge);
  expect(new URL(page.url()).hash).toContain("page=pickups");
  await page.clock.fastForward(31_000);
  await page.getByRole("link", { name: "Inbound", exact: true }).click();
  await expect(page.locator("#dashboard")).toBeVisible();
  await expect(page.locator('#directions [data-direction="inbound"]')).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page.locator("#pickups-dashboard")).toBeVisible();
  await page.goForward();
  await expect(page.locator("#dashboard")).toBeVisible();
  await expect(page.locator("#list")).not.toBeEmpty();
  await expect(page.locator("#list")).toHaveAttribute("aria-busy", "false");
  await snapshot("package-search");
  // Use the server's real cursors with one result per page.
  const paginate = async route => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "1");
    await route.continue({url: url.href});
  };
  await page.route("**/v1/packages?**", paginate);
  await page.getByRole("button", {name: "Refresh package list", exact: true}).click();
  await expect(page.locator("#list .shipment")).toHaveCount(1);
  await page.locator("#more").click();
  await expect(page.locator("#list .shipment")).toHaveCount(2);
  const second = page.locator("#list .shipment").nth(1);
  const secondTitle = await second.locator("h3").innerText();
  await second.focus();
  const retained = await second.elementHandle();
  const readsBeforeRefresh = packageReads;
  await page.clock.fastForward(31_000);
  await expect.poll(() => packageReads).toBeGreaterThan(readsBeforeRefresh);
  await expect(page.locator("#list")).toHaveAttribute("aria-busy", "false");
  await expect(second.locator("h3")).toHaveText(secondTitle);
  expect(await retained.evaluate(row => row === document.activeElement)).toBe(true);
  await retained.dispose();
  await page.unroute("**/v1/packages?**", paginate);
  await page.getByRole("link", { name: "Pickups", exact: true }).click();
  await expect(page.locator("#add")).toBeHidden();
  await page.getByRole("button", { name: "Schedule pickup", exact: true }).click();
  await expect(page.locator("#pickup-schedule-dialog")).toBeVisible();
  await expect(page.locator("#pickups-dashboard")).toBeVisible();
  await page.locator("#pickup-schedule-close").click();
  await page.getByRole("link", { name: "Inbound", exact: true }).click();
  await page.getByRole("button", { name: "Add package", exact: true }).click();
  await expect(page.locator("#editor")).toBeVisible();
  await expect(
    page.locator("#editor .dialog-footer button#save"),
  ).toBeInViewport({ ratio: 1 });
  await snapshot("package-editor");
  await page.reload();
  await page.locator("#login input").fill(process.env.PACKAGES_TEST_OWNER);
  await page.locator("#login button").click();
  await expect(page.locator("#editor")).toBeVisible();
  await expect(page.locator("#dashboard")).toBeVisible();
  await page.locator('#editor button[data-close="editor"]').last().click();
  await page.getByRole("link", {name: "Pickups", exact: true}).click();
  await expect(
    page.getByRole("heading", { name: "Pickups", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#pickup-site-summary")).toContainText(
    "123 Example Street",
  );
  await snapshot("list");
  await page.getByText("Pickup settings", { exact: true }).click();
  const defaultSite = page.locator("#pickup-addresses").getByText("Default", {exact: true});
  await expect(defaultSite).toHaveCSS("background-color", directionFill);
  await page
    .getByRole("button", { name: "Edit pickup address: Example site", exact: true })
    .click();
  await expect(page.getByLabel("Street address", { exact: true })).toHaveValue(
    "123 Example Street",
  );
  await expect(page.locator('#pickup-site-form input[name="email"]')).not.toHaveAttribute("required");
  const saveAddress = page.getByRole("button", {
    name: "Save address",
    exact: true,
  });
  await expect(saveAddress).toBeInViewport({ ratio: 1 });
  await snapshot("address");
  await page
    .getByLabel("Residential address", { exact: true })
    .scrollIntoViewIfNeeded();
  await expect(page.locator("#pickup-site-title")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#pickup-site-close")).toBeInViewport({ ratio: 1 });
  await expect(saveAddress).toBeInViewport({ ratio: 1 });
  await snapshot("address-bottom");
  await page
    .getByLabel("Address label", { exact: false })
    .fill("Example site verified");
  await saveAddress.click();
  await expect(page.locator("#pickup-site-dialog")).toBeHidden();
  await expect(page.locator("#pickup-addresses")).toContainText(
    "Example site verified",
  );
  await page
    .getByRole("button", { name: "Schedule pickup", exact: true })
    .click();
  await page.getByLabel("Prepaid tracking numbers").fill("TESTPICKUP123");
  await page
    .locator('#pickup-schedule-form select[name="carrier"]')
    .selectOption("ups");
  await snapshot("schedule");
  await page
    .getByRole("button", { name: "Review pickup", exact: true })
    .click();
  await expect(page.locator("#pickup-review-details")).toContainText(
    "123 Example Street",
  );
  await expect(page.locator("#pickup-review-details")).toContainText(
    "Fee not quoted.",
  );
  await expect(page.locator("#pickup-review-details")).toContainText("2.50 lb");
  await expect(page.locator("#pickup-schedule-title")).toBeInViewport({
    ratio: 1,
  });
  await expect(page.locator("#pickup-schedule-close")).toBeInViewport({
    ratio: 1,
  });
  await expect(page.locator("#pickup-schedule-commit")).toBeInViewport({
    ratio: 1,
  });
  await snapshot("review");
  let schedules = 0;
  let releaseSchedule;
  const held = new Promise((resolve) => {
    releaseSchedule = resolve;
  });
  await page.route("**/v1/pickups", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    schedules++;
    expect(route.request().postDataJSON().accept_fee).toBe(true);
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.keyboard.press("Enter");
  expect(schedules, "Enter on a review must not schedule").toBe(0);
  await page.locator("#pickup-schedule-commit").click();
  await expect(
    page.getByRole("checkbox", {
      name: "I accept any pickup fee",
      exact: false,
    }),
  ).toBeFocused();
  expect(schedules, "Unaccepted charges must not schedule").toBe(0);
  await page
    .getByRole("checkbox", { name: "I accept any pickup fee", exact: false })
    .check();
  await page.locator("#pickup-schedule-commit").click();
  await expect.poll(() => schedules).toBe(1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("#pickup-schedule-dialog")).toBeVisible();
  releaseSchedule();
  await expect(
    page.getByText("Confirmation: PICKUP-FIXTURE", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Pickup booked. Physical collection has not been confirmed.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(schedules).toBe(1);
  const scheduled = page.locator("#pickup-records").getByText("Scheduled", {exact: true});
  await expect(scheduled).toHaveAttribute("data-tone", "success");
  await snapshot("confirmation");
  let cancellations = 0;
  await page.route("**/v1/pickups/records/*/cancel", (route) => {
    cancellations++;
    return route.continue();
  });
  await page
    .getByRole("button", { name: "Cancel pickup", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Cancel pickup?", exact: true }),
  ).toBeVisible();
  await snapshot("cancel-review");
  const confirmCancel = page.getByRole("dialog").getByRole("button", {name: "Cancel pickup", exact: true});
  const destructiveColor = await confirmCancel.evaluate(button => getComputedStyle(button).backgroundColor);
  const [red, green, blue] = destructiveColor.match(/\d+/g).map(Number);
  expect(red).toBeGreaterThan(green * 2);
  expect(red).toBeGreaterThan(blue * 2);
  await page.getByRole("button", { name: "Keep pickup", exact: true }).click();
  await expect(
    page.getByText("Confirmation: PICKUP-FIXTURE", { exact: true }),
  ).toBeVisible();
  expect(cancellations).toBe(0);
  await page.reload();
  await page.locator("#login").waitFor({ state: "visible" });
  await page.locator("#login input").fill(process.env.PACKAGES_TEST_OWNER);
  await page.locator("#login button").click();
  await expect(page.locator("#show-pickups")).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByText("Confirmation: PICKUP-FIXTURE", { exact: true }),
  ).toBeVisible();
  expect(schedules).toBe(1);
  expect(cancellations).toBe(0);
  await page
    .getByRole("link", { name: "Inbound", exact: true })
    .click();
  await page.getByRole("link", { name: "Outbound", exact: true }).click();
  await page.getByRole("searchbox").fill("TESTPICKUP123");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.locator("#result-count")).toContainText("1 active package matching your search");
  await page.locator("#list .shipment").click();
  await page.locator("#actions").getByRole("button", { name: "Schedule pickup", exact: true }).click();
  await expect(page.getByLabel("Prepaid tracking numbers")).toHaveValue("TESTPICKUP123");
  await expect(page.locator("#dashboard")).toBeVisible();
  await expect(page.locator("#pickups-dashboard")).toBeHidden();
  await page.locator("#pickup-schedule-close").click();
  await page.route("**/v1/packages?*", (route) =>
    route.fulfill({
      status: 503,
      json: { message: "Fixture connection unavailable" },
    }),
  );
  await page
    .getByRole("button", { name: "Refresh package list", exact: true })
    .click();
  await expect(page.locator("#notice")).toContainText(
    "Fixture connection unavailable",
  );
  await expect(page.locator("#notice")).toHaveClass(/error/);
  await snapshot("connection-error");
  expect(errors).toEqual([]);
  await context.close();

  // First-run setup uses the installation timezone even in a remote browser.
  const setupContext = await browser.newContext({ timezoneId: "UTC" });
  const setupPage = await setupContext.newPage();
  await setupPage.clock.install();
  setupPage.setDefaultTimeout(8000);
  setupPage.on("pageerror", (error) => errors.push(error.message));
  await setupPage.route("**/v1/system", async (route) => {
    const response = await route.fetch();
    const system = await response.json();
    await route.fulfill({ response, json: { ...system, delivery_day: {
      date: "2026-11-10", time_zone: "Pacific/Honolulu",
      delivered_after: "2026-11-10T10:00:00Z", delivered_before: "2026-11-11T10:00:00Z",
    } } });
  });
  let initialSite = true;
  await setupPage.route("**/v1/pickups/locations", async (route) => {
    if (route.request().method() === "GET" && initialSite)
      return route.fulfill({ json: [] });
    initialSite = false;
    return route.continue();
  });
  await setupPage.route("**/v1/pickups/verify-address", (route) => route.fulfill({ json: null }));
  await setupPage.goto(process.env.PACKAGES_TEST_URL);
  await setupPage.locator("#login input").fill(process.env.PACKAGES_TEST_OWNER);
  await setupPage.locator("#login button").click();
  await setupPage.getByRole("link", { name: "Pickups", exact: true }).click();
  await expect(setupPage.getByRole("button", { name: "Set up pickup address", exact: true })).toBeVisible();
  await setupPage.getByRole("link", { name: "Outbound", exact: true }).click();
  await setupPage.getByRole("searchbox").fill("TESTPICKUP123");
  await setupPage.getByRole("searchbox").press("Enter");
  await expect(setupPage.locator("#result-count")).toContainText("1 active package matching your search");
  await setupPage.locator("#list .shipment").click();
  await setupPage.locator("#actions").getByRole("button", { name: "Schedule pickup", exact: true }).click();
  await expect(setupPage.locator("#pickup-site-dialog")).toBeVisible();
  await expect(setupPage.getByRole("heading", { name: "Set up pickup address", exact: true })).toBeVisible();
  await expect(setupPage.locator('#pickup-site-form [name="name"]')).toBeHidden();
  await expect(setupPage.locator("#dashboard")).toBeVisible();
  await expect(setupPage.getByLabel("Time zone", { exact: true })).toHaveValue("Pacific/Honolulu");
  for (const [name, value] of Object.entries({ contact_name: "Example Contact", phone: "2025550123", street: "123 Example Street", city: "Example City", postal_code: "90000" }))
    await setupPage.locator(`#pickup-site-form [name="${name}"]`).fill(value);
  await setupPage.locator('#pickup-site-form select[name="state"]').selectOption({ label: "California" });
  await setupPage.getByRole("button", { name: "Save default address", exact: true }).click();
  await expect(setupPage.locator("#pickup-site-dialog")).toBeHidden();
  await expect(setupPage.locator("#pickup-schedule-dialog")).toBeVisible();
  await expect(setupPage.getByLabel("Prepaid tracking numbers")).toHaveValue("TESTPICKUP123");
  await expect(setupPage.locator('#pickup-schedule-form input[name="date"]')).toHaveValue(
    new Intl.DateTimeFormat("sv-SE", { timeZone: "Pacific/Honolulu" }).format(new Date()),
  );
  await expect(setupPage.locator("#dashboard")).toBeVisible();
  await setupPage.locator("#pickup-schedule-close").click();

  await setupPage.getByRole("link", { name: "Pickups", exact: true }).click();
  await expect(setupPage.getByRole("button", { name: "Set up pickup address", exact: true })).toBeHidden();
  await setupPage.getByText("Pickup settings", { exact: true }).click();
  await setupPage.getByRole("button", { name: "Add another address", exact: true }).click();
  await setupPage.unroute("**/v1/pickups/verify-address");
  let validations = 0;
  await setupPage.route("**/v1/pickups/verify-address", (route) => {
    validations++;
    const address = route.request().postDataJSON();
    expect(Object.keys(address).sort()).toEqual(["city", "country", "postal_code", "secondary", "state", "street"]);
    return route.fulfill({ json: { status: "verified", normalized: { ...address, street: "42 EXAMPLE AVE" } } });
  });
  for (const [name, value] of Object.entries({ name: "Office", contact_name: "Example Contact", phone: "2025550123", street: "42 Example Avenue", city: "Example City", postal_code: "90000" }))
    await setupPage.locator(`#pickup-site-form [name="${name}"]`).fill(value);
  await setupPage.locator('#pickup-site-form select[name="state"]').selectOption("CA");
  await setupPage.getByRole("button", { name: "Save address", exact: true }).click();
  await expect(setupPage.locator("#pickup-address-review")).toContainText("42 EXAMPLE AVE");
  await expect(setupPage.locator("#pickup-addresses")).not.toContainText("Office");
  await setupPage.getByRole("button", { name: "Use suggested address", exact: true }).click();
  await expect(setupPage.locator("#pickup-site-dialog")).toBeHidden();
  await expect(setupPage.locator("#pickup-site-summary")).not.toContainText("42 EXAMPLE AVE");
  expect(validations).toBe(1);
  await setupPage.getByRole("button", { name: "Make Office the default pickup address", exact: true }).click();
  await expect(setupPage.locator("#pickup-site-summary")).toContainText("42 EXAMPLE AVE");
  await setupPage.getByRole("button", { name: "Schedule pickup", exact: true }).click();
  await expect(setupPage.locator('#pickup-schedule-form select[name="site_id"] option:checked')).toContainText("Office");
  const home = setupPage.locator('#pickup-schedule-form select[name="site_id"] option').filter({ hasText: "Home" });
  await setupPage.locator('#pickup-schedule-form select[name="site_id"]').selectOption(await home.getAttribute("value"));
  await expect(setupPage.locator('#pickup-schedule-form select[name="site_id"] option:checked')).toContainText("Home");
  await setupPage.locator("#pickup-schedule-close").click();

  // A provider response from the previous address dialog cannot save over the new one.
  await setupPage.unroute("**/v1/pickups/verify-address");
  let startVerification;
  const verificationStarted = new Promise((resolve) => { startVerification = resolve; });
  let releaseVerification;
  const heldVerification = new Promise((resolve) => { releaseVerification = resolve; });
  await setupPage.route("**/v1/pickups/verify-address", async (route) => {
    startVerification();
    await heldVerification;
    await route.fulfill({ json: { status: "verified", normalized: null } });
  });
  await setupPage.getByRole("button", { name: "Edit pickup address: Home", exact: true }).click();
  await setupPage.getByLabel("Street address", { exact: true }).fill("99 Old Example Road");
  await setupPage.getByRole("button", { name: "Save address", exact: true }).click();
  await verificationStarted;
  await setupPage.route("**/v1/pickups/carriers", async (route) => {
    const response = await route.fetch();
    const carriers = await response.json();
    await route.fulfill({ response, json: carriers.map((carrier) => carrier.configured
      ? { ...carrier, configuration_id: "00000000-0000-4000-8000-000000000001" } : carrier) });
  });
  await setupPage.clock.fastForward(31_000);
  await expect(setupPage.locator("#pickup-site-dialog")).toBeHidden();
  await setupPage.getByRole("button", { name: "Edit pickup address: Office", exact: true }).click();
  const response = setupPage.waitForResponse("**/v1/pickups/verify-address");
  releaseVerification();
  await response;
  await expect(setupPage.getByLabel("Street address", { exact: true })).toHaveValue("42 EXAMPLE AVE");
  await setupPage.getByLabel("Address label", { exact: false }).fill("Example Office");
  await setupPage.getByRole("button", { name: "Save address", exact: true }).click();
  await expect(setupPage.locator("#pickup-addresses")).toContainText("Example Office");
  await expect(setupPage.locator("#pickup-addresses")).not.toContainText("99 Old Example Road");
  await setupPage.unroute("**/v1/pickups/carriers");
  await setupPage.getByRole("link", { name: "Outbound", exact: true }).click();

  // Losing optional carrier credentials removes every scheduling entry point.
  await setupPage.route("**/v1/pickups/carriers", async (route) => {
    const response = await route.fetch();
    const carriers = await response.json();
    await route.fulfill({ response, json: carriers.map((carrier) => ({ ...carrier, configured: false })) });
  });
  let unusablePreviews = 0;
  setupPage.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/pickups/preview") unusablePreviews++;
  });
  await setupPage.getByRole("button", { name: "Refresh package list", exact: true }).click();
  await expect(setupPage.locator("#pickup-schedule-dialog")).toBeHidden();
  await expect(setupPage.locator("#schedule-pickup")).toBeHidden();
  await expect(setupPage.locator("#show-pickups")).toBeHidden();
  expect(unusablePreviews).toBe(0);
  await setupPage.unroute("**/v1/pickups/carriers");
  await setupPage.getByRole("button", { name: "Refresh package list", exact: true }).click();
  await expect(setupPage.locator("#show-pickups")).toBeVisible();
  await expect(setupPage.locator("#schedule-pickup")).toBeHidden();

  // A permission change removes both entry points even if a refresh races it.
  await setupPage.route("**/v1/pickups/carriers", (route) => route.fulfill({ status: 403, json: { message: "Owner access required" } }));
  await setupPage.getByRole("button", { name: "Refresh package list", exact: true }).click();
  await expect(setupPage.locator("#pickup-schedule-dialog")).toBeHidden();
  await expect(setupPage.locator("#pickup-site-dialog")).toBeHidden();
  await expect(setupPage.locator("#show-pickups")).toBeHidden();
  await expect(setupPage.locator("#schedule-pickup")).toBeHidden();
  await expect(setupPage.locator("#dashboard")).toBeVisible();
  expect(errors).toEqual([]);
  await setupContext.close();
} finally {
  await browser.close();
}
