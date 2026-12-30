// Ключевые UX-паттерны Фаз I/H: undo-тост вместо confirm() и смена этапа
// на канбан-карточке через нативный select (тач-фолбэк вместо HTML5 DnD).
const { bootLocal, bootWithSession, assert, assertEqual } = require("../harness");

async function homeDealCount(page) {
  await page.evaluate(() => window.app.go("home"));
  await page.waitForTimeout(80);
  return page.evaluate(() => document.querySelectorAll(".deal-card").length);
}

async function dealId(page) {
  await page.evaluate(() => window.app.go("home"));
  await page.waitForTimeout(80);
  // data-deal-id, а не разбор onclick: имя обработчика меняли (selectActiveDeal →
  // openDeal), и такой разбор молча переставал находить карточки — ровно на этом
  // однажды сломалось и само перетаскивание в app.js.
  return page.evaluate(() => {
    const el = document.querySelector("[data-deal-id]");
    return el ? el.getAttribute("data-deal-id") : null;
  });
}


// В наборе одна страница на все тесты, и предыдущий тест может оставить висеть
// подтверждение «Закрыть окно?» — оно перехватывает клики следующего. Начинаем
// с чистого экрана: отвечаем «Отменить» на всё, что осталось открытым.
async function dismissStaleDialog(page) {
  const overlay = await page.$(".confirm-dialog-overlay");
  if (!overlay) return;
  const cancel = await page.$(".confirm-dialog-overlay button:not(.primary):not(.danger)");
  if (cancel) await cancel.click();
  else await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
}

module.exports = async function ({ browser, baseUrl, test }) {
  /* Предел активных сделок младшего тарифа читаем из самого app.js (TIER_RULES):
     разойдётся с кодом — тест соврёт, а не поймает. */
  const START_DEALS = Number((require("fs").readFileSync(require("path").join(__dirname, "..", "..", "app.js"), "utf8")
    .match(/start:\s*\{\s*deals:\s*(\d+)/) || [])[1] || 0);

  /* Ввод в СОБСТВЕННЫЙ диалог приложения. Раньше эти тесты подменяли window.prompt —
     системное окно заменили на свой диалог (оно чуждо в PWA, не держит фокус-ловушку и
     стиль), и подмена перестала что-либо значить: код ждал ответа, окно висело, а
     следующие тесты падали по таймауту клика. Теперь отвечаем как человек. */
  async function answerPrompt(p, value) {
    await p.waitForSelector(".confirm-dialog-overlay .confirm-dialog-input", { timeout: 8000 });
    await p.evaluate((v) => {
      const i = document.querySelector(".confirm-dialog-overlay .confirm-dialog-input");
      i.value = v;
      i.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".confirm-dialog-overlay .confirm-ok").click();
    }, value);
    await p.waitForTimeout(180);
  }
  const { context, page } = await bootLocal(browser, baseUrl, { width: 1000, height: 820, seedDemo: true });

  await test("undo-тост: удаление проекта показывает «Отменить» и восстанавливается", async () => {
    const id = await dealId(page);
    assert(id, "нет демо-сделки");
    const before = await homeDealCount(page);
    assert(before > 0, "на главной нет карточек сделок");

    await page.evaluate((pid) => window.app.deleteSavedProject(pid), id);
    await page.waitForTimeout(100);

    const toast = await page.evaluate(() => {
      const el = document.getElementById("toast");
      return {
        shown: !!el && el.classList.contains("show"),
        hasUndo: !!(el && el.querySelector(".toast-undo")),
        text: el ? el.textContent : "",
      };
    });
    assert(toast.shown, "тост не показан после удаления");
    assert(toast.hasUndo, "нет кнопки «Отменить» в тосте");
    assert(/отмен/i.test(toast.text), "в тосте нет текста отмены: " + toast.text);

    const afterDelete = await homeDealCount(page);
    assertEqual(afterDelete, before - 1, "карточка не исчезла после удаления");

    await page.evaluate(() => window.app.undoLastDelete());
    await page.waitForTimeout(100);
    const afterUndo = await homeDealCount(page);
    assertEqual(afterUndo, before, "проект не восстановился после «Отменить»");
  });

  await test("канбан: setKanbanStatus меняет этап и сохраняет его на карточке", async () => {
    const id = await dealId(page);
    assert(id, "нет демо-сделки");
    const target = "Договор";

    await page.evaluate(([pid, st]) => window.app.setKanbanStatus("crm", pid, st), [id, target]);
    await page.waitForTimeout(100);

    const toastText = await page.evaluate(() => {
      const el = document.getElementById("toast");
      return el ? el.textContent : "";
    });
    assert(toastText.includes(target), "нет тоста смены статуса: " + toastText);

    // Персистентность: на канбан-карточке select этапа теперь показывает новый статус
    await page.evaluate(() => window.app.go("crm"));
    await page.waitForTimeout(120);
    const val = await page.evaluate((pid) => {
      for (const s of document.querySelectorAll("select")) {
        const oc = s.getAttribute("onchange") || "";
        if (oc.includes("setKanbanStatus") && oc.includes(pid)) return s.value;
      }
      return null;
    }, id);
    assertEqual(val, target, "этап не сохранился на канбан-карточке");
  });

  await test("render() сохраняет позицию прокрутки на том же виде", async () => {
    // Длинный вид (каталог) → скроллим вниз → перерисовка не должна прыгнуть наверх.
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(150);
    const scrollable = await page.evaluate(() => {
      window.scrollTo(0, 500);
      return window.scrollY;
    });
    assert(scrollable > 50, "страница каталога слишком короткая для проверки скролла: " + scrollable);
    const after = await page.evaluate(() => {
      window.app.render();
      return window.scrollY;
    });
    assert(Math.abs(after - scrollable) < 30, `скролл не сохранился: было ${scrollable}, стало ${after}`);
  });

  await test("список сделок: пагинация по 30 + «показать ещё»", async () => {
    const id = await dealId(page);
    assert(id, "нет демо-сделки");
    // Доводим число сделок до ~35 дублированием, чтобы сработала пагинация (страница = 30).
    await page.evaluate((pid) => { for (let i = 0; i < 34; i++) window.app.duplicateSavedProject(pid); }, id);
    await page.waitForTimeout(400);
    await page.evaluate(() => { window.app.setCrmView("grid"); window.app.go("home"); });
    await page.waitForTimeout(200);
    const first = await page.evaluate(() => ({
      cards: document.querySelectorAll(".deal-card").length,
      hasMore: [...document.querySelectorAll("button")].some(b => /Показать ещё/.test(b.textContent)),
    }));
    assertEqual(first.cards, 30, "на первой странице должно быть ровно 30 карточек, а не " + first.cards);
    assert(first.hasMore, "нет кнопки «Показать ещё» при 35 сделках");
    await page.evaluate(() => window.app.crmShowMore());
    await page.waitForTimeout(150);
    const more = await page.evaluate(() => document.querySelectorAll(".deal-card").length);
    assert(more > 30, `после «Показать ещё» карточек не прибавилось: 30 → ${more}`);
  });

  // Каталог рендерил все 93 позиции сразу (на телефоне страница ~26 000px и 93 живых
  // <input> цены, пересобираемых каждым render). Пагинация не должна ломать поиск:
  // счётчик обязан считать ВСЕ совпадения, а при вводе запроса лимит — сбрасываться.
  await test("каталог: пагинация по 24 + «показать ещё»; поиск сбрасывает лимит", async () => {
    await page.evaluate(() => { window.app.setSearch(""); window.app.setTab("all"); window.app.go("catalog"); });
    await page.waitForTimeout(220);
    const first = await page.evaluate(() => ({
      cards: document.querySelectorAll(".catalog-grid > .item").length,
      found: parseInt((document.querySelector(".catalog-found-count") || {}).textContent || "0", 10),
      more: !!document.querySelector("[onclick*='catalogShowMore']"),
    }));
    assertEqual(first.cards, 24, "на первой странице каталога должно быть 24 карточки, а не " + first.cards);
    assert(first.found > 24, `счётчик должен считать ВСЕ совпадения (>24), а показал ${first.found}`);
    assert(first.more, "нет кнопки «Показать ещё» в каталоге");

    await page.evaluate(() => window.app.catalogShowMore());
    await page.waitForTimeout(150);
    const grown = await page.evaluate(() => document.querySelectorAll(".catalog-grid > .item").length);
    assertEqual(grown, 48, `после «Показать ещё» должно стать 48 карточек, стало ${grown}`);

    // Поиск сужает выборку — лимит сбрасывается, результат виден целиком, кнопки нет.
    await page.evaluate(() => window.app.setSearch("монтаж"));
    await page.waitForTimeout(200);
    const searched = await page.evaluate(() => ({
      cards: document.querySelectorAll(".catalog-grid > .item").length,
      found: parseInt((document.querySelector(".catalog-found-count") || {}).textContent || "0", 10),
      more: !!document.querySelector("[onclick*='catalogShowMore']"),
    }));
    assert(searched.cards > 0, "поиск «монтаж» не дал результатов");
    assertEqual(searched.cards, searched.found, "при поиске показаны не все найденные позиции");
    assert(!searched.more, "при коротком результате поиска кнопка «Показать ещё» лишняя");

    // Сброс поиска возвращает пагинацию к первой странице, а не к разросшемуся лимиту.
    await page.evaluate(() => window.app.setSearch(""));
    await page.waitForTimeout(200);
    const back = await page.evaluate(() => document.querySelectorAll(".catalog-grid > .item").length);
    assertEqual(back, 24, `после сброса поиска лимит должен вернуться к 24, а не ${back}`);
  });

  // Сайдбар каталога: 13 плоских категорий заменены семью группами по ходу проекта
  // (подготовка → команда → техника → пост → дистрибуция). Принадлежность считает
  // itemGroup() по способу расчёта, поэтому новая позиция каталога не может выпасть
  // из групп молча — проверяем, что сумма по группам равна всему каталогу.
  await test("каталог: группы покрывают все позиции и раскрывают подкатегории", async () => {
    await page.evaluate(() => { window.app.setSearch(""); window.app.setTab("all"); window.app.go("catalog"); });
    await page.waitForTimeout(250);

    // Размер группы читаем из data-атрибута, а не из текста кнопки: там показывается
    // либо число выбранных позиций, либо размер группы — по тексту не различить.
    const groups = await page.$$eval("#appContent [data-group]", (bs) =>
      bs.map((b) => ({ id: b.dataset.group, size: Number(b.dataset.groupSize) }))
    );
    assert(groups.length >= 7, "в сайдбаре меньше семи групп: " + JSON.stringify(groups));

    const total = await page.evaluate(() => parseInt((document.querySelector(".catalog-found-count") || {}).textContent || "0", 10));
    const sum = groups.reduce((s, g) => s + g.size, 0);
    assertEqual(sum, total, `сумма по группам (${sum}) не сходится с каталогом (${total}) — позиция выпала из групп`);

    // Раскрытие не привязано к выбору: групп можно держать открытыми несколько,
    // повторный клик по выбранной сворачивает её.
    const count = () => page.$$eval("#appContent .catalog-cat-item", (b) => b.length);
    const before = await count();
    await page.evaluate(() => { window.app.toggleCatalogGroup("crew"); });
    await page.waitForTimeout(250);
    const oneOpen = await count();
    assert(oneOpen > before, "подкатегории раскрытой группы не появились");

    await page.evaluate(() => { window.app.toggleCatalogGroup("post"); });
    await page.waitForTimeout(250);
    const twoOpen = await count();
    assert(twoOpen > oneOpen, "вторая группа не раскрылась одновременно с первой");
    const openGroups = await page.$$eval("#appContent [data-group]", (b) => b.filter((x) => x.dataset.open === "1").length);
    assertEqual(openGroups, 2, "открытых групп должно быть две");

    await page.evaluate(() => { window.app.toggleCatalogGroup("post"); });
    await page.waitForTimeout(250);
    assertEqual(await count(), oneOpen, "повторный клик по выбранной группе не свернул её");

    const shown = await page.evaluate(() => document.querySelectorAll(".catalog-grid > .item").length);
    assert(shown > 0, "в группе «Команда» не показано ни одной позиции");
    await page.evaluate(() => { window.app.setTab("all"); });
  });

  /* Навигация каталога (владелец 02.10.2026): «Все» шли сплошным алфавитом с
     разделами вперемешку, поиск полосой через весь каталог уезжал при
     прокрутке, «Все услуги · 202 позиции» дублировали колонку. Теперь «Все» —
     блоками в порядке колонки, клик по разделу в «Все» ведёт к блоку (и
     подсвечивает его), строка поиска прилипает под верхней полосой, «/» ставит
     курсор в поиск, Esc его очищает, а счётчики колонки при поиске считают
     найденное в разделе. */
  await test("каталог: «Все» разделами, клик в колонке ведёт к блоку, поиск прилипает и откликается на «/»", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      await p.evaluate(() => { window.app.go("catalog"); window.app.setSearch(""); window.app.setTab("all"); window.scrollTo(0, 0); });
      await p.waitForTimeout(1100);
      const layout = await p.evaluate(() => {
        const nav = [...document.querySelectorAll(".catalog-cat-item[data-group]")].map((x) => x.dataset.group);
        const blocks = [...document.querySelectorAll(".catalog-block")].map((x) => x.dataset.block);
        const head = document.querySelector(".catalog-section-head");
        return { nav, blocks, headShown: !!head && getComputedStyle(head).display !== "none" };
      });
      assert(layout.blocks.length >= 2, "в «Все» нет блоков разделов: " + JSON.stringify(layout.blocks));
      assertEqual(new Set(layout.blocks).size, layout.blocks.length, "раздел встречается в ленте дважды — порядок «Все» не по разделам: " + layout.blocks.join(","));
      const order = layout.blocks.filter((g) => layout.nav.includes(g)).map((g) => layout.nav.indexOf(g));
      assert(order.every((v, i) => i === 0 || v > order[i - 1]), "блоки «Все» идут не в порядке колонки: " + layout.blocks.join(","));
      assert(!layout.headShown, "над «Все» снова шапка «Все услуги · N позиций» — дубль колонки слева");

      // Клик по последнему разделу колонки (его ещё нет в первой порции) — прокрутка к блоку
      const target = layout.nav[layout.nav.length - 2] || layout.nav[layout.nav.length - 1];
      await p.click(`.catalog-cat-item[data-group="${target}"]`);
      await p.waitForTimeout(1900);
      const jumped = await p.evaluate((g) => {
        const head = document.querySelector(`.catalog-block[data-block="${g}"] .catalog-block-head`);
        const bar = document.querySelector(".catalog-toolbar").getBoundingClientRect();
        const topbar = document.querySelector(".topbar").getBoundingClientRect();
        return {
          tabAll: !!document.querySelector('.catalog-cat-item.active[onclick*="setTab(\'all\')"]'),
          headTop: head ? Math.round(head.getBoundingClientRect().top) : null,
          stick: head ? parseFloat(getComputedStyle(head).top) : null,
          here: [...document.querySelectorAll(".catalog-cat-item.is-here")].map((x) => x.dataset.group),
          barTop: Math.round(bar.top), barH: Math.round(bar.height), topbarBottom: Math.round(topbar.bottom),
          scrolled: Math.round(scrollY),
        };
      }, target);
      assert(jumped.tabAll, "клик по разделу в «Все» сузил список вместо прокрутки к блоку");
      assert(jumped.headTop !== null, `блока «${target}» нет в ленте — клик не догрузил порцию до него`);
      assert(Math.abs(jumped.headTop - jumped.stick) <= 3, `шапка блока «${target}» не доехала до места: ${jumped.headTop}px при ${jumped.stick}px`);
      assertEqual(jumped.here.join(","), target, "колонка подсвечивает не тот раздел, что на экране");
      assert(jumped.scrolled > 1000, "страница не прокрутилась к разделу");
      assert(Math.abs(jumped.barTop - jumped.topbarBottom) <= 2 && jumped.barH > 30, `строка поиска не прилипла под верхней полосой: верх ${jumped.barTop}px, полоса до ${jumped.topbarBottom}px`);

      // «/» — к поиску; счётчики колонки = найденное в разделе, сумма = «N найдено»; Esc — сброс
      await p.evaluate(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); });
      await p.keyboard.press("/");
      assert(await p.evaluate(() => document.activeElement && document.activeElement.classList.contains("catalog-search-input")), "«/» не поставил курсор в поиск каталога");
      await p.keyboard.type("монтаж", { delay: 20 });
      await p.waitForTimeout(500);
      const searched = await p.evaluate(() => {
        const counts = [...document.querySelectorAll(".catalog-cat-item[data-group] .catalog-cat-count")].map((x) => ({ n: parseInt(x.textContent, 10) || 0, zero: x.classList.contains("is-zero") }));
        return {
          sum: counts.reduce((s, c) => s + c.n, 0),
          zeros: counts.filter((c) => c.n === 0).length,
          zeroMarked: counts.filter((c) => c.n === 0 && c.zero).length,
          found: parseInt((document.querySelector(".catalog-found-count") || {}).textContent || "0", 10),
        };
      });
      assert(searched.found > 0, "поиск «монтаж» ничего не нашёл");
      assertEqual(searched.sum, searched.found, "сумма счётчиков колонки при поиске не равна «найдено»");
      assertEqual(searched.zeroMarked, searched.zeros, "раздел без совпадений не помечен бледным нулём");
      await p.keyboard.press("Escape");
      await p.waitForTimeout(500);
      const cleared = await p.evaluate(() => ({ v: document.querySelector(".catalog-search-input").value, blocks: document.querySelectorAll(".catalog-block").length }));
      assertEqual(cleared.v, "", "Esc не очистил поиск каталога");
      assert(cleared.blocks >= 2, "после сброса поиска «Все» не вернулись блоками");
    } finally {
      await b.context.close();
    }
  });

  // Кнопка навигации каталога — единственный указатель раздела на телефоне (список
  // там скрыт и открывается листом), поэтому она обязана называть то, что показано
  // ниже. Подкатегории бывают ДВУХ видов: у групп с разными category это сама
  // категория («creative»), у односоставных — тег с префиксом «sub:». Первый вид
  // подпись не разбирала и молча откатывалась на «Все»: выбран «Креатив», написано
  // «Все». Перебираем ВСЕ пункты навигации и сверяем подпись с текстом пункта —
  // сторож переживёт появление третьего вида подгрупп.
  await test("каталог: кнопка навигации подписана выбранным разделом", async () => {
    await page.evaluate(() => { window.app.setSearch(""); window.app.setTab("all"); window.app.go("catalog"); });
    await page.waitForTimeout(250);

    // Подгруппы есть в разметке только у раскрытой группы — раскрываем все.
    const groups = await page.$$eval("#appContent .catalog-cat-item[data-group]", (bs) => bs.map((b) => b.dataset.group));
    for (const g of groups) {
      await page.evaluate((v) => window.app.toggleCatalogGroup(v), g);
      await page.waitForTimeout(60);
    }

    // Подпись пункта = текст кнопки без счётчика и без стрелки раскрытия.
    const items = await page.$$eval("#appContent .catalog-cat-item", (bs) =>
      bs
        .map((b) => {
          const oc = b.getAttribute("onclick") || "";
          const tab = oc.match(/app\.setTab\('([^']+)'\)/);
          // С 02.10.2026 раздел в колонке зовёт catalogNavClick (в «Все» — прокрутка к блоку)
          const grp = oc.match(/app\.(?:toggleCatalogGroup|catalogNavClick)\('([^']+)'\)/);
          if (!tab && !grp) return null;
          const clone = b.cloneNode(true);
          clone.querySelectorAll(".catalog-cat-count, .catalog-cat-picked, .catalog-cat-sub").forEach((c) => c.remove());   // вторая строка раздела (подсказка или «в смете») — не название
          const label = clone.textContent.replace(/▶/g, "").replace(/\s+/g, " ").trim();
          return { id: tab ? tab[1] : "grp:" + grp[1], group: !tab, label };
        })
        .filter(Boolean)
    );
    assert(items.length >= 15, "в навигации каталога меньше пятнадцати пунктов: " + items.length);

    const wrong = [];
    for (const it of items) {
      if (it.group) await page.evaluate((v) => window.app.toggleCatalogGroup(v), it.id.slice(4));
      else await page.evaluate((v) => window.app.setTab(v), it.id);
      await page.waitForTimeout(90);
      const shown = await page.evaluate(() =>
        ((document.querySelector(".catalog-nav-trigger-label strong") || {}).textContent || "").trim()
      );
      // У подгрупп «sub:…» подпись показывает группу-родителя — это осознанно:
      // «Оборудование» на кнопке, «Камеры» в раскрытом списке под ней.
      const ok = it.id.startsWith("sub:") ? shown.length > 0 && shown !== "Все" : shown === it.label;
      if (!ok) wrong.push(`${it.id}: «${shown}» вместо «${it.label}»`);
    }
    await page.evaluate(() => window.app.setTab("all"));
    assertEqual(wrong.length, 0, "кнопка навигации каталога врёт о выбранном разделе:\n  " + wrong.join("\n  "));
  });

  // Пустая смета ведёт по шагам сборки (люди → техника → пост), а не просто говорит
  // «добавьте услуги»: каждый шаг открывает каталог сразу своей группой.
  await test("пустая смета: шаги сборки открывают нужную группу каталога", async () => {
    await page.evaluate(() => {
      window.app.startWizard();
      window.app.wizardSetField("projectName", "Пустая смета");
      window.app.finishWizard("estimate");
    });
    await page.waitForTimeout(350);
    const txt = await page.$eval("#appContent", (el) => el.textContent.replace(/\s+/g, " "));
    assert(/Соберите смету по шагам/.test(txt), "на пустой смете нет пошаговой подсказки");
    assert(/Шаг 1/.test(txt) && /Шаг 3/.test(txt), "показаны не все шаги сборки");

    await page.evaluate(() => { window.app.goCatalogGroup("gear"); });
    await page.waitForTimeout(350);
    const active = await page.$$eval("#appContent [data-group].active", (b) => b.map((x) => x.dataset.group));
    assertEqual(active.join(","), "gear", "шаг открыл каталог не той группой");
    const cards = await page.evaluate(() => document.querySelectorAll(".catalog-grid > .item").length);
    assert(cards > 0, "в открытой группе нет позиций");
  });

  // Обе вкладки услуг рисуют одну <aside>, и подпись кнопки навигации у них общая
  // (pkgNavCurrentLabel вынесена наружу 06.08). 07.08 из-за этого весь раздел падал
  // с «ReferenceError: CAT_META is not defined»: константу оставили локальной внутри
  // renderPackages, а читает её и вынесенная функция. Падало НЕ всегда — условие
  // `filter !== "all" && CAT_META[filter]` замыкается на «Все», поэтому свежий вход
  // и весь набор были зелёными, а у того, кто раз выбрал категорию, раздел не
  // открывался вовсе: выбор лежит в state и переживает перезагрузку.
  //
  // Меряем результат, а не способ: по КАЖДОЙ категории раздел показывает карточки,
  // а не экран ошибки, и кнопка навигации подписана тем же, что и пункт списка.
  await test("пакеты: каждая категория открывает раздел, а не роняет его", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("packages"));
    await page.waitForTimeout(250);

    // Категории читаем из живого DOM: добавят новую — сторож проверит и её.
    const cats = await page.$$eval("#appContent .catalog-cat-item", (bs) =>
      bs
        .map((b) => {
          const m = (b.getAttribute("onclick") || "").match(/setPkgCatFilter\('([^']+)'\)/);
          const first = b.querySelector("span");
          // вторая строка раздела («от 10 500 ₽», с 12.12) — не подпись
          const clone = first ? first.cloneNode(true) : null;
          if (clone) clone.querySelectorAll(".catalog-cat-sub").forEach((x) => x.remove());
          return m ? { id: m[1], label: (clone ? clone.textContent : "").replace(/\s+/g, " ").trim() } : null;
        })
        .filter(Boolean)
    );
    assert(cats.length >= 8, "в списке категорий пакетов меньше восьми пунктов: " + cats.length);

    const broken = [];
    for (const c of cats) {
      await page.evaluate((id) => window.app.setPkgCatFilter(id), c.id);
      await page.waitForTimeout(120);
      const st = await page.evaluate(() => {
        const el = document.getElementById("appContent");
        return {
          crashed: /Что-то пошло не так/.test(el ? el.innerText : ""),
          cards: document.querySelectorAll(".package-card").length,
          label: ((document.querySelector(".catalog-nav-trigger-label strong") || {}).textContent || "").trim(),
        };
      });
      /* «Свои» и «Избранное» на демо-данных пусты ШТАТНО: это не категории, а
         состояния, и на свежем аккаунте в них честно ничего нет. Пустой экран им
         при этом всё равно запрещён — каждая показывает пустое состояние с
         объяснением, и это проверяется отдельно (смоук «ни один раздел не
         показывает пустой экран»). Здесь снимаем только требование карточек. */
      const состояния = ["own", "favorites", "hidden"];
      if (st.crashed) broken.push(`${c.id}: экран ошибки вместо раздела`);
      else if (st.label !== c.label) broken.push(`${c.id}: подпись «${st.label}» вместо «${c.label}»`);
      else if (!состояния.includes(c.id) && !st.cards) broken.push(`${c.id}: ни одной карточки`);
    }
    await page.evaluate(() => window.app.setPkgCatFilter("all"));
    assertEqual(broken.length, 0, "категории пакетов не открываются:\n  " + broken.join("\n  "));
  });

  /* «Настроить разделы» у пакетов — та же настройка, что у каталога, но правило
     скрытия НАМЕРЕННО жёстче: у каталога скрытый раздел уходит только из списка
     слева (услуги остаются в «Все»), а у пакетов лента и есть весь экран — убрать
     один пункт слева значило бы не убрать ничего.
     Ради чего сторож: скрытая категория уходит и из списка, и из ленты; пакеты при
     этом НЕ пропадают — их находит поиск; экран говорит, что часть скрыта; выбор,
     павший на скрытую категорию, не оставляет человека перед пустотой. */
  await test("пакеты: скрытая категория уходит из ленты, но находится поиском", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => { window.app.setPkgSearch(""); window.app.setPkgCatFilter("all"); window.app.go("packages"); });
    await page.waitForTimeout(450);

    const read = () => page.evaluate(() => ({
      cats: [...document.querySelectorAll(".catalog-cat-item[data-pkg-cat]")].map((b) => b.dataset.pkgCat),
      cards: document.querySelectorAll(".package-card").length,
      cfg: !!document.querySelector('.catalog-cat-config[onclick*="openPkgCatsConfig"]'),
      nav: (document.querySelector(".catalog-cat-sidebar") || {}).innerText || "",
      label: ((document.querySelector(".catalog-nav-trigger-label strong") || {}).textContent || "").trim(),
    }));

    const before = await read();
    assert(before.cats.includes("photo"), "в списке категорий пакетов нет «Фото»");
    assert(before.cfg, "внизу списка категорий пакетов нет «Настроить разделы»");

    await page.evaluate(() => window.app.setPkgCatFilter("photo"));
    await page.waitForTimeout(250);
    const photo = await page.evaluate(() => ({
      cards: document.querySelectorAll(".package-card").length,
      name: ((document.querySelector(".pkg-card-name") || {}).textContent || "").trim(),
    }));
    assert(photo.cards > 0 && photo.name, "в категории «Фото» нет пакетов — тест не о том");

    await page.evaluate(() => window.app.togglePkgCatHidden("photo"));
    await page.waitForTimeout(350);

    const after = await read();
    assert(!after.cats.includes("photo"), "скрытая категория осталась в списке слева");
    assertEqual(after.cards, before.cards - photo.cards, "лента потеряла не ровно пакеты скрытой категории");
    assert(/скрыто/.test(after.nav), "экран не говорит, что часть категорий скрыта — «куда делись пакеты» без ответа");
    assertEqual(after.label, "Все", "скрыли выбранную категорию, а экран остался отфильтрованным по ней");

    // Скрытие — про глаза, а не про удаление: поиск обязан доставать скрытое.
    await page.evaluate((q) => window.app.setPkgSearch(q), photo.name);
    await page.waitForTimeout(700);
    const found = await page.evaluate((n) =>
      [...document.querySelectorAll(".pkg-card-name")].filter((x) => x.textContent.trim() === n).length, photo.name);
    assert(found > 0, "пакет скрытой категории не находится поиском — значит, скрытие его удалило");

    await page.evaluate(() => { window.app.setPkgSearch(""); window.app.togglePkgCatHidden("photo"); });
    await page.waitForTimeout(700);
    const restored = await read();
    assertEqual(restored.cards, before.cards, "категория вернулась не полностью");
  });

  /* Задачи ЗАКРЫТЫХ сделок (архив, завершённые) висели в списке наравне с живыми
     и вечно росли в счётчике «Просрочено»: сделка сдана полгода назад, а её
     недоделанная задача каждый день говорит «просрочен на 180 дн.». Тот же
     дефект, что уже правили в телеграм-статистике: закрытая сделка обязана
     уходить из оперативных чисел.

     Но скрытое обязано быть НАЗВАНО — иначе «потерял задачи» не лучше «вечно
     висят». Проверяем оба конца: их нет в списке и в счётчиках, и при этом видно,
     сколько их и как показать; показанные помечены статусом сделки; поиск
     достаёт их и без включения показа. */
  await test("задачи: закрытые сделки уходят из списка и «Просрочено», но названы", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      await own.page.evaluate(() => {
        const past = new Date(); past.setDate(past.getDate() - 5);
        window.app.createTask();
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state"));
        window.app.updateTask(st.tasks[0].id, "title", "Свести звук");
        window.app.updateTask(st.tasks[0].id, "deadline", past.toISOString().slice(0, 10));
      });
      // Снимок сделки достраивается по таймеру — без паузы архив унесёт пустой снимок.
      await own.page.waitForTimeout(2600);
      await own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state"));
        window.app.archiveDeal(st.activeProjectId);
      });
      await own.page.waitForTimeout(500);
      await own.page.evaluate(() => window.app.go("global-tasks"));
      await own.page.waitForTimeout(500);

      const view = () => own.page.evaluate(() => {
        const txt = (el) => (el && el.innerText ? el.innerText.replace(/\s+/g, " ").trim() : "");
        return {
          stats: txt(document.querySelector(".gtask-stats")),
          rows: [...document.querySelectorAll(".gtask-row")].map((r) => txt(r)),
          offer: [...document.querySelectorAll(".show-more-row .btn, .empty__actions .btn")].map((b) => txt(b)),
        };
      });

      const hidden = await view();
      assertEqual(hidden.rows.length, 0, "задача архивной сделки осталась в списке: " + JSON.stringify(hidden.rows));
      assert(/ПРОСРОЧЕНО 0/i.test(hidden.stats.toUpperCase()),
        "задача архивной сделки всё ещё считается просроченной: " + hidden.stats);
      assert(hidden.offer.some((t) => /закрыт/i.test(t)),
        "экран не говорит, что задачи закрытых сделок скрыты: " + JSON.stringify(hidden.offer));

      await own.page.evaluate(() => {
        const b = [...document.querySelectorAll(".empty__actions .btn, .show-more-row .btn")]
          .find((x) => /закрыт/i.test(x.textContent));
        b.click();
      });
      await own.page.waitForTimeout(600);
      const shown = await view();
      assertEqual(shown.rows.length, 1, "показ задач закрытых сделок ничего не показал");
      assert(/Архив/.test(shown.rows[0]), "задача закрытой сделки не помечена статусом: " + shown.rows[0]);
      assert(shown.offer.some((t) => /Скрыть/i.test(t)), "нет обратного хода — скрыть их снова нечем");

      // Поиск достаёт закрытые независимо от переключателя
      await own.page.evaluate(() => {
        const b = [...document.querySelectorAll(".show-more-row .btn")].find((x) => /Скрыть/i.test(x.textContent));
        b.click();
      });
      await own.page.waitForTimeout(500);
      await own.page.evaluate(() => window.app.setGlobalTaskSearch("звук"));
      await own.page.waitForTimeout(900);
      const found = await view();
      assertEqual(found.rows.length, 1, "поиск не нашёл задачу закрытой сделки — «ничего не нашлось» было бы неправдой");
    } finally {
      await own.context.close();
    }
  });

  /* «Отметить сделанной» — самое частое действие по задаче, и оно было доступно
     только у ЛИЧНОЙ: у проектной вместо кружка стояла мёртвая точка статуса, а
     единственный путь вёл через openDealTasks() — тот ЗАГРУЖАЕТ сделку как
     активную (меняет активную сделку всего приложения) и показывает канбан, где
     на телефоне нужная карточка лежала на 1325px при экране 844.

     Задача живёт в ДВУХ местах, поэтому проверяем оба: активная сделка (живой
     state.tasks) и любая другая (snapshot.tasks сохранённой) — правка не в то
     место потерялась бы на ближайшем flush. Плюс отмена: строка после отметки
     исчезает (фильтр «Активные»), и промах иначе не исправить. */
  await test("задачи: проектную отмечаем готовой из списка — в активной сделке и в чужой", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      await own.page.evaluate(() => {
        window.app.createTask();
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state"));
        window.app.updateTask(st.tasks[0].id, "title", "Отснять интервью");
      });
      // Ждём автосохранение: снимок сделки достраивается по таймеру (2 с), а копия
      // берётся именно из снимка — без паузы копия уехала бы без задачи.
      await own.page.waitForTimeout(2600);
      // Копия сделки не активна — её задачи лежат в снимке, а не в state.tasks.
      await own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state"));
        window.app.duplicateSavedProject(st.activeProjectId);
      });
      await own.page.waitForTimeout(400);
      await own.page.evaluate(() => window.app.go("global-tasks"));
      await own.page.waitForTimeout(500);

      const read = () => own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        const copy = (st.savedProjects || []).find((p) => /копия/.test(p.name || ""));
        return {
          view: st.view,
          activeId: st.activeProjectId,
          live: (st.tasks || []).map((t) => t.status),
          copySnap: (((copy || {}).snapshot || {}).tasks || []).map((t) => t.status),
          rows: [...document.querySelectorAll(".gtask-row")].map((r) => ({
            project: ((r.querySelector(".gtask-project") || {}).textContent || "").trim(),
            hasCheck: !!r.querySelector(".gtask-check"),
          })),
        };
      });
      const before = await read();
      assertEqual(before.rows.length, 2, "ожидались две проектные задачи (оригинал и копия)");
      assert(before.rows.every((r) => r.hasCheck), "у проектной задачи нет кружка «Готово»");
      assertEqual(before.live[0], "Новая", "задача активной сделки уже готова — тест не о том");

      const tick = (nameFragment) => own.page.evaluate((frag) => {
        const row = [...document.querySelectorAll(".gtask-row")]
          .find((r) => ((r.querySelector(".gtask-project") || {}).textContent || "").includes(frag));
        row.querySelector(".gtask-check").click();
      }, nameFragment);

      // 1) чужая (неактивная) сделка — пишем в снимок
      await tick("копия");
      await own.page.waitForTimeout(500);
      const afterCopy = await read();
      assertEqual(afterCopy.copySnap[0], "Готово", "отметка не дошла до снимка неактивной сделки");
      assertEqual(afterCopy.view, "global-tasks", "отметка увела с «Задач»");
      assertEqual(afterCopy.activeId, before.activeId, "отметка сменила активную сделку");

      // 2) активная сделка — пишем в живой список и в её снимок
      await tick("Демо");
      await own.page.waitForTimeout(500);
      const afterLive = await read();
      assertEqual(afterLive.live[0], "Готово", "отметка не дошла до задачи активной сделки");

      // 3) отмена возвращает задачу в работу (строка уже исчезла из «Активных»)
      await own.page.evaluate(() => document.querySelector("#toast .toast-undo").click());
      await own.page.waitForTimeout(500);
      const afterUndo = await read();
      assertEqual(afterUndo.live[0], "Новая", "«Отменить» не вернуло задачу в работу");
    } finally {
      await own.context.close();
    }
  });

  /* Пустой экран «Задач» обещает словами: «задачи с дедлайном попадут в календарь».
     Для ЛИЧНЫХ задач это не выполнялось ни разу — календарь собирал события только
     из сделок. А личная задача это ровно тот вид, который заводят без открытой
     сделки (и который ставит себе исполнитель на съёмке).

     Здесь же второе: «+ Задача» на дне. Раньше «+» в ячейке звал createTask() —
     задача уходила в ТЕКУЩУЮ сделку (а без открытой — в несохранённую рабочую
     копию), и человека уносило с календаря на «Задачи проекта». */
  await test("календарь: личная задача с дедлайном видна в дне, «+ Задача» не уводит с экрана", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      const day = await own.page.evaluate(() => {
        const d = new Date(); d.setDate(d.getDate() + 2);
        const iso = d.toISOString().slice(0, 10);
        window.app.createGlobalTask();
        window.app.setTaskModalField("title", "Забрать камеру из проката");
        window.app.setTaskModalField("deadline", iso);
        window.app.saveTaskModal();
        return iso;
      });
      await own.page.waitForTimeout(400);
      await own.page.evaluate((d) => { window.app.go("global-calendar"); window.app.calSelectDay(d); }, day);
      await own.page.waitForTimeout(600);

      const shown = await own.page.evaluate(() => ({
        inDayPanel: [...document.querySelectorAll(".cal-day-panel .cal-ev-title")].map((h) => h.textContent.trim()),
        panelSub: [...document.querySelectorAll(".cal-day-panel .cal-ev-sub")].map((p) => p.textContent.trim()),
      }));
      assert(shown.inDayPanel.includes("Забрать камеру из проката"),
        "личной задачи нет в её дне: " + JSON.stringify(shown.inDayPanel));
      assert(shown.panelSub.some((t) => /Личная задача/.test(t)),
        "личная задача не подписана как личная — не отличить от проектной");

      // Клик по ней открывает саму задачу, а не уводит в чужой проект
      await own.page.evaluate(() => {
        const row = [...document.querySelectorAll(".cal-day-panel .cal-ev")]
          .find((r) => /Забрать камеру/.test(r.innerText));
        row.click();
      });
      await own.page.waitForTimeout(500);
      // Название задачи лежит в input, а не в тексте — innerText его не видит.
      const opened = await own.page.evaluate(() => {
        const box = document.querySelector("#modalContainer .modal-overlay");
        const vals = box ? [...box.querySelectorAll("input, textarea")].map((i) => i.value) : [];
        return { open: !!box, vals };
      });
      assert(opened.open && opened.vals.some((v) => /Забрать камеру/.test(v || "")),
        "клик по личной задаче в календаре не открыл её: " + JSON.stringify(opened.vals).slice(0, 120));
      await own.page.evaluate(() => window.app.closeTaskModal());
      await own.page.waitForTimeout(300);

      const before = await own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        return { deal: (st.tasks || []).length, personal: (st.globalTasks || []).length };
      });
      await own.page.evaluate(() => document.querySelector(".cal-day-panel .btn.primary").click());
      await own.page.waitForTimeout(600);
      const after = await own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        return {
          view: st.view,
          deal: (st.tasks || []).length,
          personal: (st.globalTasks || []).length,
          newDeadline: (st.globalTasks || [])[0] ? st.globalTasks[0].deadline : null,
          modalOpen: !!document.querySelector("#modalContainer .modal-overlay"),
        };
      });
      assertEqual(after.deal, before.deal, "«+ Задача» из календаря положила задачу в открытую сделку");
      /* С 29.08.2026 «+ Задача» открывает ЧЕРНОВИК: окно сразу, запись — по
         «Создать». Поэтому сразу после клика в списке ещё пусто, а задача
         появляется после сохранения — и обязана встать на выбранный день. */
      assertEqual(after.personal, before.personal, "черновик записался в список до сохранения");
      assertEqual(after.view, "global-calendar", "«+ Задача» увела с календаря");
      assert(after.modalOpen, "окно новой задачи не открылось — её нечем назвать");

      await own.page.evaluate(() => { window.app.setTaskModalField("title", "Из календаря"); window.app.saveTaskModal(); });
      await own.page.waitForTimeout(500);
      const saved = await own.page.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        return { personal: (st.globalTasks || []).length, deadline: (st.globalTasks || [])[0] ? st.globalTasks[0].deadline : null };
      });
      assertEqual(saved.personal, before.personal + 1, "задача не создалась по «Создать»");
      assertEqual(saved.deadline, day, "новая задача встала не на выбранный день");
    } finally {
      await own.context.close();
    }
  });

  /* Под сеткой месяца счётчик писал «Всего событий: 2», а строкой ниже, над тем
     же списком, — «1 событий»: первый считал все события за всё время, второй —
     месяц, и оба стояли на одном экране. Плюс форма слова не согласовывалась с
     числом. Проверяем оба числа разом на живом DOM. */
  await test("календарь: счётчик над списком совпадает со списком и согласован со словом", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      await own.page.evaluate(() => window.app.go("global-calendar"));
      await own.page.waitForTimeout(600);
      const счётчики = await own.page.evaluate(() => {
        const txt = (document.querySelector("#appContent").textContent || "").replace(/\s+/g, " ");
        return (txt.match(/\d+ событи[йея]/g) || []);
      });
      // С 01.10.2026 счётчик один — над списком (строка легенды с вторым убрана).
      // Он обязан совпадать с числом строк списка — тем, что нарисовано.
      assert(счётчики.length >= 1, "не нашёл счётчик календаря: " + JSON.stringify(счётчики));
      const строк = await own.page.evaluate(() => [...document.querySelectorAll("#appContent .cal-log .cal-ev")].reduce((s, x) => s + Number(x.dataset.n), 0));
      assertEqual(Number(счётчики[0].match(/\d+/)[0]), строк,
        "счётчик над списком не совпадает с числом событий в списке: " + счётчики[0]);
      // Согласование числа со словом: 1 событие, 2 события, 5 событий.
      счётчики.forEach((s) => {
        const n = Number(s.match(/\d+/)[0]);
        const хвост = n % 100 >= 11 && n % 100 <= 14 ? "событий"
          : n % 10 === 1 ? "событие"
          : n % 10 >= 2 && n % 10 <= 4 ? "события" : "событий";
        assert(s.endsWith(хвост), `«${s}» — форма слова не по числу, ожидалось «${n} ${хвост}»`);
      });
    } finally {
      await own.context.close();
    }
  });

  /* Обещание окна настройки словами: «свои пакеты не пропадают — из скрытой
     категории они переезжают в «Мои пакеты»». Это и есть граница между «убрал с
     глаз» и «потерял свою работу», поэтому проверяем обещание, а не состояние.
     Контекст свой: тест заводит пакет, а страница набора одна на все тесты. */
  await test("пакеты: свой пакет из скрытой категории переезжает в «Мои пакеты»", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900 });
    try {
      // Позиция в смете — без неё createPackage отказывается собирать пакет.
      await own.page.evaluate(() => window.app.addItem("camera_basic"));
      await own.page.waitForTimeout(200);
      await own.page.evaluate(() => { window.app.createPackage(); });
      await answerPrompt(own.page, "Свой фото-пакет");
      const id = await own.page.evaluate(() =>
        JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}")
          .packages.find((p) => p.name === "Свой фото-пакет").id);
      assert(id && id.startsWith("package_"), "свой пакет не создался");

      await own.page.evaluate((pid) => {
        window.app.openPackageEditModal(pid);
        window.app.setPackageEditField("cat", "photo");
        window.app.savePackageEdit();
      }, id);
      await own.page.waitForTimeout(400);
      await own.page.evaluate(() => window.app.go("packages"));
      await own.page.waitForTimeout(450);

      // Заголовок группы, под которой лежит карточка: он и есть ответ «где пакет».
      const groupOf = () => own.page.evaluate(() => {
        const card = [...document.querySelectorAll(".package-card")].find((c) => /Свой фото-пакет/.test(c.innerText));
        if (!card) return "(карточки нет)";
        let n = card.closest(".pkg-cards-grid");
        while (n && !(n.classList && n.classList.contains("pkg-group-header"))) n = n.previousElementSibling;
        // Название группы — без числа пакетов, которое стоит в том же заголовке.
        return n ? (n.querySelector(".pkg-group-name") || n).innerText.trim().toUpperCase() : "(без заголовка)";
      });
      assertEqual(await groupOf(), "ФОТО", "свой пакет не встал в свою категорию");

      await own.page.evaluate(() => window.app.togglePkgCatHidden("photo"));
      await own.page.waitForTimeout(450);
      assertEqual(await groupOf(), "МОИ ПАКЕТЫ",
        "свой пакет исчез вместе со скрытой категорией — «скрыл раздел» не должно означать «потерял свою работу»");

      await own.page.evaluate(() => window.app.setPkgCatFilter("own"));
      await own.page.waitForTimeout(350);
      const inOwnTab = await own.page.evaluate(() =>
        [...document.querySelectorAll(".pkg-card-name")].some((x) => x.textContent.trim() === "Свой фото-пакет"));
      assert(inOwnTab, "«Свои» не показывают свой пакет из скрытой категории");
    } finally {
      await own.context.close();
    }
  });

  // Редактировать можно ЛЮБОЙ пакет, не только созданный вручную: готовые — тоже
  // заготовки агентства. Проверяем весь цикл: объём → удаление → сохранение → карточка.
  await test("пакет редактируется целиком: объём, состав, сохранение", async () => {
    await page.evaluate(() => { window.app.go("packages"); window.app.openPackageEditModal("event_report_full"); });
    await page.waitForTimeout(300);

    // Редактор пакета — колонка раздела, а не модалка (SW v435): селектор за ним.
    const state = () => page.$eval(".pkg-editor-inner", (b) => {
      const m = b.textContent.replace(/\s+/g, " ").match(/Состав \((\d+)\)\s*([\d\s]+)\s*₽/);
      return m ? { count: Number(m[1]), price: Number(m[2].replace(/\D/g, "")) } : null;
    });

    const head = await page.$eval(".pkg-editor-inner h2", (h) => h.textContent.trim());
    assert(/Редактировать/.test(head), "готовый пакет открылся в режиме просмотра: " + head);
    assert(await page.$$eval(".pkg-editor-inner button", (bs) => bs.some((b) => /Сохранить/.test(b.textContent))),
      "у готового пакета нет кнопки «Сохранить»");

    const before = await state();
    assert(before && before.price > 0, "не видно состава и цены пакета");

    await page.evaluate(() => { window.app.setPackageItemQty(0, 3); });
    await page.waitForTimeout(200);
    const withQty = await state();
    assert(withQty.price > before.price, `объём не поднял цену: ${before.price} → ${withQty.price}`);

    await page.evaluate(() => { window.app.removePackageItem(1); });
    await page.waitForTimeout(200);
    const afterDel = await state();
    assertEqual(afterDel.count, before.count - 1, "позиция не убралась из состава");
    assert(afterDel.price < withQty.price, "удаление позиции не удешевило пакет");

    await page.evaluate(() => { window.app.savePackageEdit(); });
    await page.waitForTimeout(300);
    const card = await page.evaluate(() => {
      window.app.go("packages");
      const el = document.querySelector("[onclick*='event_report_full']");
      const c = el && el.closest(".package-card");
      const m = c && c.textContent.replace(/\s+/g, " ").match(/([\d\s]+)\s*₽/);
      return m ? Number(m[1].replace(/\D/g, "")) : null;
    });
    assertEqual(card, afterDel.price, "правка пакета не доехала до карточки");
  });

  // Цена пакета считается из каталога, а не вписывается руками: раньше priceLabel жил
  // своей жизнью и у 27 пакетов расходился с составом в обе стороны (замер 28.07).
  // Проверяем три вещи разом: карточка = смета; правка цены услуги двигает пакет;
  // параметры строки в составе («полсмены») реально влияют на цену.
  await test("цена пакета считается по каталогу и следует за ценами услуг", async () => {
    const cardPrice = (pid) =>
      page.evaluate((id) => {
        window.app.go("packages");
        const el = document.querySelector("[onclick*='" + id + "']");
        const card = el && el.closest(".package-card");
        const m = card && card.textContent.replace(/\s+/g, " ").match(/([\d\s]+)\s*₽/);
        return m ? Number(m[1].replace(/\D/g, "")) : null;
      }, pid);
    const appliedPrice = async (pid) => {
      await page.evaluate((id) => { window.app.newProject(); window.app.applyPackage(id); window.app.go("deal"); }, pid);
      await page.waitForTimeout(250);
      return page.evaluate(() => {
        // С 30.09.2026 сумма в полосе над сметой спрятана, когда рядом «Итоги сметы»,
        // а «N позиций» из полосы убрано — читаем само число итога (оно в разметке).
        const m = ((document.querySelector("#appContent .est-head-total") || {}).textContent || "").match(/[\d\s ]+/);
        return m ? Number(m[0].replace(/\D/g, "")) : null;
      });
    };

    const halfCard = await cardPrice("event_report_half");
    const halfReal = await appliedPrice("event_report_half");
    assertEqual(halfCard, halfReal, "цена на карточке пакета разошлась с реальной сметой");

    const fullCard = await cardPrice("event_report_full");
    assert(fullCard > halfCard, `полная смена (${fullCard}) должна стоить дороже полусмены (${halfCard})`);

    // Правим ставку оператора вдвое — обе цены обязаны поехать, и по-разному:
    // полусмена дорожает на половинную ставку, полная — на полную.
    await page.evaluate(() => { window.app.updateCatalogPrice("event_cameraman", 12000); });
    await page.waitForSelector(".confirm-dialog-overlay", { timeout: 5000 });
    await page.click(".confirm-dialog-overlay .confirm-ok");
    await page.waitForTimeout(300);

    const halfAfter = await cardPrice("event_report_half");
    const fullAfter = await cardPrice("event_report_full");
    assert(halfAfter > halfCard, "цена пакета не изменилась после правки цены услуги");
    assert(fullAfter - fullCard > halfAfter - halfCard, "полсмены подорожали не меньше полной смены — параметры строки не учтены");
  });

  // Доска CRM держала в DOM карточки ВСЕХ сделок (замер: 12 745 узлов при 600),
  // «Сохранённые проекты» — тоже (76 285px высоты). Лимит канбана — на колонку:
  // срез поперёк колонок скрывал бы сделки непредсказуемо.
  await test("канбан CRM: колонка режет по 20 карточек + «показать ещё»", async () => {
    // К этому моменту предыдущий тест уже размножил сделки до ~35 штук; все копии
    // получают статус «Лид», то есть падают в одну колонку.
    const col = await page.evaluate(() => {
      window.app.go("crm");
      return null;
    });
    await page.waitForTimeout(250);
    const first = await page.evaluate(() => {
      const cols = [...document.querySelectorAll(".kanban-col")];
      const fullest = cols.map(c => ({
        count: c.querySelectorAll(".crm-card").length,
        pill: Number((c.querySelector(".pill-count") || {}).textContent || 0),
        more: !!c.querySelector("[onclick*='kanbanColShowMore']"),
      })).sort((a, b) => b.pill - a.pill)[0];
      return fullest;
    });
    assert(first && first.pill > 20, `нужна колонка с >20 сделками, максимум ${first && first.pill}`);
    assertEqual(first.count, 20, "в колонке должно быть отрисовано ровно 20 карточек, а не " + first.count);
    assert(first.more, "нет кнопки «Показать ещё» в переполненной колонке");

    // Счётчик в заголовке — про воронку целиком, он не должен схлопнуться до лимита.
    assert(first.pill > first.count, `счётчик колонки (${first.pill}) должен показывать все сделки, а не только отрисованные`);

    const grown = await page.evaluate(() => {
      const btn = document.querySelector("[onclick*='kanbanColShowMore']");
      btn.click();
      return null;
    });
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => {
      const cols = [...document.querySelectorAll(".kanban-col")];
      return Math.max(...cols.map(c => c.querySelectorAll(".crm-card").length));
    });
    assert(after > 20, `после «Показать ещё» карточек в колонке не прибавилось: 20 → ${after}`);
  });

  await test("старый экран «Сохранённые проекты» ведёт к сделкам на главной", async () => {
    /* 511: это был второй список тех же сделок со старым видом. Адрес мог остаться в
       истории и в сохранённом состоянии, поэтому переход обязан работать. */
    const res = await page.evaluate(() => {
      window.app.go("projects");
      return { deals: document.querySelectorAll(".deal-card").length, title: document.title,
        old: /Сохранённые проекты/.test(document.getElementById("appContent").textContent) };
    });
    assert(res.deals > 0, "переход со старого экрана не показал сделки");
    assert(!res.old, "второй список сделок вернулся");
    assert(/^Проекты · ADERVIS CRM$/.test(res.title), "вкладка браузера не названа по разделу: " + res.title);
  });

  await test("настройки: вкладки (Компания/Уведомления/Данные) рендерят свои секции", async () => {
    await page.evaluate(() => window.app.go("settings"));
    await page.waitForTimeout(150);
    const companyTab = await page.evaluate(() => /Компания/.test(document.getElementById("appContent").textContent));
    assert(companyTab, "вкладка «Компания» не активна по умолчанию в настройках");

    await page.evaluate(() => window.app._setSettingsTab("notify"));
    await page.waitForTimeout(150);
    const hasTelegram = await page.evaluate(() => /Уведомления \(Telegram\)/.test(document.getElementById("appContent").textContent));
    assert(hasTelegram, "нет вынесенной секции Telegram (renderSettingsTelegram) на вкладке «Уведомления»");

    await page.evaluate(() => window.app._setSettingsTab("data"));
    await page.waitForTimeout(150);
    const hasDanger = await page.evaluate(() => /Опасная зона/.test(document.getElementById("appContent").textContent));
    assert(hasDanger, "нет секции «Опасная зона» на вкладке «Данные»");
  });

  await test("confirmDialog: диалог с role=dialog; отмена бережёт данные, подтверждение сбрасывает", async () => {
    const before = await homeDealCount(page);
    assert(before > 0, "нет сделок для проверки сброса");
    // Открываем диалог сброса данных (resetAllData использует confirmDialog).
    // ВАЖНО: блочная стрелка без возврата промиса — иначе page.evaluate будет ЖДАТЬ
    // resolve resetAllData (который наступит только после клика ниже) → дедлок.
    await page.evaluate(() => { window.app.resetAllData(); });
    await page.waitForTimeout(70);
    const dlg = await page.evaluate(() => {
      const o = document.querySelector(".confirm-dialog-overlay");
      return {
        shown: !!o,
        role: o && o.getAttribute("role"),
        modal: o && o.getAttribute("aria-modal"),
        hasDanger: !!(o && o.querySelector(".btn.danger.confirm-ok")),
      };
    });
    assert(dlg.shown, "диалог подтверждения не появился");
    assertEqual(dlg.role, "dialog", "у диалога нет role=dialog");
    assertEqual(dlg.modal, "true", "нет aria-modal");
    assert(dlg.hasDanger, "нет опасной кнопки подтверждения");
    // Отмена — данные на месте.
    await page.evaluate(() => document.querySelector(".confirm-dialog-overlay .confirm-cancel").click());
    await page.waitForTimeout(90);
    const afterCancel = await homeDealCount(page);
    assertEqual(afterCancel, before, "после «Отмена» число сделок изменилось");
    // Подтверждение — сброс всех данных (тоже без возврата промиса — см. выше).
    await page.evaluate(() => { window.app.resetAllData(); });
    await page.waitForTimeout(70);
    await page.evaluate(() => document.querySelector(".confirm-dialog-overlay .confirm-ok").click());
    await page.waitForTimeout(140);
    const afterOk = await homeDealCount(page);
    assertEqual(afterOk, 0, "после подтверждения данные не сброшены");
  });


  // Второй уровень каталога. Подкатегории выводятся из item.category, но у трёх
  // групп все позиции лежат в ОДНОЙ категории (equipment / ai / expenses), поэтому
  // подкатегорий не выводилось вовсе и разделы на 9–14 позиций были сплошным
  // списком. Для них второй уровень берётся из тегов позиции.
  await test("каталог: у Оборудования, ИИ и Расходов есть подгруппы, и счётчики сходятся", async () => {
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(300);
    for (const g of ["gear", "ai", "money"]) {
      await page.evaluate((gid) => window.app.toggleCatalogGroup(gid), g);
      await page.waitForTimeout(200);
    }
    const data = await page.evaluate(() => {
      const out = {};
      document.querySelectorAll(".catalog-cat-item[data-group]").forEach((b) => {
        const gid = b.dataset.group;
        const size = +b.dataset.groupSize;
        const subs = [];
        // По признаку, а не соседством: рядом с кнопкой раздела теперь плюс.
        const box = document.querySelector(`[data-subs-of="${gid}"]`);
        if (box) {
          box.querySelectorAll(".catalog-subgroup").forEach((sb) => {
            const oc = sb.getAttribute("onclick") || "";
            const m = oc.match(/setTab\('([^']+)'\)/);
            const n = +(sb.querySelector(".catalog-cat-count")?.textContent || 0);
            subs.push({ tab: m ? m[1] : "", n });
          });
        }
        out[gid] = { size, subs };
      });
      return out;
    });
    for (const g of ["gear", "ai", "money"]) {
      const d = data[g];
      assert(d, `группа ${g} не отрисована`);
      assert(d.subs.length > 1, `у группы ${g} нет подгрупп (${d.subs.length})`);
      assert(d.subs.every((s) => s.tab.startsWith("sub:" + g + ":")), `подгруппы ${g} используют не sub:-вкладки`);
      const sum = d.subs.reduce((a, s) => a + s.n, 0);
      assertEqual(sum, d.size, `сумма подгрупп ${g} (${sum}) не равна размеру группы (${d.size}) — позиция потерялась`);
    }
  });

  await test("каталог: выбор подгруппы реально фильтрует список", async () => {
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(250);
    await page.evaluate(() => window.app.setTab("sub:gear:light"));
    await page.waitForTimeout(350);
    const names = await page.evaluate(() =>
      [...document.querySelectorAll(".catalog-grid .item")].map((c) => (c.textContent || "").trim())
    );
    assert(names.length > 0, "подгруппа «Свет» показала пустой список");
    assert(names.every((n) => /свет/i.test(n)), "в подгруппе «Свет» оказались посторонние позиции: " + names.map(n => n.slice(0, 24)).join(" | "));
  });

  // Свой раздел меню = внешняя ссылка. Протоколы кроме http(s) должны отсекаться:
  // иначе в меню можно вписать javascript:… и получить исполнение кода по клику.
  await test("меню: свой раздел принимает https и отвергает javascript:", async () => {
    await page.evaluate(() => {
      localStorage.removeItem("sidebar_nav_config");
      window.app.addCustomNavItem();
    });
    await answerPrompt(page, "Наш Drive");
    await answerPrompt(page, "drive.google.com/x");
    const before = await page.evaluate(() => JSON.parse(localStorage.getItem("sidebar_nav_config") || "[]")
      .filter((x) => String(x.id).startsWith("custom:")));
    assertEqual(before.length, 1, "свой раздел не сохранился");
    assertEqual(before[0].url, "https://drive.google.com/x", "ссылка без схемы не нормализовалась в https");

    await page.evaluate(() => { window.app.addCustomNavItem(); }); // без return: иначе evaluate ждёт ответа в диалоге
    await answerPrompt(page, "Злой");
    await answerPrompt(page, "javascript:alert(1)");
    const after = await page.evaluate(() => JSON.parse(localStorage.getItem("sidebar_nav_config") || "[]")
      .filter((x) => String(x.id).startsWith("custom:")));
    assertEqual(after.length, 1, "javascript:-ссылка попала в меню");
  });


  // «Настроить разделы» у каталога — тот же смысл, что «Настроить меню» у сайдбара.
  // Ключевой инвариант: скрытие убирает ПУНКТ НАВИГАЦИИ, но не сами услуги. Иначе
  // «скрыл раздел» молча означало бы «выкинул из сметы половину каталога».
  await test("каталог: скрытый раздел уходит из списка, но услуги остаются", async () => {
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(300);
    const readGroups = () =>
      page.evaluate(() => [...document.querySelectorAll(".catalog-cat-item[data-group]")].map((b) => b.dataset.group));

    const before = await readGroups();
    assert(before.includes("ai"), "группы ИИ нет в исходном списке");

    const totalBefore = await page.evaluate(() => {
      window.app.setTab("all");
      return null;
    });
    await page.waitForTimeout(250);
    const countBefore = await page.evaluate(() => document.querySelectorAll(".catalog-grid .item").length);

    await page.evaluate(() => window.app.toggleCatalogGroupHidden("ai"));
    await page.waitForTimeout(350);

    const after = await readGroups();
    assert(!after.includes("ai"), "скрытая группа осталась в списке слева");

    await page.evaluate(() => window.app.setTab("all"));
    await page.waitForTimeout(300);
    const countAfter = await page.evaluate(() => document.querySelectorAll(".catalog-grid .item").length);
    assertEqual(countAfter, countBefore, "скрытие раздела убрало услуги из «Все» — должно убирать только пункт слева");

    await page.evaluate(() => window.app.toggleCatalogGroupHidden("ai"));
    await page.waitForTimeout(250);
    void totalBefore;
  });

  await test("каталог: свой раздел создаётся, наполняется и фильтрует", async () => {
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(250);

    await page.evaluate(() => { window.app.addCustomCatalogGroup(); });
    await answerPrompt(page, "Мои хиты");
    const cg = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.customCatalogGroups || [])[0];
    });
    assert(cg && cg.id.startsWith("cg:"), "свой раздел не создался");
    assertEqual(cg.label, "Мои хиты", "название своего раздела не сохранилось");

    await page.evaluate((id) => window.app.setItemCustomGroup("camera_basic", id), cg.id);
    await page.waitForTimeout(250);
    await page.evaluate((id) => window.app.setTab(id), cg.id);
    await page.waitForTimeout(350);

    const names = await page.evaluate(() =>
      [...document.querySelectorAll(".catalog-grid .item")].map((x) => (x.textContent || "").trim())
    );
    assertEqual(names.length, 1, "в своём разделе должна быть ровно одна назначенная услуга");
    assert(/Камера базовая/.test(names[0]), "в своём разделе не та услуга: " + names[0].slice(0, 40));

    // Удаление раздела не должно уносить услуги из каталога
    await page.evaluate((id) => {
      window.confirm = () => true;
      window.app.removeCustomCatalogGroup(id);
    }, cg.id);
    await page.waitForTimeout(350);
    const stillThere = await page.evaluate(() => {
      window.app.setTab("all");
      return null;
    });
    await page.waitForTimeout(300);
    const total = await page.evaluate(() => document.querySelectorAll(".catalog-grid .item").length);
    assert(total > 0, "после удаления своего раздела каталог опустел");
    void stillThere;
  });


  // ── Договоры ────────────────────────────────────────────────────────────────
  // Договор — это на 90% заполнение пропусков, поэтому редактор построен вокруг
  // них. Именованные {{поля}} заполняются формой и подстановкой из сделки,
  // свободные ___ — навигацией. Здесь проверяется, что подстановка реально
  // меняет текст, а не только рисует форму.
  await test("договоры: восемь шаблонов, включая акт, подряд и согласие на съёмку", async () => {
    await page.evaluate(() => window.app.go("contracts"));
    await page.waitForTimeout(300);
    const ids = await page.evaluate(() =>
      [...document.querySelectorAll('[onclick*="createContractFromTemplate"]')]
        .map((el) => (el.getAttribute("onclick") || "").match(/createContractFromTemplate\('([^']+)'\)/))
        .filter(Boolean)
        .map((m) => m[1])
    );
    assert(ids.length >= 8, "шаблонов меньше восьми: " + ids.length);
    for (const need of ["tpl_act", "tpl_contractor", "tpl_release"]) {
      assert(ids.includes(need), "нет шаблона " + need);
    }
  });

  /* Автоподстановка в договор закрывала не всё, что уже известно приложению.
     Замер по восьми шаблонам: {{город}} не подставлялся НИ РАЗУ — карта брала его
     из company.city, а такого поля нет вовсе (в настройках компании есть адрес),
     при этом город лежит в самой сделке. Подсказка рядом honest-ли отправляла
     заполнять его в «Настройки → Компания», где искать нечего.
     {{срок оплаты}} спрашивали три шаблона из восьми, хотя условия оплаты человек
     уже написал в смете. Итог замера: ручных вопросов было 15, стало 8. */
  await test("договор: город и условия оплаты подставляются из сделки", async () => {
    await dismissStaleDialog(page);
    const left = await page.evaluate(() => {
      const st = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.startWizard();
      window.app.wizardSetField("projectName", "Договор с городом");
      window.app.wizardSetField("budget", "150 000");
      window.app.finishWizard("estimate");
      window.app.updateProject("city", "Пермь");
      window.app.updateProject("paymentTerms", "100% предоплата");

      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_act");
      const c0 = (st().contracts || [])[0];
      window.app.autofillContract(c0.id);
      const c1 = (st().contracts || []).find((x) => x.id === c0.id);
      return { vars: window.app.contractVars(c1.body), body: c1.body };
    });

    assert(!left.vars.includes("город"), "город не подставился, хотя он есть в сделке: " + left.vars.join(", "));
    assert(!left.vars.includes("срок оплаты"), "условия оплаты из сметы не подставились: " + left.vars.join(", "));
    assert(/Пермь/.test(left.body), "города нет в тексте договора");
    assert(/100% предоплата/.test(left.body), "условий оплаты нет в тексте договора");
  });

  /* Договор «из сделки» — тот, который студия отправляет заказчику и подписывает.
     Осмотр глазами 23.08.2026 показал прочерки на месте ОБЕИХ сторон, пустой
     номер и странное «г. ______, до 2026-09-10» вместо даты.

     Корень: кнопка «Договор из сделки» подставляла данные ВТОРЫМ механизмом —
     заменами регулярками по тексту шаблона, мимо готового `{{…}}`. Замер по
     восьми шаблонам: маркеров `[ИСПОЛНИТЕЛЬ]` и `[ЗАКАЗЧИК]` нет НИ В ОДНОМ,
     то есть имена сторон не подставлялись никогда, а замена даты вписывала в
     место даты договора ДЕДЛАЙН проекта в машинном виде.

     Проверяем по СОДЕРЖИМОМУ документа, а не по механизму: как бы подстановка ни
     была устроена завтра, в договоре обязаны стоять обе стороны, номер и дата. */
  await test("договор из сделки: обе стороны, номер и дата — на месте", async () => {
    await dismissStaleDialog(page);
    const res = await page.evaluate(() => {
      const st = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.updateCompany("name", "ООО «Полёт»");
      window.app.updateCompany("inn", "590000000000");
      window.app.updateCompany("phone", "+7 999 123-45-67");
      window.app.updateCompany("email", "hello@polet.ru");
      /* Идём шагами, как человек: клиента заводит переход с ПЕРВОГО шага
         (finishWizard берёт его только по готовому clientId), и без wizardNext
         сделка осталась бы вовсе без заказчика. */
      window.app.startWizard();
      window.app.wizardSetField("name", "Бренд «Вкус»");
      window.app.wizardNext();
      window.app.wizardSetField("projectName", "Ролик для бренда");
      window.app.wizardSetField("budget", "300 000");
      window.app.wizardNext();
      window.app.finishWizard("estimate");
      const projectId = st().activeProjectId;
      window.app.quickContractFromDeal(projectId);
      const c = (st().contracts || [])[0];
      return { body: c ? c.body : "", number: c ? c.number : "" };
    });
    await page.waitForTimeout(250);

    assert(res.body, "договор из сделки не создался");
    assert(
      res.body.includes("ООО «Полёт»"),
      "исполнителя нет в договоре — стороны снова не подставляются"
    );
    assert(
      res.body.includes("Бренд «Вкус»"),
      "заказчика нет в договоре — стороны снова не подставляются: " + (res.body.match(/и .{0,50}именуемый/) || ["—"])[0]
    );
    assert(
      res.number && res.body.includes(res.number),
      `номер договора (${res.number}) не попал в текст — в шапке он есть, а в самом договоре прочерк`
    );
    // Дата договора — сегодняшняя и человеческая. Дедлайн проекта тут не при чём.
    assert(
      /«\d{2}\.\d{2}\.\d{4}»/.test(res.body),
      "в месте даты договора нет обычной даты: " + (res.body.match(/г\. .{0,40}/) || ["—"])[0]
    );
    assert(
      !/до \d{4}-\d{2}-\d{2}/.test(res.body),
      "в дату договора снова вписан дедлайн проекта в машинном виде"
    );
    // Реквизиты сторон: то, что продукт знает, печатается, а не спрашивается ручкой.
    assert(res.body.includes("590000000000"), "ИНН студии не попал в реквизиты договора");
    assert(res.body.includes("hello@polet.ru"), "почта студии не попала в реквизиты договора");
  });

  /* «+ Задача» открывает окно, а задача появляется только по «Создать». Раньше
     болванка «Новая задача» падала в список ДО открытия модалки: закрыл окно —
     убирай за собой. Просьба владельца 29.08.2026 — «задача должна открываться
     окном сразу, чтобы быстро создавать».

     Проверяем оба конца: отмена не оставляет следа, сохранение создаёт задачу с
     введённым названием. */
  await test("новая задача: окно сразу, запись — только по «Создать»", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`st.globalTasks = [];`);
    await p.evaluate(() => window.app.go("global-tasks"));
    await p.waitForTimeout(300);

    const KEY = "adervis_pro_381_state";
    const count = () => p.evaluate((k) => (JSON.parse(localStorage.getItem(k) || "{}").globalTasks || []).length, KEY);

    await p.evaluate(() => window.app.createGlobalTask());
    await p.waitForTimeout(350);
    const opened = await p.evaluate(() => !!document.querySelector(".task-modal-box"));
    assert(opened, "окно новой задачи не открылось");
    assertEqual(await count(), 0, "задача записалась в список ещё до сохранения");

    // Отмена — следа не остаётся.
    await p.evaluate(() => window.app.closeTaskModal());
    await p.waitForTimeout(300);
    await dismissStaleDialog(p);
    assertEqual(await count(), 0, "после отмены в списке осталась болванка «Новая задача»");

    /* Создание — задача появляется с тем именем, что ввели. Название набираем
       КЛАВИАТУРОЙ: раньше тест звал setTaskModalField напрямую и не видел, что
       каждое нажатие пересобирало окно — в поле оставалась одна буква, фокус
       улетал (скриншот владельца 15.09.2026). */
    await p.evaluate(() => window.app.createGlobalTask());
    await p.waitForTimeout(300);
    const titleInput = p.locator('.task-modal-box input[placeholder="Что нужно сделать?"]');
    await titleInput.click();
    await p.keyboard.type("Позвонить оператору", { delay: 15 });
    const typed = await p.evaluate(() => {
      const el = document.querySelector('.task-modal-box input[placeholder="Что нужно сделать?"]');
      return { value: el && el.value, focused: document.activeElement === el };
    });
    assertEqual(typed.value, "Позвонить оператору", "набранное название обрезалось");
    assert(typed.focused, "поле названия потеряло фокус во время ввода");
    await p.evaluate(() => window.app.saveTaskModal());
    await p.waitForTimeout(400);
    assertEqual(await count(), 1, "задача не создалась по «Создать»");
    const title = await p.evaluate((k) => (JSON.parse(localStorage.getItem(k) || "{}").globalTasks || [])[0].title, KEY);
    assertEqual(title, "Позвонить оператору", "у созданной задачи не то название");
    await ctx.close();
  });

  /* Удалить задачу из её окна. Раньше «Удалить» была только корзинкой в строке
     списка: на доске и в самом окне задачу было не убрать (владелец 15.09.2026). */
  await test("задача: «Удалить» в окне убирает её, отмена из тоста возвращает", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.globalTasks = [{ id: "gdel1", title: "Лишняя задача", status: "Новая", priority: "Средний", comments: [] }];
    `);
    // Смотрим на экран: запись в localStorage идёт не сразу, и чтение оттуда
    // сразу после отмены показывало пустой список при живой задаче.
    const shown = () => p.evaluate(() => [...document.querySelectorAll("#appContent .gtask-title")].map(t => t.textContent.trim()));
    await p.evaluate(() => { window.app.go("global-tasks"); window.app.setGlobalTaskView("list"); });
    await p.waitForTimeout(300);
    assertEqual((await shown()).join("|"), "Лишняя задача", "задачи нет в списке до удаления");
    await p.evaluate(() => window.app.openGlobalTaskModal("gdel1"));
    await p.waitForTimeout(300);
    await p.locator(".task-modal-box button", { hasText: "Удалить" }).click();
    await p.waitForTimeout(300);
    assert(!(await p.evaluate(() => !!document.querySelector(".task-modal-box"))), "окно не закрылось после удаления");
    assertEqual((await shown()).length, 0, "задача не удалилась");
    await p.locator("#toast .toast-undo").click();
    await p.waitForTimeout(300);
    assertEqual((await shown()).join("|"), "Лишняя задача", "отмена не вернула задачу");

    // У черновика новой задачи удалять нечего — кнопки нет.
    await p.evaluate(() => window.app.createGlobalTask());
    await p.waitForTimeout(250);
    const draftHasDelete = await p.evaluate(() => [...document.querySelectorAll(".task-modal-box button")].some(b => /Удалить/.test(b.textContent)));
    assert(!draftHasDelete, "у черновика новой задачи есть «Удалить»");
    await ctx.close();
  });

  /* Перетаскивание карточек по доске «Задачи» (владелец 15.09.2026 — «хочу
     возможность перетаскивать задачи»). Мышь тянет сразу, палец — после долгого
     нажатия; быстрый свайп пальцем — прокрутка доски, а не перенос. Проектная
     задача пишется в снимок своей сделки. После переноса click не должен открыть
     окно, а следующий обычный клик — должен. */
  await test("доска задач: карточку можно перетащить мышью и пальцем", async () => {
    await dismissStaleDialog(page);
    const SEED = `
      st.globalTasks = [
        { id: "gd1", title: "Первая", status: "Новая", priority: "Средний", comments: [] },
        { id: "gd2", title: "Вторая", status: "Новая", priority: "Средний", comments: [] },
      ];
      st.globalTaskView = "board";
      st.savedProjects = [{ id: "gdp", name: "Сделка с задачей", client: "К", total: 1000, paid: 0, crmStatus: "В работе",
        createdAt: "2026-09-01", updatedAt: "2026-09-01",
        snapshot: { payments: [], expenses: [], tasks: [{ id: "gpt", title: "Проектная", status: "Новая", priority: "Средний", comments: [] }] } }];
      st.activeProjectId = null; st.tasks = [];
    `;
    // Статус — по колонке, в которой карточка стоит на экране (см. тест выше:
    // localStorage пишется с задержкой).
    const statusOf = (p, id) => p.evaluate((id) => {
      const card = document.querySelector(`.gtask-card[data-drag-id="${id}"]`);
      const col = card && card.closest("[data-drop-status]");
      return col ? col.dataset.dropStatus : null;
    }, id);
    const modalOpen = (p) => p.evaluate(() => !!document.querySelector(".task-modal-box"));
    const drag = async (p, id, status) => {
      const c = await p.locator(`.gtask-card[data-drag-id="${id}"]`).boundingBox();
      const col = await p.locator(`[data-drop-status="${status}"]`).boundingBox();
      await p.mouse.move(c.x + 40, c.y + 12);
      await p.mouse.down();
      await p.mouse.move(col.x + col.width / 2, col.y + 70, { steps: 12 });
      await p.mouse.up();
      await p.waitForTimeout(300);
    };

    {
      const { ctx, p } = await bootWithState(SEED, { width: 1440, height: 900 });
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      await drag(p, "gd1", "В работе");
      assertEqual(await statusOf(p, "gd1"), "В работе", "мышь: личная задача не сменила статус");
      assert(!(await modalOpen(p)), "мышь: отпускание карточки открыло окно задачи");
      await drag(p, "gpt", "Готово");
      assertEqual(await statusOf(p, "gpt"), "Готово", "мышь: проектная задача не сменила статус в снимке сделки");
      await p.locator('.gtask-card[data-drag-id="gd2"]').click();
      await p.waitForTimeout(300);
      assert(await modalOpen(p), "после переноса обычный клик по карточке перестал открывать задачу");
      await ctx.close();
    }

    {
      const { ctx, p } = await bootWithState(SEED, { width: 390, height: 850, touch: true });
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      const cdp = await ctx.newCDPSession(p);
      /* Замедление процессора (было 6×) убрано 29.09.2026: проверено руками —
         дефект «скорость за кадр» (f8031f9) тест не ловил и с ним, а на
         медленной машине CI замедление само роняло тест: долгое нажатие не
         успевало включиться. Тест проверяет перенос пальцем, не скорость. */
      const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      await p.locator('.gtask-card[data-drag-id="gd2"]').scrollIntoViewIfNeeded();

      // Быстрый свайп — прокрутка, статус не трогаем.
      const c = await p.locator('.gtask-card[data-drag-id="gd2"]').boundingBox();
      await touch("touchStart", c.x + 150, c.y + 12);
      for (let i = 1; i <= 8; i++) { await touch("touchMove", c.x + 150 - i * 15, c.y + 12); await p.waitForTimeout(16); }
      await touch("touchEnd");
      await p.waitForTimeout(400);
      assertEqual(await statusOf(p, "gd2"), "Новая", "палец: быстрый свайп перенёс карточку вместо прокрутки");
      /* Ждём, пока доска остановится после свайпа: на медленной машине CI она
         ещё докручивалась по инерции, и касание, которое тормозит инерцию,
         долгим нажатием не становилось (CI 29.09.2026, локально не падало). */
      await p.waitForFunction(() => new Promise((res) => {
        const b = document.querySelector(".gtask-board"); const x = b.scrollLeft;
        setTimeout(() => res(b.scrollLeft === x), 150);
      }), null, { timeout: 5000 });
      await p.evaluate(() => { document.querySelector(".gtask-board").scrollLeft = 0; });
      await p.waitForTimeout(150);

      // Долгое нажатие, тянем к правому краю — доска доезжает до «Готово».
      let sx = 0, sy = 0, started = false;
      /* Ждём, пока долгое нажатие действительно включило перенос, а не 500 мс
         вслепую: под нагрузкой (параллельные браузеры, CI) таймер приложения
         опаздывал, первый сдвиг пальца приходил раньше — и засчитывался как
         прокрутка. До трёх попыток: одно сорванное касание на загруженной
         машине — не дефект переноса. */
      for (let attempt = 0; attempt < 3 && !started; attempt++) {
        const c2 = await p.locator('.gtask-card[data-drag-id="gd2"]').boundingBox();
        sx = c2.x + 60; sy = c2.y + 12;
        await touch("touchStart", sx, sy);
        started = await p.waitForFunction(() => document.body.classList.contains("gtask-dragging"), null, { timeout: 2500 })
          .then(() => true, () => false);
        if (!started) { await touch("touchEnd"); await p.waitForTimeout(400); }
      }
      assert(started, "палец: долгое нажатие на карточку не включило перенос (три попытки)");
      for (let i = 1; i <= 10; i++) { await touch("touchMove", sx + (370 - sx) * i / 10, sy); await p.waitForTimeout(20); }
      /* У края — ровно 1,2 с, не «пока не доедет»: с ожиданием по результату
         (проверено, 2 с) доска доезжала и при скорости «за кадр», и тест
         переставал ловить дефект f8031f9. */
      await p.waitForTimeout(1200);
      await touch("touchMove", 200, sy);
      await p.waitForTimeout(150);
      await touch("touchEnd");
      await p.waitForTimeout(400);
      assertEqual(await statusOf(p, "gd2"), "Готово", "палец: долгое нажатие и перенос к краю не довели задачу до «Готово»");
      assert(!(await modalOpen(p)), "палец: отпускание карточки открыло окно задачи");
      await ctx.close();
    }
  });

  /* Раздел «Задачи» умеет два вида: список (что горит) и доска по статусам (где
     стоит работа). Просьба владельца 29.08.2026 — «удобный задачник с
     переключением вида», как мини-канбан внутри сделки.

     Проверяем то, что легко сломать: доска показывает ТЕ ЖЕ задачи, что список,
     и раскладывает их по своим колонкам. Пустая доска или задача не в той
     колонке — обе ошибки молчаливые. */
  await test("«Задачи»: доска показывает те же задачи, что список, по своим статусам", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.globalTasks = [
        { id: "gt1", title: "Личная — новая", status: "Новая", priority: "Средний", comments: [] },
        { id: "gt2", title: "Личная — в работе", status: "В работе", priority: "Средний", comments: [] },
        { id: "gt3", title: "Личная — готова", status: "Готово", priority: "Средний", comments: [] },
      ];
    `);

    await p.evaluate(() => { window.app.go("global-tasks"); window.app.setGlobalTaskFilter("status", "all"); });
    await p.waitForTimeout(400);
    const list = await p.evaluate(() => document.querySelectorAll(".gtask-row").length);
    assert(list >= 3, "в списке нет подсунутых задач: " + list);

    await p.evaluate(() => window.app.setGlobalTaskView("board"));
    await p.waitForTimeout(400);
    const board = await p.evaluate(() => {
      const cols = [...document.querySelectorAll(".gtask-board-col")].map((c) => ({
        name: (c.querySelector(".kanban-col-name")?.textContent || "").trim(),
        cards: [...c.querySelectorAll(".gtask-card")].map((x) => (x.querySelector(".gtask-card-title")?.textContent || "").trim()),
      }));
      return { cols, rows: document.querySelectorAll(".gtask-row").length };
    });
    assertEqual(board.rows, 0, "список остался на экране вместе с доской");
    assertEqual(board.cols.length, 4, "на доске не четыре колонки статусов: " + board.cols.length);
    const total = board.cols.reduce((s, c) => s + c.cards.length, 0);
    assert(total >= 3, "доска потеряла задачи: на ней " + total + ", в списке было " + list);
    const inWork = board.cols.find((c) => c.name === "В работе");
    assert(
      inWork && inWork.cards.some((t) => /в работе/i.test(t)),
      "задача со статусом «В работе» не попала в свою колонку"
    );

    // Возврат к списку — вид переключается в обе стороны.
    await p.evaluate(() => window.app.setGlobalTaskView("list"));
    await p.waitForTimeout(350);
    const back = await p.evaluate(() => ({
      rows: document.querySelectorAll(".gtask-row").length,
      board: document.querySelectorAll(".gtask-board-col").length,
    }));
    assert(back.rows >= 3 && back.board === 0, "не вернулись к списку: " + JSON.stringify(back));
    await ctx.close();
  });

  /* Акт — закрывающий документ: по нему подписывают окончательный расчёт, и он
     ССЫЛАЕТСЯ на договор. Токены «номер» и «номер договора» брались из одного
     поля — номера самого акта, — и печаталось «АКТ № 2026-002 к Договору
     № 2026-002», хотя договор был 2026-001. Договора с таким номером не
     существует: бухгалтерия заказчика такой документ вернёт. */
  await test("акт ссылается на номер ДОГОВОРА, а не на собственный", async () => {
    await dismissStaleDialog(page);
    const res = await page.evaluate(() => {
      const st = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.startWizard();
      window.app.wizardSetField("name", "Клиент Актов");
      window.app.wizardNext();
      window.app.wizardSetField("projectName", "Проект с актом");
      window.app.wizardNext();
      window.app.finishWizard("estimate");

      // Сначала договор по сделке, потом акт к нему — как в жизни.
      window.app.quickContractFromDeal(st().activeProjectId);
      const contract = (st().contracts || [])[0];
      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_act");
      const act0 = (st().contracts || [])[0];
      window.app.autofillContract(act0.id);
      const act = (st().contracts || []).find((x) => x.id === act0.id);
      return { contractNumber: contract.number, actNumber: act.number, actBody: act.body };
    });
    await page.waitForTimeout(250);

    assert(res.contractNumber && res.actNumber, "не создались договор и акт");
    assert(
      res.contractNumber !== res.actNumber,
      "акт получил тот же номер, что и договор: " + res.actNumber
    );
    const ref = (res.actBody.match(/к Договору № ([^\s]+)/) || [])[1];
    assertEqual(
      ref, res.contractNumber,
      `акт ссылается на «${ref}» вместо номера договора ${res.contractNumber}`
    );
    assert(
      res.actBody.includes("АКТ № " + res.actNumber),
      "у акта пропал собственный номер"
    );
  });

  /* Тот же класс во ВСЕХ местах, а не в одном. Кнопка «Договор из сделки» всегда
     берёт шаблон видеопроизводства, но остальные четыре клиентских договора
     (фото, мероприятие, абонентский, свадебный) человек создаёт из списка
     шаблонов — и там подстановке было НЕ ЗА ЧТО зацепиться: замер 23.08.2026
     дал 0 токенов и 22–39 прочерков на шаблон, тогда как служебные (акт,
     подрядчик, релиз) имели по 11–16 токенов.

     Проверяем циклом: любой клиентский договор после «Подставить из сделки»
     обязан знать обе стороны и свой номер. Список — источник правды: появится
     шестой шаблон, он сюда впишется. */
  await test("договоры: подстановка работает во ВСЕХ клиентских шаблонах, а не только в видео", async () => {
    await dismissStaleDialog(page);
    const res = await page.evaluate(() => {
      const st = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.updateCompany("name", "ООО «Полёт»");
      window.app.startWizard();
      window.app.wizardSetField("name", "Пётр Заказчиков");
      window.app.wizardNext();
      window.app.wizardSetField("projectName", "Съёмка по шаблонам");
      window.app.wizardNext();
      window.app.finishWizard("estimate");

      const out = [];
      for (const tpl of ["tpl_video", "tpl_photo", "tpl_event", "tpl_retainer", "tpl_wedding"]) {
        window.app.go("contracts");
        window.app.createContractFromTemplate(tpl);
        const c0 = (st().contracts || [])[0];
        window.app.autofillContract(c0.id);
        const c1 = (st().contracts || []).find((x) => x.id === c0.id);
        out.push({
          tpl,
          hasExec: (c1.body || "").includes("ООО «Полёт»"),
          hasClient: (c1.body || "").includes("Пётр Заказчиков"),
          hasNumber: !!c1.number && (c1.body || "").includes(c1.number),
        });
      }
      return out;
    });
    await page.waitForTimeout(250);

    const badExec = res.filter((r) => !r.hasExec).map((r) => r.tpl);
    const badClient = res.filter((r) => !r.hasClient).map((r) => r.tpl);
    const badNumber = res.filter((r) => !r.hasNumber).map((r) => r.tpl);
    assertEqual(badExec.length, 0, "исполнитель не подставился в шаблоны: " + badExec.join(", "));
    assertEqual(badClient.length, 0, "заказчик не подставился в шаблоны: " + badClient.join(", "));
    assertEqual(badNumber.length, 0, "номер договора не попал в текст шаблонов: " + badNumber.join(", "));
  });

  /* Последняя непроверенная пара «свой экран ↔ экран заказчика»: договор в
     редакторе против того, что уходит на печать и на подпись. В коде это заявлено
     принципом — подстановка идёт НЕОБРАТИМО в текст именно затем, чтобы правишь и
     подписываешь одно и то же, — но проверено до сих пор не было.

     Сверяем тело символ в символ, включая переносы строк (в печати они значимы:
     .doc-body держит white-space: pre-wrap), и заодно ловим самое обидное — уход
     клиенту незаполненного {{поля}}. */
  await test("договор: на печать уходит ровно то, что в редакторе", async () => {
    await dismissStaleDialog(page);
    const made = await page.evaluate(() => {
      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_act");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || [])[0];
      return { id: c.id };
    });
    await page.waitForTimeout(250);

    // Заполняем ВСЕ именованные поля: незаполненные вызывают вопрос перед печатью,
    // а нам нужен обычный путь — «всё готово, печатаем».
    const body = await page.evaluate((id) => {
      const st = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      let guard = 0;
      while (guard++ < 40) {
        const c = (st().contracts || []).find((x) => x.id === id);
        const vars = window.app.contractVars(c.body);
        if (!vars.length) break;
        window.app.fillContractVar(id, vars[0], "ЗНАЧЕНИЕ-" + guard);
      }
      const c = (st().contracts || []).find((x) => x.id === id);
      return c.body;
    }, made.id);
    assert(body && !/\{\{/.test(body), "не удалось заполнить поля договора: " + String(body).slice(0, 120));

    const printed = await page.evaluate((id) => {
      let html = "";
      const realOpen = window.open;
      window.open = () => ({
        document: { write: (s) => { html += s; }, close: () => {}, readyState: "complete" },
        addEventListener: () => {}, focus: () => {}, print: () => {}, close: () => {},
      });
      try { window.app.printContract(id); } catch (e) { html = "ОШИБКА: " + e.message; }
      window.open = realOpen;
      return html;
    }, made.id);
    assert(printed && !/^ОШИБКА/.test(printed), "печать договора не сформировалась: " + printed);

    // Достаём тело из печатной версии и снимаем экранирование — сравнивать нужно
    // текст, а не разметку.
    const printedBody = await page.evaluate((html) => {
      const m = html.match(/<div class="doc-body">([\s\S]*?)<\/div>/);
      if (!m) return null;
      const d = document.createElement("div");
      d.innerHTML = m[1];
      return d.textContent;
    }, printed);

    assert(printedBody !== null, "в печатной версии нет тела договора");
    assertEqual(printedBody, body, "текст договора на печати отличается от редактора");
    assert(!/\{\{[^}]+\}\}/.test(printedBody), "в печать ушло незаполненное поле {{…}}");
    assert(/ЗНАЧЕНИЕ-1/.test(printedBody), "подставленные значения не доехали до печати");
  });

  /* Восстановление из файла (Настройки → Данные → «Импорт JSON») заменяло состояние
     ЦЕЛИКОМ и без единого вопроса. Два следствия:

       • настройка, которой в файле нет, молча возвращалась к дефолту. Файл, снятый
         до появления настройки, гасил её: publicCalcEnabled по умолчанию false —
         скорее всего, так и погас публичный калькулятор на проде (проверено SQL
         19.08: флаг false, хотя владелец его включал);
       • перепутать бэкап с экспортом каталога легко (кнопки стоят рядом), а такой
         файл не содержит savedProjects — то есть один клик стирал все сделки.

     Проверяем шов: слияние делает _importKeepKeys + сам путь importDataFromFile. */
  await test("импорт: настройки, которых нет в файле, не сбрасываются", async () => {
    const res = await page.evaluate(async () => {
      // Готовим аккаунт: включённая витрина расчёта и заполненный профиль.
      window.app.updateCompany("name", "Студия Пример");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      // Шов может отсутствовать (старый код) — тест обязан дойти до проверок поведения
      // и упасть на них, а не на отсутствии функции: иначе он охраняет наличие шва.
      const keep = window.app._importKeepKeys ? window.app._importKeepKeys() : [];

      // Файл-бэкап СТАРОГО образца: сделки есть, настроек нет вовсе.
      const backup = { savedProjects: [], clients: [{ id: "c1", name: "Из файла" }] };
      const file = new File([JSON.stringify(backup)], "backup.json", { type: "application/json" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById("importJsonInput");
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      // Диалог подтверждения обязателен — иначе замена уже произошла бы.
      await new Promise((r) => setTimeout(r, 300));
      const dialog = document.querySelector(".confirm-dialog-overlay");
      const asked = !!dialog;
      const msg = dialog ? (dialog.textContent || "") : "";
      if (dialog) dialog.querySelector(".confirm-ok").click();
      await new Promise((r) => setTimeout(r, 400));

      const after = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return {
        asked,
        msg,
        keep,
        hadName: (st.company || {}).name,
        nameAfter: (after.company || {}).name,
        clientsAfter: (after.clients || []).map((c) => c.name),
      };
    });

    assert(res.asked, "импорт заменил данные без подтверждения — один клик стирает всё");
    assert(res.msg.includes("клиентов"),
      "в подтверждении нет цифр из файла: человек соглашается вслепую — " + res.msg.slice(0, 120));
    assertEqual(res.nameAfter, "Студия Пример",
      "профиль компании сброшен файлом, в котором его не было (было «" + res.hadName + "»)");
    assert(res.clientsAfter.includes("Из файла"),
      "данные из файла не применились вовсе: " + JSON.stringify(res.clientsAfter));
    assert(res.keep.includes("publicCalcEnabled") && res.keep.includes("company"),
      "из списка защищаемых ключей пропали настройки: " + res.keep.join(", "));
  });

  /* Список защищаемых ключей легко написать наугад — я и написал: в первой версии
     пять имён из восьми (notifySettings, telegram, calendarFeedToken, accent,
     navOrder) в состоянии не существовали, и защита была декоративной. Ключ, которого
     нет, не падает и не логируется — ровно тот класс, что сторож «мёртвых ссылок». */
  await test("импорт: защищаются только существующие ключи состояния", async () => {
    const bad = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      if (!window.app._importKeepKeys) return ["__нет шва _importKeepKeys__"];
      return window.app._importKeepKeys().filter((k) => !(k in st));
    });
    assertEqual(bad.length, 0,
      "в списке защищаемых ключей есть несуществующие: " + bad.join(", "));
  });

  await test("договоры: подстановка из сделки заполняет поля и убирает их из формы", async () => {
    // Сначала открываем сделку: привязка берётся из НЕЁ, и без открытой сделки
    // пустой dealId — правильное поведение, а не баг. Сделку заводим свою, а не
    // берём демо-сделку из bootLocal: предыдущие тесты набора её удаляют, и тест
    // падал бы от порядка выполнения, а не от регрессии.
    const dealId = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const existing = ((st.savedProjects || [])[0] || {}).id;
      if (existing) return existing;
      window.app.seedDemoDeal();
      const st2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return ((st2.savedProjects || [])[0] || {}).id || "";
    });
    assert(dealId, "не удалось получить сделку для проверки привязки");
    await page.evaluate((id) => window.app.loadSavedProject(id), dealId);
    await page.waitForTimeout(300);

    const res = await page.evaluate(() => {
      /* Имя студии СНИМАЕМ перед созданием. С 23.09.2026 договор подставляет
         всё известное сразу при создании, поэтому «появилось позже» нужно
         устроить руками: иначе кнопке «Подставить из сделки» нечего делать и
         тест проверял бы пустоту. Профиль компании у нового аккаунта и так
         пуст (имя сервиса больше не выдаётся за имя студии — правка 18.08). */
      window.app.updateCompany("name", "");
      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_act");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || [])[0];
      return { id: c.id, before: window.app.contractVars(c.body).length, dealId: c.dealId || "" };
    });
    assert(res.before >= 1, "в акте не осталось ни одного поля для подстановки, найдено " + res.before);
    assertEqual(res.dealId, dealId, "договор из шаблона не привязался к открытой сделке — подставлять будет нечего");

    const after = await page.evaluate((id) => {
      window.app.updateCompany("name", "Студия Пример");
      window.app.autofillContract(id);
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || []).find((x) => x.id === id);
      return { left: window.app.contractVars(c.body).length, body: c.body };
    }, res.id);
    assert(after.left < res.before, `подстановка ничего не заполнила: было ${res.before}, стало ${after.left}`);
    assert(!/\{\{исполнитель\}\}/.test(after.body), "{{исполнитель}} остался незаполненным после подстановки");
  });

  await test("все КП: суммы колонкой, отправленное говорит сколько ждёт, похожие названы в итоге", async () => {
    /* 24.09.2026. Сумма КП стояла ПЕРВОЙ среди пяти значений одной серой
       строки 12px («320 000 ₽ · аванс 160 000 ₽ · клиент · подписал · дата») —
       главное число раздела нельзя было пробежать глазами по колонке. Отличить
       КП, отправленное вчера, от висящего девять дней тоже было нельзя: обе
       строки говорили только «Отправлено», хотя раздел затем и открывают, чтобы
       понять, кому напомнить. А подпись «Всего на …» складывала и те КП, что
       продукт сам пометил как похожие, ничего об этом не сказав. */
    const день = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const КП = [
      { id: "px1", project_id: "d1", deal_name: "Ролик для маркетплейса", deal_status: "КП отправлено",
        total_price: 320000, approved_at: null, advance_amount: 160000, advance_paid_at: null,
        signer_name: null, created_at: день(1), pay_method: "yookassa", pay_link: null },
      { id: "px2", project_id: null, deal_name: "Имиджевый фильм", deal_status: "Лид",
        total_price: 540000, approved_at: null, advance_amount: 270000, advance_paid_at: null,
        signer_name: null, created_at: день(9), pay_method: "yookassa", pay_link: null },
      { id: "px3", project_id: "d3", deal_name: "Имиджевый фильм", deal_status: "Лид",
        total_price: 540000, approved_at: null, advance_amount: 0, advance_paid_at: null,
        signer_name: null, created_at: день(9), pay_method: "yookassa", pay_link: null },
    ];
    const b = await bootWithSession(browser, baseUrl, { width: 1400, height: 1000 });
    try {
      await b.page.route("**/rest/v1/client_portals*", (r) =>
        r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(КП) }));
      await b.page.waitForTimeout(600);
      await b.page.evaluate(() => window.app.go("proposals"));
      await b.page.waitForTimeout(1300);

      const r = await b.page.evaluate(() => {
        const суммы = [...document.querySelectorAll("#proposalsList .kp-row-sum")]
          .map((x) => ({ текст: x.textContent.trim(), правый: Math.round(x.getBoundingClientRect().right) }));
        const ждут = [...document.querySelectorAll(".kp-wait")]
          .map((x) => ({ текст: x.textContent.replace(/\s+/g, " ").trim(), поздно: x.classList.contains("is-late") }));
        return {
          сумм: суммы.length,
          разброс: суммы.length ? Math.max(...суммы.map((s) => s.правый)) - Math.min(...суммы.map((s) => s.правый)) : -1,
          подстроки: [...document.querySelectorAll("#proposalsList .kp-row-sub")].map((x) => x.textContent.replace(/\s+/g, " ").trim()),
          ждут,
          подпись: (document.querySelector(".section-title p") || {}).textContent || "",
          сортировки: [...document.querySelectorAll(".kp-sort .fin-subtab")].map((x) => x.textContent.trim()),
        };
      });

      assert(r.сумм >= 3, "суммы КП не вынесены отдельным элементом, найдено " + r.сумм);
      assertEqual(r.разброс, 0, "суммы не стоят колонкой — правые края разъезжаются на " + r.разброс + "px");
      assert(!r.подстроки.some((x) => /^\s*\d[\d\s]*₽/.test(x)),
        "сумма осталась и в серой подстроке: " + JSON.stringify(r.подстроки));

      const вчера = r.ждут.find((x) => /1 день/.test(x.текст));
      const давнее = r.ждут.find((x) => /9 дней/.test(x.текст));
      assert(вчера, "у свежего КП нет отметки, сколько оно ждёт: " + JSON.stringify(r.ждут));
      assert(давнее, "у КП девятидневной давности нет отметки ожидания: " + JSON.stringify(r.ждут));
      assert(!вчера.поздно, "вчерашнее КП помечено просроченным");
      assert(давнее.поздно, "КП ждёт девять дней, но выглядит как вчерашнее");

      assert(/похожих/.test(r.подпись),
        "итоговая сумма молчит о похожих КП, хотя складывает их: " + r.подпись);
      assert(r.сортировки.some((x) => /давние/.test(x)), "нет сортировки «давние» — кому напомнить, не найти");

      // «Давние» ставит наверх то, что ушло клиенту раньше всех.
      await b.page.evaluate(() => window.app.setProposalsSort("wait"));
      await b.page.waitForTimeout(600);
      const первый = await b.page.evaluate(() =>
        (document.querySelector(".kp-row .kp-row-name") || {}).textContent || "");
      assert(/Имиджевый/.test(первый), "«давние» не подняли наверх самое старое КП, сверху: " + первый);
      assertEqual(b.errors.length, 0, "исключения на странице: " + b.errors.join(" | "));
    } finally {
      await b.context.close();
    }
  });

  await test("договоры: CRM заполняет то, что знает, а список ведёт к остальному", async () => {
    /* 23.09.2026. Договор создавался из шаблона с уже привязанной сделкой и
       выданным номером — и всё равно печатал в тексте {{номер}}, {{дата}},
       {{заказчик}}. Карточка честно писала «8 полей не заполнено», мастер
       спрашивал номер, который система сама и выдала, а закрывала это
       обязательная вторая кнопка «Подставить из сделки». Теперь известное
       подставляется при создании, а незаполненное на карточке — не серая
       справка, а вход в мастер. Статус договора в списке до этого был серым у
       всех: правила .badge.warn/.badge.green в стилях не существовало. */
    const dealId = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const existing = ((st.savedProjects || [])[0] || {}).id;
      if (existing) return existing;
      window.app.seedDemoDeal();
      const st2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return ((st2.savedProjects || [])[0] || {}).id || "";
    });
    assert(dealId, "не удалось получить сделку");
    await page.evaluate((id) => window.app.loadSavedProject(id), dealId);
    await page.waitForTimeout(300);

    const r = await page.evaluate(() => {
      window.app.updateCompany("name", "Студия Пример");
      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_video");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || [])[0];
      return {
        id: c.id,
        номер: c.number || "",
        номерВТексте: /\{\{\s*номер\s*\}\}/.test(c.body),
        датаВТексте: /\{\{\s*дата\s*\}\}/.test(c.body),
        исполнительВТексте: /\{\{\s*исполнитель\s*\}\}/.test(c.body),
        номерВидноВТексте: c.number ? c.body.includes(c.number) : false,
      };
    });
    assert(!r.номерВТексте, "{{номер}} остался в тексте, хотя номер договора система выдала сама");
    assert(r.номерВидноВТексте, "номер договора " + r.номер + " не попал в текст");
    assert(!r.датаВТексте, "{{дата}} осталась незаполненной при создании");
    assert(!r.исполнительВТексте, "{{исполнитель}} остался, хотя имя студии заполнено");

    // Шапка редактора: у недозаполненного договора печать — не главное действие.
    await page.evaluate((id) => window.app.openContractEdit(id), r.id);
    await page.waitForTimeout(500);
    const шапка = await page.evaluate((id) => {
      const btns = [...document.querySelectorAll(".section-title .btn")];
      const печать = btns.find((b) => /Печать/.test(b.textContent || ""));
      const заполнить = btns.find((b) => /Заполнить/.test(b.textContent || ""));
      return {
        естьЗаполнить: !!заполнить,
        заполнитьГлавная: !!заполнить && заполнить.classList.contains("primary"),
        печатьГлавная: !!печать && (печать.classList.contains("green") || печать.classList.contains("primary")),
        осталось: window.app.contractVars(
          (JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").contracts || [])
            .find((c) => c.id === id).body).length,
      };
    }, r.id);
    assert(шапка.осталось > 0, "для проверки нужен договор с незаполненными полями");
    assert(шапка.естьЗаполнить && шапка.заполнитьГлавная, "у недозаполненного договора нет главной кнопки «Заполнить»");
    assert(!шапка.печатьГлавная, "«Печать / PDF» остаётся главной кнопкой у договора с незаполненными полями");

    // Список: свои договоры выше шаблонов, метка ведёт в мастер.
    await page.evaluate(() => window.app.closeContractEdit());
    await page.waitForTimeout(600);
    const список = await page.evaluate(() => {
      const h2 = [...document.querySelectorAll("#appContent h2")].map((x) => x.textContent.replace(/\s+/g, " ").trim());
      const метка = document.querySelector(".contract-left-badge");
      return {
        первыйЗаголовок: h2[0] || "",
        заголовки: h2,
        меткаТег: метка ? метка.tagName : "",
      };
    });
    assert(/Мои договоры/.test(список.первыйЗаголовок),
      "свои договоры не стоят выше шаблонов: " + JSON.stringify(список.заголовки));
    assertEqual(список.меткаТег, "BUTTON", "«N полей не заполнено» не кнопка — с карточки не попасть в заполнение");

    await page.click(".contract-left-badge");
    await page.waitForTimeout(600);
    assert(await page.$("#contractWizardInput"), "метка на карточке не открыла мастер заполнения");
    await page.evaluate(() => window.app.closeContractEdit());
    await page.waitForTimeout(400);

    // Статус виден цветом, а не только словом.
    const цвета = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const id = (st.contracts || [])[0].id;
      window.app.setContractStatus(id, "signed");
      return new Promise((resolve) => setTimeout(() => {
        const карточка = document.querySelector(".contract-card");
        const метки = [...карточка.querySelectorAll(".badge")].map((x) => ({
          текст: x.textContent.trim(),
          фон: getComputedStyle(x).backgroundColor,
          цвет: getComputedStyle(x).color,
        }));
        const подписан = метки.find((m) => /Подписан/.test(m.текст));
        // Категория с 16.12 не серая метка, а значок с подписью: сравниваем
        // статус с обычной меткой, поставленной в ту же карточку.
        const проба = document.createElement("span");
        проба.className = "badge"; проба.textContent = "x"; карточка.appendChild(проба);
        const категория = { фон: getComputedStyle(проба).backgroundColor };
        проба.remove();
        resolve({ подписан, категория });
      }, 700));
    });
    assert(цвета.подписан, "в карточке нет метки статуса «Подписан»");
    assert(цвета.категория && цвета.подписан.фон !== цвета.категория.фон,
      "статус «Подписан» выглядит как обычная серая метка: " + JSON.stringify(цвета));
  });

  await test("договоры: ручное заполнение подставляет значение во ВСЕ вхождения", async () => {
    /* Текст задаём свой. С 23.09.2026 известные поля подставляются уже при
       создании, и {{фио}} привязанного клиента в шаблоне не доживает до
       проверки — а проверяем мы не шаблон, а fillContractVar: одно значение
       должно встать во все вхождения сразу. */
    const r = await page.evaluate(() => {
      window.app.createContractFromTemplate("tpl_release");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || [])[0];
      window.app.updateContractField(c.id, "body",
        "Я, {{фио}}, даю согласие.\nПодпись: {{фио}}\nРасшифровка: {{фио}}");
      const st2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c2 = (st2.contracts || []).find((x) => x.id === c.id);
      return { id: c.id, occurrences: (c2.body.match(/\{\{фио\}\}/g) || []).length };
    });
    assert(r.occurrences >= 2, "в тексте {{фио}} должно встречаться минимум дважды, найдено " + r.occurrences);

    const after = await page.evaluate((id) => {
      window.app.fillContractVar(id, "фио", "Иванов Иван Иванович");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (st.contracts || []).find((x) => x.id === id);
      return {
        left: (c.body.match(/\{\{фио\}\}/g) || []).length,
        filled: (c.body.match(/Иванов Иван Иванович/g) || []).length,
      };
    }, r.id);
    assertEqual(after.left, 0, "остались незаполненные {{фио}}");
    assertEqual(after.filled, r.occurrences, "значение подставилось не во все места");
  });

  // Раньше текст уходил в state только по onchange, то есть при уходе фокуса:
  // набрал договор, закрыл вкладку не кликнув мимо — потерял всё.
  await test("договоры: текст сохраняется во время набора, без ухода фокуса", async () => {
    const id = await page.evaluate(() => {
      window.app.createContractFromTemplate("tpl_act");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.contracts || [])[0].id;
    });
    await page.evaluate((cid) => window.app.contractBodyInput(cid, "ЧЕРНОВИК ДОГОВОРА"), id);
    await page.waitForTimeout(900); // дебаунс 600 мс
    const saved = await page.evaluate((cid) => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.contracts || []).find((x) => x.id === cid).body;
    }, id);
    assertEqual(saved, "ЧЕРНОВИК ДОГОВОРА", "набранный текст не сохранился без ухода фокуса");
  });


  // Пяти встроенных типов брифа хватает не всем: студия может вести отдельную
  // форму под «Свадьбу» или «Маркетплейс». Сам раздел «Онлайн-брифы» в тестовом
  // режиме показывает скелетон (загрузка заявок требует сессии Supabase), поэтому
  // проверяем модель: тип заводится, попадает в общий список и удаляется.
  await test("брифы: свой тип создаётся, попадает в список типов и удаляется", async () => {
    await page.evaluate(() => { window.app.addCustomBriefType(); });
    await answerPrompt(page, "Свадьба");
    const created = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return st.customBriefTypes || [];
    });
    assertEqual(created.length, 1, "свой тип брифа не создался");
    assert(created[0].id.startsWith("own_"), "у своего типа неожиданный id: " + created[0].id);
    assertEqual(created[0].label, "Свадьба", "название своего типа не сохранилось");

    const removed = await page.evaluate((id) => {
      window.confirm = () => true;
      window.app.removeCustomBriefType(id);
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.customBriefTypes || []).length;
    }, created[0].id);
    assertEqual(removed, 0, "свой тип брифа не удалился");
  });


  // ── Ввод даты и денег ───────────────────────────────────────────────────────
  // У <input type="date"> событие change срабатывает на КАЖДОМ полном валидном
  // значении, а поле предзаполнено — значит на каждую введённую цифру. Мастер
  // звал на change полный render(), инпут пересоздавался, и редактируемый
  // сегмент сбрасывался: дату нельзя было допечатать.
  await test("мастер: поле даты не теряет фокус на изменении (можно допечатать)", async () => {
    await page.evaluate(() => window.app.startWizard());
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      const i = document.querySelector("#appContent input");
      if (i) { i.value = "Тест"; i.dispatchEvent(new Event("input", { bubbles: true })); }
      const next = [...document.querySelectorAll("button")].find(b => /Далее/.test(b.textContent));
      if (next) next.click();
    });
    await page.waitForTimeout(350);

    // Порядок сегментов у <input type="date"> задаёт ЛОКАЛЬ браузера: у нас
    // ДД.ММ.ГГГГ, на раннере CI (en-US) — ММ/ДД/ГГГГ. Поэтому набор цифр
    // клавиатурой проверять нельзя — тест был бы зелёным локально и красным в CI.
    // Проверяем саму регрессию: change на поле даты НЕ должен выбивать фокус.
    // Раньше мастер звал на change полный render(), инпут пересоздавался, фокус
    // улетал в body — и дату нельзя было допечатать до конца.
    await page.focus("#wizDeadline");
    const res = await page.evaluate(() => {
      const el = document.querySelector("#wizDeadline");
      el.value = "2026-07-24";
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        focused: document.activeElement ? document.activeElement.id : null,
        value: document.querySelector("#wizDeadline").value,
      };
    });
    assertEqual(res.focused, "wizDeadline", "фокус слетел с поля даты — дату нельзя допечатать");
    assertEqual(res.value, "2026-07-24", "введённая дата не удержалась в поле");

    const inState = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.wizard || {}).deadline;
    });
    void inState; // черновик мастера фиксируется на шаге «Далее», не на каждый ввод
  });

  await test("мастер: бюджет показывается с разделением разрядов", async () => {
    await page.focus("#wizBudget");
    await page.keyboard.type("150000");
    await page.waitForTimeout(150);
    const shown = await page.evaluate(() => document.querySelector("#wizBudget").value);
    assertEqual(shown, "150 000", "бюджет без группировки разрядов: " + shown);
  });

  // ── Перетаскивание карточек сделок ──────────────────────────────────────────
  // Ручной порядок = порядок state.savedProjects, поэтому он виден ТОЛЬКО в
  // сортировке «по умолчанию». В остальных режимах карточку можно было бы
  // отпустить, но список тут же пересортировался бы обратно.
  await test("главная: карточка тащится из любой точки, порядок сохраняется", async () => {
    const ids = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const id = (st.savedProjects || [])[0] && (st.savedProjects || [])[0].id;
      if (!id) return null;
      if ((st.savedProjects || []).length < 3) {
        window.app.duplicateSavedProject(id);
        window.app.duplicateSavedProject(id);
      }
      const st2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st2.savedProjects || []).map((p) => p.id);
    });
    assert(ids && ids.length >= 3, "нужно минимум три сделки для проверки порядка");

    await page.evaluate(() => { window.app.setCrmView("grid"); window.app.setCrmSort("default"); window.app.go("home"); });
    await page.waitForTimeout(400);
    // Карточки лежат ниже сгиба — без прокрутки события мыши до них не доходят
    // и перетаскивание «не работает», хотя код исправен.
    await page.evaluate(() => document.querySelector(".deal-card").scrollIntoView({ block: "center" }));
    await page.waitForTimeout(250);

    const before = await page.evaluate(() =>
      [...document.querySelectorAll(".deal-card")]
        .map((c) => c.getAttribute("data-deal-id")));
    const box = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".deal-card")];
      const a = cards[0].getBoundingClientRect();
      const b = cards[2].getBoundingClientRect();
      // Берём за ЗАГОЛОВОК — точка заведомо не на кнопке внутри карточки.
      return { from: { x: a.left + 60, y: a.top + 26 }, to: { x: b.left + b.width * 0.75, y: b.top + b.height / 2 } };
    });

    await page.mouse.move(box.from.x, box.from.y);
    await page.mouse.down();
    await page.mouse.move(box.from.x + 14, box.from.y + 5, { steps: 3 });
    await page.waitForTimeout(120);

    const mid = await page.evaluate(() => ({
      placeholder: document.querySelectorAll(".deal-card-placeholder").length,
      flying: document.querySelectorAll(".deal-card-flying").length,
      body: document.body.classList.contains("is-dragging-card"),
    }));
    assertEqual(mid.placeholder, 1, "на месте карточки не появилось серое пятно");
    assertEqual(mid.flying, 1, "за указателем не поехал клон карточки");
    assertEqual(mid.body, true, "не выставлен режим перетаскивания на body");

    await page.mouse.move(box.to.x, box.to.y, { steps: 10 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    await page.waitForTimeout(400);

    const after = await page.evaluate(() =>
      [...document.querySelectorAll(".deal-card")]
        .map((c) => c.getAttribute("data-deal-id")));
    assert(after[0] !== before[0], "порядок не изменился после переноса");
    assertEqual(after.length, before.length, "перетаскивание изменило число карточек");

    const clean = await page.evaluate(() => ({
      placeholder: document.querySelectorAll(".deal-card-placeholder").length,
      flying: document.querySelectorAll(".deal-card-flying").length,
      body: document.body.classList.contains("is-dragging-card"),
    }));
    assertEqual(clean.placeholder + clean.flying, 0, "после отпускания остался мусор в DOM");
    assertEqual(clean.body, false, "режим перетаскивания не снят с body");
  });

  // Клик по карточке — основное действие (открыть смету). Порог в 6px существует
  // ровно для того, чтобы обычный клик не превращался в перенос. Поскольку клик
  // теперь УВОДИТ в смету, порядок читаем, вернувшись на главную.
  await test("главная: клик по карточке без движения не меняет порядок", async () => {
    await page.evaluate(() => document.querySelector(".deal-card").scrollIntoView({ block: "center" }));
    await page.waitForTimeout(200);
    const read = () => page.evaluate(() =>
      [...document.querySelectorAll(".deal-card")]
        .map((c) => c.getAttribute("data-deal-id")));
    const before = await read();
    const pt = await page.evaluate(() => {
      const r = document.querySelector(".deal-card").getBoundingClientRect();
      return { x: r.left + 60, y: r.top + 26 };
    });
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(350);
    const opened = await page.evaluate(() => !!document.querySelector(".deal-layout"));
    assert(opened, "клик по карточке должен открывать смету");
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(300);
    assertEqual(JSON.stringify(await read()), JSON.stringify(before), "простой клик переставил карточки");
  });

  await test("главная: при сортировке «по сумме» перетаскивание выключено", async () => {
    await page.evaluate(() => { window.app.setCrmView("grid"); window.app.setCrmSort("amount"); window.app.go("home"); });
    await page.waitForTimeout(350);
    const off = await page.evaluate(() =>
      [...document.querySelectorAll(".deal-card")].filter((c) => c.hasAttribute("onpointerdown")).length);
    assertEqual(off, 0, "карточки перетаскиваемы в режиме сортировки — порядок тут же вернулся бы обратно");

    await page.evaluate(() => { window.app.setCrmSort("default"); window.app.go("home"); });
    await page.waitForTimeout(350);
    const on = await page.evaluate(() =>
      [...document.querySelectorAll(".deal-card")].filter((c) => c.hasAttribute("onpointerdown")).length);
    assert(on > 0, "в сортировке «по умолчанию» карточки должны быть перетаскиваемы");
  });

  // ── Статьи финансов ─────────────────────────────────────────────────────────
  await test("финансы: статьи добавляются, переименовываются и не ломают операции", async () => {
    await page.evaluate(() => { window.app.addFinanceArticle("payment"); });
    await answerPrompt(page, "Ретейнер");
    const added = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.financeArticles || {}).payment || [];
    });
    assert(added.includes("Ретейнер"), "своя статья не добавилась: " + JSON.stringify(added));
    assert(added.includes("Предоплата"), "встроенные статьи пропали при добавлении своей");

    await page.evaluate(() => { window.app.renameFinanceArticle("payment", 0); });
    await answerPrompt(page, "Аванс");
    const renamed = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.financeArticles || {}).payment || [];
    });
    assertEqual(renamed[0], "Аванс", "статья не переименовалась");

    const reset = await page.evaluate(() => {
      window.confirm = () => true;
      window.app.resetFinanceArticles("payment");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.financeArticles || {}).payment;
    });
    assert(!reset || !reset.length, "сброс не вернул встроенный набор");
  });

  // ── Дата операции в будущем ─────────────────────────────────────────────────
  // Деньги отмечают по факту. Молча принятая будущая дата портит отчёт за месяц
  // и задолженность, а заметить это можно спустя недели.
  await test("финансы: дата операции в будущем требует подтверждения", async () => {
    // Всё одним evaluate и БЕЗ доведения сохранения до конца: подтверждаем отказом
    // (confirm → false), иначе тест дописал бы лишнюю операцию в финансы, а
    // следующие проверки считали бы суммы уже с ней.
    const res = await page.evaluate(() => {
      const out = {};
      window.app.openFinanceModal("payment");
      window.app.setFinanceModalField("amount", "5000");

      window.confirm = (m) => { out.future = m; return false; };
      window.app.setFinanceModalField("date", new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10));
      window.app.saveFinanceModal();

      out.today = null;
      window.confirm = (m) => { out.today = m; return false; };
      window.app.setFinanceModalField("date", new Date().toISOString().slice(0, 10));
      window.app.saveFinanceModal();

      window.app.closeFinanceModal();
      return out;
    });
    assert(res.future && /вперёд/.test(res.future), "будущая дата прошла без предупреждения: " + res.future);
    assertEqual(res.today, null, "сегодняшняя дата не должна ничего спрашивать");
  });

  // ── Каталог: раздел «Дизайн и сайты» ────────────────────────────────────────
  await test("каталог: раздел «Дизайн и сайты» есть, счётчики подгрупп сходятся", async () => {
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.app.toggleCatalogGroup("web"));
    await page.waitForTimeout(250);
    const d = await page.evaluate(() => {
      const btn = document.querySelector('.catalog-cat-item[data-group="web"]');
      if (!btn) return null;
      const subs = [];
      // Подгруппы ищем по признаку, а не как соседа кнопки: с 14.09.2026 рядом с
      // кнопкой раздела стоит плюс «своя позиция здесь».
      const box = document.querySelector('[data-subs-of="web"]');
      if (box) {
        box.querySelectorAll(".catalog-subgroup").forEach((b) =>
          subs.push(+(b.querySelector(".catalog-cat-count") || {}).textContent || 0));
      }
      return { size: +btn.dataset.groupSize, subs };
    });
    assert(d, "раздела «Дизайн и сайты» нет в каталоге");
    assert(d.size >= 10, "в разделе меньше десяти позиций: " + d.size);
    assert(d.subs.length > 1, "у раздела нет подгрупп");
    assertEqual(d.subs.reduce((a, b) => a + b, 0), d.size, "сумма подгрупп не равна размеру раздела");
  });

  /* Своя позиция: место в каталоге и этап больше не спорят.

     До 14.09.2026 у своей позиции были два независимых поля — «Категория» и
     «Этап», — а раздел в левой колонке угадывался по ним обоим. Скриншот
     владельца: выбрал «Технику» — позиция пропала из списка, где её только что
     завели (и заодно превратилась в стандартную карточку без полей для правки).
     Теперь позицию заводит плюс у раздела, место хранится явно, этап и способ
     расчёта берутся у соседей, а смена этапа место не меняет. */
  await test("своя позиция: плюс открывает окно, черновик без правок исчезает, этап как у соседей, место не теряется", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900 });
    try {
      const p = own.page;
      await p.evaluate(() => { window.app.go("services"); window.app.toggleCatalogGroup("gear"); });
      await p.waitForTimeout(400);
      const своих = () => p.evaluate(() => (JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").customItems || []).length);
      const было = await своих();
      const plusSel = '.catalog-row-add[data-section="sub:gear:light"]';
      assert(await p.$(plusSel), "у подгруппы «Оборудование · Свет» нет плюса");

      // Плюс открывает окно позиции, курсор в названии. Закрыли, ничего не
      // поменяв, — позиции нет: случайный плюс не мусорит в каталоге.
      await p.click(plusSel);
      await p.waitForTimeout(500);
      const окно = await p.evaluate(() => {
        const box = document.querySelector(".modal-box");
        const name = box && box.querySelector('[data-scope="custom"][data-key="name"]');
        return { есть: !!name, фокус: !!name && document.activeElement === name };
      });
      assert(окно.есть, "плюс не открыл окно позиции");
      assert(окно.фокус, "курсор не в названии новой позиции");
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(400);
      assertEqual(await своих(), было, "нетронутый черновик остался в каталоге");

      // Второй раз вводим название и закрываем Esc — позиция остаётся.
      await p.click(plusSel);
      await p.waitForTimeout(500);
      await p.fill('.modal-box [data-scope="custom"][data-key="name"]', "Свой свет");
      await p.keyboard.press("Escape");
      await p.waitForTimeout(500);
      assertEqual(await своих(), было + 1, "позиция с введённым названием пропала после Esc");

      const снять = () => p.evaluate(() => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        const c = (st.customItems || [])[0] || {};
        // С 15.09.2026 своя позиция в сетке — обычная карточка (без полей формы).
        const card = document.querySelector(`.catalog-grid .item--custom[data-custom-id="${c.id}"]`);
        const first = document.querySelector(".catalog-grid .item--catalog");
        return {
          id: c.id, name: c.name, group: c.group, sub: c.sub, stage: c.stage, calcModel: c.calcModel, unit: c.unit, tab: st.tab,
          видна: !!card,
          первая: !!(first && card && first === card),
        };
      });

      const a = await снять();
      assertEqual(a.name, "Свой свет", "название не сохранилось");
      assertEqual(a.group + "/" + a.sub, "gear/light", "позиция легла не в «Оборудование · Свет»");
      assertEqual(a.stage, "shoot", "этап не как у соседей по «Свету»");
      assertEqual(a.calcModel, "equipmentRental", "свет считается не арендой по дням, как соседи");
      assertEqual(a.unit, "день", "единица не как у соседей");
      assert(a.видна && a.первая, "новая позиция не видна первой в разделе: " + JSON.stringify(a));

      // Переезд в другой раздел — плашками в окне позиции (с 15.09.2026 вместо
      // длинного выпадающего списка): раздел, затем подраздел. Окно не
      // закрывается, вид за ним едет следом, этап подстраивается.
      await p.evaluate((id) => window.app.openCatalogEdit(id), a.id);
      await p.waitForTimeout(400);
      // Выбор места свёрнут в строку «Раздел › Подраздел» (15.09.2026 —
      // «удобнее и компактнее»): плашек не видно, пока строку не нажали.
      const свёрнут = await p.evaluate(() => ({
        строка: (document.querySelector(".modal-box .place-summary-text") || {}).textContent?.replace(/\s+/g, " ").trim(),
        плашкиВидны: !!document.querySelector(".modal-box .place-chip")?.offsetParent,
      }));
      assertEqual(свёрнут.строка, "Оборудование Свет", "свёрнутая строка не называет место позиции");
      assert(!свёрнут.плашкиВидны, "выбор места раскрыт сразу — окно снова длинное");
      await p.click(".modal-box .place-summary");
      await p.waitForTimeout(200);
      await p.click('.modal-box .place-chip[data-place="grp:post"]');
      await p.waitForTimeout(400);
      const подразделы = await p.evaluate(() => [...document.querySelectorAll(".modal-box .place-sub")].map((x) => x.dataset.place));
      assert(подразделы.includes("cat:post:sound"), "у «Постпродакшна» в окне нет подраздела «Звук»: " + JSON.stringify(подразделы));
      assert(await p.evaluate(() => !!document.querySelector(".modal-box .place-sub")?.offsetParent), "после выбора раздела подразделы свернулись — уточнить нельзя");
      await p.click('.modal-box .place-sub[data-place="cat:post:sound"]');
      await p.waitForTimeout(400);
      const вОкне = await p.evaluate(() => ({
        открыто: !!document.querySelector(".modal-box"),
        выбран: (document.querySelector(".modal-box .place-sub.active") || {}).dataset?.place,
        строка: (document.querySelector(".modal-box .place-summary-text") || {}).textContent?.replace(/\s+/g, " ").trim(),
        свернулся: !document.querySelector(".modal-box .place-field.is-open"),
      }));
      assert(вОкне.открыто, "выбор раздела закрыл окно позиции");
      assertEqual(вОкне.выбран, "cat:post:sound", "в окне не подсвечен выбранный подраздел");
      assert(вОкне.свернулся, "после выбора подраздела выбор места не свернулся");
      assertEqual(вОкне.строка, "Постпродакшн Звук", "свёрнутая строка не показала новое место");
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(400);
      const b = await снять();
      assertEqual(b.group, "post", "смена раздела не сохранилась");
      assertEqual(b.stage, "post", "этап не пошёл за разделом");
      assert(b.видна, "после смены раздела карточка пропала с экрана: " + JSON.stringify(b));

      // Этап руками (в окне позиции) — место в каталоге остаётся прежним.
      await p.evaluate((id) => window.app.openCatalogEdit(id), a.id);
      await p.waitForTimeout(400);
      await p.evaluate((id) => {
        const sel = document.querySelector(`.modal-box [data-scope="custom"][data-id="${id}"][data-key="stage"]`);
        sel.value = "pre";
        sel.dispatchEvent(new Event("change"));
      }, a.id);
      await p.waitForTimeout(500);
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(400);
      const c = await снять();
      assertEqual(c.stage, "pre", "этап не сменился");
      assertEqual(c.group, "post", "смена этапа увела позицию в другой раздел");
      assert(c.видна, "после смены этапа карточка пропала: " + JSON.stringify(c));
    } finally {
      await own.context.close();
    }
  });

  /* Подразделы настраиваются так же, как разделы (замечание владельца 15.09.2026:
     «разделы можно редактировать, а подразделы нет»). Скрытый встроенный
     подраздел уходит из колонки; свой подраздел появляется в колонке даже пустым,
     с плюсом, и держит свои позиции; при удалении подраздела позиции остаются в
     разделе. Проверяем результат в колонке и в состоянии. */
  await test("подразделы: скрыть встроенный, завести свой, положить в него позицию, удалить", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900 });
    try {
      const p = own.page;
      const st = () => p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}"));
      const колонка = () => p.evaluate(() =>
        [...document.querySelectorAll('[data-subs-of="gear"] .catalog-subgroup')].map((x) => x.innerText.replace(/\s+/g, " ").trim()));
      await p.evaluate(() => { window.app.go("services"); window.app.toggleCatalogGroup("gear"); window.app.openCatalogGroupsConfig(); });
      await p.waitForTimeout(400);

      // Раздел в настройке раскрывается и показывает подразделы с переключателями.
      await p.click('.cfg-expand[data-group="gear"]');
      await p.waitForTimeout(250);
      assert(await p.$('.cfg-sub-row .sidebar-nav-switch[data-key="light"]'), "у подраздела «Свет» нет переключателя");
      await p.click('.cfg-sub-row .sidebar-nav-switch[data-key="light"]');
      await p.waitForTimeout(250);

      // Свой подраздел — через тот же диалог названия, что у своего раздела.
      await p.click('.cfg-add-sub[data-group="gear"]');
      await p.waitForTimeout(350);
      const поле = await p.evaluate(() => {
        const i = [...document.querySelectorAll("input")].filter((x) => x.offsetParent).pop();
        if (!i) return null;
        i.id = i.id || "subPrompt";
        return i.id;
      });
      assert(поле, "не открылось поле названия подраздела");
      await p.fill("#" + поле, "Мои объективы");
      await p.keyboard.press("Enter");
      await p.waitForTimeout(400);
      await p.evaluate(() => window.app.closeCatalogGroupsConfig());
      await p.waitForTimeout(300);

      const s1 = await st();
      const cs = (s1.customSubgroups || [])[0];
      assert(cs && cs.group === "gear", "свой подраздел не сохранился: " + JSON.stringify(s1.customSubgroups));
      const k1 = await колонка();
      assert(!k1.some((t) => /^Свет\b/.test(t)), "скрытый «Свет» остался в колонке: " + JSON.stringify(k1));
      assert(k1.some((t) => /^Мои объективы/.test(t)), "пустой свой подраздел не виден в колонке: " + JSON.stringify(k1));
      assert(await p.$(`.catalog-row-add[data-section="sub:gear:${cs.id}"]`), "у своего подраздела нет плюса");

      // Плюс у своего подраздела → окно → позиция лежит в нём.
      await p.evaluate((id) => window.app.createCustomItemIn("sub:gear:" + id), cs.id);
      await p.waitForTimeout(450);
      await p.fill('.modal-box [data-scope="custom"][data-key="name"]', "Sigma 24-70");
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(400);
      const item = (await st()).customItems[0];
      assertEqual(item.sub, cs.id, "позиция легла не в свой подраздел");
      assert((await колонка()).some((t) => /^Мои объективы 1$/.test(t)), "счётчик своего подраздела не посчитал позицию: " + JSON.stringify(await колонка()));

      // Удаление подраздела: подтверждаем именно в диалоге — у своей позиции в
      // сетке есть своя кнопка «Удалить», и поиск по тексту нажал бы её.
      await p.evaluate((id) => { window.app.removeCustomSubgroup(id); }, cs.id);
      await p.waitForSelector(".confirm-dialog-overlay .confirm-ok", { timeout: 3000 });
      await p.click(".confirm-dialog-overlay .confirm-ok");
      await p.waitForTimeout(400);
      const s2 = await st();
      assertEqual((s2.customSubgroups || []).length, 0, "подраздел не удалился");
      const after = (s2.customItems || []).find((x) => x.id === item.id);
      assert(after, "вместе с подразделом удалилась позиция");
      assertEqual(after.group, "gear", "позиция ушла из раздела");
      assert(!after.sub, "у позиции остался ссылка на удалённый подраздел");
    } finally {
      await own.context.close();
    }
  });

  // ── Каталог не пополняется сам собой ────────────────────────────────────────
  // Свои позиции лежат в state.customItems, а он целиком копируется в снимок
  // КАЖДОЙ сделки. Пока снимок вливался в каталог целиком, удалённая позиция
  // возвращалась при переходе в любую сделку, которая её когда-то знала, — со
  // стороны это выглядело как «услуги в „Свои“ создаются сами».
  await test("каталог: удалённая своя позиция не возвращается при переходе по сделкам", async () => {
    const ids = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const first = (st.savedProjects || [])[0];
      if (!first) return null;
      if ((st.savedProjects || []).length < 2) window.app.duplicateSavedProject(first.id);
      const st2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st2.savedProjects || []).map((p) => p.id);
    });
    assert(ids && ids.length >= 2, "нужно минимум две сделки");

    // Вкладки «Свои» нет с 14.09.2026 — свои позиции собирает поиск: у каждой
    // есть тег «своя позиция».
    const свои = () => page.evaluate(() => {
      window.app.setTab("all");
      window.app.setSearch("своя позиция");
      window.app.go("services");
      return null;
    }).then(() => page.waitForTimeout(300)).then(() => page.evaluate(() => {
      const n = +((document.querySelector(".catalog-found-count") || {}).textContent || "0").replace(/\D+/g, "");
      window.app.setSearch("");
      return n;
    }));

    // Сделка A: своя позиция попадает в смету и в снимок
    await page.evaluate((id) => window.app.selectActiveDeal(id), ids[0]);
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      window.app.createCustomItem();
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.addItem(st.customItems[0].id);
      window.app.saveCurrentProject();
    });
    await page.waitForTimeout(300);
    assertEqual(await свои(), 1, "своя позиция не появилась во вкладке «Свои»");

    // Удаляем её, находясь в ДРУГОЙ сделке — снимок A остаётся со старым составом
    await page.evaluate((id) => window.app.selectActiveDeal(id), ids[1]);
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      window.app.deleteCustomItem((st.customItems[0] || {}).id);
    });
    await page.waitForTimeout(300);
    assertEqual(await свои(), 0, "позиция не удалилась из каталога");

    await page.evaluate((id) => window.app.selectActiveDeal(id), ids[0]);
    await page.waitForTimeout(300);
    assertEqual(await свои(), 0, "удалённая позиция вернулась в каталог после перехода в сделку");
  });

  await test("каталог: копия строки сметы не становится карточкой каталога", async () => {
    const до = await page.evaluate(() => {
      window.app.setTab("all");
      window.app.go("services");
      return null;
    }).then(() => page.waitForTimeout(300)).then(() => page.evaluate(() =>
      +((document.querySelector(".catalog-found-count") || {}).textContent || "0").replace(/\D+/g, "")));

    const ok = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const id = Object.keys(st.selected || {})[0];
      if (!id) return false;
      window.app.duplicateEstimateLine(id);
      window.app.catalogAddOne(id);
      return true;
    });
    assert(ok, "в смете нет ни одной строки для дублирования");
    await page.waitForTimeout(300);

    const после = await page.evaluate(() => {
      window.app.setTab("all");
      window.app.go("services");
      return null;
    }).then(() => page.waitForTimeout(300)).then(() => page.evaluate(() =>
      +((document.querySelector(".catalog-found-count") || {}).textContent || "0").replace(/\D+/g, "")));
    assertEqual(после, до, "каталог вырос после дублирования строк сметы: " + до + " → " + после);
  });

  // ── Выбор клиента в мастере и раскладки на «Клиентах» ───────────────────────
  await test("мастер: выбор клиента из базы ищется, а статусы не висят пилюлями", async () => {
    await dismissStaleDialog(page);
    // Клиенты добавляются по одному: saveClientModal асинхронна, и пачкой в одном
    // evaluate вызовы переплетаются и упираются в диалог «Возможный дубль».
    const люди = [["Шахзод", "Ск Ферма"], ["Оськина Ксения", "Freedom"], ["Никита Юткин", "ROCKSTAR"],
      ["Рома Черемных", "Загадкино"], ["Саша Спиридонова", "Битва Роботов"]];
    for (let i = 0; i < люди.length; i++) {
      await page.evaluate(async ([name, company, phone]) => {
        window.app.openClientModal("");
        window.app.setClientModalField("name", name);
        window.app.setClientModalField("company", company);
        window.app.setClientModalField("phone", phone);
        await window.app.saveClientModal();
      }, [люди[i][0], люди[i][1], "+7 93" + i + " 111-22-3" + i]);
      await page.waitForTimeout(60);
    }

    await page.evaluate(() => { window.app.startWizard(); });
    await page.waitForTimeout(250);
    await page.evaluate(() => window.app.wizardSetData("clientMode", "existing"));
    await page.waitForTimeout(250);

    const было = await page.evaluate(() => ({
      строк: document.querySelectorAll(".client-select-item").length,
      поиск: !!document.getElementById("wzClientSearch"),
      // «active»/«paused» по-английски читались как непонятные кнопки — их быть не должно
      пилюли: document.querySelectorAll(".client-select-item .status-pill").length,
    }));
    assert(было.строк >= 5, "в списке меньше пяти клиентов: " + было.строк);
    assert(было.поиск, "в мастере нет поиска по базе клиентов");
    assertEqual(было.пилюли, 0, "в списке снова висят пилюли со статусом");

    await page.fill("#wzClientSearch", "Шах");
    await page.waitForTimeout(400);
    const найдено = await page.evaluate(() =>
      [...document.querySelectorAll(".client-select-item strong")].map((e) => e.textContent.trim()));
    assertEqual(найдено.join("|"), "Шахзод", "поиск по базе не отфильтровал список: " + найдено.join("|"));

    await page.click(".client-select-item");
    await page.waitForTimeout(250);
    assertEqual(await page.evaluate(() => document.querySelectorAll(".client-select-item.selected").length), 1,
      "клик по строке не выбрал клиента");

    await page.evaluate(() => window.app.cancelWizard());
    await page.waitForTimeout(200);
  });

  await test("клиенты: переключатель плитка/список меняет раскладку", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => { window.app.setClientsView("grid"); window.app.go("clients"); });
    await page.waitForTimeout(300);
    const плитка = await page.evaluate(() => ({
      карточек: document.querySelectorAll(".client-card").length,
      строк: document.querySelectorAll(".client-list-row").length,
      кнопок: document.querySelectorAll(".deal-view-toggle .deal-view-btn").length,
    }));
    assert(плитка.карточек >= 5, "в плитке нет карточек клиентов");
    assertEqual(плитка.строк, 0, "в режиме плитки отрисованы строки списка");
    assertEqual(плитка.кнопок, 2, "нет переключателя вида на «Клиентах»");

    await page.evaluate(() => window.app.setClientsView("list"));
    await page.waitForTimeout(300);
    const список = await page.evaluate(() => ({
      карточек: document.querySelectorAll(".client-card").length,
      строк: document.querySelectorAll(".client-list-row").length,
      выбор: JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").clientsView,
    }));
    assertEqual(список.карточек, 0, "в режиме списка остались карточки плитки");
    assert(список.строк >= 5, "в списке нет строк клиентов: " + список.строк);
    assertEqual(список.выбор, "list", "выбранная раскладка не сохранилась");

    // Строка ведёт в карточку клиента, а не проваливается в пустоту. Проверяем
    // обработчик, а не кликаем: закрытие модалки спрашивает «Закрыть окно?» и
    // диалог остаётся висеть поверх следующих тестов.
    assert(await page.evaluate(() =>
      /openClientModal\('[^']+'\)/.test(document.querySelector(".client-list-row:not(.client-list-head)").getAttribute("onclick") || "")),
      "строка списка не открывает карточку клиента");

    await page.evaluate(() => window.app.setClientsView("grid"));
    await page.waitForTimeout(200);
  });

  /* У брендов «компания» совпадает с именем клиента, и карточка печатала одно и
     то же двумя строками подряд — «Бренд «Вкус»» заголовком и им же серым под
     ним (скриншот раздела «Клиенты» на демо-аккаунте). */
  await test("клиенты: карточка не называет клиента дважды", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => {
      window.app.setClientsView("grid");
      window.app.go("clients");
    });
    await page.waitForTimeout(300);
    const дубли = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll("#appContent .client-card").forEach((c) => {
        const h = c.querySelector("h3");
        const p = c.querySelector(".line-head p");
        if (!h || !p) return;
        const a = (h.textContent || "").trim().toLowerCase();
        const b = (p.textContent || "").trim().toLowerCase();
        if (b && a === b) out.push(h.textContent.trim());
      });
      return out;
    });
    assertEqual(дубли.length, 0, "карточка повторяет имя клиента подписью: " + дубли.join(", "));
  });

  // Тематики базы знаний были захардкожены одной строкой (KB_CATS): ни своей
  // завести, ни встроенную переименовать. Проверяем оба пути целиком, включая
  // главное свойство переименования — документы остаются на месте.
  await test("база знаний: своя тематика заводится, встроенная переименовывается", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("knowledge"));
    await page.waitForTimeout(200);

    const catText = () => page.$eval("#appContent .kb-chips", (el) => el.textContent || "");
    const before = await catText();
    assert(/Продажи/.test(before), "во вкладках нет встроенной тематики «Продажи»");
    // Тематики — чипами того же кегля, что в «Задачах» (29.09.2026: были
    // вкладками .tab в 17px, раздел выглядел из другого приложения).
    const кегль = await page.$eval("#appContent .kb-chips .chip", (el) => parseFloat(getComputedStyle(el).fontSize));
    assert(кегль <= 14, "тематики базы знаний крупнее чипов остальных разделов: " + кегль + "px");

    const docsBefore = await page.$$eval("#appContent .kb-doc-card", (els) => els.length);
    await page.click("[onclick*='openKbCatsModal']");
    await page.waitForSelector(".kb-cat-row", { timeout: 3000 });

    // Своя тематика: promptDialog — не нативный prompt, поэтому заполняем поле.
    await page.click("button[onclick*='kbAddCat']");
    await page.waitForSelector(".confirm-dialog-input", { timeout: 3000 });
    await page.fill(".confirm-dialog-input", "Съёмка дронами");
    await page.click(".confirm-dialog-overlay .confirm-ok");
    await page.waitForTimeout(250);
    const rows = await page.$$eval(".kb-cat-row", (els) => els.map((e) => e.textContent.trim()));
    assert(rows.some((r) => /Съёмка дронами/.test(r) && /своя/.test(r)), "своей тематики нет в окне настройки: " + rows.join(" | "));

    // Переименование встроенной: документы не должны переехать.

    await page.click(".kb-cat-row:nth-child(1) [onclick*='kbRenameCat']");
    await page.waitForSelector(".confirm-dialog-input", { timeout: 3000 });
    await page.fill(".confirm-dialog-input", "Как продавать");
    await page.click(".confirm-dialog-overlay .confirm-ok");
    await page.waitForTimeout(250);
    // Именно button: тот же onclick висит и на самом оверлее (event.target===this),
    // и клик по нему приходится в центр окна — модалка осталась бы открытой.
    await page.click("button[onclick*='closeKbCatsModal']");
    await page.waitForTimeout(200);
    assert(!(await page.$(".kb-cat-row")), "окно настройки тематик не закрылось");

    const after = await catText();
    assert(/Как продавать/.test(after), "переименование встроенной тематики не применилось");
    assert(!/Продажи/.test(after), "старое название тематики осталось во вкладках");
    assert(/Съёмка дронами/.test(after), "своя тематика не появилась во вкладках");
    const docsAfter = await page.$$eval("#appContent .kb-doc-card", (els) => els.length);
    assert(docsAfter === docsBefore, `переименование увело документы: было ${docsBefore}, стало ${docsAfter}`);
  });

  // Последний пункт меню карточки («В архив») пропадал ДВУМЯ независимыми способами,
  // и оба выглядят одинаково — список просто обрывается на «Завершить», как будто
  // так и задумано:
  //   1) у карточки в нижней части экрана меню, падающее вниз, не помещается в окно
  //      (замер на окне 800: меню 584…818, пункт 778…812);
  //   2) у карточки, под которой есть соседняя, — карточка под курсором приподнята
  //      через transform, а transform создаёт стековый контекст, из которого меню с
  //      z-index:200 не может выйти: следующая по DOM карточка накрывает его нижние
  //      пункты, даже когда места в окне сколько угодно.
  // Первый случай чинится раскрытием вверх, второй — подъёмом самой карточки, и
  // проверять надо ОБА положения: правка одного не лечит другое.
  //
  // Меряем результат — «можно ли попасть в пункт» — через elementFromPoint: рамка
  // перекрытия чужим слоем не видит вовсе.
  await test("меню карточки: все пункты доступны и у края окна, и над соседней карточкой", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);

    const count = await page.evaluate(() => document.querySelectorAll("[data-deal-id]").length);
    assert(count >= 2, "на главной меньше двух карточек — случай «сосед снизу» не проверить");

    // "start" — карточка вверху, под ней остальные (перекрытие соседом);
    // "end"   — карточка прижата к нижнему краю (нехватка места в окне).
    for (const [where, idx] of [["start", 0], ["end", 1]]) {
      const id = await page.evaluate(({ w, i }) => {
        const els = [...document.querySelectorAll("[data-deal-id]")];
        const el = els[i] || els[0];
        el.scrollIntoView({ block: w });
        return el.getAttribute("data-deal-id");
      }, { w: where, i: idx });
      await page.waitForTimeout(150);

      // Кнопочный путь, а не app.toggleDealMenu(): позиционирование считается при
      // открытии, и клик вдобавок наводит курсор — без наведения карточка не имеет
      // transform, а значит и перекрытия, которое мы ловим, не возникает вовсе.
      await page.click(`[data-deal-id="${id}"] .deal-menu-btn`);
      await page.waitForTimeout(200);

      const items = await page.evaluate((v) => {
        const menu = document.getElementById("dcm-" + v);
        if (!menu) return null;
        return [...menu.querySelectorAll(".dcm-item")].map((b) => {
          const r = b.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            label: b.textContent.replace(/\s+/g, " ").trim(),
            out: r.bottom > window.innerHeight || r.top < 0,
            covered: !(hit && (hit === b || b.contains(hit))),
          };
        });
      }, id);

      assert(items && items.length >= 5, `меню карточки не открылось (${where})`);
      assert(
        items.some((i) => /архив/i.test(i.label)),
        `в меню нет пункта «В архив» (${where}): ` + items.map((i) => i.label).join(", ")
      );
      const bad = items
        .filter((i) => i.out || i.covered)
        .map((i) => `«${i.label}»${i.out ? " за краем окна" : ""}${i.covered ? " перекрыт" : ""}`);
      assertEqual(bad.length, 0, `пункты меню недоступны (карточка у края «${where}»): ` + bad.join(", "));
      await page.evaluate(() => window.app.closeDealMenu());
      await page.waitForTimeout(100);
    }
  });

  // Плитки KPI на главной выглядят одинаково — вид кликабельной даёт CSS по наличию
  // onclick, — но четыре из десяти (воронка, в работе, средний чек, прогноз) не вели
  // никуда: человек жал и ничего не происходило. Сторож требует, чтобы КАЖДАЯ плитка
  // что-то делала, и проверяет это результатом: после клика либо сменился раздел,
  // либо сменился активный фильтр сделок. Новую мёртвую плитку поймает сам.
  await test("главная: каждая KPI-плитка ведёт к своим сделкам или в раздел", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => { window.app.setCrmFilter("all"); window.app.go("home"); });
    await page.waitForTimeout(300);

    const tiles = await page.$$eval("#appContent .db-stat", (els) =>
      els.map((e, i) => ({
        i,
        label: (e.querySelector(".db-stat-label") || {}).textContent || "",
        clickable: e.hasAttribute("onclick"),
      }))
    );
    assert(tiles.length >= 8, "на главной меньше восьми KPI-плиток: " + tiles.length);
    const dead = tiles.filter((t) => !t.clickable).map((t) => `«${t.label.trim()}»`);
    assertEqual(dead.length, 0, "плитки выглядят кликабельными, но не ведут никуда: " + dead.join(", "));

    // Что человек видит после клика: сменился раздел, сменился подсвеченный фильтр
    // или страница уехала к списку сделок. Прокрутка — полноправный результат:
    // «Воронка» и «Прогноз» ведут к активным сделкам, а этот фильтр и так стоит по
    // умолчанию, поэтому единственное видимое действие у них — доводка до списка.
    const snapshot = () => page.evaluate(() => ({
      view: (document.querySelector("#appContent h1") || {}).textContent || "",
      active: (document.querySelector(".crm-home-funnel .funnel-stage.active h3") || {}).textContent || "",
      scroll: Math.round(window.scrollY),
    }));

    const stuck = [];
    for (const t of tiles) {
      await page.evaluate(() => { window.app.setCrmFilter("all"); window.app.go("home"); window.scrollTo(0, 0); });
      await page.waitForTimeout(200);
      const before = await snapshot();
      await page.$$eval("#appContent .db-stat", (els, i) => els[i].click(), t.i);
      // Прокрутка плавная — ждём, пока доедет.
      await page.waitForTimeout(600);
      const after = await snapshot();
      const moved = before.view !== after.view || before.active !== after.active || Math.abs(after.scroll - before.scroll) > 40;
      if (!moved) stuck.push(`«${t.label.trim()}»`);
    }
    assertEqual(stuck.length, 0, "клик по плитке ничего не меняет: " + stuck.join(", "));
    await page.evaluate(() => { window.app.setCrmFilter("all"); window.app.go("home"); });
  });


  // Порядок вкладок в «Финансах» — от повседневного к редкому. «Транзакции»
  // открываются по умолчанию, но кнопка стояла третьей: ряд читался как «выбрано
  // не то, что показано».
  await test("финансы: вкладки идут в порядке транзакции → задолженность → аналитика", async () => {
    /* СВОЁ окно: проверяем состояние ПО УМОЛЧАНИЮ, а общая страница набора к
       этому моменту уже походила по разделам — в частности, плитка «Долг
       клиентов» теперь открывает вкладку «Задолженность», и на общей странице
       активной оставалась она. Это верное поведение, просто не «по умолчанию». */
    const { context: ct, page: pt } = await bootLocal(browser, baseUrl,
      { width: 1280, height: 900, seedDemo: true });
    await pt.evaluate(() => window.app.go("global-finances"));
    await pt.waitForTimeout(400);
    const tabs = await pt.$$eval("#appContent .fin-subtab-bar .fin-subtab", (bs) =>
      // число операций рядом со словом (511) порядку вкладок не относится
      bs.map((b) => ({ label: b.firstChild.textContent.trim(), active: b.classList.contains("active") }))
    );
    await ct.close();
    assertEqual(
      tabs.map((t) => t.label).join(" → "),
      "Транзакции → Задолженность → Аналитика",
      "порядок вкладок в «Финансах» другой"
    );
    assertEqual(tabs[0].active, true, "по умолчанию подсвечена не первая вкладка — ряд снова врёт о том, что показано");
    /* Общую страницу набора оставляем там же, где её оставляла прежняя версия
       этого теста: следующие проверки идут по ней и рассчитывают на «Финансы».
       Набор делит одну страницу — уводя её в своё окно, порядок для соседей
       менять нельзя. */
    await page.evaluate(() => window.app.go("global-finances"));
    await page.waitForTimeout(250);
  });

  // Удаление сделки необратимо, а кнопка была серой с opacity .6 — тише «Отмены»
  // рядом. Меряем результат: цвет кнопки совпадает с опасным цветом темы.
  await test("модалка сделки: «Удалить сделку» помечена опасным цветом", async () => {
    const id = await dealId(page);
    assert(id, "нет сделок для проверки");
    await page.evaluate((v) => window.app.openDealModal(v), id);
    await page.waitForTimeout(300);

    const res = await page.evaluate(() => {
      const btn = [...document.querySelectorAll(".modal-box button")].find((b) => /Удалить сделку/.test(b.textContent));
      if (!btn) return null;
      const danger = getComputedStyle(document.documentElement).getPropertyValue("--text-danger").trim();
      const probe = document.createElement("span");
      probe.style.color = danger;
      document.body.appendChild(probe);
      const dangerRgb = getComputedStyle(probe).color;
      probe.remove();
      return { color: getComputedStyle(btn).color, dangerRgb, opacity: getComputedStyle(btn).opacity };
    });
    // Модалку закрываем ДО проверок: иначе упавший тест оставит её открытой, и
    // следующие начнут падать на перехваченных кликах — набор делит одну страницу.
    await page.evaluate(() => window.app.closeDealModal());
    await page.waitForTimeout(150);

    assert(res, "в модалке сделки нет кнопки «Удалить сделку»");
    assertEqual(res.color, res.dangerRgb, "кнопка удаления не опасного цвета");
    assert(Number(res.opacity) >= 0.9, `кнопка удаления приглушена (opacity ${res.opacity}) — снова тише «Отмены»`);
  });

  // Карточка сделки несла две кнопки-пилюли — «Открыть →» и следующий статус
  // («Сдать проект →» / «Завершено»). Владелец попросил убрать: карточка и так
  // кликабельна целиком. Важно проверить не только отсутствие кнопок, но и что
  // клик по карточке ВЕДЁТ в смету — раньше он лишь делал сделку активной, а в
  // смету уводила как раз убранная кнопка.
  await test("карточка сделки: без кнопок-пилюль, клик открывает смету", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);

    const pills = await page.evaluate(() => ({
      open: document.querySelectorAll(".deal-cards-grid .deal-open-btn").length,
      next: document.querySelectorAll(".deal-cards-grid .next-action-btn").length,
    }));
    assertEqual(pills.open, 0, "на карточке вернулась кнопка «Открыть →»");
    assertEqual(pills.next, 0, "на карточке вернулась кнопка следующего статуса");

    const card = await page.$(".deal-card");
    assert(card, "нет ни одной карточки сделки — проверять нечего");
    await card.click();
    await page.waitForTimeout(400);
    const opened = await page.evaluate(() => !!document.querySelector(".deal-layout"));
    assert(opened, "клик по карточке не открыл смету");
  });

  // Список сделок в «Смете» должен быть виден постоянно, без раскрытия по кнопке.
  // На узком экране места нет — там остаётся прежняя кнопка с выезжающей панелью.
  await test("«Смета»: список сделок открыт сбоку, на узком экране — кнопкой", async () => {
    await dismissStaleDialog(page);
    await page.setViewportSize({ width: 1600, height: 900 }); // колонка «Сделки» видна только шире 1440px (30.09.2026)
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(200);
    const card = await page.$(".deal-card");
    assert(card, "нет карточки сделки");
    await card.click();
    await page.waitForTimeout(400);

    const wide = await page.evaluate(() => {
      const rail = document.querySelector(".deal-rail");
      const sw = document.querySelector(".deal-switcher");
      return {
        rail: rail ? getComputedStyle(rail).display : "нет",
        btn: sw ? getComputedStyle(sw).display : "нет",
        items: document.querySelectorAll("#dealRailList .deal-switcher-item").length,
        search: !!document.getElementById("dealRailSearch"),
      };
    });
    assert(wide.rail !== "none" && wide.rail !== "нет", "на широком экране колонки сделок нет");
    assertEqual(wide.btn, "none", "на широком экране осталась кнопка-раскрывалка");
    assert(wide.items > 0, "колонка сделок пуста");
    assert(wide.search, "в колонке нет поля поиска");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const narrow = await page.evaluate(() => {
      const rail = document.querySelector(".deal-rail");
      const sw = document.querySelector(".deal-switcher");
      return {
        rail: rail ? getComputedStyle(rail).display : "нет",
        btn: sw ? getComputedStyle(sw).display : "нет",
        sideScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assertEqual(narrow.rail, "none", "на телефоне колонка сделок должна прятаться");
    assert(narrow.btn !== "none" && narrow.btn !== "нет", "на телефоне пропала кнопка выбора сделки");
    assert(narrow.sideScroll <= 1, "на телефоне появилась прокрутка вбок: " + narrow.sideScroll + "px");

    await page.setViewportSize({ width: 1280, height: 900 });
  });

  // «Дальше: …» в шапке сделки (сборка 504): одно нажатие переводит сделку на
  // следующий этап и сразу показывает новый шаг; на «Брифе» кнопка ведёт во
  // вкладку КП, а этап не трогает (КП ещё не отправлено).
  await test("сделка: кнопка «Дальше» в шапке переводит этап, на «Брифе» открывает КП", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);
    const card = await page.$(".deal-card");
    assert(card, "нет ни одной сделки на главной");
    await card.click();
    await page.waitForTimeout(500);
    const стат = () => page.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").project?.crmStatus);

    await page.evaluate(() => window.app.updateProject("crmStatus", "Бриф"));
    await page.waitForTimeout(400);
    let txt = await page.$eval(".deal-next-step", (e) => e.textContent.trim());
    assert(/Отправить КП/.test(txt), "на «Брифе» кнопка должна звать отправить КП: " + txt);
    await page.click(".deal-next-step");
    await page.waitForTimeout(500);
    assertEqual(await стат(), "Бриф", "кнопка на «Брифе» не должна сама ставить «КП отправлено»");
    assert(await page.$(".deal-tab.active") && /КП/.test(await page.$eval(".deal-tab.active", (e) => e.textContent)),
      "на «Брифе» кнопка должна открыть вкладку КП");

    await page.evaluate(() => window.app.updateProject("crmStatus", "Договор"));
    await page.waitForTimeout(400);
    await page.click(".deal-next-step");
    await page.waitForTimeout(500);
    assertEqual(await стат(), "Предоплата", "«Получить предоплату» должна перевести сделку на «Предоплату»");
    txt = await page.$eval(".deal-next-step", (e) => e.textContent.trim());
    assert(/Начать работу/.test(txt), "после перехода кнопка должна показать следующий шаг: " + txt);

    await page.evaluate(() => window.app.updateProject("crmStatus", "Завершённые"));
    await page.waitForTimeout(400);
    assert(!(await page.$(".deal-next-step")), "у завершённой сделки кнопки «Дальше» быть не должно");
    // Вернуть сделку в воронку: следующие тесты ищут её на главной.
    await page.evaluate(() => window.app.updateProject("crmStatus", "КП отправлено"));
    await page.waitForTimeout(300);
    await dismissStaleDialog(page);
  });

  // Телефон (сборка 505): у разделов из «Разделов» над карточкой строка «‹ Разделы»
  // (снова открывает лист), у настроек — «‹ Назад»; в шапке сделки вместо строки
  // этапов — плашка текущего этапа, этап меняется листом.
  await test("телефон: «‹ Разделы» над разделом и этап сделки плашкой с листом", async () => {
    await dismissStaleDialog(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.app.go("contracts"));
    await page.waitForTimeout(400);
    const lbl = await page.$eval(".sec-back", (e) => e.textContent.trim());
    assertEqual(lbl, "Разделы", "у «Договоров» над карточкой должна стоять «‹ Разделы»");
    await page.click(".sec-back");
    await page.waitForTimeout(400);
    assert(await page.$(".mobile-nav-sheet"), "«‹ Разделы» должна открыть лист разделов");
    await page.evaluate(() => window.app.closeMobileSheet());
    await page.evaluate(() => { window.app.go("clients"); window.app.go("settings"); });
    await page.waitForTimeout(400);
    assertEqual(await page.$eval(".sec-back", (e) => e.textContent.trim()), "Назад", "у настроек — «‹ Назад»");
    await page.click(".sec-back");
    await page.waitForTimeout(400);
    assert(/Клиенты/.test(await page.$eval(".section-title h1", (e) => e.textContent)), "«Назад» из настроек должна вернуть в «Клиентов»");

    // Сделку открываем как соседние тесты — с главной на ширине компьютера,
    // и только потом сужаем экран (иначе на главной телефона первой оказывается
    // другая сделка, и следующий тест журнала получает чужую запись о смете).
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(300);
    await page.click(".deal-card");
    await page.waitForTimeout(500);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    assert(!(await page.isVisible(".deal-stage-progress")), "на телефоне строки этапов быть не должно");
    assert(await page.isVisible(".deal-stage-chip"), "на телефоне нужна плашка этапа");
    await page.click(".deal-stage-chip");
    await page.waitForTimeout(400);
    const items = await page.$$(".stage-sheet-item");
    assert(items.length >= 11, "в листе все этапы и «В архив»: " + items.length);
    await items[3].click();
    await page.waitForTimeout(500);
    assert(!(await page.$(".mobile-nav-sheet")), "выбор этапа закрывает лист");
    assert(/Согласование/.test(await page.$eval(".deal-stage-chip", (e) => e.textContent)), "плашка показывает новый этап");
    await page.evaluate(() => window.app.updateProject("crmStatus", "КП отправлено"));
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert(!(await page.isVisible(".sec-back")), "на компьютере строки «‹ Разделы» нет");
    await dismissStaleDialog(page);
  });

  // Вкладка «Договор» в сделке: выбор шаблона на месте, договор сразу привязан к
  // сделке и клиенту. Раньше связку выставляли двумя селектами вручную, а до тех
  // пор «Подставить из сделки» не находило данных.
  await test("сделка: вкладка «Договор» заводит договор, привязанный к сделке", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);
    const card = await page.$(".deal-card");
    assert(card, "нет карточки сделки");
    await card.click();
    await page.waitForTimeout(400);

    const dealId = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (s.project && s.project.id) || s.activeProjectId || "";
    });
    assert(dealId, "не удалось определить открытую сделку");

    await page.evaluate(() => window.app.setDealView("contract"));
    await page.waitForTimeout(350);
    const tpls = await page.$$eval(".tpl-card", (els) => els.length);
    assert(tpls > 0, "на вкладке «Договор» нет ни одного шаблона");

    await page.click(".tpl-card");
    await page.waitForTimeout(600);

    const made = await page.evaluate((id) => {
      const s = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (s.contracts || [])[0];
      return c ? { dealId: c.dealId, hasBody: (c.body || "").length > 200, view: s.view, editing: !!s.contractEditId } : null;
    }, dealId);
    assert(made, "договор не создан");
    assert(made.dealId === dealId, "договор не привязан к сделке: " + made.dealId + " ≠ " + dealId);
    assert(made.hasBody, "тело договора пустое — шаблон не скопировался");
    assert(made.view === "contracts" && made.editing, "после создания не открылся редактор договора");

    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(200);
  });

  // ── Договор: мастер по полям, нумерация, статус подписания ────────────────

  // Номер — юридический реквизит: два документа с одним номером это ошибка в
  // бумагах. Считаем по МАКСИМУМУ выданных, а не по количеству договоров, иначе
  // после удаления среднего следующий номер повторит уже существующий.
  await test("договоры: номер не повторяется после удаления договора из середины", async () => {
    await dismissStaleDialog(page);
    const nums = await page.evaluate(() => {
      // Заводим три договора подряд и удаляем средний.
      window.app.go("contracts");
      window.app.createBlankContract();
      window.app.createBlankContract();
      window.app.createBlankContract();
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const three = (raw.contracts || []).slice(0, 3).map((c) => c.number);
      // unshift → [новейший, средний, старейший]; удаляем средний.
      const midId = (raw.contracts || [])[1].id;
      window.app.deleteContract(midId);
      const next = window.app.nextContractNumber();
      return { three, next };
    });

    const uniq = new Set(nums.three);
    assertEqual(uniq.size, 3, "три подряд созданных договора получили не три разных номера: " + nums.three.join(", "));
    assert(
      !nums.three.includes(nums.next),
      "следующий номер " + nums.next + " повторяет уже выданный (" + nums.three.join(", ") + ") — счёт идёт по количеству, а не по максимуму"
    );
  });

  // «{{срок}}» в отрыве от текста не значит ничего — мастер показывает фразу
  // вокруг токена. Но только СВОЮ строку: соседний пункт договора про другое.
  await test("договоры: подсказка мастера берёт фразу вокруг поля и не залезает в соседнюю строку", async () => {
    const ctx = await page.evaluate(() => {
      const body = "1.1. Первый пункт про совсем другое.\n2.1. Результат передаётся в срок до {{срок}} с момента подписания.\n3.1. Третий пункт.";
      return window.app.contractVarContext(body, "срок");
    });
    assert(ctx, "контекст поля не найден вовсе");
    assert(/Результат передаётся в срок до/.test(ctx.before), "перед полем не видно фразы: «" + ctx.before + "»");
    assert(/с момента подписания/.test(ctx.after), "после поля не видно фразы: «" + ctx.after + "»");
    assert(!/Первый пункт/.test(ctx.before), "подсказка затащила предыдущую строку договора: «" + ctx.before + "»");
    assert(!/Третий пункт/.test(ctx.after), "подсказка затащила следующую строку договора: «" + ctx.after + "»");
  });

  await test("договоры: мастер заполняет поле по Enter и сам переходит к следующему", async () => {
    await dismissStaleDialog(page);
    const start = await page.evaluate(() => {
      window.app.go("contracts");
      window.app.createContractFromTemplate("tpl_release");
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || [])[0];
      /* Свой текст с тремя полями: в шаблоне после автоподстановки при
         создании их может остаться ровно два, и мастер закроется раньше, чем
         тест проверит возврат фокуса — падение было бы про шаблон, а не про
         мастер. */
      window.app.updateContractField(c.id, "body",
        "1.1. Первое: {{поле раз}}.\n2.1. Второе: {{поле два}}.\n3.1. Третье: {{поле три}}.");
      window.app.openContractEdit(c.id);
      window.app.startContractWizard(0);
      const raw2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c2 = (raw2.contracts || []).find((x) => x.id === c.id);
      return { id: c.id, vars: window.app.contractVars(c2.body) };
    });
    assert(start.vars.length >= 2, "в шаблоне меньше двух полей — на нём мастер не проверить");
    await page.waitForTimeout(250);

    const input = await page.$("#contractWizardInput");
    assert(input, "мастер не показал поле ввода");
    const firstLabel = await page.$eval("#contractWizardInput", (el) => el.getAttribute("aria-label") || "");
    assert(firstLabel.includes(start.vars[0]), "мастер начал не с первого поля: " + firstLabel);

    await input.type("Проверочное значение");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);

    const after = await page.evaluate((id) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => x.id === id);
      const el = document.getElementById("contractWizardInput");
      return {
        left: window.app.contractVars(c.body),
        body: c.body,
        label: el ? el.getAttribute("aria-label") || "" : ""
      };
    }, start.id);

    assert(!after.left.includes(start.vars[0]), "заполненное поле осталось в списке незаполненных");
    assert(after.body.includes("Проверочное значение"), "значение не подставилось в текст договора");
    assert(after.label.includes(start.vars[1]), "мастер не перешёл ко второму полю, показывает: " + after.label);

    // Фокус проверяем на КНОПОЧНОМ пути, а не на Enter. render() умеет сам вернуть
    // фокус по id, но только если в фокусе был input/textarea/select — при нажатии
    // Enter это так, и проверка через Enter проходила бы даже с вырезанным
    // возвратом фокуса (проверено). При клике по «Дальше» в фокусе кнопка,
    // восстановления не происходит, и работает только код мастера.
    await page.type("#contractWizardInput", "Второе значение");
    await page.click('button.primary[onclick*="contractWizardSubmit"]');
    await page.waitForTimeout(400);
    const focused = await page.evaluate(() => {
      const el = document.getElementById("contractWizardInput");
      return !!el && document.activeElement === el;
    });
    assert(focused, "после кнопки «Дальше» фокус не вернулся в поле ввода — набирать следующее значение придётся с мышкой");
  });

  await test("договоры: «Пропустить» не заполняет поле и идёт по кругу", async () => {
    const res = await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => window.app.contractVars(x.body).length >= 2);
      if (!c) return null;
      window.app.openContractEdit(c.id);
      window.app.startContractWizard(0);
      const vars = window.app.contractVars(c.body);
      window.app.contractWizardSkip();
      const el = document.getElementById("contractWizardInput");
      const afterSkip = el ? el.getAttribute("aria-label") || "" : "";
      const raw2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c2 = (raw2.contracts || []).find((x) => x.id === c.id);
      return { vars, afterSkip, stillThere: window.app.contractVars(c2.body) };
    });
    assert(res, "не нашлось договора с двумя незаполненными полями");
    assert(res.afterSkip.includes(res.vars[1]), "после «Пропустить» мастер не перешёл ко второму полю: " + res.afterSkip);
    assert(res.stillThere.includes(res.vars[0]), "«Пропустить» удалило поле из договора — оно должно остаться незаполненным");
  });

  // Ради этого договоры и живут в CRM: воронка не должна врать. Но синхронизация
  // только вперёд — подписанный договор не откатывает сделку, уехавшую дальше.
  await test("договоры: статус «На подписи» двигает сделку на этап «Договор», но только вперёд", async () => {
    await dismissStaleDialog(page);
    const id = await dealId(page);
    assert(id, "нет сделки для проверки");

    // Этап меняем штатной функцией, а не правкой localStorage: статус сделки живёт
    // сразу в трёх местах (top-level, snapshot, state.project активной сделки), и
    // подмена одного из них проверяла бы не то поведение, а живучесть подмены.
    const cid = await page.evaluate((dealIdArg) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || [])[0];
      window.app.updateContractField(c.id, "dealId", dealIdArg);
      window.app.setKanbanStatus("crm", dealIdArg, "Лид");
      return c.id;
    }, id);
    await page.waitForTimeout(200);

    const moved = await page.evaluate((args) => {
      window.app.setContractStatus(args.cid, "sent");
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const d = (raw.savedProjects || []).find((p) => p.id === args.did);
      return d ? d.crmStatus : "";
    }, { cid, did: id });
    assertEqual(moved, "Договор", "сделка не переехала на этап «Договор» при отправке договора на подпись");

    await page.evaluate((args) => window.app.setKanbanStatus("crm", args.did, "В работе"), { did: id });
    await page.waitForTimeout(200);

    const kept = await page.evaluate((args) => {
      window.app.setContractStatus(args.cid, "signed");
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const d = (raw.savedProjects || []).find((p) => p.id === args.did);
      return d ? d.crmStatus : "";
    }, { cid, did: id });
    assertEqual(kept, "В работе", "подписание договора откатило сделку назад с «В работе» — синхронизация обязана быть только вперёд");
  });

  /* Договор без dealId существует, но на вкладку своей сделки не попадал, и человек
     видел только список шаблонов — будто договора нет вовсе. Такие заводит «Пустой
     договор» (привязку не ставит) и, до v221, кнопка «Договор» на карточке сделки. */
  await test("сделка: договор без привязки виден на вкладке и привязывается одной кнопкой", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => {
      window.app.go("contracts");
      window.app.closeContractEdit();
      window.app.createBlankContract();
    });
    await page.waitForTimeout(300);

    const orphanId = await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => !x.dealId);
      return c ? c.id : "";
    });
    assert(orphanId, "не удалось завести договор без привязки");

    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);
    const card = await page.$(".deal-card");
    assert(card, "нет карточки сделки");
    await card.click();
    await page.waitForTimeout(400);
    await page.evaluate(() => window.app.setDealView("contract"));
    await page.waitForTimeout(400);

    const did = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (s.project && s.project.id) || s.activeProjectId || "";
    });
    assert(did, "не удалось определить открытую сделку");

    const btn = await page.$(`[onclick*="linkContractToDeal('${orphanId}')"]`);
    assert(btn, "договор без привязки не показан на вкладке «Договор» — человек снова увидит только шаблоны");

    await btn.click();
    await page.waitForTimeout(500);

    const after = await page.evaluate((args) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => x.id === args.cid);
      return { dealId: c ? c.dealId : "", clientId: c ? c.clientId : "" };
    }, { cid: orphanId });
    assertEqual(after.dealId, did, "кнопка не привязала договор к сделке");

    // После привязки договор обязан появиться уже как «свой», а не остаться в
    // списке ничьих — иначе кнопка выглядит сработавшей вхолостую.
    const stillOrphan = await page.$(`[onclick*="linkContractToDeal('${orphanId}')"]`);
    assert(!stillOrphan, "привязанный договор остался в списке «без привязки»");

    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(200);
  });

  /* Печать и копирование — это момент отправки клиенту. Редактор пишет «9 полей
     не заполнено», но уйти документу это не мешало: в PDF попадало буквальное
     «{{срок}}». Спрашиваем один раз и называем поля поимённо. */
  await test("договоры: печать с незаполненными полями сначала переспрашивает", async () => {
    await dismissStaleDialog(page);
    const id = await page.evaluate(() => {
      window.app.go("contracts");
      window.app.closeContractEdit();
      window.app.createContractFromTemplate("tpl_release");
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || [])[0];
      window.app.openContractEdit(c.id);
      return c.id;
    });
    await page.waitForTimeout(350);

    const left = await page.evaluate((cid) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => x.id === cid);
      return window.app.contractVars(c.body);
    }, id);
    assert(left.length > 0, "в договоре из шаблона не осталось незаполненных полей — проверять нечего");

    // Печать не должна открыть окно, пока на вопрос не ответили.
    let popupOpened = false;
    const onPopup = () => { popupOpened = true; };
    page.on("popup", onPopup);
    await page.evaluate((cid) => window.app.printContract(cid), id);
    await page.waitForTimeout(400);

    const dialog = await page.$(".confirm-dialog-overlay");
    assert(dialog, "печать не переспросила про незаполненные поля — договор уйдёт клиенту с {{токенами}}");

    const msg = await page.$eval(".confirm-dialog-msg", (el) => el.textContent || "");
    assert(msg.includes(left[0]),
      `в вопросе не названы сами поля (искали «${left[0]}»): ${msg.slice(0, 90)}`);

    // «Вернуться и заполнить» — печати не происходит.
    const cancel = await page.$(".confirm-dialog-overlay button:not(.primary):not(.danger)");
    assert(cancel, "в диалоге нет кнопки отказа");
    await cancel.click();
    await page.waitForTimeout(300);
    assert(!popupOpened, "договор ушёл в печать, хотя нажали «Вернуться и заполнить»");
    page.off("popup", onPopup);

    // А когда полей не осталось — вопроса быть не должно.
    await page.evaluate((cid) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => x.id === cid);
      window.app.contractVars(c.body).forEach((v) => window.app.fillContractVar(cid, v, "значение"));
    }, id);
    await page.waitForTimeout(400);
    const stillLeft = await page.evaluate((cid) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || []).find((x) => x.id === cid);
      return window.app.contractVars(c.body).length;
    }, id);
    assertEqual(stillLeft, 0, "не удалось заполнить все поля для проверки «вопроса быть не должно»");

    await page.evaluate((cid) => window.app.copyContractText(cid), id);
    await page.waitForTimeout(300);
    const dialog2 = await page.$(".confirm-dialog-overlay");
    assert(!dialog2, "у заполненного договора копирование всё равно переспрашивает — лишний шаг на каждом отправлении");

    await page.evaluate(() => window.app.closeContractEdit());
  });

  /* Список сделок слева — список ВЫБОРА: по нему переключаются между сделками.
     Статус-пилюля на краю строки читается как кнопка (тот же разбор, что при
     выборе клиента в мастере), а различают сделки по деньгам и сроку. */
  await test("«Смета»: в списке сделок нет статус-пилюли, зато видна сумма", async () => {
    await dismissStaleDialog(page);
    await page.setViewportSize({ width: 1500, height: 950 });
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);
    const card = await page.$(".deal-card");
    assert(card, "нет карточки сделки");
    await card.click();
    await page.waitForTimeout(500);

    const rail = await page.evaluate(() => {
      const r = document.querySelector(".deal-rail");
      if (!r) return null;
      const item = r.querySelector(".deal-switcher-item");
      return {
        width: Math.round(r.getBoundingClientRect().width),
        pills: r.querySelectorAll(".status-pill").length,
        hasStageDot: !!(item && item.querySelector(".deal-switcher-item-stage i")),
        hasSum: !!(item && item.querySelector(".deal-switcher-item-sum")),
        items: r.querySelectorAll(".deal-switcher-item").length
      };
    });
    assert(rail, "колонка со сделками не отрисовалась на широком экране");
    assert(rail.items > 0, "в колонке нет ни одной сделки");
    assertEqual(rail.pills, 0, "в списке сделок вернулась статус-пилюля — она читается как кнопка");
    assert(rail.hasStageDot, "этап сделки не показан точкой цвета");
    assert(rail.hasSum, "в строке сделки не показана сумма — по ней сделки и различают");
    assert(rail.width >= 268, "колонка уже 268px — названия и клиент снова слипнутся: " + rail.width);

    await page.setViewportSize({ width: 1000, height: 820 });
  });

  /* Вкладка «КП»: в шапке только действия с готовым документом. Выгрузка в Excel
     отдаёт СМЕТУ, а не КП, и ей место в разделе «Смета»; «Сгенерировать с ИИ»
     заполняет три поля ниже, а не делает документ. */
  await test("КП: в шапке только документные действия, Excel и ИИ убраны оттуда", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => { window.app.go("deal"); window.app.setDealView("proposal"); });
    await page.waitForTimeout(700);

    const res = await page.evaluate(() => {
      const bar = document.querySelector(".section-title .toolbar");
      const btns = bar ? [...bar.querySelectorAll("button")] : [];
      const ai = document.getElementById("aiProposalBtn");
      return {
        labels: btns.map((b) => (b.textContent || "").replace(/\s+/g, " ").trim()),
        primary: btns.filter((b) => b.classList.contains("primary")).length,
        xlsxInBar: bar ? bar.querySelectorAll(".xlsx-icon-btn").length : -1,
        aiExists: !!ai,
        aiInBar: !!(ai && bar && bar.contains(ai))
      };
    });

    assertEqual(res.xlsxInBar, 0, "выгрузка в Excel вернулась в шапку КП — она отдаёт смету, а не КП");
    assert(res.aiExists, "кнопка «Сгенерировать с ИИ» пропала вовсе");
    assert(!res.aiInBar, "кнопка ИИ снова в шапке — там она читается как действие с документом");
    assertEqual(res.primary, 1,
      "в шапке КП должна быть ровно одна главная кнопка, иначе они спорят: " + res.labels.join(" | "));
    assert(res.labels.length <= 3, "в шапке КП снова больше трёх кнопок: " + res.labels.join(" | "));
  });

  /* Простое ПЕРЕКЛЮЧЕНИЕ между сделками не должно считаться правкой.
     flushActiveProjectToSaved() вызывается и при переключении (сбрасывает туда
     предыдущую сделку) и раньше безусловно ставил новый updatedAt. Список
     отсортирован по updatedAt внутри этапа — и только что закрытая сделка
     прыгала наверх своей группы: карточки перетасовывались от клика, ничего не
     изменившего. Побочно врала подпись «изменён»: она показывала дату, когда
     сделку всего лишь открыли посмотреть. */
  await test("список сделок не перетасовывается от простого переключения", async () => {
    await dismissStaleDialog(page);
    /* Нужны ДВЕ сделки: сброс предыдущей происходит только при настоящем
       переключении. Открытие уже активной сделки уходит в раннюю ветку
       loadSavedProject и ничего не сбрасывает — на одной сделке проверка была бы
       зелёной и со сломанным кодом (проверено). */
    const ids = await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const first = (raw.savedProjects || [])[0];
      if (!first) return null;
      window.app.duplicateSavedProject(first.id);
      const after = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const other = (after.savedProjects || []).find((p) => p.id !== first.id);
      return other ? { a: first.id, b: other.id } : null;
    });
    assert(ids, "не удалось получить две сделки для переключения");
    await page.waitForTimeout(400);

    // Прогрев: один круг переключений, чтобы нормализация домигрировала снимки.
    // Первая активация меняет сделку по-настоящему, и это законно.
    await page.evaluate((x) => window.app.openDeal(x.a), ids);
    await page.waitForTimeout(450);
    await page.evaluate((x) => window.app.openDeal(x.b), ids);
    await page.waitForTimeout(450);
    await page.evaluate((x) => window.app.openDeal(x.a), ids);
    await page.waitForTimeout(450);

    const before = await page.evaluate((x) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const p = (raw.savedProjects || []).find((y) => y.id === x.a);
      return p ? p.updatedAt : null;
    }, ids);
    assert(before, "сделка А пропала из списка");

    // Уходим на другую сделку — здесь и сбрасывается предыдущая (А).
    await page.evaluate((x) => window.app.openDeal(x.b), ids);
    await page.waitForTimeout(600);

    const after = await page.evaluate((x) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const p = (raw.savedProjects || []).find((y) => y.id === x.a);
      return p ? p.updatedAt : null;
    }, ids);

    assertEqual(after, before,
      "переключение на другую сделку поменяло «изменён» у предыдущей — список пересортируется, и карточки прыгают под курсором");
  });

  /* Наведение на сделку обязано давать видимый отклик. Дважды ломалось одинаково:
     у состояния (.active / .current) и у :hover одинаковая специфичность, а
     состояние объявлено ПОЗЖЕ — и открытая сделка переставала отзываться на
     курсор. В колонке «Сметы» было хуже: :hover красил строку в var(--panel2),
     а сама колонка уже этого цвета — подсветки не было ни у одной строки. */
  await test("сделка подсвечивается под курсором — и в списке, и в колонке «Сметы»", async () => {
    await dismissStaleDialog(page);
    await page.setViewportSize({ width: 1500, height: 950 });

    // Замер: стиль в покое против стиля под курсором. Сравниваем то, что видно
    // глазом — фон, сдвиг и тень; изменения хотя бы в одном достаточно.
    //
    // Фон читается ДВУМЯ свойствами. Тинт наведения может лежать слоем
    // background-image поверх заливки карточки (так сделано в колонке «Сметы»:
    // строка обязана остаться карточкой и под курсором), и тогда background-color
    // не меняется вовсе. Мерить только его — мерить способ, а не результат: замер
    // отчитается «подсветки нет» при полностью рабочей подсветке.
    const snap = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, img: cs.backgroundImage, bd: cs.borderColor, tr: cs.transform, sh: cs.boxShadow };
    }, sel);
    const changed = (a, b) => a && b &&
      (a.bg !== b.bg || a.img !== b.img || a.bd !== b.bd || a.tr !== b.tr || a.sh !== b.sh);

    /* Набор делит одну страницу: при падении посреди теста режим списка и узкий
       вьюпорт достались бы следующему тесту, и он упал бы «нет карточки сделки»
       уже не по своей вине. Возврат — только через finally. */
    try {
      // 1. Список сделок на главной (строка открытой сделки — та самая ловушка).
      await page.evaluate(() => { window.app.go("home"); window.app.setCrmView("list"); });
      await page.waitForTimeout(450);
      const rowSel = ".deal-list-row";
      const rowRest = await snap(rowSel);
      if (rowRest) {
        const row = await page.$(rowSel);
        await row.hover();
        await page.waitForTimeout(250);
        const rowHov = await snap(rowSel);
        assert(changed(rowRest, rowHov),
          `строка сделки не меняется под курсором: было ${JSON.stringify(rowRest)}, стало ${JSON.stringify(rowHov)}`);
      }

      // 2. Колонка сделок в «Смете».
      await page.evaluate(() => { window.app.go("deal"); window.app.setDealView("estimate"); });
      await page.waitForTimeout(550);
      const itemSel = ".deal-switcher-item";
      const itemRest = await snap(itemSel);
      assert(itemRest, "колонка сделок не отрисовалась — проверять нечего");
      const item = await page.$(itemSel);
      await item.hover();
      await page.waitForTimeout(250);
      const itemHov = await snap(itemSel);
      assert(changed(itemRest, itemHov),
        `строка в колонке «Сметы» не меняется под курсором: было ${JSON.stringify(itemRest)}, стало ${JSON.stringify(itemHov)}`);
    } finally {
      await page.evaluate(() => { window.app.setCrmView("grid"); window.app.go("home"); });
      await page.setViewportSize({ width: 1000, height: 820 });
      await page.waitForTimeout(200);
    }
  });

  /* В строке каталога было четыре неразличимые иконки подряд, последняя — скрытие
     позиции. На экране это два десятка деструктивных кнопок вплотную к безобидным,
     а что делает иконка, узнавалось только наведением — которого на телефоне нет.
     Редкие действия уехали под «⋯» с подписями. */
  await test("каталог: в строке нет деструктивных иконок, редкое — в подписанном меню", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(600);

    const row = await page.evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
      const icons = [...document.querySelectorAll("#appContent button")]
        .filter(vis).filter((b) => !(b.textContent || "").trim());
      return {
        danger: icons.filter((b) => /danger/.test((b.className || "") + "")).length,
        perRow: document.querySelectorAll(".item .catalog-action-btn").length,
        rows: document.querySelectorAll(".item").length
      };
    });
    assertEqual(row.danger, 0,
      "в каталоге снова деструктивные кнопки-иконки в ряду одинаковых — промах стоит скрытой позиции");
    assert(row.rows > 0, "каталог пуст, проверять нечего");
    const perItem = row.perRow / row.rows;
    assert(perItem <= 3.01, `в строке каталога снова ${perItem.toFixed(1)} иконок — было четыре, стало тесно`);

    // Меню: пункты обязаны быть ПОДПИСАНЫ, иначе смысла в переносе нет.
    const btn = await page.$('[onclick*="toggleDealMenu(\'cat-"]');
    assert(btn, "в строке каталога нет кнопки «Ещё действия»");
    await btn.click();
    await page.waitForTimeout(300);
    const items = await page.evaluate(() => {
      const m = [...document.querySelectorAll(".deal-ctx-menu")].find((x) => x.style.display === "block");
      return m ? [...m.querySelectorAll(".dcm-item")].map((i) => (i.textContent || "").replace(/\s+/g, " ").trim()) : null;
    });
    assert(items && items.length >= 2, "меню позиции не открылось или пусто");
    assert(items.every((t) => t.length > 3), "в меню есть пункт без подписи: " + JSON.stringify(items));
    assert(items.some((t) => /Скрыть/.test(t)), "«Скрыть из каталога» не переехало в меню: " + JSON.stringify(items));

    // Закрытие по клику вне — общий механизм, свой бы стал вторым таким же.
    await page.mouse.click(5, 5);
    await page.waitForTimeout(250);
    const closed = await page.evaluate(() =>
      ![...document.querySelectorAll(".deal-ctx-menu")].some((x) => x.style.display === "block"));
    assert(closed, "меню позиции не закрывается кликом мимо");
  });

  /* Выгрузку сметы в Excel владелец не нашёл после того, как её убрали с вкладки
     «КП». Причина: единственная кнопка раздела «Смета» стояла в шапке под
     `inDeal ? "" : …` — то есть показывалась, только когда смету открывают
     ОТДЕЛЬНО от сделки. Внутри сделки, где с ней и работают, кнопки не было
     вовсе, и живой оставалась лишь копия на «КП». Проверяем главный путь. */
  await test("смета: выгрузка в Excel доступна внутри сделки и не задвоена", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("home"));
    await page.waitForTimeout(250);
    const card = await page.$(".deal-card");
    assert(card, "нет карточки сделки");
    await card.click();
    await page.waitForTimeout(400);

    await page.evaluate(() => window.app.setDealView("estimate"));
    await page.waitForTimeout(500);

    /* Выгрузка переехала из панели сметы в меню «⋮» шапки (просьба владельца
       13.08). Держать её в панели было нельзя по той же причине, по которой она
       там когда-то появилась: панель рисуется только когда в смете есть позиции
       по этапам, поэтому у сделки с бюджетом «одним числом» кнопки не было вовсе.

       Проверяемое свойство прежнее и главное: выгрузка ДОСТИЖИМА изнутри сделки и
       на экране ровно одна. Где именно она лежит — тест не диктует. */
    const inDeal = await page.evaluate(() => {
      const btn = document.querySelector(".deal-tabs-menu .deal-menu-btn");
      if (btn) btn.click();
      const btns = [...document.querySelectorAll('[onclick*="exportXlsx"]')];
      const vis = btns.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 2 && r.height > 2;
      });
      return { total: btns.length, visible: vis.length,
        label: vis.length ? (vis[0].textContent || "").replace(/\s+/g, " ").trim() : "" };
    });
    assert(inDeal.visible >= 1,
      "внутри сделки выгрузки в Excel не найти — за ней придётся уходить в другой раздел");
    assertEqual(inDeal.total, 1, "на экране сделки больше одной кнопки выгрузки");
    assert(inDeal.label.length > 0,
      "кнопка выгрузки без текстовой подписи — иконку среди подписанных пунктов не находят глазами");

    // Смета «одним числом» — тот самый случай, ради которого кнопка и переехала:
    // панели там нет, а выгрузка должна остаться доступной.
    const budgetOnly = await page.evaluate(() => {
      const btn = document.querySelector(".deal-tabs-menu .deal-menu-btn");
      if (btn) btn.click();
      return document.querySelectorAll('[onclick*="exportXlsx"]').length;
    });
    assertEqual(budgetOnly, 1, "выгрузка пропала из меню шапки");

    // На вкладке «КП» её быть не должно: она выгружает смету, а не КП. Меню шапки
    // живёт на всех вкладках, поэтому считаем только то, что вне него.
    await page.evaluate(() => window.app.setDealView("proposal"));
    await page.waitForTimeout(400);
    const inKp = await page.evaluate(() =>
      [...document.querySelectorAll('[onclick*="exportXlsx"]')]
        .filter((b) => !b.closest(".deal-tabs-menu")).length);
    assertEqual(inKp, 0, "выгрузка сметы вернулась на вкладку КП");
  });

  /* Договор печатался голым текстом в Arial — без логотипа, названия агентства и
     единого реквизита, тогда как КП уходило клиенту оформленным. Два документа
     одной студии выглядели как из разных контор. Бланк теперь общий. */
  await test("договор печатается на фирменном бланке: шапка, номер и реквизиты", async () => {
    await dismissStaleDialog(page);

    // Реквизиты компании — без них печатать в бланке нечего.
    await page.evaluate(() => { window.app.go("settings"); window.app._setSettingsTab("company"); });
    await page.waitForTimeout(600);
    const innSet = await page.evaluate(() => {
      const set = (key, val) => {
        const el = document.querySelector(`[data-scope="company"][data-key="${key}"]`);
        if (!el) return false;
        el.value = val;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      };
      return {
        ok: set("name", "Студия Пример") && set("inn", "590000000000") && set("address", "г. Пермь, ул. Примерная, 1"),
        scoped: document.querySelectorAll('[data-scope="company"]').length,
        view: (JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}")).view
      };
    });
    assert(innSet.ok, `не нашлись поля реквизитов компании: полей scope=company ${innSet.scoped}, вьюха «${innSet.view}»`);

    // Логотип студии. Раньше он подставлялся сам — но подставлялся логотип СЕРВИСА
    // (logo-icon.svg стоял значением по умолчанию), и тест на самом деле проверял,
    // что в договоре студии печатается чужая эмблема. Теперь логотип свой, как у
    // живого агентства: прозрачный PNG вместо картинки — нам важен факт вставки.
    await page.evaluate(() => window.app.updateCompany("logoUrl",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="));
    await page.waitForTimeout(400);

    // Договор со всеми заполненными полями — иначе печать переспросит.
    const cid = await page.evaluate(() => {
      window.app.go("contracts");
      window.app.closeContractEdit();
      window.app.createContractFromTemplate("tpl_release");
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const c = (raw.contracts || [])[0];
      window.app.contractVars(c.body).forEach((v) => window.app.fillContractVar(c.id, v, "значение"));
      return c.id;
    });
    await page.waitForTimeout(500);

    const [popup] = await Promise.all([
      page.waitForEvent("popup", { timeout: 15000 }),
      page.evaluate((id) => window.app.printContract(id), cid)
    ]);
    await popup.waitForLoadState("domcontentloaded").catch(() => {});
    await popup.waitForTimeout(500);

    const doc = await popup.evaluate(() => ({
      brand: !!document.querySelector(".proposal-brand"),
      brandName: (document.querySelector(".proposal-brand h1") || {}).textContent || "",
      logo: !!document.querySelector(".proposal-brand img"),
      hasBase: !!document.querySelector("base"),
      num: (document.querySelector(".doc-num") || {}).textContent || "",
      body: (document.querySelector(".doc-body") || {}).textContent || "",
      req: (document.querySelector(".doc-req") || {}).textContent || ""
    }));

    assert(doc.brand, "в печатном договоре нет фирменной шапки");
    assert(doc.brandName.trim().length > 0, "в шапке нет названия агентства");
    assert(doc.logo, "в шапке печатного договора нет логотипа");
    assert(doc.hasBase, "нет <base>: относительный путь логотипа не разрешится, картинка будет битой");
    assert(/\d{4}-\d{3}/.test(doc.num), "номер договора не напечатан: «" + doc.num + "»");
    assert(doc.body.length > 100, "тело договора не попало в печать");
    assert(/590000000000/.test(doc.req), "в печати нет ИНН — договор с такими реквизитами не подписывают");
    assert(/Пермь/.test(doc.req), "в печати нет адреса компании");

    await popup.close();
    await page.evaluate(() => window.app.closeContractEdit());
  });

  /* История сделки должна показывать изменения СМЕТЫ. Повод: по журналу нельзя
     было ответить, почему на завершённой сделке висит долг — платежи и смена
     статуса там были, а правки сметы нет, хотя двигают долг именно они.
     Записи склеиваются: смета правится очередями, и без склейки один сеанс
     редактирования оставлял бы десятки строк подряд. */
  await test("история сделки: правка сметы попадает в журнал и не плодит записи", async () => {
    await dismissStaleDialog(page);

    // Нужны ДВЕ сделки: сброс в сохранённую происходит при переключении между
    // ними. Уход на главную его не вызывает — на одной сделке проверка была бы
    // зелёной и с выключенным журналом.
    const ids = await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const a = (raw.savedProjects || [])[0];
      if (!a) return null;
      window.app.duplicateSavedProject(a.id);
      const r2 = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const b = (r2.savedProjects || []).find((p) => p.id !== a.id);
      return b ? { a: a.id, b: b.id } : null;
    });
    assert(ids, "не удалось получить две сделки");
    await page.waitForTimeout(500);

    const logOf = (id) => page.evaluate((x) => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const d = (raw.savedProjects || []).find((p) => p.id === x);
      return { total: d ? d.total : null,
               estimateEntries: (d && d.activity || []).filter((a) => /^Смета:/.test(a.text || "")) };
    }, id);

    await page.evaluate((x) => window.app.openDeal(x.a), ids);
    await page.waitForTimeout(600);
    const before = await logOf(ids.a);

    // Услуга, которой в демо-смете заведомо нет, — иначе добавление ничего не меняет.
    await page.evaluate(() => { window.app.go("catalog"); window.app.catalogAddOne("subtitles"); });
    await page.waitForTimeout(700);
    await page.evaluate((x) => window.app.openDeal(x.b), ids);
    await page.waitForTimeout(800);

    const after = await logOf(ids.a);
    assert(after.total !== before.total, "сумма сметы не изменилась — проверять нечего");
    assertEqual(after.estimateEntries.length, before.estimateEntries.length + 1,
      "правка сметы не попала в историю сделки");
    const rec = after.estimateEntries[0].text;
    assert(/было .+, стало /.test(rec), "запись о смете без перехода «было, стало»: " + rec);

    // Вторая правка подряд обязана обновить ту же запись, а не добавить новую.
    await page.evaluate((x) => window.app.openDeal(x.a), ids);
    await page.waitForTimeout(600);
    await page.evaluate(() => { window.app.go("catalog"); window.app.catalogAddOne("light_basic"); });
    await page.waitForTimeout(700);
    await page.evaluate((x) => window.app.openDeal(x.b), ids);
    await page.waitForTimeout(800);

    const third = await logOf(ids.a);
    assertEqual(third.estimateEntries.length, after.estimateEntries.length,
      "вторая правка подряд завела отдельную строку — журнал забьётся при обычном редактировании");
  });

  // ── Боковая колонка сделок и меню действий в шапке ──────────────────────────
  // Колонка показывается только от 1101px (ниже — кнопка с выезжающей панелью),
  // а общая страница набора шириной 1000 — поэтому здесь свой контекст.
  async function bootRail() {
    const { context: ctx, page: p } = await bootLocal(browser, baseUrl, { width: 1600, height: 900, seedDemo: true }); // колонка «Сделки» видна только шире 1440px (30.09.2026)
    const ids = await p.evaluate(() => {
      const read = () => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const first = (read().savedProjects || [])[0];
      if (!first) return null;
      while ((read().savedProjects || []).length < 3) window.app.duplicateSavedProject(first.id);
      return (read().savedProjects || []).map((x) => x.id);
    });
    await p.evaluate((i) => window.app.openDeal(i), ids[0]);
    await p.waitForTimeout(600);
    return { ctx, p, ids };
  }

  await test("боковой список сделок: строки не слипаются", async () => {
    const { ctx, p } = await bootRail();
    const gap = await p.evaluate(() => {
      const it = [...document.querySelectorAll(".deal-rail .deal-switcher-item")];
      if (it.length < 2) return null;
      return Math.round(it[1].getBoundingClientRect().top - it[0].getBoundingClientRect().bottom);
    });
    await ctx.close();
    assert(gap !== null, "в колонке меньше двух сделок — мерить нечего");
    // Мерим РЕЗУЛЬТАТ (расстояние между строками), а не способ: переживёт замену
    // margin на gap у контейнера или на flex-раскладку.
    assert(gap >= 4, "между строками списка сделок нет зазора (" + gap + "px) — список читается сплошной простынёй");
  });

  await test("сделку можно перетащить из «Архива» обратно в работу", async () => {
    /* Раньше каждая секция бокового списка была замкнутой границей: уронить
       карточку в соседнюю было нельзя, чтобы случайный сброс не менял статус
       молча. По просьбе владельца граница открыта, но статус меняется явно —
       теми же функциями, что и меню сделки, с записью в историю.

       Мерим РЕЗУЛЬТАТ жеста: статус в состоянии, секция после перерисовки и след
       в истории. Проверять разметку тут бессмысленно — она и до правки была
       на месте, не работал сам перенос. */
    const { ctx, p, ids } = await bootRail();
    try {
      const victim = ids[ids.length - 1];
      await p.evaluate((i) => window.app.archiveDeal(i), victim);
      await p.waitForTimeout(500);

      const before = await p.evaluate((id) => {
        const row = document.querySelector(`.deal-rail [data-deal-id="${id}"]`);
        return row ? row.parentElement.dataset.section : null;
      }, victim);
      assertEqual(before, "archived",
        "секция карточки не читается (нет data-section) либо сделка не ушла в архив — " +
        "без пометки секции перенос между ними невозможен в принципе");

      const box = await p.evaluate((id) => {
        const row = document.querySelector(`.deal-rail [data-deal-id="${id}"]`);
        const active = document.querySelector('.deal-rail [data-drag-scope="rail"][data-section="active"]');
        if (!row || !active) return null;
        const r = row.getBoundingClientRect(), a = active.getBoundingClientRect();
        return { fx: r.left + 60, fy: r.top + 16, tx: a.left + 60, ty: a.top + 24 };
      }, victim);
      assert(box, "не нашлись карточка архива или секция «В работе»");

      await p.mouse.move(box.fx, box.fy);
      await p.mouse.down();
      await p.mouse.move(box.fx + 4, box.fy - 12, { steps: 3 });
      await p.waitForTimeout(140);
      await p.mouse.move(box.tx, box.ty, { steps: 14 });
      await p.waitForTimeout(180);
      await p.mouse.up();
      await p.waitForTimeout(700);

      const after = await p.evaluate((id) => {
        const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
        const deal = (st.savedProjects || []).find((x) => x.id === id);
        const row = document.querySelector(`.deal-rail [data-deal-id="${id}"]`);
        return {
          status: deal && deal.crmStatus,
          section: row ? row.parentElement.dataset.section : null,
          logged: ((deal && deal.activity) || []).some((a) => /с «Архив» на /.test(a.text || "")),
        };
      }, victim);

      assert(after.status && after.status !== "Архив",
        `статус остался «${after.status}» — перенос между секциями не сработал`);
      assertEqual(after.section, "active", "после перерисовки карточка вернулась в архив");
      assert(after.logged, "смена статуса переносом не попала в историю сделки");
    } finally {
      await ctx.close();
    }
  });

  await test("перетаскивание выглядит одинаково везде", async () => {
    /* Было ЧЕТЫРЕ разных вида одного жеста: в смете пустой квадрат 26×26 с рамкой
       и без содержимого (читался как невыбранный чекбокс), в настройке меню
       текстовый глиф ⠿ (рисуется шрифтом ОС — у каждого свой), в боковом списке
       сделок свой инлайновый SVG, а карточки воронки и задач таскались вообще без
       ручки: о том, что их можно перенести, узнавали случайно.

       Мерим РЕЗУЛЬТАТ — что у всех ручек на экране один рисунок и один размер, —
       а не то, какой функцией они собраны. */
    const { ctx, p } = await bootRail();
    try {
      const res = await p.evaluate(() => {
        const out = { views: {}, kinds: new Set(), noSvg: 0, glyphs: 0 };
        return (async () => {
          for (const v of ["deal", "crm", "global-tasks"]) {
            window.app.go(v);
            await new Promise((r) => setTimeout(r, 450));
            const hs = [...document.querySelectorAll(".drag-handle")];
            out.views[v] = hs.length;
            hs.forEach((h) => {
              const r = h.getBoundingClientRect();
              const svg = h.querySelector("svg");
              if (!svg) out.noSvg++;
              // Глиф вместо иконки: текст внутри ручки — это ⠿ и его родня.
              if ((h.textContent || "").trim()) out.glyphs++;
              out.kinds.add(`${Math.round(r.width)}×${Math.round(r.height)}|${svg ? svg.innerHTML.length : 0}`);
            });
          }
          out.kinds = [...out.kinds];
          return out;
        })();
      });
      assert(res.views.deal > 0, "в смете не нашлось ни одной ручки перетаскивания");
      assertEqual(res.noSvg, 0, "ручка без иконки — пустая коробка читается как чекбокс, а не как «потяни меня»");
      assertEqual(res.glyphs, 0, "ручка нарисована текстовым глифом: шрифтом ОС, у каждого свой рисунок");
      assertEqual(res.kinds.length, 1,
        "ручки перетаскивания разного вида: " + res.kinds.join(" / ") + " — жест один, значит и вид один");
    } finally {
      await ctx.close();
    }
  });

  await test("описание пакета редактируется целиком, а не в одну строку", async () => {
    /* Описания пакетов длинные («Базовый корпоративный контент: фотосессия команды
       и короткое видео-приветствие»), а поле было однострочным: в модалке на 390px
       помещалась треть текста — ни прочитать, ни отредактировать. В карточке
       позиции каталога это же поле давно многострочное; расхождение видно только
       на телефоне, где строка узкая. */
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("packages"));
    await page.waitForTimeout(600);
    const opened = await page.evaluate(() => {
      const b = document.querySelector("[onclick*='openPackageEditModal']");
      const m = b && (b.getAttribute("onclick") || "").match(/openPackageEditModal\('([^']+)'/);
      if (!m) return false;
      window.app.openPackageEditModal(m[1]);
      return true;
    });
    assert(opened, "в разделе пакетов не нашлось ни одного пакета для правки");
    await page.waitForTimeout(500);
    const res = await page.evaluate(() => {
      // Редактор пакета — колонка раздела, а не модалка (SW v435).
      const box = document.querySelector(".pkg-editor-inner");
      if (!box) return null;
      const label = [...box.querySelectorAll("label")].find((l) => /Описание/.test(l.textContent || ""));
      const field = label && label.parentElement.querySelector("input, textarea");
      if (!field) return { нет: true };
      return {
        tag: field.tagName,
        // Многострочное поле не должно прятать текст по горизонтали.
        clipped: field.scrollWidth > field.clientWidth + 1,
      };
    });
    await page.evaluate(() => window.app.closePackageEditModal && window.app.closePackageEditModal());
    assert(res && !res.нет, "в редакторе пакета не нашлось поля «Описание»");
    assertEqual(res.tag, "TEXTAREA", "поле описания снова однострочное — длинный текст не прочитать");
    assert(!res.clipped, "текст описания уходит вбок за край поля");
  });

  /* Крестик — ЕДИНСТВЕННЫЙ способ закрыть редактор пакета: кнопку «Закрыть» внизу
     убрали сознательно (две кнопки одного действия на одном экране). Пока шапка
     лежала внутри прокручиваемой области, уход к «Составу» уносил её за верхний
     край вместе с крестиком — замер 05.09.2026 показал его на top −31px. Человек
     оказывался в панели, которую нечем закрыть.

     Вторая половина того же дефекта — вложенная прокрутка у списка состава: она
     резала строку пополам, и наверху оставалась голая сумма без названия («5 000 ₽»
     само по себе на скриншоте владельца). Отсюда и жалоба «состав непонятно что
     написано»: непонятно было не написание, а то, к ЧЕМУ относится число.

     Меряем результат, а не строение: видны ли заголовок с крестиком и кнопкой
     «Сохранить», когда форма прокручена до самого низа. Своё окно 1280px — общая
     страница набора шириной 1000px, там редактор ещё окно поверх, а не колонка. */
  await test("редактор пакета: шапка с крестиком и «Сохранить» не уезжают при прокрутке", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      await own.page.evaluate(() => window.app.go("packages"));
      await own.page.waitForTimeout(600);
      const opened = await own.page.evaluate(() => {
        const b = document.querySelector("[onclick*='openPackageEditModal']");
        const m = b && (b.getAttribute("onclick") || "").match(/openPackageEditModal\('([^']+)'/);
        if (!m) return false;
        window.app.openPackageEditModal(m[1]);
        return true;
      });
      assert(opened, "в разделе пакетов не нашлось ни одного пакета для правки");
      await own.page.waitForTimeout(600);

      const res = await own.page.evaluate(() => {
        const inner = document.querySelector(".pkg-editor-inner");
        if (!inner) return null;
        // Прокручиваем ТО, что прокручивается: при верном строении это форма между
        // закреплёнными шапкой и кнопками, при прежнем — весь блок целиком. Иначе
        // на старой разметке прокрутки бы не случилось и проверка прошла бы зря.
        const body = inner.querySelector(".pkg-editor-body") || inner;
        body.scrollTop = body.scrollHeight;   // уводим форму до самого низа
        const виден = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return b.height > 2 && b.top >= -1 && b.bottom <= window.innerHeight + 1;
        };
        // Любая прокручиваемая область ВНУТРИ формы — это вторая прокрутка, от
        // которой и брались обрезанные пополам строки состава.
        const вложенные = [...inner.querySelectorAll("*")].filter((el) => {
          if (el.classList.contains("pkg-editor-body")) return false;
          const st = getComputedStyle(el);
          return /auto|scroll/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 2;
        }).length;
        return {
          заголовок: виден(inner.querySelector("h2")),
          крестик: виден(inner.querySelector(".u-modal-close")),
          сохранить: виден([...inner.querySelectorAll("button")].find((b) => /Сохранить/.test(b.textContent || ""))),
          вложенные,
        };
      });
      assert(res, "редактор пакета не открылся колонкой раздела");
      assert(res.заголовок, "заголовок редактора уехал за край при прокрутке формы");
      assert(res.крестик, "крестик уехал за край — закрыть панель стало нечем");
      assert(res.сохранить, "кнопка «Сохранить» не помещается на экране");
      assertEqual(res.вложенные, 0, "внутри формы завелась вторая прокрутка — она режет строки состава пополам");
    } finally {
      await own.context.close();
    }
  });

  /* Текст тега шёл прямо в обработчик: onclick="app._removeDealTag('${escapeHtml(t)}')".
     escapeHtml делает из апострофа &#39; — для АТРИБУТА это верно, но HTML-разборщик
     возвращает апостроф ДО того, как строка попадёт в JS. Итог (замер 11.09.2026):
       - «л'этуаль» не удалялась — крестик мёртвый, в консоли «missing ) after argument list»;
       - тег x');window.__pwn=1;(' ИСПОЛНЯЛСЯ как код.
     Тег пишет любой в команде агентства, а жмёт на него в «Проектах» владелец — то есть
     это был путь исполнить свой код в чужой сессии. Бренды с апострофом у видео-
     агентства обычное дело (O'STIN, Л'Этуаль).
     Теперь текст лежит в data-tag и читается как данные: this.dataset.tag.
     Проверяем оба входа — крестик в окне сделки и тег на карточке в «Проектах».
     Без правки тест падает уже на первой половине, поэтому вторая при проверке
     «падает ли без фикса» не выполняется. Её надо прогонять отдельно, иначе она
     не выполнится ни разу — так 11.09 и вышло: она искала теги не в том разделе,
     и это всплыло только на полном прогоне С правкой. */
  await test("тег с апострофом удаляется и фильтрует, а тег-ловушка не исполняется", async () => {
    const own = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    const errors = [];
    own.page.on("pageerror", (e) => errors.push(e.message));
    try {
      const dealId = await own.page.evaluate(async () => {
        window.app.go("home");
        await new Promise((r) => setTimeout(r, 250));
        for (const el of document.querySelectorAll("[onclick]")) {
          const m = el.getAttribute("onclick").match(/openDeal[(](?:event,)?[ ]*'([^']+)'/);
          if (m) return m[1];
        }
        return null;
      });
      assert(dealId, "не нашлось демо-сделки");
      await own.page.evaluate((id) => window.app.openDealModal(id), dealId);
      await own.page.waitForTimeout(300);

      const APOS = "л'этуаль";
      const TRAP = "x');window.__pwn=1;('";
      const chip = (t) => own.page.evaluate((t) =>
        [...document.querySelectorAll(".modal-overlay span")].some((s) => s.firstChild && s.firstChild.textContent === t), t);

      // 1. Крестик в окне сделки
      for (const t of [APOS, TRAP]) {
        await own.page.evaluate((t) => window.app._addDealTag(t), t);
        await own.page.waitForTimeout(150);
        assert(await chip(t), `тег «${t}» не появился в окне сделки`);
        await own.page.evaluate((t) => {
          const s = [...document.querySelectorAll(".modal-overlay span")].find((x) => x.firstChild && x.firstChild.textContent === t);
          s.querySelector("button").click();
        }, t);
        await own.page.waitForTimeout(150);
        assert(!(await chip(t)), `крестик не удалил тег «${t}» — обработчик сломан содержимым`);
      }
      assert(!(await own.page.evaluate(() => window.__pwn === 1)), "текст тега исполнился как код");

      // 2. Тег на карточке сделки → фильтр. Карточки с тегами и сам фильтр рисует
      // renderHome (раздел «Проекты»), а НЕ канбан crm: там тегов на карточках нет
      // вовсе — первая версия теста искала их на канбане и не находила.
      await own.page.evaluate((t) => { window.app._addDealTag(t); window.app.saveDealModal(); }, APOS);
      await own.page.waitForTimeout(400);
      await own.page.evaluate(() => window.app.go("home"));
      await own.page.waitForTimeout(400);
      const filtered = await own.page.evaluate(async (t) => {
        const tag = [...document.querySelectorAll(".deal-card-tag")].find((e) => e.textContent.trim() === t);
        if (!tag) return { нетТега: true };
        tag.click();
        await new Promise((r) => setTimeout(r, 300));
        const active = document.querySelector(".deal-tag-chip.active");
        return { активный: active ? active.textContent.replace(/^×\s*/, "").trim() : null };
      }, APOS);
      assert(!filtered.нетТега, "тег не показался на карточке сделки в «Проектах»");
      assertEqual(filtered.активный, APOS, "нажатие на тег с апострофом не включило фильтр по нему");
      assert(!errors.some((m) => /missing \)|Unexpected/.test(m)), "обработчик тега падает с ошибкой разбора: " + errors.join(" | "));
    } finally {
      await own.context.close();
    }
  });

  await test("«Обновить» на «Все КП» отвечает на нажатие даже без связи", async () => {
    /* Найдено обходом «нажми каждую кнопку и посмотри, изменилось ли хоть что-то».
       Без связи (местный режим, не выполнен вход) загрузка списка выходит первой
       же строкой, и кнопка не делала РОВНО НИЧЕГО: ни списка, ни скелета, ни
       сообщения — она выглядела сломанной. Нажатие обязано давать отклик, даже
       когда делать нечего. */
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("proposals"));
    await page.waitForTimeout(500);
    const res = await page.evaluate(() => {
      const b = [...document.querySelectorAll("#appContent button")].find((x) => /Обновить/.test(x.textContent || ""));
      if (!b) return null;
      b.click();
      return true;
    });
    assert(res, "на «Все КП» нет кнопки обновления");
    await page.waitForTimeout(400);
    const answer = await page.evaluate(() => ({
      toast: document.getElementById("toast")?.classList.contains("show") || false,
      text: (document.getElementById("toast")?.textContent || "").trim(),
      busy: !!document.querySelector("[aria-busy='true']"),
    }));
    assert(answer.toast || answer.busy,
      "нажатие «Обновить» не дало никакого отклика — ни сообщения, ни загрузки");
  });

  await test("секции списка сделок различаются иконкой, а не только подписью", async () => {
    /* Три состояния сделки — в работе, завершена, в архиве. Иконки берутся из общей
       базы ICON_PATHS: рисовать значок по месту нельзя, он неизбежно разъедется со
       вторым таким же (так уже случилось с ручкой переноса — четыре разных вида
       одного жеста). Цвет иконка наследует от секции, поэтому отдельного правила
       на цвет нет и быть не должно. */
    const { ctx, p, ids } = await bootRail();
    try {
      await p.evaluate((i) => window.app.archiveDeal(i), ids[ids.length - 1]);
      await p.evaluate((i) => window.app.finishDeal(i), ids[ids.length - 2]);
      await p.waitForTimeout(600);
      const res = await p.evaluate(() =>
        [...document.querySelectorAll(".deal-rail .deal-switcher-section-label")].map((b) => {
          const svg = b.querySelector(".deal-switcher-section-title svg");
          return {
            text: (b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 20),
            hasIcon: !!svg,
            // Рисунок должен быть непустым: пустой <svg> проходит проверку «есть ли»
            // и при этом ничего не показывает.
            drawn: svg ? (svg.innerHTML || "").length > 20 : false,
          };
        }));
      assert(res.length >= 3, `секций на экране ${res.length}, ожидались три: ${JSON.stringify(res)}`);
      const noIcon = res.filter((r) => !r.hasIcon || !r.drawn);
      assertEqual(noIcon.length, 0, "у секции нет иконки: " + JSON.stringify(noIcon));
    } finally {
      await ctx.close();
    }
  });

  await test("строка сметы не повторяет капсулами то, что сказано рядом", async () => {
    /* Капсул было четыре, две ничего не добавляли. Замер на живой смете:
       «раздел» повторял ЗАГОЛОВОК ГРУППЫ, в которой строка лежит, 9 раз из 12
       (а в остальных трёх давал второй словарь для того же деления: группа
       «Съёмка» ↔ капсула «Техника»). «основная» совпадала с подписью «В итоге»
       у суммы 12 из 12; у опции то же самое сказано ещё и пунктирной рамкой всей
       карточки.

       Тест держит принцип, а не список: капсула не должна повторять ни заголовок
       своей группы, ни подпись у суммы. */
    await dismissStaleDialog(page);
    await page.evaluate(() => { window.app.go("deal"); window.app.setDealView("estimate"); });
    await page.waitForTimeout(700);
    const dupes = await page.evaluate(() => {
      const bad = [];
      document.querySelectorAll(".estimate-stage").forEach((st) => {
        const head = ((st.querySelector(".stage-header h2") || {}).textContent || "").trim().toLowerCase();
        st.querySelectorAll(".item").forEach((it) => {
          const note = ((it.querySelector(".line-total-note") || {}).textContent || "").trim().toLowerCase();
          [...it.querySelectorAll(".badges .badge, .badges .status-pill")].forEach((b) => {
            const t = (b.textContent || "").trim().toLowerCase();
            if (!t) return;
            if (head && t === head) bad.push(`капсула «${t}» повторяет заголовок группы`);
            // «основная» ↔ «в итоге», «опция» ↔ «не входит в итог»
            const saysSame = (t === "основная" && /в итоге/.test(note)) || (t === "опция" && /не входит/.test(note));
            if (saysSame) bad.push(`капсула «${t}» повторяет подпись «${note}» у суммы`);
          });
        });
      });
      return [...new Set(bad)];
    });
    assertEqual(dupes.length, 0, "в строке сметы повторы: " + dupes.join("; "));
  });

  await test("карточка сделки: имя не уходит под ручку переноса", async () => {
    /* Замер до правки на колонке 262px: у названия вроде «Реклама – База отдыха
       "Раздолье – Троица"» не влезало 59px, а ручка переноса начиналась на 12px
       РАНЬШЕ, чем кончалось имя — многоточие рисовалось прямо под точками.

       Мерим настоящие границы ТЕКСТА через Range, а не рамку элемента: у имени
       есть padding под ручку, поэтому коробка по-прежнему доходит до края
       карточки, и сравнение рамок ничего бы не показало. */
    const { ctx, p } = await bootRail();
    try {
      const res = await p.evaluate(() => {
        const row = document.querySelector(".deal-rail .deal-switcher-item");
        const name = row && row.querySelector(".deal-switcher-item-name");
        const grip = row && row.querySelector(".drag-handle--corner");
        if (!name || !grip) return null;
        const rng = document.createRange();
        rng.selectNodeContents(name);
        const rects = [...rng.getClientRects()];
        return {
          textRight: rects.length ? Math.max(...rects.map((r) => r.right)) : 0,
          gripLeft: grip.getBoundingClientRect().left,
          lines: rects.length,
          clipped: name.scrollHeight > name.clientHeight + 1,
        };
      });
      assert(res, "не нашлись строка сделки, её имя или ручка переноса");
      assert(res.textRight <= res.gripLeft + 0.5,
        `имя заходит под ручку переноса на ${Math.round(res.textRight - res.gripLeft)}px`);
      // Одна строка с многоточием резала именно то, что отличает сделку от соседней.
      assert(res.lines >= 1 && res.lines <= 2, `имя занимает ${res.lines} строк — ожидались одна или две`);
    } finally {
      await ctx.close();
    }
  });

  await test("боковой список сделок: у строки видимая обводка, а не только зазор", async () => {
    // Зазора оказалось мало: строки лежали прозрачными на фоне колонки, и границу
    // сделки приходилось угадывать по цветной полоске слева. Мерим РЕЗУЛЬТАТ —
    // что рамка ненулевая и её цвет отличается от того, на чём строка лежит;
    // способ (border, outline, box-shadow) тест не диктует, но border-цвет
    // «прозрачный» или в цвет фона поймает.
    const { ctx, p } = await bootRail();
    const res = await p.evaluate(() => {
      const it = document.querySelector(".deal-rail .deal-switcher-item");
      const rail = document.querySelector(".deal-rail");
      if (!it || !rail) return null;
      const cs = getComputedStyle(it);
      return {
        w: parseFloat(cs.borderTopWidth) || 0,
        color: cs.borderTopColor,
        shadow: cs.boxShadow,
        railBg: getComputedStyle(rail).backgroundColor,
        itemBg: cs.backgroundColor,
      };
    });
    await ctx.close();
    assert(res, "колонка сделок не отрисовалась — мерить нечего");
    const invisible = /rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)|transparent/.test(res.color);
    assert(
      (res.w > 0 && !invisible) || (res.shadow && res.shadow !== "none"),
      "у строки сделки нет видимой обводки: " + JSON.stringify(res)
    );
    assert(res.itemBg !== res.railBg, "заливка строки совпала с фоном колонки — карточка сливается: " + JSON.stringify(res));
  });

  await test("боковой список сделок: строка переносится, порядок переживает перерисовку", async () => {
    const { ctx, p } = await bootRail();
    const sel = ".deal-rail .deal-switcher-item";
    const before = await p.$$eval(sel, (els) => els.map((e) => e.getAttribute("data-deal-id")));
    assert(before.length >= 3 && before.every(Boolean), "нужно три строки с data-deal-id: " + JSON.stringify(before));

    const box = await p.evaluate((s) => {
      const it = [...document.querySelectorAll(s)];
      const a = it[0].getBoundingClientRect(), b = it[1].getBoundingClientRect();
      return { fx: b.left + 40, fy: b.top + 14, tx: a.left + 40, ty: a.top + 6 };
    }, sel);
    await p.mouse.move(box.fx, box.fy);
    await p.mouse.down();
    await p.mouse.move(box.fx + 3, box.fy - 10, { steps: 3 });
    await p.waitForTimeout(120);
    const mid = await p.evaluate(() => ({
      placeholder: document.querySelectorAll(".deal-card-placeholder").length,
      flying: document.querySelectorAll(".deal-card-flying").length,
    }));
    assertEqual(mid.placeholder, 1, "на месте строки не появилось пятно");
    assertEqual(mid.flying, 1, "за указателем не поехал клон строки");

    await p.mouse.move(box.tx, box.ty, { steps: 10 });
    await p.waitForTimeout(150);
    await p.mouse.up();
    await p.waitForTimeout(400);

    const after = await p.$$eval(sel, (els) => els.map((e) => e.getAttribute("data-deal-id")));
    assert(JSON.stringify(after) !== JSON.stringify(before), "порядок не изменился после переноса");
    assertEqual(after.length, before.length, "перенос изменил число строк");

    // Главное в ручном порядке: автосортировка не должна вернуть всё назад на
    // следующем рендере — иначе перенос выглядит сломанным, хотя state правильный.
    await p.evaluate(() => window.app.go("deal"));
    await p.waitForTimeout(400);
    const afterRender = await p.$$eval(sel, (els) => els.map((e) => e.getAttribute("data-deal-id")));
    assertEqual(afterRender.join(","), after.join(","), "после перерисовки автосортировка вернула прежний порядок");
    const reset = await p.evaluate(() => !!document.querySelector(".deal-rail-order-reset"));
    const junk = await p.evaluate(() =>
      document.querySelectorAll(".deal-card-placeholder,.deal-card-flying").length +
      (document.body.classList.contains("is-dragging-card") ? 1 : 0));
    await ctx.close();
    assert(reset, "нет кнопки возврата к автосортировке — ручной порядок стал ловушкой без выхода");
    assertEqual(junk, 0, "после отпускания остался мусор в DOM");
  });

  await test("шапка сделки: кнопка «⋮» ВИДНА и её меню не обрезано", async () => {
    const { ctx, p } = await bootRail();
    const res = await p.evaluate(() => {
      const btn = document.querySelector(".deal-tabs-menu .deal-menu-btn");
      if (!btn) return { нет: true };
      // opacity наследуется, поэтому перемножаем по цепочке. Именно на этом
      // кнопка один раз уже оказалась КЛИКАБЕЛЬНОЙ, НО НЕВИДИМОЙ: базовое правило
      // .deal-menu-btn { opacity: 0 } проявляет её только внутри .deal-card, а в
      // шапке такого предка нет. Геометрия и elementFromPoint при этом врали, что
      // всё на месте, — проверять надо видимость.
      let opacity = 1;
      for (let e = btn; e && e !== document.body; e = e.parentElement) opacity *= parseFloat(getComputedStyle(e).opacity);
      const r = btn.getBoundingClientRect();
      btn.click();
      const m = document.querySelector(".deal-tabs-menu .deal-ctx-menu");
      if (!m) return { opacity, нетМеню: true };
      const mr = m.getBoundingClientRect();
      // Предок с overflow срезал бы выпадающее меню — ровно поэтому кнопка вынесена
      // из .deal-tabs, где overflow-x: auto для прокрутки вкладок.
      let clipped = null;
      for (let e = m.parentElement; e && e !== document.body; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (/auto|hidden|scroll/.test(cs.overflowX + " " + cs.overflowY)) {
          const pr = e.getBoundingClientRect();
          if (mr.bottom > pr.bottom + 1 || mr.right > pr.right + 1 || mr.left < pr.left - 1) clipped = e.className || e.tagName;
          break;
        }
      }
      return {
        opacity,
        видна: r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1,
        пункты: [...m.querySelectorAll(".dcm-item")].map((b) => b.textContent.trim()),
        обрезано: clipped,
        вОкне: mr.bottom <= window.innerHeight + 1 && mr.right <= window.innerWidth + 1,
      };
    });
    await ctx.close();
    assert(!res.нет, "в шапке сделки нет кнопки действий «⋮»");
    assert(!res.нетМеню, "кнопка «⋮» есть, но меню не открылось");
    assertEqual(res.opacity, 1, "кнопка «⋮» прозрачна (" + res.opacity + ") — кликабельна, но невидима");
    assert(res.видна, "кнопка «⋮» вне окна");
    assert(!res.обрезано, "меню обрезано предком с overflow: " + res.обрезано);
    assert(res.вОкне, "меню вылезло за край окна");

    // Состав меню шапки НАМЕРЕННО не такой, как на плитке в «Проектах»: там оно
    // единственный способ что-то сделать со сделкой, не открывая её, а здесь
    // статус меняется шкалой этапов над вкладками, и вторая точка входа путала бы.
    const есть = (s) => res.пункты.some((x) => x.includes(s));
    assert(есть("Редактировать"), "в меню шапки нет «Редактировать»: " + JSON.stringify(res.пункты));
    assert(есть("Удалить"), "в меню шапки нет удаления — оно так и осталось спрятано ссылкой внизу модалки");
    assert(!есть("Выбрать"), "«Выбрать» — режим массового выделения в списке проектов, внутри открытой сделки он бессмыслен");
    /* «Завершить» здесь по-прежнему лишнее: «Завершённые» — обычный шаг воронки,
       он есть в шкале этапов прямо над вкладками.

       А вот «В архив» вернулся осознанно (решение владельца 13.08), и убирали его
       в v289 по неверной причине. Ссылка была на ту же шкалу — но «Архив»
       СПЕЦИАЛЬНО не входит в CRM_STATUSES: это не шаг воронки, а тупик, и шкала
       его поставить не может. Убрать открытую сделку в архив было нельзя вообще —
       приходилось выходить в «Проекты» и искать плитку. */
    assert(!есть("Завершить"),
      "«Завершить» вернулось в меню шапки, хотя этот статус есть в шкале этапов: " + JSON.stringify(res.пункты));
    assert(есть("архив") || есть("Вернуть в работу"),
      "из открытой сделки снова нельзя убрать её в архив: шкала этапов «Архив» не содержит — " + JSON.stringify(res.пункты));
  });

  await test("удаление открытой сделки уводит с её экрана, отмена возвращает", async () => {
    const { ctx, p, ids } = await bootRail();
    // Без этого удалённая сделка оставалась нарисованной целиком — со сметой,
    // суммами и полями ввода: activeProjectId обнулялся, но рабочая копия в
    // state.project переживала удаление, и её можно было продолжать «править».
    const read = () => p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return { view: st.view, active: st.activeProjectId, count: (st.savedProjects || []).length };
    });
    const before = await read();
    assertEqual(before.view, "deal", "тест начинается не с экрана сделки");

    await p.evaluate((i) => window.app.deleteSavedProject(i), ids[0]);
    await p.waitForTimeout(500);
    const afterDel = await read();
    assert(afterDel.view !== "deal", "после удаления открытой сделки остались на её экране — она всё ещё нарисована");
    assertEqual(afterDel.count, before.count - 1, "сделка не удалилась");

    // Отмена обязана вернуть и сделку, и экран: иначе «Отменить» возвращает данные,
    // а человек остаётся неизвестно где.
    await p.evaluate(() => window.app.undoLastDelete());
    await p.waitForTimeout(500);
    const afterUndo = await read();
    await ctx.close();
    assertEqual(afterUndo.count, before.count, "отмена не вернула сделку");
    assertEqual(afterUndo.view, "deal", "отмена вернула сделку, но не экран");
    assertEqual(afterUndo.active, ids[0], "отмена вернула экран, но сделка не стала активной");
  });

  await test("мастер сделки: поиск по пакетам сужает список и не теряет набранное", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await (async () => {
      const b = await bootLocal(browser, baseUrl, { width: 1000, height: 820, seedDemo: true });
      return { ctx: b.context, p: b.page };
    })();

    await p.evaluate(() => { window.app.startWizard(); window.app.wizardSetData("step", 3); });
    await p.waitForTimeout(300);

    // «Пустая смета» — пунктирная карточка-действие, а не пакет: считаем только пакеты.
    const shot = () => p.evaluate(() => {
      const cards = [...document.querySelectorAll(".wizard-pkg-card")]
        .filter((c) => !/border-style:\s*dashed/.test(c.getAttribute("style") || ""));
      const note = [...document.querySelectorAll(".wizard-body .mini-note")]
        .map((n) => n.textContent.trim()).find((t) => /пакет|найдено/.test(t)) || "";
      return {
        cards: cards.length,
        note,
        found: (note.match(/найдено\s+(\d+)/) || [])[1],
        empty: !!document.querySelector(".wizard-pkg-empty"),
      };
    });

    const all = await shot();
    assert(all.cards > 10, "в мастере мало пакетов, тест не о том: " + all.cards);

    const input = await p.$("#wizardPkgSearch");
    assert(input, "в мастере нет поля поиска по пакетам — листать сорок с лишним пакетов приходится глазами");

    /* Печатаем посимвольно, а не через fill(): каждый символ перерисовывает мастер,
       и без восстановления фокуса в поле осталась бы одна буква. Проверяем именно
       набранное целиком — это и есть та часть, которая ломается молча. */
    await input.click();
    await p.keyboard.type("дрон", { delay: 60 });
    await p.waitForTimeout(300);

    const q = await shot();
    const live = await p.evaluate(() => ({
      value: (document.getElementById("wizardPkgSearch") || {}).value,
      focused: document.activeElement && document.activeElement.id,
    }));
    assertEqual(live.value, "дрон", "поле поиска не удержало набранное — перерисовка съедает символы");
    assertEqual(live.focused, "wizardPkgSearch", "после ввода фокус ушёл из поля поиска");
    assert(q.cards > 0 && q.cards < all.cards,
      `поиск не сузил список пакетов: было ${all.cards}, стало ${q.cards}`);
    assertEqual(Number(q.found), q.cards, "счётчик найденного не сходится с числом карточек: " + q.note);

    /* Совпадение может лежать в другой категории. Если выбранная вкладка молча
       победит запрос, человек увидит пустоту и решит, что пакета нет вовсе. */
    await p.evaluate(() => window.app.wizardSetData("pkgFilter", "photo"));
    await p.waitForTimeout(300);
    const crossCat = await shot();
    assert(crossCat.cards > 0,
      "запрос нашёл пакет, но выбранная категория показала пустоту — найденное недостижимо");

    await p.evaluate(() => window.app.wizardSetData("pkgSearch", "щщщ"));
    await p.waitForTimeout(300);
    const none = await shot();
    await ctx.close();
    assertEqual(none.cards, 0, "по бессмысленному запросу всё равно показаны пакеты");
    assert(none.empty, "пустой результат поиска ничем не объяснён — экран просто опустел");
  });

  await test("«Пакеты»: поиск сужает раздел и отвечает так же, как мастер сделки", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 1200, height: 900, seedDemo: true });
    const p = b.page;

    await p.evaluate(() => window.app.go("packages"));
    await p.waitForTimeout(400);

    const section = () => p.evaluate(() => ({
      cards: document.querySelectorAll(".package-card").length,
      cats: [...document.querySelectorAll(".catalog-cat-item")]
        .map((c) => c.textContent.trim().replace(/\s+/g, " ")),
      empty: !!document.querySelector(".empty"),
      screens: document.getElementById("appContent").scrollHeight / 900,
    }));

    const all = await section();
    assert(all.cards > 20, "в разделе мало пакетов, тест не о том: " + all.cards);

    const input = await p.$("#pkgSearchInput");
    assert(input, "в разделе «Пакеты» нет поиска — 43 карточки на десять экранов листаются глазами");

    await input.click();
    await p.keyboard.type("субтитры", { delay: 55 });
    await p.waitForTimeout(500);

    const found = await section();
    const live = await p.evaluate(() => ({
      v: (document.getElementById("pkgSearchInput") || {}).value,
      f: document.activeElement && document.activeElement.id,
    }));
    assertEqual(live.v, "субтитры", "поле поиска потеряло набранное");
    assertEqual(live.f, "pkgSearchInput", "после ввода фокус ушёл из поля поиска");
    assert(found.cards > 0 && found.cards < all.cards,
      `поиск не сузил раздел: было ${all.cards}, стало ${found.cards}`);
    assert(found.screens < all.screens / 2,
      `после поиска раздел всё ещё на ${found.screens.toFixed(1)} экрана — искать смысла нет`);

    /* Счётчики категорий сбоку обязаны показывать НАЙДЕННОЕ. Иначе «Фото 7» ведёт
       в категорию, где по запросу пусто, и цифра врёт. */
    const catNums = found.cats.map((t) => Number((t.match(/(\d+)\s*$/) || [])[1]) || 0);
    const catSum = catNums.reduce((a, x) => a + x, 0);
    assert(catSum <= found.cards * 2 && catSum > 0,
      "счётчики категорий не следуют за поиском: " + JSON.stringify(found.cats));

    /* Совпадение может лежать в другой категории — выбранная не должна молча
       победить запрос и показать пустоту. */
    await p.evaluate(() => { window.app.setPkgSearch(""); window.app.setPkgCatFilter("photo"); });
    await p.waitForTimeout(400);
    await p.evaluate(() => window.app.setPkgSearch("субтитры"));
    await p.waitForTimeout(500);
    const cross = await section();
    assert(cross.cards > 0, "найденное недостижимо: выбранная категория показала пустоту вместо совпадений");

    /* Раздел и мастер ищут по одним и тем же пакетам — расхождение означало бы, что
       на один запрос человек получает два разных ответа в зависимости от экрана. */
    await p.evaluate(() => window.app.setPkgSearch(""));
    await p.evaluate(() => { window.app.startWizard(); window.app.wizardSetData("step", 3); });
    await p.waitForTimeout(400);
    const wizardCards = await p.evaluate(() => {
      window.app.wizardSetData("pkgSearch", "субтитры");
      return [...document.querySelectorAll(".wizard-pkg-card")]
        .filter((c) => !/border-style:\s*dashed/.test(c.getAttribute("style") || "")).length;
    });
    await b.context.close();
    assertEqual(wizardCards, found.cards,
      "поиск по пакетам в мастере и в разделе дал разные ответы на один запрос");
  });

  /* Подсунуть объём: писать в localStorage и перезагружать НЕЛЬЗЯ — на выгрузке
     страница пишет свой снимок состояния поверх, и подсунутое молча пропадает.
     Открываем вторую вкладку: она читает хранилище заново. */
  await test("главная: вход с движением один раз, числа не врут ни в один кадр, «меньше движения» уважается", async () => {
    /* 27.09.2026, владелец: «нужна современная анимация красивая». Каскад
       блоков, набегающие числа, прорисовка графиков — но с тремя условиями,
       которые и проверяем:
       1) только на ВХОД: render() зовётся на любое действие, и каскад на каждом
          превратил бы главную в мигающую гирлянду;
       2) настоящее число стоит в тексте с первого кадра — его читают
          скринридер, копирование и тесты money (через 120 мс после входа);
          набегает только нарисованное поверх;
       3) при «уменьшить движение» в системе ничего не двигается. */
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 1000, seedDemo: true });
    try {
      const p = b.page;
      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(400);
      /* Элемент с СОБСТВЕННОЙ прозрачностью — для проверки «без вспышки» ниже.
         Делаем его сами, а не ищем в дизайне: приглушённые блоки на главной
         приходят и уходят с переделками (28.09 пропали пустые этапы на .5), а
         проверять надо поведение анимации, а не нынешний вид страницы. */
      await p.addStyleTag({ content: "#appContent .db-header { opacity: .5; }" });

      // Вход — первый кадр.
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(60);
      const старт = await p.evaluate(() => {
        const root = document.getElementById("appContent");
        const vals = [...root.querySelectorAll(".db-stat-value")];
        return {
          вход: root.classList.contains("home-enter"),
          помечено: root.querySelectorAll("[data-enter]").length,
          считают: root.querySelectorAll(".db-stat-value.is-counting").length,
          тексты: vals.map((v) => v.textContent.trim()),
          // Набегают только числа от десяти — у них финальное значение не ноль,
          // и ноль в ТЕКСТЕ здесь мог появиться лишь от счётчика, писавшего в текст.
          // (У демо «Расходы / мес» честно 0 ₽ — такие не набегают и не мешают.)
          текстыСчитающих: vals.filter((v) => v.classList.contains("is-counting")).map((v) => v.textContent.trim()),
        };
      });
      assert(старт.вход, "при входе на главную движение не запустилось");
      assert(старт.помечено >= 5, "каскадом помечено слишком мало блоков: " + старт.помечено);
      assert(старт.считают >= 1, "ни одно число не набегает — счётчик не запустился");
      assert(!старт.текстыСчитающих.some((x) => /^[-−]?0\s*(₽|%)?$/.test(x)),
        "в ТЕКСТЕ плитки стоит ноль на полпути, а не настоящая сумма: " + JSON.stringify(старт.текстыСчитающих));

      /* Блок с собственной прозрачностью (шапка на .5, выставлена выше) вход не
         должен «вспыхивать» до полной яркости. С конечным кадром opacity:1 так
         и было: приглушённые пустые этапы воронки на время входа загорались, а
         после снятия класса резко гасли обратно. */
      const пик = await p.evaluate(() => new Promise((resolve) => {
        const el = document.querySelector("#appContent .db-header");
        if (!el) { resolve(null); return; }
        let max = 0; const t0 = performance.now();
        const tick = () => {
          max = Math.max(max, Number(getComputedStyle(el).opacity));
          if (performance.now() - t0 < 1200) requestAnimationFrame(tick); else resolve(max);
        };
        requestAnimationFrame(tick);
      }));
      assert(пик !== null, "на главной нет шапки для проверки");
      assert(пик <= 0.52, "приглушённый блок вспыхивает при входе до " + пик);

      // Конец входа: всё на месте, ничего не считает, класс снят.
      await p.waitForTimeout(700);
      const конец = await p.evaluate(() => {
        const root = document.getElementById("appContent");
        return {
          вход: root.classList.contains("home-enter"),
          считают: root.querySelectorAll(".db-stat-value.is-counting").length,
          тексты: [...root.querySelectorAll(".db-stat-value")].map((v) => v.textContent.trim()),
          /* Не «прозрачность < 1»: пустые этапы воронки приглушены до .5 по
             дизайну. Мерим то, что важно, — не зависла ли анимация. */
          зависших: [...root.querySelectorAll("[data-enter]")]
            .filter((x) => x.getAnimations().length > 0).length,
        };
      });
      assert(!конец.вход, "класс входа остался висеть после анимации");
      assertEqual(конец.считают, 0, "счётчики не закончились");
      assertEqual(конец.зависших, 0, "после входа у блоков остались незавершённые анимации");
      assertEqual(JSON.stringify(конец.тексты), JSON.stringify(старт.тексты),
        "числа в тексте изменились за время анимации — значит, счётчик писал в сам текст");

      // Повторная отрисовка на той же главной — без каскада.
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(60);
      const повтор = await p.evaluate(() => ({
        вход: document.getElementById("appContent").classList.contains("home-enter"),
        считают: document.querySelectorAll(".db-stat-value.is-counting").length,
      }));
      assert(!повтор.вход && повтор.считают === 0,
        "повторная отрисовка главной снова запустила вход: " + JSON.stringify(повтор));

      /* Свечение за курсором не должно подкрашивать текст. Владелец 28.09:
         «не должно перекрывать весь текст и графику». Мерим РЕЗУЛЬТАТ, а не
         способ, — и мерим ЯДРО букв: в кадре до наведения берём пиксели точно
         цвета текста, в кадре под курсором смотрим, насколько сдвинулись именно
         они. Пятно ПОД текстом меняет только фон вокруг букв (сдвиг 0); пятно
         ПОВЕРХ красит сами буквы (замер: 11–12).
         Первая версия проверки брала «самый белый пиксель» — а набор идёт в
         светлой теме, где буквы тёмные и самый белый пиксель — это фон. Она
         проходила и с дефектом; проверено поломкой. */
      const сдвигЯдра = async (sel) => {
        const el = await p.$(sel);
        if (!el) return null;
        await el.scrollIntoViewIfNeeded();
        await p.mouse.move(2, 2);
        await p.waitForTimeout(450);
        const bb = await el.boundingBox();
        const clip = { x: Math.round(bb.x), y: Math.round(bb.y), width: Math.max(4, Math.round(bb.width)), height: Math.max(4, Math.round(bb.height)) };
        const до = (await p.screenshot({ clip })).toString("base64");
        await p.mouse.move(clip.x + clip.width / 2, clip.y + clip.height / 2, { steps: 4 });
        await p.waitForTimeout(550);
        // Карточка под курсором приподнимается на 2px — кадр «после» снимаем по
        // НОВОМУ положению, иначе буквы не совпадут с собой и сдвиг будет ложным.
        const bb2 = await el.boundingBox();
        const после = (await p.screenshot({ clip: { ...clip, x: Math.round(bb2.x), y: Math.round(bb2.y) } })).toString("base64");
        return p.evaluate(async ([s, a, b2]) => {
          const col = getComputedStyle(document.querySelector(s)).color.match(/\d+/g).slice(0, 3).map(Number);
          const px = async (b64) => {
            const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
            const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
            const x = c.getContext("2d"); x.drawImage(img, 0, 0);
            return x.getImageData(0, 0, c.width, c.height).data;
          };
          const A = await px(a), B = await px(b2);
          let n = 0, sum = 0;
          for (let i = 0; i < A.length; i += 4) {
            if (Math.hypot(A[i] - col[0], A[i + 1] - col[1], A[i + 2] - col[2]) < 12) {
              n++; sum += Math.hypot(B[i] - A[i], B[i + 1] - A[i + 1], B[i + 2] - A[i + 2]);
            }
          }
          return { ядро: n, сдвиг: n ? sum / n : null };
        }, [sel, до, после]);
      };
      // Сумма без своего цвета — «Воронка»: у неё нет инлайновой окраски.
      const естьВоронка = await p.evaluate(() => {
        const t = [...document.querySelectorAll(".db-stat")].find((x) => /Воронка/.test(x.textContent || ""));
        if (!t) return false;
        t.querySelector(".db-stat-value").id = "probeFunnelValue";
        return true;
      });
      assert(естьВоронка, "на главной нет плитки «Воронка»");
      const плитка = await сдвигЯдра("#probeFunnelValue");
      assert(плитка.ядро >= 30, "не нашёл букв суммы для замера: " + JSON.stringify(плитка));
      assert(плитка.сдвиг <= 3,
        `свечение ложится ПОВЕРХ текста плитки: буквы сдвинулись по цвету на ${плитка.сдвиг.toFixed(1)}`);

      // То же на карточке сделки: сумма «Бюджет».
      const естьКарточка = await p.evaluate(() => {
        const v = document.querySelector(".deal-card .deal-card-stat .val");
        if (!v) return false;
        v.id = "probeCardValue";
        return true;
      });
      if (естьКарточка) {
        const карточка = await сдвигЯдра("#probeCardValue");
        assert(карточка.ядро >= 30, "не нашёл букв суммы карточки: " + JSON.stringify(карточка));
        assert(карточка.сдвиг <= 3,
          `свечение ложится ПОВЕРХ текста карточки: буквы сдвинулись по цвету на ${карточка.сдвиг.toFixed(1)}`);
      }
      await p.mouse.move(2, 2);

      // «Уменьшить движение» — вход не запускается.
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(300);
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(60);
      const тихо = await p.evaluate(() => ({
        вход: document.getElementById("appContent").classList.contains("home-enter"),
        считают: document.querySelectorAll(".db-stat-value.is-counting").length,
      }));
      assert(!тихо.вход && тихо.считают === 0,
        "при «уменьшить движение» главная всё равно двигается: " + JSON.stringify(тихо));
      assertEqual(b.errors.length, 0, "исключения на странице: " + b.errors.join(" | "));
    } finally {
      await b.context.close();
    }
  });

  await test("главная: лента этапов — прежние плитки, цвет этапа только у занятых", async () => {
    /* 28.09.2026. Две переделки ленты (плитки разной ширины, затем полоса-
       воронка) владелец отклонил: «изначально было лучше». Лента — прежняя
       ровная сетка плиток в порядке воронки; добавлена только тонкая полоска
       цвета этапа у ЗАНЯТЫХ плиток — тот же цвет, что полоса статуса на
       карточке сделки. Пустой этап её не получает: цвет ему ни к чему. */
    const день = (n) => {
      const t2 = new Date(); t2.setDate(t2.getDate() + n);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const { ctx, p } = await bootWithState(`
      const mk = (id, status, total) => ({
        id, name: "Сделка " + id, client: "Клиент", total, paid: 0, crmStatus: status,
        deadline: "${день(20)}", createdAt: "${день(-30)}", updatedAt: "${день(-3)}",
        snapshot: { project: { name: "Сделка " + id, crmStatus: status }, selected: {}, payments: [], expenses: [], tasks: [] },
      });
      st.savedProjects = [mk("w1", "В работе", 30000), mk("w2", "В работе", 30000), mk("o1", "Оплата", 900000)];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.crmFilter = "all"; st.view = "home";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2200);
      const r = await p.evaluate(() => {
        const tiles = [...document.querySelectorAll(".crm-home-funnel > .funnel-stage")];
        const info = (name) => {
          const t = tiles.find((x) => (x.querySelector("h3") || {}).textContent.trim() === name);
          return t ? { shadow: getComputedStyle(t).boxShadow, w: Math.round(t.getBoundingClientRect().width) } : null;
        };
        return {
          плиток: tiles.length,
          work: info("В работе"), lead: info("Лид"), pay: info("Оплата"),
          порядок: tiles.map((x) => (x.querySelector("h3") || {}).textContent.trim()),
        };
      });
      assert(r.плиток >= 11, "плиток в ленте меньше этапов воронки: " + r.плиток);
      assertEqual(r.work.w, r.lead.w, "в покое плитки ленты разной ширины — должна быть ровная сетка");
      assert(/inset/.test(r.work.shadow), "у занятого этапа нет полоски цвета: " + r.work.shadow);
      assert(!/inset/.test(r.lead.shadow), "пустой этап получил полоску цвета: " + r.lead.shadow);
      const i = (n) => r.порядок.indexOf(n);
      assert(i("Лид") < i("В работе") && i("В работе") < i("Сдано") && i("Сдано") < i("Оплата"),
        "порядок этапов в ленте нарушен: " + r.порядок.join(" → "));

      /* Наведение (владелец 28.09: «блоки могут растягиваться при наведении?»,
         затем раздвигание с превью отклонил): плитка «всплывает» — крупнее и
         поверх ленты, соседи стоят на месте и не обрезаются. */
      const прямоугольник = (name) => p.evaluate((n) => {
        const t = [...document.querySelectorAll(".crm-home-funnel > .funnel-stage")]
          .find((x) => (x.querySelector("h3") || {}).textContent.trim() === n);
        const b = t.getBoundingClientRect();
        return { x: Math.round(b.x), w: Math.round(b.width), h: Math.round(b.height) };
      }, name);
      const плитка = async (name) => {
        const all = await p.$$(".crm-home-funnel > .funnel-stage");
        for (const t of all) if ((await t.$eval("h3", (h) => h.textContent.trim())) === name) return t;
        return null;
      };
      const соседДо = await прямоугольник("Сдано");
      const доНаведения = await прямоугольник("В работе");
      await (await плитка("В работе")).hover();
      await p.waitForTimeout(600);
      const всплыла = await прямоугольник("В работе");
      const соседПосле = await прямоугольник("Сдано");
      assert(всплыла.w > доНаведения.w * 1.03 && всплыла.h > доНаведения.h * 1.03,
        `плитка под курсором не всплыла: ${JSON.stringify(всплыла)} против ${JSON.stringify(доНаведения)}`);
      assertEqual(JSON.stringify(соседПосле), JSON.stringify(соседДо),
        "соседняя плитка сдвинулась или сжалась — всплытие не должно трогать соседей");
      assertEqual(await p.evaluate(() => getComputedStyle(document.querySelector(".crm-home-funnel")).display), "grid",
        "лента перестала быть ровной сеткой");
    } finally {
      await ctx.close();
    }
  });

  await test("главная: собираемость без переплаты, ряды плиток ровные, клиент подсвечивается в кольце", async () => {
    /* 28.09.2026, по скриншоту владельца с живыми данными.
       1) «Собрано всего 101%»: по части сделок оплачено больше их суммы, и
          переплата одних прятала недоплату других. Доля — в пределах суммы
          каждой сделки, переплата — отдельно; «Финансы» считают так же
          (одна функция collectionStats вместо четырёх копий).
       2) Ряд плиток читался лесенкой: у плиток с мини-графиком число и подпись
          стояли ниже, чем у соседей без него.
       3) Наведение на клиента в «Топ клиентов» — его сегмент кольца выделен,
          в центре его доля и имя. */
    const день = (n) => {
      const t2 = new Date(); t2.setDate(t2.getDate() + n);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const { ctx, p } = await bootWithState(`
      const mk = (id, status, total, paid, client, payDay) => ({
        id, name: "Проект " + id, client, total, paid, crmStatus: status,
        deadline: "${день(10)}", createdAt: "${день(-120)}", updatedAt: "${день(-3)}",
        snapshot: { project: { name: "Проект " + id, crmStatus: status, client }, selected: {},
          payments: paid ? [{ id: "p" + id, date: payDay, amount: paid, title: "Оплата" }] : [],
          expenses: [], tasks: [] },
      });
      st.savedProjects = [
        mk("a", "Завершённые", 100000, 150000, "Лукойл", "${день(-20)}"),
        mk("b", "Завершённые", 200000, 200000, "Арина", "${день(-40)}"),
        mk("c", "Оплата", 100000, 20000, "Рома", "${день(-10)}"),
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.view = "home";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(400);
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2300);
      const r = await p.evaluate(() => {
        const tiles = [...document.querySelectorAll(".db-stat")];
        const coll = tiles.find((t) => /Собрано всего/.test(t.textContent));
        const rows = {};
        tiles.forEach((t) => {
          const top = Math.round(t.getBoundingClientRect().top);
          const d = t.querySelector(".db-stat-delta");
          (rows[top] = rows[top] || []).push(d ? Math.round(d.getBoundingClientRect().top) : null);
        });
        return {
          собрано: coll ? coll.textContent.replace(/\s+/g, " ").trim() : "",
          подсказка: coll ? [...coll.querySelectorAll("[title]")].map((x) => x.getAttribute("title")).join(" | ") : "",
          разбросПодписей: Object.values(rows).map((ys) => Math.max(...ys) - Math.min(...ys)),
        };
      });
      // Выставлено 400 000; получено в пределах сумм: 100 000 + 200 000 + 20 000 = 320 000 → 80%.
      // «В лоб» было бы (150 000 + 200 000 + 20 000) / 400 000 = 93%.
      assert(/80%/.test(r.собрано), "собираемость посчитана с переплатой: " + r.собрано);
      // Строку «переплата … · N сделок» под плиткой владелец 28.09 убрал —
      // сумма переплаты осталась в подсказке.
      assert(!/переплата/i.test(r.собрано), "под плиткой снова строка про переплату: " + r.собрано);
      assert(/Переплата 50\s000\s₽/.test(r.подсказка), "переплаты нет и в подсказке: " + r.подсказка);
      assert(r.разбросПодписей.every((d) => d <= 1),
        "подписи в ряду плиток стоят на разной высоте: " + JSON.stringify(r.разбросПодписей));

      // Клиент в топе подсвечивает свой сегмент и называет себя в центре кольца.
      const row = await p.$('.db-client-row[data-seg="1"]');
      assert(row, "в «Топ клиентов» нет второй строки");
      const имя = await row.$eval(".db-top-name", (x) => x.textContent.trim());
      await row.hover();
      await p.waitForTimeout(500);
      const кольцо = await p.evaluate(() => ({
        прозрачности: [...document.querySelectorAll(".db-clients-donut .donut-seg")].map((s) => Number(getComputedStyle(s).opacity)),
        центр: [...document.querySelectorAll(".db-clients-donut-center")]
          .filter((c) => Number(getComputedStyle(c).opacity) > .5).map((c) => c.textContent.replace(/\s+/g, " ").trim()),
      }));
      assert(кольцо.прозрачности[1] > .9 && кольцо.прозрачности.filter((o, i) => i !== 1).every((o) => o < .5),
        "наведение на клиента не выделило его сегмент: " + JSON.stringify(кольцо.прозрачности));
      assertEqual(кольцо.центр.length, 1, "в центре кольца видно не одну подпись: " + JSON.stringify(кольцо.центр));
      assert(кольцо.центр[0].includes(имя), `в центре кольца не «${имя}»: ` + кольцо.центр[0]);

      // «Финансы» считают так же и называют переплату в «Что важно» (вкладка «Аналитика»).
      await p.mouse.move(2, 2);
      await p.evaluate(() => { window.app.setGFinSubTab("analytics"); window.app.go("global-finances"); });
      await p.waitForTimeout(900);
      const фин = await p.evaluate(() => (document.getElementById("appContent").textContent || "").replace(/\s+/g, " "));
      assert(/Переплата 50\s000\s₽/.test(фин), "«Финансы» не называют переплату");
      assert(!/93%/.test(фин), "«Финансы» по-прежнему считают собираемость с переплатой (93%)");
    } finally {
      await ctx.close();
    }
  });

  await test("главная: «Доход и расходы» листается, возвращается «Сейчас», 6/12 мес, сравнение с прошлым периодом", async () => {
    /* 28.09.2026, владелец: «проработай тут навигацию и дизайн с анимацией и
       функционалом». Было: стрелки 22px после метки «апр – сен» (без года —
       год назад выглядел так же), назад — столько кликов, сколько уходил,
       текущий месяц ничем не отмечен, суммы без направления, «Все операции»
       вели в раздел без дат показанного периода. */
    const мес = (back) => {
      const t2 = new Date(); t2.setDate(1); t2.setMonth(t2.getMonth() - back); t2.setDate(5);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const payments = [], expenses = [];
    for (let k = 0; k < 12; k++) {
      payments.push({ id: "p" + k, date: мес(k), amount: 100000 + k * 10000, title: "Оплата" });
      if (k % 2 === 0) expenses.push({ id: "e" + k, date: мес(k), amount: 20000, title: "Аренда" });
    }
    const { ctx, p } = await bootWithState(`
      st.savedProjects = [{ id: "m1", name: "Годовой клиент", client: "Лукойл", total: 3000000, paid: 0,
        crmStatus: "В работе", createdAt: "${мес(13)}", updatedAt: "${мес(0)}",
        snapshot: { project: { name: "Годовой клиент", client: "Лукойл", crmStatus: "В работе" }, selected: {},
          payments: ${JSON.stringify(payments)}, expenses: ${JSON.stringify(expenses)}, tasks: [] } }];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.dbChartOffset = 0; st.dbChartSpan = 6; st.view = "home";
    `, { width: 1440, height: 1000 });
    const read = () => p.evaluate(() => {
      const panel = document.querySelector(".db-money-panel");
      const cols = [...panel.querySelectorAll(".db-chart-col")];
      const delta = (s) => { const d = panel.querySelector(`.db-money-sum[data-series="${s}"] .db-delta`); return d ? d.className + " | " + d.textContent.trim() : ""; };
      return {
        период: (panel.querySelector(".db-chart-range") || {}).textContent || "",
        сейчас: !!panel.querySelector(".db-chart-now"),
        впередЗакрыто: panel.querySelectorAll(".db-chart-pager .db-chart-nav-btn")[1].disabled,
        колонок: cols.length,
        текущийПоследний: cols.length > 0 && cols[cols.length - 1].classList.contains("is-now"),
        текущихВсего: cols.filter((c) => c.classList.contains("is-now")).length,
        доход: delta("rev"), расход: delta("exp"),
        длина: [...panel.querySelectorAll(".db-chart-span-btn")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent.trim()).join(),
      };
    });
    try {
      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(300);
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2300);
      const год = String(new Date().getFullYear());
      const r0 = await read();
      assert(r0.период.includes(год), "в периоде нет года: " + r0.период);
      assert(!r0.сейчас && r0.впередЗакрыто, "на текущем периоде видна «Сейчас» или открыта стрелка вперёд: " + JSON.stringify(r0));
      assertEqual(r0.колонок, 6, "по умолчанию не шесть месяцев");
      assert(r0.текущийПоследний && r0.текущихВсего === 1, "текущий месяц не отмечен последней колонкой: " + JSON.stringify(r0));
      // Доход: 750 000 против 1 110 000 полугодием раньше → ↓ 32%, и это плохо.
      // Расход: 60 000 против 60 000 → без изменения.
      assert(/is-down/.test(r0.доход) && /is-bad/.test(r0.доход) && /32%/.test(r0.доход), "сравнение дохода: " + r0.доход);
      assert(/is-flat/.test(r0.расход) && /0%/.test(r0.расход), "сравнение расхода: " + r0.расход);

      // Назад на месяц — график ПРОЕЗЖАЕТ колонку (анимация), появляется «Сейчас».
      await p.click(".db-chart-pager .db-chart-nav-btn.is-prev");
      const анимация = await p.evaluate(() => getComputedStyle(document.querySelector(".db-money-panel .db-chart-col")).animationName);
      assert(/dbColFromLeft/.test(анимация), "листание назад без съезда колонок: " + анимация);
      await p.click(".db-chart-pager .db-chart-nav-btn.is-prev");
      await p.waitForTimeout(800);
      const r1 = await read();
      assert(r1.период !== r0.период, "стрелка назад не сменила период");
      assert(r1.сейчас && !r1.впередЗакрыто, "после шага назад нет «Сейчас» или закрыта стрелка вперёд: " + JSON.stringify(r1));
      assertEqual(r1.текущихВсего, 0, "текущий месяц отмечен, хотя его нет в периоде");

      // «Сейчас» возвращает одним нажатием, сколько бы ни ушли.
      await p.click(".db-chart-now");
      await p.waitForTimeout(800);
      const r2 = await read();
      assertEqual(r2.период, r0.период, "«Сейчас» не вернуло к последним месяцам");
      assert(!r2.сейчас, "«Сейчас» осталась после возврата");

      // Двенадцать месяцев. За год раньше данных нет — сравнения нет, а не «+∞%».
      await p.click(".db-chart-span-btn:not(.is-active)");
      await p.waitForTimeout(800);
      const r3 = await read();
      assertEqual(r3.колонок, 12, "«12 мес» не показало двенадцать месяцев");
      assertEqual(r3.длина, "12 мес", "переключатель не отметил «12 мес»");
      assertEqual(r3.доход, "", "сравнение с пустым прошлым годом: " + r3.доход);

      // «Операции за период» — «Финансы» с датами показанного года.
      await p.click(".db-money-foot .btn");
      await p.waitForTimeout(700);
      const с = await p.evaluate(() => { const i = document.querySelector('input[type="date"][title="С"]'); return i ? i.value : ""; });
      assertEqual(с, мес(11).slice(0, 8) + "01", "«Операции за период» открыли «Финансы» не с начала периода");
    } finally {
      await ctx.close();
    }
  });

  await test("настройки: валюта — одна на студию, КП и оплата — своей вкладкой, установка — в «Интеграциях»", async () => {
    /* 29.09.2026, владелец: «по логике "Валюта" стоит на своём месте?» и
       «проверь всю логику по навигации там». Валюта из «Настроек» писалась в
       ОТКРЫТУЮ сделку, а знак брали все суммы: главная показывала «76 750 $»
       (рубли под чужим знаком), другая сделка возвращала «₽». Подпись и
       оплата аванса в КП лежали в «Компании», установка приложения — в
       «Интеграциях». */
    const { ctx, p } = await bootWithState(`
      const mk = (id, cur) => ({ id, name: "Сделка " + id, client: "Клиент " + id, total: 100000, paid: 40000,
        crmStatus: "В работе", createdAt: "2026-08-01", updatedAt: "2026-09-01",
        snapshot: { project: { name: "Сделка " + id, client: "Клиент " + id, crmStatus: "В работе", currency: cur }, selected: {},
          payments: [{ id: "p" + id, date: "2026-09-05", amount: 40000, title: "Аванс" }], expenses: [], tasks: [] } });
      st.savedProjects = [mk("a", "€"), mk("b", "₽")];
      st.project = { ...(st.project || {}), currency: "€" };
      if (st.company) delete st.company.currency;
      st.activeProjectId = ""; st.view = "home";
    `, { width: 1440, height: 1000 });
    const знаки = () => p.evaluate(() => [...document.querySelectorAll(".db-stat-value, .db-money-sum b")]
      // Только суммы: число со знаком валюты в конце. Счётчики («2», «0») и доли — мимо.
      .map((x) => x.textContent.trim()).filter((s) => /\d\s*[^\d\s%]$/.test(s)).map((s) => s.slice(-1)));
    try {
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2200);
      // То, что человек видел до переноса (знак открытой сделки), переехало в студию.
      const з0 = await знаки();
      assert(з0.length > 0 && з0.every((s) => s === "€"), "после переноса не € на главной: " + з0.join(","));

      await p.evaluate(() => window.app.selectCurrency("$"));
      await p.evaluate(() => window.app.loadSavedProject("b"));
      await p.waitForTimeout(600);
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2200);
      const з1 = await знаки();
      assert(з1.length > 0 && з1.every((s) => s === "$"), "открыл другую сделку — знак сменился: " + з1.join(","));

      const вкладка = async (id) => {
        await p.evaluate((t) => { window.app.go("settings"); window.app._setSettingsTab(t); }, id);
        await p.waitForTimeout(400);
        return p.evaluate(() => ({
          т: document.getElementById("appContent").textContent.replace(/\s+/g, " "),
          подпись: !!document.getElementById("hideProposalBranding"),
          валюта: (document.querySelector(".currency-select-btn span") || {}).textContent || "",
          вкладки: [...document.querySelectorAll('.seg-switch [role="tab"]')].map((b) => b.textContent.trim()),
        }));
      };
      const comp = await вкладка("company");
      assert(comp.вкладки.includes("КП и договоры"), "нет вкладки «КП и договоры»: " + comp.вкладки.join(", "));
      /* Валюта — во вкладке «Финансы», а не соседом логотипа в «Компании»
         (владелец 30.09.2026: «Валюта не тут должна быть»). */
      assert(!comp.валюта, "валюта снова в «Компании»: " + comp.валюта);
      const fin = await вкладка("finance");
      assert(/^\$/.test(fin.валюта.trim()), "в «Финансах» валюта не студии: " + fin.валюта);
      await вкладка("company"); // логотип ниже проверяется в «Компании»
      assert(!comp.подпись && !/Оплата аванса в КП/.test(comp.т), "подпись или оплата аванса остались в «Компании»");
      /* Превью логотипа показывает то же, что шапка КП: относительный путь и
         svg тоже (у владельца 29.09 «logo-icon.svg» стоял заглушкой), а
         неоткрывшуюся картинку — честной пометкой. */
      const лого = async (v) => {
        await p.fill('input[data-key="logoUrl"]', v);
        await p.waitForTimeout(500);
        return p.evaluate(() => {
          const box = document.querySelector(".set-logo-preview");
          const img = box && box.querySelector("img");
          return { видно: !!img && img.naturalWidth > 0 && !box.classList.contains("is-broken"), битая: !!box && box.classList.contains("is-broken") };
        });
      };
      const хорошее = await лого("logo-icon.svg");
      assert(хорошее.видно, "превью не показало svg по относительному пути: " + JSON.stringify(хорошее));
      const плохое = await лого("net-takogo-fajla.png");
      assert(плохое.битая && !плохое.видно, "битый адрес логотипа не помечен: " + JSON.stringify(плохое));
      await p.fill('input[data-key="logoUrl"]', "");
      const kp = await вкладка("kp");
      assert(kp.подпись && /Оплата аванса в КП/.test(kp.т) && /Тексты для клиента/.test(kp.т), "во вкладке «КП и договоры» не всё: подпись, оплата, тексты");
      const вид = await вкладка("appearance");
      assert(!/Установить ADERVIS/.test(вид.т), "установка приложения снова в «Оформлении»");
      const инт = await вкладка("integrations");
      assert(/Установить ADERVIS/.test(инт.т), "установки приложения нет в «Интеграциях» (владелец 30.09.2026)");
    } finally {
      await ctx.close();
    }
  });

  await test("смета: у позиции с фиксированной ценой есть количество (смены монтажа), у строки — дата", async () => {
    /* 29.09.2026, отзыв Амбассадора со скриншотом: своя позиция «Монтаж/смена»
       получила фиксированную цену «за комплект», количества не было — три
       смены монтажа он вписывал общей суммой. И: «хорошо бы позиции в смете
       к дате прикручивать». Плюс перенос: у старой строки с фиксированной
       ценой в qty могло лежать 10 — сумма не должна вырасти вдесятеро. */
    const { ctx, p } = await bootWithState(`
      st.customItems = [...(st.customItems || []), { id: "cm_montage", name: "Монтаж/смена", desc: "",
        category: "post", section: "post", calcModel: "fixed", price: 10000, unit: "смена", stage: "post" }];
      st.selected = {
        cm_montage: { id: "cm_montage", qty: 1, price: 10000, cost: 0, stageId: "post", lineName: "Монтаж/смена" },
        color: { id: "color", qty: 10, price: 3500, cost: 0, stageId: "post", lineName: "Цветокоррекция" },
      };
      st.estimateOrder = ["cm_montage", "color"];
      st.lineCollapsed = { cm_montage: false, color: false };
      delete st.fixedQtyNormalized;
      st.view = "estimate";
    `, { width: 1440, height: 1000 });
    const line = (id) => p.evaluate((id) => {
      const el = document.querySelector('[data-line="' + id + '"]');
      if (!el) return null;
      const qty = el.querySelector('[data-key="qty"]');
      const lbl = qty && qty.closest(".field") ? qty.closest(".field").querySelector("label").textContent.trim() : "";
      return {
        сумма: (el.querySelector(".price") || {}).textContent || "",
        кол: qty ? qty.value : null, подпись: lbl,
        формула: (el.querySelector(".line-calc .u-meta") || {}).textContent || "",
        дата: (el.querySelector(".line-date-meta") || {}).textContent || "",
        поле: (el.querySelector('[data-key="date"]') || {}).value || "",
      };
    }, id);
    try {
      await p.evaluate(() => window.app.go("estimate"));
      await p.waitForTimeout(500);
      // Перенос: количество 10 у фиксированной цены в сумму не шло — и не пойдёт.
      const цвет = await line("color");
      assert(цвет, "строки «Цветокоррекция» нет в смете");
      assert(/3\s500/.test(цвет.сумма) && !/35\s000/.test(цвет.сумма), "старая строка подорожала после переноса: " + цвет.сумма);
      assertEqual(цвет.кол, "1", "у старой строки не сброшено количество, которого в сумме не было");

      const м0 = await line("cm_montage");
      assertEqual(м0.подпись, "Смен", "поле количества у «Монтаж/смена» подписано не сменами: " + м0.подпись);
      await p.fill('[data-line="cm_montage"] [data-key="qty"]', "3");
      await p.press('[data-line="cm_montage"] [data-key="qty"]', "Tab");
      await p.waitForTimeout(500);
      const м1 = await line("cm_montage");
      assert(/30\s000/.test(м1.сумма), "три смены монтажа не дали 30 000 ₽: " + м1.сумма);
      assert(/10\s000\s₽\s×\s3\sсмены/.test(м1.формула), "в расчёте нет «10 000 ₽ × 3 смены»: " + м1.формула);

      // Новая позиция получает дату добавления; видна под названием и в поле.
      await p.evaluate(() => window.app.addItem("sound_post"));
      await p.waitForTimeout(500);
      await p.evaluate(() => { const el = document.querySelector('[data-line="sound_post"] .line-collapse-btn.collapsed'); if (el) el.click(); });
      await p.waitForTimeout(300);
      const нов = await line("sound_post");
      const сегодня = await p.evaluate(() => { const d = new Date(); const z = (x) => String(x).padStart(2, "0"); return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()); });
      assert(нов, "новая позиция не появилась в смете");
      assertEqual(нов.поле, сегодня, "у новой позиции нет даты добавления");
      assert(/\d{4}/.test(нов.дата), "дата не видна под названием позиции: " + нов.дата);
      // У старых строк дату не выдумываем.
      assertEqual((await line("color")).дата, "", "старой строке выдумана дата");
    } finally {
      await ctx.close();
    }
  });

  await test("смета: монтаж — одна позиция, «Как считать: За ролик · Сменами · По часам», смены по датам", async () => {
    /* 29.09.2026. Амбассадор: «надо посчитать монтаж сменами, как у оператора»
       и «делаю в каталоге монтаж/смена, и в смете их отдельно столько штук,
       сколько смен» + «понимать, в какой день какой расход». Владелец: «чтобы
       не путались на монтажёре и монтаже видео». Одна позиция с выбором
       способа расчёта; смены раскладываются по датам внутри строки.
       Плюс «200 позиций» было вписано числом в семи местах. */
    const { ctx, p } = await bootWithState(String.raw`
      st.selected = { edit: { id: "edit", qty: 1, price: 6000, cost: 0, stageId: "post", lineName: "Монтаж ролика",
        durationPreset: "60", customDurationSec: 60, videoType: "standard", complexity: "standard", sourceCount: 1, cameraCount: 1 } };
      st.estimateOrder = ["edit"]; st.lineCollapsed = { edit: false }; st.view = "estimate";
    `, { width: 1440, height: 1000 });
    const line = () => p.evaluate(() => {
      const el = document.querySelector('[data-line="edit"]');
      if (!el) return null;
      const shifts = el.querySelector('[data-key="shifts"]');
      return {
        сумма: (el.querySelector(".price") || {}).textContent || "",
        режим: (el.querySelector(".bill-mode-btn.is-active") || {}).textContent || "",
        формула: (el.querySelector(".line-calc .u-meta") || {}).textContent || "",
        смены: shifts ? { value: shifts.value, ro: shifts.readOnly } : null,
        даты: [...el.querySelectorAll('.work-date input[type="date"]')].map((i) => i.value),      // 09.12: рядом своё поле календаря (дд.мм.гггг), считаем только родные
        параметрыМонтажа: /Тип видео/.test(el.textContent),
        мета: (el.querySelector(".line-date-meta") || {}).textContent || "",
      };
    });
    try {
      await p.evaluate(() => window.app.go("estimate"));
      await p.waitForTimeout(500);
      const r0 = await line();
      assert(r0, "строки «Монтаж ролика» нет в смете");
      assertEqual(r0.режим.trim(), "За ролик", "по умолчанию монтаж считается не «за ролик»: " + r0.режим);
      assert(/6\s000/.test(r0.сумма) && r0.параметрыМонтажа, "«за ролик» сломался: " + r0.сумма);

      // Сменами: 3 смены по 10 000 ₽ = 30 000 ₽, параметры монтажа скрыты.
      await p.click('[data-line="edit"] .bill-mode-btn:nth-child(2)');
      await p.waitForTimeout(400);
      await p.fill('[data-line="edit"] [data-key="shifts"]', "3");
      await p.press('[data-line="edit"] [data-key="shifts"]', "Tab");
      await p.waitForTimeout(400);
      const r1 = await line();
      assert(/30\s000/.test(r1.сумма), "3 смены монтажа не дали 30 000 ₽: " + r1.сумма);
      assert(/× 3 смены × 1 чел\./.test(r1.формула), "в расчёте нет «× 3 смены × 1 чел.»: " + r1.формула);
      assert(!r1.параметрыМонтажа, "в режиме «Сменами» висят параметры «за ролик»");

      // По датам: разложить → 3 даты подряд; «+ смена» → 4 смены, число — только по датам.
      await p.click('[data-line="edit"] .work-dates button');
      await p.waitForTimeout(400);
      await p.click('[data-line="edit"] .work-date-add');
      await p.waitForTimeout(400);
      const r2 = await line();
      assertEqual(r2.даты.length, 4, "смены не разложились по датам: " + r2.даты.join(","));
      const день = (s) => new Date(s + "T00:00:00").getTime();
      assert(r2.даты.every((d, i) => i === 0 || день(d) - день(r2.даты[i - 1]) === 864e5), "даты не идут подряд: " + r2.даты.join(","));
      assert(/40\s000/.test(r2.сумма), "4 смены по датам не дали 40 000 ₽: " + r2.сумма);
      assert(r2.смены && r2.смены.ro && r2.смены.value === "4", "число смен не считается по датам: " + JSON.stringify(r2.смены));
      assert(/4 смены/.test(r2.мета), "в строке не видно диапазона и числа смен: " + r2.мета);

      // Убрать одну дату → 3 смены; вернуть «За ролик» → прежние 6 000 ₽.
      await p.click('[data-line="edit"] .work-date:nth-child(2) .work-date-x');
      await p.waitForTimeout(400);
      assert(/30\s000/.test((await line()).сумма), "убранная дата не уменьшила сумму");
      await p.click('[data-line="edit"] .bill-mode-btn:nth-child(1)');
      await p.waitForTimeout(400);
      assert(/6\s000/.test((await line()).сумма), "возврат к «За ролик» не вернул цену ролика");

      // Витрина тарифов берёт число позиций из каталога и склоняет его.
      await p.evaluate(() => window.app.go("plans"));
      await p.waitForTimeout(400);
      const текст = await p.evaluate(() => document.getElementById("appContent").innerText);
      const m = текст.match(/Полный каталог: (\d+) (\S+)/);
      assert(m, "на витрине нет строки «Полный каталог: N позиций»");
      const n = Number(m[1]), n10 = n % 10, n100 = n % 100;
      const ждём = n10 === 1 && n100 !== 11 ? "позиция" : n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14) ? "позиции" : "позиций";
      assertEqual(m[2], ждём, `«${n} ${m[2]}» — неверное склонение`);
    } finally {
      await ctx.close();
    }
  });

  await test("смета: «Монтажёр» — работник со ставкой за смену, как оператор", async () => {
    /* Владелец 29.09.2026: «"Монтажёр" добавил в список услуг? Пусть тоже будет
       как работник». Смена × смены × люди; у постпродакшна поле — «Смен». */
    const { ctx, p } = await bootWithState(`
      st.selected = { editor: { id: "editor", qty: 1, days: 3, people: 1, price: 10000, cost: 0, stageId: "post",
        lineName: "Монтажёр", crewBilling: "shift", shiftType: "full", hours: 2, overtimeHours: 0 } };
      st.estimateOrder = ["editor"]; st.lineCollapsed = { editor: false }; st.view = "estimate";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("estimate"));
      await p.waitForTimeout(500);
      const r = await p.evaluate(() => {
        const el = document.querySelector('[data-line="editor"]');
        if (!el) return null;
        const days = el.querySelector('[data-key="days"]');
        return {
          сумма: (el.querySelector(".price") || {}).textContent || "",
          подпись: days ? days.closest(".field").querySelector("label").textContent.trim() : "",
          формула: (el.querySelector(".line-calc .u-meta") || {}).textContent || "",
          переключатель: !!el.querySelector(".bill-mode"),
        };
      });
      assert(r, "позиции «Монтажёр» нет в каталоге");
      assert(/30\s000/.test(r.сумма), "три смены монтажёра не дали 30 000 ₽: " + r.сумма);
      assertEqual(r.подпись, "Смен", "у монтажёра поле подписано не «Смен»: " + r.подпись);
      assert(/× 3 смены × 1 чел\./.test(r.формула), "в расчёте нет «× 3 смены × 1 чел.»: " + r.формула);
      assert(!r.переключатель, "у работника со сменами лишний переключатель «Как считать»");
    } finally {
      await ctx.close();
    }
  });

  await test("обход 29.09: «без способа» словами, «Договоры» в меню, старый вид «crm» открывается главной", async () => {
    /* Обход разделов 29.09.2026: у поступления без способа оплаты в «Финансах»
       рисовалась пустая капсула (серая чёрточка, похожая на сбой); пункт меню
       назывался «Договора», а страница — «Договоры»; сохранённый вид «crm»
       (доска без пункта в меню) открывал приложение на экране-сироте. */
    const { ctx, p } = await bootWithState(`
      st.savedProjects = [{ id: "m1", name: "Сделка без способа", client: "К", total: 100000, paid: 50000, crmStatus: "В работе",
        createdAt: "2026-09-01", updatedAt: "2026-09-01",
        snapshot: { project: { name: "Сделка без способа", client: "К", crmStatus: "В работе" }, selected: {},
          payments: [{ id: "pm1", date: "2026-09-05", amount: 50000, title: "Аванс", method: "" }], expenses: [], tasks: [] } }];
      st.activeProjectId = ""; st.view = "crm";
    `, { width: 1440, height: 1000 });
    try {
      await p.waitForTimeout(600);
      assert(!(await p.$(".kanban")), "сохранённый вид «crm» снова открыл старую доску без пункта в меню");
      // Боковое меню с пунктами есть только со входом в аккаунт.
      const s = await bootWithSession(browser, baseUrl, { width: 1440, height: 900 });
      await s.page.waitForTimeout(500);
      const меню = await s.page.evaluate(() => [...document.querySelectorAll(".sidebar-nav-item .sidebar-label")].map((b) => b.textContent.trim()));
      await s.context.close();
      assert(меню.includes("Договоры") && !меню.some((t) => /Договора/.test(t)), "в меню не «Договоры»: " + меню.join(", "));
      await p.evaluate(() => { window.app.setGFinSubTab("transactions"); window.app.go("global-finances"); });
      await p.waitForTimeout(700);
      const ячейка = await p.evaluate(() => {
        // По названию СВОЕЙ сделки: в демо-данных тоже есть «Аванс» (со способом).
        const row = [...document.querySelectorAll(".fin-table tbody tr")].find((r) => /Сделка без способа/.test(r.textContent));
        const td = row && row.children[3];
        return td ? { текст: td.textContent.trim(), пустых: [...td.querySelectorAll(".type-badge")].filter((b) => !b.textContent.trim()).length } : null;
      });
      assert(ячейка, "строки поступления нет в таблице операций");
      assertEqual(ячейка.пустых, 0, "у поступления без способа снова пустая капсула");
      assert(/без способа/.test(ячейка.текст), "поступление без способа не названо словами: " + ячейка.текст);
    } finally {
      await ctx.close();
    }
  });

  await test("сделки: «+» открывает мастер окном поверх списка, служебная метка O!task вычищена", async () => {
    /* 28.09.2026, владелец:
       — «убрать импорт-o!task, удалить везде тег в проектах»: тег и заметку
         поставил скрипт переноса из O!task (16.07); тег лез в панель тегов.
         Тег удаляется у всех сделок, из заметки — только строки про O!task,
         своё, дописанное туда, остаётся;
       — «сделать кнопку «+» — будет открывать «новая сделка» поп-ап окном». */
    const { ctx, p } = await bootWithState(`
      const mk = (id, tags, note) => ({ id, name: "Сделка " + id, client: "Клиент", total: 100000, paid: 0,
        crmStatus: "В работе", tags, note, createdAt: "2026-07-16", updatedAt: "2026-07-16",
        snapshot: { project: { name: "Сделка " + id, crmStatus: "В работе", tags, note }, selected: {}, payments: [], expenses: [], tasks: [] } });
      st.savedProjects = [
        mk("o1", ["импорт-o!task"], "Импортировано из O!task 16.07.2026"),
        mk("o2", ["импорт-o!task", "свадьба"], "Импортировано из O!task 16.07.2026\\nКлиент просил тёплый цвет"),
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.view = "home";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2000);
      const метки = await p.evaluate(() => ({
        чипы: [...document.querySelectorAll(".deal-toolbar .deal-tag-chip")].map((x) => x.textContent.trim()),
        заметки: [...document.querySelectorAll(".deal-card-note")].map((x) => x.textContent.trim()),
      }));
      assert(!метки.чипы.some((x) => /o!task/i.test(x)), "тег «импорт-o!task» остался в панели тегов: " + JSON.stringify(метки.чипы));
      assert(метки.чипы.includes("свадьба"), "вместе со служебным тегом пропал и свой тег: " + JSON.stringify(метки.чипы));
      assert(!метки.заметки.some((x) => /o!task/i.test(x)), "служебная строка O!task всплыла в заметке карточки: " + JSON.stringify(метки.заметки));
      assert(метки.заметки.some((x) => /тёплый цвет/.test(x)), "своя строка заметки пропала вместе со служебной: " + JSON.stringify(метки.заметки));

      // «+» — окно поверх списка, экран под ним тот же.
      await p.click(".deal-toolbar .deal-add-btn");
      await p.waitForTimeout(500);
      const окно = await p.evaluate(() => ({
        окно: !!document.querySelector("#modalContainer .wizard-modal-box"),
        вид: document.getElementById("appContent").dataset.view,
        фокус: document.activeElement && document.activeElement.id,
      }));
      assert(окно.окно, "«+» не открыл окно мастера");
      assertEqual(окно.вид, "home", "«+» увёл с экрана сделок вместо окна поверх него");
      assertEqual(окно.фокус, "wz_name", "курсор не встал в поле имени клиента");

      await p.keyboard.press("Escape");
      await p.waitForTimeout(400);
      assert(!(await p.$("#modalContainer .wizard-modal-box")), "Escape не закрыл окно мастера");

      // Полный путь в окне: клиент → проект → старт без пакета.
      await p.click(".deal-toolbar .deal-add-btn");
      await p.waitForTimeout(400);
      await p.fill("#wz_name", "Окно Тестович");
      await p.click('#modalContainer button.primary:has-text("Далее")');
      await p.waitForTimeout(400);
      await p.click('#modalContainer button.primary:has-text("Далее")');
      await p.waitForTimeout(400);
      await p.click('#modalContainer button:has-text("Пропустить")');
      await p.waitForTimeout(700);
      const итог = await p.evaluate(() => ({
        окно: !!document.querySelector("#modalContainer .wizard-modal-box"),
        вид: document.getElementById("appContent").dataset.view,
        открыта: ((document.querySelector(".deal-rail .deal-switcher-item.active .deal-switcher-item-name") || {}).textContent || "").trim(),
      }));
      assert(!итог.окно, "после создания сделки окно мастера не закрылось");
      assertEqual(итог.вид, "deal", "созданная из окна сделка не открылась");
      assert(/Окно Тестович/.test(итог.открыта), "открылась не та сделка: " + итог.открыта);
    } finally {
      await ctx.close();
    }
  });

  await test("боковой список сделок: цвет этапа, итоговые не красные, срок только до сдачи, полоса оплаты", async () => {
    /* 28.09.2026, владелец: «нужно улучшить этот блок». Было: полоса слева
       зелёная у всех активных (а точка этапа — фиолетовая), «Завершённые»
       красным, как тревога; в группе «В работе» лежали и сделки на «Оплате»;
       клиент стоял дважды (в названии и строкой ниже); срок — голой датой;
       сколько осталось получить — не видно. */
    const день = (n) => {
      const t2 = new Date(); t2.setDate(t2.getDate() + n);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const { ctx, p } = await bootWithState(`
      const mk = (id, name, client, status, total, paid, dl) => ({ id, name, client, crmStatus: status, total, paid,
        deadline: dl, createdAt: "${день(-60)}", updatedAt: "${день(-2)}",
        snapshot: { project: { name, client, crmStatus: status }, selected: {}, payments: [], expenses: [], tasks: [] } });
      st.savedProjects = [
        mk("r1", "Арина — видео мероприятия", "Арина", "В работе", 40000, 10000, "${день(3)}"),
        mk("r2", "БР 2025", "Битва роботов", "Оплата", 200000, 150000, "${день(-3)}"),
        mk("r3", "Серия рилсов", "Пар", "Завершённые", 100000, 100000, "${день(-30)}"),
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.dealRailManual = false;
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.loadSavedProject("r1"));
      await p.waitForTimeout(900);
      const r = await p.evaluate(() => {
        const row = (id) => document.querySelector(`.deal-rail [data-deal-id="${id}"]`);
        const probe = document.createElement("span");
        probe.style.color = "var(--text-danger)"; document.body.appendChild(probe);
        const danger = getComputedStyle(probe).color; probe.remove();
        const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : "");
        const done = [...document.querySelectorAll(".deal-rail .deal-switcher-section-label")].find((x) => /Завершённые/.test(x.textContent));
        const actLbl = [...document.querySelectorAll(".deal-rail .deal-switcher-section-label")].find((x) => x.classList.contains("active-label"));
        const pay = row("r2") && row("r2").querySelector(".deal-switcher-item-pay > span");
        return {
          полосаРабота: getComputedStyle(row("r1")).borderLeftColor,
          полосаОплата: getComputedStyle(row("r2")).borderLeftColor,
          завершённые: done ? getComputedStyle(done).color : null, danger,
          активные: txt(actLbl),
          r1: txt(row("r1")), r2: txt(row("r2")),
          оплата: pay ? pay.style.width : null,
        };
      });
      assert(r.полосаРабота !== r.полосаОплата, "полоса слева одного цвета у разных этапов: " + r.полосаРабота);
      assert(r.завершённые && r.завершённые !== r.danger, "«Завершённые» снова красные, как тревога");
      assert(/^Активные/.test(r.активные), "секция активных сделок подписана не «Активные»: " + r.активные);
      assert(!/Арина — видео мероприятия Арина/.test(r.r1), "клиент повторён под названием, где он уже есть: " + r.r1);
      assert(/Битва роботов/.test(r.r2), "клиент, которого нет в названии, пропал: " + r.r2);
      assert(/через 3 дня/.test(r.r1), "срок сделки до сдачи не назван словом: " + r.r1);
      assert(!/просрочен|дн\./.test(r.r2), "у сделки на «Оплате» показан срок сдачи — работа уже отдана: " + r.r2);
      assertEqual(r.оплата, "75%", "полоса оплаты не показывает долю полученного");
    } finally {
      await ctx.close();
    }
  });

  await test("пакет «В смету» без открытой сделки — новая сделка с пакетом, а не смета без навигации", async () => {
    /* 28.09.2026, владелец: «правильно открывается? без навигации». Без
       открытой сделки пакет ложился в черновик сметы вне всякой сделки, и
       открывался старый отдельный вид «Смета» — без колонки сделок, без
       вкладок, с пустым названием. Теперь мастер «Новая сделка» окном с уже
       выбранным пакетом, и сделка создаётся сразу с ним. */
    const { ctx, p } = await bootWithState(`
      st.activeProjectId = ""; st.selected = {}; st.estimateOrder = [];
      st.payments = []; st.expenses = []; st.tasks = [];
      st.view = "home";
    `, { width: 1440, height: 1000 });
    try {
      // Приложение при загрузке само открывает последнюю сделку (демо) —
      // снимаем выделение живым путём, как человек кликом по пустому месту.
      await p.evaluate(() => window.app.deselectActiveProject());
      await p.waitForTimeout(300);
      await p.evaluate(() => window.app.go("packages"));
      await p.waitForTimeout(700);
      const btn = await p.$('[onclick*="packageToEstimate"]');
      assert(btn, "у пакетов нет кнопки «В смету»");
      await btn.click();
      await p.waitForTimeout(500);
      const окно = await p.evaluate(() => ({
        окно: !!document.querySelector("#modalContainer .wizard-modal-box"),
        вид: document.getElementById("appContent").dataset.view,
      }));
      assert(окно.окно, "«В смету» без сделки не открыл окно новой сделки");
      assert(окно.вид !== "estimate", "«В смету» снова открыл смету без сделки и навигации");

      await p.fill("#wz_name", "Пакетный клиент");
      await p.click('#modalContainer button.primary:has-text("Далее")');
      await p.waitForTimeout(400);
      const шаг2 = await p.evaluate(() => ({
        пакет: ((document.querySelector("#modalContainer .wizard-preset-pkg") || {}).textContent || "").trim(),
        кнопка: [...document.querySelectorAll("#modalContainer button.primary")].map((b) => b.textContent.trim()).join(" | "),
      }));
      assert(/Пакет:/.test(шаг2.пакет), "в окне не видно, с каким пакетом создастся сделка");
      assert(/с пакетом/.test(шаг2.кнопка), "кнопка шага не говорит, что сделка создастся с пакетом: " + шаг2.кнопка);
      await p.click('#modalContainer button.primary:has-text("с пакетом")');
      await p.waitForTimeout(800);
      const итог = await p.evaluate(() => {
        const root = document.getElementById("appContent");
        return {
          окно: !!document.querySelector("#modalContainer .wizard-modal-box"),
          вид: root.dataset.view,
          колонка: !!root.querySelector(".deal-rail"),
          открыта: ((root.querySelector(".deal-rail .deal-switcher-item.active .deal-switcher-item-name") || {}).textContent || "").trim(),
          позиций: root.querySelectorAll(".item[data-line]").length,
        };
      });
      assert(!итог.окно, "окно мастера не закрылось");
      assertEqual(итог.вид, "deal", "после создания открылась не сделка");
      assert(итог.колонка, "у открытой сделки нет колонки «Сделки» — снова без навигации");
      assert(/Пакетный клиент/.test(итог.открыта), "открылась не созданная сделка: " + итог.открыта);
      assert(итог.позиций > 0, "пакет не лёг в смету новой сделки");
    } finally {
      await ctx.close();
    }
  });

  await test("главная: строка «Сегодня» считает как раздел «Задачи» и ведёт к делу", async () => {
    /* 28.09.2026. Шапка главной говорила «в сентябре · 6 сделок» — месячную
       справку, которую и так показывают плитки, и молчала о том, что горит
       СЕГОДНЯ. Теперь под приветствием — сдачи и задачи на сегодня и
       просрочка. Правило счёта — как у раздела «Задачи»: задачи закрытых
       сделок в оперативные числа не идут, иначе шапка скажет одно, раздел
       другое. */
    const день = (n) => {
      const t2 = new Date(); t2.setDate(t2.getDate() + n);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const сегодня = день(0);
    const { ctx, p } = await bootWithState(`
      st.savedProjects = [{
        id: "td1", name: "Свадьба, Пермь", client: "Иванов И.", total: 95000, paid: 0,
        crmStatus: "В работе", deadline: "${сегодня}", createdAt: "${день(-30)}", updatedAt: "${день(-30)}",
        snapshot: {
          project: { name: "Свадьба, Пермь", crmStatus: "В работе", deadline: "${сегодня}" },
          selected: {}, payments: [], expenses: [],
          tasks: [
            { id: "tt1", title: "Согласовать раскадровку", deadline: "${сегодня}", status: "Новая" },
            { id: "tt2", title: "Забрать технику", deadline: "${день(-2)}", status: "Новая" },
            { id: "tt3", title: "Уже сделано", deadline: "${сегодня}", status: "Готово" },
          ],
        },
      }, {
        id: "td2", name: "Старый проект", client: "Кто-то", total: 50000, paid: 50000,
        crmStatus: "Завершённые", deadline: "${день(-90)}", createdAt: "${день(-120)}", updatedAt: "${день(-90)}",
        snapshot: {
          project: { name: "Старый проект", crmStatus: "Завершённые" },
          selected: {}, payments: [], expenses: [],
          tasks: [{ id: "tt4", title: "Хвост закрытой сделки", deadline: "${сегодня}", status: "Новая" }],
        },
      }];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.globalTasks = [];
      st.view = "home";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(700);
      const r = await p.evaluate(() => ({
        дела: [...document.querySelectorAll(".todo-row")].map((x) => x.textContent.replace(/\s+/g, " ").trim()),
        приветствие: (document.querySelector(".db-greeting") || {}).textContent || "",
      }));
      assert(/^(Доброе утро|Добрый день|Добрый вечер|Доброй ночи),/.test(r.приветствие.trim()),
        "приветствие не по времени суток: " + r.приветствие);
      assert(r.дела.some((x) => /Свадьба, Пермь.*Сдача сегодня/.test(x)), "нет сдачи на сегодня: " + JSON.stringify(r.дела));
      assertEqual(r.дела.filter((x) => /Задача на сегодня/.test(x)).length, 1,
        "задачи на сегодня не как в разделе «Задачи» (готовая и задача закрытой сделки не в счёт): " + JSON.stringify(r.дела));
      assert(r.дела.some((x) => /Забрать технику.*Задача просрочена на 2 дня/.test(x)), "нет просрочки: " + JSON.stringify(r.дела));
      assert(/Сдача сегодня/.test(r.дела[0]), "первой стоит не сдача: " + r.дела[0]);

      // Задачу закрывают прямо отсюда, и строка уходит.
      await p.evaluate(() => [...document.querySelectorAll(".todo-row")].find((x) => /Забрать технику/.test(x.textContent)).querySelector(".todo-btn").click());
      await p.waitForTimeout(400);
      assert(!(await p.evaluate(() => [...document.querySelectorAll(".todo-row")].some((x) => /Забрать технику/.test(x.textContent)))), "сделанная задача осталась в списке");

      // Строка сдачи ведёт в саму сделку.
      // Смотрим экран, а не localStorage: save() пишет туда с задержкой.
      await p.click(".todo-row:first-child .todo-main");
      await p.waitForTimeout(600);
      const куда = await p.evaluate(() => {
        const root = document.getElementById("appContent");
        // Открытая сделка отмечена в колонке «Сделки» — это точнее, чем искать
        // название в начале текста экрана (оно уезжает с любой правкой шапки).
        const открыта = root.querySelector(".deal-rail .deal-switcher-item.active .deal-switcher-item-name");
        return { вид: root.dataset.view, открыта: открыта ? открыта.textContent.trim() : "" };
      });
      assertEqual(куда.вид, "deal", "строка «Сдача сегодня» не открыла сделку");
      assertEqual(куда.открыта, "Свадьба, Пермь", "строка «Сдача сегодня» открыла не ту сделку");
    } finally {
      await ctx.close();
    }
  });

  await test("календарь: в дне сверху дедлайн, а не то, чего в сделке больше", async () => {
    /* 24.09.2026. В ячейку помещаются две подписи, остальное сворачивается в
       «+N ещё», и порядок был ПОРЯДКОМ СБОРА: задачи сделки → платежи →
       расходы. На дне с дедлайном, задачей и авансом ячейка показывала задачу и
       аванс, а «Дедлайн: Свадьба, Пермь» прятала под «+1 ещё» — ровно то, ради
       чего в календарь и заходят. Порядок зависел от того, чего в сделке
       больше, а не от смысла. */
    const день = (n) => {
      const t2 = new Date(); t2.setDate(t2.getDate() + n);
      const p2 = (x) => String(x).padStart(2, "0");
      return `${t2.getFullYear()}-${p2(t2.getMonth() + 1)}-${p2(t2.getDate())}`;
    };
    const сегодня = день(0);
    /* Две сделки, и дедлайн у ВТОРОЙ. Это обязательное условие: события
       собирались сделка за сделкой, и внутри одной порядок случайно совпадал с
       нужным (дедлайн пишется первым). Дефект вылезал ровно тогда, когда день
       собран из разных сделок — самый обычный случай для живого календаря. */
    const { ctx, p } = await bootWithState(`
      st.savedProjects = [{
        id: "cal1", name: "Ролик для маркетплейса", client: "Бренд «Вкус»", total: 320000, paid: 0,
        crmStatus: "В работе", deadline: "", createdAt: "${день(-30)}", updatedAt: "${день(-30)}",
        snapshot: {
          project: { name: "Ролик для маркетплейса", crmStatus: "В работе", deadline: "" },
          selected: {},
          tasks: [{ id: "ct1", title: "Согласовать раскадровку", deadline: "${сегодня}", status: "Новая" }],
          payments: [{ id: "cp1", date: "${сегодня}", amount: 45000, title: "Аванс" }],
          // До трёх событий день показывает целиком (514), сворачивает с четырёх.
          expenses: [{ id: "ce1", date: "${сегодня}", amount: 3000, title: "Такси" }],
        },
      }, {
        id: "cal2", name: "Свадьба, Пермь", client: "Иванов И.", total: 95000, paid: 0,
        crmStatus: "В работе", deadline: "${сегодня}", createdAt: "${день(-30)}", updatedAt: "${день(-30)}",
        snapshot: {
          project: { name: "Свадьба, Пермь", crmStatus: "В работе", deadline: "${сегодня}" },
          selected: {}, tasks: [], payments: [], expenses: [],
        },
      }];
      // Демо-сделка приносит свои платежи в живых списках — убираем, иначе в
      // сегодняшнем дне окажется четвёртое событие не из этой проверки.
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
      st.calendarMonth = "${сегодня.slice(0, 7)}";
      st.calendarSelectedDay = "";
      st.calTypeFilter = "all";
    `, { width: 1400, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("global-calendar"));
      await p.waitForTimeout(900);

      const r = await p.evaluate((iso) => {
        const ячейка = [...document.querySelectorAll(".cal-cell")].find((c) =>
          c.dataset.day === iso);
        const подписи = ячейка
          ? [...ячейка.querySelectorAll(".cal-event-label")].map((x) => x.textContent.trim())
          : null;
        // 07.12.2026: у дедлайна в ячейке подпись — имя сделки без «Дедлайн:», узнаём его по виду плашки
        const виды = ячейка ? [...ячейка.querySelectorAll(".cal-event-label")].map((x) => x.classList.contains("deadline")) : [];
        const список = [...document.querySelectorAll(".cal-type-chip")].length
          ? [...document.querySelectorAll("#appContent > div > div:last-child div[title]")]
              .map((x) => x.textContent.trim()).filter(Boolean)
          : [];
        return {
          подписи, виды,
          событийВдне: ячейка ? ячейка.querySelectorAll(".cal-dot-item").length : 0,
          свёрнуто: ячейка ? /\+\d+ ещё/.test(ячейка.textContent || "") : false,
          список: список.slice(0, 4),
        };
      }, сегодня);

      assert(r.подписи, "не нашёл сегодняшнюю ячейку календаря");
      assertEqual(r.событийВдне, 4, "в дне должно быть четыре события, найдено " + r.событийВдне);
      assert(r.свёрнуто, "для проверки нужен день, где часть событий свёрнута в «+N ещё»");
      assert(r.виды[0] && r.подписи[0] === "Свадьба, Пермь",
        "первой в ячейке стоит не дедлайн: " + JSON.stringify(r.подписи));
      assert(!r.подписи.some((x) => /^Дедлайн:/.test(x)),
        "в ячейке снова «Дедлайн: …» — имя сделки обрезается: " + JSON.stringify(r.подписи));
      assert(!r.подписи.some((x) => /45\s*000|Аванс/.test(x)),
        "деньги вытеснили из ячейки более важное событие: " + JSON.stringify(r.подписи));

      // В списке под сеткой порядок тот же.
      const порядок = await p.evaluate(() =>
        [...document.querySelectorAll("#appContent .cal-log .cal-ev")]
          .map((x) => x.textContent.replace(/\s+/g, " ").trim()).slice(0, 3));
      assert(/Дедлайн/.test(порядок[0] || ""),
        "в списке под календарём дедлайн не первый в своём дне: " + JSON.stringify(порядок));
    } finally {
      await ctx.close();
    }
  });

  /* Владелец 30.12.2026 по скриншоту календаря: «давай тут улучшать». Было: в
     клетках пять раз «Аванс» и ни разу чей; сданная сделка и готовая задача горели
     как просроченные; «Год» показывал один месяц; на телефоне выбранный день
     открывался под списком всего месяца. */
  await test("календарь: у денег имя сделки, готовое тихо, просрочка отдельно, год из 12 месяцев", async () => {
    const { ctx, p } = await bootWithState(`
      const d = new Date(), p2 = (x) => String(x).padStart(2, "0");
      const iso = (n) => { const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); return t.getFullYear() + "-" + p2(t.getMonth() + 1) + "-" + p2(t.getDate()); };
      const deal = (id, name, crmStatus, deadline, snapshot) => ({ id, name, client: "Кофейня", total: 100000, paid: 0, crmStatus, deadline, createdAt: iso(-40), updatedAt: iso(-40),
        snapshot: Object.assign({ project: { name, crmStatus, deadline }, selected: {}, tasks: [], payments: [], expenses: [] }, snapshot) });
      st.savedProjects = [
        deal("k1", "Ролик открытия", "В работе", iso(-2), { payments: [{ id: "x1", date: iso(0), amount: 45000, title: "Аванс" }] }),
        deal("k2", "Сданный фильм", "Сдано", iso(-3), {}),
        deal("k5", "Кривая дата", "В работе", "2026-13-45", {}),
        deal("k3", "Рилсы", "В работе", "", { tasks: [{ id: "t1", title: "Забронировать свет", deadline: iso(1), status: "Новая" }] }),
        deal("k4", "Подкаст", "В работе", "", { tasks: [{ id: "t2", title: "Забронировать свет", deadline: iso(1), status: "Новая" }] }),
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = []; st.globalTasks = [];
    `, { width: 1440, height: 950 });
    try {
      await p.evaluate(() => window.app.go("global-calendar"));
      await p.waitForTimeout(600);
      const r = await p.evaluate(() => {
        const t = (e) => e.textContent.replace(/\s+/g, " ").trim(), all = (s) => [...document.querySelectorAll("#appContent " + s)];
        return {
          деньги: all(".cal-event-label.payment").map(t),
          просрочено: all(".cal-up-day.is-late .cal-ev-title").map(t),
          сдано: all(".cal-event-label.deadline.is-done").map(t),
          задача: all(".cal-up .cal-ev.task").map((e) => [e.dataset.n, t(e.querySelector(".cal-ev-sub"))]),
        };
      });
      assert(r.деньги.some((x) => /45\s*000/.test(x) && /Ролик открытия/.test(x)), "деньги в клетке без имени сделки: " + JSON.stringify(r.деньги));
      assertEqual(r.просрочено.join("|"), "Ролик открытия", "в «Просрочено» не то, что горит");
      // Начало месяца: сданная три дня назад могла остаться в прошлом месяце вне сетки.
      assert(r.сдано.every((x) => x === "Сданный фильм"), "готовым отмечено не то: " + JSON.stringify(r.сдано));
      assertEqual(r.задача.length, 1, "одинаковая задача двух сделок не сложилась в одну строку");
      assertEqual(r.задача[0][0], "2", "у сложенной задачи не тот счётчик");
      assert(/Рилсы, Подкаст/.test(r.задача[0][1]), "у сложенной задачи не названы сделки: " + r.задача[0][1]);

      await p.evaluate(() => window.app.calSetAllMode(true));
      await p.waitForTimeout(400);
      const год = await p.evaluate(() => ({ месяцев: document.querySelectorAll(".cal-ym").length, сетка: document.querySelectorAll(".cal-cell").length, сегодня: document.querySelectorAll(".cal-ym-days .is-today").length }));
      assertEqual(год.месяцев, 12, "в «Годе» не двенадцать месяцев");
      assertEqual(год.сетка, 0, "в «Годе» осталась сетка одного месяца");
      assertEqual(год.сегодня, 1, "сегодня в годе не отмечено");
      await p.evaluate(() => document.querySelectorAll(".cal-ym")[4].click());
      await p.waitForTimeout(400);
      const май = await p.evaluate(() => ({ имя: document.querySelector(".cal-month-pick summary").textContent.trim(), клеток: document.querySelectorAll(".cal-cell").length }));
      assert(/^Май/.test(май.имя) && май.клеток >= 28, "нажатие на месяц в «Годе» его не открыло: " + JSON.stringify(май));
    } finally {
      await ctx.close();
    }
  });

  async function bootWithState(mutate, size = { width: 1200, height: 900 }) {
    const b = await bootLocal(browser, baseUrl, { ...size, seedDemo: true });
    await b.page.waitForTimeout(300);
    await b.page.evaluate((src) => {
      const key = "adervis_pro_381_state";
      const st = JSON.parse(localStorage.getItem(key) || "{}");
      // eslint-disable-next-line no-new-func
      new Function("st", src)(st);
      localStorage.setItem(key, JSON.stringify(st));
      /* Снимаем «владение» хранилищем у этой вкладки: приложение пишет свой снимок
         на выгрузке и по save() только если ревизия в localStorage — его собственная
         (_ownsLsState). Без этого первая вкладка успевает затереть подсунутое своим
         состоянием из памяти, и вторая читает не то, что мы положили: у пакетов это
         выглядело как «слияние потеряло свой пакет пользователя». */
      localStorage.setItem("adervis_ls_rev", "seeded_by_test_" + Date.now());
    }, mutate);
    const p = await b.context.newPage();
    await p.goto(baseUrl + "/index.html", { waitUntil: "load" });
    await p.waitForFunction(() => {
      const el = document.getElementById("appContent");
      return el && el.innerHTML.trim().length > 0;
    }, { timeout: 15000 });
    await p.waitForTimeout(400);
    return { ctx: b.context, p };
  }

  await test("«Задачи»: поиск находит и то, что спрятано вкладкой состояния", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.globalTasks = [];
      for (let i = 0; i < 40; i++) {
        st.globalTasks.push({
          id: "t" + i, title: "Задача " + i + ": смонтировать ролик",
          status: i === 7 ? "Готово" : "Новая", priority: "Средний",
          assignee: i === 7 ? "Крылов" : "Иванов", comments: [],
        });
      }
      st.globalTasks[7].title = "Задача 7: цветокоррекция для Крылова";
    `);

    await p.evaluate(() => window.app.go("global-tasks"));
    await p.waitForTimeout(400);

    const shot = () => p.evaluate(() => ({
      rows: document.querySelectorAll(".gtask-row").length,
      screens: document.getElementById("appContent").scrollHeight / 900,
      empty: !!document.querySelector(".empty"),
    }));

    const all = await shot();
    assert(all.rows > 20, "мало задач для проверки, тест не о том: " + all.rows);

    const input = await p.$("#globalTaskSearch");
    assert(input, "в «Задачах» нет поиска — сорок строк на пять экранов листаются глазами");

    /* Задача 7 уже «Готово», а вкладка по умолчанию — «Активные». Если фильтр
       состояния победит запрос, человек получит пустой список при живом совпадении
       и решит, что задачи нет. */
    await input.click();
    await p.keyboard.type("Крылов", { delay: 50 });
    await p.waitForTimeout(500);

    const found = await shot();
    const live = await p.evaluate(() => ({
      v: (document.getElementById("globalTaskSearch") || {}).value,
      f: document.activeElement && document.activeElement.id,
    }));
    assertEqual(live.v, "Крылов", "поле поиска задач потеряло набранное");
    assertEqual(live.f, "globalTaskSearch", "после ввода фокус ушёл из поля поиска задач");
    assert(found.rows > 0, "готовая задача не найдена: вкладка состояния победила запрос");
    assert(found.rows < all.rows, `поиск не сузил список: было ${all.rows}, стало ${found.rows}`);

    await p.evaluate(() => window.app.setGlobalTaskSearch("щщщ"));
    await p.waitForTimeout(450);
    const none = await shot();
    await ctx.close();
    assertEqual(none.rows, 0, "по бессмысленному запросу всё равно показаны задачи");
    assert(none.empty, "пустой результат поиска задач ничем не объяснён");
  });

  await test("«Договоры»: поиск по номеру, клиенту и тексту договора", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.clients = [{ id: "cl1", name: "Пётр Крылов", company: "ООО Вектор", status: "new" }];
      st.contracts = [];
      for (let i = 0; i < 30; i++) {
        st.contracts.push({
          id: "c" + i, name: "Договор оказания услуг " + i, number: "ADV-" + (100 + i),
          category: i % 2 ? "Видео" : "Фото", status: "draft", body: "Общие условия. Предоплата 50%.",
          clientId: i === 5 ? "cl1" : "", updatedAt: new Date().toISOString(),
        });
      }
      st.contracts[9].body = "Особые условия: съёмка с квадрокоптера на объекте.";
    `);

    await p.evaluate(() => window.app.go("contracts"));
    await p.waitForTimeout(400);

    const cards = () => p.evaluate(() => document.querySelectorAll(".contract-card").length);
    // Считаем сами договоры, а не нарисованные карточки: список режется порциями,
    // и «сколько видно» про объём данных ничего не говорит.
    const all = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").contracts.length);
    assert(all >= 30, "мало договоров для проверки: " + all);

    const input = await p.$("#contractSearchInput");
    assert(input, "в «Договорах» нет поиска — тридцать карточек искать нечем");

    const probe = async (q) => {
      await p.evaluate((v) => window.app.setContractSearch(v), q);
      await p.waitForTimeout(450);
      return cards();
    };

    assertEqual(await probe("ADV-117"), 1, "поиск по номеру договора не нашёл ровно один");
    assertEqual(await probe("Крылов"), 1, "договор не находится по имени привязанного клиента");
    // Текст договора — то, что помнят лучше названия: условие, объект, оговорку.
    assertEqual(await probe("квадрокоптера"), 1, "поиск не заглядывает в текст договора");
    assertEqual(await probe("щщщ"), 0, "по бессмысленному запросу всё равно показаны договоры");
    const empty = await p.evaluate(() => !!document.querySelector(".empty"));
    await ctx.close();
    assert(empty, "пустой результат поиска договоров ничем не объяснён");
  });

  await test("доска CRM: поиск сужает колонки, и ни одна сделка не пропадает с доски", async () => {
    await dismissStaleDialog(page);
    /* Каждому этапу воронки — своя сделка, плюс одна в архиве. Так сумма счётчиков
       колонок обязана сойтись с числом неархивных сделок: если этап когда-нибудь
       переименуют без миграции, сделки со старым статусом исчезнут с доски молча —
       ни колонки, ни счётчика, ни следа. */
    const { ctx, p } = await bootWithState(`
      const base = (st.savedProjects || [])[0];
      const stages = ["Лид","Бриф","КП отправлено","Согласование","Договор","Предоплата","В работе","Сдано","Оплата","Завершённые"];
      st.savedProjects = [];
      stages.forEach((s, i) => {
        const c = JSON.parse(JSON.stringify(base));
        c.id = "p" + i; c.name = "Проект " + i + " для «Ромашки»"; c.client = "Ромашка"; c.crmStatus = s;
        st.savedProjects.push(c);
      });
      const arch = JSON.parse(JSON.stringify(base));
      arch.id = "pArch"; arch.name = "Отменённый проект"; arch.client = "Одуванчик"; arch.crmStatus = "Архив";
      st.savedProjects.push(arch);
      const other = JSON.parse(JSON.stringify(base));
      other.id = "pOther"; other.name = "Съёмка каталога"; other.client = "Василёк"; other.crmStatus = "Лид";
      st.savedProjects.push(other);
    `);

    await p.evaluate(() => window.app.go("crm"));
    await p.waitForTimeout(450);

    const board = () => p.evaluate(() => ({
      cards: document.querySelectorAll(".crm-card").length,
      colSum: [...document.querySelectorAll(".kanban-col h3 .pill-count")]
        .reduce((a, e) => a + (Number(e.textContent.trim()) || 0), 0),
      note: (document.querySelector(".catalog-found-count") || {}).textContent || "",
      empty: !!document.querySelector(".empty"),
      hasBoard: !!document.querySelector(".kanban"),
    }));

    const all = await board();
    // 10 этапов + ещё одна в «Лид»; архивная на доске не показывается.
    assertEqual(all.colSum, 11, "сумма счётчиков колонок не сошлась с числом сделок — часть исчезла с доски: " + all.colSum);
    assertEqual(all.cards, 11, "на доске нарисовано не столько карточек, сколько обещают счётчики: " + all.cards);

    const input = await p.$("#crmBoardSearch");
    assert(input, "на доске CRM нет поиска — сделку в воронке приходится искать глазами по колонкам");

    await input.click();
    await p.keyboard.type("Василёк", { delay: 50 });
    await p.waitForTimeout(500);
    const found = await board();
    const live = await p.evaluate(() => ({
      v: (document.getElementById("crmBoardSearch") || {}).value,
      f: document.activeElement && document.activeElement.id,
    }));
    assertEqual(live.v, "Василёк", "поле поиска на доске потеряло набранное");
    assertEqual(live.f, "crmBoardSearch", "после ввода фокус ушёл из поля поиска доски");
    assertEqual(found.cards, 1, "поиск по клиенту на доске не оставил ровно одну сделку: " + found.cards);
    assertEqual(found.colSum, 1, "счётчики колонок не следуют за поиском: " + found.colSum);
    assert(/найдено/i.test(found.note), "не сказано, сколько найдено из скольких: " + found.note);

    await p.evaluate(() => window.app.setCrmSearch("щщщ"));
    await p.waitForTimeout(450);
    const none = await board();
    await ctx.close();
    assert(none.empty && !none.hasBoard,
      "по пустому результату показана доска из пустых колонок вместо ответа «не нашлось»");
  });

  await test("длинные списки режутся порциями: клиенты, задачи, договоры", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.clients = [];
      for (let i = 0; i < 200; i++) {
        st.clients.push({ id: "cl" + i, name: "Клиент " + i, company: "ООО " + i,
          phone: "+79001112233", email: "c" + i + "@mail.ru", status: "new" });
      }
      st.clients[7].name = "Одинокий Уникум";
      st.globalTasks = [];
      for (let i = 0; i < 150; i++) {
        st.globalTasks.push({ id: "gt" + i, title: "Задача " + i, status: "Новая",
          priority: "Средний", assignee: "Иванов", comments: [] });
      }
      st.contracts = [];
      for (let i = 0; i < 120; i++) {
        st.contracts.push({ id: "ct" + i, name: "Договор " + i, number: "ADV-" + i,
          category: "Видео", status: "draft", body: "Условия", updatedAt: new Date().toISOString() });
      }
    `);

    const measure = (sel) => p.evaluate((s) => {
      const root = document.getElementById("appContent");
      return {
        rows: root.querySelectorAll(s).length,
        nodes: root.querySelectorAll("*").length,
        more: [...root.querySelectorAll("button")].find((b) => /показать ещё/i.test(b.textContent || ""))?.textContent.trim() || "",
      };
    }, sel);

    /* Порог — не «сколько именно», а «не всё разом»: страница на 25 экранов с
       четырьмя тысячами узлов пересобирается на КАЖДЫЙ render(), в том числе на
       каждый символ в поиске. */
    const cases = [
      { view: "clients", sel: ".client-card", total: 200 },
      { view: "global-tasks", sel: ".gtask-row", total: 150 },
      { view: "contracts", sel: ".contract-card", total: 120 },
    ];

    for (const c of cases) {
      await p.evaluate((v) => window.app.go(v), c.view);
      await p.waitForTimeout(400);
      const first = await measure(c.sel);
      assert(first.rows > 0, `${c.view}: список пуст, подсунутые данные не доехали`);
      assert(first.rows < c.total / 2,
        `${c.view}: нарисовано ${first.rows} из ${c.total} — список рисуется целиком`);
      assert(/показать ещё/i.test(first.more),
        `${c.view}: часть записей скрыта, но кнопки «Показать ещё» нет — до остальных не добраться`);
      assert(/осталось\s+\d+/.test(first.more),
        `${c.view}: не сказано, сколько записей осталось: «${first.more}»`);

      await p.evaluate(() => {
        const b = [...document.querySelectorAll("#appContent button")].find((x) => /показать ещё/i.test(x.textContent || ""));
        if (b) b.click();
      });
      await p.waitForTimeout(400);
      const second = await measure(c.sel);
      assert(second.rows > first.rows,
        `${c.view}: «Показать ещё» не добавила записей (${first.rows} → ${second.rows})`);
    }

    /* Поиск обязан сбросить доращённый лимит: иначе после «показать ещё» до сотни
       поиск по трём совпадениям оставит кнопку, обещающую несуществующий остаток. */
    await p.evaluate(() => window.app.go("clients"));
    await p.waitForTimeout(300);
    await p.evaluate(() => {
      const i = document.querySelector(".clients-search-input");
      i.value = "Одинокий";
      i.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await p.waitForTimeout(500);
    const searched = await measure(".client-card");
    await ctx.close();
    assertEqual(searched.rows, 1, "поиск по клиентам дал не одно совпадение: " + searched.rows);
    assertEqual(searched.more, "", "после поиска осталась кнопка «Показать ещё», хотя показывать нечего");
  });

  /* 01.10.2026: «Клиенты» — итоги плитками, отбор «Должны», у всех карточек одна
     раскладка и высота (долг у должников переносился и растягивал карточку). */
  await test("клиенты: плитка «Должны» оставляет должников, карточки одной высоты", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.clients = [["a", "Альфа"], ["b", "Бета"], ["c", "Гамма"]].map(([id, name]) => ({ id, name, phone: "", email: "", createdAt: "2026-09-01" }));
      const mk = (id, cid, total, paid, status) => ({ id, name: "Сделка " + id, client: "", clientId: cid, total, paid, crmStatus: status, createdAt: "2026-09-01", updatedAt: "2026-09-02", snapshot: { payments: [], expenses: [], tasks: [] } });
      st.savedProjects = [mk("1", "a", 100000, 40000, "В работе"), mk("2", "b", 50000, 50000, "Завершённые"), mk("3", "b", 30000, 30000, "Завершённые"), mk("4", "c", 20000, 20000, "Завершённые")];
      st.clientsSeg = "all"; st.clientsView = "grid"; st.clientsFilter = "";
    `, { width: 1440, height: 900 });
    try {
      await p.evaluate(() => window.app.go("clients"));
      await p.waitForTimeout(900);
      const hs = await p.evaluate(() => [...document.querySelectorAll(".clients-grid .client-card")].map((c) => Math.round(c.getBoundingClientRect().height)));
      assertEqual(hs.length, 3, "карточек не три");
      assert(Math.max(...hs) - Math.min(...hs) <= 2, "карточки клиентов разной высоты: " + hs.join(", "));
      await p.evaluate(() => [...document.querySelectorAll(".clients-summary .cal-sum-tile")].find((b) => /Должны/.test(b.textContent)).click());
      await p.waitForTimeout(500);
      const names = await p.evaluate(() => [...document.querySelectorAll(".clients-grid .client-card h3")].map((h) => h.textContent.trim()));
      assertEqual(names.join(","), "Альфа", "«Должны» показывает не только должников");
    } finally {
      await ctx.close();
    }
  });

  /* 01.10.2026 (владелец: «блоки слева — чтобы при переключении не расширялись
     и работали плавно»): нажатая сделка уезжала на верх секции (сортировка по
     дате правки, а открытие обновляет дату предыдущей), строки были разной
     высоты, прокрутка длинного списка сбрасывалась наверх. */
  await test("колонка «Сделки»: переключение не меняет порядок, строки ровные, прокрутка на месте", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      const mk = (id, name, client, status, total, paid, deadline, upd) => ({ id, name, client, total, paid, crmStatus: status, deadline, createdAt: "2026-09-01", updatedAt: upd,
        snapshot: { payments: [], expenses: [], tasks: [] } });
      st.savedProjects = [
        mk("q1", "Первая", "К1", "В работе", 1000, 0, "", "2026-09-20"),
        mk("q2", "Вторая", "", "В работе", 0, 0, "", "2026-09-19"),
        mk("q3", "Третья", "К3", "В работе", 5000, 2000, "2026-10-20", "2026-09-18"),
      ];
      for (let i = 0; i < 30; i++) st.savedProjects.push(mk("z" + i, "Закрытая " + i, "", "Завершённые", 1000, 1000, "", "2026-08-" + String(10 + (i % 18)).padStart(2, "0")));
      st.activeProjectId = "q1"; st.view = "deal"; st.dealView = "estimate"; st.dealRailManual = false;
    `, { width: 1600, height: 800 });
    try {
      await p.evaluate(() => { window.app.go("deal"); window.app.setDealView("estimate"); });
      await p.waitForTimeout(700);
      const order = () => p.evaluate(() => [...document.querySelectorAll('.deal-rail .deal-switcher-section-items[data-section="active"] .deal-switcher-item')].map((r) => r.dataset.dealId).join(","));
      const before = await order();
      await p.evaluate(() => document.querySelector('.deal-rail .deal-switcher-item[data-deal-id="q3"]').click());
      await p.waitForTimeout(600);
      await p.evaluate(() => document.querySelector('.deal-rail .deal-switcher-item[data-deal-id="q2"]').click());
      await p.waitForTimeout(600);
      assertEqual(await order(), before, "после переключения сделок порядок в колонке поменялся");
      const hs = await p.evaluate(() => [...document.querySelectorAll('.deal-rail .deal-switcher-section-items[data-section="active"] .deal-switcher-item')].map((r) => Math.round(r.getBoundingClientRect().height)));
      assert(Math.max(...hs) - Math.min(...hs) <= 2, "строки активных сделок разной высоты: " + hs.join(", "));
      // Прокрутка: раскрыть «Завершённые», прокрутить вниз, открыть сделку оттуда.
      await p.evaluate(() => { const lbl = [...document.querySelectorAll(".deal-rail .deal-switcher-section-label")].find((b) => /Завершённые/.test(b.textContent)); if (lbl && !lbl.querySelector(".open")) lbl.click(); });
      await p.waitForTimeout(400);
      const y = await p.evaluate(() => { const l = document.getElementById("dealRailList"); l.scrollTop = 900; return l.scrollTop; });
      assert(y > 200, "список не прокручивается — проверять нечего (" + y + ")");
      await p.evaluate(() => { const rows = [...document.querySelectorAll('.deal-rail .deal-switcher-section-items[data-section="completed"] .deal-switcher-item')]; const l = document.getElementById("dealRailList").getBoundingClientRect(); const r = rows.find((x) => x.getBoundingClientRect().top > l.top + 20); r && r.click(); });
      await p.waitForTimeout(600);
      const y2 = await p.evaluate(() => document.getElementById("dealRailList").scrollTop);
      assert(Math.abs(y2 - y) < 40, `после выбора сделки список уехал: было ${y}, стало ${y2}`);
    } finally {
      await ctx.close();
    }
  });

  /* 30.09.2026 (владелец: «на ноутбуке "Архив" выходит на вторую строку»):
     лента этапов на «Проектах» — всегда один ряд, суммы не режутся многоточием.
     Ширина 1056 = ноутбук 1280 минус левое меню (в локальном режиме его нет). */
  await test("лента этапов на ноутбуке: «Архив» в том же ряду, сумма целиком", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      const mk = (id, name, status, total) => ({ id, name, client: "К", total, paid: 0, crmStatus: status, createdAt: "2026-09-01", updatedAt: "2026-09-01", snapshot: { payments: [], expenses: [], tasks: [] } });
      st.savedProjects = (st.savedProjects || []).concat([mk("fa1", "Архивная", "Архив", 147018), mk("fz1", "Готово", "Завершённые", 1742100)]);
    `, { width: 1056, height: 800 });
    try {
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(2200);
      const r = await p.evaluate(() => {
        const tiles = [...document.querySelectorAll(".crm-home-funnel > .funnel-stage")];
        const amounts = [...document.querySelectorAll(".crm-home-funnel .fs-amount")].map((a) => ({ t: a.textContent.trim(), cut: a.scrollWidth > a.clientWidth + 1 }));
        return { n: tiles.length, rows: new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().top))).size,
          last: (tiles[tiles.length - 1].querySelector("h3") || {}).textContent, cut: amounts.filter((a) => a.cut).map((a) => a.t) };
      });
      assert(/Архив/.test(r.last || ""), "последняя плитка не «Архив»: " + r.last);
      assertEqual(r.rows, 1, `лента этапов в ${r.rows} ряда — «Архив» снова уехал на вторую строку`);
      assertEqual(r.cut.length, 0, "сумма в плитке обрезана: " + r.cut.join(", "));
    } finally {
      await ctx.close();
    }
  });

  /* 30.09.2026 «доделываем финансы с анимацией и графикой»: итог за период —
     карточкой (была серая строка в углу полосы периода), под ней график по
     дням; нажатие на столбик сужает период до этого дня. */
  await test("финансы: итог за период карточкой, график по дням, столбик сужает период", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      const pad = (n) => String(n).padStart(2, "0");
      const d = new Date(); const ym = d.getFullYear() + "-" + pad(d.getMonth() + 1);
      st.savedProjects = [{ id: "ff1", name: "Сделка Ф", client: "К", total: 100000, paid: 30000, crmStatus: "В работе",
        createdAt: ym + "-01", updatedAt: ym + "-01",
        snapshot: { payments: [{ id: "fp1", date: ym + "-01", amount: 30000, title: "Аванс", method: "Перевод на карту" }],
                    expenses: [{ id: "fe1", date: ym + "-01", amount: 5000, title: "Такси", category: "Транспорт" }], tasks: [] } }];
      st.activeProjectId = null; st.payments = []; st.expenses = [];
      st.gFinDatePreset = "month"; st.gFinSubTab = "transactions"; st.gFinFilter = "all"; st.gFinTypeFilter = "all"; st.gFinSearch = "";
    `, { width: 1440, height: 1000 });
    try {
      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(1900); // суммы набегают при входе — ждём, пока встанут
      const read = () => p.evaluate(() => ({
        nums: [...document.querySelectorAll(".fin-period-num")].map((e) => e.textContent.trim()),
        cols: document.querySelectorAll(".fin-period .fin-flow-col").length,
        corner: (document.querySelector(".analytics-date-bar") || {}).textContent || "",
        preset: (document.querySelector(".date-preset-btn.active") || {}).textContent || "",
        range: [...document.querySelectorAll(".date-range-inputs input[type=date]")].map((i) => i.value),
      }));
      const r = await read();
      assertEqual(r.nums.map((s) => s.replace(/[^\d+−-]/g, "")).join(" "), "+30000 −5000 +25000 2", "итог за период: " + r.nums.join(" | "));
      assertEqual(r.cols, new Date().getDate(), "столбиков не по дню на каждый день месяца до сегодня");
      assert(!/получено/.test(r.corner), "в полосе периода осталась старая строка-итог: " + r.corner.trim());
      await p.evaluate(() => document.querySelector(".fin-flow-col").dispatchEvent(new MouseEvent("click", { bubbles: true })));
      await p.waitForTimeout(300);
      const r2 = await read();
      const first = (() => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-01"; })();
      assertEqual(r2.preset.trim(), "Свой", "нажатие на столбик не включило свой период");
      assertEqual(r2.range.join(" "), first + " " + first, "период не сузился до дня столбика");
      assertEqual(r2.cols, 1, "после сужения график не про один день");
    } finally {
      await ctx.close();
    }
  });

  await test("финансы: строки режутся порциями, а итоги остаются по ВСЕМ операциям", async () => {
    await dismissStaleDialog(page);
    /* Суммы круглые нарочно: ожидаемый итог тогда не зависит от арифметики в уме —
       60 сделок × (10 000 + 10 000) = 1 200 000 получено и 60 × 5 000 = 300 000 расходов. */
    const { ctx, p } = await bootWithState(`
      const base = (st.savedProjects || [])[0];
      st.savedProjects = [];
      st.payments = [];
      st.expenses = [];
      for (let i = 0; i < 60; i++) {
        const d = JSON.parse(JSON.stringify(base));
        d.id = "fp" + i;
        d.name = "Проект " + i;
        d.crmStatus = "В работе";
        d.snapshot = d.snapshot || {};
        d.snapshot.payments = [
          { id: "pay_a" + i, amount: 10000, date: "2026-08-01", title: "Аванс", method: "Перевод" },
          { id: "pay_b" + i, amount: 10000, date: "2026-08-02", title: "Остаток", method: "Перевод" },
        ];
        d.snapshot.expenses = [
          { id: "exp_a" + i, amount: 5000, date: "2026-08-03", title: "Аренда", category: "Прочее" },
        ];
        st.savedProjects.push(d);
      }
    `);

    await p.evaluate(() => window.app.go("global-finances"));
    await p.waitForTimeout(500);

    const read = () => p.evaluate(() => {
      const root = document.getElementById("appContent");
      const norm = (s) => (s || "").replace(/[\s ]/g, "");
      return {
        rows: root.querySelectorAll(".fin-table tbody tr").length,
        moreBtn: [...root.querySelectorAll("button")].find((b) => /показать ещё/i.test(b.textContent || ""))?.textContent.trim().replace(/\s+/g, " ") || "",
        foot: [...root.querySelectorAll(".fin-table-footer .amount-cell")].map((e) => norm(e.textContent)),
        // С 30.09.2026 счётчик — число «Операций» в карточке «За период».
        counter: norm(([...root.querySelectorAll('.fin-period-num')].pop() || {}).textContent),
        nodes: root.querySelectorAll("*").length,
      };
    });

    const first = await read();
    assert(first.rows > 0, "таблица финансов пуста — посеянные операции не доехали");
    assert(first.rows <= 45, `в таблице сразу ${first.rows} строк — список рисуется целиком`);
    assert(/показать ещё/i.test(first.moreBtn), "часть операций скрыта, но кнопки «Показать ещё» нет");
    assert(/осталось\s+\d+/.test(first.moreBtn), "не сказано, сколько операций осталось: «" + first.moreBtn + "»");

    /* Главное. Показать первые сорок операций законно; показать сумму первых сорока
       под подписью «Итого получено» — это соврать про деньги. */
    assert(first.foot.some((f) => f.includes("1200000")),
      "«Итого получено» считается не по всем операциям: " + JSON.stringify(first.foot));
    assert(first.foot.some((f) => f.includes("300000")),
      "«Итого расходов» считается не по всем операциям: " + JSON.stringify(first.foot));
    assert(first.counter.includes("180операц") || /^180/.test(first.counter),
      "счётчик над таблицей показывает не все операции: «" + first.counter + "»");

    await p.evaluate(() => {
      const b = [...document.querySelectorAll("#appContent button")].find((x) => /показать ещё/i.test(x.textContent || ""));
      if (b) b.click();
    });
    await p.waitForTimeout(450);
    const second = await read();
    await ctx.close();
    assert(second.rows > first.rows, `«Показать ещё» не добавила строк (${first.rows} → ${second.rows})`);
    assert(second.foot.some((f) => f.includes("1200000")),
      "после подгрузки итог изменился — значит, он считался по показанному: " + JSON.stringify(second.foot));
  });

  await test("цена пакета не зависит от того, какая сделка открыта", async () => {
    await dismissStaleDialog(page);
    const priceOf = (pid) => page.evaluate((id) => {
      window.app.go("packages");
      const card = [...document.querySelectorAll(".package-card")]
        .find((c) => (c.getAttribute("onclick") || "").includes(id));
      return card ? Number(((card.querySelector(".pkg-card-price") || {}).textContent || "").replace(/\D/g, "")) : null;
    }, pid);

    /* Цена считалась через defaultLineForItem, а тот берёт `days` из открытого
       проекта: витрина пакетов молча дорожала на многодневной сделке, а в мастере
       создания сделки считалась по дням ПРЕДЫДУЩЕГО проекта — сделки-то ещё нет. */
    await page.evaluate(() => { window.app.newProject(); });
    await page.waitForTimeout(250);
    const onEmpty = await priceOf("event_report_half");
    assert(onEmpty > 0, "цена пакета не прочиталась");

    // Дни меняем ТЕМ ЖЕ путём, что поле «Дней съёмки / проекта» в смете —
    // app.updateProject('days', …). Первая версия теста звала несуществующий
    // app.setDays, дни оставались единицей, и тест проходил даже со сломанным
    // кодом: проверял ровно ничего.
    await page.evaluate(() => window.app.updateProject("days", 3));
    await page.waitForTimeout(300);
    const daysNow = await page.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return st.project && st.project.days;
    });
    assertEqual(Number(daysNow), 3, "тест не смог задать число дней — проверять нечего");

    const onThreeDays = await priceOf("event_report_half");
    assertEqual(onThreeDays, onEmpty,
      `цена пакета поехала за числом дней открытой сделки: ${onEmpty} → ${onThreeDays}`);
  });

  await test("витрина пакетов не врёт: карточка сходится с итогом сметы по ВСЕМ пакетам", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await (async () => {
      const b = await bootLocal(browser, baseUrl, { width: 1300, height: 950, seedDemo: true });
      return { ctx: b.context, p: b.page };
    })();
    await p.waitForTimeout(400);

    const ids = await p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.packages || []).map((x) => ({ id: x.id, name: x.name }));
    });
    assert(ids.length > 40, "пакетов меньше, чем ожидалось: " + ids.length);

    const cards = await p.evaluate(() => {
      window.app.go("packages");
      const out = {};
      document.querySelectorAll(".package-card").forEach((c) => {
        const m = (c.getAttribute("onclick") || "").match(/'([^']+)'/);
        if (m) out[m[1]] = Number(((c.querySelector(".pkg-card-price") || {}).textContent || "").replace(/\D/g, ""));
      });
      return out;
    });

    /* Пакет применяем в ЧИСТУЮ односуточную сделку — в тех же условиях, в которых
       посчитана витрина. Расхождение здесь значит, что человеку показали одну сумму,
       а в смету легла другая: состав ссылается на несуществующую позицию, количество
       из состава не доехало или ставка считается иначе. */
    const bad = [];
    for (const { id, name } of ids) {
      const applied = await p.evaluate(async (pid) => {
        window.app.newProject();
        window.app.applyPackage(pid);
        window.app.go("deal");
        await new Promise((r) => setTimeout(r, 100));
        // С 30.09.2026 сумма в полосе над сметой спрятана, когда рядом «Итоги сметы»,
        // а «N позиций» из полосы убрано — читаем само число итога (оно в разметке).
        const m = ((document.querySelector("#appContent .est-head-total") || {}).textContent || "").match(/[\d\s ]+/);
        return m ? Number(m[0].replace(/\D/g, "")) : null;
      }, id);
      if (cards[id] == null) { bad.push(`${name}: карточки нет на витрине`); continue; }
      if (applied == null) { bad.push(`${name}: итог сметы не прочитался`); continue; }
      if (cards[id] !== applied) bad.push(`${name}: на карточке ${cards[id]}, в смете ${applied}`);
    }
    await ctx.close();
    assert(!bad.length, "витрина пакетов расходится со сметой:\n  " + bad.join("\n  "));
  });

  await test("срок съёмки двигает смету — но только те строки, что не правили руками", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 1300, height: 950, seedDemo: true });
    const p = b.page;
    await p.waitForTimeout(300);

    const read = () => p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const l = st.selected || {};
      return {
        days: st.project && st.project.days,
        cam: l.camera_basic && Number(l.camera_basic.rentalDays),
        jib: l.jib_rent && Number(l.jib_rent.rentalDays),
        op: l.event_cameraman && Number(l.event_cameraman.days),
      };
    });

    await p.evaluate(() => {
      window.app.newProject();
      window.app.applyPackage("event_sde_day");
      window.app.catalogAddOne("jib_rent");
    });
    await p.waitForTimeout(400);
    // Кран правим руками: пять дней аренды при любом сроке проекта.
    await p.evaluate(() => window.app.updateLine("jib_rent", "rentalDays", 5));
    await p.waitForTimeout(300);
    const before = await read();
    assertEqual(before.cam, 1, "техника легла в смету не на один день");
    assertEqual(before.jib, 5, "ручная правка дней не применилась");

    /* Поле «Дней съёмки / проекта» меняло только значение по умолчанию для будущих
       позиций: собранная смета не двигалась вовсе, а следующая добавленная аренда
       приходила уже на новый срок — в одной смете строки с разным числом дней. */
    await p.evaluate(() => window.app.updateProject("days", 4));
    await p.waitForTimeout(400);
    const asked = await p.evaluate(() => {
      const o = document.querySelector(".confirm-dialog-overlay");
      return o ? o.textContent.replace(/\s+/g, " ") : "";
    });
    assert(/пересчитать/i.test(asked), "смена срока съёмки прошла молча, смету никто не предложил пересчитать");

    // Отказ обязан оставить всё как было — иначе вопрос декоративный.
    await p.evaluate(() => {
      const btn = [...document.querySelectorAll(".confirm-dialog-overlay button")].find((x) => !x.classList.contains("confirm-ok"));
      if (btn) btn.click();
    });
    await p.waitForTimeout(500);
    const declined = await read();
    assertEqual(declined.cam, 1, "после отказа техника всё равно пересчиталась");
    assertEqual(declined.jib, 5, "после отказа поехала ручная правка");
    assertEqual(declined.op, 1, "после отказа поехала смена оператора");

    /* И повторный заход обязан снова спросить: первая версия правки считала
       «нетронутой» строку по совпадению со старым сроком, и после одного отказа
       строки замирали навсегда. */
    await p.evaluate(() => window.app.updateProject("days", 6));
    await p.waitForTimeout(400);
    const askedAgain = await p.evaluate(() => !!document.querySelector(".confirm-dialog-overlay"));
    assert(askedAgain, "после отказа приложение больше не предлагает пересчёт — строки замерли навсегда");

    await p.evaluate(() => {
      const btn = document.querySelector(".confirm-dialog-overlay .confirm-ok");
      if (btn) btn.click();
    });
    await p.waitForTimeout(600);
    const applied = await read();
    await b.context.close();
    assertEqual(applied.cam, 6, "согласились на пересчёт, а техника осталась на старом сроке");
    assertEqual(applied.op, 6, "согласились на пересчёт, а смена оператора осталась на старом сроке");
    assertEqual(applied.jib, 5, "пересчёт затёр вручную заданные дни аренды");
  });

  await test("счёт на оплату содержит позиции сметы, а не заглушку", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 1300, height: 950, seedDemo: true });
    const p = b.page;
    await p.waitForTimeout(300);

    /* Печать счёта собирала строки из `state.items` — поля, которого на состоянии не
       существует (это уже находили в saveCurrentProject и починили ТАМ). Обход этапов
       был недописан и всегда возвращал пустой массив, поэтому клиент получал документ
       на оплату из одной строки «Услуги загружаются из текущей сметы» и итога. */
    const invoice = () => p.evaluate(() => {
      let html = "";
      const realOpen = window.open;
      window.open = () => ({ document: { write: (s) => { html += s; }, close() {} }, focus() {}, print() {}, close() {} });
      try { window.app.printInvoice(); } finally { window.open = realOpen; }
      const grab = (label) => {
        const m = html.match(new RegExp(label + "<\\/td>\\s*<td[^>]*>([^<]+)<"));
        return m ? Number(m[1].replace(/\D/g, "")) : null;
      };
      const rows = [...html.matchAll(/<td style="color:#888">(\d+)<\/td>[\s\S]*?<td>([\d\s ]+)<\/td>\s*<\/tr>/g)]
        .map((m) => Number(m[2].replace(/\D/g, "")));
      return {
        items: rows.length,
        rowsSum: rows.reduce((a, x) => a + x, 0),
        smeta: grab("Итого по смете"),
        discount: grab("Скидка"),
        paid: grab("Уже оплачено"),
        due: grab("К ОПЛАТЕ"),
        stub: /Услуги загружаются из текущей сметы/.test(html),
        names: /Оператор мероприятия/.test(html),
      };
    });

    const lines = await p.evaluate(async () => {
      window.app.newProject();
      window.app.updateProject("name", "Счёт");
      window.app.applyPackage("event_sde_day");
      window.app.catalogAddOne("jib_rent");
      await new Promise((r) => setTimeout(r, 250));
      // Скидка — в ПРОЦЕНТАХ (поле «Скидка, %», totals клампит 0..100). Ставим её
      // нарочно: без неё проверка «сумма строк = итог» верна случайно и ничего не
      // говорит про то, объяснён ли клиенту разрыв между строками и суммой внизу.
      window.app.updateProject("discount", 10);
      await new Promise((r) => setTimeout(r, 250));
      window.app.saveCurrentProject();
      await new Promise((r) => setTimeout(r, 400));
      return Object.keys(JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").selected || {}).length;
    });

    const clean = await invoice();
    assert(!clean.stub, "в счёте по-прежнему заглушка вместо позиций");
    assert(clean.names, "в счёте нет названий услуг из сметы");
    assertEqual(clean.items, lines, `в счёте ${clean.items} позиций, а в смете ${lines}`);
    assert(clean.discount > 0, "скидка не показана в счёте отдельной строкой — сумма строк не сойдётся с итогом");
    assertEqual(clean.rowsSum - clean.discount, clean.smeta,
      `строки (${clean.rowsSum}) минус скидка (${clean.discount}) не дают «Итого по смете» (${clean.smeta})`);
    assertEqual(clean.due, clean.smeta, "без оплат «К ОПЛАТЕ» должно равняться смете");

    // Частичная оплата: остаток, а не полная сумма заново.
    await p.evaluate(async () => {
      window.app.createPayment();
      await new Promise((r) => setTimeout(r, 200));
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const pay = (st.payments || [])[0];
      if (pay) window.app.updatePayment(pay.id, "amount", 20000);
    });
    await p.waitForTimeout(400);
    const partly = await invoice();
    assertEqual(partly.paid, 20000, "в счёте не показано, что часть уже оплачена");
    assertEqual(partly.due, clean.smeta - 20000, "«К ОПЛАТЕ» не уменьшилось на внесённый платёж");

    /* Полная оплата: стояло `f.debt || t.total` — ноль ложен, и счёт требовал ВСЮ
       сумму заново, будто денег не платили. */
    await p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const pay = (st.payments || [])[0];
      if (pay) window.app.updatePayment(pay.id, "amount", 999999);
    });
    await p.waitForTimeout(400);
    const overpaid = await invoice();
    await b.context.close();
    assertEqual(overpaid.due, 0, "по оплаченной сделке счёт снова требует денег: " + overpaid.due);
  });

  await test("общий поиск находит услуги и пакеты и открывает раздел уже отфильтрованным", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 1300, height: 950, seedDemo: true });
    const p = b.page;
    await p.waitForTimeout(300);

    const search = async (q) => {
      await p.evaluate(() => window.app.openSearch());
      await p.waitForTimeout(200);
      await p.evaluate((query) => {
        const i = document.getElementById("searchInput");
        i.value = query;
        i.dispatchEvent(new Event("input", { bubbles: true }));
      }, q);
      await p.waitForTimeout(350);
      return p.evaluate(() => ({
        sections: [...document.querySelectorAll(".search-section")].map((s) => s.textContent.trim().replace(/\s+/g, " ")),
        names: [...document.querySelectorAll(".search-result-name")].map((n) => n.textContent.trim()),
      }));
    };

    /* Каталог и пакеты — самое большое, что есть в приложении (127 позиций и 45
       пакетов против горстки сделок у нового пользователя), а общий поиск их не
       знал: на «дрон» человек получал пустоту при живой услуге и трёх пакетах. */
    const drone = await search("дрон");
    assert(drone.names.some((n) => /Пилот дрона|Дрон/i.test(n)),
      "общий поиск не находит услугу каталога: " + JSON.stringify(drone.names.slice(0, 5)));
    assert(drone.sections.some((s) => /Услуги каталога/i.test(s)), "в выдаче нет раздела услуг: " + JSON.stringify(drone.sections));

    // Пакеты ищутся и по СОСТАВУ — тем же матчером, что витрина и мастер.
    const subs = await search("субтитры");
    assert(subs.sections.some((s) => /Пакеты/i.test(s)),
      "пакеты не находятся по составу — а именно по нему их и помнят: " + JSON.stringify(subs.sections));

    /* Переход обязан открыть раздел С УЖЕ ВПИСАННЫМ запросом: иначе поиск отвечает
       «нашлось», а на странице снова весь список из сорока пяти. */
    await search("SDE");
    const jump = await p.evaluate(async () => {
      const row = [...document.querySelectorAll(".search-result")].find((r) => /packages/.test(r.getAttribute("onclick") || ""));
      if (!row) return null;
      row.click();
      await new Promise((r) => setTimeout(r, 600));
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return { view: st.view, query: st.pkgSearch || "", cards: document.querySelectorAll(".package-card").length };
    });
    await b.context.close();
    assert(jump, "в выдаче не оказалось пакета, хотя SDE-пакет существует");
    assert(/SDE/i.test(jump.query), "раздел открылся без запроса — искать придётся заново: " + JSON.stringify(jump));
    assertEqual(jump.cards, 1, "после перехода показан не один найденный пакет, а " + jump.cards);
  });

  await test("поиск: недавние сделки, команды по словам, стрелки и Enter, телефон цифрами", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      const d = (id, name) => ({ id, name, client: "Клиника «Вита»", clientId: "cv", total: 1000, paid: 0, crmStatus: "Лид", deadline: "", createdAt: "2026-01-01", updatedAt: "2026-01-01",
        snapshot: { project: { name, crmStatus: "Лид" }, selected: {}, payments: [], expenses: [], tasks: [] } });
      st.clients = [{ id: "cv", name: "Клиника «Вита»", phone: "+7 912 345-67-89", contactPerson: "Анна Сергеева" }];
      st.savedProjects = [d("s1", "Первый ролик"), d("s2", "Второй ролик"), d("s3", "Третий ролик")];
      st.activeProjectId = ""; st.view = "home";
    `, { width: 1300, height: 900 });
    try {
      const type = async (v) => {
        await p.evaluate((x) => { const i = document.getElementById("searchInput"); i.value = x; i.dispatchEvent(new Event("input", { bubbles: true })); }, v);
        await p.waitForTimeout(300);
        return p.evaluate(() => [...document.querySelectorAll(".search-result-name")].map((x) => x.textContent.trim()));
      };
      await p.evaluate(() => { window.app.openDeal("s2"); window.app.go("home"); window.app.openSearch(); });
      await p.waitForTimeout(300);
      const пусто = await p.evaluate(() => [...document.querySelectorAll(".search-result-name")].map((x) => x.textContent.trim()));
      assertEqual(пусто[0], "Второй ролик", "первой стоит не последняя открытая сделка: " + JSON.stringify(пусто));
      assert(пусто.includes("Новая сделка") && пусто.includes("Записать поступление"), "нет быстрых действий: " + JSON.stringify(пусто));

      assert((await type("долг")).includes("Кто должен"), "по слову «долг» не нашлась «Задолженность»");
      assert((await type("8 (912) 345")).includes("Клиника «Вита»"), "телефон с восьмёркой не находит клиента");
      assert((await type("анна серг")).includes("Клиника «Вита»"), "клиент не находится по контактному лицу");

      // Ввод и сразу Enter: открывается то, что набрали, а не то, что было на экране.
      await p.evaluate(() => { document.getElementById("searchInput").value = ""; });
      await p.type("#searchInput", "Третий");
      await p.keyboard.press("Enter");
      await p.waitForTimeout(500);
      const r1 = await p.evaluate(() => ({ окно: document.getElementById("searchModal").style.display, вид: document.getElementById("appContent").dataset.view,
        сделка: (document.querySelector(".deal-rail .deal-switcher-item.active .deal-switcher-item-name") || {}).textContent }));
      assertEqual(r1.окно, "none", "поиск не закрылся");
      assertEqual((r1.сделка || "").trim(), "Третий ролик", "Enter открыл не ту сделку");

      await p.evaluate(() => window.app.openSearch());
      await p.waitForTimeout(200);
      await type("ролик");
      const до = await p.evaluate(() => document.querySelector(".search-result.is-active .search-result-name").textContent);
      await p.keyboard.press("ArrowDown");
      const после = await p.evaluate(() => ({ имя: document.querySelector(".search-result.is-active .search-result-name").textContent, связь: document.getElementById("searchInput").getAttribute("aria-activedescendant") }));
      assert(до !== после.имя, "стрелка вниз не сдвинула выбор");
      assertEqual(после.связь, "searchOpt1", "поле не говорит скринридеру, какая строка выбрана");
      await type("вита");
      await p.evaluate(() => [...document.querySelectorAll(".search-result")].find((x) => /openClientDetail/.test(x.getAttribute("onclick"))).click());
      await p.waitForTimeout(400);
      assert(await p.evaluate(() => /Клиника «Вита»/.test((document.querySelector(".client-hero h1") || {}).textContent || "")), "клиент из поиска открыл список, а не свою страницу");
    } finally { await ctx.close(); }
  });

  await test("напоминание об оплате уходит клиенту, остаётся в истории и на три дня убирает дело с главной", async () => {
    /* Кнопка «Напомнить об оплате» слала сообщение в Telegram самой студии, клиент
       его не видел (30.12.2026). */
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      const d = (id, name, crmStatus, total, paid, terms) => ({ id, name, client: "Завод", clientId: "cz", total, paid, debt: total - paid, crmStatus, deadline: "", createdAt: "2026-01-01", updatedAt: "2026-01-01",
        snapshot: { project: { name, crmStatus, total, paymentTerms: terms || "" }, selected: {}, payments: [], expenses: [], tasks: [] } });
      st.clients = [{ id: "cz", name: "Завод", phone: "+7 912 345-67-89", contactPerson: "Игорь Петрович", social: "@zavod_perm" }];
      st.savedProjects = [d("r1", "Отчётный ролик", "Сдано", 100000, 40000), d("r2", "Рилсы", "Договор", 80000, 0, "50% предоплата, 50% после сдачи"), d("r3", "Идея", "Лид", 50000, 0), d("r4", "Закрыт", "Завершённые", 9000, 0)];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.view = "home"; st.gFinSubTab = "receivables";
      st.company = Object.assign({}, st.company, { payMethod: "link", payLink: "https://pay.example/1" });
    `, { width: 1300, height: 900 });
    try {
      await p.evaluate(() => { window.__urls = []; window.open = (u) => { window.__urls.push(u); return null; }; window.app.go("home"); });
      await p.waitForTimeout(500);
      const есть = () => p.evaluate(() => [...document.querySelectorAll(".todo-row")].some((x) => /Отчётный ролик/.test(x.textContent)));
      assert(await есть(), "сданная сделка с долгом не попала в дела на сегодня");

      await p.evaluate(() => window.app.go("global-finances"));
      await p.waitForTimeout(700);
      const списки = await p.evaluate(() => [...document.querySelectorAll(".debt-group")].map((g) => [g.querySelector("h2").textContent, [...g.querySelectorAll(".debt-name")].map((x) => x.textContent), g.querySelectorAll(".debt-act").length]));
      assertEqual(JSON.stringify(списки), JSON.stringify([["Пора получить", ["Отчётный ролик"], 1], ["В работе", ["Рилсы"], 1], ["Ещё не согласованы", ["Идея"], 0]]), "должники разложены не так");

      await p.click(".debt-group.is-due .debt-act");
      await p.waitForTimeout(300);
      const текст = await p.inputValue("#clientMsgText");
      assert(/^Здравствуйте, Игорь Петрович!/.test(текст), "нет обращения по имени: " + текст);
      assert(/60\s000/.test(текст) && /Отчётный ролик/.test(текст) && /https:\/\/pay\.example\/1/.test(текст), "в тексте нет суммы, сделки или ссылки: " + текст);
      assert(!/—/.test(текст), "в тексте клиенту длинное тире");
      await p.evaluate(() => window.app.setClientMsg("tone", "firm"));
      await p.waitForTimeout(200);
      assert((await p.inputValue("#clientMsgText")) !== текст, "тон не меняет текст");

      await p.fill("#clientMsgText", "Свой текст & ссылка");
      await p.click(".cmsg-send .btn.primary");
      await p.waitForTimeout(500);
      const r = await p.evaluate(() => ({ url: window.__urls[0], окно: !!document.querySelector(".cmsg"), строка: document.querySelector(".debt-group.is-due .debt-sub").textContent }));
      assert(/^https:\/\/t\.me\/zavod_perm\?text=/.test(r.url) && decodeURIComponent(r.url.split("text=")[1]) === "Свой текст & ссылка", "открылась не та переписка: " + r.url);
      assert(!r.окно, "окно не закрылось");
      assert(/напоминали сегодня/.test(r.строка), "в списке нет отметки: " + r.строка);
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(400);
      assert(!(await есть()), "после напоминания дело сразу вернулось на главную");

      const копия = await p.evaluate(() => { window.app.duplicateSavedProject("r1"); return new Promise((ok) => setTimeout(() => { const s = JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects; ok(s.filter((x) => /Отчётный/.test(x.name)).map((x) => !!x.debtRemindedAt)); }, 1500)); });
      assertEqual(копия.filter(Boolean).length + "/" + копия.length, "1/2", "копия сделки унаследовала отметку о напоминании: " + JSON.stringify(копия));

      // Предоплата: размер из условий сделки, по кнопке можно просить всю сумму.
      await p.evaluate(() => window.app.openClientMsg("r2"));
      await p.waitForTimeout(200);
      assert(/предоплата 40\s000/.test(await p.inputValue("#clientMsgText")), "предоплата не из условий сделки: " + await p.inputValue("#clientMsgText"));
      await p.evaluate(() => window.app.setClientMsg("part", "rest"));
      await p.waitForTimeout(200);
      assert(/80\s000/.test(await p.inputValue("#clientMsgText")), "вся сумма не подставилась");
      await p.keyboard.press("Escape");
      await p.waitForTimeout(200);
      assert(!(await p.evaluate(() => !!document.querySelector(".cmsg"))), "Esc не закрыл окно");
      await p.evaluate(() => { window.app.openDeal("r1"); window.app.setDealView("activity"); });
      await p.waitForTimeout(500);
      assert(await p.evaluate(() => /Напомнили клиенту об оплате/.test(document.getElementById("appContent").textContent)), "в истории сделки нет напоминания");
    } finally { await ctx.close(); }
  });

  await test("«Команда» по дням: клетка раскрывает дела, занятого человека видно в смете", async () => {
    await dismissStaleDialog(page);
    const день = (n) => { const t2 = new Date(); t2.setDate(t2.getDate() + n); const z = (x) => String(x).padStart(2, "0"); return `${t2.getFullYear()}-${z(t2.getMonth() + 1)}-${z(t2.getDate())}`; };
    const { ctx, p } = await bootWithState(`
      st.companyTeam = [{ id: "m1", name: "Илья Морозов", role: "Оператор", rate: 1000 }, { id: "m2", name: "Юля Орлова", role: "Продюсер", rate: 1000 }];
      const key = Object.keys(st.selected || {})[0];
      const line = key ? JSON.parse(JSON.stringify(st.selected[key])) : null;
      const mk = (id, name, date) => ({ id, name, client: "", total: 1000, paid: 0, crmStatus: "В работе", deadline: "", createdAt: "2026-01-01", updatedAt: "2026-01-01",
        snapshot: { project: { name, crmStatus: "В работе" }, selected: line ? { [key]: Object.assign({}, line, { assigneeId: "m1", date, workDates: [], optional: false }) } : {}, payments: [], expenses: [], tasks: [], team: [] } });
      st.savedProjects = [mk("w1", "Свадьба", "${день(3)}"), mk("w2", "Клип", "${день(3)}")];
      st.globalTasks = [{ id: "g1", title: "Созвон", status: "Новая", assignee: "Юля Орлова", deadline: "${день(2)}" }];
      st.activeProjectId = ""; st.selected = {}; st.tasks = []; st.team = []; st.view = "company-team"; st.teamView = "days";
    `, { width: 1300, height: 900 });
    try {
      await p.evaluate(() => window.app.go("company-team"));
      await p.waitForTimeout(500);
      const r = await p.evaluate(() => [...document.querySelectorAll(".tdays-row:not(.is-head)")].map((x) => [x.querySelector("b").textContent, [...x.querySelectorAll(".tday-btn")].map((y) => y.textContent + (y.classList.contains("is-clash") ? "!" : ""))]));
      assertEqual(JSON.stringify(r), JSON.stringify([["Илья Морозов", ["2!"]], ["Юля Орлова", ["1"]]]), "занятость по дням посчитана не так");
      await p.click(".tday-btn.is-clash");
      await p.waitForTimeout(250);
      assertEqual(await p.evaluate(() => [...document.querySelectorAll(".tdays-pick .tdays-deal")].map((x) => x.textContent).sort().join(",")), "Клип,Свадьба", "в клетке не те сделки");
      await p.evaluate(() => { window.app.openDeal("w1"); window.app.setDealView("estimate"); window.app.expandAllEstimate(); });
      await p.waitForTimeout(500);
      assert(await p.evaluate(() => /уже занят: «Клип»/.test((document.querySelector(".line-clash") || {}).textContent || "")), "в смете нет подсказки, что человек занят");
    } finally { await ctx.close(); }
  });

  await test("«Команда»: поиск и порции — карточка участника это форма, а не строка", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.companyTeam = [];
      for (let i = 0; i < 40; i++) {
        st.companyTeam.push({ id: "ct" + i, name: "Сотрудник " + i, role: i % 2 ? "Оператор" : "Монтажёр",
          rate: 5000 + i * 100, phone: "+79001112233", email: "x" + i + "@mail.ru" });
      }
      st.companyTeam[3].name = "Пётр Одиночкин";
      st.companyTeam[3].role = "Колорист";
    `, { width: 390, height: 780 });

    await p.evaluate(() => window.app.go("company-team"));
    await p.waitForTimeout(400);

    const read = () => p.evaluate(() => {
      const root = document.getElementById("appContent");
      return {
        cards: root.querySelectorAll(".team-person").length,
        screens: +(root.scrollHeight / 780).toFixed(1),
        more: [...root.querySelectorAll("button")].find((b) => /показать ещё/i.test(b.textContent || ""))?.textContent.trim().replace(/\s+/g, " ") || "",
      };
    });

    /* До 511 карточка участника была формой с шестью полями: сорок человек давали 27 экранов
       подряд на телефоне. Раздел единственный, где список рисовался целиком. */
    const first = await read();
    assert(first.cards > 0, "раздел «Команда» пуст — подсунутые сотрудники не доехали");
    assert(first.cards < 20, `нарисовано ${first.cards} карточек из 40 — список рисуется целиком`);
    assert(first.screens < 12, `раздел на телефоне занимает ${first.screens} экрана`);
    assert(/показать ещё/i.test(first.more), "часть команды скрыта, но кнопки «Показать ещё» нет");

    await p.evaluate(() => {
      const b = [...document.querySelectorAll("#appContent button")].find((x) => /показать ещё/i.test(x.textContent || ""));
      if (b) b.click();
    });
    await p.waitForTimeout(400);
    const second = await read();
    assert(second.cards > first.cards, `«Показать ещё» не добавила карточек (${first.cards} → ${second.cards})`);

    // Поиск: по имени и по роли, с очевидным пустым состоянием.
    const search = async (q) => {
      await p.evaluate((v) => window.app.setCompanyTeamSearch(v), q);
      await p.waitForTimeout(400);
      return p.evaluate(() => ({
        cards: document.querySelectorAll(".team-person").length,
        empty: !!document.querySelector(".empty"),
      }));
    };
    assertEqual((await search("Одиночкин")).cards, 1, "поиск по имени не нашёл ровно одного");
    assertEqual((await search("Колорист")).cards, 1, "поиск по роли не сработал");
    const none = await search("щщщ");
    await ctx.close();
    assertEqual(none.cards, 0, "по бессмысленному запросу всё равно показаны участники");
    assert(none.empty, "пустой результат поиска по команде ничем не объяснён");
  });

  await test("новые пакеты из кода доезжают до аккаунта, где пакеты уже сохранены", async () => {
    await dismissStaleDialog(page);
    /* Пакеты хранятся в аккаунте целиком, и раньше сохранённый список полностью
       вытеснял значения из кода: у владельца на проде оказалось 39 пакетов из 45 —
       не хватало шести, включая заказанный им накануне SDE. Работа сделана,
       оттестирована, задеплоена и невидима. */
    const { ctx, p } = await bootWithState(`
      // Аккаунт «из прошлого»: два пакета, один свой и один правленый встроенный.
      st.packages = [
        { id: "social_start", name: "Соц. сети 1 — Старт (моя правка)", cat: "social", tier: 1,
          desc: "Правленое описание", goodFor: "мои клиенты", items: ["idea"], notes: [] },
        { id: "package_custom1", name: "Мой пакет", cat: "video", desc: "свой", goodFor: "себе", items: ["idea"], notes: [] },
      ];
    `);

    /* Читаем НАРИСОВАННОЕ, а не localStorage: слияние происходит в памяти при
       загрузке, а в хранилище состояние попадёт только со следующим сохранением.
       Первая версия теста читала хранилище и падала на исправном коде. */
    await p.evaluate(() => window.app.go("packages"));
    await p.waitForTimeout(400);
    const res = await p.evaluate(() => {
      const cards = [...document.querySelectorAll(".package-card")];
      const ids = cards.map((c) => ((c.getAttribute("onclick") || "").match(/'([^']+)'/) || [])[1]).filter(Boolean);
      const social = cards.find((c) => (c.getAttribute("onclick") || "").includes("social_start"));
      return {
        count: ids.length,
        hasSde: ids.includes("event_sde_day"),
        hasMarketplace: ids.includes("photo_marketplace"),
        keptCustom: ids.includes("package_custom1"),
        editedName: social ? (social.querySelector(".pkg-card-name") || {}).textContent.trim() : "",
        dupes: ids.length !== new Set(ids).size,
      };
    });
    await ctx.close();

    assert(res.hasSde, "пакет SDE из кода не доехал до аккаунта с сохранёнными пакетами");
    void 0;
    assert(res.hasMarketplace, "пакет предметной съёмки не доехал");
    assert(res.keptCustom, "свой пакет пользователя пропал при слиянии");
    assert(/моя правка/.test(res.editedName),
      "слияние затёрло правку пользователя во встроенном пакете: «" + res.editedName + "»");
    assert(!res.dupes, "после слияния в списке появились пакеты-двойники");
    assert(res.count > 40, "недостающие пакеты дописались не полностью: " + res.count);
  });

  await test("этапы и база знаний тоже догоняют код — но удалённое не воскресает", async () => {
    await dismissStaleDialog(page);
    /* Тот же класс, что и с пакетами: коллекция лежит в состоянии целиком, и всё
       добавленное в код после первого входа человека до него не доезжает. Разница в
       том, что встроенный документ базы знаний УДАЛИТЬ можно — значит, слияние обязано
       уважать удаление, иначе документ вернётся на следующей же загрузке. */
    const { ctx, p } = await bootWithState(`
      st.stages = [{ id: "pre", name: "Мой этап", color: "#000", desc: "правленый" }];
      const docs = JSON.parse(JSON.stringify(st.knowledgeDocs || []));
      // Аккаунт «из прошлого»: один документ остался, один удалён пользователем.
      const kept = docs[0];
      const deletedId = (docs[1] || {}).id || "kb_sales_2";
      st.knowledgeDocs = kept ? [kept] : [];
      st.deletedKbDocs = { [deletedId]: true };
      st._testDeletedId = deletedId;
    `);

    const res = await p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const deletedId = st._testDeletedId;
      // Читаем ПАМЯТЬ приложения через отрисовку: слияние попадёт в хранилище
      // только со следующим сохранением.
      window.app.go("knowledge");
      const kbTitles = [...document.querySelectorAll("#appContent .kb-card, #appContent [onclick*='kbOpen']")]
        .map((e) => (e.textContent || "").trim().slice(0, 40));
      window.app.go("deal");
      return { deletedId, kbCount: kbTitles.length, kbTitles: kbTitles.slice(0, 3) };
    });

    const stages = await p.evaluate(() => {
      // Этапы видны в смете как заголовки групп; берём их из состояния после render.
      window.app.go("catalog");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return (st.stages || []).map((x) => x.id);
    });
    void stages;

    const inMemory = await p.evaluate(() => {
      // Единственный честный способ увидеть память — заставить приложение сохранить.
      window.app.updateProject("name", "проверка слияния");
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return {
        stageIds: (st.stages || []).map((x) => x.id),
        stageFirstName: ((st.stages || [])[0] || {}).name,
        kbIds: (st.knowledgeDocs || []).map((d) => d.id),
        deletedId: st._testDeletedId,
      };
    });
    await ctx.close();

    assert(inMemory.stageIds.length > 1,
      "этапы не догнали код: осталось " + inMemory.stageIds.length + " из пяти");
    assertEqual(inMemory.stageFirstName, "Мой этап", "слияние затёрло правку пользователя в этапе");
    assert(inMemory.kbIds.length > 1, "новые статьи базы знаний не доехали: " + inMemory.kbIds.length);
    assert(!inMemory.kbIds.includes(inMemory.deletedId),
      "удалённый документ базы знаний вернулся после слияния: " + inMemory.deletedId);
    void res;
  });

  await test("поддержка: предложение сделать CRM под клиента ведёт в Telegram с заготовкой", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("support"));
    await page.waitForTimeout(350);
    const card = await page.evaluate(() => {
      const c = [...document.querySelectorAll(".support-card")]
        .find((x) => /Сделаем CRM под вас/i.test(x.textContent || ""));
      if (!c) return null;
      const b = c.getBoundingClientRect();
      return {
        href: c.getAttribute("href") || "",
        target: c.getAttribute("target") || "",
        rel: c.getAttribute("rel") || "",
        h: Math.round(b.height),
        text: (c.textContent || "").replace(/\s+/g, " ").trim(),
      };
    });

    assert(card, "в поддержке нет предложения сделать CRM под клиента");
    assert(/t\.me\//.test(card.href), "карточка не ведёт в Telegram: " + card.href);
    // Заготовка письма: первый ответ должен уже содержать суть задачи.
    const text = decodeURIComponent((card.href.split("text=")[1] || ""));
    assert(/Чем занимаемся/.test(text) && /автоматизировать/.test(text),
      "письмо не заготовлено вопросами — придётся выспрашивать вручную: " + text.slice(0, 80));
    assertEqual(card.target, "_blank", "ссылка открывается в том же окне — человек уйдёт из приложения");
    assert(/noopener/.test(card.rel), "внешняя ссылка без rel=noopener");
    assert(card.h >= 44, "карточка ниже 44px — на телефоне в неё трудно попасть: " + card.h);
  });

  await test("демо-сделка пересобирается под тип съёмок и убирается начисто", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 1300, height: 950, seedDemo: true });
    const p = b.page;
    await p.waitForTimeout(400);
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(350);

    const read = () => p.evaluate(() => {
      const st = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      return {
        name: (st.project && st.project.name) || "",
        kind: (st.project && st.project.demoKind) || "",
        items: Object.keys(st.selected || {}).length,
        deals: (st.savedProjects || []).length,
        chips: document.querySelectorAll(".demo-kind-strip .chip").length,
      };
    });

    /* Абстрактное «демо: рекламный ролик» одинаково для всех, а смету человек
       оценивает по тому, узнаёт ли он в ней свою работу. Полоса выбора живёт, только
       пока настоящих сделок нет. */
    const start = await read();
    assert(start.chips >= 5, "на главной нет выбора типа демо: " + start.chips);
    assert(start.items > 2, "демо-сделка собралась пустой");

    await p.evaluate(() => window.app.reseedDemo("wedding"));
    await p.waitForTimeout(500);
    const wedding = await read();
    assertEqual(wedding.kind, "wedding", "тип демо не переключился");
    assert(/свадьб/i.test(wedding.name), "название демо не поменялось: " + wedding.name);
    assert(wedding.items > 2, "после смены типа смета пустая");
    assertEqual(wedding.deals, 1, "смена типа наплодила сделок: " + wedding.deals);

    // Настоящая сделка отменяет подсказку: она нужна ровно до первого своего проекта.
    await p.evaluate(() => {
      window.app.newProject();
      window.app.updateProject("name", "Моя первая сделка");
      window.app.saveCurrentProject();
    });
    await p.waitForTimeout(600);
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(400);
    const withReal = await p.evaluate(() => document.querySelectorAll(".demo-kind-strip").length);
    await b.context.close();
    assertEqual(withReal, 0, "подсказка про демо осталась, хотя у человека уже есть своя сделка");
  });

  /* Тур подсвечивает пункты БОКОВОГО меню, которого на телефоне нет: разделы
     живут в листе снизу. Функция это знала и просто выходила — а пункт «Тур по
     интерфейсу» в меню помощи рисуется без всякой проверки ширины. С телефона
     нажатие закрывало меню и не делало ничего: молчаливая кнопка читается как
     «приложение сломалось», а не как «эта возможность не для телефона».

     Проверяем ОБА направления, потому что легко перестараться: непрошеный тур
     после регистрации (silent) обязан молчать — иначе новичок на телефоне
     получит тост-объяснение про возможность, которую не звал. */
  await test("тур на телефоне объясняет себя, а не молчит — но только когда его позвали", async () => {
    await dismissStaleDialog(page);
    const b = await bootLocal(browser, baseUrl, { width: 390, height: 844, touch: true });
    const p = b.page;
    await p.waitForTimeout(300);

    const toastAfter = async (fn) => {
      await p.evaluate(() => { const el = document.getElementById("toast"); if (el) { el.classList.remove("show"); el.textContent = ""; } });
      await p.evaluate(fn);
      await p.waitForTimeout(250);
      return p.evaluate(() => {
        const el = document.getElementById("toast");
        return { shown: !!el && el.classList.contains("show"), text: el ? el.textContent.trim() : "" };
      });
    };

    const asked = await toastAfter(() => window.app.startTour());
    assert(asked.shown, "с телефона тур позвали руками — и не сказали ни слова");
    assert(
      /компьютер/i.test(asked.text),
      "объяснение не говорит, где тур доступен: «" + asked.text.slice(0, 80) + "»"
    );

    const auto = await toastAfter(() => window.app.startTour({ silent: true }));
    assert(!auto.shown, "непрошеный тур после регистрации поздоровался тостом: «" + auto.text.slice(0, 80) + "»");

    await b.context.close();
  });

  /* «КП пока нет» большим блоком стояло НАД списком сделок, которым КП ещё не
     отправляли: страница объявляла себя пустой, а под ней лежала работа с
     кнопкой «Отправить КП». */
  await test("КП: пустое состояние не спорит со списком под ним", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("proposals"));
    await page.waitForTimeout(500);
    const вид = await page.evaluate(() => {
      const empty = document.querySelector("#appContent .empty");
      const drafts = document.querySelectorAll("#appContent .kp-row").length;
      return {
        drafts,
        title: empty ? (empty.querySelector("strong") || {}).textContent || "" : "",
        h: empty ? Math.round(empty.getBoundingClientRect().height) : 0,
      };
    });
    if (!вид.drafts) return; // без сделок-черновиков проверять нечего
    assert(!/^КП пока нет/.test(вид.title.trim()),
      "страница названа пустой, хотя под блоком лежит " + вид.drafts + " сделка(и): «" + вид.title + "»");
    assert(вид.h < 160,
      "пустое состояние занимает " + вид.h + "px над непустым списком — блок должен быть коротким");
  });

  /* «Топ клиентов» живёт внутри панели «За 6 месяцев», а суммировал оплаты за ВСЁ
     время: у владельца против столбцов на 1,09 млн за полгода стоял клиент с
     3,39 млн. Числа рядом, а из разных миров. Проверяем главное свойство: сумма
     топ-клиентов не больше дохода за показанный период. */
  await test("топ клиентов считается за тот же период, что и столбцы", async () => {
    const { ctx, p } = await bootWithState(`
      const now = new Date();
      const iso = (back, day) => {
        const d = new Date(now.getFullYear(), now.getMonth() - back, day);
        return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      };
      const mk = (id, name, client, pays) => ({
        id, name, client, clientId: id,
        total: pays.reduce((s,x)=>s+x.amount,0), paid: pays.reduce((s,x)=>s+x.amount,0), debt: 0,
        crmStatus: "Завершённые", status: "Завершено", updatedAt: new Date().toISOString(),
        snapshot: { project: { name, client }, payments: pays, expenses: [], tasks: [], selected: {} }
      });
      const pay = (k, back, amt) => ({ id: k + back, title: "Оплата", amount: amt, date: iso(back, 12), method: "Счёт" });
      st.savedProjects = [
        // Внутри периода: 100 000 + 60 000. Плюс ДАВНЯЯ оплата на 5 000 000 —
        // именно она раньше и делала «топ-клиента» из воздуха.
        mk("t1", "Свежая", "Кофейня", [pay("a",4,40000), pay("a1",2,100000), pay("a2",30,5000000)]),
        mk("t2", "Тоже свежая", "Метрополис", [pay("b",1,60000)])
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = [];
    `, { width: 1440, height: 950 });
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(700);
    const res = await p.evaluate(() => {
      const num = (s) => Number(String(s).replace(/[^\d]/g, "")) || 0;
      // Доход периода — первая подписанная сумма в шапке панели «Доход и расходы».
      const sums = document.querySelector("#appContent .db-money-sums");
      const доход = sums ? num(sums.querySelector(".db-money-sum b").textContent) : 0;
      const суммы = [...document.querySelectorAll("#appContent .db-top-sum")].map((e) => num(e.textContent));
      return { доход, суммы, топ: суммы.reduce((s, v) => s + v, 0) };
    });
    await ctx.close();
    assert(res.доход > 0, "не нашёл доход за период в шапке панели «Доход и расходы»");
    assert(res.суммы.length, "не нашёл сумм в топ-клиентах");
    assert(res.топ <= res.доход,
      "сумма топ-клиентов (" + res.топ + ") больше дохода за период (" + res.доход + ") — считается за разные отрезки");
  });

  /* Рядом стояли ТРИ разных числа: кольцо (пятёрка клиентов), его центр (все
     клиенты) и «Доход» соседней панели. У владельца — 683 143 / 881 143 /
     918 143 на расстоянии ладони. Кольцо должно покрывать весь доход периода:
     остаток уходит в сегмент «Остальные», проценты складываются в сто. */
  await test("кольцо клиентов покрывает весь доход периода", async () => {
    const { ctx, p } = await bootWithState(`
      const now = new Date();
      const iso = (back) => {
        const d = new Date(now.getFullYear(), now.getMonth() - back, 10);
        return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-10";
      };
      const pay = (id, amt, back) => ({ id, title: "Оплата", amount: amt, date: iso(back), method: "Счёт" });
      const mk = (id, cid, name, amt, back) => ({
        id, name, client: name, clientId: cid, total: amt, paid: amt, debt: 0,
        crmStatus: "Завершённые", status: "Завершено", updatedAt: new Date().toISOString(),
        snapshot: { project: { name }, payments: [pay("p" + id, amt, back)], expenses: [], tasks: [], selected: {} }
      });
      st.clients = [
        { id: "r1", name: "Первый" }, { id: "r2", name: "Второй" }, { id: "r3", name: "Третий" },
        { id: "r4", name: "Четвёртый" }, { id: "r5", name: "Пятый" }, { id: "r6", name: "Шестой" }
      ];
      st.savedProjects = [
        mk("a1","r1","Первый",300000,4), mk("a2","r2","Второй",200000,3), mk("a3","r3","Третий",150000,2),
        mk("a4","r4","Четвёртый",100000,1), mk("a5","r5","Пятый",90000,4), mk("a6","r6","Шестой",60000,3),
        // Сделка БЕЗ карточки клиента — её деньги раньше выпадали из кольца совсем.
        { id: "a7", name: "Без клиента", client: "", clientId: "", total: 40000, paid: 40000, debt: 0,
          crmStatus: "Завершённые", status: "Завершено", updatedAt: new Date().toISOString(),
          snapshot: { project: { name: "Без клиента" }, payments: [pay("p7", 40000, 2)], expenses: [], tasks: [], selected: {} } }
      ];
      st.activeProjectId = ""; st.payments = []; st.expenses = [];
    `, { width: 1440, height: 1000 });
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(700);
    const res = await p.evaluate(() => {
      const num = (s) => Number(String(s).replace(/[^\d]/g, "")) || 0;
      const sums = document.querySelector("#appContent .db-money-sums");
      const доход = sums ? num(sums.querySelector(".db-money-sum b").textContent) : 0;
      const центр = num((document.querySelector("#appContent .db-clients-donut-center b") || {}).textContent);
      const доли = [...document.querySelectorAll("#appContent .db-client-share")].map((e) => num(e.textContent));
      const сегменты = document.querySelectorAll("#appContent .db-clients-donut .donut circle").length - 1;
      const строк = document.querySelectorAll("#appContent .db-client-row").length;
      return { доход, центр, доли, сумма: доли.reduce((s, v) => s + v, 0), сегменты, строк };
    });
    await ctx.close();
    assert(res.доход > 0, "не нашёл доход за период");
    assertEqual(res.центр, res.доход, "в центре кольца не доход периода — числа рядом не сходятся");
    assertEqual(res.сегменты, res.строк, "сегментов в кольце не столько же, сколько строк в списке");
    assert(Math.abs(res.сумма - 100) <= 2,
      "доли не складываются в сто: " + JSON.stringify(res.доли) + " = " + res.сумма + "%");
  });

  /* «Справа ничего не нажимается» — замечание владельца по скриншоту. Список имён
     выглядел итогом, хотя за каждым стоят сделки, ради которых в него и смотрят.
     Проверяем, что строка ведёт в карточку клиента, и что раскладка — две панели
     со своими шапками, а не одна коробка с чертой посередине. */
  await test("топ клиентов: строка открывает карточку клиента", async () => {
    const { ctx, p } = await bootWithState(`
      const now = new Date();
      const iso = (back) => {
        const d = new Date(now.getFullYear(), now.getMonth() - back, 12);
        return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-12";
      };
      st.clients = [{ id: "kc1", name: "Кофейня «Пар»" }, { id: "kc2", name: "Метрополис" }];
      const mk = (id, cid, name, amt, back) => ({
        id, name, client: name, clientId: cid, total: amt, paid: amt, debt: 0,
        crmStatus: "Завершённые", status: "Завершено", updatedAt: new Date().toISOString(),
        snapshot: { project: { name }, payments: [{ id: "p" + id, title: "Оплата", amount: amt, date: iso(back), method: "Счёт" }],
          expenses: [], tasks: [], selected: {} }
      });
      st.savedProjects = [mk("q1","kc1","Кофейня «Пар»",300000,3), mk("q2","kc2","Метрополис",200000,2), mk("q3","kc1","Кофейня «Пар»",90000,1)];
      st.activeProjectId = ""; st.payments = []; st.expenses = [];
    `, { width: 1440, height: 1000 });
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(700);

    const раскладка = await p.evaluate(() => {
      const row = document.querySelector("#appContent .db-analytics-row");
      const panels = row ? row.querySelectorAll(":scope > .panel").length : 0;
      const заголовки = row ? [...row.querySelectorAll(":scope > .panel .db-analytics-header")].length : 0;
      const кнопки = document.querySelectorAll("#appContent .db-client-row.is-clickable").length;
      return { panels, заголовки, кнопки };
    });
    assertEqual(раскладка.panels, 2, "блок не разделён на две панели");
    assertEqual(раскладка.заголовки, 2, "у одной из панелей нет своей шапки");
    assert(раскладка.кнопки >= 2, "строки клиентов не нажимаются: " + раскладка.кнопки);

    /* Панели заканчивались на разной высоте — ряд выглядел собранным на скорую
       руку («ну смотри как некрасиво»). Обе тянутся до нижней кромки ряда, а
       подвалы стоят на одной линии. */
    const низы = await p.evaluate(() => {
      const ps = [...document.querySelectorAll("#appContent .db-analytics-row > .panel")]
        .map((el) => Math.round(el.getBoundingClientRect().bottom));
      const foots = [...document.querySelectorAll("#appContent .db-money-foot, #appContent .db-clients-foot")]
        .map((el) => Math.round(el.getBoundingClientRect().top));
      return { ps, foots };
    });
    assert(Math.max(...низы.ps) - Math.min(...низы.ps) <= 2,
      "панели заканчиваются на разной высоте: " + JSON.stringify(низы.ps));
    assertEqual(низы.foots.length, 2, "подвал есть не у обеих панелей");
    assert(Math.max(...низы.foots) - Math.min(...низы.foots) <= 4,
      "подвалы панелей стоят на разной высоте: " + JSON.stringify(низы.foots));

    await p.evaluate(() => document.querySelector("#appContent .db-client-row.is-clickable").click());
    await p.waitForTimeout(600);
    const после = await p.$eval("#appContent", (el) => el.textContent.replace(/\s+/g, " "));
    await ctx.close();
    assert(/Кофейня|Метрополис/.test(после), "после нажатия не открылась карточка клиента");
    assert(/Проектов|Оборот|Все клиенты/.test(после),
      "открылось не то: " + после.slice(0, 160));
  });

  /* Кольцо долей в «Топ клиентов». Проверяем ровно то, ради чего форму и брали:
     сегментов столько же, сколько клиентов, и каждый своего цвета. И отдельно —
     что с ОДНИМ клиентом кольцо не рисуется: полное кольцо на 100% не сообщает
     ничего, там остаётся полоска с суммой. */
  await test("топ клиентов: доли кольцом, у каждого свой цвет", async () => {
    const { ctx, p } = await bootWithState(`
      const now = new Date();
      const iso = (back, day) => {
        const d = new Date(now.getFullYear(), now.getMonth() - back, day);
        return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      };
      const mk = (id, name, client, amt, back) => ({
        id, name, client, clientId: id, total: amt, paid: amt, debt: 0,
        crmStatus: "Завершённые", status: "Завершено", updatedAt: new Date().toISOString(),
        snapshot: { project: { name, client },
          payments: [{ id: "p" + id, title: "Оплата", amount: amt, date: iso(back, 12), method: "Счёт" }],
          expenses: [], tasks: [], selected: {} }
      });
      st.savedProjects = [mk("k1","Ролик","Кофейня",300000,3), mk("k2","Форум","Метрополис",200000,2), mk("k3","Промо","Афина",100000,1)];
      st.activeProjectId = ""; st.payments = []; st.expenses = [];
    `, { width: 1440, height: 950 });
    await p.evaluate(() => window.app.go("home"));
    await p.waitForTimeout(700);
    const res = await p.evaluate(() => {
      const panel = document.querySelector("#appContent .db-clients-panel");
      if (!panel) return null;
      const segs = [...panel.querySelectorAll(".donut circle")].slice(1); // первый — дорожка
      const dots = [...panel.querySelectorAll(".db-top-dot")].map((d) => getComputedStyle(d).backgroundColor);
      return { сегментов: segs.length, точек: dots.length, цветов: new Set(dots).size };
    });
    await ctx.close();
    assert(res, "кольцо долей не нарисовано при трёх клиентах");
    assertEqual(res.сегментов, 3, "сегментов в кольце не столько, сколько клиентов");
    assertEqual(res.цветов, res.точек, "у клиентов в легенде повторяются цвета — кольцо не прочитать");
  });

  /* Мини-графики в плитках KPI. Ловушка здесь не в рисовании, а в id: заливка
     спарклайна живёт в <defs> и адресуется по id, и два графика с одинаковым id
     на одной странице возьмут ОДИН градиент на двоих — второй окрасится цветом
     первого. Поэтому проверяем и наличие формы, и уникальность идентификаторов. */
  await test("главная: у сумм есть мини-графики, и их градиенты не пересекаются", async () => {
    const { context: cs, page: ps } = await bootLocal(browser, baseUrl,
      { width: 1440, height: 950, seedDemo: true });
    await ps.evaluate(() => window.app.go("home"));
    await ps.waitForTimeout(700);
    const res = await ps.evaluate(() => {
      const sparks = [...document.querySelectorAll("#appContent .db-stat .spark")];
      const ids = [...document.querySelectorAll("#appContent .db-stat svg linearGradient")].map((g) => g.id);
      const плоские = sparks.filter((s) => {
        const r = s.getBoundingClientRect();
        return r.width < 8 || r.height < 8;
      }).length;
      return { всего: sparks.length, ids, плоские };
    });
    await cs.close();
    assert(res.всего >= 2, "в плитках KPI нет мини-графиков: " + res.всего);
    assertEqual(res.плоские, 0, "мини-график схлопнулся в точку — рисовать его незачем");
    assertEqual(new Set(res.ids).size, res.ids.length,
      "у мини-графиков совпадают id градиентов, цвета перепутаются: " + res.ids.join(", "));
  });

  /* Карточка на доске CRM. Три дефекта одним замером:
     1. Правило заголовка КОЛОНКИ было потомковым (.kanban-col h3) и доставало до
        <h3> каждой карточки: название сделки получало серую подложку колонки,
        отступ снизу и position:sticky — прилипало при прокрутке колонки.
     2. При колонке 220px внутри карточки оставалось 160px, и две кнопки
        («Открыть» + «КП-ссылка») не помещались в строку — каждая карточка несла
        ряд из одной кнопки и вторую под ним.
     3. Выбор этапа брал ширину по содержимому (145px против 176px у остального)
        — правый край карточки получался рваным. */
  await test("доска CRM: карточка не наследует стиль заголовка колонки", async () => {
    const { context: ck, page: pk } = await bootLocal(browser, baseUrl,
      { width: 1440, height: 950, seedDemo: true });
    await pk.evaluate(() => window.app.go("crm"));
    await pk.waitForTimeout(700);
    const карточка = await pk.evaluate(() => {
      const c = document.querySelector("#appContent .crm-card");
      if (!c) return null;
      const h = c.querySelector("h3");
      const hcs = h ? getComputedStyle(h) : null;
      const cr = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const inner = cr.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const btns = [...c.querySelectorAll(".toolbar button")].map((b) => Math.round(b.getBoundingClientRect().top));
      const sel = c.querySelector(".uu-select-wrap, select.task-mini-select");
      return {
        pos: hcs ? hcs.position : "",
        bg: hcs ? hcs.backgroundColor : "",
        рядов: new Set(btns).size,
        кнопок: btns.length,
        поле: Math.round(inner),
        выбор: sel ? Math.round(sel.getBoundingClientRect().width) : 0,
      };
    });
    await ck.close();
    assert(карточка, "на доске нет ни одной карточки сделки");
    assertEqual(карточка.pos, "static", "заголовок карточки липкий — правило колонки достаёт до карточки");
    assert(/rgba\(0, 0, 0, 0\)|transparent/.test(карточка.bg),
      "у заголовка карточки подложка колонки: " + карточка.bg);
    if (карточка.кнопок > 1) {
      assertEqual(карточка.рядов, 1, "кнопки карточки разъехались по строкам — колонка слишком узкая");
    }
    assert(Math.abs(карточка.выбор - карточка.поле) <= 2,
      "выбор этапа шириной " + карточка.выбор + "px при поле " + карточка.поле + "px — правый край рваный");
  });

  /* Шапка сметы шла тремя разными сетками подряд (4 колонки, 5, 2): двенадцать
     полей стояли по ширинам 238 / 187 / 489px, ни одна вертикаль не совпадала.
     Проверяем результат — одинаковую ширину и общие левые кромки. */
  await test("смета: поля шапки одной ширины и в общих колонках", async () => {
    // Своё окно: общая страница набора — 1000px, а там сетки уже схлопнуты в одну
    // колонку, и проверять было бы нечего (первая версия сторожа так и прошла
    // мимо дефекта). Ширина 1440 — рабочий десктоп.
    const { context: cw, page: pw } = await bootLocal(browser, baseUrl,
      { width: 1440, height: 950, seedDemo: true });
    await pw.evaluate(() => window.app.go("estimate"));
    await pw.waitForTimeout(500);
    const поля = await pw.evaluate(() =>
      [...document.querySelectorAll("#appContent .field")]
        .map((f) => {
          const r = f.getBoundingClientRect();
          const l = f.querySelector("label");
          return { t: (l ? l.textContent : "").trim(), w: Math.round(r.width), x: Math.round(r.left) };
        })
        .filter((f) => /^(Название проекта|Клиент|Город|Бюджет клиента|Статус|CRM-статус|Приоритет|Дней съёмки|Дедлайн|Менеджер|Скидка|Источник)/.test(f.t)));
    assert(поля.length >= 12, "шапка сметы разобралась не полностью: " + JSON.stringify(поля.map(f => f.t)));
    const ширины = [...new Set(поля.map((f) => f.w))];
    const колонки = [...new Set(поля.map((f) => f.x))];
    await cw.close();
    assertEqual(ширины.length, 1, "поля шапки разной ширины: " + JSON.stringify(поля));
    assert(колонки.length <= 4, "поля шапки стоят в " + колонки.length + " колонках вместо четырёх: " + JSON.stringify(колонки));
  });

  /* Кнопка «+» рядом с «Ответственным» уезжала на 42px за пределы своего поля —
     под правую панель сделки: выпадашка не сжималась (min-width:auto у флекс-
     элемента), и сосед выдавливался наружу. */
  await test("смета: кнопки рядом с выпадашками не выезжают за поле", async () => {
    /* Своё окно на 1440 и обязательно ВНУТРИ сделки: на отдельной странице сметы
       колонка шире, кнопка помещается, и дефект не воспроизводится — он живёт
       там, где рядом лента сделок и панель итогов. */
    const { context: cb, page: pb } = await bootLocal(browser, baseUrl,
      { width: 1440, height: 950, seedDemo: true });
    const dealId = await pb.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}");
      const d = (raw.savedProjects || [])[0];
      return d ? d.id : "";
    });
    assert(dealId, "нет демо-сделки — проверять негде");
    await pb.evaluate((x) => window.app.openDeal(x), dealId);
    await pb.waitForTimeout(700);
    const беглецы = await pb.evaluate(() => {
      const out = [];
      document.querySelectorAll("#appContent .field .u-flex-ac-g6").forEach((w) => {
        const wr = w.getBoundingClientRect();
        [...w.children].forEach((k) => {
          const r = k.getBoundingClientRect();
          if (r.width && r.right > wr.right + 1) {
            out.push({ tag: k.tagName, за: Math.round(r.right - wr.right) });
          }
        });
      });
      return out;
    });
    await cb.close();
    assertEqual(беглецы.length, 0, "элементы выехали за своё поле: " + JSON.stringify(беглецы));
  });

  /* Поле цены в карточке каталога сжималось вслед за названием: в одном ряду
     стояли коробки 91 и 124px. Меряем живой DOM — по CSS этого не видно, там
     объявлено 190px, а до элемента доезжает результат сжатия флекса. */
  await test("каталог: поля цены одной ширины во всех карточках", async () => {
    await dismissStaleDialog(page);
    await page.evaluate(() => window.app.go("catalog"));
    await page.waitForTimeout(600);
    const ширины = await page.evaluate(() =>
      [...document.querySelectorAll("#appContent .item--catalog .catalog-price-input")]
        .slice(0, 8)
        .map((el) => Math.round(el.getBoundingClientRect().width)));
    assert(ширины.length >= 4, "не нашлось карточек каталога с полем цены: " + JSON.stringify(ширины));
    const разброс = Math.max(...ширины) - Math.min(...ширины);
    assert(разброс <= 2, "поля цены разной ширины: " + JSON.stringify(ширины));
  });

  /* Все пять статусов клиента рисовались ОДНОЙ капсулой: «Новый», «Пауза» и
     «Активный» в списке выглядели одинаково, и колонка статуса ничего не
     сообщала — приходилось читать каждое слово. */
  await test("клиенты: статусы различаются цветом, а не только словом", async () => {
    const { ctx, p } = await bootWithState(`
      st.clients = [
        { id: "s1", name: "Активный клиент", status: "active" },
        { id: "s2", name: "Новый клиент", status: "new" },
        { id: "s3", name: "Клиент на паузе", status: "paused" },
        { id: "s4", name: "Важный клиент", status: "vip" },
        { id: "s5", name: "Ушедший клиент", status: "lost" }
      ];
      /* «Новому» сделку НЕ заводим: с 13.09.2026 статус «new» считается
         невыставленным (его пишет normalizeClient всем подряд), и у клиента со
         сделками список показывает «Активный». Здесь проверяются цвета пяти
         РАЗНЫХ статусов, поэтому «Новый» должен остаться новым. */
      st.savedProjects = st.clients.filter(c => c.id !== "s2").map((c, i) => ({
        id: "cp" + i, name: "Сделка " + i, client: c.name, clientId: c.id,
        total: 100000, paid: 60000, debt: 40000, crmStatus: "В работе", status: "В работе",
        updatedAt: new Date().toISOString(),
        snapshot: { project: { name: "Сделка " + i }, payments: [], expenses: [], tasks: [], selected: {} }
      }));
      st.activeProjectId = ""; st.clientsView = "list";
    `, { width: 1440, height: 950 });
    await p.evaluate(() => { window.app.setClientsView("list"); window.app.go("clients"); });
    await p.waitForTimeout(600);
    const тона = await p.evaluate(() =>
      [...document.querySelectorAll("#appContent .status-pill")]
        .map((e) => ({ t: e.textContent.trim(), c: getComputedStyle(e).color }))
        .filter((x) => /Активный|Новый|Пауза|VIP|Потерян/.test(x.t)));
    await ctx.close();
    assert(тона.length >= 5, "не нашёл капсулы статусов: " + JSON.stringify(тона));
    const цветов = new Set(тона.map((x) => x.c));
    assertEqual(цветов.size, тона.length,
      "у статусов повторяются цвета — колонка не отличает их друг от друга: " + JSON.stringify(тона));
  });

  /* «Новый» у клиента с семнадцатью сделками — именно это стояло на карточках
     владельца. Статус «new» проставляет normalizeClient каждому, у кого поле
     пустое (а пустое оно у всех, кого завела сама сделка), поэтому «new»
     читается как «не выставлен»: есть сделки — «Активный», нет — «Новый».
     Выставленные вручную «Пауза», «VIP», «Потерян» правило не трогает. */
  await test("клиенты: клиент со сделками не показан «Новым»", async () => {
    const { ctx, p } = await bootWithState(`
      st.clients = [
        { id: "n1", name: "Со сделками", status: "new" },
        { id: "n2", name: "Без сделок", status: "new" },
        { id: "n3", name: "На паузе", status: "paused" }
      ];
      st.savedProjects = [
        { id: "np1", name: "Съёмка", client: "Со сделками", clientId: "n1", total: 100000, paid: 0,
          crmStatus: "В работе", snapshot: { payments: [], expenses: [], tasks: [] } },
        { id: "np3", name: "Ролик", client: "На паузе", clientId: "n3", total: 50000, paid: 0,
          crmStatus: "В работе", snapshot: { payments: [], expenses: [], tasks: [] } }
      ];
      st.activeProjectId = ""; st.clientsView = "list";
    `, { width: 1440, height: 950 });
    try {
      await p.evaluate(() => { window.app.setClientsView("list"); window.app.go("clients"); });
      await p.waitForTimeout(600);
      const строки = await p.evaluate(() =>
        [...document.querySelectorAll("#appContent .client-list-row")].map((r) => ({
          имя: (r.querySelector(".client-list-name") || {}).textContent.trim(),
          статус: (r.querySelector(".status-pill") || {}).textContent.trim(),
        })));
      const по = (имя) => (строки.find((x) => x.имя === имя) || {}).статус;
      assertEqual(по("Со сделками"), "Активный", "клиент со сделками всё ещё «Новый»: " + JSON.stringify(строки));
      assertEqual(по("Без сделок"), "Новый", "клиент без сделок перестал быть новым: " + JSON.stringify(строки));
      assertEqual(по("На паузе"), "Пауза", "выставленный вручную статус подменён: " + JSON.stringify(строки));
    } finally {
      await ctx.close();
    }
  });

  /* Меню «три точки» на карточке каталога открывалось ПОД соседние карточки:
     карточка под курсором приподнимается на 2px через transform, а transform
     создаёт стековый контекст — меню с z-index:200 запирается внутри карточки, и
     следующая по DOM рисуется поверх. Ровно этот дефект уже чинили для карточек
     сделок, но лечение искало только `.deal-card`, а каталог носит `.item`.

     Курсор наводим ПО-НАСТОЯЩЕМУ: без :hover карточка не получает transform, и
     дефект не воспроизводится вовсе — первая версия пробника так и «доказала»,
     что всё в порядке. */
  await test("каталог: меню карточки не прячется под соседние", async () => {
    const { context: cm, page: pm } = await bootLocal(browser, baseUrl,
      { width: 1440, height: 950, seedDemo: true });
    await pm.evaluate(() => window.app.go("catalog"));
    await pm.waitForTimeout(700);
    const btn = await pm.$("#appContent .item--catalog [onclick*='toggleDealMenu']");
    assert(btn, "на карточке каталога нет кнопки «ещё действия»");
    await btn.hover();
    await pm.waitForTimeout(150);
    await btn.click();
    await pm.waitForTimeout(300);
    const скрыто = await pm.evaluate(() => {
      const menu = [...document.querySelectorAll("#appContent .item--catalog .deal-ctx-menu")]
        .find((m) => getComputedStyle(m).display !== "none");
      if (!menu) return "меню не открылось";
      const r = menu.getBoundingClientRect();
      const бяки = [];
      // Низ меню свисает ниже карточки и попадает на соседнюю — там и прятался.
      [0.15, 0.5, 0.9].forEach((f) => {
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height * f);
        const top = document.elementFromPoint(x, y);
        if (!(top && menu.contains(top))) {
          бяки.push(`на ${Math.round(f * 100)}% высоты сверху ${top ? top.tagName + "." + (top.className || "") : "?"}`);
        }
      });
      return бяки;
    });
    await cm.close();
    assert(Array.isArray(скрыто), скрыто);
    assertEqual(скрыто.length, 0, "меню перекрыто: " + скрыто.join("; "));
  });

  /* Стоит в КОНЦЕ набора, хотя работает в своём окне. Проверено: вставленный в
     середину, он ломал «историю сделки» ниже — та идёт по общей странице и
     чувствительна к тому, что делали до неё. Самодостаточным тестам место в
     хвосте: они ничего не должны сдвигать соседям.

     Плитка «Долг клиентов» открывала общий список ОПЕРАЦИЙ, где долг ещё нужно
     было найти глазами, — при том что рядом есть вкладка «Задолженность» ровно с
     этим. Плитка про то, КТО должен: туда и ведём. */
  await test("долг клиентов ведёт сразу в список должников", async () => {
    const { context: cd, page: pd } = await bootLocal(browser, baseUrl,
      { width: 1280, height: 900, seedDemo: true });
    await pd.evaluate(() => window.app.go("home"));
    await pd.waitForTimeout(500);
    const нашлась = await pd.evaluate(() => {
      const tile = document.querySelector('#appContent .db-stat[title="Долг клиентов"]');
      if (!tile) return false;
      tile.click();
      return true;
    });
    await pd.waitForTimeout(600);
    const вкладка = await pd.evaluate(() => {
      const act = document.querySelector("#appContent .fin-subtab.active");
      return act ? act.textContent.trim() : "";
    });
    await cd.close();
    assert(нашлась, "на главной нет плитки «Долг клиентов»");
    assertEqual(вкладка, "Задолженность",
      "плитка долга открыла не список должников, а «" + вкладка + "»");
  });

  await test("каталог: правая колонка показывает, что именно добавлено в смету", async () => {
    /* Просьба владельца 04.09.2026: «я добавил две позиции, хочу чтобы справа
       отображалось всё, что я добавил». Раньше панель показывала только сумму, и
       проверить СОСТАВ можно было лишь уйдя в «Смету» — то есть покинув каталог
       на середине набора.

       Проверяем три вещи: строк столько же, сколько добавлено; названия не
       обрезаны (та же жалоба, что была на состав пакета); панель не разъезжается
       вширь от длинных имён. */
    const { context: ctx, page: p, errors } =
      await bootLocal(browser, baseUrl, { width: 1400, height: 900, seedDemo: true });
    try {
      await p.evaluate(() => { window.app.go("catalog"); if (window.app.clearEstimate) window.app.clearEstimate(); });
      await p.waitForTimeout(400);
      assertEqual(await p.$$eval(".summary-line-row", (r) => r.length), 0,
        "на пустой смете в панели уже есть строки состава");

      const добавлено = await p.evaluate(() => {
        const ids = [];
        document.querySelectorAll(".catalog-grid .item [onclick*='catalogAddOne']").forEach((b, i) => {
          if (i > 1) return;
          const m = b.getAttribute("onclick").match(/catalogAddOne\('([^']+)'/);
          if (m) { window.app.catalogAddOne(m[1]); ids.push(m[1]); }
        });
        return ids.length;
      });
      assertEqual(добавлено, 2, "не удалось добавить две позиции из каталога");
      await p.waitForTimeout(450);

      const r = await p.evaluate(() => {
        const rows = [...document.querySelectorAll(".summary-line-row")];
        const a = document.querySelector(".summary");
        return {
          строк: rows.length,
          безСуммы: rows.filter(x => !/\d/.test((x.querySelector(".summary-line-sum") || {}).textContent || "")).length,
          обрезано: rows.filter(x => {
            const n = x.querySelector(".summary-line-name");
            return n && n.scrollHeight > n.clientHeight + 1;
          }).length,
          разъехалась: a ? a.scrollWidth > a.clientWidth + 1 : null,
        };
      });
      assertEqual(r.строк, добавлено, `в панели ${r.строк} строк вместо ${добавлено} добавленных`);
      assertEqual(r.безСуммы, 0, "у строки состава нет суммы — панель обязана называть цену каждой позиции");
      assertEqual(r.обрезано, 0, "название позиции в панели обрезано — это была прямая жалоба владельца");
      assert(!r.разъехалась, "панель разъехалась вширь от длинных названий");

      assertEqual(errors.length, 0, "исключения на странице: " + errors.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  await test("каталог: состав справа — по этапам, крестик с отменой, название ведёт к позиции", async () => {
    /* Владелец 19.09.2026: «список сделать красивее, удобнее и функциональнее».
       Сплошной столбик строк стал группами по этапам сметы с подытогом;
       только что добавленная позиция подсвечивается и видна без прокрутки;
       крестик убирает строку, «Отменить» возвращает её на то же место;
       название ведёт к самой позиции в смете. */
    const { context: ctx, page: p, errors } =
      await bootLocal(browser, baseUrl, { width: 1400, height: 900, seedDemo: true });
    const num = (x) => Number(String(x || "").replace(/[^\d]/g, ""));
    const rows = () => p.$$eval(".summary-line-row", (r) => r.length);
    const total = async () => num(await p.textContent(".summary-total strong"));
    try {
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.go("catalog"); }, id);
      await p.waitForTimeout(500);

      const groups = await p.evaluate(() => [...document.querySelectorAll(".summary-stage")].map((g) => ({
        name: g.querySelector(".summary-stage-name").textContent.trim(),
        sum: g.querySelector(".summary-stage-sum").textContent,
        rows: [...g.querySelectorAll(".summary-line-row:not(.is-optional) .summary-line-sum")].map((x) => x.textContent),
      })));
      assert(groups.length >= 2, "строки состава не разложены по этапам: групп " + groups.length);
      for (const g of groups) {
        assertEqual(num(g.sum), g.rows.reduce((a, x) => a + num(x), 0), `подытог этапа «${g.name}» не равен сумме его строк`);
      }
      const n0 = await rows();

      await p.evaluate(() => {
        const bt = document.querySelector(".catalog-grid .catalog-add-btn");
        window.app.catalogAddOne(bt.getAttribute("onclick").match(/catalogAddOne\('([^']+)'/)[1]);
      });
      await p.waitForTimeout(300);
      assertEqual(await rows(), n0 + 1, "добавленная позиция не появилась в составе");
      const fresh = await p.evaluate(() => {
        const r = document.querySelector(".summary-line-row.is-new");
        const l = document.querySelector(".summary-lines");
        if (!r) return null;
        const a = r.getBoundingClientRect(), b = l.getBoundingClientRect();
        return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      });
      assert(fresh !== null, "только что добавленная позиция не подсвечена");
      assert(fresh, "только что добавленная позиция осталась за краем прокрутки списка");

      const t0 = await total();
      const first = await p.evaluate(() => document.querySelector(".summary-line-row .summary-line-name").textContent.trim());
      await p.hover(".summary-line-row >> nth=0");
      await p.click(".summary-line-row >> nth=0 >> .summary-line-remove");
      await p.waitForTimeout(300);
      assertEqual(await rows(), n0, "крестик не убрал строку из сметы");
      assert((await total()) < t0, "после крестика итог не уменьшился");
      await p.click("#toast .toast-undo");
      await p.waitForTimeout(300);
      assertEqual(await rows(), n0 + 1, "«Отменить» не вернуло строку");
      assertEqual(await total(), t0, "после отмены итог не тот, что был");
      assertEqual(await p.evaluate(() => document.querySelector(".summary-line-row .summary-line-name").textContent.trim()), first,
        "строка вернулась не на своё место");

      // Сверяем по id строки: у раскрытой позиции название лежит в поле ввода.
      const target = await p.evaluate(() => document.querySelectorAll(".summary-line-name")[3]
        .getAttribute("onclick").match(/openEstimateLine\('([^']+)'/)[1]);
      await p.click(".summary-line-name >> nth=3");
      await p.waitForTimeout(500);
      const loc = await p.evaluate(() => {
        const el = document.querySelector("article.item.is-located");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { inView: r.top >= 0 && r.top < innerHeight, id: el.dataset.line };
      });
      assert(loc, "нажатие на название не привело к позиции в смете");
      assert(loc.inView, "позиция в смете осталась за краем экрана");
      assertEqual(loc.id, target, "открылась не та позиция сметы");

      assertEqual(errors.length, 0, "исключения на странице: " + errors.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  await test("сделка: деньги полосой наверху и один раз на экране, налог со ставкой, пустая смета без нулей, шаги = разделы каталога", async () => {
    /* Замер 21.09.2026 по скриншотам владельца: на экране сметы «Итого» стояло
       ТРИЖДЫ (шапка сделки, шапка сметы, «Итоги»), «Оплачено» и «Долг» —
       дважды, капсула маржи — дважды, а «— из них себестоимость позиций»
       число «Расходы (план)». Владелец 21.09.2026: полоса наверху ему
       нравится («очень красиво показывалось») — она осталась, получила шкалу
       оплаты и ведёт в «Финансы», а пара «Оплачено / Долг» ушла из «Итогов»
       там, где полоса видна (ниже 641px полосы нет — там пара нужна). Налог
       назван ставкой. У пустой сметы нулей нет вовсе. Карточки шагов сборки
       берут значок и цвет у разделов каталога, куда ведут. */
    const { ctx, p } = await bootWithState(`
      st.savedProjects.push({ id: "emptyDeal", name: "Новая сделка", client: "Клиент", total: 0, paid: 0,
        crmStatus: "Лид", createdAt: "2026-09-21", updatedAt: "2026-09-21",
        snapshot: { project: { name: "Новая сделка", crmStatus: "Лид" }, selected: {}, payments: [], expenses: [], tasks: [] } });
    `, { width: 1400, height: 950 });
    const h = (sel) => p.evaluate((s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : -1; }, sel);
    try {
      // Пустая смета: ни «Итого для клиента 0 ₽», ни столбика нулей.
      await p.evaluate(() => { window.app.selectActiveDeal("emptyDeal"); window.app.setDealView("estimate"); window.app.go("deal"); });
      await p.waitForTimeout(600);
      const empty = await p.evaluate(() => {
        const a = document.querySelector("aside.summary");
        return { total: !!a.querySelector(".summary-total"), note: !!a.querySelector(".summary-empty-note"),
          zeros: (a.textContent.match(/0 ₽/g) || []).length };
      });
      assert(empty.note, "у пустой сметы нет подсказки о том, что здесь появится");
      assert(!empty.total, "у пустой сметы снова блок «Итого для клиента 0 ₽»");
      assertEqual(empty.zeros, 0, "в «Итогах» пустой сметы остались нули");

      // Шаги сборки говорят языком каталога: тот же значок и цвет.
      const steps = await p.evaluate(() => [...document.querySelectorAll(".estimate-step-card")].map((c) => ({
        g: ((c.getAttribute("onclick") || "").match(/goCatalogGroup\('(\w+)'/) || [])[1],
        d: (c.querySelector("svg path") || {}).getAttribute ? c.querySelector("svg path").getAttribute("d").slice(0, 40) : "",
        color: getComputedStyle(c.querySelector("svg").parentElement).color,
        title: (c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40),
      })));
      assert(steps.length >= 3, "на пустой смете нет карточек шагов сборки");
      await p.evaluate(() => window.app.go("catalog"));
      await p.waitForTimeout(700);
      const cat = await p.evaluate(() => {
        const o = {};
        document.querySelectorAll(".catalog-cat-item[data-group]").forEach((e) => {
          const ico = e.querySelector(".catalog-cat-ico");
          if (!ico) return;
          o[e.dataset.group] = { d: (ico.querySelector("path") || {}).getAttribute ? ico.querySelector("path").getAttribute("d").slice(0, 40) : "",
            color: getComputedStyle(ico).color };
        });
        return o;
      });
      for (const st of steps) {
        const g = cat[st.g];
        assert(g, `шаг ведёт в раздел «${st.g}», которого в каталоге нет`);
        assertEqual(st.d, g.d, `у шага «${st.title}» значок не тот, что у раздела каталога`);
        assertEqual(st.color, g.color, `у шага «${st.title}» цвет не тот, что у раздела каталога`);
      }

      // Смета с позициями: деньги наверху, в «Итогах» их пары нет.
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state"))
        .savedProjects.find((x) => x.id !== "emptyDeal").id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("estimate");
        window.app.updateProject("taxType", "npd7"); window.app.go("deal"); }, id);
      await p.waitForTimeout(700);
      assert((await h("aside.summary")) > 0, "на смете нет панели «Итогов»");
      assert((await h(".deal-stats-inline")) > 0, "полоса с деньгами сделки пропала из шапки");
      assertEqual(await h(".summary-pay-block"), 0, "«Оплачено / Долг» стоят и в полосе наверху, и в «Итогах»");

      // Шкала оплаты в полосе показывает ту же долю, что и подпись.
      const bar = await p.evaluate(() => {
        const b = document.querySelector(".deal-stats-bar");
        if (!b) return null;
        const fill = b.querySelector(".deal-pay-fill");
        const pct = (document.querySelector(".deal-stats-row").textContent.match(/Оплачено (\d+)%/) || [])[1];
        return { доля: Math.round(fill.getBoundingClientRect().width / b.getBoundingClientRect().width * 100), подпись: Number(pct) };
      });
      assert(bar, "в полосе нет шкалы оплаты");
      assert(bar.доля > 0 && Math.abs(bar.доля - bar.подпись) <= 2,
        `шкала залита на ${bar.доля}%, а подпись говорит ${bar.подпись}%`);

      const panel = await p.evaluate(() => {
        const a = document.querySelector("aside.summary");
        const lines = [...a.querySelectorAll(".summary-line")].map((x) => ({
          t: (x.querySelector("span") || {}).textContent || "",
          v: ((x.querySelector("strong") || {}).textContent || "").replace(/[^\d]/g, ""),
        }));
        const plan = lines.find((l) => /^Расходы \(план\)/.test(l.t.trim()));
        // С 30.09.2026 налог в «Итогах» — строка с выбором режима (.summary-tax-row):
        // ставку называет сама кнопка выбора.
        const taxBtn = a.querySelector(".summary-tax-row .uu-select-btn");
        return { tax: taxBtn ? "Налог · " + taxBtn.textContent.trim() : (lines.find((l) => /^Налог/.test(l.t.trim())) || {}).t,
          dupSub: lines.filter((l) => /из них/.test(l.t) && plan && l.v === plan.v).map((l) => l.t.trim()) };
      });
      assert(/НПД 7%/.test(panel.tax || ""), "налог не назван ставкой: «" + panel.tax + "»");
      assertEqual(panel.dupSub.length, 0, "подстрока повторяет «Расходы (план)» тем же числом: " + panel.dupSub.join(", "));

      // Нажатие на полосу ведёт туда, где эти деньги заводят.
      await p.click(".deal-stats-inline");
      await p.waitForTimeout(500);
      assertEqual(await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).dealView), "finance",
        "полоса с деньгами не ведёт в «Финансы»");

      // На других вкладках полоса тоже на месте.
      await p.evaluate(() => window.app.setDealView("tasks"));
      await p.waitForTimeout(500);
      assert((await h(".deal-stats-inline")) > 0, "на вкладке «Задачи» пропали числа сделки");

      // Телефон: полосы нет — пара «Оплачено / Долг» возвращается в «Итоги».
      await p.setViewportSize({ width: 390, height: 844 });
      await p.evaluate(() => window.app.setDealView("estimate"));
      await p.waitForTimeout(600);
      assertEqual(await h(".deal-stats-inline"), 0, "на 390px полоса с деньгами занимает место в шапке");
      assert((await h(".summary-pay-block")) > 0, "на телефоне «Оплачено / Долг» пропали совсем");
    } finally {
      await ctx.close();
    }
  });

  /* Линейка тарифов (решение владельца 21.09.2026): «Старт» 290 ₽ для тех, кто
     снимает один, «Стандарт» 890 ₽ для небольшой студии, «Про» 1 290 ₽ для
     агентства. Проверяем РЕЗУЛЬТАТ на живой странице: чего нет в меню на
     «Старте», что отвечает закрытый раздел, что происходит с шестой сделкой,
     что на «Стандарте» ничего не пропало и что «Про» открывает свой бренд и
     калькулятор на сайте. */
  async function bootTier(plan, deals) {
    const profile = {
      id: "00000000-0000-0000-0000-000000000001",
      agency_id: "00000000-0000-0000-0000-000000000001",
      email: "owner@example.com",
      subscription_status: "active",
      subscription_plan: plan,
      subscription_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
    };
    const b = await bootWithSession(browser, baseUrl, { width: 1400, height: 950, profile });
    await b.page.waitForTimeout(800);
    /* Свои сделки — через вторую вкладку: первая на выгрузке пишет свой снимок
       поверх подложенного (та же граблина, что у bootWithState). */
    await b.page.evaluate((st) => {
      localStorage.setItem("adervis_pro_381_state", st);
      localStorage.setItem("adervis_ls_rev", "seeded_by_test_" + Date.now());
    }, JSON.stringify({
      savedProjects: Array.from({ length: deals }, (_, i) => {
        /* Первой сделке — дата съёмки на завтра: по ней проверяется блок
           «Ближайшие съёмки» на главной младшего тарифа.
           Дату считаем в МЕСТНОМ времени, а не через toISOString: тот отдаёт
           UTC, и после полуночи по Москве (UTC+3) «завтра» теста совпадало с
           «сегодня» приложения — тест падал от часа прогона, а не от кода. */
        const t = new Date(); t.setDate(t.getDate() + 1);
        const pad = (n) => String(n).padStart(2, "0");
        const завтра = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
        const дата = i === 0 ? завтра : "";
        return {
          id: "d" + i, name: "Сделка " + (i + 1), client: "Клиент", total: 50000, paid: 0,
          crmStatus: "В работе", deadline: дата, createdAt: "2026-09-01", updatedAt: "2026-09-01",
          snapshot: { project: { name: "Сделка " + (i + 1), crmStatus: "В работе", deadline: дата }, selected: {}, payments: [], expenses: [], tasks: [] },
        };
      }),
      clients: [],
    }));
    const p = await b.context.newPage();
    await p.goto(baseUrl + "/index.html", { waitUntil: "load" });
    await p.waitForFunction(() => { const el = document.getElementById("appContent"); return el && el.innerHTML.trim().length > 0; }, { timeout: 15000 });
    await p.waitForTimeout(900);
    return { ctx: b.context, p };
  }

  await test("тариф «Старт»: урезанное меню, короткий каталог, пять активных сделок", async () => {
    const { ctx, p } = await bootTier("start1", START_DEALS);
    try {
      const menu = () => p.evaluate(() => [...document.querySelectorAll(".sidebar-nav-item .sidebar-label")].map((x) => x.textContent.trim().split("\n")[0]));
      assertEqual(await p.evaluate(() => document.documentElement.getAttribute("data-tier")), "start",
        "приложение не узнало тариф «Старт» по оплаченному плану");
      const m = await menu();
      for (const gone of ["Договоры", "Онлайн-брифы", "Команда"]) {
        assert(!m.includes(gone), `раздел «${gone}» остался в меню на «Старте»: ${m.join(", ")}`);
      }
      for (const stay of ["Проекты", "Смета", "Клиенты", "Финансы"]) {
        assert(m.includes(stay), `на «Старте» пропал нужный раздел «${stay}»: ${m.join(", ")}`);
      }
      assert(await p.$(".sidebar-tier-card"), "в меню «Старта» нет карточки о старшем тарифе — расти некуда");
      assertEqual(await p.evaluate(() => (document.querySelector(".db-stat-row")?.getBoundingClientRect().height || 0)), 0,
        "на «Старте» показан дашборд с графиками");

      /* На месте дашборда — два ответа для того, кто снимает один: когда
         ближайшая съёмка и сколько ему должны. */
      const дом = await p.evaluate(() => {
        const el = document.querySelector(".start-home");
        if (!el) return null;
        return { текст: el.textContent.replace(/\s+/g, " ").trim(), высота: Math.round(el.getBoundingClientRect().height) };
      });
      assert(дом, "на главной «Старта» нет блока ближайших съёмок и долга");
      assert(дом.высота > 40, "блок на главной «Старта» невидим");
      assert(/завтра/.test(дом.текст), "ближайшая съёмка не названа словом «завтра»: " + дом.текст.slice(0, 80));
      assert(/Сделка 1/.test(дом.текст), "в ближайших съёмках нет сделки с датой: " + дом.текст.slice(0, 80));
      assert(/Мне должны/.test(дом.текст), "на главной «Старта» не сказано, сколько должны");

      // Пакеты урезаны так же, как каталог.
      await p.evaluate(() => window.app.go("packages"));
      await p.waitForTimeout(700);
      const пакетов = await p.evaluate(() => document.querySelectorAll(".package-card").length);
      assert(пакетов > 5 && пакетов <= 20, "пакетов на «Старте» " + пакетов + " — список не короткий");

      // Прямой заход в закрытый раздел отвечает, а не молчит.
      await p.evaluate(() => window.app.go("contracts"));
      await p.waitForTimeout(500);
      const locked = await p.evaluate(() => document.getElementById("appContent").textContent.replace(/\s+/g, " "));
      assert(/Стандарт/.test(locked), "закрытый раздел не объясняет, где он: " + locked.slice(0, 80));
      assert(await p.$("[onclick*=\"go('plans')\"]"), "из закрытого раздела не попасть на тарифы");

      // Вкладок «Договор» и «Команда» внутри сделки тоже нет.
      await p.evaluate(() => { window.app.selectActiveDeal("d0"); window.app.go("deal"); });
      await p.waitForTimeout(600);
      const tabs = await p.evaluate(() => [...document.querySelectorAll(".deal-tabs button")].map((x) => x.textContent.trim()));
      assert(!tabs.some((x) => /Договор|Команда/.test(x)), "во вкладках сделки на «Старте» остались договор или команда: " + tabs.join(", "));

      // Каталог короткий: разделов меньше, и видно, где остальные позиции.
      await p.evaluate(() => window.app.go("catalog"));
      await p.waitForTimeout(700);
      const cat = await p.evaluate(() => ({
        разделы: [...document.querySelectorAll(".catalog-cat-item[data-group]")].map((x) => x.dataset.group),
        размеры: [...document.querySelectorAll(".catalog-cat-item[data-group]")].map((x) => Number(x.dataset.groupSize || 0)),
        ещё: !!document.querySelector(".catalog-cat-more"),
      }));
      const всего = cat.размеры.reduce((a, b) => a + b, 0);
      assert(всего > 0 && всего <= 60, "короткий каталог оказался не коротким: " + всего + " позиций");
      assert(!cat.разделы.includes("web") && !cat.разделы.includes("ai"),
        "на «Старте» остались разделы, которые ему не нужны: " + cat.разделы.join(", "));
      assert(cat.ещё, "не сказано, где взять остальные позиции каталога");

      // Шестая активная сделка — окно про «Стандарт», а не молчаливый отказ.
      await p.evaluate(() => { window.app.go("home"); });
      await p.waitForTimeout(400);
      await p.evaluate(() => window.app.startWizard());
      await p.waitForTimeout(500);
      const up = await p.evaluate(() => {
        const o = document.querySelector(".modal-overlay");
        return { есть: !!o, текст: o ? o.textContent.replace(/\s+/g, " ") : "", вид: JSON.parse(localStorage.getItem("adervis_pro_381_state") || "{}").view || "" };
      });
      assert(up.есть, "шестая сделка завелась молча — лимит «Старта» не работает");
      assert(/Стандарт/.test(up.текст), "окно про лимит не говорит про «Стандарт»: " + up.текст.slice(0, 80));
      assert(up.вид !== "wizard", "мастер новой сделки всё-таки открылся");
    } finally {
      await ctx.close();
    }
  });

  await test("тарифы «Стандарт» и «Про»: у студии всё на месте, у агентства — свой бренд", async () => {
    const { ctx, p } = await bootTier("month1", START_DEALS + 3);
    try {
      assertEqual(await p.evaluate(() => document.documentElement.getAttribute("data-tier")), "std",
        "оплаченный «Стандарт» приняли за другой тариф");
      const m = await p.evaluate(() => [...document.querySelectorAll(".sidebar-nav-item .sidebar-label")].map((x) => x.textContent.trim().split("\n")[0]));
      for (const stay of ["Договоры", "Онлайн-брифы", "Команда"]) {
        assert(m.includes(stay), `на «Стандарте» пропал раздел «${stay}»: ${m.join(", ")}`);
      }
      assert(!(await p.$(".sidebar-tier-card")), "карточка младшего тарифа показана на «Стандарте»");
      assert((await p.evaluate(() => (document.querySelector(".db-stat-row")?.getBoundingClientRect().height || 0))) > 0,
        "на «Стандарте» пропал дашборд");
      assert(!(await p.$(".start-home")), "блок младшего тарифа показан на «Стандарте»");
      await p.evaluate(() => window.app.go("packages"));
      await p.waitForTimeout(700);
      const всеПакеты = await p.evaluate(() => document.querySelectorAll(".package-card").length);
      assert(всеПакеты > 30, "на «Стандарте» пакетов всего " + всеПакеты + " — список урезан");
      await p.evaluate(() => window.app.go("home"));
      await p.waitForTimeout(400);
      // Восьмая сделка заводится без вопросов.
      await p.evaluate(() => window.app.startWizard());
      await p.waitForTimeout(500);
      assert(!(await p.$(".modal-overlay")), "на «Стандарте» сделку не дали создать");

      /* Возможности «Про» на «Стандарте» закрыты, но объяснены: подпись на КП
         и публичный калькулятор — то, за что доплачивают агентства. */
      await p.evaluate(() => { window.app.go("settings"); window.app._setSettingsTab("kp"); });
      await p.waitForTimeout(700);
      const std = await p.evaluate(() => {
        const t = document.getElementById("appContent").textContent.replace(/\s+/g, " ");
        const box = document.getElementById("hideProposalBranding");
        return { бренд: !!box && box.disabled, про: /тарифе «Про»/.test(t) };
      });
      assert(std.бренд, "на «Стандарте» дают снять подпись «Сделано в ADERVIS» — это возможность «Про»");
      assert(std.про, "не сказано, что подпись снимается на «Про»");

      // Онлайн-тайминг — тоже «Про»: вкладка есть, но вместо тайминга — что он даёт и куда перейти.
      await p.evaluate(() => { window.app.openDeal("d0"); window.app.setDealView("timing"); });
      await p.waitForTimeout(600);
      const tm = await p.evaluate(() => ({
        t: document.getElementById("appContent").textContent.replace(/\s+/g, " "),
        create: [...document.querySelectorAll("#appContent button")].some((b) => /Создать тайминг/.test(b.textContent)),
      }));
      assert(/Доступен на тарифе «Про»/.test(tm.t), "на «Стандарте» вкладка «Тайминг» не объясняет, что это возможность «Про»");
      assert(!tm.create, "на «Стандарте» дают создать тайминг");
    } finally {
      await ctx.close();
    }
  });

  await test("тарифы при действующей подписке: «Продлить», вопрос перед младшим тарифом, подпись старого плана", async () => {
    /* 29.09.2026, перед первой оплатой Амбассадора (у него бесплатный год):
       1) карточка своего тарифа была выключена «✓ Активен» — продлить заранее
          было нечем, хотя письмо о конце срока зовёт именно к этому;
       2) оплата тарифа ниже действующего молча переводила на него ВЕСЬ срок
          (план в профиле один, вебхук только добавляет дни);
       3) старый план «pro» подписан «Про ✓», а доступ по нему — «Стандарт». */
    const { ctx, p } = await bootTier("pro12", 1);
    let платежей = 0;
    await ctx.route("**/functions/v1/create-payment", (route) => { платежей++; route.fulfill({ status: 500, body: "{}" }); });
    try {
      await p.evaluate(() => { window.app.setPlanPeriod ? window.app.setPlanPeriod(1) : null; window.app.go("plans"); });
      await p.waitForTimeout(600);
      const r = await p.evaluate(() => {
        const cards = [...document.querySelectorAll(".plan-card")];
        const card = (name) => cards.find((c) => (c.querySelector(".plan-card-name") || {}).textContent === name);
        const btn = (name) => { const c = card(name); const b = c && c.querySelector("button"); return b ? { text: b.textContent.trim(), off: b.disabled } : null; };
        return { сейчас: (document.querySelector(".plans-current") || {}).textContent || "", про: btn("Про"), старт: btn("Старт") };
      });
      assert(/«Про»/.test(r.сейчас) && /не сгорают/.test(r.сейчас), "над витриной не сказано, какой тариф и до когда: " + r.сейчас);
      assert(!/\.\./.test(r.сейчас), "в строке о подписке двойная точка («г..»): " + r.сейчас);
      assert(r.про && !r.про.off && /^Продлить/.test(r.про.text), "свой тариф нельзя продлить: " + JSON.stringify(r.про));

      // Младший тариф — только после вопроса; «Оставить» не создаёт платёж.
      await p.evaluate(() => [...document.querySelectorAll(".plan-card")]
        .find((c) => (c.querySelector(".plan-card-name") || {}).textContent === "Старт").querySelector("button").click());
      await p.waitForSelector(".confirm-dialog-overlay", { timeout: 3000 });
      const вопрос = await p.evaluate(() => document.querySelector(".confirm-dialog-overlay").textContent.replace(/\s+/g, " "));
      assert(/Перейти на «Старт»/.test(вопрос) && /договоры/.test(вопрос), "вопрос перед младшим тарифом не объясняет, что закроется: " + вопрос);
      await p.click(".confirm-dialog-overlay button:not(.primary):not(.danger)");
      await p.waitForTimeout(400);
      assertEqual(платежей, 0, "«Оставить «Про»» всё равно создал платёж");
    } finally {
      await ctx.close();
    }

    const old = await bootTier("pro", 1);
    try {
      const текст = await old.p.evaluate(() => document.body.innerText);
      assert(!/Про ✓/.test(текст), "старый план «pro» снова подписан «Про ✓», хотя доступ — «Стандарт»");
      assert(/Стандарт ✓/.test(текст), "у старого плана нет подписи «Стандарт ✓»");
    } finally {
      await old.ctx.close();
    }
  });

  await test("тарифы говорят правду: места пробного, отличия «Стандарта», каталог «Старта», профиль по тарифу", async () => {
    /* 29.09.2026, владелец: «проверь, чтобы тарифы везде отображались
       правильно, что входит и что не входит». Нашлось: таблица обещала
       пробному «до 3 человек» (сервер agency_seat_info даёт одно место),
       «Стандарт» подавал «Экспорт в Excel» своим отличием (открыт на всех),
       «Старт» — «короткий каталог» без чисел, профиль всем показывал набор
       «Стандарта». */
    const { ctx, p } = await bootTier("start1", 1);
    try {
      await p.evaluate(() => window.app.go("plans"));
      await p.waitForTimeout(500);
      const r = await p.evaluate(() => {
        const rows = [...document.querySelectorAll("#appContent table tr")];
        const row = (label) => { const tr = rows.find((x) => (x.children[0] || {}).textContent === label); return tr ? [...tr.children].slice(1).map((td) => td.textContent.trim()) : null; };
        const card = (name) => { const c = [...document.querySelectorAll(".plan-card")].find((x) => (x.querySelector(".plan-card-name") || {}).textContent === name); return c ? c.textContent : ""; };
        return { места: row("Пользователей в команде"), каталог: row("Каталог и пакеты услуг"), стандарт: card("Стандарт"), старт: card("Старт") };
      });
      assert(r.места, "в таблице нет строки «Пользователей в команде»");
      assertEqual(r.места[0], "1", "пробному снова обещано больше одного места: " + r.места.join(" | "));
      assert(!/Экспорт в Excel/.test(r.стандарт), "«Экспорт в Excel» снова подан отличием «Стандарта» — он открыт на всех тарифах");
      // 15 пакетов: с 17.10.2026 в «Старт» входят «Stories 1 — 2 часа» и «Stories с мероприятия» (START_PACKAGE_IDS)
      assert(/36 позиций · 15 пакетов/.test(r.каталог[1]) && /36 позиций · 15 пакетов/.test(r.старт), "каталог «Старта» не назван числами: " + r.каталог[1]);

      await p.evaluate(() => window.app.go("profile"));
      await p.waitForTimeout(500);
      const prof = await p.evaluate(() => ({
        head: (document.querySelector(".pf-included .pf-card-head p") || {}).textContent || "",
        locked: [...document.querySelectorAll(".pf-included .pf-feature.is-locked")].map((x) => x.textContent.replace(/\s+/g, " ").trim()),
      }));
      assert(/«Старт»/.test(prof.head), "профиль «Старта» не называет свой тариф: " + prof.head);
      assert(prof.locked.some((x) => /Договоры и брифы/.test(x) && /на «Стандарте»/.test(x)), "договоры на «Старте» не показаны закрытыми «на «Стандарте»»: " + prof.locked.join(" | "));
    } finally {
      await ctx.close();
    }
    const pro = await bootTier("pro12", 1);
    try {
      await pro.p.evaluate(() => window.app.go("profile"));
      await pro.p.waitForTimeout(500);
      assertEqual(await pro.p.evaluate(() => document.querySelectorAll(".pf-included .pf-feature.is-locked").length), 0,
        "на «Про» в профиле показаны закрытые возможности");
    } finally {
      await pro.ctx.close();
    }
  });

  await test("возврат из кассы: ждём именно этот платёж и называем новую дату, чужой платёж — не «оплата прошла»", async () => {
    /* Касса возвращает на ?payment=success и после отмены тоже, а продлевает
       вебхук. Было: через 2,5 с «подписка активна?» — у продлевающего она
       активна и до оплаты, и он читал «активирована» при любом исходе. */
    const профиль = (lastId) => ({
      id: "00000000-0000-0000-0000-000000000001", agency_id: "00000000-0000-0000-0000-000000000001",
      email: "owner@example.com", subscription_status: "active", subscription_plan: "pro12",
      subscription_expires_at: new Date(Date.now() + 400 * 86400000).toISOString(), yookassa_last_payment_id: lastId,
    });
    const тосты = (page) => page.evaluate(() => [...document.querySelectorAll("[class*='toast']")].map((t) => t.textContent.replace(/\s+/g, " ").trim()).join(" | "));
    for (const [lastId, ждём] of [["pay_42", true], ["pay_old", false]]) {
      const b = await bootWithSession(browser, baseUrl, { width: 1280, height: 900, profile: профиль(lastId) });
      try {
        await b.page.waitForTimeout(600);
        await b.page.evaluate(() => localStorage.setItem("adervis_pending_payment", JSON.stringify({ id: "pay_42", plan: "pro1", at: Date.now() })));
        await b.page.goto(baseUrl + "/index.html?payment=success", { waitUntil: "load" });
        if (ждём) {
          await b.page.waitForFunction(() => /Оплата прошла/.test(document.body.innerText), null, { timeout: 12000 });
          const т = await тосты(b.page);
          assert(/«Про» до \d+ \S+ \d{4}/.test(т), "после оплаты не названы тариф и новая дата: " + т);
          assert(!/\.\./.test(т), "в сообщении двойная точка: " + т);
          assertEqual(await b.page.evaluate(() => localStorage.getItem("adervis_pending_payment")), null, "ожидаемый платёж не забыт после подтверждения");
        } else {
          await b.page.waitForTimeout(6000);
          assert(!/Оплата прошла|активирована/.test(await b.page.evaluate(() => document.body.innerText)),
            "профиль с ДРУГИМ платежом объявлен как «оплата прошла»");
        }
      } finally {
        await b.context.close();
      }
    }
  });

  await test("тариф «Про»: свой бренд и калькулятор на сайте открыты", async () => {
    const { ctx, p } = await bootTier("pro1", 3);
    try {
      assertEqual(await p.evaluate(() => document.documentElement.getAttribute("data-tier")), "pro",
        "оплаченный «Про» приняли за другой тариф");
      // Подпись на КП — во вкладке «КП и договоры» (до 29.09.2026 — в «Компании»).
      await p.evaluate(() => { window.app.go("settings"); window.app._setSettingsTab("kp"); });
      await p.waitForTimeout(700);
      const бренд = await p.evaluate(() => { const b = document.getElementById("hideProposalBranding"); return !!b && !b.disabled; });
      // Публичный калькулятор живёт во вкладке «Интеграции», а не в «Компании».
      await p.evaluate(() => window.app._setSettingsTab("integrations"));
      await p.waitForTimeout(600);
      const pro = await p.evaluate(() => {
        const t = document.getElementById("appContent").textContent.replace(/\s+/g, " ");
        return { калькулятор: /Публичный калькулятор/.test(t) && !/Открывается на тарифе/.test(t) };
      });
      pro.бренд = бренд;
      assert(pro.бренд, "на «Про» подпись «Сделано в ADERVIS» всё ещё не снимается");
      assert(pro.калькулятор, "на «Про» публичный калькулятор не открылся");

      /* Тайминг на «Про»: у сделки его ещё нет → «Создать тайминг» → черновик
         типового дня и две ссылки. Сервер подменяем: create отдаёт запись с ключом. */
      let создано = null;
      await ctx.route("**/rest/v1/project_timings*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "null" }));
      await ctx.route("**/rest/v1/rpc/create_project_timing*", (r) => {
        создано = JSON.parse(r.request().postData() || "{}");
        r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
          id: "11111111-2222-3333-4444-777777777777", edit_token: "99999999-8888-7777-6666-555555555555",
          title: создано.p_title, shoot_date: создано.p_date, data: создано.p_data, version: 1 }) });
      });
      await p.evaluate(() => { window.app.openDeal("d0"); window.app.setDealView("timing"); });
      await p.waitForFunction(() => [...document.querySelectorAll("#appContent button")].some((b) => /Создать тайминг/.test(b.textContent)), null, { timeout: 5000 });
      await p.evaluate(() => window.app.tmCreate());
      await p.waitForSelector(".tm-row", { timeout: 5000 });
      assertEqual(создано.p_project_id, "d0", "тайминг создан не для открытой сделки");
      assertEqual(await p.$$eval(".tm-row", (els) => els.length), 6, "черновик тайминга — не типовой день из шести блоков");
      assert(создано.p_data.roles.includes("Администратор"), "в черновике нет должности «Администратор»");
      const ссылки = await p.$$eval(".tm-share button", (els) => els.map((e) => e.getAttribute("onclick")));
      assertEqual(ссылки.join(" "), "app.tmCopy('view') app.tmCopy('edit') app.tmRemove()", "нет двух ссылок (группе и администратору) и кнопки удаления");

      // «Удалить тайминг»: спрашиваем, удаляем запись по id и снова предлагаем создать.
      let удалено = "";
      await ctx.unroute("**/rest/v1/project_timings*");
      await ctx.route("**/rest/v1/project_timings*", (r) => {
        if (r.request().method() === "DELETE") { удалено = r.request().url(); return r.fulfill({ status: 200, contentType: "application/json", body: '[{"id":"11111111-2222-3333-4444-777777777777"}]' }); }
        r.fulfill({ status: 200, contentType: "application/json", body: "null" });
      });
      await p.click(".tm-share-foot button");
      await p.waitForSelector(".confirm-dialog-overlay .confirm-ok", { timeout: 3000 });
      await p.click(".confirm-dialog-overlay .confirm-ok");
      await p.waitForFunction(() => [...document.querySelectorAll("#appContent button")].some((b) => /Создать тайминг/.test(b.textContent)), null, { timeout: 5000 });
      assert(/id=eq\.11111111-2222-3333-4444-777777777777/.test(удалено), "удаление ушло не по id тайминга: " + удалено);
      assertEqual(await p.$$eval(".tm-row", (els) => els.length), 0, "после удаления на экране остались блоки тайминга");

      /* 514: съёмочный день из тайминга виден в общем календаре. Чужая или
         удалённая сделка (её нет в списке) строки не даёт. */
      const когда = await p.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
      await ctx.unroute("**/rest/v1/project_timings*");
      await ctx.route("**/rest/v1/project_timings*", (r) => r.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify([{ project_id: "d0", title: "День 1", shoot_date: когда }, { project_id: "нет-такой", title: "Чужая", shoot_date: когда }]) }));
      await p.evaluate(() => window.app.go("global-calendar"));
      await p.waitForSelector(".cal-event-label.shoot", { timeout: 5000 });
      const съёмки = await p.evaluate(() => ({
        вСетке: document.querySelectorAll(".cal-event-label.shoot").length,
        сбоку: [...document.querySelectorAll(".cal-up .cal-ev.shoot .cal-ev-sub")].map((x) => x.textContent.trim()),
      }));
      assertEqual(съёмки.вСетке, 1, "в сетке не одна съёмка: сделка без записи в списке тоже попала");
      assert(/^Съёмка/.test(съёмки.сбоку[0] || ""), "в «Ближайших» нет съёмки: " + JSON.stringify(съёмки.сбоку));
    } finally {
      await ctx.close();
    }
  });

  await test("финансы сделки: карточки одного строя, состав чипами, пустой список — с действиями", async () => {
    /* Владелец 21.09.2026 по скриншоту: «сделать блок красивее в нашем стиле».
       Было: подписи карточек вразнобой, слово «план» мелким текстом в
       заголовке, кнопка «+ Бюджет» внутри карточки, состав себестоимости —
       строкой текста, «+ Поступление / − Расход» сплошной заливкой светофором,
       фильтры с инлайновым белым цветом, пустой список — абзацем без действий.
       Проверяем РЕЗУЛЬТАТ: строй подписей, метки, чипы, сегменты и пустое
       состояние с кнопками. */
    const { ctx, p } = await bootWithState(`
      st.savedProjects.push({ id: "noMoneyDeal", name: "Без операций", client: "К", total: 0, paid: 0,
        crmStatus: "Лид", createdAt: "2026-09-21", updatedAt: "2026-09-21",
        snapshot: { project: { name: "Без операций", crmStatus: "Лид" }, selected: {}, payments: [], expenses: [], tasks: [] } });
    `, { width: 1440, height: 1000 });
    try {
      const первый = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("finance"); window.app.go("deal"); }, первый);
      await p.waitForTimeout(700);

      const блок = await p.evaluate(() => {
        const карточки = [...document.querySelectorAll(".fin-card")];
        const h3 = карточки.map((c) => c.querySelector("h3")).filter(Boolean);
        return {
          карточек: карточки.length,
          // 511: подписи у всех плиток приложения строчными, с одним значком слева
          строем: h3.filter((h) => getComputedStyle(h).textTransform === "none" && h.closest(".fin-card").querySelector(".stat-ic svg")).length,
          метки: [...document.querySelectorAll(".fin-tag")].map((x) => x.textContent.trim()),
          чипы: [...document.querySelectorAll(".fin-chips .fin-category-badge")].map((x) => x.textContent.replace(/\s+/g, " ").trim()),
          кнопки: [...document.querySelectorAll(".fin-quick-btn")].map((x) => ({
            текст: x.textContent.replace(/\s+/g, " ").trim(),
            фон: getComputedStyle(x).backgroundColor,
            рамка: getComputedStyle(x).borderTopWidth,
          })),
          активных: document.querySelectorAll(".fin-seg-btn.active").length,
          сегментов: document.querySelectorAll(".fin-seg-btn").length,
          кнопкаВКарточке: !!document.querySelector(".fin-card .btn"),
        };
      });
      assertEqual(блок.карточек, 5, "карточек финансов не пять: " + блок.карточек);
      assertEqual(блок.строем, 5, "подписи карточек разного строя: одинаковых " + блок.строем + " из 5");
      assert(блок.метки.length >= 2 && блок.метки.every((x) => x === "план"),
        "слово «план» не вынесено меткой: " + JSON.stringify(блок.метки));
      /* 509: чипы состава — только ненулевые и только когда источников хотя бы два
         (один источник повторял число карточки «Расходы»). */
      assert(блок.чипы.length === 0 || блок.чипы.length >= 2, "состав себестоимости одним чипом — повтор карточки: " + JSON.stringify(блок.чипы));
      assert(блок.чипы.every((x) => !/:\s*0\s*₽/.test(x)), "в составе себестоимости нулевой чип: " + JSON.stringify(блок.чипы));
      assert(!блок.кнопкаВКарточке, "внутри карточки снова стоит кнопка — ей там не место");
      assertEqual(блок.кнопки.length, 2, "кнопок добавления не две");
      for (const b of блок.кнопки) {
        assert(/^(\+|−|-)?\s*(Поступление|Расход)$/.test(b.текст.replace(/^\s*[+−-]\s*/, "$&")),
          "кнопка подписана иначе: " + b.текст);
        assert(parseFloat(b.рамка) >= 1, `кнопка «${b.текст}» без рамки — снова сплошная заливка`);
        const m = b.фон.match(/[\d.]+/g) || [];
        assert(m.length === 4 ? Number(m[3]) < 1 : true, `кнопка «${b.текст}» залита сплошным цветом: ${b.фон}`);
      }
      assertEqual(блок.активных, 1, "у фильтра операций не ровно один выбранный сегмент");
      assertEqual(блок.сегментов, 3, "сегментов фильтра не три");

      // Сделка без операций: пустое состояние с двумя действиями, а не абзац.
      await p.evaluate(() => { window.app.selectActiveDeal("noMoneyDeal"); window.app.setDealView("finance"); });
      await p.waitForTimeout(600);
      const пусто = await p.evaluate(() => {
        const e = document.querySelector("#appContent .empty");
        if (!e) return null;
        return { текст: e.textContent.replace(/\s+/g, " ").trim(), кнопок: e.querySelectorAll("button").length };
      });
      assert(пусто, "у сделки без операций нет пустого состояния");
      assert(/Операций пока нет/.test(пусто.текст), "пустое состояние молчит о том, что здесь будет: " + пусто.текст.slice(0, 60));
      assertEqual(пусто.кнопок, 2, "в пустом состоянии не две кнопки действия");

      // Кнопка из пустого состояния открывает окно операции.
      await p.click("#appContent .empty button");
      await p.waitForTimeout(400);
      assert(await p.$(".modal-overlay"), "кнопка из пустого состояния не открыла окно операции");
      await p.evaluate(() => window.app.closeFinanceModal());
    } finally {
      await ctx.close();
    }
  });

  await test("каталог: стрелка раздела раскрывает подразделы и в «Все» (амбассадор 23.11)", async () => {
    /* В «Все» клик по разделу только прокручивал к блоку, и стрелка не
       раскрывала подменю «Оборудования» и «Постпродакшна». */
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      await p.evaluate(() => { window.app.go("catalog"); window.app.setSearch(""); window.app.setTab("all"); window.scrollTo(0, 0); });
      await p.waitForTimeout(800);
      for (const g of ["gear", "post"]) {
        await p.click(`.catalog-cat-item[data-group="${g}"] .catalog-cat-chev`);
        await p.waitForTimeout(400);
        const st = await p.evaluate((gid) => ({
          subs: document.querySelectorAll(`.catalog-subgroups[data-subs-of="${gid}"] .catalog-subgroup`).length,
          open: document.querySelector(`.catalog-cat-item[data-group="${gid}"]`).dataset.open,
          tabAll: !!document.querySelector('.catalog-cat-item.active[onclick*="setTab(\'all\')"]'),
        }), g);
        assert(st.subs >= 2, `стрелка «${g}» в «Все» не раскрыла подразделы: ${st.subs}`);
        assertEqual(st.open, "1", `стрелка «${g}» не повернулась`);
        assert(st.tabAll, `стрелка «${g}» увела из «Все»`);
        await p.click(`.catalog-cat-item[data-group="${g}"] .catalog-cat-chev`);
        await p.waitForTimeout(400);
        const closed = await p.evaluate((gid) => document.querySelectorAll(`.catalog-subgroups[data-subs-of="${gid}"]`).length, g);
        assertEqual(closed, 0, `повторный клик по стрелке «${g}» не свернул подразделы`);
      }
    } finally {
      await b.context.close();
    }
  });

  await test("КП клиенту: у позиций сменами и днями видно, сколько смен (амбассадор 23.11)", async () => {
    const { context: ctx, page: p } = await bootLocal(browser, baseUrl, { width: 1200, height: 1000, seedDemo: true });
    try {
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("proposal"); window.app.go("deal"); }, id);
      await p.waitForTimeout(800);
      const notes = await p.$$eval(".proposal-preview .proposal-qty", (xs) => xs.map((x) => x.textContent.trim()));
      assert(notes.length >= 1, "в КП ни у одной позиции не указано число смен или дней");
      assert(notes.every((t) => /^\d+([.,]\d+)?\s(смен[аы]?|д(ень|ня|ней)|ч|\S+)( × \d+ (комплект(а|ов)?|чел\.))*$/.test(t)), "непонятная подпись количества: " + notes.join(" | "));
      assert(notes.some((t) => /смен/.test(t)), "у людей нет «N смен»: " + notes.join(" | "));
      // У аренды техники — и комплекты (тот же амбассадор, следом)
      assert(notes.some((t) => /д(ень|ня|ней) × \d+ комплект/.test(t)), "у аренды техники не видно комплектов: " + notes.join(" | "));
      // Ссылка клиенту получает то же: своё название позиции и количество
      const list = await p.evaluate((i) => {
        const proj = JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects.find((x) => x.id === i);
        const snap = JSON.parse(JSON.stringify(proj.snapshot));
        const first = Object.keys(snap.selected)[0];
        snap.selected[first].lineName = "Своё название позиции";
        return window.app.proposalServicesList(snap);
      }, id);
      assert(list.includes("Своё название позиции") || list.some((s) => s.startsWith("Своё название позиции · ")),
        "в ссылку клиенту ушло каталожное название вместо своего: " + list.join(" | "));
      assert(list.some((s) => / · \d+ смен/.test(s)) && list.some((s) => / · \d+ д(ень|ня|ней) × \d+ комплект/.test(s)),
        "в ссылке клиенту нет смен и комплектов: " + list.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  await test("КП клиенту: аванс назван суммой и совпадает с финансами, итог выделен, этапы в цвете", async () => {
    /* Документ, который читает ЗАКАЗЧИК. Было: итог набран как обычная строка
       таблицы (выделение жило только в печатной версии), заголовки колонок
       повторялись у каждого этапа, этапы без цвета, а сумму аванса клиент
       считал в уме — «50% предоплата» и всё. Хуже того, правило аванса жило в
       трёх местах: ссылка клиенту округляла до сотни (76 800 ₽), а экран
       студии писал половину (76 750 ₽) — одно число в двух видах.
       Проверяем РЕЗУЛЬТАТ на живой странице. */
    const { context: ctx, page: p, errors } =
      await bootLocal(browser, baseUrl, { width: 1200, height: 1000, seedDemo: true });
    try {
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("proposal"); window.app.go("deal"); }, id);
      await p.waitForTimeout(800);

      const док = await p.evaluate(() => {
        const doc = document.querySelector(".proposal-preview");
        if (!doc) return null;
        const total = doc.querySelector(".proposal-total td");
        const adv = doc.querySelector(".proposal-advance");
        const строка = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : "");
        return {
          итогКегль: total ? parseFloat(getComputedStyle(total).fontSize) : 0,
          итогЖирность: total ? Number(getComputedStyle(total).fontWeight) : 0,
          итог: строка(total),
          аванс: строка(adv),
          авансЧисло: adv ? Number((строка(adv).match(/([\d\s ]+)₽\s*$/) || [])[1].replace(/[^\d]/g, "")) : 0,
          шапокТаблиц: doc.querySelectorAll("table thead").length,
          таблиц: doc.querySelectorAll("table").length,
          этаповВЦвете: [...doc.querySelectorAll("h2.proposal-stage")]
            .filter((h) => {
              const c = getComputedStyle(h).borderLeftColor;
              return c && c !== "rgba(0, 0, 0, 0)" && parseFloat(getComputedStyle(h).borderLeftWidth) > 0;
            }).length,
          цвета: [...new Set([...doc.querySelectorAll("h2.proposal-stage")].map((h) => getComputedStyle(h).borderLeftColor))].length,
        };
      });
      assert(док, "на вкладке «КП» нет самого документа");
      assert(док.итогКегль >= 16 && док.итогЖирность >= 700,
        `итог документа не выделен: ${док.итогКегль}px, вес ${док.итогЖирность}`);
      assert(/аванс/i.test(док.аванс), "в КП не названа сумма аванса: «" + док.аванс + "»");
      assert(док.этаповВЦвете >= 3, "этапы в КП без цвета: " + док.этаповВЦвете);
      assert(док.цвета >= 3, "этапы в КП одного цвета — язык документа не совпал с продуктом");
      assert(док.таблиц > док.шапокТаблиц, "заголовки колонок повторяются у каждой таблицы: " + док.шапокТаблиц + " на " + док.таблиц);

      // То же число, что видит студия в «Финансах», и то же — в договоре.
      await p.evaluate(() => window.app.setDealView("finance"));
      await p.waitForTimeout(600);
      const вФинансах = await p.evaluate(() => {
        const sub = [...document.querySelectorAll(".fin-card .fin-sub")].map((x) => x.textContent.replace(/\s+/g, " ").trim());
        const s = sub.find((x) => /аванс/i.test(x)) || "";
        return Number((s.match(/([\d\s ]+)₽/) || [])[1] ? (s.match(/([\d\s ]+)₽/) || [])[1].replace(/[^\d]/g, "") : 0);
      });
      assert(вФинансах > 0, "в «Финансах» не показан аванс");
      assertEqual(вФинансах, док.авансЧисло,
        "аванс в КП и в «Финансах» разный — клиент и студия видят разные числа");

      assertEqual(errors.length, 0, "исключения на странице: " + errors.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  await test("онлайн-брифы: ссылка копируется нажатием, контакты кликабельны, ответы подписаны", async () => {
    /* Владелец 23.09.2026: «проработаем дизайн и логику с оформлением».
       Было: полный адрес со служебным uuid в монокорпусной строке (его не
       читают — его копируют), отдельная кнопка «Копировать ссылку» рядом,
       почта и телефон простым текстом, а ответы клиента метками БЕЗ подписи —
       «Другое» и «Обсудим» рядом, и что из этого бюджет, приходилось гадать.
       Превью резалось по счёту символов посреди слова. */
    const ЗАЯВКИ = [{
      id: "bx1", agency_id: "a", client_name: "Александр Хан",
      client_email: "sahka2488@gmail.com", client_phone: "+7 912 345-67-89",
      project_type: "Другое", budget: "Обсудим", deadline: "до 15 октября",
      status: "new", submitted_at: "2026-07-04T13:59:00Z",
      description: "Идея в том, чтобы снять игру в настольные игры за круглым столом и создать вайбовую атмосферу, помимо съёмки нужен монтаж и цветокоррекция, хочется тёплую картинку и живой звук.\nФормат: Ролик для соцсетей",
    }];
    const b = await bootWithSession(browser, baseUrl, { width: 1400, height: 1000 });
    try {
      await b.page.route("**/rest/v1/brief_submissions*", (r) =>
        r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ЗАЯВКИ) }));
      await b.page.waitForTimeout(600);
      await b.page.evaluate(() => window.app.go("briefs"));
      await b.page.waitForTimeout(1200);

      const r = await b.page.evaluate(() => {
        const строка = document.querySelector(".brief-link-box");
        const url = (document.querySelector(".brief-link-url") || {}).textContent || "";
        const prev = document.querySelector(".brief-preview");
        return {
          строкаКнопка: !!строка && строка.tagName === "BUTTON" && /copyBriefLink/.test(строка.getAttribute("onclick") || ""),
          вСтрокеUuid: /[0-9a-f]{8}-[0-9a-f]{4}/i.test(url),
          копироватьКнопок: [...document.querySelectorAll("#appContent button")]
            .filter((x) => /копировать/i.test(x.textContent || "")).length,
          контакты: [...document.querySelectorAll(".brief-contact")].map((x) => x.getAttribute("href") || ""),
          метки: [...document.querySelectorAll(".brief-tag")].map((x) => ({
            подпись: (x.querySelector("i") || {}).textContent || "",
            текст: x.textContent.replace(/\s+/g, " ").trim(),
          })),
          превьюМноготочие: prev ? /…$/.test((prev.textContent || "").trim()) : null,
          превьюСтрок: prev ? getComputedStyle(prev).webkitLineClamp : "",
        };
      });

      assert(r.строкаКнопка, "строка со ссылкой не копирует по нажатию");
      assert(!r.вСтрокеUuid, "в строке ссылки показан служебный uuid — читать его незачем");
      assertEqual(r.копироватьКнопок, 1, "кнопок «Копировать» на экране не одна: " + r.копироватьКнопок);
      assert(r.контакты.some((h) => h.startsWith("mailto:")), "почта заявки не ссылка");
      assert(r.контакты.some((h) => h.startsWith("tel:")), "телефон заявки не ссылка");
      const бюджет = r.метки.find((m) => /бюджет/i.test(m.подпись));
      const срок = r.метки.find((m) => /срок/i.test(m.подпись));
      assert(бюджет && /Обсудим/.test(бюджет.текст), "ответ про бюджет не подписан: " + JSON.stringify(r.метки));
      assert(срок && /октября/.test(срок.текст), "ответ про срок не подписан: " + JSON.stringify(r.метки));
      assert(r.превьюМноготочие === false, "превью снова режется по счёту символов");
      assertEqual(r.превьюСтрок, "2", "превью заявки не ограничено двумя строками");
      assertEqual(b.errors.length, 0, "исключения на странице: " + b.errors.join(" | "));
    } finally {
      await b.context.close();
    }
  });

  await test("пакеты: избранное и скрытые работают, как в каталоге", async () => {
    /* Просьба владельца 04.09.2026: «в пакетах не хватает ещё двух строчек в
       навигации». У каталога «Избранное» и «Скрытые» были с самого начала, у
       пакетов — нет, хотя пакетов 45 и выбирают из них так же часто.

       Свой контекст, а не общая страница набора: тест метит и прячет пакеты,
       и эти следы поехали бы в соседние проверки.

       Проверяем ЦЕПОЧКУ целиком: звезда → пакет в «Избранном»; скрытие → ушёл
       из «Всех», появился в «Скрытых»; возврат → вернулся, звезда цела. Прятать
       насовсем нельзя — за скрытым пакетом приходят, чтобы его вернуть. */
    const { context: ctx, page: p, errors } =
      await bootLocal(browser, baseUrl, { width: 1400, height: 950, seedDemo: true });
    try {
      await p.evaluate(() => window.app.go("packages"));
      await p.waitForTimeout(350);

      const нав = () => p.evaluate(() =>
        [...document.querySelectorAll(".catalog-cat-group .catalog-cat-item")]
          .map(b => b.textContent.replace(/\s+/g, " ").trim()));
      const карточек = () => p.evaluate(() => document.querySelectorAll(".pkg-cards-grid > *").length);

      const первая = await нав();
      assert(первая.some(x => /^Избранное/.test(x)), "в навигации пакетов нет «Избранного»: " + первая.join(" · "));
      assert(!первая.some(x => /^Скрытые/.test(x)),
        "«Скрытые» показаны, хотя ничего не скрыто — пустая строчка ведёт в пустоту: " + первая.join(" · "));

      const всего = await карточек();
      assert(всего > 1, "пакетов слишком мало для проверки: " + всего);

      const id = await p.evaluate(() => {
        const b = document.querySelector(".pkg-card-actions [onclick*='togglePkgFavorite']");
        return b ? (b.getAttribute("onclick").match(/togglePkgFavorite\('([^']+)'/) || [])[1] : null;
      });
      assert(id, "на карточке пакета нет кнопки «в избранное»");

      await p.evaluate((x) => window.app.togglePkgFavorite(x), id);
      await p.evaluate(() => window.app.setPkgCatFilter("favorites"));
      await p.waitForTimeout(300);
      assertEqual(await карточек(), 1, "во вкладке «Избранное» не тот набор пакетов");

      await p.evaluate(() => window.app.setPkgCatFilter("all"));
      await p.evaluate((x) => window.app.hidePkg(x), id);
      await p.waitForTimeout(300);
      assertEqual(await карточек(), всего - 1, "скрытый пакет остался в общем списке");
      assert((await нав()).some(x => /^Скрытые/.test(x)), "после скрытия не появилась строчка «Скрытые»");

      await p.evaluate(() => window.app.setPkgCatFilter("hidden"));
      await p.waitForTimeout(300);
      assertEqual(await карточек(), 1, "во вкладке «Скрытые» не тот набор");
      assert(await p.evaluate(() => !!document.querySelector(".pkg-card-actions [onclick*='restorePkg']")),
        "у скрытого пакета нет кнопки «Восстановить» — вернуть его нечем");

      await p.evaluate((x) => window.app.restorePkg(x), id);
      await p.evaluate(() => window.app.setPkgCatFilter("all"));
      await p.waitForTimeout(300);
      assertEqual(await карточек(), всего, "после восстановления пакет не вернулся в список");
      assert((await нав()).some(x => /^Избранное\s*1$/.test(x)),
        "восстановление сбросило звёздочку: " + (await нав()).join(" · "));

      assertEqual(errors.length, 0, "исключения на странице: " + errors.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  /* Служебные слова языка на экране: «undefined», «null», «NaN»,
     «[object Object]». Каждое означает одно и то же — вывели поле, которого в
     данных нет, и не подставили запасной вариант. Именно так календарь месяцами
     подписывал платежи словом «undefined» (13.09.2026).

     Данные НАРОЧНО дырявые: сделка вообще без полей, сделка с пустым именем и
     `total: null`, клиент без имени, задача без заголовка. Такие записи не
     выдумка — их приносят импорт (113 сделок из o!task), бот и старые версии
     формата, а нормализаторы до вложенных `snapshot` доходят не всегда.

     Обход по разделам в одном тесте: переход стоит около полусекунды, и
     отдельный тест на каждый экран сделал бы набор вдвое длиннее без выигрыша
     в точности — имя раздела всё равно приезжает в сообщение об ошибке. */
  await test("ни на одном экране нет «undefined», «NaN» и прочих слов из кода", async () => {
    const { ctx, p } = await bootWithState(`
      const сег = new Date().toISOString().slice(0, 10);
      st.savedProjects = [
        { id: "x1", snapshot: { payments: [{ id: "p1", date: сег, amount: 5000 }],
                                expenses: [{ id: "e1", date: сег, amount: 300 }],
                                tasks: [{ id: "t1", deadline: сег }] } },
        { id: "x2", name: "", client: "", total: null, crmStatus: "В работе",
          snapshot: { payments: [], expenses: [], tasks: [{ id: "t2", title: "", deadline: сег, status: "Новая" }] } },
        { id: "x3", name: "Сделка без клиента", crmStatus: "Лид", total: 10000, deadline: сег, snapshot: {} }
      ];
      st.clients = [{ id: "c1" }, { id: "c2", name: "Клиент без телефона" }];
      st.globalTasks = [{ id: "g1", deadline: сег }];
      st.payments = []; st.expenses = []; st.tasks = []; st.activeProjectId = "";
    `, { width: 1440, height: 950 });
    try {
      const разделы = ["home", "clients", "global-tasks", "proposals", "global-finances",
        "global-calendar", "calendar", "crm", "contracts", "company-team"];
      const найдено = [];
      for (const v of разделы) {
        await p.evaluate((x) => window.app.go(x), v);
        await p.waitForTimeout(450);
        const слова = await p.evaluate(() => {
          const t = document.getElementById("appContent").innerText;
          const out = [];
          [/undefined/g, /\bnull\b/g, /NaN/g, /\[object Object\]/g].forEach((re) => {
            const m = t.match(re);
            if (m) out.push(`${m[0]} ×${m.length}`);
          });
          return out;
        });
        if (слова.length) найдено.push(`${v}: ${слова.join(", ")}`);
      }
      assertEqual(найдено.length, 0, "служебные слова в интерфейсе — " + найдено.join(" | "));
    } finally {
      await ctx.close();
    }
  });

  /* Календарь: у денежного события в ячейке стояло «+11 323 ₽ · undefined».

     Поле `title` платежу проставляет normalizePayment, но платежи внутри
     `snapshot` сделки её проходят не всегда — так приходят импортированные и
     созданные ботом. Подпись бралась как есть, и служебное слово JavaScript
     оказывалось на экране у ВСЕХ денежных событий такой сделки.

     Проверяем не поле, а результат: на экране календаря нет ни одного
     «undefined», а подпись события называет сделку. */
  await test("календарь: платёж без названия подписан сделкой, а не «undefined»", async () => {
    const { ctx, p } = await bootWithState(`
      const сегодня = new Date().toISOString().slice(0, 10);
      st.savedProjects = [{
        id: "cal1", name: "Лукойл — ролик", client: "Лукойл", total: 100000, paid: 50000,
        crmStatus: "В работе",
        snapshot: {
          // Ни title, ни note — как у платежей из импорта и от бота.
          payments: [{ id: "cpay1", date: сегодня, amount: 50000 }],
          expenses: [{ id: "cexp1", date: сегодня, amount: 1200 }],
          tasks: [],
        },
      }];
      st.activeProjectId = ""; st.payments = []; st.expenses = []; st.tasks = [];
    `, { width: 1440, height: 950 });
    try {
      await p.evaluate(() => window.app.go("global-calendar"));
      await p.waitForTimeout(700);
      const r = await p.evaluate(() => ({
        undefinedНаЭкране: (document.getElementById("appContent").innerText.match(/undefined/g) || []).length,
        подписи: [...document.querySelectorAll("#appContent .cal-event-label")].map((e) => e.textContent.trim()),
      }));
      assertEqual(r.undefinedНаЭкране, 0, "на экране календаря есть «undefined»");
      assert(r.подписи.some((t) => t.includes("Лукойл — ролик")),
        "подпись денежного события не называет сделку: " + JSON.stringify(r.подписи));
    } finally {
      await ctx.close();
    }
  });

  /* Смета: пояснение к модели расчёта — один раз на экран.

     Текст объясняет саму модель («стоимость считается от цены, уровня сложности
     и итераций»), а не конкретную позицию, и печатался у КАЖДОЙ строки: в
     демо-смете из 21 позиции это 21 одинаковая фраза подряд, страница —
     11 800px. Меряем результат: сколько на экране одинаковых пояснений. */
  await test("смета: пояснение к модели расчёта не повторяется на каждой позиции", async () => {
    // Свой контекст: общая страница набора к этому месту приходит с пустой
    // сметой (её разбирают предыдущие тесты), а нам нужна демо-смета целиком.
    const b = await bootLocal(browser, baseUrl, { width: 1280, height: 900, seedDemo: true });
    try {
      await b.page.evaluate(() => window.app.go("estimate"));
      await b.page.waitForTimeout(600);
      const r = await b.page.evaluate(() => {
        const notes = [...document.querySelectorAll("#appContent .calc-box .mini-note")]
          .map((n) => n.textContent.trim());
        const счёт = {};
        notes.forEach((t) => { счёт[t] = (счёт[t] || 0) + 1; });
        return {
          позиций: document.querySelectorAll("#appContent .item").length,
          повторы: Object.entries(счёт).filter(([, n]) => n > 1),
        };
      });
      assert(r.позиций >= 5, `в демо-смете всего ${r.позиций} позиций — проверять нечего`);
      assertEqual(r.повторы.length, 0,
        "одинаковые пояснения на экране: " + r.повторы.map(([t, n]) => `${n}× «${t.slice(0, 40)}…»`).join("; "));
    } finally {
      await b.context.close();
    }
  });

  /* Каталог по скриншоту владельца 15.09.2026 («что ещё улучшить — логику,
     дизайн, навигацию»):
     - над сеткой всегда стояло «Каталог услуг» — теперь шапка называет раздел
       и подраздел, а число позиций в ней совпадает с карточками;
     - в колонке одно число значило то «в смете», то «в разделе» — теперь число
       раздела не зависит от сметы, выбранное — отдельной меткой;
     - бейдж «Расходы» стоял на каждой карточке самого раздела «Расходы»;
     - цена «3000» без разрядов и валюты: теперь «3 000», ввод с пробелами
       сохраняется, пустое поле цену не обнуляет. */
  await test("каталог: шапка раздела, честные счётчики, цена с разрядами", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      await p.evaluate(() => { window.app.go("catalog"); window.app.setTab("grp:money"); });
      await p.waitForTimeout(500);
      const money = await p.evaluate(() => ({
        title: document.querySelector("#appContent .catalog-section-head h2")?.textContent.trim(),
        count: parseInt(document.querySelector("#appContent .catalog-section-head .catalog-found-count")?.textContent || "0", 10),
        cards: document.querySelectorAll("#appContent .item--catalog").length,
        badges: [...document.querySelectorAll("#appContent .item--catalog .badge")].filter((x) => x.textContent.trim() === "Расходы").length,
      }));
      assertEqual(money.title, "Расходы", "шапка не называет открытый раздел");
      assert(money.cards > 0, "в разделе «Расходы» нет карточек");
      assertEqual(money.count, money.cards, "число в шапке не совпадает с карточками");
      assertEqual(money.badges, 0, "внутри «Расходов» каждая карточка всё ещё подписана «Расходы»");

      // Во «Все» расходы смешаны с услугами — там бейдж нужен.
      await p.evaluate(() => { window.app.setTab("all"); window.app.setSearch("парковка"); });
      await p.waitForTimeout(600);
      const allBadge = await p.evaluate(() =>
        [...document.querySelectorAll("#appContent .item--catalog .badge")].some((x) => x.textContent.trim() === "Расходы"));
      assert(allBadge, "во «Все» у расхода пропал бейдж «Расходы»");
      await p.evaluate(() => window.app.setSearch(""));
      await p.waitForTimeout(400);

      // Подраздел — «Раздел › Подраздел».
      const sub = await p.evaluate(() => {
        window.app.toggleCatalogGroup("gear");
        const b = document.querySelector('[data-subs-of="gear"] .catalog-subgroup');
        const tab = (b.getAttribute("onclick").match(/setTab\('([^']+)'\)/) || [])[1];
        const label = b.querySelector("span span:last-child").textContent.trim();
        window.app.setTab(tab);
        return { label };
      });
      await p.waitForTimeout(400);
      const subHead = await p.evaluate(() => document.querySelector("#appContent .catalog-section-head h2")?.textContent.replace(/\s+/g, " ").trim());
      assertEqual(subHead, "Оборудование" + sub.label, "шапка подраздела не называет раздел и подраздел");

      // Число у раздела — размер раздела, в смете — отдельной меткой.
      const nav = await p.evaluate(() => [...document.querySelectorAll("#appContent .catalog-cat-item[data-group]")].map((b) => ({
        g: b.dataset.group, size: +b.dataset.groupSize,
        count: +(b.querySelector(".catalog-cat-count")?.textContent || -1),
        picked: b.querySelector(".catalog-cat-sub.is-picked")?.textContent.trim() || "",   // с 12.12 «в смете» — второй строкой раздела, с суммой
      })));
      const off = nav.filter((x) => x.count !== x.size);
      assertEqual(off.length, 0, "число у раздела не равно его размеру: " + JSON.stringify(off));
      assert(nav.some((x) => x.picked), "в демо-смете есть позиции, но ни у одного раздела нет метки «в смете»");

      // Цена: разряды на экране, ввод с пробелом, пустое поле не обнуляет.
      await p.evaluate(() => { window.app.setTab("grp:money"); });
      await p.waitForTimeout(400);
      const shown = await p.evaluate(() => [...document.querySelectorAll("#appContent .item--catalog .catalog-price-input")].map((x) => x.value).find((v) => /\d/.test(v)));
      assert(/^\d{1,3}( \d{3})+$|^\d{1,3}$/.test(shown.replace(/ | /g, " ")), "цена без разрядов: " + shown);

      const priced = p.locator("#appContent .item--catalog", { hasText: "Аренда простой локации" }).locator(".catalog-price-input");
      await priced.fill("12 500");
      await priced.press("Tab");
      const ok = p.locator(".confirm-dialog-overlay .confirm-ok");
      await ok.waitFor({ timeout: 3000 });
      await ok.click();
      await p.waitForTimeout(400);
      const after = await p.locator("#appContent .item--catalog", { hasText: "Аренда простой локации" }).locator(".catalog-price-input").inputValue();
      assertEqual(after.replace(/ | /g, " "), "12 500", "ввод «12 500» не сохранился как 12 500");

      const again = p.locator("#appContent .item--catalog", { hasText: "Аренда простой локации" }).locator(".catalog-price-input");
      await again.fill("");
      await again.press("Tab");
      await p.waitForTimeout(400);
      const kept = await p.locator("#appContent .item--catalog", { hasText: "Аренда простой локации" }).locator(".catalog-price-input").inputValue();
      assertEqual(kept.replace(/ | /g, " "), "12 500", "пустое поле цены обнулило цену");
    } finally {
      await b.context.close();
    }
  });

  /* Своя позиция в сетке каталога рисовалась формой с полями — вдвое выше
     соседей, и стандартная карточка рядом растягивалась пустым низом (скриншот
     владельца 15.09.2026). Теперь это та же карточка с меткой «Своя».
     Попутно: подраздел-категория («Постпродакшн › Фото», в колонке 4) открывал
     11 позиций — фильтр шёл по категории во всём каталоге. */
  await test("каталог: своя позиция — обычная карточка, подраздел-категория показывает своё число", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      await p.evaluate(() => { window.app.go("services"); window.app.createCustomItemIn("grp:prep"); });
      await p.waitForTimeout(400);
      await p.fill('.modal-box [data-scope="custom"][data-key="name"]', "Своя в ряду");
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(500);
      const row = await p.evaluate(() => {
        const own = [...document.querySelectorAll("#appContent .item--custom")].find((c) => /Своя в ряду/.test(c.textContent));
        if (!own) return null;
        const top = own.getBoundingClientRect().top;
        const neighbours = [...document.querySelectorAll("#appContent .item--catalog")].filter((c) => c !== own && Math.abs(c.getBoundingClientRect().top - top) < 2);
        return {
          ownH: Math.round(own.getBoundingClientRect().height),
          nH: neighbours.map((c) => Math.round(c.getBoundingClientRect().height)),
          fields: own.querySelectorAll("input:not(.catalog-price-input), select, textarea").length,
          pill: !!own.querySelector(".cat-own-pill"),
        };
      });
      assert(row, "своей позиции нет в сетке");
      assertEqual(row.fields, 0, "в карточке своей позиции снова поля формы");
      assert(row.pill, "у своей позиции нет метки «Своя»");
      assert(row.nH.length > 0, "у своей позиции нет соседа в ряду — проверять высоту не с чем");
      const выше = Math.max(...row.nH.map((h) => Math.abs(h - row.ownH)));
      assert(выше <= 2, `своя позиция и сосед разной высоты: ${row.ownH} против ${JSON.stringify(row.nH)}`);

      // Подраздел-категория: число в колонке = число карточек = число в шапке.
      await p.evaluate(() => { window.app.setTab("all"); window.app.toggleCatalogGroup("post"); });
      await p.waitForTimeout(300);
      const sub = await p.evaluate(() => {
        const btn = [...document.querySelectorAll('[data-subs-of="post"] .catalog-subgroup')]
          .find((x) => /setTab\('cat:post:photo'\)/.test(x.getAttribute("onclick") || ""));
        return btn ? +btn.querySelector(".catalog-cat-count").textContent : null;
      });
      assert(sub !== null, "у «Постпродакшна» нет подраздела «Фото» с вкладкой cat:post:photo");
      await p.evaluate(() => window.app.setTab("cat:post:photo"));
      await p.waitForTimeout(400);
      const shown = await p.evaluate(() => ({
        cards: document.querySelectorAll("#appContent .item--catalog").length,
        head: parseInt(document.querySelector("#appContent .catalog-section-head .catalog-found-count").textContent, 10),
        // Между разделом и подразделом — значок-стрелка, текста там нет.
        title: document.querySelector("#appContent .catalog-section-head h2").textContent.replace(/\s+/g, ""),
      }));
      assertEqual(shown.cards, sub, "подраздел «Фото» открыл не столько позиций, сколько обещает колонка");
      assertEqual(shown.head, sub, "число в шапке не совпадает с колонкой");
      assertEqual(shown.title, "ПостпродакшнФото", "шапка подписала подраздел чужим разделом");
    } finally {
      await b.context.close();
    }
  });

  /* «В команде должны быть люди» (владелец 16.09.2026): раздел выводился из
     СПОСОБА РАСЧЁТА — всё, что считается за смену или день, падало в «Команду».
     Там оказались аренда LED-экрана, звука, проектора, рации и десяток съёмочных
     услуг. Аренда уехала в «Оборудование», съёмочные услуги — в новый раздел
     «Съёмка», оформление зоны — в «Подготовку». */
  await test("каталог: в «Команде» только люди, аренда — в «Оборудовании», съёмка — своим разделом", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      const names = async (tab) => {
        await p.evaluate((t) => { window.app.go("services"); window.app.setTab(t); }, tab);
        await p.waitForTimeout(300);
        for (let i = 0; i < 4; i++) await p.evaluate(() => window.app.catalogShowMore());
        await p.waitForTimeout(250);
        return p.evaluate(() => [...document.querySelectorAll("#appContent .item--catalog h3")].map((h) => h.textContent.trim()));
      };

      const crew = await names("grp:crew");
      assert(crew.length > 10, "в «Команде» подозрительно мало позиций: " + crew.length);
      const чужие = crew.filter((n) => /^Аренда|рац|съёмка|трансляц|Печать фото/i.test(n));
      assertEqual(чужие.length, 0, "в «Команде» не люди: " + чужие.join(", "));

      const gear = await names("grp:gear");
      ["Аренда LED-экрана", "Аренда звукового оборудования", "Аренда проектора и экрана", "Комплект раций"].forEach((n) =>
        assert(gear.includes(n), `«${n}» не попала в «Оборудование»`));

      const shoot = await names("grp:shoot");
      ["Предметная съёмка", "Аэрофотосъёмка", "Прямая трансляция (стрим)", "Многокамерная съёмка (3 камеры)"].forEach((n) =>
        assert(shoot.includes(n), `«${n}» не попала в раздел «Съёмка»`));

      // Подразделы «Съёмки» — по смыслу, а не по внутренним категориям: иначе
      // выходило «Съёмка › Съёмка».
      await p.evaluate(() => { const o = document.querySelector('.catalog-cat-item[data-group="shoot"]'); if (o && o.dataset.open !== "1") window.app.toggleCatalogGroup("shoot"); });
      await p.waitForTimeout(300);
      const subs = await p.evaluate(() => [...document.querySelectorAll('[data-subs-of="shoot"] .catalog-subgroup')]
        .map((x) => x.querySelector("span span:last-child").textContent.trim()));
      assertEqual(subs.join("|"), "Фото|Видео и трансляции", "подразделы «Съёмки» не те");

      // Плюс у самого раздела кладёт позицию в самый населённый подраздел, а не в «Прочее».
      await p.evaluate(() => window.app.createCustomItemIn("grp:shoot"));
      await p.waitForTimeout(400);
      const место = await p.evaluate(() => document.querySelector(".modal-box .place-summary-text")?.textContent.replace(/\s+/g, " ").trim());
      assertEqual(место, "Съёмка Фото", "новая позиция раздела упала не в типичный подраздел");
      await p.click(".modal-box .u-modal-close");
      await p.waitForTimeout(300);

      /* Ничего не потерялось: сумма разделов = весь каталог. Считаем по числу в
         шапке, а не по карточкам: во «Все» они показываются порциями. */
      await names("all");
      const r = await p.evaluate(() => ({
        sums: [...document.querySelectorAll("#appContent .catalog-cat-item[data-group]")].reduce((a, b) => a + (+b.dataset.groupSize || 0), 0),
        total: parseInt(document.querySelector("#appContent .catalog-section-head .catalog-found-count").textContent, 10),
      }));
      assertEqual(r.sums, r.total, `по разделам ${r.sums} позиций, а в каталоге ${r.total} — что-то потерялось`);
    } finally {
      await b.context.close();
    }
  });

  /* Доска задач (скриншот владельца 18.09.2026, «улучшать визуал»): срок красил
     красным всё подряд — и просроченную задачу, и ту, что через пять дней
     (шкала сделок: «неделя до сдачи» — уже тревога). Приоритет и исполнитель на
     карточке не показывались. Теперь у задачи своя шкала сроков, приоритет выше
     обычного виден меткой и полосой, у колонки «+» заводит задачу в свой статус. */
  await test("задачи: шкала сроков, приоритет на карточке, «+» в колонке, «На сегодня»", async () => {
    await dismissStaleDialog(page);
    // Местная дата, как у todayIso() в приложении: toISOString() даёт UTC, и
    // после полуночи по Москве «сегодня» выходило вчерашним (упал 19.09.2026).
    const day = (n) => { const x = new Date(); x.setDate(x.getDate() + n);
      return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
    const { ctx, p } = await bootWithState(`
      st.globalTasks = [
        { id: "v1", title: "Просроченная", status: "Новая", priority: "Срочно", deadline: "${day(-2)}", comments: [] },
        { id: "v2", title: "На сегодня", status: "В работе", priority: "Средний", deadline: "${day(0)}", assignee: "Анна", comments: [{ id: "c", text: "ок", author: "Я", createdAt: "2026-09-10" }] },
        { id: "v3", title: "Через пять дней", status: "Новая", priority: "Средний", deadline: "${day(5)}", comments: [] },
      ];
      st.globalTaskView = "board"; st.savedProjects = []; st.activeProjectId = null; st.tasks = [];
    `, { width: 1440, height: 900 });
    try {
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      const r = await p.evaluate(() => {
        const card = (id) => document.querySelector(`.gtask-card[data-drag-id="${id}"]`);
        const due = (id) => (card(id)?.querySelector(".gtask-due")?.className || "").replace("gtask-due", "").trim();
        return {
          v1: due("v1"), v2: due("v2"), v3: due("v3"),
          v1prio: card("v1")?.classList.contains("prio-urgent") && !!card("v1")?.querySelector(".gtask-prio.is-urgent"),
          v3prio: !!card("v3")?.querySelector(".gtask-prio"),
          v2who: card("v2")?.querySelector(".gtask-assignee")?.textContent.trim(),
          v2comments: card("v2")?.querySelector(".gtask-comments")?.textContent.trim(),
          today: document.querySelector(".gtask-stats")?.innerText.replace(/\s+/g, " "),
        };
      });
      assertEqual(r.v1, "is-overdue", "просроченный срок не выделен как просроченный");
      assertEqual(r.v2, "is-today", "срок сегодня не выделен");
      assertEqual(r.v3, "is-later", "срок через пять дней снова тревожный: " + r.v3);
      assert(r.v1prio, "у срочной задачи нет метки и полосы приоритета");
      assert(!r.v3prio, "у задачи с обычным приоритетом появилась метка приоритета");
      assertEqual(r.v2who, "А", "исполнитель не показан инициалом на карточке");
      assertEqual(r.v2comments, "1", "число комментариев не показано на карточке");
      assert(/НА СЕГОДНЯ 1/i.test(r.today.toUpperCase()), "плитка «На сегодня» не посчитала задачу: " + r.today);

      // Общая «Своя задача» — только в списке: на доске её заменяют «+» колонок.
      assert(!(await p.$(".gtask-add")), "на доске осталась общая «Своя задача» рядом с плюсами колонок");
      await p.evaluate(() => window.app.setGlobalTaskView("list"));
      await p.waitForTimeout(300);
      assert(await p.$(".gtask-add"), "в виде списком пропала «Своя задача» — завести задачу нечем");
      await p.evaluate(() => window.app.setGlobalTaskView("board"));
      await p.waitForTimeout(300);

      /* Быстрое добавление как в Trello (18.09.2026): поле прямо в колонке,
         Enter — задача встала в ЭТОТ статус, поле осталось открытым и в фокусе
         под следующую, окно не открывалось; Esc — поле закрыто. */
      const col = '.gtask-board-col[data-drop-status="На согласовании"]';
      await p.locator(`${col} .gtask-quick-open`).click();
      await p.waitForTimeout(250);
      assert(await p.evaluate(() => document.activeElement?.classList.contains("gtask-quick-input")), "поле быстрого добавления не получило фокус");
      await p.keyboard.type("Согласовать смету", { delay: 10 });
      await p.keyboard.press("Enter");
      await p.waitForTimeout(300);
      await p.keyboard.type("Второе дело", { delay: 10 });
      await p.keyboard.press("Enter");
      await p.waitForTimeout(300);
      const q = await p.evaluate((sel) => {
        const c = document.querySelector(sel);
        const input = c.querySelector(".gtask-quick-input");
        return {
          titles: [...c.querySelectorAll(".gtask-card-title")].map((x) => x.textContent.trim()),
          open: !!input, focused: document.activeElement === input, empty: input ? input.value === "" : null,
          modal: !!document.querySelector(".task-modal-box"),
        };
      }, col);
      assert(q.titles.includes("Согласовать смету") && q.titles.includes("Второе дело"), "быстрое добавление не положило задачи в свою колонку: " + JSON.stringify(q.titles));
      assert(q.open && q.focused && q.empty, "после Enter поле не осталось открытым и пустым в фокусе: " + JSON.stringify(q));
      assert(!q.modal, "быстрое добавление открыло окно задачи");
      await p.keyboard.press("Escape");
      await p.waitForTimeout(250);
      assert(!(await p.$(`${col} .gtask-quick-input`)), "Esc не закрыл поле быстрого добавления");
    } finally {
      await ctx.close();
    }
  });

  /* Ручной порядок на доске задач, как в Trello (владелец 18.09.2026:
     «перетаскивать между собой»). Раньше колонка всегда шла по сроку, и
     переставить карточки было нельзя. Проверяем: внутри колонки вверх, между
     колонками в конкретное место, задачу сделки вперемешку с личными, и что
     порядок переживает перерисовку и перезагрузку. */
  await test("доска задач: карточки переставляются внутри колонки и встают на место в другой", async () => {
    await dismissStaleDialog(page);
    const { ctx, p } = await bootWithState(`
      st.globalTasks = [
        { id: "o1", title: "Первая", status: "Новая", priority: "Средний", comments: [] },
        { id: "o2", title: "Вторая", status: "Новая", priority: "Средний", comments: [] },
        { id: "o3", title: "Третья", status: "Новая", priority: "Средний", comments: [] },
        { id: "o4", title: "Работа А", status: "В работе", priority: "Средний", comments: [] },
        { id: "o5", title: "Работа Б", status: "В работе", priority: "Средний", comments: [] },
      ];
      st.globalTaskView = "board";
      st.savedProjects = [{ id: "op1", name: "Сделка", client: "К", total: 1000, paid: 0, crmStatus: "В работе",
        createdAt: "2026-09-01", updatedAt: "2026-09-01",
        snapshot: { payments: [], expenses: [], tasks: [{ id: "opt", title: "Проектная", status: "Новая", priority: "Средний", comments: [] }] } }];
      st.activeProjectId = null; st.tasks = [];
    `, { width: 1440, height: 900 });
    const col = (status) => p.evaluate((s) => [...document.querySelectorAll(`.gtask-board-col[data-drop-status="${s}"] .gtask-card-title`)]
      .map((x) => x.textContent.trim()), status);
    // Тянем карточку и бросаем в верхнюю четверть целевой (встать ПЕРЕД ней)
    // или под последнюю карточку колонки (встать в конец).
    const drag = async (title, targetStatus, beforeTitle) => {
      const from = await p.locator(".gtask-card", { hasText: title }).first().boundingBox();
      let tx, ty;
      if (beforeTitle) {
        const t = await p.locator(`.gtask-board-col[data-drop-status="${targetStatus}"] .gtask-card`, { hasText: beforeTitle }).first().boundingBox();
        tx = t.x + t.width / 2; ty = t.y + t.height * 0.2;
      } else {
        const c = await p.locator(`.gtask-board-col[data-drop-status="${targetStatus}"] .gtask-board-list`).boundingBox();
        tx = c.x + c.width / 2; ty = c.y + c.height - 4;
      }
      await p.mouse.move(from.x + 40, from.y + from.height / 2);
      await p.mouse.down();
      await p.mouse.move(tx, ty, { steps: 14 });
      await p.waitForTimeout(80);
      await p.mouse.up();
      await p.waitForTimeout(350);
    };
    try {
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      const start = await col("Новая");
      assert(start.length === 4 && start.includes("Проектная"), "в «Новой» не четыре карточки: " + JSON.stringify(start));
      const last = start[start.length - 1];

      // Внутри колонки: последнюю — наверх.
      await drag(last, "Новая", start[0]);
      const a = await col("Новая");
      assertEqual(a[0], last, "карточка не встала наверх колонки: " + JSON.stringify(a));
      assertEqual(a.length, 4, "перестановка потеряла или размножила карточки: " + JSON.stringify(a));

      // Между колонками — в конкретное место: «Вторая» встаёт ПЕРЕД «Работа Б».
      await drag("Вторая", "В работе", "Работа Б");
      assertEqual((await col("В работе")).join("|"), "Работа А|Вторая|Работа Б", "карточка встала не туда в другой колонке");

      // Задача сделки переставляется вместе с личными.
      const n1 = await col("Новая");
      await drag("Проектная", "Новая", n1[0]);
      assertEqual((await col("Новая"))[0], "Проектная", "задачу сделки не переставить среди личных");

      // Порядок живёт после перерисовки и после перезагрузки.
      const before = { n: await col("Новая"), w: await col("В работе") };
      await p.evaluate(() => { window.app.setGlobalTaskView("list"); window.app.setGlobalTaskView("board"); });
      await p.waitForTimeout(300);
      assertEqual((await col("Новая")).join("|"), before.n.join("|"), "порядок сбился после перерисовки");
      await p.reload({ waitUntil: "load" });
      await p.waitForTimeout(900);
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      assertEqual((await col("Новая")).join("|"), before.n.join("|"), "порядок «Новой» не пережил перезагрузку");
      assertEqual((await col("В работе")).join("|"), before.w.join("|"), "порядок «В работе» не пережил перезагрузку");
    } finally {
      await ctx.close();
    }
  });

  /* Вкладка «Задачи» в сделке — та же доска, что в разделе «Задачи» (владелец
     18.09.2026: «тут задачи тоже переделать красивее в тему»). Раньше там был
     свой канбан с полями ввода в карточках. Проверяем, что доска та же, что
     быстрое добавление кладёт задачу в сделку, окно открывается на месте,
     и ручной порядок переживает уход с вкладки. */
  await test("задачи сделки: та же доска, быстрое добавление, окно на месте, порядок", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("tasks"); }, id);
      await p.waitForTimeout(500);
      const col = (s) => p.evaluate((st) => [...document.querySelectorAll(`.gtask-board-col[data-drop-status="${st}"] .gtask-card-title`)].map((x) => x.textContent.trim()), s);
      const before = await col("Новая");

      await p.locator('.gtask-board-col[data-drop-status="Новая"] .gtask-quick-open').click();
      await p.waitForTimeout(250);
      await p.keyboard.type("Сценарий", { delay: 10 }); await p.keyboard.press("Enter"); await p.waitForTimeout(300);
      await p.keyboard.type("Локация", { delay: 10 }); await p.keyboard.press("Enter"); await p.waitForTimeout(300);
      await p.keyboard.press("Escape"); await p.waitForTimeout(250);

      const r = await p.evaluate(() => ({
        old: document.querySelectorAll("#appContent .kanban-col, #appContent .task-card, #appContent .task-title-input").length,
        labels: document.querySelectorAll("#appContent .gtask-card .gtask-project").length,
        inState: window.app && null,
      }));
      assertEqual(r.old, 0, "на вкладке сделки остался старый канбан с полями в карточках");
      assertEqual(r.labels, 0, "внутри сделки на карточках метка проекта — лишняя, все задачи тут её");
      const after = await col("Новая");
      assertEqual(after.slice(-2).join("|"), "Сценарий|Локация", "быстрое добавление не положило задачи вниз колонки: " + JSON.stringify(after));
      assertEqual(after.length, before.length + 2, "задач в колонке не прибавилось на две");

      // Задача принадлежит сделке: видна в общем разделе с меткой этой сделки.
      await p.evaluate(() => window.app.go("global-tasks"));
      await p.waitForTimeout(400);
      const inGlobal = await p.evaluate(() => [...document.querySelectorAll(".gtask-row, .gtask-card")]
        .some((c) => /Сценарий/.test(c.textContent) && !/Личная/.test(c.textContent)));
      assert(inGlobal, "задача из быстрого добавления в сделке не появилась в общем разделе как задача сделки");
      await p.evaluate(() => { window.app.go("deal"); window.app.setDealView("tasks"); });
      await p.waitForTimeout(400);

      // Нажатие на карточку открывает окно задачи здесь же.
      await p.locator(".gtask-card", { hasText: "Локация" }).click();
      await p.waitForTimeout(300);
      const modal = await p.evaluate(() => document.querySelector(".task-modal-box input")?.value);
      assertEqual(modal, "Локация", "нажатие на карточку не открыло окно этой задачи");
      await p.evaluate(() => window.app.closeTaskModal());
      await p.waitForTimeout(250);

      // Перетащить «Локация» наверх колонки; порядок живёт после ухода с вкладки.
      const from = await p.locator(".gtask-card", { hasText: "Локация" }).boundingBox();
      const first = await p.locator('.gtask-board-col[data-drop-status="Новая"] .gtask-card').first().boundingBox();
      await p.mouse.move(from.x + 40, from.y + from.height / 2); await p.mouse.down();
      await p.mouse.move(first.x + first.width / 2, first.y + first.height * 0.2, { steps: 14 });
      await p.waitForTimeout(80); await p.mouse.up(); await p.waitForTimeout(400);
      assertEqual((await col("Новая"))[0], "Локация", "карточку сделки не переставить наверх");
      await p.evaluate(() => { window.app.setDealView("estimate"); window.app.setDealView("tasks"); });
      await p.waitForTimeout(400);
      assertEqual((await col("Новая"))[0], "Локация", "порядок задач сделки сбился после ухода с вкладки");
    } finally {
      await b.context.close();
    }
  });

  /* Карточки клиентов (владелец 19.09.2026: «слишком большие карточки»):
     были 150–220px и три в ряд, одну ячейку занимал «Новый клиент». Теперь
     компактные, «N сделок ›» ведёт в проекты, телефон — ссылкой для звонка,
     «Новый клиент» — в шапке. */
  await test("клиенты: компактные карточки, сделки ссылкой, звонок, «Новый клиент» в шапке", async () => {
    const { ctx, p } = await bootWithState(`
      st.clients = Array.from({ length: 10 }, (_, i) => ({ id: "cc" + i, name: "Клиент " + i, company: "Компания " + i,
        phone: i === 0 || i === 3 ? "+7 912 499-89-42" : "", email: i === 3 ? "a@b.ru" : "", status: i === 1 ? "paused" : "new" }));
      st.savedProjects = [{ id: "ccp", name: "Сделка", client: "Клиент 0", clientId: "cc0", total: 100000, paid: 60000,
        crmStatus: "В работе", createdAt: "2026-09-01", updatedAt: "2026-09-01", snapshot: { payments: [], expenses: [], tasks: [] } }];
      st.activeProjectId = ""; st.clientsView = "grid";
    `, { width: 1440, height: 900 });
    try {
      await p.evaluate(() => { window.app.setClientsView("grid"); window.app.go("clients"); });
      await p.waitForTimeout(500);
      const r = await p.evaluate(() => {
        const cards = [...document.querySelectorAll("#appContent .client-card")];
        const top0 = cards[0].getBoundingClientRect().top;
        const c0 = cards.find((c) => /Клиент 0/.test(c.textContent));
        return {
          maxH: Math.max(...cards.map((c) => Math.round(c.getBoundingClientRect().height))),
          perRow: cards.filter((c) => Math.abs(c.getBoundingClientRect().top - top0) < 3).length,
          tile: !!document.querySelector("#appContent .clients-grid .kb-new-card"),
          headBtn: [...document.querySelectorAll("#appContent .section-title .btn")].some((b) => /Новый клиент/.test(b.textContent)),
          tel: c0.querySelector('a[href^="tel:"]')?.getAttribute("href"),
          deals: c0.querySelector(".client-deals-link")?.textContent.trim(),
          debtTrack: !!c0.querySelector(".client-pay-track"),
          paused: [...document.querySelectorAll("#appContent .client-card .status-pill")].map((x) => x.textContent.trim()),
          // Значок телефона — в шапке и в одной точке у всех карточек (владелец
          // 19.09.2026: «значок телефона везде стоит по-разному»; был в конце
          // строки с суммами и переезжал при переносе).
          phoneInHead: cards.every((c) => { const a = c.querySelector('a[href^="tel:"]'); return !a || !!a.closest(".client-card-head"); }),
          phoneSpots: [...new Set(cards.map((c) => { const a = c.querySelector('a[href^="tel:"]'); if (!a) return null;
            const cr = c.getBoundingClientRect(), ar = a.getBoundingClientRect(); return Math.round(ar.top - cr.top) + "/" + Math.round(cr.right - ar.right); }).filter(Boolean))],
        };
      });
      assert(r.phoneInHead, "значок телефона не в шапке карточки");
      assertEqual(r.phoneSpots.length, 1, "значок телефона стоит в разных местах: " + JSON.stringify(r.phoneSpots));
      assert(r.maxH <= 140, "карточка клиента снова высокая: " + r.maxH + "px");
      assert(r.perRow >= 4, "в ряду меньше четырёх карточек клиентов: " + r.perRow);
      assert(!r.tile, "в плитке снова ячейка «Новый клиент»");
      assert(r.headBtn, "в шапке нет «Новый клиент»");
      assertEqual(r.tel, "tel:+79124998942", "телефон клиента не стал ссылкой для звонка");
      // С 01.10.2026 число сделок — под подписью «Сделок» (колонки у всех карточек).
      assert(/^1$/.test(r.deals || ""), "число сделок не ссылка на проекты: " + r.deals);
      assert(r.debtTrack, "у должника нет полоски оплаты");
      assert(r.paused.includes("Пауза") && !r.paused.includes("Активный"), "капсулы статусов не те: " + JSON.stringify(r.paused));

      await p.locator("#appContent .client-card", { hasText: "Клиент 0" }).locator(".client-deals-link").click();
      await p.waitForTimeout(400);
      assert(await p.evaluate(() => /Все клиенты/.test(document.querySelector("#appContent").textContent)), "«N сделок ›» не открыл проекты клиента");
    } finally {
      await ctx.close();
    }
  });

  /* Скидка клиенту — в «Итогах сметы» (владелец 19.09.2026: «сделай
     возможность делать скидку клиенту»). Поле «Скидка, %» было, но во вкладке
     «Описание». Теперь кнопка «Скидка» в строке кнопок сметы рядом с «Свернуть
     всё» (владелец: «скидку вынести ко всем кнопкам»), окошко — процент или
     рубли; переключение не меняет скидку в рублях; «Убрать скидку» убирает;
     щелчок мимо окошка сохраняет набранное. В итогах — только строка «Скидка»,
     когда она задана. Налог в той же строке — коротким «НПД 7%». Попутно: свёрнутый этап — один
     заголовок без строки-повтора и сворачивается нажатием на заголовок; у
     сделки в архиве строка этапов говорит «В архиве». */
  await test("смета: скидка в итогах — % и ₽, переключение не меняет сумму, архив и свёрнутый этап", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 950, seedDemo: true });
    const p = b.page;
    const num = (s) => Number(String(s || "").replace(/[^\d]/g, ""));
    try {
      const id = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("estimate"); }, id);
      await p.waitForTimeout(500);
      const total = async () => num(await p.evaluate(() => document.querySelector(".summary-total strong")?.textContent));
      const t0 = await total();
      assert(t0 > 0, "в демо-смете нет итога");

      assert(!(await p.$("aside.summary .summary-discount-line")), "строка скидки в итогах без скидки");
      await p.click(".estimate-discount-btn");
      await p.waitForTimeout(250);
      assert(await p.evaluate(() => document.activeElement?.classList.contains("summary-discount-input")), "поле скидки не получило фокус");
      await p.keyboard.type("10"); await p.keyboard.press("Enter");
      await p.waitForTimeout(400);
      const t1 = await total();
      assertEqual(t1, Math.round(t0 * 0.9), "скидка 10% не вычлась из итога (налог в демо не задан)");
      const off = num(await p.evaluate(() => document.querySelector(".summary-discount-sum")?.textContent));
      assertEqual(off, t0 - t1, "строка скидки показывает не ту сумму");
      assert(await p.evaluate(() => { const bt = document.querySelector(".estimate-discount-btn"); return bt.classList.contains("is-set") && /10%/.test(bt.textContent); }), "кнопка не говорит «Скидка −10%»");

      await p.click('.summary-discount-unit button:has-text("₽")');
      await p.waitForTimeout(400);
      assertEqual(await total(), t1, "переключение на ₽ изменило итог");
      assertEqual(num(await p.evaluate(() => document.querySelector(".summary-discount-input")?.value)), off, "в рублях не та же скидка");

      // Сумма в рублях: 5 000 ₽.
      await p.fill(".summary-discount-input", "5 000"); await p.press(".summary-discount-input", "Enter");
      await p.waitForTimeout(400);
      assertEqual(await total(), t0 - 5000, "скидка суммой не вычлась");
      // Итог сделки в шапке идёт за скидкой.
      const head = num(await p.evaluate(() => document.querySelector(".deal-stat-item strong")?.textContent));
      assertEqual(head, t0 - 5000, "итог в шапке сделки не учёл скидку");

      await p.click(".estimate-discount-clear");
      await p.waitForTimeout(400);
      assertEqual(await total(), t0, "«Убрать скидку» не убрало скидку");
      assert(!(await p.$(".summary-discount-line")), "после сброса в итогах осталась строка скидки");
      assert(!(await p.$(".estimate-discount-btn.is-set")), "после сброса кнопка всё ещё показывает скидку");
      assert(!(await p.$(".estimate-discount-pop")), "после сброса окошко скидки не закрылось");

      // Набрал и щёлкнул мимо — набранное сохраняется, окошко закрывается.
      // Единица после сброса запоминается: последней была «₽», значит 20 — рубли.
      await p.click(".estimate-discount-btn");
      await p.waitForTimeout(250);
      await p.keyboard.type("20");
      await p.click(".summary-total");
      await p.waitForTimeout(400);
      assert(!(await p.$(".estimate-discount-pop")), "щелчок мимо не закрыл окошко скидки");
      assertEqual(await total(), t0 - 20, "щелчок мимо потерял набранную скидку");
      await p.evaluate(() => window.app.clearProjectDiscount());
      await p.waitForTimeout(300);

      // Налог в строке кнопок — короткой подписью, полное название в списке.
      await p.evaluate(() => window.app.updateProject("taxType", "npd7"));
      await p.waitForTimeout(400);
      const tax = await p.evaluate(() => { const bt = document.querySelector(".uu-select-btn[aria-label='Налог в смете'], .uu-select-btn[title='Налог в смете']");
        return bt && { text: bt.textContent.trim(), w: Math.round(bt.getBoundingClientRect().width) }; });
      assert(tax, "у выбора налога в смете нет подписи «Налог в смете»");
      assertEqual(tax.text, "НПД 7%", "налог в строке кнопок не короткой подписью");
      assert(tax.w <= 130, "кнопка налога снова широкая: " + tax.w + "px");

      // Свёрнутый этап: без строки-повтора, сворачивается нажатием на заголовок.
      const bodies = () => p.evaluate(() => document.querySelectorAll(".estimate-stage .stage-body").length);
      const b0 = await bodies();
      await p.locator(".estimate-stage .stage-header--toggle").first().click({ position: { x: 200, y: 16 } });
      // С 30.09.2026 этап сворачивается плавно (до 0,5 с, по высоте) — ждём результат, а не 300 мс.
      await p.waitForFunction((n) => document.querySelectorAll(".estimate-stage .stage-body").length === n, b0 - 1, { timeout: 2000 }).catch(() => {});
      assertEqual(await bodies(), b0 - 1, "нажатие на заголовок этапа не свернуло его");
      assert(!(await p.$(".stage-collapsed-note")), "под свёрнутым этапом снова строка «Этап свернут…»");

      await p.evaluate(() => window.app.updateProject("crmStatus", "Архив"));
      await p.waitForTimeout(400);
      assert(await p.evaluate(() => /В архиве/.test(document.querySelector(".deal-stage-progress")?.textContent || "")), "у сделки в архиве строка этапов молчит");
    } finally {
      await b.context.close();
    }
  });

  /* Итоги сметы и этап «Подготовка» (владелец 19.09.2026): «Подготовка» должна
     быть жёлтой и в смете (была фиолетовой, а в каталоге — жёлтой). Цвет этапа
     лежит в данных — старый цвет по умолчанию перекрашивается при загрузке, свой
     цвет не трогается. Пустая смета — без столбика нулей и без скидки;
     «Очистить смету» — тихой ссылкой, а не кнопкой во всю ширину. */
  await test("итоги сметы: жёлтая «Подготовка» у старых данных, пустая смета без нулей", async () => {
    const { ctx, p } = await bootWithState(`
      st.stages = (st.stages || []).map(s => s.id === "pre" ? { ...s, color: "#8b5cf6" }
        : s.id === "post" ? { ...s, color: "#123456" } : s);
      st.savedProjects.push({ id: "emptyDeal", name: "Пустая", client: "К", total: 0, paid: 0, crmStatus: "Лид",
        createdAt: "2026-09-01", updatedAt: "2026-09-01",
        snapshot: { project: { name: "Пустая", crmStatus: "Лид" }, selected: {}, payments: [], expenses: [], tasks: [] } });
    `, { width: 1440, height: 950 });
    try {
      const first = await p.evaluate(() => JSON.parse(localStorage.getItem("adervis_pro_381_state")).savedProjects[0].id);
      await p.evaluate((i) => { window.app.selectActiveDeal(i); window.app.setDealView("estimate"); }, first);
      await p.waitForTimeout(500);
      const colors = await p.evaluate(() => {
        const bar = (id) => { const s = [...document.querySelectorAll(".estimate-stage")].find((x) => x.querySelector(`[onclick*="toggleStageCollapse('${id}')"]`));
          return s ? getComputedStyle(s.querySelector(".stage-h2-ico")).color : null; };
        return { pre: bar("pre"), post: bar("post") };
      });
      assertEqual(colors.pre, "rgb(246, 189, 58)", "этап «Подготовка» со старым фиолетовым не стал жёлтым");
      assert(colors.post === null || colors.post === "rgb(18, 52, 86)", "свой цвет этапа перекрашен: " + colors.post);
      const withLines = await p.evaluate(() => ({
        clearLink: !!document.querySelector("aside.summary .summary-clear-link"),
        clearBtnFull: !!document.querySelector("aside.summary .btn.full[onclick*='clearEstimate']"),
        discountBtn: !!document.querySelector(".estimate-discount-btn"),
      }));
      assert(withLines.clearLink && !withLines.clearBtnFull, "«Очистить смету» снова кнопкой во всю ширину");
      assert(withLines.discountBtn, "у сметы с позициями нет кнопки «Скидка»");

      await p.evaluate(() => window.app.selectActiveDeal("emptyDeal"));
      await p.waitForTimeout(500);
      const empty = await p.evaluate(() => {
        const a = document.querySelector("aside.summary");
        return { note: !!a.querySelector(".summary-empty-note"), zeros: /Прибыль|Расходы|Оплачено/.test(a.textContent), discount: !!document.querySelector(".estimate-discount-btn") };
      });
      assert(empty.note, "у пустой сметы нет подсказки вместо нулей");
      assert(!empty.zeros, "у пустой сметы снова столбик «Оплачено / Расходы / Прибыль» из нулей");
      assert(!empty.discount, "у пустой сметы предлагается скидка — ей не к чему применяться");
    } finally {
      await ctx.close();
    }
  });

  /* Пакеты по образцу каталога (15.09.2026): бейдж категории повторял заголовок
     группы на каждой из 45 карточек; «Скрыть» было перечёркнутым глазом вплотную
     к звезде — теперь в «⋮» с подписью, и меню не режется краем карточки; на
     телефоне до первого пакета было 510px из 844. */
  await test("пакеты: заголовок группы с числом, «Скрыть» в меню, короткая шапка на телефоне", async () => {
    const b = await bootLocal(browser, baseUrl, { width: 1440, height: 900, seedDemo: true });
    const p = b.page;
    try {
      await p.evaluate(() => window.app.go("packages"));
      await p.waitForTimeout(500);
      const groups = await p.evaluate(() => [...document.querySelectorAll("#appContent .pkg-group-header")].map((h) => ({
        name: h.querySelector(".pkg-group-name")?.textContent.trim(),
        n: parseInt(h.querySelector(".catalog-found-count, .catalog-block-count")?.textContent || "0", 10),   // с 12.12 в «Все» — шапка блока как в каталоге
        cards: h.nextElementSibling ? h.nextElementSibling.querySelectorAll(".package-card").length : 0,
      })));
      assert(groups.length >= 5, "групп пакетов меньше пяти: " + groups.length);
      const off = groups.filter((g) => g.n !== g.cards);
      assertEqual(off.length, 0, "число в заголовке группы не совпадает с карточками: " + JSON.stringify(off));
      const badges = await p.evaluate(() => document.querySelectorAll("#appContent .package-card .pkg-cat-badge").length);
      assertEqual(badges, 0, "на карточках снова бейдж категории, повторяющий заголовок группы");

      // «⋮» не открывает редактор, меню видно целиком и не перекрыто соседом.
      const firstId = await p.evaluate(() => document.querySelector("#appContent .package-card").dataset.pkgId);
      const menuBtn = p.locator(`#appContent .package-card[data-pkg-id="${firstId}"] .deal-card-menu-wrap > button`);
      await menuBtn.scrollIntoViewIfNeeded();
      await menuBtn.click();
      await p.waitForTimeout(250);
      const menu = await p.evaluate((id) => {
        const item = [...document.querySelectorAll(`#dcm-pkg-${CSS.escape(id)} .dcm-item`)].find((x) => /Скрыть/.test(x.textContent));
        if (!item) return { item: false };
        const r = item.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        // Редактор пакета открывается колонкой: renderPackages оборачивает ленту в .layout.
        return { item: true, onTop: !!(top && item.contains(top)), editor: !!document.querySelector("#appContent .services-page > .layout") };
      }, firstId);
      assert(menu.item, "в меню пакета нет «Скрыть из списка»");
      assert(!menu.editor, "нажатие «⋮» открыло редактор пакета");
      assert(menu.onTop, "меню пакета обрезано или перекрыто соседней карточкой");
      await p.locator(`#dcm-pkg-${firstId} .dcm-item`, { hasText: "Скрыть" }).click();
      await p.waitForTimeout(400);
      const after = await p.evaluate((id) => ({
        still: !!document.querySelector(`#appContent .package-card[data-pkg-id="${id}"]`),
        hiddenTab: [...document.querySelectorAll("#appContent .catalog-cat-item")].some((b) => /Скрытые/.test(b.textContent)),
      }), firstId);
      assert(!after.still, "пакет не скрылся из ленты");
      assert(after.hiddenTab, "после скрытия не появилась вкладка «Скрытые»");
      await p.evaluate((id) => window.app.restorePkg(id), firstId);
    } finally {
      await b.context.close();
    }

    const m = await bootLocal(browser, baseUrl, { width: 390, height: 844, seedDemo: true, touch: true });
    try {
      await m.page.evaluate(() => window.app.go("packages"));
      await m.page.waitForTimeout(500);
      const r = await m.page.evaluate(() => {
        const h1 = document.querySelector("#appContent .section-title h1").getBoundingClientRect();
        const add = document.querySelector("#appContent .section-title .pkg-from-est").getBoundingClientRect();   // с 12.12 «Сохранить смету как пакет»
        const card = document.querySelector("#appContent .package-card").getBoundingClientRect();
        return { sameRow: add.top < h1.bottom, cardTop: Math.round(card.top + window.scrollY) };
      });
      assert(r.sameRow, "на телефоне «Пакет из сметы» снова отдельной строкой под заголовком");
      assert(r.cardTop < 460, "на телефоне первый пакет начинается слишком низко: " + r.cardTop + "px");
    } finally {
      await m.context.close();
    }
  });

  await context.close();
};
