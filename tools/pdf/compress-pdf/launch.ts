import { defineLaunch, needsPassword } from '../../launch';

// The file is enough: it runs at the preset used last, Balanced until one
// is, aiming at no size. Whether a PDF is already as small as it gets
// isn't known until it is tried, so no row is dimmed for that; the run
// says so, and makes nothing. A locked PDF's password is given on its
// page, which its row opens instead.
export default defineLaunch({
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
  detail: ({ preset }) => (typeof preset === 'string' ? preset : null),
  remember: ['preset'],
  needsPage: needsPassword,
});
