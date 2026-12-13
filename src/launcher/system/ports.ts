// SPDX-License-Identifier: GPL-3.0-or-later
// Ports: every server listening on this Mac; one port by its number; and
// a port to free, typed or read from an error pasted whole.
import { card } from './card';

/** What lists the servers listening: only the person's own processes. */
const LISTENING = {
  file: '/usr/sbin/lsof',
  args: ['-nP', '-iTCP', '-sTCP:LISTEN'],
} as const;

export const PORTS = card({
  id: 'ports',
  title: 'Ports',
  phrases: [
    'ports',
    'running ports',
    'open ports',
    'listening ports',
    'used ports',
    'servers',
    'running servers',
    'localhost',
    'lsof -i',
    'lsof -i -p',
    'netstat',
  ],
  program: LISTENING,
  screen: 'switchboard',
});

export const PORT = card({
  id: 'port',
  title: 'Port',
  phrases: [
    'port {port}',
    ':{port}',
    'localhost:{port}',
    "who's on {port}",
    'who is on {port}',
    "who's on port {port}",
    'who is on port {port}',
    "what's on {port}",
    'what is on {port}',
    "what's on port {port}",
    'what is on port {port}',
    "who's using port {port}",
    'who is using port {port}',
    'lsof -i :{port}',
    'lsof -i tcp:{port}',
    'lsof -ti :{port}',
    'lsof -ti tcp:{port}',
  ],
  program: LISTENING,
  screen: 'switchboard',
});

/** A port to free: its process is ended, as ↵ does for these. */
export const FREE_PORT = card({
  id: 'free-port',
  title: 'Free Port',
  phrases: [
    'kill {port}',
    'kill :{port}',
    'kill port {port}',
    'free {port}',
    'free port {port}',
    'free :{port}',
    'npx kill-port {port}',
  ],
  // A line from a server that couldn't start, pasted whole.
  errors: [
    /EADDRINUSE\b[^\n]*?:(?<port>\d{1,5})\b/,
    /address already in use[^\n]*?:(?<port>\d{1,5})\b/i,
    /\bport (?<port>\d{1,5}) is (?:already )?in use\b/i,
    /\bport (?<port>\d{1,5}) (?:is )?already in use\b/i,
    /\balready running on port (?<port>\d{1,5})\b/i,
  ],
  program: LISTENING,
  screen: 'switchboard',
});
