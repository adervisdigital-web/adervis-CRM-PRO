/* Соцсети клиента и свой календарь дат (09.12.2026, Артём: «указывать соц. сети при создании сделки»,
   «сделать красивый календарь»). Проверяем поведение глазами пользователя: что ввёл, то и сохранилось
   строкой в клиенте; календарь отдаёт в родное поле yyyy-mm-dd и не закрывает мастер по Esc. */
const { bootLocal, assert, assertEqual } = require("../harness");

module.exports = async function ({ browser, baseUrl, test }) {
  const { context, page } = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}"));

  await test("мастер сделки: ник Telegram, ссылка VK и WhatsApp из телефона сохраняются в клиенте", async () => {
    await page.evaluate(() => window.app.openWizardModal());
    await page.waitForTimeout(400);
    await page.fill("#wz_name", "Проба Соцсетей");
    await page.click("#wz_phone"); await page.keyboard.type("9001112233");
    await page.click('.soc-chip[data-type="telegram"]'); await page.waitForTimeout(150);
    await page.keyboard.type("@proba_tg");
    await page.click('.soc-chip[data-type="other"]'); await page.waitForTimeout(150);
    await page.evaluate(() => { const i = document.activeElement; i.value = "https://vk.com/proba_vk"; i.dispatchEvent(new Event("input", { bubbles: true })); });
    const rowType = await page.evaluate(() => document.activeElement.closest(".soc-row").dataset.type);
    assertEqual(rowType, "vk", "ссылка vk.com в строке «Другое» не превратилась в VK");
    await page.click('.soc-chip[data-type="whatsapp"]'); await page.waitForTimeout(150);
    assertEqual(await page.evaluate(() => document.activeElement.value), "+7 900 111-22-33", "WhatsApp не подставил телефон клиента");
    await page.click('#modalContainer button.primary:has-text("Далее")'); await page.waitForTimeout(400);
    const mine = ((await state()).clients || []).filter((c) => c.name === "Проба Соцсетей");
    assertEqual(mine.length, 1, "клиент не создан или создан дважды");
    assertEqual(mine[0].social, "t.me/proba_tg, vk.com/proba_vk, wa.me/79001112233", "соцсети сохранились не так");
    // назад и снова далее: строки на месте, клиент не задвоился
    await page.evaluate(() => window.app.wizardBack()); await page.waitForTimeout(350);
    const rows = await page.evaluate(() => [...document.querySelectorAll(".soc-row")].map((r) => r.dataset.type).join(","));
    assertEqual(rows, "telegram,vk,whatsapp", "после «Назад» строки соцсетей пропали");
    await page.click('.soc-chip[data-type="instagram"]'); await page.waitForTimeout(150);
    await page.keyboard.type("proba.insta");
    await page.click('#modalContainer button.primary:has-text("Далее")'); await page.waitForTimeout(400);
    const again = ((await state()).clients || []).filter((c) => c.name === "Проба Соцсетей");
    assertEqual(again.length, 1, "после «Назад»-«Далее» клиент задвоился");
    assert(/instagram\.com\/proba\.insta$/.test(again[0].social), "Instagram с точкой в нике принят не за Instagram: " + again[0].social);
  });

  await test("календарь даты: ввод с клавиатуры, стрелки, Enter, Esc не закрывает мастер", async () => {
    const shown = await page.evaluate(() => {
      const n = document.getElementById("wizDeadline"), p = document.getElementById("wizDeadline-dpx");
      return !!n && !!p && n.type === "date" && n.getBoundingClientRect().width <= 1 && p.getBoundingClientRect().width > 100;
    });
    assert(shown, "у дедлайна не своё поле даты (родное видно или своего нет)");
    await page.click("#wizDeadline-dpx");
    await page.keyboard.press("Control+A"); await page.keyboard.press("Backspace");
    await page.keyboard.type("24072027", { delay: 20 }); await page.waitForTimeout(200);
    const typed = await page.evaluate(() => [document.getElementById("wizDeadline-dpx").value, document.getElementById("wizDeadline").value]);
    assertEqual(typed.join(" "), "24.07.2027 2027-07-24", "ввод цифрами не дал дату");
    await page.keyboard.press("ArrowDown"); await page.waitForTimeout(250);
    assertEqual(await page.evaluate(() => document.activeElement && document.activeElement.dataset.iso), "2027-07-24", "↓ не открыл календарь на выбранном дне");
    await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); await page.waitForTimeout(300);
    assertEqual(await page.evaluate(() => document.getElementById("wizDeadline").value), "2027-08-01", "→ ↓ Enter выбрали не тот день");
    await page.click("#wizDeadline-dpx"); await page.waitForTimeout(200);
    await page.keyboard.press("ArrowDown"); await page.waitForTimeout(150);
    await page.keyboard.press("Escape"); await page.waitForTimeout(300);
    const esc = await page.evaluate(() => ({ pop: !!document.querySelector(".dpx-pop.is-in"), wizard: !!document.querySelector("#modalContainer .wizard-modal-box"), v: document.getElementById("wizDeadline").value }));
    assert(!esc.pop && esc.wizard && esc.v === "2027-08-01", "Esc закрыл не календарь или сбросил дату: " + JSON.stringify(esc));
    await page.click(".dpx-btn"); await page.waitForTimeout(250);
    await page.click('.dpx-pop [data-dpx-quick="7"]'); await page.waitForTimeout(250);
    const week = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 7); const p = (n) => String(n).padStart(2, "0"); return [`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, document.getElementById("wizDeadline").value]; });
    assertEqual(week[1], week[0], "«через неделю» поставил не ту дату");
    await page.click("#wizDeadline-dpx"); await page.keyboard.press("Control+A"); await page.keyboard.type("31.02.2027"); await page.keyboard.press("Tab"); await page.waitForTimeout(150);
    assertEqual(await page.evaluate(() => document.getElementById("wizDeadline").value), week[0], "несуществующая дата 31.02 принята");
    await page.evaluate(() => window.app.cancelWizard && window.app.cancelWizard()); await page.waitForTimeout(300);
  });

  await context.close();
};
