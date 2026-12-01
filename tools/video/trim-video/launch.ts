// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// Its start and end are the person's to set: never run with 0 to 10 s.
export default defineLaunch({ kind: 'editor', action: 'Trim' });
