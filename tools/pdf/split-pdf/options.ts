import { defineOptions, number, password, plan } from '../../options';

export const options = defineOptions({
  // The parts to save, each the pages it holds and its name, as the Board
  // shows them.
  plan: plan(),
  // The most each part was asked to be, in bytes, when split by size; 0
  // otherwise. Only said of afterwards: the parts are in the plan.
  size: number('Most Each', 0, 'bytes'),
  // A ticket for the password of a locked file, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
