/* Даты строк сметы (10.12.2026, Артём: «выбираю дату у первого и у второго, потом у первого дата слетает»).
   Ставим дату первой строке, потом второй — у каждой своя, и после перерисовки обе на месте. */
const { bootLocal, assert, assertEqual } = require("../harness");

module.exports = async function ({ browser, baseUrl, test }) {
  const { page } = await bootLocal(browser, baseUrl, { width: 1440, height: 1000 });
  const st = () => page.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}"));
  const lineDates = async () => {
    const s = await st();
    return Object.fromEntries(Object.entries(s.selected || {}).map(([k, v]) => [k, v.date || ""]));
  };

  await test("смета: дата второй строки не сбрасывает дату первой (ввод с клавиатуры)", async () => {
    await page.evaluate(() => { window.app.addItem("camera_operator"); window.app.addItem("photographer"); });
    await page.waitForTimeout(500);
    await page.evaluate(() => { window.app.go("deal"); window.app.expandAllEstimate(); });
    await page.waitForTimeout(600);
    const ids = await page.evaluate(() => [...document.querySelectorAll('input[type="date"][data-scope="line"][data-key="date"]')].map((n) => n.dataset.id));
    assert(ids.length >= 2, "в смете нет двух полей даты у строк: " + ids.length);
    const typeInto = async (id, digits) => {
      const sel = `.dpx-input[data-dpx-sig="line|date|${id}"]`;
      await page.click(sel);
      await page.keyboard.press("Control+A"); await page.keyboard.press("Backspace");
      await page.keyboard.type(digits, { delay: 15 });
      await page.waitForTimeout(400);
    };
    await typeInto(ids[0], "16122026");
    await page.mouse.click(5, 5); await page.waitForTimeout(400);
    await typeInto(ids[1], "10122026");
    await page.mouse.click(5, 5); await page.waitForTimeout(500);
    const d = await lineDates();
    assertEqual(d[ids[0]] + " / " + d[ids[1]], "2026-12-16 / 2026-12-10", "даты строк сметы");
  });

  await test("смета: дата второй строки календарём не сбрасывает первую", async () => {
    const ids = await page.evaluate(() => [...document.querySelectorAll('input[type="date"][data-scope="line"][data-key="date"]')].map((n) => n.dataset.id));
    const pick = async (id) => {
      await page.click(`.dpx-input[data-dpx-sig="line|date|${id}"] ~ .dpx-btn`);
      await page.waitForTimeout(300);
      const day = await page.$('.dpx-pop .dpx-day:not(.is-out)');
      await day.click();
      await page.waitForTimeout(500);
    };
    await pick(ids[1]);
    const before = await lineDates();
    await pick(ids[0]);
    const after = await lineDates();
    assertEqual(after[ids[1]], before[ids[1]], "дата второй строки после выбора у первой");
    assert(after[ids[0]] && after[ids[1]], "у одной из строк нет даты: " + JSON.stringify(after));
  });

  await test("смета: клик в поле первой строки, день, потом во второй, день — обе даты на месте", async () => {
    const ids = await page.evaluate(() => [...document.querySelectorAll('input[type="date"][data-scope="line"][data-key="date"]')].map((n) => n.dataset.id));
    const pickByField = async (id, nth) => {
      await page.click(`.dpx-input[data-dpx-sig="line|date|${id}"]`);
      await page.waitForTimeout(300);
      const days = await page.$$('.dpx-pop.is-in .dpx-day:not(.is-out)');
      await days[nth].click();
      await page.waitForTimeout(600);
    };
    await pickByField(ids[0], 15);
    const first = (await lineDates())[ids[0]];
    await pickByField(ids[1], 9);
    const d = await lineDates();
    const shown = await page.evaluate((ids) => ids.map((id) => (document.querySelector(`.dpx-input[data-dpx-sig="line|date|${id}"]`) || {}).value), ids);
    assertEqual(d[ids[0]], first, "дата первой строки после выбора у второй (на экране: " + shown.join(" / ") + ")");
    assert(shown[0] && shown[1], "на экране пустое поле даты: " + shown.join(" / "));
  });

  await test("смета: даты строк переживают переключение сделок и перезагрузку", async () => {
    const before = await lineDates();
    const cur = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return { id: s.activeProjectId || s.project?.id || "", others: (s.savedProjects || []).map((p) => p.id) };
    });
    const other = cur.others.find((x) => x !== cur.id);
    if (other) {
      await page.evaluate((o) => window.app.openDeal(o), other); await page.waitForTimeout(600);
      await page.evaluate((o) => window.app.openDeal(o), cur.id); await page.waitForTimeout(600);
    }
    const back = await lineDates();
    assertEqual(JSON.stringify(back), JSON.stringify(before), "даты после переключения сделок (было " + (other ? "переключение" : "без другой сделки") + ")");
    await page.reload(); await page.waitForTimeout(1500);
    const after = await lineDates();
    assertEqual(JSON.stringify(after), JSON.stringify(before), "даты после перезагрузки");
  });

  await test("окно: выделение текста с выходом мыши на затемнение не закрывает окно, обычный щелчок мимо закрывает", async () => {
    await page.evaluate(() => window.app.openWizardModal()); await page.waitForTimeout(400);
    await page.fill("#wz_name", "Арина Черемных, проект");
    const box = await page.locator("#wz_name").boundingBox();
    await page.mouse.move(box.x + box.width - 5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 10, box.y + box.height / 2, { steps: 5 });
    await page.mouse.move(8, 8, { steps: 8 });          // за край окна, на затемнение
    await page.mouse.up();
    await page.waitForTimeout(300);
    const open = await page.evaluate(() => !!document.querySelector("#modalContainer .wizard-modal-box"));
    assert(open, "окно закрылось после выделения текста с выходом мыши за край");
    await page.mouse.click(8, 8); await page.waitForTimeout(400);
    const closed = await page.evaluate(() => !document.querySelector("#modalContainer .wizard-modal-box"));
    assert(closed, "обычный щелчок по затемнению больше не закрывает окно");
  });
};
