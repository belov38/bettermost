# Bettermost

![Знак, вордмарк, системные иконки и палитра Bettermost](preview.png)

Две смещённые реплики образуют знак Bettermost. Верхняя задаёт направление, нижняя добавляет хвост сообщения. Мотив повторяется в промографике в виде трёх карточек для чата, звонков и ИИ-агентов. Вордмарк содержит векторные контуры букв и отрисовывается без установленного шрифта.

## Цвета

| Цвет | Значение | Применение |
| --- | --- | --- |
| Deep indigo | `#1E1B4B` | Плашки иконок, боковая панель, вордмарк на светлом фоне |
| Electric mint | `#2EF2C5` | Верхняя реплика на тёмном фоне, активный канал |
| Soft iris | `#BAABFF` | Нижняя реплика на тёмном фоне, вторичный акцент |
| Action teal | `#006658` | Действия и семантический зелёный на светлом фоне |
| Cloud | `#F8F6FC` | Основная светлая поверхность |
| Night | `#15112E` | Фон тёмной заставки, панели рабочих пространств |

На светлом фоне знак использует Action teal и фиолетовый `#6347A5`. На тёмном — Electric mint и Soft iris. Рядом со знаком оставляйте свободное поле примерно в четверть высоты видимого знака. Используйте полноцветный знак от 24 px. Для 16 px и системного перекрашивания используйте подготовленные растры и одноцветные маски.

Светлая палитра использует сохранённый ключ `denim`, тёмная — `onyx`. Веб и мобильный клиент по этим ключам загружают актуальные цвета. Desktop использует те же токены для своей оболочки. Клиенты продолжают читать пользовательские темы с сервера. Calls получает палитру из хоста, а его иконка использует мотив звуковой волны.

## Графические слоты

| Поверхность | Исходники и выходы |
| --- | --- |
| Веб и письма | `webapp/channels/src/images/favicon/` содержит ICO, SVG, PNG, обычные PWA 192/512, maskable 512 и Apple Touch 57–180 px. Манифест собирается в Webpack. `logo.svg`, `logo*.png` и `logo_email_*.png` обслуживают веб, страницы входа, серверные уведомления и письма. В React знак подключён к шапке, About, системным сообщениям и меткам. |
| Веб-иллюстрации | `images/deep-linking/`, анимация настройки темы, брендовый эмодзи и индикаторы кластера. Первичный экран загрузки получает SVG из генератора. |
| Desktop | `desktop/src/assets/` содержит ICNS, многокадровый ICO, Linux PNG 16–512 px, иконку уведомлений и три состояния трея. macOS использует чёрные маски Template в 1×/2× и автоматически подбирает цвет под меню. DMG использует фирменный фон, MSI — баннер и фон мастера. |
| iOS | `mobile/ios/Mattermost/Images.xcassets/` содержит полный набор iPhone/iPad/App Store и варианты заставки. `NotificationService` содержит совпадающую иконку. Системное меню Share берёт иконку основного приложения, а интерфейс `MattermostShare` читает свою палитру из каталога `ThemeColors`. CallKit использует одноцветный силуэт. [Документация Apple о расширениях](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/ExtensionCreation.html) |
| Android | `mobile/android/app/src/main/res/` содержит 5 плотностей для обычного и круглого launcher icon, адаптивные foreground/background, monochrome и белую маску уведомления. Есть варианты заставки до Android 12 и для системного SplashScreen на Android 12+. [Документация Android по адаптивным значкам](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive) |
| Мобильные релизы | Копии в `mobile/assets/base/release/` используются при сборке Fastlane с заменой графики. Метаданные Google Play используют `mobile/fastlane/metadata/android/en-US/images/`. |
| Сервер и Calls | Шаблоны писем используют графику из веб-сборки по действующим URL. Значок бота в `server/channels/app/users/` совпадает с резервным значком веб-клиента. `plugins/calls/server/assets/` содержит самостоятельную иконку Calls в SVG и PNG. |

## Материалы для сторов

| Файл | Формат |
| --- | --- |
| [App Store icon](store/app-store-icon-1024.png) | 1024×1024, sRGB PNG, RGB без альфа-канала |
| [Google Play icon](store/google-play-icon-512.png) | 512×512, sRGB PNG, 32-битный RGBA, меньше 1024 КБ |
| [Google Play Feature Graphic](store/google-play-feature-1024x500.png) | 1024×500, sRGB PNG, RGB без альфа-канала |
| [Лист фирменного стиля](preview.png) | 1440×980, sRGB PNG |

Иконки для магазинов занимают весь квадрат. Маску и скругление применяет платформа. [Apple App Store Connect](https://developer.apple.com/help/app-store-connect/manage-app-information/add-an-app-icon/) · [Google Play Console](https://support.google.com/googleplay/android-developer/answer/9866151?hl=en)

## Воспроизведение

Исходники находятся в [`tools/brand-assets/svg/`](../tools/brand-assets/svg/). `mark.svg` задаёт геометрию знака, `wordmark.svg` — контуры букв, а `tile.svg` — фон квадратной иконки. Остальные SVG содержат композиции для промографики, установщиков и иллюстраций. Генератор подставляет общие элементы в шаблоны и обновляет графику, потребляемую сборками.

Установите Python 3.9+ и системную библиотеку Cairo. На macOS доступен `brew install cairo`, на Debian/Ubuntu — пакет `libcairo2`. Для Homebrew, если Cairo отсутствует в системном пути поиска библиотек, выполните `export DYLD_FALLBACK_LIBRARY_PATH="$(brew --prefix)/lib"` перед командами ниже.

```sh
python3 -m venv "${TMPDIR:-/tmp}/bettermost-brand-venv"
. "${TMPDIR:-/tmp}/bettermost-brand-venv/bin/activate"
python -m pip install -r tools/brand-assets/requirements.txt
python tools/brand-assets/generate.py
```

```sh
python tools/brand-assets/generate.py --check
python tools/brand-assets/verify.py
```

`--check` сравнивает сгенерированные байты с рабочим деревом. При сравнении результатов между ОС используйте одинаковые версии Cairo и библиотек кодирования. `verify.py` проверяет размеры, sRGB, альфа-каналы, безопасные зоны адаптивных иконок, кадры ICO/ICNS и совпадение App Store icon с основным каталогом iOS.

## Аудит

Искались файлы PNG, SVG, ICO, ICNS и другие растровые форматы в вебе, Desktop, Mobile, сервере и Calls. Проверены также векторные пути в UI и обращения к фирменному глифу. Знак обнаружился в фавиконах, эмодзи, уведомлениях, аватарах системы, индикаторах кластера, анимациях загрузки, системных иконках и туре по настройкам. Продуктовые места подключения перечислены выше. В названиях файлов, текстовых идентификаторах, тестовых скриншотах и исторической документации возможны ссылки на исходный проект. Иконки сторонних провайдеров входа и операционных систем сохраняют их собственную айдентику.
