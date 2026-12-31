import { afterEach, describe, expect, it } from 'vitest';
import { canUse, firstInstall } from '../../src/core/access';
import { addPageRequests, fillConsoleGaps, fillNetworkGaps, parsePageRequest } from '../../src/core/gaps';
import { buildHar, isFailed, mergeResources } from '../../src/core/har';
import { isPersonalField, type FieldInfo } from '../../src/core/fields';
import { maskStepNames } from '../../src/core/names';
import { addShot, fitShots } from '../../src/core/shots';
import type { Shot } from '../../src/core/types';
import { addConsole, addFailedRequest, addStep, emptyJournal, fitJournals, journalSize, LIMITS, parseConsoleEvent, parseStep } from '../../src/core/journal';
import { pickLanguage, setLanguage, t } from '../../src/core/i18n';
import { HIDDEN, maskDeep, maskText } from '../../src/core/mask';
import { VIEW_LIMITS, type ViewerData } from '../../src/core/html';
import { buildReport, reportName, type ReportInput } from '../../src/core/report';
import { DEFAULT_SETTINGS, type NetEntry } from '../../src/core/types';

const net = (over: Partial<NetEntry> = {}): NetEntry => ({
  id: '1', url: 'https://a.test/x', method: 'GET', type: 'xhr', start: 1000, end: 1250,
  status: 200, requestHeaders: [], responseHeaders: [], ...over,
});

it('полный HAR включён по умолчанию', () => expect(DEFAULT_SETTINGS.fullHar).toBe(true));

describe('доступ', () => {
  const now = new Date('2027-01-01T00:00:00.000Z');

  it('сейчас всё доступно', async () => {
    expect(await canUse('report')).toBe(true);
    expect(await canUse('fullHar')).toBe(true);
  });

  it('запоминает первую установку и не меняет её при обновлении', () => {
    const first = firstInstall(undefined, undefined, '1.0.0', now);
    expect(first).toEqual({ installedAt: now.toISOString(), firstVersion: '1.0.0' });
    expect(firstInstall(first, undefined, '2.0.0', new Date())).toBe(first);
  });

  it('для уже стоявшего расширения берёт дату согласия', () => {
    expect(firstInstall(undefined, '2026-12-25T10:00:00.000Z', '1.0.0', now).installedAt).toBe('2026-12-25T10:00:00.000Z');
    expect(firstInstall(undefined, 'мусор', '1.0.0', now).installedAt).toBe(now.toISOString());
  });
});

describe('язык', () => {
  afterEach(() => setLanguage('en'));

  it.each([['ru', 'ru'], ['ru-RU', 'ru'], ['en-US', 'en'], ['uz', 'en'], ['uk', 'en'], ['rup', 'en'], [undefined, 'en']])(
    'для Chrome на %s выбирает %s', (ui, expected) => expect(pickLanguage(ui)).toBe(expected));

  it('подставляет значения', () => {
    expect(t('panelErrors', { n: 3 })).toBe('Errors: 3');
    setLanguage('ru');
    expect(t('panelErrors', { n: 3 })).toBe('Ошибок: 3');
  });
});

