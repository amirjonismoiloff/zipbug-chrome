export interface Settings {
  screenshot: boolean;
  environment: boolean;
  console: boolean;
  steps: boolean;
  network: boolean;
  fullHar: boolean;
  /** Оставить только запросы к API и упавшие. */
  apiOnly: boolean;
  /** Сохранять содержимое успешно загруженных скриптов, стилей, шрифтов, картинок и медиа. */
  assets: boolean;
  html: boolean;
  styles: boolean;
  storage: boolean;
  mask: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  screenshot: true, environment: true, console: true, steps: true, network: true,
  fullHar: true, apiOnly: false, assets: false, html: false, styles: false, storage: false, mask: true,
};

export interface ConsoleEntry {
  time: number;
  kind: 'error' | 'warn' | 'exception' | 'rejection' | 'resource' | 'csp' | 'browser';
  message: string;
  stack?: string;
  source?: string;
  page?: string;
  /** Сколько раз подряд повторилось одно и то же сообщение. */
  count: number;
}

/** Действие пользователя. Значения полей сюда не попадают никогда. */
/** Что за элемент: по этому слову читатель понимает действие без селектора. */
export const STEP_TARGETS = ['button', 'link', 'field', 'checkbox', 'radio', 'list', 'option', 'tab', 'menuitem', 'file',
  'image', 'icon', 'heading', 'text', 'row', 'element', 'empty', 'form'] as const;
/** Где он находится. */
export const STEP_AREAS = ['dialog', 'form', 'nav', 'header', 'footer', 'aside'] as const;

export interface StepEntry {
  time: number;
  kind: 'navigate' | 'click' | 'input' | 'choose' | 'submit';
  /** Подпись кнопки или поля, у перехода заголовок страницы. */
  name: string;
  target?: (typeof STEP_TARGETS)[number];
  area?: (typeof STEP_AREAS)[number];
  /** Название формы, окна или раздела вокруг элемента. */
  place?: string;
  selector: string;
  page: string;
}

/** Снимок страницы в момент ошибки: JPEG в base64. Моментов несколько, если картинка не менялась. */
export interface Shot { times: number[]; data: string }

export interface Header { name: string; value: string }

export interface NetEntry {
  id: string;
  url: string;
  method: string;
  type: string;
  start: number;
  end?: number;
  status: number;
  statusText?: string;
  protocol?: string;
  requestHeaders: Header[];
  responseHeaders: Header[];
  redirectUrl?: string;
  error?: string;
  ip?: string;
  postData?: string;
  mimeType?: string;
  size?: number;
  body?: string;
  bodyBase64?: boolean;
  /** Содержимое не сохранено намеренно, чтобы архив был меньше. */
  omitted?: boolean;
  comment?: string;
}

export interface Journal {
  host: string;
  console: ConsoleEntry[];
  network: NetEntry[];
  steps: StepEntry[];
  /** Упавшие fetch и XHR с телами, как их увидела страница. */
  requests: NetEntry[];
}

export interface ResourceInfo {
  url: string; type: string; start: number; duration: number; status: number; size: number;
}

export interface StorageDump {
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  cookies: { name: string; value: string; [k: string]: unknown }[];
}

export interface PageData {
  environment: Record<string, unknown>;
  html?: string;
  styles?: unknown[];
  css?: string;
  storage?: StorageDump;
  resources: ResourceInfo[];
  notes: string[];
}

export interface PanelState {
  startedAt: number;
  stoppedAt?: number;
  /** Отладку временно отключил Chrome, идёт только лёгкая запись. */
  limited: boolean;
  errors: number;
  position: { x: number; y: number } | null;
}

export interface PopupState {
  supported: boolean;
  host: string;
  enabled: boolean;
  consoleCount: number;
  stepsCount: number;
  networkCount: number;
  recording: 'none' | 'here' | 'other' | 'stopped';
}

/** Увеличивается, когда расширение начинает собирать новые данные: уведомление покажется ещё раз. */
export const CONSENT_VERSION = 3;
