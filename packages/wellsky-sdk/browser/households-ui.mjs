import { pageConnection } from "./connection.mjs";
import { withPageLock } from "./page-lock.mjs";
import { buildServiceRpcRequest, decodeGwtHouseholdClientIds, getSessionWire, postGwtRpc } from "./gwt-wire.mjs";

/** Household absence and history-aware membership edits through the native Household tab. */
export function createHouseholdUi({ page }) {
  const connection = pageConnection(page),
    base = connection.moduleBaseUrl;
  const ready = () =>
    page.waitForFunction(
      () =>
        !document.body.innerText.includes("Processing...") &&
        !document.body.innerText.includes("Loading..."),
      null,
      { timeout: 30000 },
    );
  const open = async (clientId) => {
    if (
      !Number.isSafeInteger(clientId) ||
      clientId < 1 ||
      new URL(page.url()).origin + new URL(page.url()).pathname !== base + "index.html"
    )
      throw Error("Client and configured application page required");
    if (await page.locator("[role=dialog]:visible").count())
      throw Error("Close dialogs before household workflow");
    if (/Client - \(\d+\)/.test(await page.locator("body").innerText())) {
      await page.getByRole("tab", { name: "Client Information", exact: true }).click();
      await page.getByRole("tab", { name: "Summary", exact: true }).click();
      await ready();
      await page.getByRole("button", { name: "Exit", exact: true }).click();
      await page.waitForURL((u) => u.hash === "#clientPointClientMain");
      await ready();
    }
    await page.goto(base + "index.html#loadClient;clientId=" + clientId);
    await page.waitForFunction(
      (id) =>
        document.body.innerText.includes(`Client - (${id})`) &&
        !document.body.innerText.includes("Processing...") &&
        !document.body.innerText.includes("Loading..."),
      clientId,
      { timeout: 30000 },
    );
    await page.getByRole("tab", { name: "Households", exact: true }).click();
    await page.getByRole("button", { name: "Search Existing Households", exact: true }).waitFor();
    await ready();
  };
  const confirmNoHouseholds = (clientId) =>
    withPageLock(page, async () => {
      const wire = getSessionWire(page, base);
      if (wire) {
        if (
          !Number.isSafeInteger(clientId) ||
          clientId < 1 ||
          new URL(page.url()).origin + new URL(page.url()).pathname !== base + "index.html"
        )
          throw Error("Client and configured application page required");
        const response = await postGwtRpc(
          page,
          buildServiceRpcRequest(base, wire, "HouseholdService", "getCurrentClientHouseholds", ["I", "Z"], [clientId, 1]),
        );
        if (response.status !== 200) throw Error("Household read failed");
        return !decodeGwtHouseholdClientIds(response.body, clientId).hasHouseholds;
      }
      await open(clientId);
      return await page
        .getByText("This Client is not currently a member of any Households.", { exact: true })
        .isVisible();
    });
  const rejoinMember = (input, beforeSave) =>
    withPageLock(page, async () => {
      const { householdId, headClientId, clientId, relationship, dateJoined } = input;
      if (
        ![householdId, headClientId, clientId].every((n) => Number.isSafeInteger(n) && n > 0) ||
        clientId === headClientId ||
        typeof beforeSave !== "function"
      )
        throw Error("Exact household, head and returning member required");
      await open(headClientId);
      const heading = page.getByText(new RegExp("^\\(" + householdId + "\\) "));
      const card = heading.locator(
        'xpath=ancestor::tbody[.//*[@role="button" and normalize-space(.)="Manage Household"]][1]',
      );
      await card.getByRole("button", { name: "Manage Household", exact: true }).click();
      const dialog = page
        .getByRole("dialog")
        .filter({ hasText: new RegExp("Household Information - \\(" + householdId + "\\)") });
      const expand = dialog.getByTitle("Expand Previous Household Members Panel", { exact: true });
      const panelToggle = dialog.locator(
        '[title="Expand Previous Household Members Panel"]:visible, [title="Minimize Previous Household Members Panel"]:visible',
      );
      const rejoin = dialog
        .getByText(new RegExp("^\\(" + clientId + "\\) "))
        .filter({ visible: true })
        .locator('xpath=ancestor::tr[.//*[@title="Re-join Household"]][1]')
        .getByTitle("Re-join Household", { exact: true });
      const save = page.locator('[id="ClientRejoinedHouseholdPopup.save"]:visible');
      const form = save.locator('xpath=ancestor::*[@role="dialog"][1]');
      try {
        await panelToggle.waitFor({ state: "visible", timeout: 15000 });
        if (await expand.isVisible()) await expand.click();
        await rejoin.waitFor({ state: "visible", timeout: 15000 });
        await rejoin.click();
        await save.waitFor();
        const [year, month, day] = dateJoined.slice(0, 10).split("-");
        // Set the three date parts together; this widget validates on each blur and rejects
        // otherwise valid transitions through an intermediate date before the previous end.
        const expected = [month, day, year];
        const dates = ["Month", "Day", "Year"].map((p) =>
          form.getByLabel("Date Client re-joined Household " + p, { exact: true }),
        );
        for (let i = 0; i < dates.length; i++)
          await dates[i].evaluate((el, v) => {
            el.value = v;
          }, expected[i]);
        for (const field of dates)
          await field.evaluate((el) => {
            el.dispatchEvent(new Event("change", { bubbles: true }));
            el.dispatchEvent(new Event("blur"));
          });
        if ((await Promise.all(dates.map((d) => d.inputValue()))).join("/") !== expected.join("/"))
          throw Error("Rejoin effective date was refused");
        const relation = form.getByLabel("Relationship to Head of Household", { exact: true });
        await relation.selectOption({ label: relationship });
        const selects = form.locator("select:visible");
        if (
          (await selects.count()) !== 2 ||
          (await selects.first().inputValue()) !== "No" ||
          (await relation.locator("option:checked").textContent()) !== relationship
        )
          throw Error("Rejoin would change the head or relationship");
        await beforeSave();
        await save.click();
        await save.waitFor({ state: "hidden", timeout: 15000 });
      } finally {
        const cancel = page.locator('[id="ClientRejoinedHouseholdPopup.cancel"]:visible');
        if (await cancel.isVisible()) await cancel.click();
        if (await dialog.isVisible())
          await dialog.getByRole("button", { name: "Exit", exact: true }).first().click();
      }
    });
  return { connection, confirmNoHouseholds, rejoinMember };
}
