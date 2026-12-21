import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const { activate, findings } = createRequire(import.meta.url)('../extensions/vscode/extension.cjs');
it('maps SARIF lines only inside the workspace', () => {
  const results = [
    'dir/a%20b.sql',
    '%2e%2e/secrets.sql',
    'a%2f..%2fx.sql',
    'file:///secret.sql',
    '%zz.sql',
  ].map((uri) => ({
    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 3 } } }],
  }));
  expect(
    findings({ runs: [{ tool: { driver: { name: 'ts-grm-migrate' } }, results }] }),
  ).toMatchObject([{ parts: ['dir', 'a b.sql'], line: 2 }]);
});
it('requires confirmation and a current preview before editing', async () => {
  const actions = new Map<string, () => Promise<void>>();
  const target = {
    uri: { path: '/source.sql' },
    version: 1,
    getText: () => '',
    positionAt: () => 0,
  };
  const applyEdit = vi.fn(() => true);
  const confirm = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue('Replace');
  activate(
    { subscriptions: [] },
    {
      languages: { createDiagnosticCollection: vi.fn() },
      commands: {
        registerCommand: (key: string, fn: () => Promise<void>) => actions.set(key, fn),
        executeCommand: vi.fn(),
      },
      window: {
        activeTextEditor: { document: target },
        showOpenDialog: () => [{ path: '/proposal.sql' }],
        showWarningMessage: confirm,
      },
      workspace: {
        getWorkspaceFolder: () => ({}),
        openTextDocument: () => ({ ...target }),
        isTrusted: true,
        applyEdit,
      },
      Range: class {},
      WorkspaceEdit: class {
        replace = vi.fn();
      },
    },
  );
  const preview = actions.get('tgm.preview')!,
    apply = actions.get('tgm.apply')!;
  await preview();
  await apply();
  expect(applyEdit).not.toHaveBeenCalled();
  target.version++;
  await expect(apply()).rejects.toThrow('Preview again');
  expect(applyEdit).not.toHaveBeenCalled();
  await preview();
  await apply();
  await apply();
  expect(applyEdit).toHaveBeenCalledTimes(1);
});
