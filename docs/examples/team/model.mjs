import { model, prop } from '@ts-grm/core';
export const Task = model(
  'Task',
  'id',
  class {
    id = prop.i32();
    title = prop.str(80);
  },
);
