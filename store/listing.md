# Публикация ZipBug в Chrome Web Store

## Порядок действий

1. Разместите `privacy-policy.html` по публичной ссылке. Копия для GitHub Pages: `../zipbug-privacy/index.html`; при изменении политики обновляйте оба файла.
2. Зарегистрируйтесь в [Developer Dashboard](https://chrome.google.com/webstore/devconsole). Регистрация платная, взнос разовый. Email аккаунта разработчика потом сменить нельзя.
3. Загрузите `release/zipbug-1.3.1.zip` (создаётся командой `npm run package`).
4. Заполните Store listing, Privacy и инструкцию для проверяющих текстами ниже.
5. Отправьте на проверку.

## Store listing

- Категория: Developer Tools
- Язык по умолчанию: English, дополнительно Russian
- Название и краткое описание берутся из пакета: `public/_locales/*/messages.json`
- Иконка: `dist/icons/128.png`
- Снимки: `images/en-1.png` … `en-3.png`, для русского `ru-1.png` … `ru-3.png`
- Small promo tile: `images/promo-440x280.png`

### Description (English)

Bug report in one ZIP file. No sign-up and no servers: the report is saved only to your computer, and recognized passwords and tokens are masked.

ZipBug turns a bug on a web page into a file that a developer can work with right away.

Choose what goes into the report:
• screenshot of the visible page, including the moment an error happened
• URL, screen size and browser
• what was clicked and which fields were changed, without the text typed
• console errors and warnings
• network requests, with the data sent and the server response for failed ones
• a full HAR with API responses, on by default, or only API requests without styles, fonts, images and scripts
• page HTML and applied styles
• localStorage and cookies

How it works
1. Open ZipBug and tick what you need. Your choice is remembered.
2. Click “Start recording”, reproduce the bug and click “Done, download” on the panel. The page reloads when recording starts.
3. Send the archive to whoever will fix the bug. They start with report.html, which opens in any browser, even offline.

To report an error that has already happened, turn on “Record this site” in advance for the sites you test and untick “Full HAR with responses”. Then “Download ZIP” saves a report right away, with the actions, errors and failed requests from before you clicked. Chrome shows a debugging banner while a full recording is running.

Privacy
ZipBug has no servers, accounts or analytics. Reports are saved only to your computer. Recognized passwords and tokens are replaced with *** by default, and emails, logins and phone numbers are shown only in part, like am***@gmail.com. Form fields with passwords and personal data are covered in screenshots, but other text in them is not. Recognition is not perfect, so check the archive before sharing it.

### Описание (Русский)

Баг-репорт в одном ZIP-файле. Без регистрации и серверов: отчёт сохраняется только на ваш компьютер, а распознанные пароли и токены скрываются.

ZipBug превращает ошибку на веб-странице в файл, с которым разработчик может сразу работать.

Выберите, что войдёт в отчёт:
• скриншот видимой части страницы, в том числе в момент ошибки
• адрес, размер экрана и браузер
• что нажато и какие поля изменены, без введённого текста
• ошибки и предупреждения консоли
• сетевые запросы, а для упавших ещё отправленные данные и ответ сервера
• полный HAR с ответами API, включён по умолчанию, или только запросы к API без стилей, шрифтов, картинок и скриптов
• HTML страницы и применённые стили
• localStorage и cookies

Как это работает
1. Откройте ZipBug и отметьте нужное. Выбор запоминается.
2. Нажмите «Начать запись», повторите ошибку и нажмите «Готово, скачать» на панели. В начале записи страница перезагрузится.
3. Передайте архив тому, кто будет исправлять ошибку. Начать удобно с файла report.html: он открывается в любом браузере, даже без интернета.

Чтобы сообщить об ошибке, которая уже случилась, заранее включите «Запись на сайте» там, где тестируете, и снимите галочку «Полный HAR с ответами». Тогда «Скачать ZIP» сразу сохранит отчёт с действиями, ошибками и упавшими запросами, которые были до нажатия. Во время полной записи Chrome показывает плашку об отладке.

Приватность
У ZipBug нет серверов, аккаунтов и аналитики. Отчёты сохраняются только на ваш компьютер. Распознанные пароли и токены по умолчанию заменяются на ***, а email, логины и телефоны видны только частично, например am***@gmail.com. На скриншотах закрываются поля с паролями и личными данными, но не остальной текст. Распознавание не идеально, поэтому проверяйте архив перед отправкой.

## Privacy

### Single purpose

ZipBug creates a bug report for the current web page and saves it to the user's computer as a ZIP file.

### Permission justifications

| Permission | Justification |
|---|---|
| activeTab | Takes the screenshot and reads the page the user is reporting, only after the user invokes ZipBug on that tab. On sites where the user turned recording on, it also allows a screenshot when an error happens in that tab; it stays in session memory until the user creates a report. |
| scripting | Reads page HTML, styles and environment for the report, shows the recording panel, covers form fields with passwords and personal data while a screenshot is taken, and, on sites the user has enabled, registers the recorder of console errors, user actions (clicked element and changed field, never the typed text) and failed fetch/XHR requests. |
| storage | Keeps the user's report settings and the first installation date, and keeps recent errors, actions, requests and screenshots of errors in session memory for enabled sites. |
| webRequest | Lists request URLs, headers, statuses and timing for the report's network log on sites the user has enabled, and the submitted data of form requests that failed. Requests are only observed, never blocked or changed. |
| downloads | Saves the finished ZIP file to the user's computer. |
| offscreen | Creates a blob URL for the ZIP file, because service workers cannot call URL.createObjectURL. |
| contextMenus | Adds the "Create bug report" item to the page context menu. |
| cookies | Includes the current page's cookies in the report when the user ticks that option. The option is off by default and values are hidden by default. |
| debugger | Records a full HAR with response bodies, which no other extension API provides outside DevTools, together with user actions and screenshots of errors during that recording. The "Full HAR" option is on by default and can be turned off. The debugger is attached only after the user starts a recording (the "Start recording" button, the shortcut or the context menu item), for one tab, and detached when the recording ends (10 minutes at most). |
| Host permissions (optional) | Requested one site at a time when the user turns on "Record this site", so that actions, errors and failed requests from before the click can be reported. No host access is granted at install. |

### Remote code

No. All code is included in the package.

### Data usage

Google требует раскрывать данные, даже если они обрабатываются только локально. Отметьте:

- Personally identifiable information
- Authentication information
- Web history (адреса страниц и запросов)
- User activity (нажатия и изменённые поля, без введённого текста)
- Website content

Остальные типы целенаправленно не собираются. Подтвердите все три заявления: данные не продаются, не используются не по назначению и не используются для оценки кредитоспособности.

### Privacy policy URL

Ссылка на размещённый `privacy-policy.html`.

## Test instructions

No account is needed.

1. Open any http(s) page, click the ZipBug icon and accept the data notice.
2. Untick "Full HAR with responses" (it is on by default) and click "Download ZIP". A ZIP with report.html, screenshot.png, environment.json, console.json, steps.json and network.har is saved.
3. Turn on "Record this site", allow access and reload the page. Run console.error("test") in the page's console, then download again: the error is in console.json. Clicks made on the page are in steps.json. Open report.html to see everything in order.
4. Tick "Full HAR with responses" and click "Start recording". The page reloads, Chrome shows the debugging banner and a panel appears at the bottom. Click "Done, download". This is the only use of the debugger permission.
