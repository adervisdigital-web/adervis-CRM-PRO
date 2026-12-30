#!/usr/bin/env bash
# Собирает папку сайта для GitHub Pages: только публичные файлы, код сжат.
#
# Зачем: половина app.js — комментарии. Для работы над кодом они нужны, а телефону
# клиента нет: первая загрузка была 943 КБ (gzip), стала около 490. Имена функций и
# переменных НЕ сокращаем: разметка зовёт app.*, а в журнале ошибок должны быть
# настоящие имена.
#
#   bash .github/build-site.sh _site
#
# Файлы называются так же, как в репозитории: index.html, sw.js и тесты про сжатие не знают.
set -euo pipefail
OUT="${1:-_site}"
ESBUILD="esbuild@0.25.11"

rm -rf "$OUT"
mkdir -p "$OUT"
# Белый список: миграции, функции Supabase, тесты и заметки на сайт не едут.
cp index.html manifest.json robots.txt sitemap.xml CNAME favicon.ico logo-icon.svg \
   apple-touch-icon.png icon-*.png LICENSE \
   app.js news.js sw.js sw-register.js metrika.js theme-init.js style.css "$OUT"/
cp -r fonts media onboarding promo vendor "$OUT"/
touch "$OUT/.nojekyll"

# target es2021: без него esbuild вправе заменить конструкции на более новые, чем
# умеет браузер клиента. charset utf8: иначе кириллица превращается в \u043A и файл растёт.
npx --yes "$ESBUILD" app.js --minify-whitespace --minify-syntax --target=es2021 --charset=utf8 --legal-comments=none --log-level=warning --outfile="$OUT/app.js" --allow-overwrite
npx --yes "$ESBUILD" news.js --minify-whitespace --target=es2021 --charset=utf8 --legal-comments=none --log-level=warning --outfile="$OUT/news.js" --allow-overwrite
# У стилей снимаем только пробелы и комментарии: правила и их порядок остаются как есть.
npx --yes "$ESBUILD" style.css --minify-whitespace --charset=utf8 --legal-comments=none --log-level=error --outfile="$OUT/style.css" --allow-overwrite

# Сторожа: лучше не выложить, чем выложить пустое или чужую сборку.
node --check "$OUT/app.js"
node --check "$OUT/news.js"
# Номер берём из исходника: в сжатом файле константа подставлена прямо в текст «4.511».
build=$(grep -oE 'const APP_BUILD = [0-9]+' app.js | grep -oE '[0-9]+' | head -1)
cache=$(grep -oE 'adervis-crm-v[0-9]+' "$OUT/sw.js" | grep -oE '[0-9]+$' | head -1)
[ -n "$build" ] && [ "$build" = "$cache" ] || { echo "APP_BUILD ($build) и CACHE_NAME ($cache) разошлись"; exit 1; }
[ "$(wc -c < "$OUT/app.js")" -gt 1000000 ] || { echo "app.js подозрительно мал"; exit 1; }
[ "$(wc -c < "$OUT/style.css")" -gt 200000 ] || { echo "style.css подозрительно мал"; exit 1; }
grep -qF "4.$build" "$OUT/app.js" || { echo "в сжатом app.js нет номера сборки $build"; exit 1; }
grep -q 'window.app *=' "$OUT/app.js" || { echo "в app.js нет window.app"; exit 1; }
echo "Сборка $build: app.js $(gzip -c "$OUT/app.js" | wc -c) байт gzip, style.css $(gzip -c "$OUT/style.css" | wc -c) байт gzip"