describe('маскирование', () => {
  it.each([
    'https://a.test/?access_token=S3CRET&x=1',
    'https://a.test/#id_token=S3CRET',
    '{"password":"S3CRET"}',
    '{"password": "S3CRET\\"S3CRET"}',
    '"{\\"refreshToken\\":\\"S3CRET\\"}"',
    'Authorization: Bearer S3CRETvalue',
    'eyJhbGciOiJIUzI1.S3CRET.S3CRET',
    '<div data-api-key="S3CRET">',
    'password=S3CRET',
    '<input value="S3CRET" type="password">',
    '<meta name="csrf-token" content="S3CRET">',
    "init({token: 'S3CRET'})",
    '{"login":"S3CRET","ok":true}',
    '{"user_name": "S3CRET"}',
    'email=S3CRET%40mail.com&x=1',
    'Привет, S3CRET@example.com!',
    '{"refreshTokens":["S3CRET","S3CRET"]}',
    '{"body":"{\\"login\\":\\"S3CRET\\"}"}',
    'mutation { login(password: \\"S3CRET\\") }',
    '{"password":"S3CRET и обрезано',
    'password: S3CRET12',
    'https://S3CRET:S3CRET@a.test/',
    'https://a.test/cb?code=S3CRETS3CRETS3CRET',
    'https://a.test/reset-password/S3CRETS3CRETS3CRET',
    'Content-Disposition: form-data; name="password"\r\n\r\nS3CRET\r\n--b--',
    '<input name="field1" value="S3CRET">',
    "<input value='a>S3CRET' type=text>",
    '<textarea name="t">S3CRET</textarea>',
    'key sk_live_S3CRETS3CRETS3CRET',
  ])('скрывает %s', (input) => {
    const out = maskText(input);
    expect(out).not.toContain('S3CRET');
    expect(out).toContain(HIDDEN);
  });

  it.each([
    'TypeError: x is not a function at https://a.test/app.js?v=12:3:4',
    '{"code":42,"message":"Not found","microphone":"on","author":"Иван"}',
    '<img src="logo@2x.png"><script src="https://cdn.test/react@18.3.1/index.js">',
    'if (token === undefined) return; const f = (session) => session',
    '<input type="submit" value="Войти"><meta name="viewport" content="width=device-width">',
    'https://a.test/?code=404&page=2',
  ])('не трогает %s', (plain) => expect(maskText(plain)).toBe(plain));

  it.each([
    ['{"email":"amina@gmail.com"}', '{"email":"am***@gmail.com"}'],
    ['Пишите на amina.k@gmail.com!', 'Пишите на am***@gmail.com!'],
    ['{"email":"ab@gmail.com"}', '{"email":"***@gmail.com"}'],
    ['login=amina.k&x=1', 'login=am***&x=1'],
    ['{"login":"amina@mail.ru"}', '{"login":"am***@mail.ru"}'],
    ['{"username":"anna"}', '{"username":"***"}'],
    ['{"phone":"+998 90 123-45-67"}', '{"phone":"***67"}'],
    ['{"phone":998901234567}', '{"phone":"***67"}'],
    ['{"cardNumber":"4242 4242 4242 4242"}', '{"cardNumber":"***4242"}'],
    ['{"passport":"AB1234567"}', '{"passport":"***67"}'],
    ['{"firstName":"Амина","last_name":"Каримова"}', '{"firstName":"Ам***","last_name":"Ка***"}'],
    ['firstName=%D0%90%D0%BC%D0%B8&y=2', 'firstName=***&y=2'],
    ['{"address":"Ташкент, Навои 5","birthDate":"1990-01-02"}', '{"address":"***","birthDate":"***"}'],
    ['{"password":"amina12345","cvv":123}', '{"password":"***","cvv":"***"}'],
    ['{"name":"Чайник","ipAddress":"10.0.0.1","hostname":"a.test"}', '{"name":"Чайник","ipAddress":"10.***","hostname":"a.test"}'],
  ])('показывает часть личных данных: %s', (input, expected) => {
    expect(maskText(input)).toBe(expected);
    expect(maskText(expected)).toBe(expected);
  });

  it('одинаково маскирует структуру и текст', () => {
    const source = { email: 'amina@gmail.com', phone: 998901234567, firstName: 'Амина', name: 'Чайник', password: 'a***b' };
    const masked = { email: 'am***@gmail.com', phone: '***67', firstName: 'Ам***', name: 'Чайник', password: '***' };
    expect(maskDeep(source)).toEqual(masked);
    expect(maskDeep(masked)).toEqual(masked);
  });

  it('не портит двоичные данные в base64', () => {
    const content = { encoding: 'base64', text: 'token=AAAA' };
    expect(maskDeep(content)).toEqual(content);
  });

  it.each(['session'.repeat(100_000), '"token":'.repeat(50_000), '\\'.repeat(100_000), 'a.'.repeat(200_000), '<input '.repeat(20_000)])(
    'не зависает на враждебной строке %#', (hostile) => {
      const started = performance.now();
      maskText(hostile);
      expect(performance.now() - started).toBeLessThan(1000);
    });

  it('скрывает заголовки и числа под секретным именем', () => {
    const out = maskDeep({ headers: [{ name: 'Cookie', value: 'a=S3' }, { name: 'Accept', value: '*/*' }], pwd: 1234 });
    expect(out.headers).toEqual([{ name: 'Cookie', value: HIDDEN }, { name: 'Accept', value: '*/*' }]);
    expect(out.pwd).toBe(HIDDEN);
  });
});

