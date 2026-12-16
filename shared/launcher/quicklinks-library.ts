// Quicklinks to start from, added with "Add Quicklink from Library". No
// Electron, Node or React imports.
import { SAVE_FOLDER_NAME } from '../saveFolder';
import type { Quicklink } from './quicklinks';

type LibraryEntry = Pick<Quicklink, 'id' | 'name' | 'template' | 'alias'>;

/** The one whose template main fills in: where Offlane saves. */
export const SAVE_FOLDER = 'save-folder';

export const quicklinkLibrary: readonly LibraryEntry[] = [
  {
    id: 'google',
    name: 'Google',
    template: 'https://www.google.com/search?q={query}',
    alias: 'g',
  },
  {
    id: 'google-images',
    name: 'Google Images',
    template: 'https://www.google.com/search?tbm=isch&q={query}',
    alias: 'img',
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    template: 'https://duckduckgo.com/?q={query}',
    alias: 'ddg',
  },
  {
    id: 'youtube',
    name: 'YouTube',
    template: 'https://www.youtube.com/results?search_query={query}',
    alias: 'yt',
  },
  {
    id: 'google-maps',
    name: 'Google Maps',
    template: 'https://www.google.com/maps/search/?api=1&query={query}',
    alias: 'map',
  },
  {
    id: 'apple-maps',
    name: 'Apple Maps',
    template: 'https://maps.apple.com/?q={query}',
    alias: 'maps',
  },
  {
    id: 'wikipedia',
    name: 'Wikipedia',
    template: 'https://en.wikipedia.org/w/index.php?search={query}',
    alias: 'w',
  },
  {
    id: 'translate',
    name: 'Google Translate',
    template:
      'https://translate.google.com/?sl=auto&tl={argument name="to" default="en"}&text={query}',
    alias: 'tr',
  },
  {
    id: 'dictionary',
    name: 'Dictionary',
    template: 'dict://{query}',
    alias: 'def',
  },
  {
    id: 'github',
    name: 'GitHub Search',
    template: 'https://github.com/search?q={query}',
    alias: 'gh',
  },
  {
    id: 'github-repo',
    name: 'GitHub Repository',
    template:
      'https://github.com/{argument name="owner"}/{argument name="repo"}',
  },
  {
    id: 'stack-overflow',
    name: 'Stack Overflow',
    template: 'https://stackoverflow.com/search?q={query}',
    alias: 'so',
  },
  {
    id: 'mdn',
    name: 'MDN Web Docs',
    template: 'https://developer.mozilla.org/en-US/search?q={query}',
    alias: 'mdn',
  },
  {
    id: 'npm',
    name: 'npm',
    template: 'https://www.npmjs.com/search?q={query}',
    alias: 'npm',
  },
  {
    id: 'reddit',
    name: 'Reddit',
    template: 'https://www.reddit.com/search/?q={query}',
    alias: 'r',
  },
  {
    id: 'amazon',
    name: 'Amazon',
    template: 'https://www.amazon.com/s?k={query}',
    alias: 'az',
  },
  {
    id: 'imdb',
    name: 'IMDb',
    template: 'https://www.imdb.com/find/?q={query}',
    alias: 'imdb',
  },
  {
    id: 'spotify',
    name: 'Spotify',
    template: 'https://open.spotify.com/search/{query}',
    alias: 'sp',
  },
  {
    id: 'unsplash',
    name: 'Unsplash Photos',
    template: 'https://unsplash.com/s/photos/{query}',
    alias: 'photo',
  },
  {
    id: 'gmail',
    name: 'Gmail',
    template: 'https://mail.google.com/mail/u/0/#search/{query}',
    alias: 'gm',
  },
  {
    id: 'drive',
    name: 'Google Drive',
    template: 'https://drive.google.com/drive/search?q={query}',
    alias: 'gd',
  },
  { id: SAVE_FOLDER, name: `Offlane ${SAVE_FOLDER_NAME}`, template: '' },
];

const ids = new Set(quicklinkLibrary.map(({ id }) => `library:${id}`));

export const libraryItemId = (id: string) => `library:${id}`;

/** Whether an item id names one of these. */
export const isLibraryId = (itemId: string) => ids.has(itemId);
