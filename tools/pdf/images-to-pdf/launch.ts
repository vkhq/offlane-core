import { defineLaunch } from '../../launch';

// Joins the pictures held into one PDF, so it is offered for two or more.
// It opens with them in name order, where their order and the way each is
// turned are set.
export default defineLaunch({
  kind: 'combine',
  action: 'Make PDF',
});
