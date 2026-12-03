// The icons a quicklink can have, by the name each is kept by. The page
// draws them. No imports, so main, the launcher page and the unit tests all
// load it.

export const QUICKLINK_ICONS = [
  { id: 'link', name: 'Link' },
  { id: 'globe', name: 'Globe' },
  { id: 'folder', name: 'Folder' },
  { id: 'file', name: 'Document' },
  { id: 'search', name: 'Search' },
  { id: 'house', name: 'House' },
  { id: 'play', name: 'Play' },
  { id: 'film', name: 'Film' },
  { id: 'music', name: 'Music' },
  { id: 'image', name: 'Picture' },
  { id: 'camera', name: 'Camera' },
  { id: 'mic', name: 'Microphone' },
  { id: 'message', name: 'Message' },
  { id: 'languages', name: 'Languages' },
  { id: 'map-pin', name: 'Map Pin' },
  { id: 'calendar', name: 'Calendar' },
  { id: 'clock', name: 'Clock' },
  { id: 'tag', name: 'Tag' },
  { id: 'hash', name: 'Hash' },
  { id: 'lock', name: 'Lock' },
  { id: 'download', name: 'Download' },
  { id: 'gauge', name: 'Gauge' },
  { id: 'grid', name: 'Grid' },
  { id: 'sparkles', name: 'Sparkles' },
] as const;

export type QuicklinkIcon = (typeof QUICKLINK_ICONS)[number]['id'];

export const isQuicklinkIcon = (value: unknown): value is QuicklinkIcon =>
  QUICKLINK_ICONS.some(({ id }) => id === value);
