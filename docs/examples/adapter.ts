import {
  type Column,
  emptySchema,
  fromSnapshot,
  PostgresDdlGenerator,
  planRisks,
  type Schema,
  SchemaDiffer,
  SqliteDdlGenerator,
  toSnapshot,
} from 'ts-grm-migrate/ddl';

// Example input from a form builder. Restrict types to an explicit vocabulary.
type Field = { key: string; kind: 'id' | 'label'; optional?: boolean };

function adapt(table: string, fields: readonly Field[]): Schema {
  const ids = fields.filter((f) => f.kind === 'id');
  if (ids.length !== 1) throw new Error('Exactly one ID is required');
  const columns = fields.map(
    (field, index): Column => ({
      name: field.key,
      type: field.kind === 'id' ? 'integer' : 'text',
      nullable: field.kind !== 'id' && !!field.optional,
      length: undefined,
      default: undefined,
      comment: undefined,
      autoIncrement: field.kind === 'id',
      autoIncrementManaged: true,
      ordinal: index + 1,
    }),
  );
  return {
    tables: [
      {
        name: table,
        columns,
        indexes: [],
        constraints: [
          { kind: 'PRIMARY_KEY', name: undefined, columns: [ids[0]!.key], implicit: undefined },
        ],
      },
    ],
  };
}

const model = adapt('USER', [
  { key: 'ID', kind: 'id' },
  { key: 'NAME', kind: 'label', optional: true },
]);
const target = fromSnapshot(toSnapshot(model));
for (const generator of [new SqliteDdlGenerator(), new PostgresDdlGenerator()]) {
  const from = emptySchema();
  const diff = new SchemaDiffer(generator.dialect).diff(from, target);
  const risks = planRisks(diff, generator.dialect);
  const sql = generator.statements(diff, { from, to: target });
  if (!sql.length || risks.length) throw new Error('Unexpected initial plan');
  console.log(generator.dialect, sql.join(';\n'));
}
