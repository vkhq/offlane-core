// SPDX-License-Identifier: GPL-3.0-or-later
// Sealing with a key macOS keeps in the Keychain, for saved signatures and
// the launcher database's keys (see types.ts).
import { safeStorage } from 'electron';

import type { CoreKeychain } from './types';

export const keychain: CoreKeychain = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
};
