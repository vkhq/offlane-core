// SPDX-License-Identifier: GPL-3.0-or-later
// Every command card, in the order what is typed is read against them: a
// phrase names at most one, which a test holds them to.
import { AWAKE_WHY } from './awakeWhy';
import type { Card } from './card';
import { DONT_SLEEP } from './dontSleep';
import { FIX } from './fix';
import { KILL } from './kill';
import { SLOW } from './slow';
import { SWITCHES } from './switches';
import { FREE_PORT, PORT, PORTS } from './ports';
import { TOP } from './top';
import { BATTERY } from './battery';
import { DISK_SPACE } from './diskSpace';
import { MY_IP } from './myIp';
import { UPTIME } from './uptime';
import { UUID } from './uuid';
import { SLEEP_LATER } from './sleepLater';
import { LOOK_UP } from './lookUp';
import { NETWORK_USE } from './networkUse';
import { CHECKSUM } from './checksum';
import { MAC_DETAILS } from './macDetails';
import { IS_DOWN } from './isDown';
import { CAME_FROM } from './cameFrom';
import { WAKES } from './wakes';
import { CRASHES } from './crashes';
import { INTEL_APPS } from './intelApps';
import { NEARBY } from './nearby';
import { PRINTING } from './printing';
import { SSH_KEY } from './sshKey';
import { SERVERS } from './servers';
import { RESET_PERMISSION } from './resetPermission';
import { SAME_FILES } from './sameFiles';
import { FILE_SWITCHES_CARD } from './fileSwitches';
import { RESHAPE } from './reshape';
import { READ_ALOUD } from './readAloud';
import { TIMED_SCREENSHOT } from './timedScreenshot';
import { SERVICES } from './services';
import { VPN } from './vpn';
import { BIG_FOLDERS } from './bigFolders';
import { WHATS_USING } from './whatsUsing';
import { BACK_UP_NOW } from './backUpNow';
import { SECURITY_CHECK } from './securityCheck';
import { SOFTWARE_UPDATES } from './softwareUpdates';
import { TERMINAL_HERE } from './terminalHere';
import { SECURE_INPUT } from './secureInput';
import { CERTIFICATE } from './certificate';
import { EXTENSIONS } from './extensions';
import { SHARING } from './sharing';
import { FILE_DATE } from './fileDate';
import { SPLIT_JOIN } from './splitJoin';

export const CARDS: readonly Card[] = [
  DONT_SLEEP,
  AWAKE_WHY,
  TOP,
  PORTS,
  PORT,
  FREE_PORT,
  KILL,
  // Answer rows.
  MY_IP,
  DISK_SPACE,
  UPTIME,
  BATTERY,
  UUID,
  // Small actions.
  SLEEP_LATER,
  LOOK_UP,
  NETWORK_USE,
  CHECKSUM,
  MAC_DETAILS,
  FIX,
  SWITCHES,
  SLOW,
  // Questions about the network and the Mac.
  IS_DOWN,
  CAME_FROM,
  WAKES,
  CRASHES,
  INTEL_APPS,
  NEARBY,
  PRINTING,
  SSH_KEY,
  SERVERS,
  RESET_PERMISSION,
  SAME_FILES,
  FILE_SWITCHES_CARD,
  RESHAPE,
  READ_ALOUD,
  TIMED_SCREENSHOT,
  // Larger lists.
  SERVICES,
  VPN,
  BIG_FOLDERS,
  WHATS_USING,
  BACK_UP_NOW,
  SECURITY_CHECK,
  SOFTWARE_UPDATES,
  // The last of the list.
  TERMINAL_HERE,
  SECURE_INPUT,
  CERTIFICATE,
  EXTENSIONS,
  SHARING,
  FILE_DATE,
  SPLIT_JOIN,
];
