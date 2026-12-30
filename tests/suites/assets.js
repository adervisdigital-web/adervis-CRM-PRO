// Регресс инвариантов Фазы G (скорость/безопасность первого впечатления).
// Чистые статические проверки index.html/style.css — браузер не нужен.
const fs = require("fs");
const path = require("path");
const { assert, assertEqual, REPO_ROOT } = require("../harness");

// Читаем с нормализацией переводов строк. Git хранит LF, но в рабочей копии на
// Windows файл легко оказывается в CRLF (достаточно одного git stash/pop) — и тогда
// КАЖДЫЙ сторож, чей якорь содержит \n, падает на ровном месте, хотя код не менялся.
// На линуксовом раннере те же тесты при этом зелёные, то есть поломка видна только
// у одного разработчика и выглядит мистикой. Один раз потеряли на этом полчаса.
const readSrc = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split("\r\n").join("\n");

module.exports = async function ({ test }) {
  const index = readSrc("index.html");
  const css = readSrc("style.css");
  const app = readSrc("app.js");
  const head = index.slice(0, index.indexOf("</head>"));

  /* DESIGN.md — это спецификация, по которой правят код (CLAUDE.md прямо велит ей
     следовать). 19.08.2026 выяснилось, что в его таблице цветов не совпадало с
     кодом НИ ОДНО значение: документ обещал фон #070b14 и hsl(265,82%,58%), а
     приложение рисовало #0c0c12 и #6c00ff. Такой документ хуже отсутствующего —
     правки по нему приезжают «почти в цвет», и никто этого не замечает.

     Сторож сверяет каждую строку «--имя: значение;» из блоков :root и
     [data-theme="light"] в §3 DESIGN.md с тем, что реально объявлено в style.css.
     Формат сравнения нестрогий по пробелам, строгий по значению. */
  await test("палитра DESIGN.md совпадает со style.css", () => {
    const design = readSrc("DESIGN.md");
    const stripComments = (t) => t.replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, "");

    const cssBlock = (source, selector) => {
      const clean = stripComments(source);
      const at = clean.indexOf(selector);
      assert(at !== -1, "в style.css не найден блок " + selector);
      const open = clean.indexOf("{", at);
      // Закрывающую скобку ищем счётчиком, а не по отступу: в style.css блок
      // закрыт переводом строки с отступом, а в markdown — скобкой с начала строки.
      // Первая версия сторожа считала по отступу: конца блока в документе не
      // находила и сверяла тёмную тему со светлой — падала на всём подряд, хотя
      // расхождения не было.
      let depth = 0, close = -1;
      for (let i = open; i < clean.length; i++) {
        if (clean[i] === "{") depth++;
        else if (clean[i] === "}") { depth--; if (depth === 0) { close = i; break; } }
      }
      assert(close !== -1, "не найден конец блока " + selector);
      const out = {};
      for (const m of clean.slice(open, close).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
        out[m[1]] = m[2].trim().replace(/\s+/g, " ");
      }
      return out;
    };

    const cssDark = cssBlock(css, ":root {");
    const cssLight = cssBlock(css, '[data-theme="light"] {');

    // Из документа берём только блок §3 — дальше по файлу примеры компонентов,
    // где переменные упоминаются в другом смысле.
    const sec3 = design.slice(design.indexOf("## 3. Цвет"), design.indexOf("## 4."));
    const docDark = cssBlock(sec3, ":root {");
    const docLight = cssBlock(sec3, '[data-theme="light"] {');

    const mismatched = [];
    const compare = (doc, real, label) => {
      for (const name of Object.keys(doc)) {
        const expected = doc[name];
        const actual = real[name];
        if (actual === undefined) { mismatched.push(label + " " + name + ": в style.css нет вовсе"); continue; }
        if (actual !== expected) mismatched.push(label + " " + name + ": документ «" + expected + "», код «" + actual + "»");
      }
    };
    compare(docDark, cssDark, "тёмная");
    compare(docLight, cssLight, "светлая");

    assert(Object.keys(docDark).length > 15,
      "в §3 DESIGN.md почти нет токенов — сверять нечего, документ выхолостили");
    assert(mismatched.length === 0,
      "DESIGN.md разошёлся со style.css:\n  " + mismatched.join("\n  "));
  });

  /* Витрина (tests/styleguide.html) существует затем, чтобы систему было ВИДНО.
     Она обязана подключать настоящий style.css и не заводить своих цветов: витрина
     с собственной палитрой показывает не ту систему, которую документирует. */
  await test("витрина компонентов подключает настоящие стили и не красит сама", () => {
    const sg = readSrc("tests/styleguide.html");
    assert(sg.includes('href="../style.css"'),
      "витрина больше не подключает style.css — она показывает неизвестно что");
    assert(sg.includes("cssRules"),
      "витрина перестала читать токены из CSSOM: значения снова можно потерять из виду");
    const own = sg.slice(sg.indexOf("<style>"), sg.indexOf("</style>"));
    const literals = (own.match(/#[0-9a-f]{3,8}\b/gi) || []);
    assert(literals.length === 0,
      "в собственных стилях витрины появились цветовые литералы: " + literals.join(", "));
    assert(!readSrc("sw.js").includes("styleguide"),
      "витрина попала в кэш Service Worker — это инструмент разработки, его не нужно ставить пользователю");
  });

  await test("скругления: только токены шкалы, без пиксельных литералов", () => {
    // Шкала сводилась дважды и оба раза не до конца: d898f53 заявил «18 значений →
    // 5», но в файле осталось 28 штук 14px (значения в шкале нет вовсе) и легаси
    // --radius, дублирующий --r-xl. Значения расползаются молча — глазом 14px от
    // 16px не отличить, а через полгода их снова два десятка.
    // Разрешено: var(--r-*), 50% (круг) и 0. Всё остальное — обратно в DESIGN.md §5.
    const bad = [];
    css.split("\n").forEach((line, i) => {
      const m = line.match(/border-radius:\s*([^;}]+)/);
      if (!m) return;
      const value = m[1].trim();
      const ok = value.split(/\s+/).every(part => /^var\(--r-[a-z0-9]+\)$/.test(part) || part === "50%" || part === "0");
      if (!ok) bad.push(`style.css:${i + 1}: ${value}`);
    });
    assert(bad.length === 0,
      "border-radius мимо шкалы токенов (DESIGN.md §5):\n" + bad.join("\n"));
  });

  await test("нет Google Fonts (шрифты self-hosted)", () => {
    assert(!/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(index), "остался линк Google Fonts в index.html");
    assert(!/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(css), "остался @import Google Fonts в style.css");
  });

  await test("@font-face ссылается на локальные fonts/*.woff2", () => {
    assert(/@font-face/.test(css), "нет @font-face в style.css");
    assert(/url\(\s*["']?fonts\/[^)]*\.woff2/.test(css), "нет ссылки на локальный fonts/*.woff2");
  });

  await test("supabase-js self-hosted; vkid SDK — self-hosted и грузится лениво", () => {
    // Раньше оба грузились с jsdelivr (внешний CDN = точка отказа + утечка приватности).
    assert(/<script\b[^>]*\bsrc="vendor\/supabase\.min\.js"/.test(index), "supabase-js не self-hosted (vendor/supabase.min.js)");
    assert(fs.existsSync(path.join(REPO_ROOT, "vendor/supabase.min.js")), "нет файла vendor/supabase.min.js");
    // vkid SDK убран из статических <script> — грузится лениво из app.js только на экране входа.
    assert(!/<script\b[^>]*\bsrc="vendor\/vkid-sdk\.min\.js"/.test(index), "vkid SDK не должен быть статическим <script> — он ленивый");
    assert(fs.existsSync(path.join(REPO_ROOT, "vendor/vkid-sdk.min.js")), "нет файла vendor/vkid-sdk.min.js");
    assert(/_ensureVKIDSDK[\s\S]*vendor\/vkid-sdk\.min\.js/.test(app), "app.js не грузит vkid SDK лениво через _ensureVKIDSDK");
    // В <head> не должно остаться всегда-загружаемых внешних скриптов (xlsx грузится лениво).
    const externalInHead = [...head.matchAll(/<script\b[^>]*\bsrc="https?:\/\/[^"]+"[^>]*>/g)].map((m) => m[0])
      .filter((s) => !/mc\.yandex\.ru|metrika/.test(s)); // Метрика — легитимный внешний скрипт
    assert(externalInHead.length === 0, "в <head> остались внешние CDN-скрипты:\n" + externalInHead.join("\n"));
  });

  await test("xlsx: self-hosted в vendor/ и грузится лениво", () => {
    assert(!/<script[^>]*xlsx/i.test(head), "xlsx-скрипт найден в <head> — должен грузиться лениво");
    // Пока библиотека тянулась с cdn.jsdelivr.net, выгрузка в Excel отваливалась на
    // каждую икоту CDN, и это был ЕДИНСТВЕННЫЙ тест во всём наборе, ходивший в сеть
    // (05.08 он и упал на обрыве). Теперь файл свой — и прод, и тесты не зависят от CDN.
    assert(fs.existsSync(path.join(REPO_ROOT, "vendor/xlsx-js-style.min.js")), "нет файла vendor/xlsx-js-style.min.js");
    const body = app.slice(app.indexOf("function _ensureXLSX()"), app.indexOf("async function exportCatalogXlsx"));
    assert(body.length > 100, "не удалось вырезать тело _ensureXLSX");
    assert(/s\.src\s*=\s*"\.\/vendor\/xlsx-js-style\.min\.js"/.test(body), "_ensureXLSX грузит xlsx не из vendor/");
    // Ищем присваивание, а не упоминание: в комментарии рядом слово integrity стоит
    // законно — там объясняется, по какому sha384 сверен положенный в vendor/ файл.
    assert(!/s\.(integrity|crossOrigin)\s*=/.test(body), "у своего файла остался SRI/crossOrigin — они нужны только внешнему хосту");
    assert(!/cdn\.jsdelivr\.net/.test(app.replace(/\/\/[^\n]*/g, "")), "в коде снова остался вызов к cdn.jsdelivr.net");
  });

  await test("xlsx: не в прекэше Service Worker (425 КБ ради немногих)", () => {
    // Прекэш замедлил бы установку ВСЕМ ради тех, кто выгружает. SW и так кладёт в
    // кэш любой успешный свой запрос, поэтому офлайн работает после первой выгрузки.
    const sw = fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8");
    const list = (sw.match(/STATIC_ASSETS\s*=\s*\[([\s\S]*?)\]/) || [])[1] || "";
    assert(list, "не нашёлся STATIC_ASSETS в sw.js");
    assert(!/xlsx/i.test(list), "xlsx попал в прекэш SW — установка потяжелела на 425 КБ");
  });

  await test("defer на статических скриптах (app.js / supabase / metrika)", () => {
    // vkid здесь нет намеренно — он грузится лениво из app.js, а не статическим тегом.
    for (const name of ["app\\.js", "supabase", "metrika"]) {
      const m = index.match(new RegExp("<script\\b[^>]*" + name + "[^>]*>"));
      assert(m, "нет скрипта " + name);
      assert(/\bdefer\b/.test(m[0]), name + ": тег без defer → " + m[0]);
    }
  });

  await test("публичный каталог: функция не отдаёт state_json целиком", () => {
    // Утечка календарного фида выросла ровно из широкой выдачи, и случилась ДВАЖДЫ.
    // Здесь наружу смотрит анонимный посетитель, а в state_json лежат сделки,
    // клиенты, финансы и команда — цена ошибки максимальная.
    const mig = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/migrations/20260805000001_public_calc_catalog.sql"), "utf8");
    assert(/security definer/i.test(mig), "функция не SECURITY DEFINER — RLS её не пропустит");
    assert(/set search_path = public/i.test(mig), "не запинён search_path");
    // Ни одной выдачи state_json как единого значения: только точечные ключи.
    const wide = mig.split(/\r?\n/).filter(l =>
      /state_json/.test(l) && !/state_json\s*(->|->>)/.test(l) && !/^\s*--/.test(l));
    assert(wide.length === 0, "state_json отдаётся целиком:\n" + wide.join("\n"));
    // Ключи со сделками и деньгами не должны упоминаться вовсе.
    for (const k of ["savedProjects", "clients", "companyTeam", "finance", "transactions", "contracts"]) {
      assert(!new RegExp(`'${k}'`).test(mig), `публичная функция отдаёт ${k} — это данные агентства, а не прайс`);
    }
    assert(/publicCalcEnabled/.test(mig), "нет опт-ина: каталог любой студии стал бы читаем по её agency_id");
    // Нужны ОБА revoke — иначе право остаётся через роль public.
    assert(/revoke all on function public\.get_public_catalog\(text\) from public/i.test(mig), "нет revoke ... from public");
    assert(/revoke all on function public\.get_public_catalog\(text\) from anon/i.test(mig), "нет revoke ... from anon");
  });

  await test("публичный калькулятор закрыт по умолчанию и включается владельцем", () => {
    assert(/publicCalcEnabled:\s*false/.test(app), "в defaultState калькулятор не выключен");
    assert(/publicCalcEnabled:\s*old\.publicCalcEnabled === true/.test(app),
      "миграция состояния включила бы калькулятор от undefined у старых аккаунтов");
    assert(/function renderSettingsPublicCalc/.test(app), "нет панели управления калькулятором в настройках");
    assert(/togglePublicCalc/.test(app) && /copyPublicCalcLink/.test(app), "нет переключателя или копирования ссылки");
    // Ссылка обязана нести агентство — без этого калькулятор снова покажет чужие цены.
    // Срез по имени БЕЗ скобок: у функции появился параметр (publicCalcUrl(forSharing)),
    // и поиск по «publicCalcUrl()» перестал её находить — тест молча брал кусок с
    // начала файла и падал на регекспе, хотя код был исправен.
    const urlFn = app.slice(app.indexOf("function publicCalcUrl("), app.indexOf("function togglePublicCalc"));
    assert(urlFn.length > 0 && urlFn.length < 2000, "не удалось выделить publicCalcUrl — разбор сломался");
    assert(/\?calc=1&a=/.test(urlFn), "ссылка на калькулятор строится без идентификатора агентства");
    assert(/encodeURIComponent\(getAgencyId\(\)\)/.test(urlFn), "agency_id не экранируется в ссылке");
  });

  await test("калькулятор: каталог агентства грузится ДО позиций из ссылки", () => {
    // Ссылка-шеринг содержит идентификаторы позиций, часть из них — свои позиции
    // агентства. Применённая раньше каталога, она молча выбросит их через findItem.
    const boot = app.slice(app.indexOf("if (_calcMode) {\n        // Намеренно НЕ load()"));
    const block = boot.slice(0, 2000);
    const load = block.indexOf("_loadPublicCatalog");
    const apply = block.indexOf("_calcApplyShared(_calcInitialEncoded);\n              render();");
    assert(load > 0, "каталог агентства не загружается на старте калькулятора");
    assert(apply > load, "позиции из ссылки применяются раньше каталога агентства");
    // Пока каталог едет — скелет, а не встроенные цены ADERVIS.
    assert(/_calcCatalogLoading \? renderCalcCatalogSkeleton\(\)/.test(app),
      "во время загрузки каталога показываются встроенные цены — посетитель увидит чужой прайс");
  });

  await test("встроенный калькулятор сообщает высоту содержимого, а не окна", () => {
    // documentElement.scrollHeight НИКОГДА не меньше окна iframe, а размер окна
    // задаёт хост (в pro.css стартовые 1400px) — плюс body.calc-mode .app растянут
    // min-height:100vh. Высота могла только расти: замер показал, что старая
    // формула отдавала ровно 1400 при содержимом в 982, то есть на странице
    // студии под калькулятором висело 418px пустоты (на заглушке — почти экран).
    const fn = app.slice(app.indexOf("function _calcPostHeight"), app.indexOf("function _maybeImportCalcDraft"));
    assert(fn.length > 200, "не удалось вырезать тело _calcPostHeight");
    assert(/getElementById\("appContent"\)/.test(fn), "высота снова меряется не по содержимому");
    assert(/getBoundingClientRect\(\)\.bottom/.test(fn), "высота считается не от низа содержимого");
    // scrollHeight допустим только как запасной вариант, если контейнера нет.
    const primary = fn.slice(0, fn.indexOf("postMessage"));
    assert(/root\s*\n?\s*\?/.test(primary) || /root\s*$/m.test(primary) || /: document/.test(primary),
      "scrollHeight перестал быть запасным вариантом и снова считает основным");
  });

  await test("подпись калькулятора не врёт про размер каталога", () => {
    // Стояло «90+ позиций» при 105 в BASE_ITEMS: цифру вписали руками и она
    // разошлась с каталогом. Число теперь считается из самого каталога и
    // разойтись не может — сторож следит, чтобы его не вернули в текст руками.
    const foot = app.slice(app.indexOf("function _calcRenderFoot"), app.indexOf("function _calcRenderFoot") + 700);
    // catalogCountText() — то же число из каталога, только со склонением
    // («203 позиции»), с 29.09.2026.
    assert(/\$\{BASE_ITEMS\.length\} позиций|\$\{catalogCountText\(\)\}/.test(foot),
      "размер каталога в подписи снова записан числом — он разойдётся с BASE_ITEMS");
    assert(!/9[05]\+ позиций/.test(foot), "в подписи осталась захардкоженная цифра каталога");
  });

  await test("синхронизация: снимок коллеги не стирает правки молча", () => {
    // Снимок заменяет состояние целиком. На старте конфликт разбирается вопросом,
    // а realtime-путь применял облако безусловно — правки, ещё не ушедшие в
    // облако, исчезали посреди работы с тостом «Обновление от коллеги».
    const fn = app.slice(app.indexOf("async function _applyRemoteStateSync"), app.indexOf("function broadcastState") > 0
      ? app.indexOf("function broadcastState")
      : app.indexOf("function _broadcastCloudUpdated"));
    assert(fn.length > 300, "не удалось вырезать тело _applyRemoteStateSync");
    const mark = fn.indexOf("_getCloudSyncMark()");
    const apply = fn.indexOf("_applyCloudState(");
    assert(mark > 0, "realtime-путь снова не проверяет несинхронизированные правки");
    assert(apply > mark, "состояние применяется РАНЬШЕ проверки конфликта — правки уже потеряны");
    assert(/confirmDialog\(/.test(fn.slice(mark, apply)), "конфликт разрешается без вопроса пользователю");
  });

  await test("калькулятор: не отдался каталог — не показываем чужой прайс", () => {
    // Найдено пробником: на ответе `{}` (сбой сервера, обрезанный ответ, чужой
    // прокси) проверка `!data` не срабатывала, загрузка рапортовала успех — и
    // посетитель студии видел встроенный прайс ADERVIS как прайс этой студии.
    // Признак настоящего каталога — поле company: функция строит его всегда,
    // когда каталог вообще отдаётся.
    const start = app.indexOf("async function _loadPublicCatalog");
    const fn = app.slice(start, app.indexOf("function _calcEncodeLines", start));
    assert(fn.length > 200, "не удалось вырезать тело _loadPublicCatalog");
    assert(/if \(!data\.company/.test(fn), "успех загрузки снова определяется по «ответ непустой», а не по форме каталога");
    // И при неудаче должен показываться честный экран, а не встроенный калькулятор.
    assert(/function renderCalcUnavailable/.test(app), "нет экрана «калькулятор недоступен»");
    assert(/_calcCatalogFailed \? renderCalcUnavailable\(\)/.test(app),
      "при неудачной загрузке каталога снова рисуется обычный калькулятор со встроенными ценами");
  });

  await test("калькулятор: шапка называет агентство, а не сервис", () => {
    // Тот же дефект уже чинили в онлайн-брифе 03.08: у владельца всё выглядит верно —
    // он и есть ADERVIS, а чужая студия представлялась своим посетителям конкурентом.
    const hero = app.slice(app.indexOf('<div class="calc-badge">') - 600, app.indexOf('<div class="calc-badge">') + 200);
    assert(/_calcAgencyName \|\|/.test(hero), "шапка калькулятора снова жёстко подписана ADERVIS");
    assert(/escapeHtml\(brand\)/.test(hero), "имя агентства подставляется в разметку без экранирования");
  });

  await test("мобильное меню содержит ВСЕ разделы из SIDEBAR_NAV_DEFS", () => {
    /* Список разделов задан один раз в SIDEBAR_NAV_DEFS. Меню на телефоне когда-то
       было написано руками и разошлось с ним: «Все КП» и «Команда» в него не
       попали, то есть с телефона в эти разделы было не попасть вовсе. Тогда
       расхождение чинили этим сторожем — сверкой идентификаторов.

       12.08.2026 лечим причину, а не симптом: копии списка больше нет, лист на
       телефоне рисует ту же renderNavListHtml(), что и боковое меню, а она берёт
       состав из getSidebarNavConfig() поверх SIDEBAR_NAV_DEFS. Поэтому сверяем не
       разметку меню, а то, что у КАЖДОГО раздела есть отрисовщик в общей таблице:
       разойтись после этого можно только забыв отрисовщик. */
    const defsBlock = app.slice(app.indexOf("const SIDEBAR_NAV_DEFS = ["), app.indexOf("];", app.indexOf("const SIDEBAR_NAV_DEFS = [")));
    const ids = [...defsBlock.matchAll(/id:\s*"([^"]+)"/g)].map(m => m[1]);
    assert(ids.length >= 10, `в SIDEBAR_NAV_DEFS нашлось всего ${ids.length} разделов — регексп сломался`);

    const fn = app.slice(app.indexOf("function renderNavListHtml"), app.indexOf("МОБИЛЬНЫЙ ЛИСТ РАЗДЕЛОВ"));
    assert(fn.length > 500, "не удалось вырезать тело renderNavListHtml");
    const renderers = fn.slice(fn.indexOf("const navRenderers = {"));
    const missing = ids.filter(id => !new RegExp(`(^|[\\s{,])"?${id.replace(/[-]/g, "\\-")}"?\\s*:`, "m").test(renderers));
    assert(missing.length === 0,
      "разделы есть в SIDEBAR_NAV_DEFS, но их нечем нарисовать в меню: " + missing.join(", "));

    // И сам лист обязан брать список отсюда, а не собирать свой.
    const sheet = app.slice(app.indexOf("function _mobileSheetBodyHtml"), app.indexOf("function toggleSidebar"));
    assert(/renderNavListHtml\(\)/.test(sheet), "лист разделов снова рисует свой список — он разойдётся с SIDEBAR_NAV_DEFS");
  });

  await test("разделы на телефоне живут в ОДНОМ месте — в листе нижней панели", () => {
    /* Решение владельца от 12.08.2026, заменяет прежнее «логотип = разделы, кнопка
       панели = настройка». Причина замены: тех меню было ДВА, и второе (по
       логотипу) держало собственный захардкоженный список — оно не читало
       «Настроить меню», поэтому показывало скрытые разделы, не показывало свои и
       игнорировало порядок. Ровно то расхождение, от которого предостерегает
       комментарий у renderSidebarNavPopover.

       Теперь разделы одни: лист на кнопке нижней панели, разметка — общая с
       боковым меню (renderNavListHtml). Настройка осталась, но строкой в конце
       листа: сначала «куда пойти», потом «что показывать». */
    const more = index.slice(index.indexOf('id="mbnMore"'), index.indexOf("</button>", index.indexOf('id="mbnMore"')));
    assert(/toggleMobileNavSheet/.test(more), "кнопка нижней панели больше не открывает разделы");
    assert(/Разделы/.test(more), "подпись кнопки не называет то, что она открывает");

    // Второго меню разделов быть не должно ни в одном виде.
    assert(!/openMainMenu/.test(index) && !/openMainMenu/.test(app),
      "вернулось второе меню разделов (openMainMenu) — оно жило своим списком и расходилось с настройкой меню");
    assert(!/main-menu-item/.test(css), "остались стили удалённого меню разделов");

    const logo = index.slice(index.indexOf('<div class="logo"'), index.indexOf(">", index.indexOf('<div class="logo"')));
    assert(/role="button"/.test(logo) && /tabindex/.test(logo),
      "логотип кликабелен, но не объявлен кнопкой — с клавиатуры и скринридером до него не добраться");
    assert(/app\.go\('home'\)/.test(logo), "логотип перестал вести на «Проекты»");

    // Лист обязан строиться из ОБЩЕЙ разметки, иначе он повторит судьбу меню логотипа.
    const sheet = app.slice(app.indexOf("function _mobileSheetBodyHtml"), app.indexOf("function toggleSidebar"));
    assert(sheet.length > 200, "не удалось вырезать тело _mobileSheetBodyHtml");
    assert(/renderNavListHtml\(\)/.test(sheet), "лист разделов снова рисует свой список вместо общего");
  });

  await test("настройка меню строится из одной разметки на десктоп и телефон", () => {
    // На десктопе якорь — кнопка в сайдбаре, на телефоне сайдбара нет и якорем
    // служит кнопка нижней панели. Разметка списка при этом ОДНА: вторая копия
    // неизбежно разъедется, как уже разъехалось мобильное меню с SIDEBAR_NAV_DEFS.
    const fn = app.slice(app.indexOf("function renderSidebarNavPopover"), app.indexOf("// Свой раздел = ссылка"));
    assert(fn.length > 300, "не удалось вырезать тело renderSidebarNavPopover");
    assert(/getElementById\("sidebarNavEditBtn"\)/.test(fn) && /getElementById\("mbnMore"\)/.test(fn),
      "поповер настройки знает только про один якорь — на втором экране он не откроется");
    // Выбор ИМЕННО по видимости. Через `||` (по наличию) панель ломалась в проде:
    // при живой сессии сайдбар отрисован и лишь скрыт CSS, поэтому кнопка
    // находилась, а её getBoundingClientRect() давал нули.
    assert(/getBoundingClientRect/.test(fn) && /width > 0/.test(fn),
      "якорь снова выбирается по наличию элемента, а не по его видимости");
    assert(!/getElementById\("sidebarNavEditBtn"\)\s*\|\|/.test(fn),
      "вернулся выбор якоря через ||: скрытый сайдбар снова победит кнопку панели");
  });

  await test("нижняя панель: активный пункт без точки-индикатора", () => {
    // Цвета подписи и подсветки иконки достаточно; точка была третьим сигналом об
    // одном и том же и читалась как мусор под подписью.
    assert(!/\.mbn-item\.active::after/.test(css), "точка-индикатор под активным пунктом вернулась");
  });

  await test("меню разделов не дублирует меню профиля", () => {
    // По аватару в шапке уже лежат Профиль, Настройки, Поддержка, Тарифный план и
    // Выйти. Второй вход в те же вещи из списка РАЗДЕЛОВ — то самое дублирование,
    // из-за которого пришлось разводить логотип с кнопкой «Ещё». Выход вдобавок
    // опасно держать среди разделов: лишний способ случайно закрыть себе сессию.
    // «Настройки» — исключение: это полноценный раздел приложения, а не действие
    // над аккаунтом, и он остаётся в обоих местах намеренно.
    assert(!/app\.closeMainMenu\(\);app\.adminLogout\(\)/.test(app),
      "«Выйти» снова в мобильном меню разделов");
    for (const [view, name] of [["profile", "Профиль"], ["support", "Поддержка"], ["plans", "Тарифы"]]) {
      assert(!new RegExp(`app\\.closeMainMenu\\(\\);app\\.go\\('${view}'\\)`).test(app),
        `«${name}» снова в мобильном меню разделов — он уже есть по аватару в шапке`);
    }
    // Но убранное обязано остаться достижимым — проверяем, что выпадашка профиля
    // по-прежнему их содержит, иначе мы просто потеряли функции.
    for (const [view, name] of [["profile", "Профиль"], ["support", "Поддержка"]]) {
      assert(new RegExp(`app\\.go\\('${view}'\\);app\\.toggleProfileDd\\(false\\)`).test(app),
        `«${name}» пропал и из меню профиля — раздел стал недостижим`);
    }
    assert(/app\.adminLogout\(\);app\.toggleProfileDd\(false\)/.test(app),
      "выход пропал из меню профиля — выйти стало нечем");
  });

  await test("QR брифа строится своей библиотекой, а не чужим сервисом", () => {
    // Картинка запрашивалась у api.qrserver.com — ссылка на бриф вместе с agency_id
    // уходила третьей стороне при каждом показе. Для сервиса, собирающего ПД клиентов
    // агентства, это лишний получатель в цепочке.
    assert(fs.existsSync(path.join(REPO_ROOT, "vendor/qrcode.min.js")), "нет файла vendor/qrcode.min.js");
    // Без строк-комментариев: рядом с кодом объяснено, ПОЧЕМУ ушли от qrserver, и
    // упоминание там законно — ловим обращение, а не слово.
    const appCode = app.replace(/^\s*\/\/[^\n]*$/gm, "");
    assert(!/api\.qrserver\.com/.test(appCode), "QR снова строится через api.qrserver.com");
    assert(!/api\.qrserver\.com/.test(index), "api.qrserver.com остался в CSP");
    const body = app.slice(app.indexOf("async function showBriefQR"), app.indexOf("function copyBriefLink"));
    assert(body.length > 100, "не удалось вырезать тело showBriefQR");
    assert(/createSvgTag/.test(body), "QR рисуется не в SVG — картинка мылится и не берёт цвета темы");
    // Библиотека рисует только чёрные модули без фона: на тёмной теме без явной
    // белой подложки код не читается сканером вовсе.
    assert(/background:#fff/.test(body), "у QR нет явной белой подложки — в тёмной теме он не сканируется");
  });

  await test("CSP: убраны разрешения, которыми никто не пользуется", () => {
    const csp = (index.match(/Content-Security-Policy"\s+content="([^"]+)"/) || [])[1] || "";
    const connect = (csp.match(/connect-src([^;]*)/) || [])[1] || "";
    // Gemini зовётся из Edge Functions (сервер, Deno) — браузер туда не ходит вовсе;
    // Telegram — тоже, через свою функцию telegram-notify.
    assert(!/generativelanguage/.test(connect), "generativelanguage вернулся в connect-src, хотя браузер туда не ходит");
    assert(!/api\.telegram\.org/.test(connect), "api.telegram.org вернулся в connect-src — браузер зовёт telegram-notify, а не Telegram напрямую");
    // А вот api.vk.com убирать НЕЛЬЗЯ: SDK ВКонтакте собирает хосты динамически
    // (в минифицированном файле лежит кусок "api."), поэтому статикой это не доказать.
    assert(/api\.vk\.com/.test(connect), "из connect-src убран api.vk.com — SDK строит хост динамически, вход сломается");
  });

  await test("истёкшая подписка не стирает несохранённую работу", () => {
    const body = app.slice(app.indexOf("function save()"), app.indexOf("function setTheme("));
    assert(body.length > 200, "не удалось вырезать тело save()");
    const gate = body.indexOf("if (!isSubscriptionActive())");
    assert(gate > 0, "не нашлась проверка подписки в save()");
    // Ровно тело ветки: дальше начинается обычный путь сохранения, и он, конечно,
    // пишет в облако — окно «на глазок» захватывало его и роняло проверку.
    const normalPath = body.indexOf("_needsNormalize = true", gate);
    assert(normalPath > gate, "не нашлось начало обычного пути сохранения");
    // Комментарии вырезаем: внутри ветки объяснено, что saveToCloud() тут НЕ зовётся,
    // и это упоминание само роняло проверку.
    const branch = body.slice(gate, normalPath).replace(/^\s*\/\/[^\n]*$/gm, "");
    assert(/lsSet\(STORAGE_KEY/.test(branch), "при истёкшей подписке снова не пишется даже локальная копия — работа умрёт при перезагрузке");
    assert(!/saveToCloud\(\)/.test(branch), "при истёкшей подписке пошла запись в облако — это платный ресурс");
    assert(/return;/.test(branch), "ветка не завершается return — выполнение уйдёт в обычный путь");
  });

  await test("CSP: шрифты и скрипты только свои, без внешних CDN", () => {
    const csp = (index.match(/Content-Security-Policy"\s+content="([^"]+)"/) || [])[1] || "";
    assert(csp, "нет CSP meta");
    assert(!/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(csp), "Google Fonts остался в CSP");
    const fontSrc = (csp.match(/font-src([^;]*)/) || [])[1] || "";
    assert(/'self'/.test(fontSrc) && !/https?:/.test(fontSrc), "font-src не ограничен 'self': " + fontSrc);
    // Все три библиотеки (supabase, vkid, xlsx) лежат в vendor/, поэтому чужим хостам
    // в script-src делать нечего. Метрика — единственное исключение, она внешняя по сути.
    const scriptSrc = (csp.match(/script-src([^;]*)/) || [])[1] || "";
    const foreign = scriptSrc.split(/\s+/).filter(t => t && !/^'/.test(t) && !/mc\.yandex\.(ru|com)/.test(t));
    assert(foreign.length === 0, "в script-src появились чужие хосты: " + foreign.join(", "));
  });

  // Метрика выбирает домен по гео посетителя: из России — mc.yandex.ru, из-за рубежа —
  // mc.yandex.com. Разрешён был только .ru, поэтому у зарубежных посетителей счётчик
  // молча блокировался CSP (нашлось прогоном в CI на американском раннере). Пара
  // домен-к-домену должна оставаться полной, иначе аналитика опять частично ослепнет.
  await test("CSP: Метрика разрешена на обоих своих доменах (.ru и .com)", () => {
    const csp = (index.match(/Content-Security-Policy"\s+content="([^"]+)"/) || [])[1] || "";
    for (const dir of ["script-src", "connect-src"]) {
      const val = (csp.match(new RegExp(dir + "([^;]*)")) || [])[1] || "";
      if (!/mc\.yandex\.ru/.test(val)) continue; // Метрика в этой директиве не используется
      assert(/mc\.yandex\.com/.test(val), `${dir} разрешает mc.yandex.ru, но не mc.yandex.com`);
    }
  });

  // ── iCal-фид: agency_id не должен снова стать токеном ──────────────────────
  //
  // Эта утечка возвращалась дважды. 26.07 закрыли режим ?portal= (клиент видел
  // дедлайны всех сделок агентства), но ?token=<agency_id> остался. К 30.07
  // agency_id стал публичным — get_client_portal отдаёт его анониму, а страница
  // КП печатает его в ссылку ?ref=<agency_id>. Итог: любой заказчик со ссылкой
  // на своё КП читал задачи, ответственных и внутренние заметки по ВСЕМ сделкам.
  //
  // Инвариант простой и его легко нарушить обратно одной строкой: то, что уходит
  // в ?token=, обязано быть отдельным отзываемым секретом, а не идентификатором
  // агентства.
  const feed = fs.readFileSync(path.join(REPO_ROOT, "supabase/functions/calendar-feed/index.ts"), "utf8");

  await test("iCal-фид: ссылка строится из calendar_token, а не из agency_id", () => {
    const m = app.match(/calendar-feed\?token=\$\{([^}]+)\}/);
    assert(m, "в app.js не нашлась ссылка на calendar-feed?token=");
    assert(
      !/agencyId|agency_id|getAgencyId/.test(m[1]),
      "ссылка на фид снова строится из agency_id — он публичен (реф-код в КП): " + m[1]
    );
    assert(/calToken|calendar_token/.test(m[1]), "ссылка на фид не использует calendar_token: " + m[1]);
  });

  /* Календарь, на который подписывается ЗАКАЗЧИК студии из своего КП, называется
     тем именем, что видно у него в телефоне навсегда. До 19.08.2026 там стояло
     «ADERVIS CRM — <сделка>»: имя чужой компании и прямого конкурента в календаре
     клиента. Пятый артефакт того же разбора — после портала, печатного КП,
     калькулятора и письма. */
  await test("calendar-feed: календарь клиента назван студией, а не сервисом", () => {
    assert(!feed.includes("ADERVIS CRM — " + String.fromCharCode(36) + "{"),
      "имя календаря снова собирается из имени сервиса");
    assert(feed.includes("agencyName"),
      "calendar-feed не читает имя студии — календарю у клиента взяться неоткуда");
    assert(feed.includes("dealNameForCal"),
      "название сделки больше не попадает в имя календаря: у клиента будет безымянная подписка");
  });

  await test("calendar-feed: token резолвится через profiles, а не берётся как agency_id", () => {
    assert(
      !/agencyId\s*=\s*token\s*;/.test(feed),
      "calendar-feed снова присваивает agencyId = token напрямую"
    );
    assert(
      /from\("profiles"\)[\s\S]{0,200}eq\("calendar_token"/.test(feed),
      "calendar-feed не ищет агентство по profiles.calendar_token"
    );
  });

  await test("calendar_token нельзя переписать клиентским UPDATE профиля", () => {
    // profiles_update_own разрешает менять любые колонки своего профиля. Без пина
    // в триггере пользователь выставил бы себе токен чужого агентства — та же
    // утечка, только уже с авторизацией.
    const mig = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/migrations/20260730000001_calendar_feed_token.sql"),
      "utf8"
    );
    assert(
      /new\.calendar_token\s*:=\s*old\.calendar_token/i.test(mig),
      "триггер protect_subscription_fields не пинит calendar_token"
    );
    assert(
      /create or replace function rotate_calendar_token[\s\S]*security definer/i.test(mig),
      "нет SECURITY DEFINER функции ротации rotate_calendar_token"
    );
  });

  // Колонка client_portals.project_id была заведена как UUID, а идентификатор
  // проекта UUID никогда не был: uid("project") даёт «project_<32 hex>», импорт из
  // O!task — «proj_otask_18924». Postgres отвечал «invalid input syntax for type
  // uuid», INSERT падал целиком, и КП не создавалось НИ ДЛЯ ОДНОЙ сделки — то есть
  // главная функция продукта была сломана с 04.07 по 03.08.2026.
  //
  // Прогоны в браузере этого не видят: тесты идут в local mode, где _supabase нет и
  // до записи в базу дело не доходит. Поэтому сторож статический — он сверяет ровно
  // те два факта, чьё расхождение и было багом, и поймал бы его в день заведения
  // колонки.
  await test("client_portals.project_id хранит id проекта, а не uuid", () => {
    assert(
      /function uid\(prefix[\s\S]{0,160}\$\{prefix\}_\$\{crypto\.randomUUID\(\)/.test(app),
      "uid() перестал добавлять префикс — проверку формата id нужно пересмотреть"
    );

    const migDir = path.join(REPO_ROOT, "supabase/migrations");
    const sql = fs.readdirSync(migDir)
      .filter(f => f.endsWith(".sql"))
      .sort()
      .map(f => fs.readFileSync(path.join(migDir, f), "utf8"))
      .join("\n");

    // Последнее слово о типе должно быть за text: колонку заводили как uuid, потом
    // чинили ALTER-ом, и порядок файлов здесь важен.
    const decls = [...sql.matchAll(/client_portals[\s\S]{0,200}?project_id\s+(uuid|text)/gi)]
      .map(m => m[1].toLowerCase());
    const alters = [...sql.matchAll(/alter column project_id type\s+(uuid|text)/gi)]
      .map(m => m[1].toLowerCase());
    const finalType = alters.length ? alters[alters.length - 1] : (decls.length ? decls[decls.length - 1] : null);

    assert(finalType, "в миграциях не найдено объявление client_portals.project_id");
    assert(
      finalType === "text",
      "client_portals.project_id остаётся " + finalType + ", а id проекта — строка с префиксом: INSERT будет падать"
    );
  });

  // ── Иконки вместо эмодзи ────────────────────────────────────────────────────
  // Эмодзи рисуются шрифтом ОС: у каждого пользователя свой набор, они не
  // наследуют цвет текста и в тёмной теме выглядят разнокалиберными наклейками.
  // Единственный источник пиктограмм — ICON_PATHS. Сторож нужен потому, что
  // эмодзи возвращаются незаметно: одна строка `toast("✅ Готово")` — и снова.
  await test("иконки: в интерфейсе нет эмодзи (кроме разметки печатных бланков)", () => {
    const lines = app.split(/\r?\n/);
    // Шаблоны договоров пропускаем: там ☐ — это чекбокс печатного бланка,
    // а ─ — линейка раздела. Убрать их значило бы испортить сам документ.
    const t0 = lines.findIndex((l) => l.includes("const CONTRACT_TEMPLATES"));
    let t1 = lines.length;
    for (let i = t0; i < lines.length; i++) {
      if (/^\s{6}\];\s*$/.test(lines[i])) { t1 = i; break; }
    }
    // Граница проходит не по «символ не из латиницы», а по способу отрисовки.
    // Запрещены ЦВЕТНЫЕ эмодзи: их рисует шрифт ОС, они игнорируют color и
    // выглядят наклейками. Разрешены монохромные типографские знаки — ✓ (U+2713)
    // и ✔ (U+2714): это глифы текстового шрифта, они наследуют цвет и кегль,
    // и «✓ сохранено» в индикаторе не заменить на <svg> (там textContent).
    const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2701}-\u{2712}\u{2715}-\u{27BF}\u{2B00}-\u{2BFF}]/u;
    const bad = [];
    lines.forEach((l, i) => {
      if (i >= t0 && i <= t1) return;
      if (EMOJI.test(l)) bad.push(`app.js:${i + 1} ${l.trim().slice(0, 80)}`);
    });
    assert(bad.length === 0, "эмодзи вернулись в интерфейс — добавьте иконку в ICON_PATHS:\n" + bad.slice(0, 12).join("\n"));
  });

  /* «Подготовка» в каталоге была жёлтой, а этап «Подготовка» в смете —
     фиолетовым, при одном значке (скриншот владельца 19.09.2026). Раздел
     каталога и этап сметы одного смысла обязаны совпадать значком и цветом;
     разделы каталога не повторяют цвет друг друга. Цвет этапа — hex в
     DEFAULT_STAGES, цвет раздела — токен; сверяем через значения токенов. */
  await test("разделы каталога и этапы сметы: один смысл — один значок и цвет", () => {
    const token = {};
    const root = css.slice(0, css.indexOf("}", css.indexOf(":root")));
    for (const m of root.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)) token[m[1]] = m[2].toLowerCase();
    const groups = {};
    const gBlock = app.slice(app.indexOf("const CATALOG_GROUPS = ["), app.indexOf("];", app.indexOf("const CATALOG_GROUPS = [")));
    for (const m of gBlock.matchAll(/\{ id: "(\w+)",\s*label: "[^"]+",\s*ic: "(\w+)",\s*color: "var\(--([\w-]+)\)"/g)) {
      groups[m[1]] = { ic: m[2], color: token[m[3]] || m[3] };
    }
    const stages = {};
    const sBlock = app.slice(app.indexOf("const DEFAULT_STAGES = ["), app.indexOf("];", app.indexOf("const DEFAULT_STAGES = [")));
    for (const m of sBlock.matchAll(/\{ id: "(\w+)",\s*name: "[^"]+",\s*color: "(#[0-9a-fA-F]{6})"/g)) stages[m[1]] = m[2].toLowerCase();
    const icons = {};
    const iBlock = app.slice(app.indexOf("const STAGE_ICONS = {"), app.indexOf("};", app.indexOf("const STAGE_ICONS = {")));
    for (const m of iBlock.matchAll(/(\w+):\s*"(\w+)"/g)) icons[m[1]] = m[2];
    assert(Object.keys(groups).length >= 8, "не разобрал CATALOG_GROUPS: " + JSON.stringify(groups));
    // раздел каталога → этап сметы того же смысла
    const pairs = { prep: "pre", shoot: "shoot", post: "post", dist: "marketing" };
    const bad = [];
    for (const [g, s] of Object.entries(pairs)) {
      if (!groups[g] || !stages[s]) { bad.push(`${g}/${s}: не найден`); continue; }
      if (groups[g].color !== stages[s]) bad.push(`${g} ${groups[g].color} ≠ этап ${s} ${stages[s]}`);
      if (groups[g].ic !== icons[s]) bad.push(`${g} значок ${groups[g].ic} ≠ этап ${s} ${icons[s]}`);
    }
    assertEqual(bad.length, 0, "раздел каталога и этап сметы разошлись: " + bad.join("; "));
    const colors = Object.values(groups).map((x) => x.color);
    const dup = colors.filter((c, i) => colors.indexOf(c) !== i);
    assertEqual(dup.length, 0, "у разделов каталога повторяются цвета: " + JSON.stringify(groups));
    const ics = Object.values(groups).map((x) => x.ic);
    assertEqual(ics.filter((c, i) => ics.indexOf(c) !== i).length, 0, "у разделов каталога повторяются значки: " + JSON.stringify(groups));
  });

  await test("иконки: база ICON_PATHS не пустеет и icon() ей пользуется", () => {
    const m = app.match(/const ICON_PATHS\s*=\s*\{([\s\S]*?)\n      \};/);
    assert(m, "не найден ICON_PATHS — база иконок пропала");
    const names = [...m[1].matchAll(/^\s{8}([a-zA-Z0-9_]+)\s*:/gm)].map((x) => x[1]);
    assert(names.length >= 50, "иконок в базе стало меньше пятидесяти: " + names.length);
    for (const need of ["film", "camera", "palette", "robot", "clipboard", "plus", "trash", "link", "eye", "pencil"]) {
      assert(names.includes(need), "в базе нет иконки " + need);
    }
    assert(/function icon\(name, size\)[\s\S]{0,200}ICON_PATHS\[name\]/.test(app), "icon() больше не читает ICON_PATHS");
    // Несуществующее имя icon() рисует пустым местом и молчит: «N полей не
    // заполнено» в договоре так и жила без значка до сборки 513.
    const есть = new Set([...m[1].matchAll(/^\s+"?([A-Za-z][\w-]*)"?:/gm)].map((x) => x[1]));
    const нет = [...new Set([...app.matchAll(/\bicon\("([\w-]+)"/g)].map((x) => x[1]))].filter((n) => !есть.has(n));
    assertEqual(нет.length, 0, "в ICON_PATHS нет значков: " + нет.join(", "));
  });

  /* Название и обещание витрины. 02.08.2026 владелец убрал «CRM» с витрины
     (на этом слове сравнивают с Bitrix24/amoCRM), 01.10.2026 — вернул: «ADERVIS
     CRM везде». Сторож держит ОДНО имя на всех внешних поверхностях (вкладка,
     OG/Twitter, JSON-LD, PWA, подпись на КП и брифе) — и то, что продаём мы
     по-прежнему смету и КП: это обещание в заголовке вкладки и на лендинге. */
  await test("витрина: имя «ADERVIS CRM» везде, обещание — смета и КП", () => {
    assert(/<title>ADERVIS CRM: сметы и КП/.test(head), "заголовок вкладки: ожидается «ADERVIS CRM: сметы и КП…»");
    for (const re of [/og:title" content="ADERVIS CRM/, /twitter:title" content="ADERVIS CRM/, /"name": "ADERVIS CRM"/, /apple-mobile-web-app-title" content="ADERVIS CRM"/]) {
      assert(re.test(head), "в <head> имя продукта не «ADERVIS CRM»: " + re);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
    assert(/^ADERVIS CRM/.test(manifest.name) && manifest.short_name === "ADERVIS CRM", "имя PWA не «ADERVIS CRM»: " + manifest.name + " / " + manifest.short_name);
    assert(/Сделано в <strong[^>]*>ADERVIS CRM<\/strong>/.test(app), "подпись на клиентском КП не «ADERVIS CRM»");
    assert(!/Сделано в <strong[^>]*>ADERVIS<\/strong>/.test(app), "где-то осталась подпись «Сделано в ADERVIS» без CRM");
    assert(/Смета и КП<br>/.test(app) && /CRM для видеопродакшна/.test(app), "лендинг входа перестал говорить, что это и для кого");
  });

  /* Письма — та же витрина, но проверка её не видела: сторож выше читает только
     index.html, manifest и app.js. Замер 23.08.2026: «ADERVIS CRM» стояло в
     теме приветственного письма, в трёх телах и — главное — в ИМЕНИ
     ОТПРАВИТЕЛЯ, то есть в единственном, что человек видит в списке входящих
     раньше самого письма.

     Отдельно проверяем text/plain: письмо только с html — заметный сигнал для
     спам-фильтров, а письма и так единственный наш канал наружу с домена. */
  await test("письма: имя продукта и текстовая версия", () => {
    /* Список — не только почта: имя продукта человек видит и в боте, и в
       push-уведомлении. Замер 23.08.2026 нашёл «Adervis CRM» в приветствии
       бота, в его справке, в ежедневной сводке и в заголовке пуша по
       умолчанию — четыре текста мимо сторожа витрины, который читает лишь
       index.html, manifest и app.js.

       Не в списке СПЕЦИАЛЬНО: create-payment (label уходит в фискальный чек
       ЮKassa — это наименование услуги, а не витрина) и calendar-feed
       (PRODID — технический идентификатор формата iCalendar). */
    const MAILERS = [
      "send-portal-email", "welcome-email", "welcome-sequence", "subscription-reminder",
      "telegram-webhook", "deadline-push-notify", "web-push-send", "agency-notify",
    ];
    const named = [];
    const noText = [];
    for (const fn of MAILERS) {
      const file = path.join(REPO_ROOT, "supabase/functions", fn, "index.ts");
      const src = fs.readFileSync(file, "utf8");
      /* Комментарии вырезаем ЦЕЛИКОМ, а не по началу строки: в них описано, что
         именно чинили, и слово «ADERVIS CRM» там законно — а продолжение
         многострочного /* … *\/ не начинается ни с «//», ни с «*», и построчный
         фильтр его пропускал (первая версия этой проверки на том и упала). */
      const code = src.replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      code.split(/\r?\n/).forEach((line) => {
        // 01.10.2026 имя продукта — «ADERVIS CRM» везде: голое «ADERVIS» в тексте
        // письма или бота — это старое имя, проскочившее мимо переименования.
        if (/ADERVIS(?! CRM)/.test(line)) named.push(`${fn}: ${line.trim().slice(0, 70)}`);
      });
      // Каждая отправка через Resend обязана нести текстовую часть.
      const sends = (src.match(/api\.resend\.com\/emails/g) || []).length;
      const texts = (src.match(/\btext:|\btext,/g) || []).length;
      if (sends > 0 && texts === 0) noText.push(fn);
    }
    assert(named.length === 0, "в письмах и боте осталось «ADERVIS» без «CRM»:\n" + named.join("\n"));
    for (const fn of ["welcome-email", "welcome-sequence", "subscription-reminder"]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, "supabase/functions", fn, "index.ts"), "utf8");
      assert(/RESEND_FROM = "ADERVIS CRM </.test(src), fn + ": отправитель письма не «ADERVIS CRM»");
    }
    assertEqual(noText.length, 0, "письма уходят без текстовой версии: " + noText.join(", "));
  });

  /* Метка аккаунта в админке (просьба владельца 29.08.2026): по ней видно, кто
     это — амбассадор с подаренным годом, партнёр, свой тестовый аккаунт. Раньше
     это знание жило в голове и в чатах, а решения принимаются именно по нему.

     Админка не покрывается прогоном в принципе: нужен супер-админ и живой
     Supabase. Поэтому статически проверяем то, где цена ошибки максимальна —
     права. Метку читает и пишет ТОЛЬКО супер-админ; открой мы её обычному
     `update` из браузера, любой пользователь смог бы писать себе в profiles. */
  await test("метки аккаунтов: пишет и читает только супер-админ", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "app.js"), "utf8");
    const mig = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/migrations/20260829000001_admin_user_tag.sql"), "utf8");

    // Обе функции начинаются с проверки прав.
    const setFn = mig.slice(mig.indexOf("FUNCTION public.admin_set_user_tag"));
    assert(/_is_super_admin\(\)/.test(setFn), "запись метки не проверяет права супер-админа");
    const getFn = mig.slice(mig.indexOf("FUNCTION public.admin_get_all_users"), mig.indexOf("FUNCTION public.admin_set_user_tag"));
    assert(/_is_super_admin\(\)/.test(getFn), "чтение списка пользователей потеряло проверку прав");

    // Нужны ОБА revoke: public даёт право всем ролям скопом, anon — отдельно.
    assert(/REVOKE ALL ON FUNCTION public\.admin_set_user_tag\(uuid, text\) FROM public/.test(mig), "нет revoke от public");
    assert(/REVOKE ALL ON FUNCTION public\.admin_set_user_tag\(uuid, text\) FROM anon/.test(mig), "нет revoke от anon");

    // Клиент ходит через RPC, а не пишет в profiles напрямую.
    assert(/rpc\("admin_set_user_tag"/.test(app), "клиент не зовёт admin_set_user_tag");
    assert(
      !/from\("profiles"\)[\s\S]{0,120}\.update\([\s\S]{0,80}admin_tag/.test(app),
      "метка пишется прямым update в profiles мимо проверки прав"
    );
    // И метка видна в списке — иначе смысл теряется.
    assert(/a\.admin_tag/.test(app), "метка не выводится в списке пользователей");
  });

  /* Клиент оплатил аванс по ссылке КП — деньги пришли на счёт студии, но в
     финансах сделки их не было: вебхук ЮKassa ставит advance_paid_at и шлёт
     уведомление, а поступление не создаёт никто. «Оплачено» по сделке
     оставалось нулём, долг — полной суммой, выручка месяца не росла,
     собираемость занижалась. Касса и учёт расходились ровно на аванс.

     Проверяем три вещи, каждая со своей ценой ошибки: идемпотентность (иначе
     задвоим деньги — сегодня же на этом обожглись со сметой), сумму из БД (а
     не из нарисованного на экране) и правило этапа (только вперёд). */
  await test("оплаченный аванс вносится в финансы: один раз, суммой из базы", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "app.js"), "utf8");
    const from = app.indexOf("async function addAdvancePaymentFromPortal");
    assert(from > 0, "оплаченный клиентом аванс никак не попадает в финансы сделки");
    const fn = app.slice(from, from + 2200);

    assert(
      /portalAdvanceId === portalId/.test(fn),
      "нет защиты от повторного внесения: второй заход на вкладку задвоит деньги"
    );
    assert(
      /portalAdvanceId: portalId/.test(fn),
      "платёж не помечается id КП — значит защита выше не сработает никогда"
    );
    assert(
      /\.from\('client_portals'\)[\s\S]{0,200}advance_amount/.test(fn),
      "сумма аванса берётся не из базы"
    );
    assert(
      /if \(error \|\| !data \|\| !data\.advance_paid_at/.test(fn),
      "платёж создаётся даже при неудачном чтении или неоплаченном авансе"
    );
    assert(
      /CRM_STATUSES\.indexOf\("Предоплата"\)/.test(fn) && /now < target/.test(fn),
      "этап двигается не «только вперёд» — сделку, ушедшую дальше, откатит назад"
    );
    // Поле обязано пережить нормализацию, иначе защита исчезнет при перезагрузке.
    const norm = app.slice(app.indexOf("function normalizePayment"), app.indexOf("function normalizePayment") + 900);
    assert(
      /portalAdvanceId/.test(norm),
      "normalizePayment теряет portalAdvanceId — после перезагрузки аванс внесётся второй раз"
    );

    /* Обратный ход. Снятие отметки об оплате обязано знать про внесённый
       платёж: иначе в КП аванс не оплачен, а в деньгах сделки он есть — те же
       касса и учёт врозь, только в другую сторону. Спрашиваем, а не удаляем
       молча: отметку снимают и по ошибке, и при возврате. */
    const un = app.slice(app.indexOf("async function unmarkAdvancePaid"), app.indexOf("async function unmarkAdvancePaid") + 1800);
    assert(
      /portalAdvanceId === portalId/.test(un),
      "снятие отметки об оплате не видит внесённое поступление — оно останется висеть"
    );
    assert(
      /confirmDialog\(/.test(un),
      "поступление удаляется молча: у снятия отметки два разных смысла — ошибка и возврат"
    );
  });

  /* Клиент согласовал КП — сделка обязана уйти вперёд по воронке. До 23.08.2026
     подпись жила в client_portals, а сама сделка оставалась на «КП отправлено»:
     на главной висела не в той колонке, а прогноз считал её с весом 0,30 вместо
     0,50 — сделка, по которой клиент уже сказал «да», недооценивалась в деньгах.

     Три условия проверяем именно здесь, потому что цена ошибки в каждом разная:
     движение ТОЛЬКО ВПЕРЁД (иначе откатим сделку, ушедшую дальше), ОДИН РАЗ
     (иначе не дадим студии сознательно вернуть этап) и через _applyCrmStatus
     (присваивание crmStatus напрямую переживёт лишь до следующего
     flushActiveProjectToSaved — статус живёт ещё в snapshot и state.project). */
  await test("согласованное КП двигает сделку на «Согласование» — вперёд и один раз", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "app.js"), "utf8");
    const from = app.indexOf("function _syncStagesFromApprovedPortals");
    assert(from > 0, "нет переноса сделки на «Согласование» по подписи клиента");
    const fn = app.slice(from, from + 1800);

    assert(
      /CRM_STATUSES\.indexOf\("Согласование"\)/.test(fn) && /now < target/.test(fn),
      "этап двигается не «только вперёд» — сделку, ушедшую дальше, откатит назад"
    );
    assert(
      /portalApprovedApplied/.test(fn),
      "нет отметки об однократности: студия не сможет вернуть этап — его вернёт обратно следующий заход"
    );
    assert(
      /_applyCrmStatus\(deal, "Согласование"\)/.test(fn),
      "статус присваивается напрямую вместо _applyCrmStatus — его перезапишет snapshot"
    );
    assert(
      /_syncStagesFromApprovedPortals\(\)/.test(app.slice(app.indexOf("async function _loadAllPortals"), app.indexOf("async function _loadAllPortals") + 1500)),
      "перенос не вызывается при загрузке списка КП — значит не сработает никогда"
    );

    /* Обратный ход: снятие согласования обязано сбросить отметку однократности.
       Диалог там прямо обещает «клиент сможет согласовать заново по той же
       ссылке» — без сброса второе согласование сделку бы уже не двинуло, и
       обещание оказалось бы наполовину ложным. */
    const unapprove = app.slice(app.indexOf('title: "Снять согласование?"'), app.indexOf('title: "Снять согласование?"') + 2600);
    assert(
      /portalApprovedApplied = false/.test(unapprove),
      "снятие согласования не сбрасывает отметку однократности — повторная подпись клиента сделку не двинет"
    );

    /* Второй путь к тому же тупику: КП удалили целиком. Ссылку в сделке чистят
       давно, а память о согласовании оставалась — студия отправляла новое КП,
       клиент подписывал, и сделка снова стояла на месте. */
    const del = app.slice(app.indexOf("async function deleteProposal"), app.indexOf("async function deleteProposal") + 2000);
    assert(
      /portalApprovedApplied = false/.test(del),
      "удаление КП не сбрасывает отметку однократности — согласование НОВОГО КП сделку не двинет"
    );
  });

  /* Согласование КП — главное событие воронки, и до 23.08.2026 оно проходило
     МОЛЧА: продукт сигналил студии, что клиент открыл КП, и что он оплатил
     аванс (вебхук ЮKassa), а про «клиент подписал» не сообщал никак. Между
     открытием и оплатой может пройти неделя.

     Путь запись→Supabase тестами не покрыт в принципе (прогон в local mode),
     поэтому сторож статический — как и остальные в этом блоке. */
  await test("согласование КП: студия получает сигнал, и подделать его нельзя", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "app.js"), "utf8");
    const fn = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/functions/agency-notify/index.ts"), "utf8");

    // Клиентская половина: после успешного approve уходит уведомление.
    const approveBody = app.slice(app.indexOf("async function approvePortal"), app.indexOf("async function approvePortal") + 2000);
    assert(
      /portal_approved/.test(approveBody),
      "после согласования КП студии не уходит ни одного сигнала"
    );

    // Серверная половина: тип есть, и он шлёт только при РЕАЛЬНОМ согласовании.
    assert(/body\.type === "portal_approved"/.test(fn), "agency-notify не знает тип portal_approved");
    const branch = fn.slice(fn.indexOf('body.type === "portal_approved"'));
    assert(
      /if \(!portal\.approved_at\) return ok/.test(branch),
      "уведомление о согласовании уходит без проверки approved_at — его можно подделать, зная UUID ссылки"
    );
    assert(
      /isThrottled\(/.test(branch.slice(0, 1400)),
      "нет ограничения частоты: повторное открытие ссылки снова дёрнет студию"
    );

    /* Флаг деплоя — здесь же: без --no-verify-jwt функция начинает требовать JWT,
       а зовут её анонимы (портал и бриф). Наступил на это в тот же день. */
    assert(
      /--no-verify-jwt/.test(fn.slice(0, 900)),
      "из шапки agency-notify пропало предупреждение о деплое с --no-verify-jwt"
    );
  });

  /* Имя отправителя письма с КП — то же правило, что у подписи внутри: заказчик
     чужой студии не должен получать документ от незнакомого ему сервиса.
     Проверяем, что конверт собирается из имени студии, а не из константы. */
  await test("письмо с КП: отправителем стоит студия, а не сервис", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/functions/send-portal-email/index.ts"), "utf8");
    assert(
      /const fromName = \(agency \|\|/.test(src),
      "имя отправителя больше не берётся из названия студии"
    );
    assert(
      !/from:\s*RESEND_FROM/.test(src),
      "письмо с КП снова уходит от константы-отправителя вместо имени студии"
    );
    // Кавычки и переносы в названии студии ломают заголовок From целиком.
    assert(
      /replace\(\/\[\\r\\n"\\\\\]\/g/.test(src),
      "имя отправителя не чистится от кавычек и переносов строк"
    );
  });

  // ── Вход и синхронизация ───────────────────────────────────────────────────
  // Всё ниже — сторожа статические: путь записи в Supabase тестами не покрыт в
  // принципе (прогон идёт в local mode, где _supabase нет вовсе), а цена ошибки
  // здесь — чужие или потерянные данные живого пользователя.

  await test("вход: сбой чтения профиля не уводит в ветку «новый пользователь»", () => {
    // Ветка «первый вход» делает upsert профиля с subscription_status:"trial" и
    // agency_id = собственный userId. Раньше ошибка SELECT'а отбрасывалась
    // (`const { data } = ...`), поэтому один обрыв связи превращал оплаченную
    // подписку в 7-дневный триал, а члена команды выкидывал из агентства —
    // дальше _onUserLoggedIn видел смену agencyId и стирал локальные данные.
    const fn = app.slice(app.indexOf("async function _loadUserProfile"));
    const body = fn.slice(0, fn.indexOf("\n      // ── Web Push"));
    assert(body.length > 200, "не удалось вырезать тело _loadUserProfile");
    assert(
      /maybeSingle\(\)/.test(body),
      "_loadUserProfile снова читает профиль через single(): отсутствие строки станет неотличимо от отказа сети"
    );
    assert(
      !/const\s*\{\s*data\s*\}\s*=\s*await\s+_supabase\s*\.?\s*\n?\s*\.from\("profiles"\)/.test(body.replace(/\s+/g, " ")) &&
      !/const \{ data \} = await _supabase\.from\("profiles"\)/.test(body),
      "_loadUserProfile снова отбрасывает error при чтении профиля"
    );
    const errIdx = body.indexOf("_profileLoadFailed = true");
    const createIdx = body.indexOf('subscription_status: "trial"');
    assert(errIdx > 0, "нет отметки о неудачном чтении профиля");
    assert(createIdx > 0, "не нашлась ветка создания профиля — проверка потеряла смысл");
    assert(errIdx < createIdx, "выход по ошибке стоит ПОСЛЕ создания профиля — он уже не спасает");
  });

  await test("вход: «нет связи» и «подписка истекла» — разные экраны", () => {
    assert(/function renderProfileErrorGate/.test(app), "нет отдельного экрана для неудачного чтения профиля");
    const gateIdx = app.indexOf("renderProfileErrorGate();");
    const subIdx = app.indexOf("renderSubscriptionGate();");
    assert(gateIdx > 0 && subIdx > 0, "не нашлись обе заглушки в render()");
    assert(gateIdx < subIdx, "проверка подписки идёт раньше проверки связи — оплативший увидит «Подписка истекла»");
  });

  await test("запись в Supabase: результат upsert/update/delete/rpc проверяется везде", () => {
    // supabase-js v2 не бросает исключение — ошибка приходит полем `error` в
    // результате. Поэтому `try { await _supabase...upsert(x) } catch` НИКОГДА не
    // срабатывает, и отказ (RLS, сеть, размер строки) неотличим от успеха.
    // 11.08 таких мест нашлось девять. Самое дорогое — кнопка «Сохранить в облако»:
    // на отказе она рапортовала «Данные сохранены» И гасила _cloudDirty вместе с
    // меткой синхронизации, то есть снимала единственную защиту от потери правок
    // ровно там, где человек страхуется вручную. Рядом: профиль «создавался» без
    // строки в базе (с целями registration/trial_started и welcome-письмом), бриф
    // помечался сконвертированным только на экране и конвертировался повторно.
    //
    // Сторож статический — в браузерных прогонах местного режима _supabase нет
    // вовсе, путь записи не исполняется ни одной строкой.
    const lines = app.split("\n");
    const MUTATION = /\.(upsert|insert|update|delete)\s*\(/;
    const offenders = [];
    lines.forEach((line, i) => {
      const at = line.indexOf("await _supabase");
      if (at < 0) return;
      const stmt = lines.slice(i, i + 10).join("\n");
      const isRpc = /await _supabase\s*\.\s*rpc\(/.test(line);
      // Чтение (.select) правится отдельными сторожами выше — здесь только запись.
      if (!isRpc && !MUTATION.test(stmt.slice(0, (stmt.indexOf(";") + 1) || stmt.length))) return;
      const prefix = line.slice(0, at);
      // Результат может не проверяться здесь, а уходить вызывающему: `return await …`
      // или тело стрелки (`const runWrite = async () => await …`). Так сделано в
      // createClientPortal, где обе ветки тернарника отдают результат наружу и там
      // разбираются подробно — включая повторную запись без непринятых колонок.
      const carrier = /(=>|\breturn\b)\s*$/;
      const cont = prefix.trim();
      const escapes = carrier.test(prefix.trim())
        || ((cont === "?" || cont === ":") && lines.slice(Math.max(0, i - 3), i).some(l => carrier.test(l.trimEnd()) || /=>\s*\w/.test(l)));
      if (escapes) return;
      const bound = prefix.match(/\berror(?:\s*:\s*([A-Za-z_$][\w$]*))?\b/);
      if (!bound) {
        offenders.push(`app.js:${i + 1}: error не извлечён — ${line.trim().slice(0, 80)}`);
        return;
      }
      // Извлечь мало: `const { error } = ...` без последующей проверки так же нем.
      const name = bound[1] || "error";
      const near = lines.slice(i, i + 12).join("\n");
      const hits = (near.match(new RegExp(`\\b${name}\\b`, "g")) || []).length;
      if (hits < 2) offenders.push(`app.js:${i + 1}: ${name} извлечён, но нигде не проверен`);
    });
    assert(
      offenders.length === 0,
      "результат записи в Supabase не проверяется — отказ выглядит как успех:\n" + offenders.join("\n")
    );
  });

  await test("чтение из Supabase: результат select проверяется везде", () => {
    // Парный сторож к проверке записи выше и та же причина: ошибка приходит полем
    // `error`, а не исключением. Разница в последствиях. Неудачная ЗАПИСЬ врёт об
    // успехе; неудачное ЧТЕНИЕ отдаёт null или [] — то есть выглядит как правдивый
    // ответ «ничего нет», и код спокойно идёт в ветку «раз ничего нет, создадим».
    // 12.08 таких мест нашлось шесть. Самое дорогое — поиск уже существующего КП
    // сделки: при отказе чтения он возвращал null, вызывающий код делал insert и
    // рождалось ВТОРОЕ КП с другой ссылкой, а у клиента на руках оставалась первая —
    // ровно тот дубль, ради устранения которого поиск и написан. Рядом: разделы
    // «Все КП» и «Онлайн-брифы» рисовали пустой список вместо отказа связи.
    //
    // Сторож статический: в местном режиме _supabase нет вовсе, ни одна из этих
    // строк в браузерных прогонах не исполняется.
    const lines = app.split("\n");
    const MUTATION = /\.(upsert|insert|update|delete)\s*\(/;
    const offenders = [];
    lines.forEach((line, i) => {
      const at = line.indexOf("await _supabase");
      if (at < 0) return;
      const stmt = lines.slice(i, i + 10).join("\n");
      const head = stmt.slice(0, (stmt.indexOf(";") + 1) || stmt.length);
      if (!/\.select\s*\(/.test(head)) return;
      // `.insert(row).select('id')` — это запись, её разбирает сторож выше.
      if (MUTATION.test(head)) return;
      const bound = line.slice(0, at).match(/\berror(?:\s*:\s*([A-Za-z_$][\w$]*))?\b/);
      if (!bound) {
        offenders.push(`app.js:${i + 1}: error не извлечён — ${line.trim().slice(0, 78)}`);
        return;
      }
      const name = bound[1] || "error";
      const near = lines.slice(i, i + 12).join("\n");
      const hits = (near.match(new RegExp(`\\b${name}\\b`, "g")) || []).length;
      if (hits < 2) offenders.push(`app.js:${i + 1}: ${name} извлечён, но нигде не проверен`);
    });
    assert(
      offenders.length === 0,
      "результат чтения из Supabase не проверяется — отказ выглядит как «данных нет»:\n" + offenders.join("\n")
    );
  });

  await test("КП: при неудачной проверке существующего КП второе не создаётся", () => {
    // «Не нашли» и «не смогли посмотреть» обязаны остаться разными ответами: на
    // втором insert создаёт дубль с новой ссылкой, а клиент держит старую — его
    // согласование и оплата аванса перестают быть видны в сделке.
    const fn = app.slice(app.indexOf("async function _findPortalForProject"));
    const body = fn.slice(0, fn.indexOf("\n      /*"));
    assert(body.length > 200, "не удалось вырезать тело _findPortalForProject");
    assert(/ok:\s*false/.test(body), "_findPortalForProject больше не отличает отказ чтения от «КП нет»");
    assert(!/^\s*return null;\s*$/m.test(body), "_findPortalForProject снова отдаёт голый null");

    const caller = app.slice(app.indexOf("async function createClientPortal"));
    const callIdx = caller.indexOf("_findPortalForProject(");
    const insertIdx = caller.indexOf(".insert(row)");
    assert(callIdx > 0 && insertIdx > 0, "не нашлись вызов поиска и вставка КП");
    const between = caller.slice(callIdx, insertIdx);
    assert(/!\s*lookup\.ok/.test(between), "между проверкой и insert нет выхода по неудачному чтению");
    assert(/return;/.test(between.slice(between.indexOf("lookup.ok"))), "неудачное чтение не прерывает создание КП");
  });

  await test("места в команде: лимит считает база, а не клиент под RLS", () => {
    // Клиентская проверка читала ЧУЖИЕ строки profiles, а единственная SELECT-политика
    // на проде — `profiles: read own`. Лимит не срабатывал никогда, и серверной
    // проверки не было ни в одной Edge Function: «до 3 пользователей» не ограничивало
    // ничего. Тест держит три вещи разом — что счёт ушёл в RPC, что имя RPC совпадает
    // с миграцией и что права на неё сняты у anon (код приглашения = agency_id, иначе
    // им можно перебирать существующие агентства).
    assert(/rpc\("agency_seat_info"/.test(app), "app.js больше не зовёт agency_seat_info — лимит мест снова на клиенте");
    assert(
      !/from\("profiles"\)\s*\.select\([^)]*\)\s*\.eq\("agency_id"/.test(app.replace(/\s+/g, " ")),
      "вернулся прямой подсчёт коллег через profiles — под RLS он всегда даёт 0"
    );
    const mig = readSrc("supabase/migrations/20260812000001_agency_seat_info.sql");
    assert(/create or replace function public\.agency_seat_info/.test(mig), "в миграции нет функции agency_seat_info");
    assert(/security definer/.test(mig), "agency_seat_info без SECURITY DEFINER не увидит чужие строки и смысла не имеет");
    assert(/revoke all on function public\.agency_seat_info\(uuid, int\) from anon/.test(mig), "нет revoke от anon");
    assert(/revoke all on function public\.agency_seat_info\(uuid, int\) from public/.test(mig), "нет revoke от public");
    // Наружу уходят только числа: ни email, ни id, ни имён.
    const payload = (mig.match(/return json_build_object\(\s*'exists', true([\s\S]*?)\);/) || [])[1] || "";
    assert(payload, "не удалось разобрать состав ответа — проверка приватности не выполнена");
    const leaky = ["email", "'id'", "name", "state_json"].filter((k) => payload.includes(k));
    assertEqual(leaky.length, 0, "в ответ agency_seat_info попали не-числовые поля: " + leaky.join(", "));
  });

  await test("даты-дни собираются в местном времени, а не в UTC", () => {
    // <input type="date"> и <input type="month"> живут в часовом поясе человека,
    // а toISOString() возвращает UTC: в МСК с 00:00 до 03:00 это ВЧЕРА, а в ночь
    // на 1-е число — ещё и прошлый месяц. Для этого в app.js есть localIso()
    // с подробным комментарием; сторож держит, чтобы соседний код не писал по-своему.
    const offenders = [];
    app.split("\n").forEach((line, i) => {
      if (/toISOString\(\)\s*\.\s*(slice|split|substring)\s*\(/.test(line)) {
        offenders.push(`app.js:${i + 1}: ${line.trim().slice(0, 80)}`);
      }
    });
    assert(
      offenders.length === 0,
      "дата-день обрезана из UTC-строки вместо localIso()/todayIso():\n" + offenders.join("\n")
    );
    assert(/function localIso/.test(app) && /function todayIso/.test(app), "исчезли localIso/todayIso — обрезать станет нечем");
  });

  await test("вкладка по умолчанию существует среди вкладок", () => {
    /* Админка открывалась со значением "stats", которого среди её вкладок НЕТ —
       там users / promos / errors. Ни одна кнопка не подсвечена, ни один блок не
       отрисован, и под плитками зияла пустая половина экрана, пока не ткнёшь во
       вкладку руками. Владелец прислал ровно такой скриншот.

       Сторож статический: панель требует прав супер-админа и в местном режиме не
       рисуется вовсе, живьём этот экран тестами не покрыт. */
    const decl = app.match(/let _adminPanelTab\s*=\s*"([^"]+)"/);
    assert(decl, "не нашлось объявление вкладки админки по умолчанию");

    // Идентификаторы вкладок берём из самой разметки, а не переписываем сюда.
    // Якорь — сам массив вкладок, а НЕ класс контейнера: класса могло ещё не быть,
    // и тогда сторож падал бы с «не удалось разобрать список» вместо настоящей
    // причины «вкладки по умолчанию нет среди вкладок».
    const rowAt = app.indexOf('[["users",icon(');
    const row = rowAt > 0 ? app.slice(rowAt, rowAt + 400) : "";
    const ids = [...row.matchAll(/\["(\w+)",\s*icon\(/g)].map((m) => m[1]);
    assert(ids.length >= 3, "не удалось разобрать список вкладок админки: " + JSON.stringify(ids));
    assert(ids.includes(decl[1]),
      `вкладка по умолчанию «${decl[1]}» не входит в список ${JSON.stringify(ids)} — панель откроется пустой`);

    // И каждая вкладка обязана иметь свой блок содержимого.
    const missing = ids.filter((id) => !app.includes(`_adminPanelTab === "${id}"`));
    assertEqual(missing.length, 0, "у вкладок нет блока содержимого: " + missing.join(", "));
  });

  await test("значки-бейджи одного размера: iconBadge и плитки KPI", () => {
    /* В приложении есть домашний размер значка-бейджа — iconBadge() по умолчанию
       даёт кружок 26px со значком 14px (0.54 от кружка). Плитка KPI на главной
       была единственным местом мимо стандарта: 20/11, то есть символ МЕЛЬЧЕ
       соседней подписи (12px) — на таком размере он читается не как знак, а как
       цветное пятнышко.

       Проверяем не «красиво ли», а согласованность с собственным стандартом:
       значок в бейдже не должен быть мельче подписи, рядом с которой стоит. */
    const badge = app.slice(app.indexOf("function iconBadge"), app.indexOf("function iconBadge") + 600);
    const def = badge.match(/const s = size \|\| (\d+)/);
    assert(def, "не удалось прочитать размер iconBadge по умолчанию");
    assertEqual(Number(def[1]), 26, "домашний размер бейджа изменился — сверь с ним плитки KPI");

    const box = css.match(/\.db-stat-icon\s*\{[^}]*width:\s*(\d+)px/);
    const glyph = css.match(/\.db-stat-icon svg\s*\{[^}]*width:\s*(\d+)px/);
    assert(box && glyph, "не удалось прочитать размеры значка плитки KPI");
    assertEqual(Number(box[1]), 26, "кружок значка в плитке KPI разошёлся с домашним размером бейджа");
    assert(Number(glyph[1]) >= 12,
      `значок в плитке ${glyph[1]}px — мельче подписи рядом (12px), он перестаёт читаться знаком`);
  });

  /* Красная ЗАЛИВКА — только в окне-подтверждении: там удаление и есть главное
     действие. На странице и в формах разрушительная кнопка стояла таким же
     плотным пятном, как «Сохранить» рядом, и спорила с ней за первый взгляд
     («Очистить смету» в итогах, «Удалить клиента» в окне клиента). Цвет
     предупреждает, вес не кричит: .btn.danger-quiet. */
  await test("разрушительные кнопки: заливка только в окне-подтверждении", () => {
    const src = readSrc("app.js");
    const bad = [];
    /* Строго по списку классов: `icon-danger` — другой компонент (кружок-иконка),
       а строка сборки в confirmDialog («class="btn ' + (danger ? …») не разметка. */
    const re = /class="btn(?: [a-z-]+)*\s+danger(?: [a-z-]+)*"/g;
    let m;
    while ((m = re.exec(src))) {
      const line = src.slice(0, m.index).split("\n").length;
      bad.push(`строка ${line}: ${m[0]}`);
    }
    assertEqual(bad.length, 0,
      "красная заливка вне подтверждения — используйте danger-quiet:\n  " + bad.join("\n  "));
    // Само подтверждение заливку сохраняет — иначе предупреждение исчезнет вовсе.
    assert(/danger \? "danger" : "primary"/.test(src),
      "окно-подтверждение перестало красить кнопку опасного действия");
    assert(/\.btn\.danger-quiet\s*\{/.test(readSrc("style.css")),
      "в стилях нет правила .btn.danger-quiet — класс есть только в разметке");
  });

  /* Эмодзи из интерфейса убрали, но в четырёх местах остались ПУСТЫЕ элементы,
     которым эмодзи задавал размер: `<div style="font-size:48px;margin-bottom:16px">
     </div>` держал дыру в 64px над заголовком пустого состояния, а
     `<span class="help-dd-item-icon" style="background:…"></span>` рисовал шесть
     цветных квадратиков без значка. Пустоту видно только глазами, поэтому ловим
     её здесь: элемент с крупным font-size или с классом значка обязан что-то
     содержать. */
  await test("нет пустых заглушек от убранных эмодзи", () => {
    const src = readSrc("app.js");
    const bad = [];
    /* Кнопки тоже: у «Убрать промокод» внутри не осталось НИЧЕГО, только
       font-size:16px от снятого эмодзи — пустой кликабельный прямоугольник. */
    const re = /<(div|span|p|button)\b[^>]*?(?:font-size:\s*(\d+)px|class="([^"]*icon[^"]*)")[^>]*>\s*<\/\1>/g;
    let m;
    while ((m = re.exec(src))) {
      const px = Number(m[2] || 0);
      const cls = m[3] || "";
      // Пустые кружки-подложки размером с текст — это не заглушки, а разделители
      // и точки: придираемся только к крупному кеглю и к слотам под значок.
      if (px < 20 && !cls) continue;
      const line = src.slice(0, m.index).split("\n").length;
      bad.push(`строка ${line}: ${m[0].slice(0, 90)}`);
    }
    assertEqual(bad.length, 0,
      "пустой элемент держит место убранного эмодзи — вставьте icon() или уберите элемент:\n  " + bad.join("\n  "));
  });

  await test("у каждой анимации есть @keyframes", () => {
    /* animation: fadeSlideDown … при отсутствующих кадрах браузер молча пропускает:
       меню «⋮», «+N» и «Создать» до 11.12.2026 возникали рывком, раздел без
       viewFadeIn тоже. Считаем имена в style.css, index.html и шаблонах app.js. */
    const src = ["style.css", "index.html", "app.js"].map((f) => fs.readFileSync(path.join(REPO_ROOT, f), "utf8")).join("\n");
    const defined = new Set([...src.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]));
    const KW = /^(ease|linear|infinite|forwards|both|backwards|alternate|alternate-reverse|none|normal|reverse|running|paused|ease-in|ease-out|ease-in-out|step-start|step-end|inherit|initial|unset)$/;
    const missing = new Set();
    for (const m of src.matchAll(/animation(?:-name)?\s*:\s*([^;"`}]+)/g)) {
      for (const part of m[1].split(",")) {
        for (const tok of part.trim().split(/\s+/)) {
          if (/^[a-zA-Z][\w-]*$/.test(tok) && !KW.test(tok) && !defined.has(tok)) missing.add(tok);
        }
      }
    }
    assertEqual([...missing].join(", "), "", "анимации без @keyframes");
  });

  await test("нет ссылок на несуществующие CSS-переменные", () => {
    /* `background: var(--card)` при отсутствующей --card — это не ошибка и не
       предупреждение: браузер молча ОТБРАСЫВАЕТ объявление целиком. В этом
       приложении так уже случалось — всплывашка онбординг-тура рисовалась
       ПРОЗРАЧНОЙ поверх затемнения, и то же было у кнопки переключателя сделок.

       Ссылка с запасным значением — `var(--kanban-cols, 4)` — законна: такие
       переменные ставятся инлайном из JS, и запасное значение как раз для случая
       «ещё не поставили». Придираемся только к ссылкам БЕЗ запасного значения. */
    const defined = new Set([...css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]));
    // Инлайновые: то, что JS кладёт прямо в style="--x: …" или setProperty.
    const inline = new Set([
      ...app.matchAll(/setProperty\(\s*["'`](--[a-zA-Z0-9-]+)/g),
      ...app.matchAll(/style="[^"]*?(--[a-zA-Z0-9-]+)\s*:/g),
      ...css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g),
    ].map((m) => m[1]));

    const bad = [];
    // Комментарии вырезаем, но длину сохраняем — иначе номера строк в отчёте
    // поедут. Без этого сторож ловил САМ СЕБЯ: в style.css есть комментарий
    // «Было var(--card) — такой переменной нет…», описывающий уже исправленный
    // баг, и он выглядел как живая ссылка.
    const stripComments = (src) => src.replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    const scan = (raw, where) => {
      const src = stripComments(raw);
      // var(--x) без запятой внутри — то есть без запасного значения.
      for (const m of src.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*\)/g)) {
        const name = m[1];
        if (defined.has(name) || inline.has(name)) continue;
        const line = src.slice(0, m.index).split("\n").length;
        bad.push(`${where}:${line} — var(${name}) без запасного значения, а переменная нигде не объявлена`);
      }
    };
    scan(css, "style.css");
    scan(app, "app.js");
    assert(bad.length === 0, "объявления будут молча отброшены:\n" + bad.slice(0, 8).join("\n"));
  });

  await test("двойное нажатие не создаёт вторую запись", () => {
    /* Класс: async-действие по кнопке, которое ВСТАВЛЯЕТ запись, без защиты от
       повторного входа. Два быстрых тапа входят в функцию оба; первая вставка ещё
       не закончилась, поэтому проверка «а нет ли уже такого?» у обоих отвечает
       «нет» — и вставок получается две.

       Самое дорогое место — «КП-ссылка» (зовётся из четырёх мест): выходили два
       КП с РАЗНЫМИ ссылками, клиент держал первую, сделка показывала вторую, и
       его согласование с оплатой аванса переставали быть видны. Отличить такие
       дубли кодом нельзя, их удаляют руками.

       Обход всех 28 async-действий по кнопке, которые пишут на сервер: вставок
       среди них пять. Три уже защищены собственными флагами (submitBrief гасит
       кнопку на время отправки, buyPlan держит _buyingPlan, adminCreatePromo —
       свой), две не были защищены ничем.

       Сторож статический: в местном режиме _supabase нет вовсе, и ни одна из этих
       строк в браузерных прогонах не исполняется. */
    assert(/const _actionsInFlight = new Set\(\)/.test(app), "исчез общий предохранитель от повторного нажатия");

    const once = app.slice(app.indexOf("async function _once("), app.indexOf("async function createClientPortal"));
    assert(once.length > 60, "не удалось вырезать тело _once");
    assert(/finally\s*\{[\s\S]*?_actionsInFlight\.delete/.test(once),
      "ключ снимается не в finally — одна ошибка запрёт кнопку до перезагрузки страницы");

    // Каждое действие, создающее НОВУЮ сущность, обязано идти через предохранитель.
    for (const [fn, key] of [
      ["createClientPortal", "portal:"],
      ["convertBriefToDeal", "brief2deal:"],
      ["rotateCalendarToken", "calToken"],
    ]) {
      const body = app.slice(app.indexOf(`async function ${fn}(`), app.indexOf(`async function _${fn.charAt(0).toUpperCase()}${fn.slice(1)}Impl(`) + 1);
      const head = app.slice(app.indexOf(`async function ${fn}(`)).slice(0, 600);
      assert(new RegExp(`_once\\(\\s*["'\`]${key.replace(/[:]/g, "[:]")}`).test(head),
        `${fn} больше не идёт через _once — двойное нажатие снова создаст дубль`);
    }

    // Кнопка «КП-ссылка» действительно зовётся из нескольких мест: защита обязана
    // жить в самой функции, а не в разметке одной из кнопок.
    const callSites = (app.match(/app\.createClientPortal\(/g) || []).length;
    assert(callSites >= 3, `вызовов createClientPortal ${callSites} — проверка потеряла смысл, перепроверь класс`);
  });

  await test("realtime: в канал уходит «пинок», а не всё состояние", () => {
    // Замер на боевом проекте: send() возвращает "ok" на любом размере, но
    // сообщения больше ~256 КБ до получателя не доходят вовсе. Состояние весит
    // ~6 КБ на сделку — примерно с 40-й сделки командная синхронизация умирала молча.
    const m = app.match(/event: "state-sync",\s*\n?\s*payload: \{([^}]*)\}/);
    assert(m, "не нашлась отправка state-sync в broadcast");
    assert(
      !/\bdata\b/.test(m[1]),
      "в broadcast state-sync снова кладут состояние целиком: " + m[1].trim()
    );
    // Пинок обязан уходить ПОСЛЕ подтверждённой записи в облако, иначе получатель
    // заберёт из agency_state предыдущую версию.
    const cloudFn = app.slice(app.indexOf("function saveToCloud()"));
    const upsertIdx = cloudFn.indexOf('from("agency_state").upsert');
    const pokeIdx = cloudFn.indexOf("_broadcastCloudUpdated()");
    assert(upsertIdx > 0 && pokeIdx > 0, "пинок не привязан к записи в agency_state");
    assert(upsertIdx < pokeIdx, "пинок шлётся раньше записи в облако — коллега заберёт старый снапшот");
  });

  /* Письмо со ссылкой на КП — единственный артефакт, который уходит заказчику с
     НАШЕГО домена. Подпись в нём бралась из тела запроса и при пустом профиле
     подставлялась как «Adervis»: заказчик чужой студии получал «КП от Adervis», то
     есть от прямого конкурента. С 18.08 профиль у новых аккаунтов пуст, поэтому
     запасной вариант срабатывал бы всё чаще. Edge Functions прогоном не покрыты
     (нужен Deno и живой Resend), поэтому сторож статический — он ловит именно то,
     что здесь легко вернуть обратно. */
  await test("письмо клиенту: подпись из БД, ответ уходит студии", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "supabase/functions/send-portal-email/index.ts"), "utf8");
    assert(!src.includes('|| "Adervis"'),
      "в письме клиенту вернулась подстановка имени сервиса");
    assert(!src.includes("agencyName"),
      "подпись письма снова берётся из тела запроса, а не из agency_state");
    assert(src.includes('from("agency_state")'),
      "письмо больше не читает профиль студии из БД — подписывать его будет нечем");
    assert(src.includes("reply_to"),
      "у письма нет reply_to: ответ заказчика уйдёт на noreply@ и его никто не прочитает");
    assert(!readSrc("app.js").includes("agencyName:"),
      "app.js снова шлёт имя агентства в письмо — сервер обязан брать его из БД");
  });

  await test("соц-вход: пользователь ищется по id провайдера, а не только по email", () => {
    // Раньше искали строго по email. Один и тот же человек получал РАЗНЫЕ аккаунты
    // в зависимости от того, отдал ли провайдер почту: первый вход без scope email
    // заводил vk<id>@vk.adervis, следующий (уже с почтой) не находил его и создавал
    // пустой — со стороны это «пропали все сделки». Смена почты у провайдера — то же.
    for (const [file, idKey] of [["vk-auth", "vk_id"], ["yandex-auth", "yandex_id"]]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, `supabase/functions/${file}/index.ts`), "utf8");
      assert(
        new RegExp(`user_metadata\\?\\.${idKey}`).test(src),
        `${file}: пользователь снова ищется только по email, без ${idKey}`
      );
      assert(
        /loginEmail/.test(src) && /email: loginEmail/.test(src),
        `${file}: magiclink шлётся не на адрес найденного аккаунта — вход заведёт второй`
      );
      assert(
        /for \(let page = 1/.test(src),
        `${file}: listUsers снова без пагинации — с 1001-го аккаунта вход сломается`
      );
    }
  });

  /* Скругления держим на шкале токенов. Замер по живому DOM 08.08.2026: на экранах
     встречалось ДЕСЯТЬ разных радиусов, в файле — восемнадцать значений от 2 до
     999px, включая пары 6/7/9 и 10/11 — различить их глазом нельзя, а несобранность
     интерфейса они дают. Свели 189 объявлений к пяти токенам.

     Исключения (14/18/20/24) перечислены поимённо: они подобраны под вложенность
     (внутренний радиус = внешний − отступ), и сведение дало бы видимый нотч на
     скруглении. Новое значение мимо шкалы придётся либо привести к токену, либо
     осознанно добавить в этот список — что и есть цель сторожа. */
  await test("оформление: скругления берутся из шкалы токенов", () => {
    const css = readSrc("style.css");
    const ALLOWED = [14, 18, 20, 24];
    const bad = [];
    const re = /border-radius:\s*(\d+)px\s*;/g;
    let m;
    while ((m = re.exec(css))) {
      const px = Number(m[1]);
      if (!ALLOWED.includes(px)) {
        const line = css.slice(0, m.index).split("\n").length;
        bad.push(`${px}px (строка ${line})`);
      }
    }
    assertEqual(bad.length, 0,
      "радиусы мимо шкалы — используйте var(--r-xs…--r-pill):\n  " + bad.slice(0, 12).join("\n  "));

    for (const t of ["--r-xs", "--r-sm", "--r-md", "--r-lg", "--r-xl", "--r-pill"]) {
      assert(new RegExp("\\" + t + ":\\s*\\d+px").test(css), "в :root нет токена " + t);
    }

    /* Фокус-кольцо — одно состояние, значит и вид один. До сведения кольцо
       рисовалось двумя цветами: глобальное правило брало --primary, семь локальных
       (календарь, калькулятор) — --primary2, и при переходе табом по одной странице
       подсветка меняла оттенок. */
    const rings = css.match(/outline:\s*[^;]*solid[^;]*;/g) || [];
    const offScale = rings.filter((r) => !/var\(--ring-w\)\s+solid\s+var\(--ring\)/.test(r));
    assertEqual(offScale.length, 0,
      "фокус-кольцо мимо токена --ring:\n  " + offScale.slice(0, 6).join("\n  "));
  });

  // Активность аккаунта в админке ходит в SECURITY DEFINER-функцию: она обходит RLS
  // и читает чужое состояние. Живьём это тестами не покрыть (прогон идёт в local
  // mode, где _supabase нет вовсе), поэтому сторож статический — но проверяет ровно
  // то, что нельзя сломать незаметно: защиту, оба revoke и приватность ответа.
  await test("админка: активность аккаунта закрыта админом и не отдаёт чужие данные", () => {
    // Читаем ДЕЙСТВУЮЩУЮ версию функции: первая (20260808000001) падала на
    // «operator does not exist: text = uuid» и заменена целиком.
    const mig = readSrc("supabase/migrations/20260808000002_admin_agency_activity_text_id.sql");
    const app = readSrc("app.js");

    assert(/_is_super_admin\(\)/.test(mig), "функция активности не проверяет супер-админа — её сможет позвать любой вошедший");
    assert(/security definer/i.test(mig), "функция не SECURITY DEFINER — она не прочитает чужое состояние из-под RLS");
    assert(/set search_path\s*=\s*public/i.test(mig), "search_path не запинен у SECURITY DEFINER-функции");

    /* agency_id живёт в проекте РАЗНЫМИ типами: agency_state.id — текст,
       client_portals.agency_id — uuid. Первая версия функции принимала uuid и
       сравнивала его с текстовой колонкой — PostgreSQL отказался, и панель падала
       у владельца на первом клике. Требуем приведение обеих сторон к тексту:
       такое сравнение переживает любой тип колонки. */
    const bodyCmp = mig.match(/=\s*p_agency_id/g) || [];
    const safeCmp = mig.match(/::text\s*=\s*p_agency_id/g) || [];
    assert(bodyCmp.length > 0, "в функции нет ни одного сравнения с p_agency_id — разбор сломался");
    assertEqual(safeCmp.length, bodyCmp.length,
      `сравнение с p_agency_id без ::text (${bodyCmp.length - safeCmp.length} шт.) — вернётся «operator does not exist: text = uuid»`);
    assert(/admin_get_agency_activity\(p_agency_id text\)/.test(mig),
      "параметр функции снова не text — клиент шлёт agency_id строкой");
    assert(/drop function if exists public\.admin_get_agency_activity\(uuid\)/i.test(mig),
      "старая перегрузка (uuid) не удалена — PostgREST не выберет между двумя одноимёнными функциями");

    // Нужны ОБА revoke: право приходит и от PUBLIC (PostgreSQL), и от default
    // privileges Supabase — по отдельности ни один не снимает доступ анониму.
    assert(/revoke execute on function public\.admin_get_agency_activity\(text\) from public/i.test(mig),
      "нет revoke ... from public");
    assert(/revoke execute on function public\.admin_get_agency_activity\(text\) from anon/i.test(mig),
      "нет revoke ... from anon");
    assert(/grant\s+execute on function public\.admin_get_agency_activity\(text\) to authenticated/i.test(mig),
      "право не выдано authenticated — админ не сможет позвать функцию");

    // Наружу — только числа. Имя сделки или контакт клиента в ответе означал бы,
    // что админка читает чужую переписку, а не смотрит за использованием продукта.
    const payload = (mig.match(/json_build_object\(([\s\S]*?)\n  \) into res/) || [])[1] || "";
    assert(payload, "не удалось разобрать состав ответа — проверка приватности не выполнена");
    const leaky = ["'name'", "'client'", "'phone'", "'email'", "'deal_name'", "'title'"].filter((k) => payload.includes(k));
    assertEqual(leaky.length, 0, "в ответ попали не-числовые поля: " + leaky.join(", "));

    // Имя RPC в клиенте должно совпадать с именем функции: опечатка здесь молча
    // превращается в «Не вышло: function does not exist» уже у владельца на экране.
    assert(/rpc\("admin_get_agency_activity"/.test(app), "app.js зовёт другую RPC — имя разошлось с миграцией");
  });

  // Цена лежит в ДВУХ файлах: витрина (PLANS в app.js, цена месяца) и касса (PLANS в
  // Edge Function create-payment, где считается сумма счёта). Разъезжаются они молча
  // и в самом дорогом месте: человек видит одну цену, а ЮKassa просит другую. Именно
  // это и грозило 08.08.2026, когда цены поднимали с 490 до 890 ₽ — файлов два, правка
  // одна. Заодно сверяем подписи «Экономия N%»: их тоже пишут руками.
  await test("цены: витрина и касса сходятся, скидки посчитаны верно", () => {
    const app = readSrc("app.js");
    const ef = readSrc("supabase/functions/create-payment/index.ts");

    const shop = {};
    // Тарифов стало больше одного семейства (с 21.09.2026 есть «Соло»), поэтому
    // id не перечисляем списком: берём все платные из PLANS, кроме пробного.
    const planRe = /\{\s*id:\s*"(\w+)",\s*tier:\s*"(\w+)",[^}]*?price:\s*(\d+)[^}]*?save:\s*"([^"]*)"[^}]*?months:\s*(\d+)/g;
    let m;
    while ((m = planRe.exec(app))) {
      if (m[1] === "trial") continue;
      shop[m[1]] = { tier: m[2], price: Number(m[3]), save: m[4], months: Number(m[5]) };
    }
    // Если разметку PLANS изменят, тест обязан упасть здесь, а не «пройти на нуле».
    assert(Object.keys(shop).length >= 5, "в PLANS (app.js) распознаны не все платные тарифы: " + JSON.stringify(shop));

    const cash = {};
    const efRe = /(\w+):\s*\{\s*amount:\s*(\d+),\s*days:\s*(\d+)/g;
    while ((m = efRe.exec(ef))) cash[m[1]] = { amount: Number(m[2]), days: Number(m[3]) };
    assertEqual(Object.keys(cash).length, Object.keys(shop).length,
      "витрина и касса знают разное число тарифов: " + JSON.stringify(Object.keys(shop)) + " против " + JSON.stringify(Object.keys(cash)));
    // Каждый тариф кассы должен открывать доступ на тот же срок и в вебхуке:
    // без строки в PLAN_DAYS оплата пройдёт, а подписка не продлится.
    const wh = readSrc("supabase/functions/yookassa-webhook/index.ts");
    const days = {};
    let w;
    const whRe = /(\w+):\s*(\d+),/g;
    const whBlock = wh.slice(wh.indexOf("PLAN_DAYS"), wh.indexOf("};", wh.indexOf("PLAN_DAYS")));
    while ((w = whRe.exec(whBlock))) days[w[1]] = Number(w[2]);
    const noDays = Object.keys(shop).filter((id) => !days[id]);
    assertEqual(noDays.length, 0, "тариф есть в кассе, но вебхук не знает его срок — оплата пройдёт, подписка нет: " + noDays.join(", "));

    /* База для скидки — цена МЕСЯЦА СВОЕГО тарифа: с 21.09.2026 тарифов три,
       и считать «Экономию» годового «Старта» от месяца «Стандарта» бессмысленно. */
    const baseOf = (tier) => {
      const m = Object.values(shop).find((p) => p.tier === tier && p.months === 1);
      return m ? m.price : 0;
    };
    const base = baseOf("std");
    assert(base > 0, "в PLANS нет месячного тарифа «Стандарт» — не от чего считать цены");

    const bad = [];
    for (const id of Object.keys(shop)) {
      const p = shop[id];
      if (!cash[id]) { bad.push(`${id}: есть на витрине, нет в кассе`); continue; }

      const want = p.price * p.months;
      if (cash[id].amount !== want) {
        bad.push(`${id}: витрина ${p.price} ₽ × ${p.months} мес = ${want} ₽, а счёт на ${cash[id].amount} ₽`);
      }
      const wantDays = p.months === 12 ? 365 : p.months * 30;
      if (cash[id].days !== wantDays) bad.push(`${id}: касса открывает доступ на ${cash[id].days} дн. вместо ${wantDays}`);
      if (days[id] !== wantDays) bad.push(`${id}: вебхук продлевает на ${days[id]} дн. вместо ${wantDays}`);

      const tierBase = baseOf(p.tier);
      // Младший тариф обязан быть дешевле «Стандарта», старший — дороже:
      // иначе витрина предлагает урезанный продукт за те же деньги.
      if (p.tier === "start" && p.months === 1 && p.price >= base) bad.push(`${id}: «Старт» ${p.price} ₽ не дешевле «Стандарта» (${base} ₽)`);
      if (p.tier === "pro" && p.months === 1 && p.price <= base) bad.push(`${id}: «Про» ${p.price} ₽ не дороже «Стандарта» (${base} ₽)`);
      // Длинный период не может стоить дороже месяца СВОЕГО тарифа.
      if (p.months > 1 && tierBase && p.price >= tierBase) bad.push(`${id}: ${p.price} ₽/мес не дешевле месяца тарифа (${tierBase} ₽)`);

      if (p.months > 1 && tierBase) {
        const wantPct = Math.round((1 - p.price / tierBase) * 100);
        const shown = p.save.match(/(\d+)/);
        if (!shown || Number(shown[1]) !== wantPct) bad.push(`${id}: подпись «${p.save}» вместо «Экономия ${wantPct}%»`);
      }
    }
    assertEqual(bad.length, 0, "тарифы разошлись:\n  " + bad.join("\n  "));
  });

  await test("каталог: ни одной позиции-двойника — ни по id, ни по названию", () => {
    /* Каталог правится вручную и растёт годами: при добавлении легко не заметить,
       что «нарезки для соцсетей» или «базовая ретушь» там уже есть — названия
       разные, смысл один. Двойник в каталоге дороже опечатки: в сметах он даёт
       две строки за одну работу, а в поиске — два одинаковых ответа. */
    const start = app.indexOf("const BASE_ITEMS = [");
    assert(start > 0, "не нашёлся BASE_ITEMS");
    const block = app.slice(start, app.indexOf("\n      ];", start));
    const items = [...block.matchAll(/item\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)"/g)]
      .map((m) => ({ id: m[1], cat: m[2], name: m[3] }));
    assert(items.length > 100, "разбор каталога дал подозрительно мало позиций: " + items.length);

    const seenId = new Map();
    const seenName = new Map();
    const dupes = [];
    for (const it of items) {
      if (seenId.has(it.id)) dupes.push(`id «${it.id}» уже занят (${seenId.get(it.id)})`);
      else seenId.set(it.id, it.name);
      // Сравниваем без регистра и лишних пробелов: «Монтаж  ролика» и «монтаж ролика» —
      // для человека в списке это одна и та же строка.
      const key = it.name.toLowerCase().replace(/\s+/g, " ").trim();
      if (seenName.has(key)) dupes.push(`название «${it.name}» повторяется (${seenName.get(key)} и ${it.id})`);
      else seenName.set(key, it.id);
    }
    assert(!dupes.length, "в каталоге завелись двойники:\n  " + dupes.join("\n  "));
  });

  await test("каталог: у каждой позиции есть цена, единица и описание", () => {
    const start = app.indexOf("const BASE_ITEMS = [");
    const block = app.slice(start, app.indexOf("\n      ];", start));
    // Полная сигнатура: id, категория, название, описание, модель расчёта, цена, единица.
    const full = [...block.matchAll(/item\("([^"]+)",\s*"([^"]+)",\s*"([^"]+)",\s*"([^"]*)",\s*"([^"]+)",\s*(\d+),\s*"([^"]*)"/g)];
    const ids = [...block.matchAll(/item\("([^"]+)"/g)].map((m) => m[1]);
    assertEqual(full.length, ids.length,
      "часть позиций записана не по общей форме (id, категория, название, описание, модель, цена, единица) — их не разобрать");
    const broken = full
      .filter((m) => !m[4].trim() || !m[7].trim())
      .map((m) => m[1] + (m[4].trim() ? " без единицы" : " без описания"));
    assert(!broken.length, "позиции без описания или единицы измерения: " + broken.join(", "));
    // Ноль допустим ровно одному — «Прочий расход», куда вписывают сумму руками.
    const freebies = full.filter((m) => Number(m[6]) === 0).map((m) => m[1]);
    assert(freebies.length <= 1, "позиций с нулевой ценой больше одной: " + freebies.join(", "));
  });

  await test("пакеты: каждая позиция состава есть в каталоге", () => {
    /* Опечатка в составе не падает и не видна: packageLineFor() на неизвестный id
       возвращает null, позиция молча выпадает — пакет тихо дешевеет и обещает в
       описании то, чего в нём нет. Ровно так «Мероприятие 1» насчитывало 26 200 ₽
       при объявленных 38 000, пока состав не сверили с текстом. */
    const catStart = app.indexOf("const BASE_ITEMS = [");
    const catBlock = app.slice(catStart, app.indexOf("\n      ];", catStart));
    const known = new Set([...catBlock.matchAll(/item\("([^"]+)"/g)].map((m) => m[1]));
    assert(known.size > 100, "каталог разобрался подозрительно мелко: " + known.size);

    const pkgStart = app.indexOf("const DEFAULT_PACKAGES = [");
    assert(pkgStart > 0, "не нашёлся DEFAULT_PACKAGES");
    const pkgBlock = app.slice(pkgStart, app.indexOf("\n      ];", pkgStart));

    const broken = [];
    let packages = 0;
    // Разбираем по пакету: имя нужно, чтобы сказать, ГДЕ опечатка.
    const chunks = pkgBlock.split(/\n\s*\{\s*\n/).slice(1);
    for (const chunk of chunks) {
      const name = (chunk.match(/name:\s*"([^"]+)"/) || [])[1];
      const itemsRaw = (chunk.match(/items:\s*\[([\s\S]*?)\],\s*\n\s*notes:/) || [])[1];
      if (!name || !itemsRaw) continue;
      packages++;
      // Строковая форма "id" и объектная { id: "id", line: {...} } — берём только id,
      // не заглядывая внутрь line (там свои значения вроде shiftType: "full").
      const ids = [...itemsRaw.replace(/line:\s*\{[^}]*\}/g, "").matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
      for (const id of ids) {
        if (!known.has(id)) broken.push(`«${name}» ссылается на «${id}»`);
      }
    }
    assert(packages > 30, "разбор пакетов дал слишком мало: " + packages);
    assert(!broken.length, "состав пакета указывает на несуществующие позиции каталога:\n  " + broken.join("\n  "));
  });

  /* Эмодзи из интерфейса убрали, а держатели под них остались: пустые
     <div style="font-size:48px;margin-bottom:16px"></div> и <span> на 18px.
     Ничего не видно, но каждый держит дыру в 30–70px — в брифах пустое
     состояние из-за такой дыры выглядело иначе, чем во всех прочих разделах.
     Ловим по признаку «пустой элемент, которому задан крупный кегль». */
  await test("нет пустых держателей от убранных эмодзи", () => {
    const code = readSrc("app.js");
    const bad = [];
    for (const m of code.matchAll(/<(div|span|p)\b[^>]*style="([^"]*)"[^>]*>\s*<\/\1>/g)) {
      const size = /font-size:\s*(\d+)px/.exec(m[2]);
      if (!size || Number(size[1]) < 16) continue;
      bad.push("строка " + code.slice(0, m.index).split("\n").length + ": " + m[0].slice(0, 90));
    }
    assert(!bad.length,
      "пустые элементы с крупным кеглем — держат отступ и ничего не показывают:\n  " + bad.join("\n  "));
  });

  /* Плюс в ПОДПИСИ кнопки («+ Задача», «+ Участник») делал ту же работу, что
     значок, но не выравнивался по сетке: в ряду с кнопками, у которых значок
     настоящий, подписи стояли на разной высоте. Значок несёт «добавить», слово —
     «что». Исключение одно: пара «+ Поступление» / «− Расход», где знак означает
     направление денег, а не действие. */
  await test("кнопки не подписаны плюсом вместо значка", () => {
    const code = readSrc("app.js");
    const bad = [];
    for (const m of code.matchAll(/>\+\s[А-ЯA-Zа-яa-z][^<]{2,30}</g)) {
      if (/\+\s*Поступление/.test(m[0])) continue; // пара со смыслом
      bad.push("строка " + code.slice(0, m.index).split("\n").length + ": " + m[0].slice(1, -1).trim());
    }
    for (const m of code.matchAll(/label:\s*"\+\s[^"]+"/g)) {
      bad.push("строка " + code.slice(0, m.index).split("\n").length + ": " + m[0]);
    }
    assert(!bad.length,
      "плюс в подписи кнопки вместо значка (icon(\"plus\")):\n  " + bad.join("\n  "));
  });

  await test("тексты продвижения не расходятся с ценой и триалом", () => {
    /* У цены теперь ТРИ копии, а не две: витрина (PLANS), касса (Edge Function
       create-payment) и тексты, которые владелец копирует в соцсети и в письма
       клиентам. Третья — самая опасная: она уезжает наружу и живёт там месяцами,
       а разойтись может молча. Ровно так протух скриншот тарифов (11.08.2026),
       где слайд показывал цены до подорожания.

       Сторож привязывает тексты к PLANS: поменяли цену — тексты обязаны
       поменяться в том же коммите. */
    const code = readSrc("app.js");
    /* Наружу называют ЦЕНУ ВХОДА — самый дешёвый месячный тариф (с 21.09.2026
       это «Старт»), а не цену среднего. Берём её из PLANS тем же способом, что
       и приложение: минимальная цена среди месячных платных. */
    const месячные = [...code.matchAll(/\{\s*id:\s*"\w+",\s*tier:\s*"\w+",[^}]*price:\s*(\d+)[^}]*months:\s*1\b/g)]
      .map((m) => Number(m[1])).filter((x) => x > 0);
    const price = месячные.length ? String(Math.min(...месячные)) : "";
    assert(price, "не нашёл месячные цены в PLANS");

    /* Комментарии вырезаем: сторож про ТЕКСТЫ, которые уходят наружу, а в
       пояснениях цены других тарифов упоминаются законно. 12.09.2026 он упал на
       комментарии «год — 490 ₽/мес» рядом со счётом MRR — тот комментарий прав,
       а сторож смотрел не туда. Оговорка про «/*» после буквы — как в соседних
       сторожах: accept="image/*" иначе съедает код. */
    const чистый = code
      .replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
      .replace(/^[ \t]*\/\/[^\n]*$/gm, "");
    const блок = чистый.slice(чистый.indexOf("const PROMO_PITCH"), чистый.indexOf("const PROMO_MILESTONES"));
    assert(блок.length > 500, "блоки PROMO_PITCH / PROMO_PROMPTS пропали");

    /* Цена в текстах — та же, что в PLANS. Число либо подставляется из
       PLAN_ENTRY_PRICE (тогда расходиться нечему — это и есть правильный
       способ), либо написано словом и обязано совпасть с ценой входа. */
    const подставляется = /\$\{PLAN_ENTRY_PRICE\}\s*₽/.test(блок);
    if (подставляется) {
      assert(/const PLAN_ENTRY_PRICE = Math\.min\([\s\S]{0,160}PLANS/.test(code),
        "PLAN_ENTRY_PRICE больше не считается из PLANS — тексты снова могут разойтись с ценой");
    }
    const цены = [...блок.matchAll(/(\d{3,5})\s*₽\s*(?:в месяц|\/мес)/g)].map(m => m[1]);
    assert(подставляется || цены.length, "в текстах продвижения не названа цена — продавать нечем");
    for (const c of цены) {
      assertEqual(c, price,
        `в тексте продвижения цена ${c} ₽, а в PLANS ${price} ₽ — наружу уйдёт неправда`);
    }

    // Длина триала: в текстах обещаем ровно то, что ставит триггер в базе.
    const дни = (readSrc("supabase/migrations/20260820000003_fix_protect_subscription_security_definer.sql")
      .match(/interval\s+'(\d+)\s+days'/) || [])[1];
    assert(дни, "не нашёл длину триала в миграции");
    const обещано = [...блок.matchAll(/(\d+)\s+дн[еяй]+\s+бесплатно/g)].map(m => m[1]);
    assert(обещано.length, "в текстах не обещан бесплатный период");
    for (const d of обещано) {
      assertEqual(d, дни, `в тексте обещано ${d} дней триала, а база даёт ${дни}`);
    }

    /* Письма уходят наружу так же, как посты, и устаревают так же молча.
       Каждая сумма в письме о конце пробного периода обязана быть ценой из
       PLANS, а цена входа — быть названной: человек приходит на витрину
       ровно за тем числом, которое прочитал в письме. */
    const письмо = readSrc("supabase/functions/welcome-sequence/index.ts");
    const блокПисьма = письмо.slice(письмо.indexOf("Завтра заканчивается пробный"), письмо.indexOf("Deno.serve"));
    const ценыПлана = new Set([...code.matchAll(/price:\s*(\d+)/g)].map((m) => m[1]));
    const вПисьме = [...блокПисьма.matchAll(/(\d{3,5})\s*₽/g)].map((m) => m[1]);
    assert(вПисьме.length, "письмо о конце пробного периода не называет цену");
    for (const c of вПисьме) {
      assert(ценыПлана.has(c), `в письме цена ${c} ₽, которой нет ни в одном тарифе PLANS`);
    }
    assert(вПисьме.includes(price), `письмо не называет цену входа ${price} ₽ — человек придёт на витрину за другой суммой`);

    // id промптов уникальны — иначе «Копировать» отдаст не тот текст.
    const ids = [...блок.matchAll(/^\s*id:\s*"([\w-]+)"/gm)].map(m => m[1]);
    assertEqual(ids.length, new Set(ids).size, "дублируются id в текстах продвижения: " + ids.join(", "));
  });

  await test("касса не выставляет счёт на ноль по промокоду 100%", () => {
    /* Схема разрешает промокод на 100% (CHECK BETWEEN 1 AND 100), и это
       осмысленно — «бесплатно амбассадору». Но счёт на ноль ЮKassa отклоняет, и
       до 04.09.2026 человек получал невнятное «Ошибка платёжной системы: {...}»:
       отказ приходил от чужого сервиса, и связать его с промокодом было нельзя.

       Сторож на ИСХОДНИК, а не на поведение: Deno в офлайновом прогоне не
       поднять, а проверка стоит ровно перед вызовом кассы, и её удаление вернёт
       ту же невнятицу. */
    const ef = readSrc("supabase/functions/create-payment/index.ts");
    const i = ef.indexOf("finalAmount");
    assert(i > 0, "в кассе не найден расчёт итоговой суммы");
    const хвост = ef.slice(i, ef.indexOf("api.yookassa.ru"));
    assert(хвост.length > 0, "не найден вызов ЮKassa после расчёта суммы");
    assert(/finalAmount\s*<=\s*0/.test(хвост),
      "перед вызовом кассы нет проверки на нулевой счёт — промокод на 100% вернёт невнятную ошибку платёжной системы");
    assert(/админк|Активировать подписку/i.test(хвост),
      "проверка есть, но не говорит, ЧТО делать вместо неё — а решение принимает владелец, а не клиент");
  });

  await test("список «сделка доведена» не размножается по файлу", () => {
    /* На 04.09.2026 набор статусов «Сдано / Оплата / Завершённые / Архив» был
       написан руками в ПЯТИ местах, при том что рядом жил именованный
       `DEAL_DELIVERED`. Одна из копий уже разъехалась (у среднего чека нет
       «Архива»), и заметить это можно было только чтением всех пяти подряд.

       Ровно так на этом проекте расходились цена (витрина ↔ касса) и правила
       дедлайнов на соседних числах одной плитки. Сторож держит одно определение.

       Исключения названы поимённо, а не «первые три вхождения»: если появится
       шестое место, тест обязан упасть, а не молча пропустить его. */
    const code = readSrc("app.js").replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/[^\n]*$/gm, "");
    const РАЗРЕШЕНО = [
      "CRM_STATUSES",    // полная воронка, порядок статусов — другая сущность
      "DEAL_DELIVERED",  // канонический набор «работа доведена»
      "closedDeals",     // НАМЕРЕННО у́же: «Архив» — отменённая сделка, не продажа
    ];
    const плохо = [];
    // Любой литерал массива/множества, где рядом стоят все три статуса.
    for (const m of code.matchAll(/\[[^\]\n]*"Сдано"[^\]]*\]|\[[^\]\n]*"Завершённые"[^\]]*\]/g)) {
      const кусок = m[0];
      if (!/"Сдано"/.test(кусок) || !/"Оплата"/.test(кусок) || !/"Завершённые"/.test(кусок)) continue;
      const строка = code.slice(0, m.index).split("\n").length;
      const рядом = code.slice(Math.max(0, m.index - 160), m.index);
      if (РАЗРЕШЕНО.some(x => рядом.includes(x))) continue;
      плохо.push(`строка ${строка}: ${кусок.slice(0, 70)}`);
    }
    assert(!плохо.length,
      "набор статусов «сделка доведена» написан руками мимо DEAL_DELIVERED:\n  " + плохо.join("\n  ") +
      "\n  Используйте DEAL_DELIVERED.has(...) — иначе копии разъедутся молча.");
  });

  await test("свободный текст не уезжает в инлайновый обработчик", () => {
    /* Метка аккаунта (`admin_tag`) — свободный ввод. Если подставить её прямо в
       onclick, апостроф ломает кнопку МОЛЧА: `escapeHtml` превращает `'` в
       `&#039;`, HTML-разборщик возвращает его в `'` ДО выполнения JS, и
       `app._setAdminUsersTag('Свой'аккаунт')` становится синтаксической ошибкой.
       Ни исключения в консоли при рендере, ни визуального признака — просто
       мёртвая кнопка у того, кто ввёл апостроф.

       Поэтому в обработчик уходит ПОЗИЦИЯ в списке, а не текст. Тест держит
       именно это: аргумент не может быть строкой в кавычках. */
    /* Комментарии вырезаем: в них РАЗБИРАЕТСЯ, как именно ломается кнопка, и
       пример сломанного вызова стоит там законно — на нём тест сам себя и
       уронил при первом прогоне. Вырезаем оба вида, блочные тоже: разбор
       написан блочным. */
    // Оговорка про «/*» после буквы — см. сторож «свободный текст не попадает в
    // код обработчика»: без неё accept="image/*" съедал десятки строк кода.
    const code = readSrc("app.js")
      .replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""))
      .replace(/^[ \t]*\/\/[^\n]*$/gm, "");
    const плохо = [];
    for (const m of code.matchAll(/_setAdminUsersTag\(\s*['"`]/g)) {
      плохо.push("строка " + code.slice(0, m.index).split("\n").length);
    }
    assert(!плохо.length,
      "в _setAdminUsersTag передаётся строка, а не позиция — апостроф в метке убьёт кнопку:\n  " + плохо.join("\n  "));
  });

  await test("каналы продвижения не включают запрещённые в РФ площадки", () => {
    /* Владелец спросил про Threads. Threads — это Meta, а её деятельность в
       России признана экстремистской и запрещена; Instagram и Facebook
       заблокированы. Рынок у продукта только российский (PROMO.md), значит эти
       площадки не «канал с оговоркой», а не канал вовсе.

       Сторож нужен потому, что список каналов — заготовка в коде, и вернуть туда
       Instagram по привычке легко: он у всех на слуху как «канал по умолчанию». */
    const code = readSrc("app.js");
    // Граница — конец массива заготовки (контент-план с его PROMO_POST_STATUS
    // убран 29.09.2026 по просьбе владельца).
    const seedAt = code.indexOf("PROMO_CHANNEL_SEED");
    const seed = code.slice(seedAt, code.indexOf("];", seedAt) + 2);
    assert(seed.length > 200, "заготовка каналов PROMO_CHANNEL_SEED пропала");
    for (const запрет of ["Threads", "Instagram", "Facebook"]) {
      assert(!new RegExp(запрет, "i").test(seed),
        `«${запрет}» в списке каналов — площадка Meta, в РФ запрещена, трафика оттуда не будет`);
    }
    // И наоборот: раздел обязан объяснять ПОЧЕМУ, иначе это выглядит как забывчивость.
    const tab = code.slice(code.indexOf("function renderPromoTab"), code.indexOf("function copyPromoText"));
    assert(/экстремистск/i.test(tab),
      "раздел не объясняет, почему Meta-площадок нет в списке — без причины их вернут");
  });

  await test("версия в приложении совпадает с номером сборки в sw.js", () => {
    /* «4.3» стояло в APP_VERSION с 01.07.2026 и пережило 330 коммитов: на экране
       профиля и в сайдбаре пользователю показывали число, которое давно ничего не
       значило. Второй ручной счётчик заводить незачем — номер сборки уже есть в
       CACHE_NAME, поднимается на каждый выпуск и проверяется CI. Тест держит их
       в согласии: забыл поднять APP_BUILD — прогон красный. */
    const app = readSrc("app.js");
    const sw = readSrc("sw.js");
    const build = (app.match(/APP_BUILD\s*=\s*(\d+)/) || [])[1];
    const cache = (sw.match(/CACHE_NAME\s*=\s*"adervis-crm-v(\d+)"/) || [])[1];
    assert(build, "в app.js не найден APP_BUILD");
    assert(cache, "в sw.js не найден номер в CACHE_NAME");
    assertEqual(build, cache,
      `версия приложения (APP_BUILD=${build}) разошлась с номером сборки (sw.js v${cache}) — ` +
      "поднимите APP_BUILD вместе с CACHE_NAME");
  });

  await test("витрина не называет налоговый статус продавца", () => {
    /* Решение владельца 03.09.2026: «Самозанятый» звучит мельче продукта, в
       интерфейсе его быть не должно. Статус остаётся в ОФЕРТЕ и договоре — там
       он обязателен по закону; продавца в витрине идентифицирует ИНН.

       Проверяем только те куски, которые видит покупатель: подвал настроек и
       реквизиты в профиле. Тексты оферты и шаблона договора не трогаем. */
    const code = readSrc("app.js");
    const подвал = code.slice(code.indexOf("ADERVIS · сметы и КП для видеопродакшна"));
    assert(подвал, "подвал с реквизитами пропал");
    assert(!/Самозанят/i.test(подвал.slice(0, 400)),
      "налоговый статус вернулся в подвал приложения");
    const i = code.indexOf(">Реквизиты<");
    assert(i > 0, "блок «Реквизиты» пропал из профиля");
    assert(!/Самозанят/i.test(code.slice(i, i + 900)),
      "налоговый статус вернулся в реквизиты профиля");
    // Но в оферте он обязан остаться — иначе документ станет недействительным.
    assert(/Самозанятого\) Никитина/.test(code),
      "из оферты пропал налоговый статус — он там обязателен по закону");
  });

  await test("«Опасная зона» не обещает, что сброс останется в браузере", () => {
    /* Сброс ставит пустое состояние и зовёт save(), а save() через три секунды
       отправляет его в agency_state — облачная копия обнуляется тоже, и данные
       пропадают на всех устройствах. До 03.09.2026 экран писал «удалит все
       локальные данные приложения в браузере», а диалог — «настройки этого
       устройства»: человек мог нажать «Сбросить» ИМЕННО потому, что считал
       облако запасной копией.

       Сторож на слова, а не на поведение: если однажды сброс сделают правда
       локальным, текст придётся править вместе с ним — и тест об этом напомнит. */
    const code = readSrc("app.js");
    const i = code.indexOf("Опасная зона");
    assert(i > 0, "блок «Опасная зона» пропал из настроек");
    const блок = code.slice(i, i + 1200);
    assert(/облак/i.test(блок),
      "«Опасная зона» не предупреждает, что сброс затрёт и облачную копию");
    const j = code.indexOf("Сбросить все данные?");
    assert(j > 0, "пропал диалог подтверждения сброса");
    assert(/облак/i.test(code.slice(j, j + 600)),
      "диалог сброса не предупреждает про облако");
    assert(!/локальные данные приложения в браузере/.test(code),
      "вернулась формулировка «локальные данные в браузере» — она неправда, пока сброс идёт через save()");
  });

  await test("плюс-значок стоит только у кнопок, названных существительным", () => {
    /* Решение владельца 03.09.2026: «"+" убираем где он не нужен, это как будто
       паттерн ИИ». Правило, которое из этого вышло и которое стоит держать:

         плюс к СУЩЕСТВИТЕЛЬНОМУ — да («Своя позиция», «Свой пакет»): подпись
           называет сущность, а действие «создать» несёт как раз значок;
         плюс к ГЛАГОЛУ — нет («Добавить», «Создать промокод»): значок повторяет
           слово. Ровно за это же 31.08 убрали шаблонные «→» с кнопок-глаголов.

       Отдельный довод для карточки каталога: в ТОЙ ЖЕ точке кнопка превращается
       в счётчик «− 1 +», где плюс значит «ещё одну». Один знак в одном месте не
       может означать то украшение, то действие. */
    const code = readSrc("app.js");
    // Глаголы, после которых плюс — повтор. Список, а не «всё кроме разрешённых»:
    // подписей-существительных два десятка, и держать их перечнем значит ломать
    // прогон на каждой новой кнопке.
    const ГЛАГОЛЫ = /^(Добав|Создать|Сохран|Внести|Завести|Оформ|Написа|Загруз|Выгруз|Отправ)/i;
    const bad = [];
    /* Плюс рисуется ДВУМЯ способами, и первая версия сторожа знала только один:
       вставленный <svg> с путём плюса и общий помощник icon("plus"). Из-за этого
       мимо прошла кнопка «+ Добавить» в шапке сметы. Проверяем оба. */
    const формы = [
      /<svg[^>]*>\s*<path d="M12 5v14M5 12h14"\/>\s*<\/svg>\s*([^<\n]{0,40})/g,
      /icon\("plus"[^)]*\)\}\s*([^<\n`]{0,40})/g,
    ];
    for (const re of формы) {
      let m;
      while ((m = re.exec(code))) {
        const label = m[1].trim();
        if (!label) continue;                 // значок без подписи — иконочная кнопка, это законно
        if (!ГЛАГОЛЫ.test(label)) continue;   // существительное — плюс несёт «создать», оставляем
        bad.push("строка " + code.slice(0, m.index).split("\n").length + ": «" + label + "»");
      }
    }
    assert(!bad.length,
      "плюс-значок рядом с подписью-глаголом — подпись уже говорит это слово:\n  " + bad.join("\n  ") +
      "\n  Плюс оставляем только там, где подпись — существительное («Своя позиция», «Задача на дату»).");
  });

  await test("свободный текст не попадает в код обработчика on…=", () => {
    /* escapeHtml защищает АТРИБУТ, но не JS-строку внутри него: разборщик HTML
       возвращает &#39; в апостроф до того, как код попадёт в движок. Поэтому
       onclick="app.f('${escapeHtml(текст)}')" выглядит обезвреженным, а на деле
       мёртв при апострофе и исполняет текст-ловушку. На этом ловились трижды:
       метка аккаунта в админке (04.09), теги сделок и категория договора (11.09),
       почта в кнопке «Возврат» (11.09 — почту пишет себе сам посторонний человек,
       а жмёт суперадмин).

       Правило: в обработчик — id, позицию или ключ из закрытого набора; текст —
       в data-* и читать как this.dataset.x.

       Два перечня намеренно разной природы. Для escapeHtml — СПИСОК РАЗРЕШЁННОГО:
       именно эта форма создаёт ложное чувство безопасности, и каждое новое
       значение пусть проходит через осознанное решение. Для сырой подстановки —
       список запретных ИМЁН полей: там в основном id и константы, и держать их
       перечнем значило бы ломать прогон на каждой новой кнопке.

       Сторож выше держит один частный случай (_setAdminUsersTag), этот — весь
       класс. 04.09 частный случай закрыли, а остальные не поискали — и 11.09 их
       нашлось ещё шесть. */
    // Комментарии вырезаем, как и сторож выше: в пояснениях законно стоит пример
    // сломанного вызова. Переводы строк внутри оставляем — иначе номера строк в
    // сообщении разъедутся с файлом.
    //
    // «/*» перед буквой, кавычкой или слэшем — НЕ комментарий: accept="image/*"
    // открывал «комментарий» до ближайшего «*/», и из проверки молча выпадало
    // 18 живых обработчиков (профиль, валюта, статьи финансов). Замер 11.09:
    // с этой оговоркой из 852 обработчиков уходит ровно один — тот, что в
    // настоящем комментарии. И [ \t]*, а не \s*: \s глотал пустые строки перед
    // «//», и номера строк уезжали на 342.
    const code = readSrc("app.js")
      .replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""))
      .replace(/^[ \t]*\/\/[^\n]*$/gm, "");
    const РАЗРЕШЕНО = [
      /(^|\.)id$/, /Id$/, /^String\(a\.id\)$/,
      /^feedUrl$/,                    // адрес фида собирает приложение
      /^(ev|event)\.htmlLink$/,       // ссылка из Google Календаря
      /^status$/,                     // колонки канбана — CRM_STATUSES
      /^m\.label$/,                   // подпись месяца на графике
      /^ast$/, /^a\.subscription_plan\|\|""$/,   // статус и тариф — закрытые наборы в БД
    ];
    const ТЕКСТОВЫЕ_ПОЛЯ = /\.(name|title|email|tags?|label|text|note|notes|comment|desc|category|goodFor|author|phone|company)$/;

    /* Тело атрибута ищем посимвольно, а ${…} проходим ЦЕЛИКОМ. Первая версия брала
       /on[a-z]+="([^"]*)"/ — и обрезала обработчик на первой кавычке, даже если та
       стоит внутри выражения: onclick="app.adminRefund('${aid}','${escapeHtml(a.email||"")}')"
       кончался на a.email|| , подстановка не находилась, и сторож пропускал ровно
       самый опасный случай (почту пишет себе посторонний, а жмёт суперадмин). */
    const bodies = [];
    for (const st of code.matchAll(/\bon[a-z]+="/g)) {
      const from = st.index + st[0].length;
      let i = from, depth = 0;
      for (; i < code.length && i - from < 3000; i++) {
        const c = code[i];
        if (depth === 0) {
          if (c === '"') break;
          if (c === "$" && code[i + 1] === "{") { depth = 1; i++; }
        } else if (c === "{") depth++;
        else if (c === "}") depth--;
      }
      bodies.push({ line: code.slice(0, st.index).split("\n").length, body: code.slice(from, i) });
    }
    assert(bodies.length > 500, `нашлось всего ${bodies.length} обработчиков — разбор сломался и смотрит мимо`);

    const bad = [];
    for (const { line, body } of bodies) {
      for (const k of body.matchAll(/'\$\{escapeHtml\((.*?)\)\}'/g)) {
        const expr = k[1].trim();
        if (!РАЗРЕШЕНО.some((r) => r.test(expr))) bad.push(`строка ${line}: escapeHtml(${expr})`);
      }
      for (const k of body.matchAll(/'\$\{([^}]*)\}'/g)) {
        const expr = k[1].trim();
        if (!/^escapeHtml\(/.test(expr) && ТЕКСТОВЫЕ_ПОЛЯ.test(expr)) bad.push(`строка ${line}: \${${expr}} без всякого экранирования`);
      }
    }
    assert(!bad.length,
      "текст подставлен прямо в код обработчика — апостроф убьёт кнопку, а ловушка исполнится:\n  " +
      bad.join("\n  ") + "\n  Класть в data-* и читать через this.dataset.");
  });

  await test("новая версия берёт файлы с сервера, а не из HTTP-кэша браузера", () => {
    /* GitHub Pages отдаёт app.js с max-age=600. Без cache:"reload" установка новой
       версии складывала в свой кэш то, что браузер помнил с прошлого захода, — в
       первые 10 минут после выпуска это СТАРЫЙ app.js. Выглядело как «обновление
       не приходит»: номер версии на экране не менялся (11.09.2026). */
    const sw = readSrc("sw.js");
    const install = sw.slice(sw.indexOf('addEventListener("install"'), sw.indexOf('addEventListener("activate"'));
    assert(install.length > 50, "не нашёлся обработчик install в sw.js");
    assert(/cache:\s*["']reload["']/.test(install),
      "install кладёт в кэш файлы без cache:\"reload\" — новая версия может сохранить старый app.js из HTTP-кэша");
  });

  await test("цвета в компонентах — только токенами, #hex лишь в названных исключениях", () => {
    /* Правило CLAUDE.md §3 «новые цвета — только через переменную» держалось на
       честном слове. Аудит 03.09 нашёл четыре нарушения; прожили они до 11.09, и
       одно стояло ровно рядом с правильным соседом:
         .calc-step.on   b { color: var(--on-color); }
         .calc-step.done b { color: #fff; }
       Токен меняется в одном месте — такой #fff остаётся старым цветом и тихо
       выпадает из темы.

       Исключения — СЕМЬИ, а не строки: там белый и чёрный нужны по смыслу, а не
       по привычке. Маска (mask-image) исключена по свойству: #000 в ней — это
       непрозрачность, а не цвет. */
    const css = readSrc("style.css").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
    const СЕМЬИ = [
      /\[data-theme/,          // фон и цвета, прописанные под конкретную тему
      /select option/,         // обход Firefox/Chromium для выпадающих списков
      /\.proposal-preview/,    // превью КП — бумажный лист, белый в любой теме
      /@media print/,          // печать
    ];
    // Разбор по вложенности: для каждого объявления знаем цепочку селекторов над ним.
    const stack = [];
    let buf = "", line = 1, declLine = 1;
    const bad = [];
    for (const ch of css) {
      if (ch === "{") { stack.push(buf.trim()); buf = ""; continue; }
      if (ch === "}") { stack.pop(); buf = ""; continue; }
      if (ch === ";") {
        const d = buf.trim();
        if (/#[0-9a-fA-F]{3,8}\b/.test(d) && !/^--[\w-]+\s*:/.test(d) && !/^(-webkit-)?mask(-image)?\s*:/.test(d)) {
          const ctx = stack.join(" › ");
          if (!СЕМЬИ.some((r) => r.test(ctx))) bad.push(`строка ${declLine}: ${ctx} { ${d} }`);
        }
        buf = "";
        continue;
      }
      if (ch === "\n") line++;
      if (!buf.trim() && ch.trim()) declLine = line;
      buf += ch;
    }
    assert(!bad.length,
      "цвет записан #hex в компоненте — при смене темы или токена он останется старым:\n  " +
      bad.join("\n  ") + "\n  Взять токен из :root (--on-color, --text, --muted…) или завести новый.");
  });

  await test("нет мёртвых ссылок: поля состояния и вызовы app.*", () => {
    /* `state.items` читался в печати счёта, хотя такого поля на состоянии нет вовсе:
       ветка молча уходила в запасную, и клиент получал счёт без единой позиции. То же
       самое годом раньше сломало «Сохранить сделку». Оба раза дефект не падал и не
       логировался — чтение несуществующего поля даёт undefined, а дальше `|| []`.

       Комментарии вырезаем: в них поля упоминаются как раз при разборе таких ошибок,
       а в примерах вызовов встречается несуществующий app.setXxx. */
    const code = app
      .replace(/(?<![\w"'/])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, p1) => p1 + " ".repeat(Math.max(0, m.length - p1.length)));

    const reads = new Map();
    for (const m of code.matchAll(/\bstate\.([A-Za-z_$][\w$]*)/g)) {
      const line = code.slice(0, m.index).split("\n").length;
      if (!reads.has(m[1])) reads.set(m[1], []);
      reads.get(m[1]).push(line);
    }
    const written = new Set();
    for (const m of code.matchAll(/\bstate\.([A-Za-z_$][\w$]*)\s*(?:=[^=]|\+\+|--|\|\|=|\?\?=)/g)) written.add(m[1]);
    for (const m of code.matchAll(/\bdelete\s+state\.([A-Za-z_$][\w$]*)/g)) written.add(m[1]);
    // Поля, объявленные в литералах состояния, тоже законны.
    const declared = new Set();
    for (const fn of ["function defaultState", "function normalizeState", "function migrateState", "function _migrateStateData"]) {
      const i = code.indexOf(fn);
      if (i < 0) continue;
      for (const m of code.slice(i, i + 9000).matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)) declared.add(m[1]);
    }
    assert(reads.size > 50, "разбор состояния дал подозрительно мало полей: " + reads.size);
    const deadFields = [...reads.keys()].filter((k) => !written.has(k) && !declared.has(k)).sort();
    assert(!deadFields.length,
      "читаются поля состояния, которых никто не создаёт:\n  " +
      deadFields.map((k) => `state.${k} — строки ${reads.get(k).slice(0, 4).join(", ")}`).join("\n  "));

    // Вторая половина: разметка зовёт app.foo(), которого нет в публичном API.
    const apiStart = code.indexOf("window.app = {");
    assert(apiStart > 0, "не нашёлся публичный API window.app");
    const apiBlock = code.slice(apiStart, code.indexOf("\n      };", apiStart));
    const api = new Set();
    for (const m of apiBlock.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*[,:]/gm)) api.add(m[1]);
    assert(api.size > 300, "публичный API разобрался подозрительно мелко: " + api.size);

    const calls = new Map();
    for (const m of code.matchAll(/\bapp\.([A-Za-z_$][\w$]*)\s*\(/g)) {
      const line = code.slice(0, m.index).split("\n").length;
      if (!calls.has(m[1])) calls.set(m[1], []);
      calls.get(m[1]).push(line);
    }
    const deadCalls = [...calls.keys()].filter((k) => !api.has(k)).sort();
    assert(!deadCalls.length,
      "разметка зовёт то, чего нет в window.app (кнопка молча ничего не сделает):\n  " +
      deadCalls.map((k) => `app.${k} — строки ${calls.get(k).slice(0, 4).join(", ")}`).join("\n  "));
  });

  /* Ролик о продукте в «Тарифном плане» и «Поддержке» (01.10.2026). Сторожим
     две вещи, которые ломаются молча: видео обязано идти мимо кэша
     сервис-воркера (ответ 206 в cache.put бросает, и ролик не играет в PWA),
     а файлы ролика — лежать в репозитории и не раздуваться (их качает каждый,
     кто нажал «смотреть», с телефона в том числе). */
  await test("ролик о продукте: файлы на месте, лёгкие, и видео идёт мимо кэша SW", () => {
    const sw = readSrc("sw.js");
    const bypass = sw.indexOf("mp4|webm");
    assert(bypass > 0, "sw.js не пропускает видео мимо кэша");
    assert(bypass < sw.indexOf("const isStatic"), "пропуск видео стоит ПОСЛЕ кэширующих веток — не сработает");
    const m = app.match(/PROMO_VIDEO = \{ src: "([^"]+)", poster: "([^"]+)"/);
    assert(m, "не нашёлся PROMO_VIDEO в app.js");
    for (const rel of [m[1], m[2]]) {
      const f = path.join(REPO_ROOT, rel);
      assert(fs.existsSync(f), "нет файла ролика: " + rel);
      const mb = fs.statSync(f).size / 1048576;
      assert(mb < 8, `${rel} весит ${mb.toFixed(1)} МБ — ролик для приложения должен быть легче 8 МБ`);
    }
    assert((app.match(/promoVideoHtml\("(plans|support)"\)/g) || []).length === 2, "ролик должен стоять в «Тарифном плане» и в «Поддержке»");
    // любой файл из media/, на который ссылается приложение, на месте (08.10.2026 снимок
    // сметы на лендинге заменён живой петлёй — старый файл убран, ссылка не должна остаться)
    const refs = [...new Set(app.match(/media\/[\w.-]+\.(mp4|webm|webp|jpg|png)/g) || [])];
    for (const rel of refs) assert(fs.existsSync(path.join(REPO_ROOT, rel)), "app.js ссылается на несуществующий файл: " + rel);
    const loop = path.join(REPO_ROOT, "media/lp-loop.mp4");
    assert(fs.existsSync(loop) && fs.statSync(loop).size < 1048576, "живая петля лендинга отсутствует или тяжелее 1 МБ — она грузится на первом экране");
    // видеоинструкции (12.10.2026): три ролика с обложками, каждый легче 6 МБ. Это обучение, а не
    // справочник (владелец: «не в базе знаний»): «Помощь и обучение» в «Поддержке» + ссылки из шагов
    // «Начала работы»; на странице — только обложки, видео грузится окном по нажатию
    const howto = [...app.matchAll(/src: "(media\/howto-[\w-]+\.mp4)", poster: "(media\/howto-[\w-]+\.jpg)"/g)];
    assert(howto.length === 3, "в HOWTO_VIDEOS должно быть три инструкции, нашлось " + howto.length);
    for (const [, vid] of howto) {
      const mb = fs.statSync(path.join(REPO_ROOT, vid)).size / 1048576;
      assert(mb < 6, `${vid} весит ${mb.toFixed(1)} МБ — инструкция для приложения должна быть легче 6 МБ`);
    }
    const fnBody = (name) => { const i = app.indexOf("function " + name + "("); return i < 0 ? "" : app.slice(i, app.indexOf("\n      }\n", i)); };
    assert(/\$\{howtoVideosHtml\(\)\}/.test(fnBody("renderSupport")), "видеоинструкции должны стоять в «Поддержке» (howtoVideosHtml в renderSupport)");
    assert(!/<video/.test(fnBody("howtoVideosHtml")), "в списке инструкций — только обложки: <video> на странице тянул бы 3–4 МБ на ролик");
    assert((fnBody("renderOnboardingChecklist").match(/video: \d/g) || []).length === 3 && /app\.openHowtoVideo\(/.test(fnBody("renderOnboardingChecklist")),
      "у каждого шага «Начала работы» должна быть ссылка на видеоинструкцию");
    assert(!/HOWTO_VIDEOS/.test(fnBody("renderKnowledge")), "видеоинструкции — не в «Базе знаний» (решение владельца 12.10)");
  });
};
