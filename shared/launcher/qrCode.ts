// SPDX-License-Identifier: GPL-3.0-or-later
// QR codes made in the launcher: Show as QR Code, for the selected text,
// the browser's page, what was copied, a copy in Clipboard History or a
// saved quicklink; and Make Wi-Fi QR Code, which a phone's camera joins a
// network with. Whether text fits in a code, how a network's code is
// written, the forms and the view the code is shown in are decided here;
// the launcher's service (src/launcher/features/qrCode.ts) has the Mac
// helper draw it. No Electron, Node or React.
import type { ActionId, LauncherItem } from './types';
import type { FormView, ListView } from './views';

export const QR_CODE_COMMAND = {
  id: 'command:show-qr-code',
  title: 'Show as QR Code',
  keywords: ['qr', 'code', 'phone', 'scan', 'share link', 'make'],
} as const;

export const WIFI_QR_COMMAND = {
  id: 'command:wifi-qr-code',
  title: 'Make Wi-Fi QR Code',
  keywords: ['qr', 'wifi', 'wi-fi', 'network', 'password', 'guest', 'join'],
} as const;

/** The one row of the view a code is shown in. */
export const QR_ROW_ID = 'qr-code:shown';

export const isQrId = (itemId: string) => itemId === QR_ROW_ID;

/** The most bytes a QR code holds with medium error correction, the level
 *  it is made with: version 40, in bytes. */
export const MAX_QR_BYTES = 2331;

/** What is said of text too long for a code. */
export const TOO_LONG = 'Too long for a QR code';

/** Bytes of text as UTF-8, as the code holds it. */
export const utf8Length = (text: string) =>
  new TextEncoder().encode(text).length;

/** Why text can't be made into a code, or null if it can. */
export function qrProblem(text: string): string | null {
  if (text.trim() === '') return 'There’s nothing to make a code of';
  return utf8Length(text) > MAX_QR_BYTES ? TOO_LONG : null;
}

/** How a network is kept safe, as a joining code names it. */
export type WifiSecurity = 'WPA' | 'WEP' | 'nopass';

export interface WifiNetwork {
  name: string;
  password: string;
  security: WifiSecurity;
  hidden: boolean;
}

/** A value in a joining code, with the characters that mean something
 *  there each put behind a backslash. */
export function wifiEscape(value: string): string {
  return value.replace(/[\\;,:"]/g, (found) => `\\${found}`);
}

/** The most bytes a network's name has. */
const MAX_SSID_BYTES = 32;

/** What a Wi-Fi form says is wrong, by field, or the code it makes. */
export type WifiResult =
  | { ok: true; code: string }
  | { ok: false; errors: Record<string, string> };

/**
 * The text of a code that joins a network, as phones' cameras read it:
 * `WIFI:T:WPA;S:name;P:password;H:true;;`. A password is checked for the
 * lengths its kind of network allows, and an open network has none.
 */
export function wifiCode(network: WifiNetwork): WifiResult {
  const errors: Record<string, string> = {};
  const { name, password, security } = network;
  if (name === '') errors.name = 'Type the network’s name';
  else if (utf8Length(name) > MAX_SSID_BYTES) {
    errors.name = 'A network’s name is at most 32 letters';
  }
  if (security === 'WPA') {
    const hex = /^[0-9a-fA-F]{64}$/.test(password);
    if (!hex && (password.length < 8 || password.length > 63)) {
      errors.password = 'A WPA password is 8 to 63 letters';
    }
  } else if (security === 'WEP') {
    if (![5, 10, 13, 26].includes(password.length)) {
      errors.password = 'A WEP password is 5, 10, 13 or 26 letters';
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const parts = [`T:${security}`, `S:${wifiEscape(name)}`];
  if (security !== 'nopass') parts.push(`P:${wifiEscape(password)}`);
  if (network.hidden) parts.push('H:true');
  return { ok: true, code: `WIFI:${parts.join(';')};;` };
}

/** The form text is typed in, when nothing was selected or copied. */
export function textForm(text = ''): FormView {
  return {
    type: 'form',
    title: QR_CODE_COMMAND.title,
    submit: 'Show QR Code',
    fields: [
      {
        id: 'text',
        kind: 'text',
        label: 'Text or Link',
        value: text,
        multiline: true,
        required: true,
        maxLength: MAX_QR_BYTES,
      },
    ],
  };
}

export const WIFI_SECURITIES: { value: WifiSecurity; label: string }[] = [
  { value: 'WPA', label: 'WPA, WPA2 or WPA3' },
  { value: 'WEP', label: 'WEP' },
  { value: 'nopass', label: 'None' },
];

/** The form a network is described in. */
export function wifiForm(): FormView {
  return {
    type: 'form',
    title: WIFI_QR_COMMAND.title,
    submit: 'Show QR Code',
    fields: [
      { id: 'name', kind: 'text', label: 'Network Name', value: '' },
      {
        id: 'password',
        kind: 'text',
        label: 'Password',
        value: '',
        secret: true,
      },
      {
        id: 'security',
        kind: 'dropdown',
        label: 'Security',
        value: 'WPA',
        options: WIFI_SECURITIES,
      },
      { id: 'hidden', kind: 'checkbox', label: 'Hidden Network', value: false },
    ],
  };
}

/** A Wi-Fi form's values, checked: only what the form has. */
export function wifiOf(values: Record<string, string | boolean>): WifiNetwork {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const security = WIFI_SECURITIES.some(
    ({ value }) => value === values.security,
  )
    ? (values.security as WifiSecurity)
    : 'WPA';
  return {
    name: text(values.name),
    password: text(values.password),
    security,
    hidden: values.hidden === true,
  };
}

/** What a code is of: some text, or a network, whose code holds its
 *  password and so is never shown or copied as text. */
export type QrSubject =
  | { kind: 'text'; text: string }
  | { kind: 'wifi'; network: string; text: string };

/** What the code's row offers: the picture copied or saved, and the text
 *  copied, for a code that isn't a network's. */
export function qrActions(subject: QrSubject): ActionId[] {
  return subject.kind === 'wifi'
    ? ['copy-qr-code', 'save-qr-code']
    : ['copy-qr-code', 'save-qr-code', 'copy-qr-text'];
}

/** A line of text cut to fit a row. */
function firstLine(text: string, most = 200): string {
  const line = text.split(/\r\n|\r|\n/, 1)[0].trim();
  return line.length > most ? `${line.slice(0, most - 1)}…` : line;
}

/** The most of a code's text shown beside it. */
const SHOWN_TEXT = 4000;

/** The view a code is shown in: one row, with the code large at its
 *  side, as a PNG data URL. */
export function qrView(subject: QrSubject, png: string): ListView {
  const row: LauncherItem = {
    id: QR_ROW_ID,
    source: 'qr-code',
    title:
      subject.kind === 'wifi'
        ? `Wi-Fi: ${firstLine(subject.network)}`
        : firstLine(subject.text),
    subtitle: 'QR Code',
    actions: qrActions(subject),
    detail: {
      image: `data:image/png;base64,${png}`,
      ...(subject.kind === 'text' && {
        text: subject.text.slice(0, SHOWN_TEXT),
      }),
      metadata:
        subject.kind === 'wifi'
          ? [{ label: 'Network', value: subject.network }]
          : [{ label: 'Length', value: `${utf8Length(subject.text)} bytes` }],
    },
  };
  return {
    type: 'list',
    title: 'QR Code',
    detail: 'side',
    sections: [{ items: [row] }],
  };
}

/** The name a saved code is given, before any number to keep it new. */
export const QR_FILE_NAME = 'QR Code';