describe('поля на снимке', () => {
  const personal = (over: Partial<FieldInfo>) => isPersonalField({ type: 'text', autocomplete: '', hints: [], value: 'x1', ...over });
  it.each<[string, Partial<FieldInfo>]>([
    ['пароль', { type: 'password' }], ['email', { type: 'email' }], ['автозаполнение', { autocomplete: 'section-a cc-number' }],
    ['имя поля', { hints: ['user_password'] }], ['показанный пароль', { hints: ['', 'v-2', 'Пароль'] }], ['ФИО', { hints: ['', '', 'ФИО *'] }],
    ['First name', { hints: ['', '', 'First name'] }], ['Name', { hints: ['', '', 'Name'] }], ['адрес', { hints: ['', '', 'Адрес доставки'] }],
    ['почта в значении', { value: 'a.b@mail.com' }], ['телефон в значении', { value: '+998 90 123-45-67' }], ['карта', { value: '4242 4242 4242 4242' }],
  ])('закрывает: %s', (_n, over) => expect(personal(over)).toBe(true));
  it.each<[string, Partial<FieldInfo>]>([
    ['пустой пароль', { type: 'password', value: '' }], ['поиск', { hints: ['q', 'search', 'Поиск'] }], ['промокод', { hints: ['promo', '', 'Промокод'] }],
    ['название товара', { hints: ['name', 'name', 'Название товара'] }], ['штрихкод', { value: '4601234567890' }], ['флажок', { type: 'checkbox', hints: ['email'] }],
  ])('не закрывает: %s', (_n, over) => expect(personal(over)).toBe(false));
});

describe('имена в действиях', () => {
  const masked = (name: string, body?: string) =>
    maskStepNames([{ time: 1, kind: 'click', name, selector: '', page: '' }], [net({ body })])[0].name;

  it.each([
    ['ИФ И. Фамилия', '***'], ['И. И. Иванов', '***'], ['Иванов И.И.', '***'], ['Меню А. Каримова', '***'], ['Иванов И. Профиль', '***'], ['Открыть чат А. Каримова', 'Открыть чат ***'],
    ['ИИ Иван Иванов', '***'], ['JD John Doe', '***'],
    ['Войти в систему', 'Войти в систему'], ['Омни ID', 'Омни ID'], ['УМ У меня всё работает', 'УМ У меня всё работает'],
    ['Оплатить 1.5 USD', 'Оплатить 1.5 USD'], ['Личный кабинет - omniom', 'Личный кабинет - omniom'],
  ])('%s', (from, to) => expect(masked(from)).toBe(to));

  it('displayName: скрывает людей, но не списки и компоненты', () => {
    expect(maskText('{"displayName":"Иван Иванов","x":1}')).toBe('{"displayName":"Ив***","x":1}');
    expect(maskDeep({ userDisplayName: 'John Doe', displayName: 'Button' })).toEqual({ userDisplayName: 'Jo***', displayName: 'Button' });
    expect(maskText(maskText('{"displayName":"John Doe"}'))).toBe('{"displayName":"Jo***"}');
    expect(masked('Карточка John Doe', '{"value":[{"displayName":"John Doe","mail":"j@a.test"}]}')).toBe('Карточка ***');
    expect(masked('Site Pages', '{"value":[{"displayName":"Site Pages","id":"1"}]}')).toBe('Site Pages');
  });

  it('узнаёт имя из ответа сервера', () => {
    expect(masked('Амина Каримова', '{"full_name":"Каримова Амина"}')).toBe('***');
    expect(masked('Профиль: Амина', '{"firstName":"\\u0410\\u043c\\u0438\\u043d\\u0430"}')).toBe('Профиль: ***');
    expect(masked('Чайник', '{"name":"Чайник"}')).toBe('Чайник');
  });
});

