// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

// It takes any file or folder, but names no kind: a tool that takes every
// file is given a row for whatever the launcher holds, and that would push
// out the rows for what is most often done to a video or a picture.
export default defineTool({
  id: 'create-archive',
  name: 'Create Archive',
  description: 'Pack files and folders into one ZIP, 7z or tar archive.',
  icon: 'FileArchive',
  keywords: [
    'zip',
    '7z',
    'tar',
    'tar.gz',
    'compress',
    'pack',
    'bundle',
    'archive files',
    'zip files',
    'zip folder',
    'compress folder',
    'password zip',
  ],
});
