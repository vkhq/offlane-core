import { defineLaunch } from '../../launch';

// Joins the PDFs held, so it is offered for two or more. It opens with
// them in name order, where their order and the pages each gives are set.
export default defineLaunch({
  kind: 'combine',
  action: 'Merge',
});