describe('внутренние адреса', () => {
  it.each([
    ['http://10.1.2.3:8080/api', 'http://10.***:8080/api'],
    ['x-forwarded-for: 192.168.0.7, 8.8.8.8', 'x-forwarded-for: 192.168.***, 8.8.8.8'],
    ['172.16.0.1 172.32.0.1 100.64.0.1', '172.16.*** 172.32.0.1 100.64.***'],
    ['http://[fd00::12]:80/', 'http://***:80/'],
    ['https://api.prod.svc.cluster.local/v1', 'https://***.local/v1'],
    ['https://pay.internal.acme.com/v1', 'https://***.acme.com/v1'],
    ['https://cards-api.corp:8443/v1', 'https://***.corp:8443/v1'],
    ['http://backend:8080/x', 'http://***:8080/x'],
    ['/go?to=http%3A%2F%2Fapi.corp.internal%2Fx%2F10.0.0.5', '/go?to=http%3A%2F%2F***.internal%2Fx%2F10.***'],
    ['{"url":"http:\\/\\/db.internal\\/x","h":"db.internal"}', '{"url":"http:\\/\\/***.internal\\/x","h":"***.internal"}'],
    ['getaddrinfo ENOTFOUND db.internal', 'getaddrinfo ENOTFOUND ***.internal'],
    ['connect ECONNREFUSED 10.0.0.5:5432', 'connect ECONNREFUSED 10.***:5432'],
  ])('%s', (from, to) => {
    expect(maskText(from)).toBe(to);
    expect(maskText(to)).toBe(to);
  });

  it.each(['http://localhost:3000/a', 'http://127.0.0.1/a', 'https://shop.example.com/cards-mfe/assets/index-vTM0HMx8.js',
    'Chrome/151.0.0.0', 'версия 10.0.19045', '1.10.0.0.1', 'state.internal = this.x.local', 'https://corp.com/a', 'wss://ws.example.com'])(
    'не трогает %s', (text) => expect(maskText(text)).toBe(text));

  it('скрывает в HAR адрес, IP сервера и заголовки, оставляя адрес рабочим для DevTools', () => {
    const har = maskDeep(buildHar([net({
      url: 'http://api.corp.internal:8080/v1?host=10.0.0.9', ip: '10.0.0.5', redirectUrl: 'http://backend/login',
      requestHeaders: [{ name: 'Host', value: 'backend:8080' }, { name: ':authority', value: 'api.corp.internal' }],
      responseHeaders: [{ name: 'X-Upstream', value: '10.0.0.7:9000' }],
    }), net({ ip: '93.184.216.34' })], true, '1'));
    const text = JSON.stringify(har);
    expect(text).not.toMatch(/10\.0\.0|corp|backend/);
    expect(text).toContain('93.184.216.34');
    expect(har.log.entries.map((e) => new URL(e.request.url).port)).toContain('8080');
  });

  it('работает быстро на длинных строках', () => {
    const start = performance.now();
    maskText('a.'.repeat(300_000));
    maskText('10.'.repeat(300_000));
    maskText('fd00:'.repeat(200_000));
    maskText('a-'.repeat(300_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('журнал', () => {
  it('отбрасывает неправильные события и обрезает длинные', () => {
    expect(parseConsoleEvent(null)).toBeNull();
    expect(parseConsoleEvent({ kind: 'evil', message: 'x' })).toBeNull();
    expect(parseConsoleEvent({ kind: 'error', message: 5 })).toBeNull();
    expect(parseConsoleEvent({ kind: 'error', message: 'x'.repeat(50_000) })!.message.length).toBeLessThan(LIMITS.string + 100);
  });

  it('сворачивает повторы и ограничивает число записей', () => {
    const j = emptyJournal('a');
    const e = (m: string) => parseConsoleEvent({ kind: 'error', message: m })!;
    addConsole(j, e('same')); addConsole(j, e('same'));
    expect(j.console).toHaveLength(1);
    expect(j.console[0].count).toBe(2);
    for (let i = 0; i < 500; i++) addConsole(j, e(`m${i}`));
    expect(j.console).toHaveLength(LIMITS.console);
    expect(j.console.at(-1)!.message).toBe('m499');
  });

  it('укладывает журналы в общий лимит', () => {
    const j = emptyJournal('a');
    for (let i = 0; i < 100; i++) j.network.push(net({ url: `https://a.test/${'y'.repeat(1000)}${i}` }));
    expect([...fitJournals(new Map([[1, j]]), new Map([[1, journalSize(j)]]), 50_000)]).toEqual([1]);
    expect(JSON.stringify(j).length).toBeLessThanOrEqual(50_000);
    expect(j.network.at(-1)!.url).toMatch(/99$/);
  });
});

describe('действия и упавшие запросы', () => {
  const step = (time: number) => ({ time, kind: 'click' as const, name: 'a', selector: 'b', page: 'c' });

  it('не повторяет действие, пришедшее от двух скриптов', () => {
    const steps = [step(100.25)];
    addStep(steps, step(100.25), 200);
    addStep(steps, step(180), 200);
    expect(steps.map((s) => s.time)).toEqual([100.25, 180]);
  });

  it('проверяет действия страницы', () => {
    expect(parseStep({ ...step(1), kind: 'evil' })).toBeNull();
    expect(parseStep({ ...step(1), time: NaN })).toBeNull();
    expect(parseStep({ ...step(1), name: 'x'.repeat(500), value: 'секрет' })).toEqual({ ...step(1), name: 'x'.repeat(80) });
    expect(parseStep({ ...step(1), target: 'evil', area: 'form', place: 'Вход' })).toEqual({ ...step(1), area: 'form', place: 'Вход' });
  });

  it('при нехватке места удаляет старые тела, но не сами запросы', () => {
    const j = emptyJournal('a');
    for (let i = 0; i < 40; i++) addFailedRequest(j, net({ id: String(i), status: 500, body: 'x'.repeat(64_000) }));
    expect(j.requests).toHaveLength(40);
    expect(j.requests[0].body).toBeUndefined();
    expect(j.requests.at(-1)!.body).toBeDefined();
    expect(j.requests.reduce((n, r) => n + (r.body?.length ?? 0), 0)).toBeLessThanOrEqual(LIMITS.failedBodies);
  });

  it('отличает таймаут от отмены', () => {
    expect(isFailed(net({ status: 0, error: 'net::ERR_ABORTED' }))).toBe(false);
    expect(isFailed(net({ status: 0, error: 'AbortError: x' }))).toBe(false);
    expect(isFailed(net({ status: 0, error: 'timeout' }))).toBe(true);
    const [merged] = addPageRequests([net({ status: 0, error: 'net::ERR_ABORTED' })], [net({ status: 0, error: 'TimeoutError: x' })], []);
    expect(isFailed(merged)).toBe(true);
  });
});

describe('HAR', () => {
  it('содержит обязательные поля 1.2', () => {
    const entry = buildHar([net({ url: 'https://a.test/x?q=1' })], false, '1').log.entries[0];
    expect(entry.time).toBe(250);
    expect(entry.request.queryString).toEqual([{ name: 'q', value: '1' }]);
    expect(Object.keys(entry)).toEqual(expect.arrayContaining(['startedDateTime', 'request', 'response', 'cache', 'timings']));
  });

  it('добавляет только неизвестные ресурсы', () => {
    const r = (url: string) => ({ url, type: 'fetch', start: 1, duration: 2, status: 500, size: 0 });
    const out = mergeResources([net()], [r('https://a.test/x'), r('https://api.test/y'), r('data:abc')]);
    expect(out.map((e) => e.url)).toEqual(['https://a.test/x', 'https://api.test/y']);
    // Второй запрос на тот же адрес не теряется
    expect(mergeResources([net({ method: 'POST', status: 500 })], [r('https://a.test/x'), r('https://a.test/x')])).toHaveLength(2);
  });
});

describe('перерывы полной записи', () => {
  const gaps = [{ from: 2000, to: 3000 }];

  it('берёт из лёгкого лога только запросы во время перерыва и не повторяет записанные', () => {
    const recorded = [net({ start: 1000 }), net({ url: 'https://a.test/edge', start: 2010 })];
    const light = [
      net({ start: 1001 }), net({ url: 'https://a.test/edge', start: 2005 }),
      net({ url: 'https://a.test/gap', start: 2500 }), net({ url: 'https://a.test/later', start: 3500 }),
    ];
    expect(fillNetworkGaps(recorded, light, gaps).map((e) => e.url))
      .toEqual(['https://a.test/x', 'https://a.test/edge', 'https://a.test/gap']);
  });

  it('дополняет запрос, ответ на который пришёл во время перерыва', () => {
    const recorded = [net({ start: 1990, end: undefined, status: 0, postData: 'x' })];
    const [entry] = fillNetworkGaps(recorded, [net({ start: 1991, end: 2100, status: 503 })], gaps);
    expect(entry).toMatchObject({ status: 503, end: 2100, postData: 'x' });
  });

  it('незакрытый перерыв длится до конца записи', () => {
    expect(fillNetworkGaps([], [net({ start: 9000 })], [{ from: 2000 }])).toHaveLength(1);
  });

  it('без перерывов ничего не меняет', () => {
    const recorded = [net({ end: undefined })];
    expect(fillNetworkGaps(recorded, [net()], [])).toBe(recorded);
  });

  it('добавляет к запросам перерыва то, что видела страница', () => {
    const entries = [net({ url: 'https://a.test/gap', start: 2500 }), net({ url: 'https://a.test/gap', start: 2700 })];
    const page = [
      net({ url: 'https://a.test/gap', start: 2690, postData: 'второй', body: '2' }),
      net({ url: 'https://a.test/gap', start: 2498, postData: 'первый', body: '1' }),
      net({ url: 'https://api.test/other', start: 2600, body: '3' }),
      net({ url: 'https://a.test/old', start: 500, body: 'вне перерыва' }),
    ];
    const out = addPageRequests(entries, page, gaps);
    expect(out.map((e) => [e.url, e.postData, e.body])).toEqual([
      ['https://a.test/gap', 'первый', '1'], ['https://api.test/other', undefined, '3'], ['https://a.test/gap', 'второй', '2'],
    ]);
  });

  it('не заменяет то, что записал отладчик', () => {
    const [entry] = addPageRequests([net({ start: 2500, body: 'полное' })], [net({ start: 2500, body: 'другое' })], gaps);
    expect(entry.body).toBe('полное');
  });

  it('не доверяет событиям страницы', () => {
    const good = { url: 'https://a.test/x', method: 'post', start: 1, end: 2, status: 200, responseHeaders: [['a', 'b'], 5], body: 'x' };
    expect(parsePageRequest(good)).toMatchObject({ method: 'POST', responseHeaders: [{ name: 'a', value: 'b' }], body: 'x' });
    for (const bad of [null, 'x', { ...good, url: 'javascript:1' }, { ...good, start: 'x' }, { ...good, method: 5 }]) {
      expect(parsePageRequest(bad)).toBeNull();
    }
    expect(parsePageRequest({ ...good, body: { a: 1 }, status: 'x' })).toMatchObject({ body: undefined, status: 0 });
  });

  it('добавляет сообщения консоли без повторов и по порядку', () => {
    const log = (message: string, time: number) => ({ kind: 'error' as const, message, time, count: 1 });
    const out = fillConsoleGaps([log('b', 2600.4), log('c', 3500)], [log('a', 2100), log('b', 2600), log('z', 900)], gaps);
    expect(out.map((e) => e.message)).toEqual(['a', 'b', 'c']);
  });
});

describe('снимки ошибок', () => {
  it('не хранит одинаковые подряд и удаляет самые старые', () => {
    const shots: Shot[] = [];
    addShot(shots, 1, 'a', 2);
    addShot(shots, 2, 'a', 2);
    expect(shots).toEqual([{ times: [1, 2], data: 'a' }]);
    addShot(shots, 3, 'b', 2);
    addShot(shots, 4, 'c', 2);
    expect(shots.map((s) => s.data)).toEqual(['b', 'c']);
  });

  it('укладывает все вкладки в общий объём', () => {
    const tabs = new Map([[1, { shots: [{ times: [1], data: 'xxxx' }, { times: [9], data: 'xxxx' }] }], [2, { shots: [{ times: [5], data: 'xxxx' }] }]]);
    expect(fitShots(tabs, 8)).toEqual([1]);
    expect(tabs.get(1)!.shots.map((s) => s.times[0])).toEqual([9]);
  });
});

describe('отчёт', () => {
  const input = (over: Partial<ReportInput['settings']> = {}): ReportInput => ({
    settings: { ...DEFAULT_SETTINGS, fullHar: false, ...over }, description: 'Не работает кнопка', time: new Date(0),
    version: '1', host: 'a.test', screenshot: new Uint8Array([1]), shots: [{ times: [1], data: 'AQ==' }], fullNetwork: false, notes: ['заметка'],
    viewer: { script: 'run()', style: 'a{}', logo: new Uint8Array([1]) },
    steps: [{ time: 5, kind: 'click', name: 'Письмо для S3CRET@mail.com', selector: '#a', page: 'https://a.test/?token=S3CRET' }],
    console: [{ time: 0, kind: 'error', message: 'token=S3CRET', count: 1 }],
    network: [net({ status: 500, postData: '{"password":"S3CRET"}', body: '{"token":"S3CRET"}', url: 'https://a.test/?token=S3CRET', requestHeaders: [{ name: 'Authorization', value: 'S3CRET' }] })],
    page: {
      environment: { Адрес: 'https://a.test/?token=S3CRET' }, html: '<p data-token="S3CRET">', styles: [], css: 'a{}',
      storage: { localStorage: { theme: 'S3CRET' }, sessionStorage: {}, cookies: [{ name: 'c', value: 'S3CRET' }] },
      resources: [], notes: [],
    },
  });
  const optional: Record<string, string[]> = {
    screenshot: ['screenshot.png', 'screenshot-error-1.jpg'], environment: ['environment.json'], console: ['console.json'],
    network: ['network.har'], steps: ['steps.json'], html: ['page.html'], styles: ['styles.json', 'styles.css'], storage: ['storage.json'],
  };
  const none = Object.fromEntries(Object.keys(optional).map((k) => [k, false]));

  it.each(Object.entries(optional))('галочка %s управляет своими файлами', (key, names) => {
    expect(Object.keys(buildReport(input(none)))).toEqual(['report.html']);
    expect(Object.keys(buildReport(input({ ...none, [key]: true }))).sort()).toEqual([...names, 'report.html'].sort());
  });

  it('не оставляет секретов при включённом маскировании', () => {
    const files = buildReport(input({ html: true, styles: true, storage: true }));
    for (const [name, body] of Object.entries(files)) {
      if (typeof body === 'string') expect(body, name).not.toContain('S3CRET');
    }
    expect(files['report.html']).toContain('Не работает кнопка');
    expect(files['report.html']).toContain('заметка');
  });

  const dataOf = (files: ReturnType<typeof buildReport>) =>
    JSON.parse(/id="data">(.*?)<\/script>/s.exec(files['report.html'] as string)![1]) as ViewerData;

  it('только API: отбрасывает файлы страницы, но не упавшие запросы', () => {
    const network = [
      net({ url: 'https://a.test/api', mimeType: 'application/json' }),
      net({ url: 'https://a.test/light', type: 'xmlhttprequest' }),
      net({ url: 'https://a.test/form', type: 'document', method: 'POST' }),
      net({ url: 'https://a.test/page', type: 'document' }),
      net({ url: 'https://a.test/a.css', type: 'stylesheet' }),
      net({ url: 'https://a.test/a.woff2', type: 'font' }),
      net({ url: 'https://a.test/icon.svg', type: 'fetch', mimeType: 'image/svg+xml' }),
      net({ url: 'https://a.test/lost.js', type: 'script', status: 404 }),
    ];
    const urls = (apiOnly: boolean) => {
      const files = buildReport({ ...input({ apiOnly }), network: network.map((e, i) => ({ ...e, start: 1000 + i })) });
      const har = JSON.parse(files['network.har'] as string).log.entries.map((e: { request: { url: string } }) => new URL(e.request.url).pathname);
      const data = dataOf(files);
      expect(data.requests.map((r) => new URL(r.url).pathname)).toEqual(har);
      return { har, api: data.requests.filter((r) => r.api).length, note: data.notes.some((n) => /API/.test(n) && /4/.test(n)) };
    };
    expect(urls(true)).toEqual({ har: ['/api', '/light', '/form', '/lost.js'], api: 3, note: true });
    expect(urls(false)).toMatchObject({ api: 3, note: false });
    expect(urls(false).har).toHaveLength(8);
  });

  it('без галочки не сохраняет содержимое файлов сайта, но сохраняет ответы API, страницы и ошибки', () => {
    const network = [
      net({ url: 'https://a.test/api', body: '{}' }),
      net({ url: 'https://a.test/page', type: 'document', body: '<p>' }),
      net({ url: 'https://a.test/a.js', type: 'script', body: 'run()', size: 5 }),
      net({ url: 'https://a.test/a.png', type: 'image', body: 'AA==', bodyBase64: true }),
      net({ url: 'https://a.test/lost.js', type: 'script', status: 404, body: 'нет' }),
    ].map((e, i) => ({ ...e, start: 1000 + i }));
    const build = (assets: boolean) => {
      const files = buildReport({ ...input({ fullHar: true, assets }), network, fullNetwork: true });
      return { har: JSON.parse(files['network.har'] as string).log.entries, data: dataOf(files) };
    };
    const small = build(false);
    expect(small.har.map((e: any) => e.response.content.text)).toEqual(['{}', '<p>', undefined, undefined, 'нет']);
    expect(small.har[2].response.content.size).toBe(5);
    expect(small.data.requests.map((r) => r.omitted)).toEqual([false, false, true, true, false]);
    expect(small.data.notes.some((n) => /: 2\./.test(n))).toBe(true);
    expect(build(true).har.map((e: any) => e.response.content.text)).toEqual(['{}', '<p>', 'run()', 'AA==', 'нет']);
  });

  it('в report.html кладёт лёгкую копию снимка, а отдельный файл не меняет', () => {
    const files = buildReport({ ...input(), preview: new Uint8Array([2]) });
    expect(dataOf(files).screenshot).toBe('data:image/webp;base64,Ag==');
    expect(files['screenshot.png']).toEqual(new Uint8Array([1]));
  });

  it('записывает IP сервера только без маскирования', () => {
    const har = (mask: boolean) => {
      const source = input({ mask });
      source.network[0].ip = '93.184.216.34';
      return buildReport(source)['network.har'];
    };
    expect(har(true)).not.toMatch(/serverIPAddress|93\.184/);
    expect(har(false)).toContain('"serverIPAddress": "93.184.216.34"');
  });

  it('не даёт данным страницы стать кодом', () => {
    const evil = '</script><img src=x onerror=alert(1)><script>alert(1)</script><!--';
    const source = input({ mask: false });
    source.description = evil;
    source.console[0].message = evil;
    source.network[0].body = evil;
    const files = buildReport(source);
    const html = files['report.html'] as string;
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<!--');
    expect(dataOf(files).requests[0].body).toBe(evil);
  });

  it('ограничивает тела и сначала показывает упавшие запросы', () => {
    const source = input();
    const big = 'я'.repeat(VIEW_LIMITS.body * 2);
    source.network = [
      net({ url: 'https://a.test/bad', status: 500, start: 1, body: big }),
      ...Array.from({ length: 100 }, (_, i) => net({ url: `https://a.test/${i}`, start: 10 + i, body: big })),
    ];
    const { requests } = dataOf(buildReport(source));
    expect(requests[0]).toMatchObject({ failed: true, shortened: true });
    expect(requests[0].body).toHaveLength(VIEW_LIMITS.body);
    expect(requests.reduce((n, r) => n + (r.body?.length ?? 0), 0)).toBeLessThanOrEqual(VIEW_LIMITS.total);
    expect(requests.at(-1)!.body).toBeDefined();
  });

  it('не оставляет половину секрета на границе обрезки', () => {
    const source = input();
    source.network[0].body = `${'x'.repeat(VIEW_LIMITS.body - 20)} eyJhbGciOiJIUzI1.S3CRETS3CRET.S3CRETS3CRET`;
    expect(buildReport(source)['report.html']).not.toContain('eyJhbGci');
  });

  it('сохраняет данные при выключенном маскировании', () => {
    expect(buildReport(input({ storage: true, mask: false }))['storage.json']).toContain('S3CRET');
  });

  it('делает безопасное имя файла', () => {
    expect(reportName('a.test:80/..', new Date(2026, 0, 2, 3, 4, 5))).toBe('zipbug_a.test_80_.._2026-01-02_03-04-05.zip');
  });
});
