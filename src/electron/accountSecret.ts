// SPDX-License-Identifier: GPL-3.0-or-later
// Sealing for the account's refresh token: the one place the account
// reaches Electron's safeStorage, and so the key macOS keeps in the
// Keychain. The session store takes this as an argument and imports no
// Electron value itself (see ../account/session.ts).
//
// Only the calls that wait are used, as everywhere in the core: they never
// hold the process up while macOS asks for the Keychain.
import { safeStorage } from 'electron';

import type { SessionSealer } from '../account/session';

export const accountSecret: SessionSealer = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
};
