import { SqliteDdlGenerator } from 'ts-grm-migrate/ddl';
import { EntitySchema } from 'typeorm';
import { contract } from './adapter-kit/index.mjs';

// Demonstrates only a single assigned integer primary key.
const adapter = {
  version: 1,
  adapt({ options }) {
    const names = Object.keys(options.columns);
    const id = options.columns[names[0]];
    if (
      names.length !== 1 ||
      id.type !== Number ||
      !id.primary ||
      Object.keys(id).some((k) => !['type', 'primary'].includes(k)) ||
      Object.keys(options).some((k) => !['name', 'columns'].includes(k))
    )
      throw Error('Unsupported entity');
    return {
      tables: [
        {
          name: options.name,
          columns: [
            { name: names[0], type: 'integer', nullable: false, autoIncrement: false, ordinal: 1 },
          ],
          indexes: [],
          constraints: [{ kind: 'PRIMARY_KEY', columns: names }],
        },
      ],
    };
  },
};
const input = new EntitySchema({ name: 'tasks', columns: { id: { type: Number, primary: true } } });
contract({ version: 1, adapter }, [
  {
    input,
    generator: new SqliteDdlGenerator(),
    invalid: new EntitySchema({ name: 'bad', columns: { id: { type: String } } }),
  },
]);
