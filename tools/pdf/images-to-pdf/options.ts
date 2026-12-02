import { defineOptions, plan, select, text, toggle } from '../../options';

export const options = defineOptions({
  pageSize: select('Page Size', ['Fit Picture', 'A4', 'Letter']),
  orientation: select('Orientation', ['Automatic', 'Portrait', 'Landscape']),
  margins: select('Margins', ['None', 'Small', 'Large']),
  // A PDF of its own for each picture, rather than one of them all.
  each: toggle('One PDF per Picture'),
  // What the PDF of them all is called; the first picture's name if empty.
  name: text('Save As', '', 'Name'),
  // Each picture's turn, in the order they go, as the page sends it (see
  // readTurns); none sent is every picture as it is.
  turns: plan('Turns'),
});
